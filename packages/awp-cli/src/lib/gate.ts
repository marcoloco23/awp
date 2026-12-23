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
import {
  callRecorded,
  GATE_HOOK_MARK,
  gatePaths,
  localDay,
  noteRecorded,
  USER_REPOS_FILE,
  TALLY_DROPPED,
  TALLY_ERROR,
  TALLY_LOST,
  TALLY_OVERFLOW,
  TALLY_REPAIRED,
} from "./gate-fast.js";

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
  /** On the last recorded part of a call: how many further risky parts it had */
  moreParts?: number;
}

/** Why a risky part could not be recorded: the policy, the event log, or the workspace */
export type GateLossCause = "policy" | "log" | "store";

/** Run a step of recording; an error of it carries the cause as `gateCause` */
async function step<T>(cause: GateLossCause, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("File lock timeout")) throw err;
    const tagged = err instanceof Error ? err : new Error(String(err));
    if ((tagged as { gateCause?: string }).gateCause === undefined)
      Object.assign(tagged, { gateCause: cause });
    throw tagged;
  }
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
 * the events are in the log. A last line of the log that a crash cut off is
 * set aside (`onRepair`). An error carries its cause as `gateCause`. With
 * `callKey`, a call another hook process has already recorded is not recorded
 * again; that is looked up under the same lock as the append.
 */
export async function recordObservations(
  fleet: string,
  ctx: GateCallContext,
  found: readonly GateClassification[],
  options: {
    lockTimeoutMs: number;
    now?: Date;
    /** Risky parts of the call beyond `found`, noted on the last event */
    moreParts?: number;
    onAppended?: () => void;
    onRepair?: (savedTo: string) => void;
    /** What names the call (`callKey`) */
    callKey?: string;
  }
): Promise<"recorded" | "dropped"> {
  const { policy, ref } = await step("policy", () => loadFleetPolicy(fleet));
  const actorDid = gateActor(ctx);
  const timestamp = (options.now ?? new Date()).toISOString();
  try {
    await withStoreLock(
      fleet,
      async () => {
        if (options.callKey !== undefined && callRecorded(fleet, options.callKey, "observed")) {
          options.onAppended?.();
          return;
        }
        // The verdicts come from a session that is not written back (see evaluateGate)
        const verdicts = await step("store", () =>
          withWorkspaceStore(
            fleet,
            (store) => step("policy", () => evaluateGate(store, policy, actorDid, ctx.tool, found)),
            // The fleet workspace is its own files, whatever store the session's project uses
            { sections: ["orgs", "agents"], ignoreEnvStore: true }
          )
        );
        await step("log", () =>
          appendWorkspaceEvents(
            fleet,
            found.map((c, i) => {
              const payload: GateObservation = {
                ...ctx,
                ...c,
                ...verdicts[i],
                policy: ref,
                ...(options.moreParts && i === found.length - 1
                  ? { moreParts: options.moreParts }
                  : {}),
              };
              return { type: GATE_EVENT, actorDid, timestamp, payload: { ...payload } };
            }),
            undefined,
            { repairTornTail: true, onRepair: options.onRepair }
          )
        );
        // Runs before any timer can: from here on the call counts as recorded
        options.onAppended?.();
        if (options.callKey !== undefined) noteRecorded(fleet, options.callKey, "observed");
      },
      { timeout: options.lockTimeoutMs }
    );
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("File lock timeout")) return "dropped";
    throw err;
  }
  return "recorded";
}

/** The observations of the fleet workspace as read from its event log */
export interface GateLedger {
  /** Oldest first */
  events: EventRecord[];
  /** The last line of the log is cut off and was skipped; the next recorded call sets it aside */
  tornLastLine: boolean;
}

/**
 * Read the observations of the fleet workspace from its event log. A last line
 * that is cut off is skipped and reported. Throws when any other line cannot be
 * read: the log is damaged, and a report from it would be wrong.
 */
export async function readObservations(fleet: string): Promise<GateLedger> {
  const file = join(fleet, ".awp", "store", "events.jsonl");
  let text: string;
  try {
    text = await readFile(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return { events: [], tornLastLine: false };
    throw err;
  }
  const lines = text.split("\n");
  const events: EventRecord[] = [];
  let tornLastLine = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    let event: EventRecord | null = null;
    try {
      event = JSON.parse(lines[i]) as EventRecord | null;
    } catch {
      // Handled below
    }
    if (event === null || typeof event !== "object" || typeof event.timestamp !== "string") {
      if (i === lines.length - 1) {
        tornLastLine = true;
        break;
      }
      throw new Error(
        `Cannot read the event log ${file}: line ${i + 1} is not an event. The log is damaged; nothing was changed.`
      );
    }
    if (event.type === GATE_EVENT && event.payload !== null && typeof event.payload === "object")
      events.push(event);
  }
  return { events, tornLastLine };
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
 * the tally stays one small log per day plus one small file. Waits at most
 * `lock.timeout` ms for the lock of the tally file, then throws.
 */
export async function foldTally(
  fleet: string,
  now: Date = new Date(),
  lock: { timeout?: number } = {}
): Promise<void> {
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
    { timeout: lock.timeout ?? 2000 }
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

/** Parse `--since`: `1w`, `7d`, `36h`, `90m`, or a date or time */
export function parseSince(value: string, now: Date = new Date()): Date {
  const span = /^(\d+)\s*([wdhm])$/.exec(value.trim());
  if (span) {
    const unit = { w: 604_800_000, d: 86_400_000, h: 3_600_000, m: 60_000 }[
      span[2] as "w" | "d" | "h" | "m"
    ];
    return new Date(now.getTime() - Number(span[1]) * unit);
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime()))
    throw new Error(`Cannot read --since "${value}": use 1w, 7d, 36h, 90m or a date`);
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

export interface GateReportDay {
  day: string;
  /** Risky parts recorded */
  observations: number;
  /** Risky tool calls: a call with several risky parts counts once */
  calls: number;
  /** Risky parts the engine would have paused for a person */
  askParts: number;
  /** Tool calls with at least one such part */
  askCalls: number;
}

export interface GateReport {
  since: string;
  until: string;
  /** Length of the reported period in days: from `since`, or from the first observation if that is later */
  days: number;
  /** False when the period is shorter than a day: there is no rate per day then */
  fullDay: boolean;
  /** Risky parts recorded */
  observations: number;
  /** Risky tool calls: a call with several risky parts counts once */
  calls: number;
  /** Risky parts the engine would have paused for a person */
  askParts: number;
  /** Tool calls the engine would have paused for a person */
  askCalls: number;
  /** `askCalls / days`: how often the gate would have asked per day; null without a full day of data */
  asksPerDay: number | null;
  /** `askParts / days`; null without a full day of data */
  askPartsPerDay: number | null;
  sessions: number;
  byDay: GateReportDay[];
  groups: GateReportGroup[];
  /** Calls in no risky class, per tool */
  otherCalls: { total: number; byTool: Record<string, number> };
  /** Risky parts not recorded because the workspace lock was busy or the hook ran out of time */
  dropped: number;
  /** Risky parts not recorded because of an error, by cause: `policy`, `log`, `store`, `error` */
  lost: { total: number; byCause: Record<string, number> };
  /** Calls with more risky parts than are recorded for one call */
  overflowCalls: number;
  /** Times a cut-off last line of the event log was set aside */
  logRepairs: number;
  /** Hook errors (see `gate/hook.log`) */
  errors: number;
}

const str = (value: unknown, fallback = "?"): string =>
  typeof value === "string" && value !== "" ? value : fallback;

/**
 * Summarise the observations since `since`. The period starts at `since`, or at
 * the first observation if that is later, so a week-long window over two days
 * of data does not understate the rate. A tool call is identified by session
 * and tool call id; a part without an id is a call of its own.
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
  const days =
    (now.getTime() - Math.max(since.getTime(), Math.min(first, now.getTime()))) / 86_400_000;
  const fullDay = days >= 1;

  const groups = new Map<
    string,
    GateReportGroup & { targets: Map<string, number>; sessionIds: Set<string> }
  >();
  const byDay = new Map<string, GateReportDay & { seen: Set<string>; asked: Set<string> }>();
  const sessions = new Set<string>();
  const calls = new Set<string>();
  const askCalls = new Set<string>();
  let askParts = 0;
  for (const [index, event] of inWindow.entries()) {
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

    const call =
      typeof p.toolUseId === "string" && p.toolUseId !== ""
        ? `${str(p.sessionId)}\u0000${p.toolUseId}`
        : `\u0000${index}`;
    const day = localDay(new Date(event.timestamp));
    let entry = byDay.get(day);
    if (!entry) {
      entry = {
        day,
        observations: 0,
        calls: 0,
        askParts: 0,
        askCalls: 0,
        seen: new Set(),
        asked: new Set(),
      };
      byDay.set(day, entry);
    }
    entry.observations++;
    entry.seen.add(call);
    calls.add(call);
    if (verdict === "require_approval") {
      entry.askParts++;
      entry.asked.add(call);
      askParts++;
      askCalls.add(call);
    }
  }

  const byTool: Record<string, number> = {};
  const lostByCause: Record<string, number> = {};
  let dropped = 0;
  let errors = 0;
  let overflowCalls = 0;
  let logRepairs = 0;
  const sinceDay = localDay(since);
  const untilDay = localDay(now);
  for (const [day, counts] of Object.entries(tallyDays)) {
    if (day < sinceDay || day > untilDay) continue;
    for (const [name, n] of Object.entries(counts)) {
      if (name.startsWith(`${TALLY_DROPPED}:`) || name === TALLY_DROPPED) dropped += n;
      else if (name.startsWith(`${TALLY_LOST}:`)) {
        const cause = name.slice(TALLY_LOST.length + 1);
        lostByCause[cause] = (lostByCause[cause] ?? 0) + n;
      } else if (name === TALLY_ERROR) errors += n;
      else if (name === TALLY_OVERFLOW) overflowCalls += n;
      else if (name === TALLY_REPAIRED) logRepairs += n;
      else if (!name.startsWith("!")) byTool[name] = (byTool[name] ?? 0) + n;
    }
  }

  const perDay = (n: number): number | null => (fullDay ? Math.round((n / days) * 10) / 10 : null);
  return {
    since: since.toISOString(),
    until: now.toISOString(),
    days: Math.round(days * 100) / 100,
    fullDay,
    observations: inWindow.length,
    calls: calls.size,
    askParts,
    askCalls: askCalls.size,
    asksPerDay: perDay(askCalls.size),
    askPartsPerDay: perDay(askParts),
    sessions: sessions.size,
    byDay: [...byDay.values()]
      .map(({ seen, asked, ...d }) => ({ ...d, calls: seen.size, askCalls: asked.size }))
      .sort((a, b) => a.day.localeCompare(b.day)),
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
    lost: { total: Object.values(lostByCause).reduce((a, b) => a + b, 0), byCause: lostByCause },
    overflowCalls,
    logRepairs,
    errors,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Claude Code settings entry
// ─────────────────────────────────────────────────────────────────────────────

/** Marks the gate's handler in a settings file, so install and uninstall find exactly it */
export { GATE_HOOK_MARK };

const shellQuote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/**
 * The test a user-level handler runs before it starts node: the git directory
 * of the repository the hook runs in must be listed in `gate/user-repos` of the
 * fleet workspace. Shell built-ins only (a `git` call only for a worktree whose
 * `.git` file holds a relative path), so a call outside the installed projects
 * costs about what starting the shell costs. Its last command's status is the
 * answer.
 */
const USER_SCOPE_TEST = [
  "{ cd -P . 2>/dev/null && d=$PWD",
  'while [ ! -e "$d/.git" ]; do [ -n "$d" ] || exit 0; d=${d%/*}; done',
  'if [ -d "$d/.git" ]; then c=$d/.git; else read -r g < "$d/.git" || exit 0; g=${g#gitdir: }; case $g in /*) c=${g%/worktrees/*} ;; *) c=$(git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0 ;; esac; fi',
  `f=\${AWP_FLEET_DIR:-$HOME/.awp/fleet}/${USER_REPOS_FILE}`,
  '[ -f "$f" ] || exit 0',
  'm=; while IFS= read -r l; do [ "$l" = "$c" ] && m=1 && break; done < "$f"',
  '[ -n "$m" ]; }',
].join("; ");

/**
 * The hook handler for the user's `~/.claude/settings.json`: the project
 * handler, behind a test that ends it at once, silently and with exit code 0,
 * outside the repositories of the fleet's installed projects. Node is only
 * started in one of them; the entry checks again, with the directory of the
 * call (`--user`).
 */
export function gateUserHookHandler(
  node: string,
  entry: string,
  options: { sync?: boolean; enforce?: boolean } = {}
): Record<string, unknown> {
  if (options.enforce)
    return {
      type: "command",
      command: `${USER_SCOPE_TEST} || exit 0; ${shellQuote(node)} ${shellQuote(entry)} --enforce --user 2>/dev/null ${GATE_HOOK_MARK}`,
      timeout: GATE_ENFORCE_HANDLER_TIMEOUT_S,
    };
  return {
    type: "command",
    command: `${USER_SCOPE_TEST} || exit 0; [ -x ${shellQuote(node)} ] && [ -f ${shellQuote(entry)} ] && ${shellQuote(node)} ${shellQuote(entry)} --user >/dev/null 2>&1 || : ${GATE_HOOK_MARK}`,
    timeout: 5,
    ...(options.sync ? {} : { async: true }),
  };
}

/**
 * The hook handler for a project's `.claude/settings.local.json`. The command
 * names the node binary and the hook entry by absolute path, in shell form.
 * It runs the entry only when both files are there, hides everything the
 * entry prints and always ends with exit code 0: after a clean, a branch
 * switch without a build or a change of the node version, the session must not
 * see a failing hook on every tool call. With `async` Claude Code starts the
 * hook and does not wait for it.
 *
 * With `enforce` the handler is the synchronous hook that can stop a call: its
 * output reaches Claude Code, and when node or the entry is missing the
 * command fails, which Claude Code shows as a failed hook on every tool call
 * instead of running unguarded without a word. With `strict` Claude Code
 * blocks the tool call when the hook fails or times out (`onFailure`, Claude
 * Code 2.1.295 or later).
 */
export function gateHookHandler(
  node: string,
  entry: string,
  options: { sync?: boolean; enforce?: boolean; strict?: boolean } = {}
): Record<string, unknown> {
  if (options.enforce)
    return {
      type: "command",
      command: `${shellQuote(node)} ${shellQuote(entry)} --enforce 2>/dev/null ${GATE_HOOK_MARK}`,
      timeout: GATE_ENFORCE_HANDLER_TIMEOUT_S,
      ...(options.strict ? { onFailure: "block" } : {}),
    };
  return {
    type: "command",
    command: `[ -x ${shellQuote(node)} ] && [ -f ${shellQuote(entry)} ] && ${shellQuote(node)} ${shellQuote(entry)} >/dev/null 2>&1 || : ${GATE_HOOK_MARK}`,
    timeout: 5,
    ...(options.sync ? {} : { async: true }),
  };
}

/** The `timeout` of the enforcing handler, in seconds: above the longest run of the hook (see `gate-hook.ts`) */
export const GATE_ENFORCE_HANDLER_TIMEOUT_S = 60;

/** Events after a tool call, which tell the gate that a call it handed to Claude Code's prompt ran */
export const GATE_POST_EVENTS = ["PostToolUse", "PostToolUseFailure"] as const;

/**
 * The handler of the events after a tool call, installed next to the enforcing
 * hook. It runs in the background, prints nothing and always exits 0.
 */
export function gatePostHandler(node: string, entry: string): Record<string, unknown> {
  return {
    type: "command",
    command: `[ -x ${shellQuote(node)} ] && [ -f ${shellQuote(entry)} ] && ${shellQuote(node)} ${shellQuote(entry)} --post >/dev/null 2>&1 || : ${GATE_HOOK_MARK}`,
    timeout: 10,
    async: true,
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

/** The node binary and the hook entry that the gate's handler in the settings runs */
export function gateHookTarget(settings: unknown): { node: string; entry: string } | undefined {
  let groups: unknown[];
  try {
    groups = preToolUseGroups(settings);
  } catch {
    return undefined;
  }
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.hooks)) continue;
    const handler = group.hooks.find(isGateHandler) as Json | undefined;
    if (!handler) continue;
    // The first two quoted words, in both the guarded and the older form of the command
    const words = [...String(handler.command).matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) =>
      m[1].replace(/'\\''/g, "'")
    );
    if (words.length >= 2) return { node: words[0], entry: words[1] };
  }
  return undefined;
}

/**
 * The text of a settings file for `value`, in the style of the text it
 * replaces: its indentation and whether it ends with a line end. Throws when
 * that text holds a whole number too large to be kept exactly, because writing
 * the file back would change it.
 */
export function settingsText(value: unknown, previous: string | undefined): string {
  if (previous === undefined) return JSON.stringify(value, null, 2) + "\n";
  for (const token of previous.matchAll(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const text = token[0];
    if (/^-?\d+$/.test(text) && !Number.isSafeInteger(Number(text)))
      throw new Error(`the number ${text} is too large to be written back exactly`);
  }
  const indent = /^[{[]\r?\n([ \t]+)\S/.exec(previous.trimStart())?.[1] ?? 2;
  return JSON.stringify(value, null, indent) + (/\n\s*$/.test(previous) ? "\n" : "");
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

/** The groups of one hook event; throws when the shape is not what Claude Code documents */
function eventGroups(settings: unknown, event: string): unknown[] {
  if (!isObject(settings)) throw new Error("the settings file is not a JSON object");
  if (settings.hooks === undefined) return [];
  if (!isObject(settings.hooks)) throw new Error('"hooks" is not an object');
  const groups = settings.hooks[event];
  if (groups === undefined) return [];
  if (!Array.isArray(groups)) throw new Error(`"hooks.${event}" is not a list`);
  return groups;
}

/**
 * How the gate's `PreToolUse` handler in the settings runs: `enforce` (it can
 * stop a call), `sync` (Claude Code waits for it, it never stops a call) or
 * `async`. Undefined when it is not installed.
 */
export function gateHookKind(settings: unknown): "enforce" | "sync" | "async" | undefined {
  let groups: unknown[];
  try {
    groups = preToolUseGroups(settings);
  } catch {
    return undefined;
  }
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.hooks)) continue;
    const handler = group.hooks.find(isGateHandler) as Json | undefined;
    if (!handler) continue;
    if (/ --enforce\b/.test(String(handler.command)) && handler.async !== true) return "enforce";
    return handler.async === true ? "async" : "sync";
  }
  return undefined;
}

/**
 * Which of the gate's handlers the settings hold: `shadow` (it never stops a
 * call), `enforce`, or `strict` (enforce, and Claude Code blocks the call when
 * the hook fails). Undefined when it is not installed.
 */
export function gateHookVariant(settings: unknown): "shadow" | "enforce" | "strict" | undefined {
  const kind = gateHookKind(settings);
  if (kind === undefined) return undefined;
  if (kind !== "enforce") return "shadow";
  for (const group of preToolUseGroups(settings)) {
    const handler =
      isObject(group) && Array.isArray(group.hooks)
        ? (group.hooks.find(isGateHandler) as Json | undefined)
        : undefined;
    if (handler) return handler.onFailure === "block" ? "strict" : "enforce";
  }
  return "enforce";
}

/**
 * Add the gate's handler of the events after a tool call, or remove it with
 * `handler` undefined. Everything else is kept. Returns the same object when
 * nothing has to change.
 */
export function setGatePostHooks(
  settings: unknown,
  handler: Record<string, unknown> | undefined
): unknown {
  let next = settings;
  for (const event of GATE_POST_EVENTS) {
    const groups = eventGroups(next, event);
    const wanted = handler ? { matcher: "*", hooks: [handler] } : undefined;
    const has = groups.some(
      (g) => isObject(g) && Array.isArray(g.hooks) && g.hooks.some(isGateHandler)
    );
    if (wanted ? groups.some((g) => JSON.stringify(g) === JSON.stringify(wanted)) : !has) continue;
    const base = next as Json;
    const rest = withoutGateHook(groups);
    const list = wanted ? [...rest, wanted] : rest;
    const { [event]: _removed, ...otherEvents } = (base.hooks ?? {}) as Json;
    const hooks =
      list.length > 0 ? { ...(base.hooks as Json | undefined), [event]: list } : otherEvents;
    const { hooks: _hooks, ...otherSettings } = base;
    next = Object.keys(hooks).length > 0 ? { ...base, hooks } : otherSettings;
  }
  return next;
}
