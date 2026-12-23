/**
 * Shadow gate: verdicts from the policy engine, the fleet ledger, the report
 * and the Claude Code settings entry. The per-call fast path is in
 * `gate-fast.ts`; this module loads the store and the engine.
 */

import { createHash } from "node:crypto";
import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { PartialGovernancePolicy, PolicyDecisionOutcome } from "@agent-workspace/core";
import { PolicyEngine } from "@agent-workspace/agent/policy-engine";
import {
  appendWorkspaceEvents,
  canonicalJson,
  withWorkspaceStore,
  type EventRecord,
  type SocietyStore,
} from "@agent-workspace/store";
import { atomicWriteFile, withFileLock, withStoreLock } from "@agent-workspace/utils";
import { gatePolicyAction, type GateClassification } from "@agent-workspace/utils/gate";
import { gatePaths, localDay, TALLY_DROPPED, TALLY_ERROR } from "./gate-fast.js";

/** Event type of one recorded observation in the fleet workspace's event log */
export const GATE_EVENT = "GATE_SHADOW_OBSERVED";

/** Days of per-tool counts kept in `gate/tally.json` */
const TALLY_KEEP_DAYS = 90;

// ─────────────────────────────────────────────────────────────────────────────
// Policy and verdict
// ─────────────────────────────────────────────────────────────────────────────

/** The fleet policy as loaded, with what identifies it in an observation */
export interface FleetPolicy {
  policy: PartialGovernancePolicy;
  ref: { id: string; version: string; hash: string };
}

/** Identify a policy document: its id, schema version and a hash of its content */
export function describePolicy(policy: PartialGovernancePolicy): FleetPolicy {
  return {
    policy,
    ref: {
      id: policy.id ?? "policy:default",
      version: policy.policyVersion ?? "1.0",
      hash: createHash("sha256").update(canonicalJson(policy)).digest("hex").slice(0, 16),
    },
  };
}

/** Load `gate/policy.json` of the fleet workspace */
export async function loadFleetPolicy(fleet: string): Promise<FleetPolicy> {
  const file = gatePaths(fleet).policy;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf-8"));
  } catch (err) {
    throw new Error(
      `Cannot read the fleet policy ${file}: ${err instanceof SyntaxError ? "not valid JSON" : (err as Error).message}`
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot read the fleet policy ${file}: not a JSON object`);
  }
  return describePolicy(parsed as PartialGovernancePolicy);
}

/** What the policy engine would decide for one classification */
export interface GateVerdict {
  /** The engine's outcome in enforced mode: `allow`, `require_approval`, `deny`, ... */
  verdict: PolicyDecisionOutcome;
  /** The engine's rule category */
  rule: string;
  /** The engine's reason */
  reason: string;
  /** Whom the engine would have asked */
  approver?: string;
}

/**
 * Ask the policy engine about each classification. The engine always runs in
 * advisory mode here, whatever the policy file says: it reports the outcome it
 * would enforce and creates no approval request that waits for anybody.
 *
 * The engine reads `store` (organizations, agents) and appends its own
 * `policy_decision` and `APPROVAL_REQUESTED` events to it. Pass a session that
 * is not written back: the gate records one event per observation, which
 * carries the engine's rule, outcome and reason.
 */
export async function evaluateGate(
  store: SocietyStore,
  policy: PartialGovernancePolicy,
  actorDid: string,
  tool: string,
  found: readonly GateClassification[]
): Promise<GateVerdict[]> {
  const engine = new PolicyEngine({ store, policy, mode: "advisory" });
  const verdicts: GateVerdict[] = [];
  for (const c of found) {
    const decision = await engine.evaluateActionApproval({
      actorDid,
      ...gatePolicyAction(tool, c),
    });
    verdicts.push({
      verdict: decision.violatedOutcome ?? decision.outcome,
      rule: decision.rule,
      reason: decision.approval?.reason ?? decision.reason,
      ...(decision.approval ? { approver: decision.approval.approver } : {}),
    });
  }
  return verdicts;
}

// ─────────────────────────────────────────────────────────────────────────────
// Ledger
// ─────────────────────────────────────────────────────────────────────────────

/** Where a tool call came from */
export interface GateCallContext {
  harness: string;
  sessionId: string;
  projectDir: string;
  repo?: string;
  gitBranch?: string;
  tool: string;
  toolUseId?: string;
}

/** Payload of a `GATE_SHADOW_OBSERVED` event; the event's timestamp is the time of the call */
export interface GateObservation extends GateCallContext, GateClassification, GateVerdict {
  policy: FleetPolicy["ref"];
}

/** The principal an observation is evaluated and logged for */
export function gateActor(ctx: Pick<GateCallContext, "harness" | "sessionId">): string {
  return `session:${ctx.harness}:${ctx.sessionId}`;
}

/**
 * Record the risky parts of one tool call: one event each in the fleet
 * workspace's hash-chained log, with the engine's verdict. The events are
 * appended at the end of the log file, so the cost of a call does not grow with
 * the log. Returns `dropped` when the workspace lock was not free within
 * `lockTimeoutMs`; nothing is written then. `onAppended` is called as soon as
 * the events are in the log.
 */
export async function recordObservations(
  fleet: string,
  ctx: GateCallContext,
  found: readonly GateClassification[],
  options: { lockTimeoutMs: number; now?: Date; onAppended?: () => void }
): Promise<"recorded" | "dropped"> {
  const { policy, ref } = await loadFleetPolicy(fleet);
  const actorDid = gateActor(ctx);
  const timestamp = (options.now ?? new Date()).toISOString();
  try {
    await withStoreLock(
      fleet,
      async () => {
        // The verdicts come from a session that is not written back (see evaluateGate)
        const verdicts = await withWorkspaceStore(
          fleet,
          (store) => evaluateGate(store, policy, actorDid, ctx.tool, found),
          // The fleet workspace is its own files, whatever store the session's project uses
          { sections: ["orgs", "agents"], ignoreEnvStore: true }
        );
        await appendWorkspaceEvents(
          fleet,
          found.map((c, i) => {
            const payload: GateObservation = { ...ctx, ...c, ...verdicts[i], policy: ref };
            return { type: GATE_EVENT, actorDid, timestamp, payload: { ...payload } };
          })
        );
        // Runs before any timer can: from here on the call counts as recorded
        options.onAppended?.();
      },
      { timeout: options.lockTimeoutMs }
    );
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("File lock timeout")) return "dropped";
    throw err;
  }
  return "recorded";
}

/** Read the observations of the fleet workspace, oldest first */
export async function readObservations(fleet: string): Promise<EventRecord[]> {
  return withWorkspaceStore(fleet, (store) => store.events.list({ type: GATE_EVENT }), {
    sections: ["events"],
    ignoreEnvStore: true,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Tally of calls that are not recorded individually
// ─────────────────────────────────────────────────────────────────────────────

/** Calls per name per local day. Names starting with `!` are the gate's own counters. */
export type Tally = Record<string, Record<string, number>>;

function countLines(text: string, into: Record<string, number>): void {
  for (const line of text.split("\n")) {
    if (line !== "") into[line] = (into[line] ?? 0) + 1;
  }
}

async function readFolded(fleet: string): Promise<Tally> {
  try {
    const parsed = JSON.parse(await readFile(gatePaths(fleet).tally, "utf-8")) as { days?: Tally };
    return parsed.days && typeof parsed.days === "object" ? parsed.days : {};
  } catch {
    return {};
  }
}

async function tallyLogDays(fleet: string): Promise<string[]> {
  const names = await readdir(gatePaths(fleet).tallyDir).catch(() => [] as string[]);
  return names
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.log$/.test(n))
    .map((n) => n.slice(0, 10))
    .sort();
}

/**
 * Fold the tally logs of past days into `gate/tally.json` and delete them, and
 * forget days older than `TALLY_KEEP_DAYS`. The hook runs this once a day, so
 * the tally stays one small log per day plus one small file.
 */
export async function foldTally(fleet: string, now: Date = new Date()): Promise<void> {
  const paths = gatePaths(fleet);
  const today = localDay(now);
  await withFileLock(
    paths.tally,
    async () => {
      const past = (await tallyLogDays(fleet)).filter((day) => day < today);
      const days = await readFolded(fleet);
      for (const day of past) {
        countLines(await readFile(join(paths.tallyDir, `${day}.log`), "utf-8"), (days[day] ??= {}));
      }
      const oldest = localDay(new Date(now.getTime() - TALLY_KEEP_DAYS * 86_400_000));
      const stale = Object.keys(days).filter((day) => day < oldest);
      if (past.length === 0 && stale.length === 0) return;
      for (const day of stale) delete days[day];
      await atomicWriteFile(paths.tally, JSON.stringify({ days }, null, 2) + "\n");
      for (const day of past)
        await unlink(join(paths.tallyDir, `${day}.log`)).catch(() => undefined);
    },
    { timeout: 2000 }
  );
}

/** The whole tally: folded days plus the logs not folded yet */
export async function readTally(fleet: string): Promise<Tally> {
  const days = await readFolded(fleet);
  for (const day of await tallyLogDays(fleet)) {
    const text = await readFile(join(gatePaths(fleet).tallyDir, `${day}.log`), "utf-8").catch(
      () => ""
    );
    countLines(text, (days[day] ??= {}));
  }
  return days;
}

// ─────────────────────────────────────────────────────────────────────────────
// Report
// ─────────────────────────────────────────────────────────────────────────────

/** Parse `--since`: `7d`, `36h`, `90m`, or a date or time */
export function parseSince(value: string, now: Date = new Date()): Date {
  const span = /^(\d+)\s*([dhm])$/.exec(value.trim());
  if (span) {
    const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 }[span[2] as "d" | "h" | "m"];
    return new Date(now.getTime() - Number(span[1]) * unit);
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime()))
    throw new Error(`Cannot read --since "${value}": use 7d, 36h, 90m or a date`);
  return at;
}

export interface GateReportGroup {
  class: string;
  kind: string;
  effect: string;
  project: string;
  count: number;
  /** Observations per engine verdict */
  verdicts: Record<string, number>;
  /** Most frequent targets, at most five */
  topTargets: { target: string; count: number }[];
  /** Number of distinct sessions */
  sessions: number;
}

export interface GateReport {
  since: string;
  until: string;
  /** Length of the reported period in days, at least 1 */
  days: number;
  observations: number;
  /** Observations the engine would have paused for a person */
  asks: number;
  /** `asks / days`: how often the gate would have asked per day */
  asksPerDay: number;
  sessions: number;
  byDay: { day: string; observations: number; asks: number }[];
  groups: GateReportGroup[];
  /** Calls in no risky class, per tool */
  otherCalls: { total: number; byTool: Record<string, number> };
  /** Risky calls not recorded because the workspace lock was busy or the hook ran out of time */
  dropped: number;
  /** Hook errors (see `gate/hook.log`) */
  errors: number;
}

const str = (value: unknown, fallback = "?"): string =>
  typeof value === "string" && value !== "" ? value : fallback;

/**
 * Summarise the observations since `since`. The period starts at `since`, or at
 * the first observation if that is later, so a week-long window over two days
 * of data does not understate the rate.
 */
export function buildGateReport(
  events: readonly EventRecord[],
  tallyDays: Tally,
  since: Date,
  now: Date = new Date()
): GateReport {
  const inWindow = events.filter((e) => {
    const at = Date.parse(e.timestamp);
    return at >= since.getTime() && at <= now.getTime();
  });
  const first = inWindow.length > 0 ? Date.parse(inWindow[0].timestamp) : now.getTime();
  const days = Math.max(
    1,
    (now.getTime() - Math.max(since.getTime(), Math.min(first, now.getTime()))) / 86_400_000
  );

  const groups = new Map<
    string,
    GateReportGroup & { targets: Map<string, number>; sessionIds: Set<string> }
  >();
  const byDay = new Map<string, { day: string; observations: number; asks: number }>();
  const sessions = new Set<string>();
  let asks = 0;
  for (const event of inWindow) {
    const p = event.payload;
    const project = str(p.repo, str(p.projectDir));
    const key = [p.class, p.kind, p.effect, project].join("\u0000");
    let group = groups.get(key);
    if (!group) {
      group = {
        class: str(p.class),
        kind: str(p.kind),
        effect: str(p.effect),
        project,
        count: 0,
        verdicts: {},
        topTargets: [],
        sessions: 0,
        targets: new Map(),
        sessionIds: new Set(),
      };
      groups.set(key, group);
    }
    const verdict = str(p.verdict);
    group.count++;
    group.verdicts[verdict] = (group.verdicts[verdict] ?? 0) + 1;
    if (typeof p.target === "string")
      group.targets.set(p.target, (group.targets.get(p.target) ?? 0) + 1);
    group.sessionIds.add(str(p.sessionId));
    sessions.add(str(p.sessionId));

    const day = localDay(new Date(event.timestamp));
    const entry = byDay.get(day) ?? { day, observations: 0, asks: 0 };
    entry.observations++;
    if (verdict === "require_approval") {
      entry.asks++;
      asks++;
    }
    byDay.set(day, entry);
  }

  const byTool: Record<string, number> = {};
  let dropped = 0;
  let errors = 0;
  const sinceDay = localDay(since);
  const untilDay = localDay(now);
  for (const [day, counts] of Object.entries(tallyDays)) {
    if (day < sinceDay || day > untilDay) continue;
    for (const [name, n] of Object.entries(counts)) {
      if (name.startsWith(TALLY_DROPPED)) dropped += n;
      else if (name === TALLY_ERROR) errors += n;
      else byTool[name] = (byTool[name] ?? 0) + n;
    }
  }

  return {
    since: since.toISOString(),
    until: now.toISOString(),
    days: Math.round(days * 100) / 100,
    observations: inWindow.length,
    asks,
    asksPerDay: Math.round((asks / days) * 10) / 10,
    sessions: sessions.size,
    byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    groups: [...groups.values()]
      .map(({ targets, sessionIds, ...group }) => ({
        ...group,
        topTargets: [...targets.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 5)
          .map(([target, count]) => ({ target, count })),
        sessions: sessionIds.size,
      }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          `${a.class}${a.kind}${a.project}`.localeCompare(`${b.class}${b.kind}${b.project}`)
      ),
    otherCalls: { total: Object.values(byTool).reduce((a, b) => a + b, 0), byTool },
    dropped,
    errors,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Claude Code settings entry
// ─────────────────────────────────────────────────────────────────────────────

/** Marks the gate's handler in a settings file, so install and uninstall find exactly it */
export const GATE_HOOK_MARK = "# awp-shadow-gate";

const shellQuote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/**
 * The hook handler for a project's `.claude/settings.local.json`. The command
 * names the node binary and the hook entry by absolute path, in shell form.
 * With `async` Claude Code starts the hook and does not wait for it.
 */
export function gateHookHandler(
  node: string,
  entry: string,
  options: { sync?: boolean } = {}
): Record<string, unknown> {
  return {
    type: "command",
    command: `${shellQuote(node)} ${shellQuote(entry)} ${GATE_HOOK_MARK}`,
    timeout: 5,
    ...(options.sync ? {} : { async: true }),
  };
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isGateHandler = (handler: unknown): boolean =>
  isObject(handler) &&
  typeof handler.command === "string" &&
  handler.command.includes(GATE_HOOK_MARK);

/** The `PreToolUse` groups of a settings object; throws when the shape is not what Claude Code documents */
function preToolUseGroups(settings: unknown): unknown[] {
  if (!isObject(settings)) throw new Error("the settings file is not a JSON object");
  if (settings.hooks === undefined) return [];
  if (!isObject(settings.hooks)) throw new Error('"hooks" is not an object');
  const groups = settings.hooks.PreToolUse;
  if (groups === undefined) return [];
  if (!Array.isArray(groups)) throw new Error('"hooks.PreToolUse" is not a list');
  return groups;
}

/** True when the settings contain the gate's handler */
export function hasGateHook(settings: unknown): boolean {
  try {
    return preToolUseGroups(settings).some(
      (g) => isObject(g) && Array.isArray(g.hooks) && g.hooks.some(isGateHandler)
    );
  } catch {
    return false;
  }
}

function withoutGateHook(groups: unknown[]): unknown[] {
  return groups.flatMap((group) => {
    if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(isGateHandler))
      return [group];
    const rest = group.hooks.filter((h) => !isGateHandler(h));
    return rest.length > 0 ? [{ ...group, hooks: rest }] : [];
  });
}

/**
 * Add the gate's handler to a settings object, for every tool. Everything else
 * in the settings is kept as it is; an older gate handler is replaced. Returns
 * the same object when nothing has to change.
 */
export function addGateHook(settings: unknown, handler: Record<string, unknown>): unknown {
  const groups = preToolUseGroups(settings);
  const wanted = { matcher: "*", hooks: [handler] };
  if (groups.some((g) => JSON.stringify(g) === JSON.stringify(wanted))) return settings;
  const base = settings as Json;
  return {
    ...base,
    hooks: {
      ...(base.hooks as Json | undefined),
      PreToolUse: [...withoutGateHook(groups), wanted],
    },
  };
}

/** Remove the gate's handler, and the containers it leaves empty. Returns the same object when it is not there. */
export function removeGateHook(settings: unknown): unknown {
  const groups = preToolUseGroups(settings);
  if (!hasGateHook(settings)) return settings;
  const base = settings as Json;
  const { PreToolUse: _removed, ...otherEvents } = base.hooks as Json;
  const rest = withoutGateHook(groups);
  const hooks = rest.length > 0 ? { ...(base.hooks as Json), PreToolUse: rest } : otherEvents;
  const { hooks: _hooks, ...otherSettings } = base;
  return Object.keys(hooks).length > 0 ? { ...base, hooks } : otherSettings;
}
