/**
 * The enforcing gate: what happens to a tool call whose class the owner has
 * switched to `enforce`. Harness-neutral: `decideGateCall` takes a normalized
 * call and returns a decision; a harness adapter (the Claude Code hook in
 * `gate-hook.ts`) translates the decision into what its harness understands.
 *
 * The default is shadow for every class: nothing here runs for a session
 * until the fleet policy, or a project, names a class to enforce.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PartialGovernancePolicy } from "@agent-workspace/core";
import {
  appendWorkspaceEvents,
  withWorkspaceStore,
  type ApprovalRecord,
  type EventInput,
  type EventRecord,
  type SocietyStore,
} from "@agent-workspace/store";
import { atomicWriteFile, withStoreLock } from "@agent-workspace/utils";
import {
  classifyToolCall,
  GATE_KINDS,
  redactText,
  type GateClassification,
} from "@agent-workspace/utils/gate";
import {
  approvalPaths,
  ApproverKeyError,
  createApproverKey,
  GRANT_MAX_MINUTES,
  grantProblem,
  issueGrant,
  listGrants,
  loadTrustAnchor,
  policySignatureProblem,
  readGrant,
  retireGrant,
  signPolicy,
  unlockApproverKey,
  type Grant,
  type GrantBody,
  type GrantScope,
  type TrustedKey,
  type UnlockedKey,
} from "@agent-workspace/utils/gate-approval";
import { callDigest } from "@agent-workspace/utils/gate-digest";
import {
  classifyTamper,
  GATE_TAMPER_CLASS,
  GATE_TAMPER_KINDS,
} from "@agent-workspace/utils/gate-tamper";
import {
  cleanName,
  gatePaths,
  gitInfo,
  logGateLine,
  repoIdentity,
  tally,
  TALLY_OVERFLOW,
  TALLY_REPAIRED,
} from "./gate-fast.js";
import {
  describePolicy,
  evaluateGate,
  GATE_EVENT,
  gateActor,
  loadFleetPolicy,
  type FleetPolicy,
  type GateVerdict,
} from "./gate.js";

// ─────────────────────────────────────────────────────────────────────────────
// Settings: the `gate` section of the fleet policy
// ─────────────────────────────────────────────────────────────────────────────

export type GateMode = "shadow" | "enforce";
export type GateOnError = "allow" | "deny";
export type GateStrategy = "queue" | "ask";

/** Every class a mode can be set for, with its kinds */
export const GATE_MODE_KINDS: Record<string, readonly string[]> = {
  ...GATE_KINDS,
  [GATE_TAMPER_CLASS]: GATE_TAMPER_KINDS,
};

/** Longest wait for a decision inside one hook run */
export const GATE_WAIT_MAX_SECONDS = 45;

/** Event types of the enforcing gate in the fleet workspace's event log */
export const GATE_EVENTS = {
  /** One enforced part of a call and what the gate did with it */
  enforced: "GATE_ENFORCED",
  requested: "GATE_APPROVAL_REQUESTED",
  decided: "GATE_APPROVAL_DECIDED",
  consumed: "GATE_APPROVAL_CONSUMED",
  expired: "GATE_APPROVAL_EXPIRED",
  /** A decision in the store that carries no valid signature and was not honoured */
  ignored: "GATE_DECISION_IGNORED",
  grantIssued: "GATE_GRANT_ISSUED",
  grantUsed: "GATE_GRANT_USED",
  grantRevoked: "GATE_GRANT_REVOKED",
  /** An enforced call that was let through because the gate could not decide */
  failOpen: "GATE_FAIL_OPEN",
  /** An enforced call that was stopped because the gate could not decide */
  failClosed: "GATE_FAIL_CLOSED",
  modeSet: "GATE_MODE_SET",
  keyPinned: "GATE_KEY_PINNED",
  policySigned: "GATE_POLICY_SIGNED",
  askDeferred: "GATE_ASK_DEFERRED",
  askAllowed: "GATE_ASK_ALLOWED",
} as const;

/** Tally lines of the enforcing gate (see `gate-fast.ts`) */
export const TALLY_FAIL_OPEN = "!failopen";
export const TALLY_FAIL_CLOSED = "!failclosed";

/** The `gate` section of the fleet policy, with defaults filled in */
export interface GateSettings {
  /** `<class>` or `<class>/<kind>` to its mode; what is not named is in shadow */
  modes: Record<string, GateMode>;
  /** `<class>` to what happens when the gate cannot decide; see `onErrorOf` for the defaults */
  onError: Record<string, GateOnError>;
  strategy: GateStrategy;
  waitSeconds: number;
  pendingTtlMinutes: number;
  approvedTtlMinutes: number;
  notify: { command?: string; afterMinutes: number };
}

export const GATE_DEFAULTS = {
  strategy: "queue" as GateStrategy,
  waitSeconds: 0,
  pendingTtlMinutes: 24 * 60,
  approvedTtlMinutes: 60,
  notifyAfterMinutes: 10,
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Check a `<class>` or `<class>/<kind>` name; returns it, or throws with the names there are */
export function checkModeKey(key: string): string {
  const [cls, kind, extra] = key.split("/");
  const kinds = GATE_MODE_KINDS[cls];
  if (!kinds || extra !== undefined)
    throw new Error(
      `Unknown class "${key}". Classes: ${Object.keys(GATE_MODE_KINDS).join(", ")}; a kind is written <class>/<kind>.`
    );
  if (kind !== undefined && !kinds.includes(kind))
    throw new Error(`Unknown kind "${kind}" of ${cls}. Kinds: ${kinds.join(", ")}.`);
  return key;
}

function minutes(value: unknown, fallback: number, name: string, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > max)
    throw new Error(`gate.${name} must be a number of minutes between 0 and ${max}`);
  return value;
}

/** Read the `gate` section of a policy. Throws on a value it does not know: a typo must not mean "shadow". */
export function parseGateSettings(policy: unknown): GateSettings {
  const gate = isObject(policy) ? policy.gate : undefined;
  if (gate !== undefined && !isObject(gate)) throw new Error("gate must be an object");
  const g = gate ?? {};
  const modes: Record<string, GateMode> = {};
  if (g.modes !== undefined) {
    if (!isObject(g.modes)) throw new Error("gate.modes must be an object");
    for (const [key, mode] of Object.entries(g.modes)) {
      checkModeKey(key);
      if (mode !== "shadow" && mode !== "enforce")
        throw new Error(`gate.modes["${key}"] must be "shadow" or "enforce"`);
      modes[key] = mode;
    }
  }
  const onError: Record<string, GateOnError> = {};
  if (g.onError !== undefined) {
    if (!isObject(g.onError)) throw new Error("gate.onError must be an object");
    for (const [cls, value] of Object.entries(g.onError)) {
      if (!GATE_MODE_KINDS[cls]) throw new Error(`gate.onError names an unknown class "${cls}"`);
      if (value !== "allow" && value !== "deny")
        throw new Error(`gate.onError["${cls}"] must be "allow" or "deny"`);
      onError[cls] = value;
    }
  }
  if (g.strategy !== undefined && g.strategy !== "queue" && g.strategy !== "ask")
    throw new Error('gate.strategy must be "queue" or "ask"');
  const wait = g.waitSeconds ?? GATE_DEFAULTS.waitSeconds;
  if (typeof wait !== "number" || wait < 0 || wait > GATE_WAIT_MAX_SECONDS)
    throw new Error(`gate.waitSeconds must be between 0 and ${GATE_WAIT_MAX_SECONDS}`);
  const notify = g.notify ?? {};
  if (!isObject(notify)) throw new Error("gate.notify must be an object");
  if (notify.command !== undefined && typeof notify.command !== "string")
    throw new Error("gate.notify.command must be a string");
  return {
    modes,
    onError,
    strategy: (g.strategy as GateStrategy | undefined) ?? GATE_DEFAULTS.strategy,
    waitSeconds: wait,
    pendingTtlMinutes: minutes(
      g.pendingTtlMinutes,
      GATE_DEFAULTS.pendingTtlMinutes,
      "pendingTtlMinutes",
      30 * 24 * 60
    ),
    approvedTtlMinutes: minutes(
      g.approvedTtlMinutes,
      GATE_DEFAULTS.approvedTtlMinutes,
      "approvedTtlMinutes",
      GRANT_MAX_MINUTES
    ),
    notify: {
      ...(typeof notify.command === "string" && notify.command.trim() !== ""
        ? { command: notify.command }
        : {}),
      afterMinutes: minutes(
        notify.afterMinutes,
        GATE_DEFAULTS.notifyAfterMinutes,
        "notify.afterMinutes",
        7 * 24 * 60
      ),
    },
  };
}

/** What a project adds to the fleet policy: classes it enforces on its own */
export interface ProjectGate {
  file: string;
  modes: Record<string, GateMode>;
}

/** Path of a project's gate file */
export const projectGateFile = (projectDir: string): string =>
  join(projectDir, ".awp", "gate.json");

/**
 * The gate file of the project that contains `dir` (`.awp/gate.json`, looked
 * for in `dir` and its parents). A project can only add `enforce`: a `shadow`
 * entry in it changes nothing. Throws when the file is there and cannot be read.
 */
export function loadProjectGate(dir: string): ProjectGate | undefined {
  for (let at = resolve(dir), depth = 0; depth < 40; at = dirname(at), depth++) {
    const file = projectGateFile(at);
    if (existsSync(file)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file, "utf-8"));
      } catch {
        throw new Error(`Cannot read the project gate file ${file}: not valid JSON`);
      }
      const modes = parseGateSettings({ gate: { modes: isObject(parsed) ? parsed.modes : {} } });
      return { file, modes: modes.modes };
    }
    if (dirname(at) === at) break;
  }
  return undefined;
}

/** True when any class or kind is enforced, by the fleet or the project */
export function anyEnforced(settings: GateSettings, project?: ProjectGate): boolean {
  return [...Object.values(settings.modes), ...Object.values(project?.modes ?? {})].includes(
    "enforce"
  );
}

/**
 * The mode of a class and kind. A kind's own entry in the fleet policy wins
 * over its class's. A project's `enforce` wins over the fleet's `shadow`,
 * never the other way round. `gate-tamper` is enforced as soon as anything is:
 * a gate that can be switched off from inside is not enforcing.
 */
export function modeOf(
  settings: GateSettings,
  cls: string,
  kind: string,
  project?: ProjectGate
): GateMode {
  if (cls === GATE_TAMPER_CLASS) return anyEnforced(settings, project) ? "enforce" : "shadow";
  const fleet = settings.modes[`${cls}/${kind}`] ?? settings.modes[cls] ?? "shadow";
  const own = project?.modes[`${cls}/${kind}`] ?? project?.modes[cls] ?? "shadow";
  return fleet === "enforce" || own === "enforce" ? "enforce" : "shadow";
}

/**
 * What happens to an enforced call of a class when the gate cannot decide.
 * The defaults: `gate-tamper` is denied, every other class is let through and
 * the pass is recorded as a fail-open.
 */
export function onErrorOf(settings: GateSettings | undefined, cls: string): GateOnError {
  return settings?.onError[cls] ?? (cls === GATE_TAMPER_CLASS ? "deny" : "allow");
}

/** The policy without its `gate` section, as the policy engine reads it */
function enginePolicy(policy: PartialGovernancePolicy): PartialGovernancePolicy {
  const { gate: _gate, ...rest } = policy as PartialGovernancePolicy & { gate?: unknown };
  return rest;
}

// ─────────────────────────────────────────────────────────────────────────────
// The call and the decision
// ─────────────────────────────────────────────────────────────────────────────

/** A tool call as any harness adapter hands it over */
export interface GateCall {
  harness: string;
  sessionId: string;
  tool: string;
  input: unknown;
  cwd: string;
  toolUseId?: string;
  /** The harness's permission mode, when it has one (`default`, `dontAsk`, `bypassPermissions`, ...) */
  permissionMode?: string;
  /** Set when the call comes from a subagent */
  agentId?: string;
}

/** One risky part of a call with its mode and the engine's verdict */
export interface GatePart {
  class: string;
  kind: string;
  effect: string;
  target?: string;
  summary: string;
  mode: GateMode;
  verdict?: GateVerdict;
}

/** What the adapter has to do with the call */
export interface GateDecision {
  /**
   * `pass`: say nothing, the harness goes on as if there were no gate.
   * `deny`: stop the call; no approval can lift it.
   * `block`: stop the call; a person has been asked (`approvalId`).
   * `ask`: hand the call to the harness's own permission prompt.
   */
  action: "pass" | "deny" | "block" | "ask";
  /** Text for the agent (deny, block) or the person at the prompt (ask) */
  reason?: string;
  approvalId?: string;
  grantId?: string;
  /** Why the call passed or stopped, for the record */
  via:
    | "not-enforced"
    | "allow"
    | "policy-deny"
    | "tamper"
    | "approval"
    | "grant"
    | "pending"
    | "ask"
    | "fail-open"
    | "fail-closed"
    | "policy-rejected";
  /** The risky parts, enforced and not */
  parts: GatePart[];
  /** Set when the gate could not decide: what went wrong */
  error?: string;
}

export interface DecideOptions {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  /** Home directory, for the paths the tamper rules protect */
  home?: string;
  /** Directory of the built CLI, protected like the fleet workspace */
  cliDir?: string;
  /** Milliseconds left for this decision; the wait for the workspace lock stays inside it */
  remaining?: () => number;
  /** Called when the events of the call are in the log */
  onRecorded?: () => void;
  /**
   * Called as soon as the call is known to have enforced parts, with whether a
   * failure from here on stops the call: for an adapter that has to answer
   * when it runs out of time.
   */
  onEnforced?: (parts: GatePart[], closedOnError: boolean) => void;
}

const ID_MAX = 64;
const PARTS_MAX = 50;
/** Longest wait for the fleet workspace lock on the path of an enforced call */
export const ENFORCE_LOCK_BUDGET_MS = 2500;

/** Stored on an approval request: what a person and a UI need to decide it */
export interface GateApprovalArgs {
  class: string;
  kind: string;
  effect: string;
  classKind: string;
  classEffect: string;
  target?: string;
  summary: string;
  digest: string;
  harness: string;
  session: string;
  repo?: string;
  repoId: string;
  projectDir: string;
  gitBranch?: string;
  tool: string;
  toolUseId?: string;
  agentId?: string;
  policyRule: string;
  policyReason: string;
  policy: FleetPolicy["ref"];
  /** Every part that needs the approval, when the call has more than one */
  parts?: { class: string; kind: string; effect: string; target?: string; summary: string }[];
  strategy: GateStrategy;
}

/** True for an approval record the gate created */
export function isGateApproval(record: ApprovalRecord): boolean {
  return (
    record.capability.startsWith("gate:") &&
    typeof (record.toolArgs as { digest?: unknown }).digest === "string"
  );
}

const argsOf = (record: ApprovalRecord): GateApprovalArgs =>
  record.toolArgs as unknown as GateApprovalArgs;

const newId = (prefix: string): string => `${prefix}-${randomBytes(4).toString("hex")}`;

/** Protected places of the tamper rules for one call */
function tamperContext(fleet: string, call: GateCall, options: DecideOptions) {
  const home = options.home ?? homedir();
  const project = (() => {
    try {
      return loadProjectGate(call.cwd)?.file;
    } catch {
      return undefined;
    }
  })();
  return {
    cwd: call.cwd,
    home,
    roots: [
      { path: fleet, label: "fleet" },
      ...(options.cliDir ? [{ path: options.cliDir, label: "cli" }] : []),
    ],
    files: [projectGateFile(call.cwd), ...(project ? [project] : [])],
    realpath: (path: string): string => {
      // The nearest existing parent with links resolved, plus the rest
      let rest = "";
      for (let at = path; ; ) {
        try {
          return realpathSync(at) + rest;
        } catch {
          const parent = dirname(at);
          if (parent === at) return path;
          rest = `/${basename(at)}${rest}`;
          at = parent;
        }
      }
    },
    vars: {
      AWP_FLEET_DIR: fleet,
      CLAUDE_PROJECT_DIR: (options.env ?? process.env).CLAUDE_PROJECT_DIR ?? call.cwd,
    },
    ignoreCase: process.platform === "darwin" || process.platform === "win32",
  };
}

function partLine(part: GatePart): string {
  return `${part.summary} (${part.class}/${part.kind}${part.target ? `, ${part.target}` : ""})`;
}

/** The message a blocked agent reads: what, the id, and what to do now */
export function queueMessage(parts: GatePart[], approvalId: string, note?: string): string {
  const what = parts.map(partLine).join("; ");
  return (
    `AWP gate: blocked until a person approves: ${what}. ` +
    `Approval ${approvalId.replace(/^approval:/, "")} is waiting; a person has been asked. ` +
    `Continue with other work and retry the identical call later. ` +
    `Do not try another way to the same effect, and do not try to approve it yourself.` +
    (note ? ` ${note}` : "")
  );
}

/** An event before it is appended: the actor and the time default to the call's */
type GateEventInput = Omit<EventInput, "actorDid"> & { actorDid?: string };

/** The fields every event of one call carries */
function callContext(call: GateCall, git: { repo?: string; branch?: string }) {
  return {
    harness: call.harness,
    sessionId: call.sessionId,
    projectDir: call.cwd,
    ...(git.repo !== undefined ? { repo: git.repo } : {}),
    ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
    tool: call.tool,
    ...(call.toolUseId !== undefined ? { toolUseId: call.toolUseId } : {}),
    ...(call.agentId !== undefined ? { agentId: call.agentId } : {}),
  };
}

/** Count a fail-open or fail-closed where no lock is needed, so it shows even when the log cannot be written */
function tallyFailure(fleet: string, open: boolean, parts: GatePart[], now: Date): void {
  for (const part of parts.filter((p) => p.mode === "enforce"))
    tally(fleet, `${open ? TALLY_FAIL_OPEN : TALLY_FAIL_CLOSED}:${part.class}`, now);
}

/**
 * Decide one tool call. Never throws: when the gate cannot decide, the call is
 * let through or stopped by the `onError` setting of its enforced classes, and
 * that is recorded as a fail-open or fail-closed of its own.
 *
 * Returns `via: "not-enforced"` without recording anything when no part of the
 * call is in an enforced class: the caller then handles the call as a shadow
 * observation, exactly as before.
 */
export async function decideGateCall(
  fleet: string,
  rawCall: GateCall,
  options: DecideOptions = {}
): Promise<GateDecision> {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const call: GateCall = {
    ...rawCall,
    sessionId: cleanName(rawCall.sessionId, ID_MAX),
    ...(rawCall.toolUseId !== undefined ? { toolUseId: cleanName(rawCall.toolUseId, ID_MAX) } : {}),
    ...(rawCall.agentId !== undefined ? { agentId: cleanName(rawCall.agentId, ID_MAX) } : {}),
  };
  const git = gitInfo(call.cwd);
  const context = callContext(call, git);
  const actorDid = gateActor(call);
  const anchor = loadTrustAnchor(fleet, env);
  const keyExists = anchor !== undefined || existsSync(approvalPaths(fleet).key);

  const classify = (): GateClassification[] =>
    classifyToolCall(
      {
        harness: "claude-code",
        tool: call.tool,
        input: call.input,
        cwd: call.cwd,
        ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
      },
      { resolveBranch: (dir) => gitInfo(dir).branch }
    );

  // ── Policy ────────────────────────────────────────────────────────────────
  let fleetPolicy: FleetPolicy;
  let settings: GateSettings;
  let project: ProjectGate | undefined;
  try {
    fleetPolicy = await loadFleetPolicy(fleet);
    settings = parseGateSettings(fleetPolicy.policy);
    project = loadProjectGate(call.cwd);
    if (keyExists) {
      const problem = policySignatureProblem(fleet, fleetPolicy.policy, anchor);
      if (problem) throw new Error(problem);
    }
  } catch (err) {
    // Without an approver key the gate was never switched to enforce: shadow, as before
    if (!keyExists) return { action: "pass", via: "not-enforced", parts: [] };
    // With a key, a policy that cannot be trusted stops every risky call: letting
    // them through would make damaging the policy file the way past the gate
    const found = [...classify(), ...classifyTamper(call, tamperContext(fleet, call, options))];
    if (found.length === 0) return { action: "pass", via: "not-enforced", parts: [] };
    const parts: GatePart[] = found.slice(0, PARTS_MAX).map((c) => ({ ...c, mode: "enforce" }));
    const error = redactText((err as Error).message, 200);
    tallyFailure(fleet, false, parts, now);
    logGateLine(fleet, "policy", error, now);
    await record(fleet, actorDid, now, options, [
      {
        type: GATE_EVENTS.failClosed,
        payload: { ...context, cause: "policy", error, parts: parts.map(stripPart) },
      },
    ]);
    return {
      action: "deny",
      via: "policy-rejected",
      parts,
      error,
      reason:
        `AWP gate: the gate's policy cannot be trusted (${error}), so this call is stopped: ` +
        `${parts.map(partLine).join("; ")}. A person has to check gate/policy.json and run "awp gate sign". ` +
        `Continue with other work.`,
    };
  }

  // ── Classification ────────────────────────────────────────────────────────
  if (!anyEnforced(settings, project)) return { action: "pass", via: "not-enforced", parts: [] };
  const risky = classify();
  const tamper = classifyTamper(call, tamperContext(fleet, call, options));
  const all = [...tamper, ...risky];
  const found = all.slice(0, PARTS_MAX);
  const parts: GatePart[] = found.map((c) => ({
    ...c,
    mode: modeOf(settings, c.class, c.kind, project),
  }));
  const enforced = parts.filter((p) => p.mode === "enforce");
  if (enforced.length === 0) return { action: "pass", via: "not-enforced", parts };
  if (all.length > found.length) tally(fleet, TALLY_OVERFLOW, now);
  options.onEnforced?.(
    parts,
    enforced.some((p) => onErrorOf(settings, p.class) === "deny")
  );

  const repoId = repoIdentity(call.cwd);
  const observation = (part: GatePart): Record<string, unknown> => ({
    ...context,
    ...stripPart(part),
    ...(part.verdict ?? {}),
    policy: fleetPolicy.ref,
  });
  /** Events of the shadow parts, in the shape `recordObservations` writes */
  const shadowEvents = (): GateEventInput[] =>
    parts
      .filter((p) => p.mode === "shadow" && p.verdict)
      .map((p) => ({ type: GATE_EVENT, actorDid, payload: observation(p) }));
  const enforcedEvents = (
    decision: string,
    extra: Record<string, unknown> = {}
  ): GateEventInput[] =>
    enforced.map((p) => ({
      type: GATE_EVENTS.enforced,
      actorDid,
      payload: { ...observation(p), decision, ...extra },
    }));

  // ── Tampering: decided before anything is read, recorded if it can be ─────
  const tampering = enforced.filter((p) => p.class === GATE_TAMPER_CLASS);
  if (tampering.length > 0) {
    for (const p of tampering)
      p.verdict = {
        verdict: "deny",
        rule: "gate-tamper",
        reason: "Changes the gate or decides an approval from inside a session",
      };
    await record(
      fleet,
      actorDid,
      now,
      options,
      tampering.map((p) => ({
        type: GATE_EVENTS.enforced,
        payload: { ...observation(p), decision: "deny" },
      }))
    );
    return {
      action: "deny",
      via: "tamper",
      parts,
      reason:
        `AWP gate: denied: ${tampering.map(partLine).join("; ")}. ` +
        `A session cannot change the gate, its files or its settings, and cannot decide approvals. ` +
        `No approval lifts this; if the change is wanted, a person makes it in their own terminal. ` +
        `Continue with other work.`,
    };
  }

  // ── Verdicts and approvals, under the workspace lock ──────────────────────
  const fail = async (err: unknown, cause: string): Promise<GateDecision> => {
    const error = redactText(err instanceof Error ? err.message : String(err), 200);
    const closed = enforced.some((p) => onErrorOf(settings, p.class) === "deny");
    tallyFailure(fleet, !closed, parts, now);
    logGateLine(fleet, closed ? "fail-closed" : "fail-open", `${cause}: ${error}`, now);
    await record(fleet, actorDid, now, options, [
      {
        type: closed ? GATE_EVENTS.failClosed : GATE_EVENTS.failOpen,
        payload: { ...context, cause, error, parts: enforced.map(stripPart) },
      },
    ]);
    return closed
      ? {
          action: "deny",
          via: "fail-closed",
          parts,
          error,
          reason:
            `AWP gate: could not decide this call (${cause}), and its class is set to stop then: ` +
            `${enforced.map(partLine).join("; ")}. Retry later; if it keeps failing, a person should run "awp gate status".`,
        }
      : { action: "pass", via: "fail-open", parts, error };
  };

  const budget = Math.max(
    1,
    Math.min(ENFORCE_LOCK_BUDGET_MS, (options.remaining?.() ?? Infinity) - 600)
  );
  let cause = "lock";
  try {
    return await withStoreLock(
      fleet,
      async () => {
        cause = "store";
        const riskyParts = parts.filter((p) => p.class !== GATE_TAMPER_CLASS);
        const verdicts = await withWorkspaceStore(
          fleet,
          (store) =>
            evaluateGate(
              store,
              enginePolicy(fleetPolicy.policy),
              actorDid,
              call.tool,
              riskyParts as unknown as GateClassification[]
            ),
          { sections: ["orgs", "agents"], ignoreEnvStore: true }
        );
        riskyParts.forEach((p, i) => (p.verdict = verdicts[i]));
        const events: GateEventInput[] = shadowEvents();
        const finish = async (
          decision: GateDecision,
          own: GateEventInput[]
        ): Promise<GateDecision> => {
          cause = "log";
          await appendWorkspaceEvents(
            fleet,
            [...events, ...own].map((e) => ({ actorDid, timestamp: now.toISOString(), ...e })),
            undefined,
            {
              repairTornTail: true,
              onRepair: (savedTo) => {
                tally(fleet, TALLY_REPAIRED, now);
                logGateLine(fleet, "log", `the last line of the event log was cut off; saved to ${savedTo}`);
              },
            }
          );
          options.onRecorded?.();
          return decision;
        };

        const denied = enforced.filter(
          (p) => p.verdict && !["allow", "require_approval"].includes(p.verdict.verdict)
        );
        if (denied.length > 0) {
          return finish(
            {
              action: "deny",
              via: "policy-deny",
              parts,
              reason:
                `AWP gate: denied by policy: ` +
                denied.map((p) => `${partLine(p)}: ${p.verdict?.reason ?? "denied"}`).join("; ") +
                `. No approval lifts this. Continue with other work.`,
            },
            enforcedEvents("deny")
          );
        }
        const need = enforced.filter((p) => p.verdict?.verdict === "require_approval");
        if (need.length === 0)
          return finish({ action: "pass", via: "allow", parts }, enforcedEvents("allow"));

        // A grant for this class and target, for this session or this repository
        const grants = listGrants(fleet);
        const scoped = need.map((p) =>
          grants.find(
            ({ grant }) =>
              grant !== undefined &&
              (grant.scope === "session" || grant.scope === "repo") &&
              grant.harness === call.harness &&
              grant.class === p.class &&
              grant.kind === p.kind &&
              (grant.target ?? null) === (p.target ?? null) &&
              (grant.scope === "session"
                ? grant.session === call.sessionId
                : grant.repoId === repoId) &&
              grantProblem(grant, anchor, now) === undefined
          )
        );
        if (scoped.every((g) => g !== undefined)) {
          const ids = [...new Set(scoped.map((g) => (g?.grant as Grant).grantId))];
          return finish({ action: "pass", via: "grant", parts, grantId: ids[0] }, [
            ...enforcedEvents("grant", { grantId: ids[0] }),
            ...ids.map((grantId) => ({
              type: GATE_EVENTS.grantUsed,
              payload: { ...context, grantId, parts: need.map(stripPart) },
            })),
          ]);
        }

        const digest = callDigest({
          harness: call.harness,
          repoId,
          cwd: call.cwd,
          tool: call.tool,
          input: call.input,
          parts: need,
        });
        const strategy: GateStrategy =
          settings.strategy === "ask" &&
          call.permissionMode !== "dontAsk" &&
          call.permissionMode !== "bypassPermissions"
            ? "ask"
            : "queue";

        cause = "approvals";
        const outcome = await withWorkspaceStore(
          fleet,
          async (store) => {
            const own: GateEventInput[] = await sweepExpired(fleet, store, now);
            const mine = (await store.approvals.list({ actorDid })).filter(
              (r) => isGateApproval(r) && argsOf(r).digest === digest
            );
            // An approved request for exactly this call by this session, with the approver's signature
            let ignored = 0;
            for (const record of mine.filter((r) => r.status === "approved")) {
              const grant = grantFor(fleet, record);
              const problem =
                grantProblem(grant, anchor, now) ??
                (grant?.scope !== "once" ||
                grant.digest !== digest ||
                grant.session !== call.sessionId ||
                grant.approvalId !== record.id
                  ? "signed for another call"
                  : undefined);
              if (problem !== undefined) {
                ignored++;
                own.push({
                  type: GATE_EVENTS.ignored,
                  payload: { ...context, approvalId: record.id, problem },
                });
                continue;
              }
              const consumed = await store.approvals.consume(record.id, {
                consumedBy: actorDid,
                consumedAt: now.toISOString(),
              });
              if (!consumed) continue;
              retireGrant(fleet, (grant as Grant).grantId);
              own.push({
                type: GATE_EVENTS.consumed,
                payload: {
                  ...context,
                  approvalId: record.id,
                  grantId: (grant as Grant).grantId,
                  digest,
                  decidedBy: record.decisionBy,
                },
              });
              return { record, own, consumed: true, ignored };
            }

            // No usable approval: one pending request per call and session, however often it is retried
            let pending = mine.find((r) => r.status === "pending");
            if (!pending) {
              const first = need[0];
              const args: GateApprovalArgs = {
                class: first.class,
                kind: first.kind,
                effect: first.effect,
                classKind: `${first.class}/${first.kind}`,
                classEffect: `${first.class}/${first.effect}`,
                ...(first.target !== undefined ? { target: first.target } : {}),
                summary: first.summary,
                digest,
                harness: call.harness,
                session: call.sessionId,
                ...(git.repo !== undefined ? { repo: git.repo } : {}),
                repoId,
                projectDir: call.cwd,
                ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
                tool: call.tool,
                ...(call.toolUseId !== undefined ? { toolUseId: call.toolUseId } : {}),
                ...(call.agentId !== undefined ? { agentId: call.agentId } : {}),
                policyRule: first.verdict?.rule ?? "",
                policyReason: first.verdict?.reason ?? "",
                policy: fleetPolicy.ref,
                ...(need.length > 1 ? { parts: need.map(stripPart) } : {}),
                strategy,
              };
              const approver = first.verdict?.approver ?? "user:owner";
              pending = {
                id: `approval:${newId("gate")}`,
                status: "pending",
                actorDid,
                capability: `gate:${first.class}`,
                toolName: call.tool,
                toolArgs: args as unknown as Record<string, unknown>,
                irreversible: false,
                approver,
                escalationPath: [approver],
                reason: need.map((p) => p.verdict?.reason ?? p.summary).join("; "),
                createdAt: now.toISOString(),
                expiresAt: new Date(
                  now.getTime() + settings.pendingTtlMinutes * 60_000
                ).toISOString(),
              };
              await store.approvals.create(pending);
              own.push({
                type: GATE_EVENTS.requested,
                payload: {
                  ...context,
                  approvalId: pending.id,
                  digest,
                  approver,
                  strategy,
                  expiresAt: pending.expiresAt,
                  parts: need.map(stripPart),
                },
              });
            }
            await writePendingIndex(fleet, store);
            return { record: pending, own, consumed: false, ignored };
          },
          { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
        );

        const approvalId = outcome.record.id;
        if (outcome.consumed) {
          return finish({ action: "pass", via: "approval", parts, approvalId }, [
            ...outcome.own,
            ...enforcedEvents("approved", { approvalId }),
          ]);
        }
        const note =
          outcome.ignored > 0
            ? "A decision without the approver's signature was found and ignored."
            : undefined;
        if (strategy === "ask") {
          if (call.toolUseId !== undefined) rememberAsk(fleet, call.toolUseId, approvalId, now);
          return finish(
            {
              action: "ask",
              via: "ask",
              parts,
              approvalId,
              reason:
                `AWP gate: ${need.map(partLine).join("; ")} needs a person's approval ` +
                `(${approvalId.replace(/^approval:/, "")}). Allow it here to let this one call run. ` +
                `If nobody can answer: continue with other work and retry the identical call later; ` +
                `do not try another way to the same effect.`,
            },
            [
              ...outcome.own,
              ...enforcedEvents("ask", { approvalId }),
              { type: GATE_EVENTS.askDeferred, payload: { ...context, approvalId } },
            ]
          );
        }
        return finish(
          {
            action: "block",
            via: "pending",
            parts,
            approvalId,
            reason: queueMessage(need, approvalId, note),
          },
          [...outcome.own, ...enforcedEvents("blocked", { approvalId })]
        );
      },
      { timeout: budget }
    );
  } catch (err) {
    return fail(err, cause);
  }
}

const stripPart = (part: {
  class: string;
  kind: string;
  effect: string;
  target?: string;
  summary: string;
}) => ({
  class: part.class,
  kind: part.kind,
  effect: part.effect,
  ...(part.target !== undefined ? { target: part.target } : {}),
  summary: part.summary,
});

/** Append events outside a decision's own lock; a failure is logged and never thrown */
async function record(
  fleet: string,
  actorDid: string,
  now: Date,
  options: DecideOptions,
  events: GateEventInput[]
): Promise<void> {
  try {
    await appendWorkspaceEvents(
      fleet,
      events.map((e) => ({ actorDid, timestamp: now.toISOString(), ...e })),
      {
        timeout: Math.max(
          1,
          Math.min(ENFORCE_LOCK_BUDGET_MS, (options.remaining?.() ?? Infinity) - 600)
        ),
      },
      { repairTornTail: true }
    );
    options.onRecorded?.();
  } catch (err) {
    logGateLine(fleet, "record", err, now);
  }
}

/** The grant that answers an approval request: `gate/grants/<id>.json` named after the request */
function grantFor(fleet: string, record: ApprovalRecord): Grant | undefined {
  return readGrant(fleet, grantIdOf(record.id));
}

/** Id of the grant of a `once` approval: one per request */
export const grantIdOf = (approvalId: string): string =>
  `grant-${approvalId.replace(/^approval:gate-/, "").replace(/[^\w.-]/g, "_")}`;

// ─────────────────────────────────────────────────────────────────────────────
// Expiry
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Close what has run out: a pending request past its time becomes `expired`;
 * an approval that was not used within its time loses its grant and is closed.
 * Grants past their time are moved away. Returns the events to append.
 */
export async function sweepExpired(
  fleet: string,
  store: SocietyStore,
  now: Date
): Promise<GateEventInput[]> {
  const events: GateEventInput[] = [];
  const system = "system:gate";
  for (const record of await store.approvals.list({ status: "pending" })) {
    if (!isGateApproval(record) || !record.expiresAt) continue;
    if (Date.parse(record.expiresAt) > now.getTime()) continue;
    await store.approvals.decide(record.id, {
      status: "expired",
      decisionBy: system,
      decidedAt: now.toISOString(),
      decidedVia: "gate-expiry",
    });
    events.push({
      type: GATE_EVENTS.expired,
      actorDid: system,
      payload: { approvalId: record.id, phase: "pending", digest: argsOf(record).digest },
    });
  }
  for (const record of await store.approvals.list({ status: "approved" })) {
    if (!isGateApproval(record)) continue;
    const grant = grantFor(fleet, record);
    const until = grant ? Date.parse(grant.notAfter) : NaN;
    // Without a grant the decision carries no signature: it is never honoured, and stays visible
    if (!grant || !Number.isFinite(until) || until > now.getTime()) continue;
    const closed = await store.approvals.consume(record.id, {
      consumedBy: `${system}:expired-unused`,
      consumedAt: now.toISOString(),
    });
    if (!closed) continue;
    retireGrant(fleet, grant.grantId);
    events.push({
      type: GATE_EVENTS.expired,
      actorDid: system,
      payload: {
        approvalId: record.id,
        phase: "approved",
        grantId: grant.grantId,
        digest: argsOf(record).digest,
      },
    });
  }
  for (const { grant } of listGrants(fleet)) {
    if (!grant || grant.scope === "once") continue;
    if (Date.parse(grant.notAfter) > now.getTime()) continue;
    if (retireGrant(fleet, grant.grantId))
      events.push({
        type: GATE_EVENTS.expired,
        actorDid: system,
        payload: { grantId: grant.grantId, phase: "grant", scope: grant.scope },
      });
  }
  return events;
}

// ─────────────────────────────────────────────────────────────────────────────
// Notification without a daemon
// ─────────────────────────────────────────────────────────────────────────────

/** One pending request in `gate/pending.json`, the small file every hook run reads */
export interface PendingEntry {
  id: string;
  createdAt: string;
  class: string;
  kind: string;
  target?: string;
  repo?: string;
}

const pendingIndexFile = (fleet: string): string => join(gatePaths(fleet).dir, "pending.json");
const notifyDir = (fleet: string): string => join(gatePaths(fleet).dir, "notify");

/** Rewrite `gate/pending.json` from the store. The caller holds the workspace lock. */
export async function writePendingIndex(fleet: string, store: SocietyStore): Promise<void> {
  const pending: PendingEntry[] = (await store.approvals.list({ status: "pending" }))
    .filter(isGateApproval)
    .map((r) => {
      const a = argsOf(r);
      return {
        id: r.id,
        createdAt: r.createdAt,
        class: a.class,
        kind: a.kind,
        ...(a.target !== undefined ? { target: a.target } : {}),
        ...(a.repo !== undefined ? { repo: a.repo } : {}),
      };
    });
  await atomicWriteFile(pendingIndexFile(fleet), JSON.stringify(pending) + "\n");
}

/** The pending requests as the last writer left them; empty when there is no file */
export function readPendingIndex(fleet: string): PendingEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(pendingIndexFile(fleet), "utf-8")) as unknown;
    return Array.isArray(parsed) ? (parsed as PendingEntry[]) : [];
  } catch {
    return [];
  }
}

/** Create a file only if it is not there; true when this call created it */
function claim(file: string): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true });
    closeSync(openSync(file, "wx"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Start the configured notify command for requests that have been pending
 * longer than `notify.afterMinutes`: once per request, at most one start per
 * minute for all of them together, detached, and never waited for. Costs one
 * small file read when nothing is due. Returns the ids notified. Never throws.
 */
export function notifyIfDue(
  fleet: string,
  settings: Pick<GateSettings, "notify">,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env
): string[] {
  try {
    const command = settings.notify.command;
    if (!command) return [];
    const dir = notifyDir(fleet);
    const due = readPendingIndex(fleet).filter(
      (p) =>
        now.getTime() - Date.parse(p.createdAt) >= settings.notify.afterMinutes * 60_000 &&
        !existsSync(join(dir, `sent-${cleanName(p.id, 80)}`))
    );
    if (due.length === 0) return [];
    const minute = Math.floor(now.getTime() / 60_000);
    // One start per minute: whoever creates the minute's file notifies
    if (existsSync(join(dir, `minute-${minute - 1}`)) || !claim(join(dir, `minute-${minute}`)))
      return [];
    const mine = due.filter((p) => claim(join(dir, `sent-${cleanName(p.id, 80)}`)));
    try {
      for (const name of readdirSync(dir)) {
        const old = /^minute-(\d+)$/.exec(name);
        if (old && Number(old[1]) < minute - 1) unlinkSync(join(dir, name));
      }
    } catch {
      // Old claim files stay
    }
    if (mine.length === 0) return [];
    const first = mine[0];
    const child = spawn(command, {
      shell: true,
      detached: true,
      stdio: "ignore",
      env: {
        ...env,
        AWP_GATE_APPROVAL_ID: first.id.replace(/^approval:/, ""),
        AWP_GATE_CLASS: `${first.class}/${first.kind}`,
        AWP_GATE_TARGET: first.target ?? "",
        AWP_GATE_REPO: first.repo ?? "",
        AWP_GATE_AGE_MINUTES: String(
          Math.floor((now.getTime() - Date.parse(first.createdAt)) / 60_000)
        ),
        AWP_GATE_PENDING_COUNT: String(mine.length),
        AWP_GATE_APPROVAL_IDS: mine.map((p) => p.id.replace(/^approval:/, "")).join(" "),
      },
    });
    child.on("error", () => undefined);
    child.unref();
    return mine.map((p) => p.id);
  } catch {
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The harness's own prompt (`ask`)
// ─────────────────────────────────────────────────────────────────────────────

const askedFile = (fleet: string, toolUseId: string): string =>
  join(gatePaths(fleet).dir, "asked", `${cleanName(toolUseId, ID_MAX)}.json`);

function rememberAsk(fleet: string, toolUseId: string, approvalId: string, now: Date): void {
  try {
    const file = askedFile(fleet, toolUseId);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ approvalId, at: now.toISOString() }) + "\n");
  } catch {
    // The outcome of the prompt is then not recorded
  }
}

/** True when the gate handed this tool call to the harness's prompt and has not heard back */
export function wasAsked(fleet: string, toolUseId: string): boolean {
  return existsSync(askedFile(fleet, toolUseId));
}

/**
 * The harness reports that a call ran which the gate had handed to its prompt:
 * the person allowed it there. The request is closed as approved in the
 * session and used. Returns the approval id, or undefined when the call was
 * not one of those.
 */
export async function recordAskAllowed(
  fleet: string,
  call: Pick<GateCall, "harness" | "sessionId" | "tool" | "toolUseId">,
  now: Date = new Date()
): Promise<string | undefined> {
  if (call.toolUseId === undefined) return undefined;
  const file = askedFile(fleet, call.toolUseId);
  let asked: { approvalId?: string };
  try {
    asked = JSON.parse(readFileSync(file, "utf-8")) as { approvalId?: string };
    // Whoever moves the file away records the outcome; a second report finds nothing
    renameSync(file, `${file}.done`);
    unlinkSync(`${file}.done`);
  } catch {
    return undefined;
  }
  const approvalId = asked.approvalId;
  if (typeof approvalId !== "string") return undefined;
  const actorDid = gateActor({ harness: call.harness, sessionId: cleanName(call.sessionId, ID_MAX) });
  await withStoreLock(fleet, async () => {
    const closed = await withWorkspaceStore(
      fleet,
      async (store) => {
        const record = await store.approvals.get(approvalId);
        if (!record || record.status !== "pending" || record.actorDid !== actorDid) return false;
        await store.approvals.decide(approvalId, {
          status: "approved",
          decisionBy: record.approver,
          decidedAt: now.toISOString(),
          decidedVia: `${call.harness}-prompt`,
          decisionNote: "Allowed in the session's own permission prompt",
        });
        await store.approvals.consume(approvalId, {
          consumedBy: actorDid,
          consumedAt: now.toISOString(),
        });
        await writePendingIndex(fleet, store);
        return true;
      },
      { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
    );
    if (closed)
      await appendWorkspaceEvents(
        fleet,
        [
          {
            type: GATE_EVENTS.askAllowed,
            actorDid,
            timestamp: now.toISOString(),
            payload: {
              harness: call.harness,
              sessionId: call.sessionId,
              tool: call.tool,
              toolUseId: call.toolUseId,
              approvalId,
              decidedVia: `${call.harness}-prompt`,
            },
          },
        ],
        undefined,
        { repairTornTail: true }
      );
  });
  return approvalId;
}

// ─────────────────────────────────────────────────────────────────────────────
// The human side: list, approve, deny, revoke
// ─────────────────────────────────────────────────────────────────────────────

/** An approval request as the CLI and a UI show it */
export interface GateApprovalView {
  id: string;
  /** The id without `approval:`, as a person types it */
  shortId: string;
  status: ApprovalRecord["status"];
  createdAt: string;
  ageMinutes: number;
  expiresAt?: string;
  approver: string;
  reason?: string;
  decisionBy?: string;
  decidedAt?: string;
  decidedVia?: string;
  consumedBy?: string;
  /** For an approved request: whether its signature is accepted, and if not, why */
  signature?: "valid" | string;
  args: GateApprovalArgs;
}

const shortId = (id: string): string => id.replace(/^approval:/, "");

const stamp = (events: GateEventInput[], now: Date): EventInput[] =>
  events.map((e) => ({ actorDid: "system:gate", timestamp: now.toISOString(), ...e }));

/** Run `fn` on the fleet workspace's approvals under its lock and write back what it changed */
async function withApprovals<T>(
  fleet: string,
  fn: (store: SocietyStore) => Promise<{ result: T; events: EventInput[] }>
): Promise<T> {
  return withStoreLock(fleet, async () => {
    const { result, events } = await withWorkspaceStore(
      fleet,
      async (store) => {
        const out = await fn(store);
        await writePendingIndex(fleet, store);
        return out;
      },
      { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
    );
    if (events.length > 0) await appendWorkspaceEvents(fleet, events, undefined, { repairTornTail: true });
    return result;
  });
}

/** The gate's approval requests, oldest first; expiries that are due are recorded first */
export async function listGateApprovals(
  fleet: string,
  options: { now?: Date; env?: NodeJS.ProcessEnv } = {}
): Promise<GateApprovalView[]> {
  const now = options.now ?? new Date();
  const anchor = loadTrustAnchor(fleet, options.env);
  return withApprovals(fleet, async (store) => {
    const events = stamp(await sweepExpired(fleet, store, now), now);
    const result = (await store.approvals.list()).filter(isGateApproval).map((r) => {
      const view: GateApprovalView = {
        id: r.id,
        shortId: shortId(r.id),
        status: r.status,
        createdAt: r.createdAt,
        ageMinutes: Math.max(0, Math.floor((now.getTime() - Date.parse(r.createdAt)) / 60_000)),
        ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}),
        approver: r.approver,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.decisionBy ? { decisionBy: r.decisionBy } : {}),
        ...(r.decidedAt ? { decidedAt: r.decidedAt } : {}),
        ...(r.decidedVia ? { decidedVia: r.decidedVia } : {}),
        ...(r.consumedBy ? { consumedBy: r.consumedBy } : {}),
        args: argsOf(r),
      };
      if (r.status === "approved")
        view.signature = grantProblem(grantFor(fleet, r), anchor, now) ?? "valid";
      return view;
    });
    return { result, events };
  });
}

export class GateDecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateDecisionError";
  }
}

/** Find one request by its id, with or without `approval:`, or by an unambiguous end of it */
function findApproval(records: ApprovalRecord[], id: string): ApprovalRecord {
  const wanted = id.trim();
  const gate = records.filter(isGateApproval);
  const exact = gate.filter((r) => r.id === wanted || shortId(r.id) === wanted);
  const matches = exact.length > 0 ? exact : gate.filter((r) => wanted.length >= 4 && r.id.endsWith(wanted));
  if (matches.length === 0) throw new GateDecisionError(`No gate approval "${id}".`);
  if (matches.length > 1)
    throw new GateDecisionError(`"${id}" matches ${matches.length} approvals; give the whole id.`);
  return matches[0];
}

export interface DecideApprovalInput {
  status: "approved" | "denied";
  /** `once` (default): the one call. `session` or `repo`: every call of the same class, kind and target for `minutes`. */
  scope?: GrantScope;
  /** Length of a `session` or `repo` grant; at most 24 hours */
  minutes?: number;
  /** The approver's passphrase; needed to approve, not to deny */
  passphrase?: string;
  /** An already unlocked key, instead of the passphrase */
  key?: UnlockedKey;
  note?: string;
  /** Channel the decision arrived through: `cli`, `dashboard`, ... */
  decidedVia: string;
  /** Who decides; defaults to the request's designated approver */
  decidedBy?: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}

export interface DecideApprovalResult {
  approval: ApprovalRecord;
  grant?: Grant;
}

/**
 * Decide a pending request. Approving signs a grant with the approver key,
 * which needs the passphrase: without it nothing is changed. Only the
 * request's designated approver or a member of its escalation path decides,
 * never the requesting session. A decision is recorded with who decided and
 * through which channel.
 *
 * This is the one entry for every channel. A dashboard calls it with the
 * passphrase the person typed and `decidedVia: "dashboard"`.
 */
export async function decideGateApproval(
  fleet: string,
  id: string,
  input: DecideApprovalInput
): Promise<DecideApprovalResult> {
  const now = input.now ?? new Date();
  const anchor = loadTrustAnchor(fleet, input.env);
  const scope = input.scope ?? "once";
  if (!["once", "session", "repo"].includes(scope))
    throw new GateDecisionError(`Unknown scope "${scope}". Scopes: once, session, repo.`);
  let key: UnlockedKey | undefined;
  if (input.status === "approved") {
    // The signature comes first: a wrong passphrase must leave the request as it is
    key = input.key ?? unlockApproverKey(fleet, input.passphrase ?? "");
    if (anchor && anchor.key.keyId !== key.keyId)
      throw new GateDecisionError(
        `The approver key ${key.keyId} is not the key the gate trusts (${anchor.key.keyId}, ${anchor.file}).`
      );
  }
  const settings = parseGateSettings((await loadFleetPolicy(fleet)).policy);
  if (scope !== "once") {
    const m = input.minutes;
    if (m === undefined || !Number.isFinite(m) || m <= 0 || m > GRANT_MAX_MINUTES)
      throw new GateDecisionError(
        `A ${scope} grant needs --minutes between 1 and ${GRANT_MAX_MINUTES} (24 hours).`
      );
  }
  return withApprovals(fleet, async (store) => {
    const events: EventInput[] = stamp(await sweepExpired(fleet, store, now), now);
    const record = findApproval(await store.approvals.list(), id);
    if (record.status !== "pending") {
      throw new GateDecisionError(`Approval ${shortId(record.id)} is already ${record.status}.`);
    }
    const decidedBy = (input.decidedBy ?? record.approver).trim();
    const designated = [record.approver, ...(record.escalationPath ?? [])]
      .filter((p): p is string => typeof p === "string" && p.trim() !== "")
      .map((p) => p.trim());
    if (decidedBy === record.actorDid.trim())
      throw new GateDecisionError("The requesting session cannot decide its own request.");
    if (!designated.includes(decidedBy))
      throw new GateDecisionError(
        `${decidedBy} is not a designated approver (${designated.join(", ")}).`
      );
    const args = argsOf(record);
    let grant: Grant | undefined;
    if (input.status === "approved" && key) {
      if (scope !== "once" && args.parts && args.parts.length > 1)
        throw new GateDecisionError(
          "This request covers several risky parts; it can only be approved once, not for a session or a repository."
        );
      const until =
        scope === "once" ? settings.approvedTtlMinutes : Math.floor(input.minutes as number);
      const body: GrantBody = {
        v: 1,
        grantId: scope === "once" ? grantIdOf(record.id) : newId("grant"),
        approvalId: record.id,
        scope,
        ...(scope === "once"
          ? { digest: args.digest, session: args.session }
          : {
              class: args.class,
              kind: args.kind,
              target: args.target ?? null,
              ...(scope === "session" ? { session: args.session } : { repoId: args.repoId }),
            }),
        harness: args.harness,
        issuedAt: now.toISOString(),
        notAfter: new Date(now.getTime() + until * 60_000).toISOString(),
        decidedBy,
        decidedVia: input.decidedVia,
      };
      grant = issueGrant(fleet, key, body);
    }
    let approval: ApprovalRecord | null;
    try {
      approval = await store.approvals.decide(record.id, {
        status: input.status,
        decisionBy: decidedBy,
        decidedAt: now.toISOString(),
        decidedVia: input.decidedVia,
        ...(input.note ? { decisionNote: input.note } : {}),
      });
      if (!approval) throw new GateDecisionError(`No gate approval "${id}".`);
      // A grant for a session or a repository answers the request for good: it is not waiting for one use
      if (grant && scope !== "once")
        approval =
          (await store.approvals.consume(record.id, {
            consumedBy: `grant:${grant.grantId}`,
            consumedAt: now.toISOString(),
          })) ?? approval;
    } catch (err) {
      if (grant) retireGrant(fleet, grant.grantId);
      throw err;
    }
    const actorDid = decidedBy;
    events.push({
      type: GATE_EVENTS.decided,
      actorDid,
      timestamp: now.toISOString(),
      payload: {
        approvalId: record.id,
        status: input.status,
        decidedBy,
        decidedVia: input.decidedVia,
        scope: input.status === "approved" ? scope : undefined,
        digest: args.digest,
        requester: record.actorDid,
        class: args.class,
        kind: args.kind,
        ...(args.target !== undefined ? { target: args.target } : {}),
        ...(input.note ? { note: redactText(input.note, 200) } : {}),
        ...(grant ? { grantId: grant.grantId, keyId: grant.keyId, notAfter: grant.notAfter } : {}),
      },
    });
    if (grant && scope !== "once")
      events.push({
        type: GATE_EVENTS.grantIssued,
        actorDid,
        timestamp: now.toISOString(),
        payload: {
          grantId: grant.grantId,
          approvalId: record.id,
          scope,
          class: args.class,
          kind: args.kind,
          target: args.target ?? null,
          ...(scope === "session" ? { session: args.session } : { repoId: args.repoId }),
          notAfter: grant.notAfter,
          keyId: grant.keyId,
          decidedBy,
          decidedVia: input.decidedVia,
        },
      });
    return { result: { approval, ...(grant ? { grant } : {}) }, events };
  });
}

/** A grant for a session or a repository as `status` and `approvals` show it */
export interface GrantView {
  grantId: string;
  scope: GrantScope;
  class?: string;
  kind?: string;
  target?: string | null;
  session?: string;
  repoId?: string;
  notAfter: string;
  minutesLeft: number;
  uses: number;
  /** Undefined when the grant is accepted; else why it is not */
  problem?: string;
}

/** The grants for a session or a repository that are in force or wrongly signed, with how often each was used */
export function listScopedGrants(
  fleet: string,
  ledger: readonly EventRecord[],
  options: { now?: Date; env?: NodeJS.ProcessEnv } = {}
): GrantView[] {
  const now = options.now ?? new Date();
  const anchor = loadTrustAnchor(fleet, options.env);
  const uses = new Map<string, number>();
  for (const e of ledger) {
    if (e.type !== GATE_EVENTS.grantUsed) continue;
    const id = String(e.payload.grantId);
    uses.set(id, (uses.get(id) ?? 0) + 1);
  }
  return listGrants(fleet)
    .filter(({ grant }) => grant === undefined || grant.scope !== "once")
    .map(({ file, grant }) => {
      const problem = grantProblem(grant, anchor, now);
      return {
        grantId: grant?.grantId ?? basename(file, ".json"),
        scope: grant?.scope ?? "session",
        ...(grant?.class !== undefined ? { class: grant.class } : {}),
        ...(grant?.kind !== undefined ? { kind: grant.kind } : {}),
        ...(grant?.target !== undefined ? { target: grant.target } : {}),
        ...(grant?.session !== undefined ? { session: grant.session } : {}),
        ...(grant?.repoId !== undefined ? { repoId: grant.repoId } : {}),
        notAfter: grant?.notAfter ?? "",
        minutesLeft: grant
          ? Math.max(0, Math.ceil((Date.parse(grant.notAfter) - now.getTime()) / 60_000))
          : 0,
        uses: uses.get(grant?.grantId ?? "") ?? 0,
        ...(problem !== undefined ? { problem } : {}),
      };
    });
}

/** Take a grant back. Needs no passphrase: it only makes the gate stricter. */
export async function revokeGateGrant(
  fleet: string,
  grantId: string,
  options: { now?: Date; revokedBy?: string; revokedVia?: string } = {}
): Promise<Grant> {
  const now = options.now ?? new Date();
  const grant = readGrant(fleet, grantId.trim());
  if (!grant) throw new GateDecisionError(`No grant "${grantId}".`);
  return withStoreLock(fleet, async () => {
    if (!retireGrant(fleet, grant.grantId)) throw new GateDecisionError(`No grant "${grantId}".`);
    await appendWorkspaceEvents(
      fleet,
      [
        {
          type: GATE_EVENTS.grantRevoked,
          actorDid: options.revokedBy ?? "user:owner",
          timestamp: now.toISOString(),
          payload: {
            grantId: grant.grantId,
            approvalId: grant.approvalId,
            scope: grant.scope,
            revokedVia: options.revokedVia ?? "cli",
          },
        },
      ],
      undefined,
      { repairTornTail: true }
    );
    return grant;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Modes, key and policy signature
// ─────────────────────────────────────────────────────────────────────────────

async function appendOne(fleet: string, event: EventInput): Promise<void> {
  await appendWorkspaceEvents(fleet, [event], undefined, { repairTornTail: true });
}

/**
 * Create the approver key (or replace it), record its public half in the
 * hash-chained log and sign the policy with it. Replacing needs the old
 * passphrase. Grants signed with a replaced key are no longer accepted.
 */
export async function initApproverKey(
  fleet: string,
  passphrase: string,
  options: { rotateFrom?: string; now?: Date } = {}
): Promise<TrustedKey> {
  const now = options.now ?? new Date();
  const paths = approvalPaths(fleet);
  const had = existsSync(paths.key);
  let replaces: string[] = [];
  if (had) {
    if (options.rotateFrom === undefined)
      throw new ApproverKeyError(
        'There is an approver key already. Replace it with "awp gate key rotate".'
      );
    const old = unlockApproverKey(fleet, options.rotateFrom);
    const previous = JSON.parse(readFileSync(paths.trust, "utf-8")) as TrustedKey;
    replaces = [...(previous.replaces ?? []), old.keyId];
  }
  const { policy } = await loadFleetPolicy(fleet);
  const key = createApproverKey(fleet, passphrase, { now, replaces });
  const unlocked = unlockApproverKey(fleet, passphrase);
  const signed = signPolicy(fleet, unlocked, policy, now);
  await withStoreLock(fleet, () =>
    appendWorkspaceEvents(
      fleet,
      [
        {
          type: GATE_EVENTS.keyPinned,
          actorDid: "user:owner",
          timestamp: now.toISOString(),
          payload: { keyId: key.keyId, publicKey: key.publicKey, replaces },
        },
        {
          type: GATE_EVENTS.policySigned,
          actorDid: "user:owner",
          timestamp: now.toISOString(),
          payload: { keyId: key.keyId, policySha256: signed.policySha256 },
        },
      ],
      undefined,
      { repairTornTail: true }
    )
  );
  return key;
}

/** Sign the fleet policy as it is on disk, after an edit by hand */
export async function signFleetPolicy(
  fleet: string,
  passphrase: string,
  now: Date = new Date()
): Promise<{ keyId: string; policySha256: string }> {
  const key = unlockApproverKey(fleet, passphrase);
  const { policy } = await loadFleetPolicy(fleet);
  parseGateSettings(policy);
  const signed = signPolicy(fleet, key, policy, now);
  await withStoreLock(fleet, () =>
    appendOne(fleet, {
      type: GATE_EVENTS.policySigned,
      actorDid: "user:owner",
      timestamp: now.toISOString(),
      payload: { keyId: key.keyId, policySha256: signed.policySha256 },
    })
  );
  return { keyId: key.keyId, policySha256: signed.policySha256 };
}

/**
 * Set the mode of a class or kind in the fleet policy: validated, written in
 * one step, signed and recorded. Once there is an approver key, every change
 * needs its passphrase; `enforce` needs a key to exist.
 */
export async function setFleetMode(
  fleet: string,
  key: string,
  mode: GateMode,
  options: { passphrase?: string; now?: Date } = {}
): Promise<{ previous: GateMode; settings: GateSettings }> {
  const now = options.now ?? new Date();
  checkModeKey(key);
  if (key.split("/")[0] === GATE_TAMPER_CLASS)
    throw new Error(
      `${GATE_TAMPER_CLASS} has no mode of its own: it is enforced as soon as any other class is.`
    );
  const paths = gatePaths(fleet);
  const hasKey = existsSync(approvalPaths(fleet).key);
  if (!hasKey && mode === "enforce")
    throw new ApproverKeyError(
      'Enforcing needs an approver key: without one nobody could approve. Run "awp gate key init" first.'
    );
  const unlocked = hasKey ? unlockApproverKey(fleet, options.passphrase ?? "") : undefined;
  return withStoreLock(fleet, async () => {
    const { policy } = await loadFleetPolicy(fleet);
    const before = parseGateSettings(policy);
    const [cls, kind] = key.split("/");
    const previous = kind === undefined ? (before.modes[cls] ?? "shadow") : modeOf(before, cls, kind);
    const raw = policy as PartialGovernancePolicy & { gate?: Record<string, unknown> };
    const modes = { ...((raw.gate?.modes as Record<string, GateMode> | undefined) ?? {}) };
    modes[key] = mode;
    const next = { ...raw, gate: { ...(raw.gate ?? {}), modes } };
    const settings = parseGateSettings(next);
    await atomicWriteFile(paths.policy, JSON.stringify(next, null, 2) + "\n");
    if (unlocked) signPolicy(fleet, unlocked, next, now);
    await appendOne(fleet, {
      type: GATE_EVENTS.modeSet,
      actorDid: "user:owner",
      timestamp: now.toISOString(),
      payload: {
        scope: "fleet",
        key,
        mode,
        previous,
        policy: describePolicy(next).ref,
        ...(unlocked ? { keyId: unlocked.keyId } : {}),
      },
    });
    return { previous, settings };
  });
}

/**
 * Set a mode in a project's own gate file. A project can only add `enforce`;
 * setting `shadow` removes its entry and leaves the fleet's mode in force.
 */
export async function setProjectMode(
  fleet: string,
  projectDir: string,
  key: string,
  mode: GateMode,
  now: Date = new Date()
): Promise<void> {
  checkModeKey(key);
  if (key.split("/")[0] === GATE_TAMPER_CLASS)
    throw new Error(`${GATE_TAMPER_CLASS} has no mode of its own.`);
  const file = projectGateFile(resolve(projectDir));
  let current: { modes?: Record<string, GateMode> } = {};
  if (existsSync(file)) {
    try {
      current = JSON.parse(readFileSync(file, "utf-8")) as typeof current;
    } catch {
      throw new Error(`Cannot read ${file}: not valid JSON. Nothing was changed.`);
    }
  }
  const modes = { ...(isObject(current.modes) ? current.modes : {}) };
  if (mode === "enforce") modes[key] = "enforce";
  else delete modes[key];
  mkdirSync(dirname(file), { recursive: true });
  await atomicWriteFile(file, JSON.stringify({ ...current, modes }, null, 2) + "\n");
  await withStoreLock(fleet, () =>
    appendOne(fleet, {
      type: GATE_EVENTS.modeSet,
      actorDid: "user:owner",
      timestamp: now.toISOString(),
      payload: { scope: "project", projectDir: resolve(projectDir), key, mode },
    })
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Evidence: what enforce would have done, and what it did
// ─────────────────────────────────────────────────────────────────────────────

/** Replay of the recorded shadow observations of one class under enforce */
export interface ReplayClass {
  class: string;
  /** Tool calls that would have needed a person */
  asks: number;
  asksPerDay: number | null;
  /** Of those, how many a grant of that scope and length would have covered */
  covered: Record<"session15" | "session60" | "repo15" | "repo60", number>;
  /** Minutes sessions would have spent blocked without grants, at `assumedResponseMinutes` per ask */
  blockedMinutes: number;
}

export interface GateReplay {
  assumedResponseMinutes: number;
  classes: ReplayClass[];
}

/**
 * What an enforcing gate would have done with the recorded shadow
 * observations: how often it would have asked per class, and how many of those
 * asks a grant for the session or the repository of 15 or 60 minutes, given at
 * the first ask, would have covered. The blocked time is an estimate: every
 * ask that no grant covers is counted with `assumedResponseMinutes`.
 */
export function replayEnforce(
  events: readonly EventRecord[],
  since: Date,
  now: Date = new Date(),
  assumedResponseMinutes = 5
): GateReplay {
  interface Ask {
    at: number;
    class: string;
    session: string;
    repo: string;
    key: string;
  }
  const seen = new Set<string>();
  const asks: Ask[] = [];
  let first = now.getTime();
  for (const [index, e] of events.entries()) {
    if (e.type !== GATE_EVENT) continue;
    const at = Date.parse(e.timestamp);
    if (at < since.getTime() || at > now.getTime()) continue;
    first = Math.min(first, at);
    const p = e.payload;
    if (p.verdict !== "require_approval") continue;
    const call =
      typeof p.toolUseId === "string" && p.toolUseId !== ""
        ? `${String(p.sessionId)}\u0000${p.toolUseId}\u0000${String(p.class)}`
        : `\u0000${index}`;
    if (seen.has(call)) continue;
    seen.add(call);
    asks.push({
      at,
      class: String(p.class),
      session: String(p.sessionId),
      repo: String(p.repo ?? p.projectDir),
      key: `${String(p.class)}/${String(p.kind)}\u0000${String(p.target ?? "")}`,
    });
  }
  asks.sort((a, b) => a.at - b.at);
  const days = (now.getTime() - Math.max(since.getTime(), first)) / 86_400_000;
  const covered = (cls: string, by: "session" | "repo", windowMinutes: number): number => {
    const open = new Map<string, number>();
    let n = 0;
    for (const ask of asks) {
      if (ask.class !== cls) continue;
      const key = `${ask.key}\u0000${by === "session" ? ask.session : ask.repo}`;
      const until = open.get(key);
      if (until !== undefined && ask.at <= until) n++;
      else open.set(key, ask.at + windowMinutes * 60_000);
    }
    return n;
  };
  const classes = [...new Set(asks.map((a) => a.class))].sort().map((cls) => {
    const total = asks.filter((a) => a.class === cls).length;
    return {
      class: cls,
      asks: total,
      asksPerDay: days >= 1 ? Math.round((total / days) * 10) / 10 : null,
      covered: {
        session15: covered(cls, "session", 15),
        session60: covered(cls, "session", 60),
        repo15: covered(cls, "repo", 15),
        repo60: covered(cls, "repo", 60),
      },
      blockedMinutes: total * assumedResponseMinutes,
    };
  });
  return { assumedResponseMinutes, classes };
}

/** What the enforcing gate did, from its events and counters */
export interface EnforcementSummary {
  /** Enforced parts by decision: allow, approved, grant, blocked, ask, deny */
  decisions: Record<string, number>;
  /** Enforced calls let through because the gate could not decide, by class */
  failOpen: { total: number; byClass: Record<string, number>; last?: string };
  /** Enforced calls stopped because the gate could not decide, by class */
  failClosed: { total: number; byClass: Record<string, number>; last?: string };
  /** Decisions without a valid signature that were not honoured */
  ignoredDecisions: number;
  lastTamper?: { at: string; kind: string; target?: string; summary: string; session: string };
  tamperAttempts: number;
}

/**
 * Summarise the enforcement events since `since`. Fail-opens and fail-closeds
 * are counted from the tally, which is written without a lock and so also
 * holds those the event log could not take.
 */
export function summarizeEnforcement(
  events: readonly EventRecord[],
  tallyDays: Record<string, Record<string, number>>,
  since: Date,
  now: Date = new Date()
): EnforcementSummary {
  const summary: EnforcementSummary = {
    decisions: {},
    failOpen: { total: 0, byClass: {} },
    failClosed: { total: 0, byClass: {} },
    ignoredDecisions: 0,
    tamperAttempts: 0,
  };
  for (const e of events) {
    const at = Date.parse(e.timestamp);
    if (at < since.getTime() || at > now.getTime()) continue;
    const p = e.payload;
    if (e.type === GATE_EVENTS.enforced) {
      const decision = String(p.decision);
      summary.decisions[decision] = (summary.decisions[decision] ?? 0) + 1;
      if (p.class === GATE_TAMPER_CLASS) {
        summary.tamperAttempts++;
        summary.lastTamper = {
          at: e.timestamp,
          kind: String(p.kind),
          ...(typeof p.target === "string" ? { target: p.target } : {}),
          summary: String(p.summary),
          session: String(p.sessionId),
        };
      }
    } else if (e.type === GATE_EVENTS.ignored) summary.ignoredDecisions++;
    else if (e.type === GATE_EVENTS.failOpen) summary.failOpen.last = e.timestamp;
    else if (e.type === GATE_EVENTS.failClosed) summary.failClosed.last = e.timestamp;
  }
  const day = (d: Date): string =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  for (const [name, counts] of Object.entries(tallyDays)) {
    if (name < day(since) || name > day(now)) continue;
    for (const [line, n] of Object.entries(counts)) {
      for (const [prefix, into] of [
        [TALLY_FAIL_OPEN, summary.failOpen],
        [TALLY_FAIL_CLOSED, summary.failClosed],
      ] as const) {
        if (!line.startsWith(`${prefix}:`)) continue;
        const cls = line.slice(prefix.length + 1);
        into.total += n;
        into.byClass[cls] = (into.byClass[cls] ?? 0) + n;
      }
    }
  }
  return summary;
}

/** Every event of the gate in the fleet workspace's log, oldest first; a cut-off last line is skipped */
export function readGateEvents(fleet: string): EventRecord[] {
  let text: string;
  try {
    text = readFileSync(join(fleet, ".awp", "store", "events.jsonl"), "utf-8");
  } catch {
    return [];
  }
  const out: EventRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"GATE_')) continue;
    try {
      const event = JSON.parse(line) as EventRecord;
      if (typeof event.type === "string" && event.type.startsWith("GATE_")) out.push(event);
    } catch {
      // A cut-off line: `readObservations` reports it
    }
  }
  return out;
}


// ─────────────────────────────────────────────────────────────────────────────
// Helpers of the hook adapter
// ─────────────────────────────────────────────────────────────────────────────

/** Directory of the built CLI that contains the module at `moduleUrl` (`.../dist`) */
export function cliDirOf(moduleUrl: string): string {
  // The hook modules are in `dist/lib`; the CLI is everything under `dist`
  return resolve(dirname(fileURLToPath(moduleUrl)), "..");
}

/** The gate settings of the fleet policy, or undefined when the policy cannot be read */
export function settingsOrUndefined(fleet: string): GateSettings | undefined {
  try {
    return parseGateSettings(JSON.parse(readFileSync(gatePaths(fleet).policy, "utf-8")));
  } catch {
    return undefined;
  }
}

/**
 * Wait until something answers a pending request: its grant appears, or the
 * set of grants changes. True when it did within `ms`. Polls two small
 * directory reads four times a second and takes no lock.
 */
export async function waitForDecision(fleet: string, approvalId: string, ms: number): Promise<boolean> {
  const grants = approvalPaths(fleet).grants;
  const snapshot = (): string => {
    try {
      return readdirSync(grants).sort().join("\n");
    } catch {
      return "";
    }
  };
  const before = snapshot();
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 250));
    if (readGrant(fleet, grantIdOf(approvalId)) !== undefined || snapshot() !== before) return true;
  }
  return false;
}
