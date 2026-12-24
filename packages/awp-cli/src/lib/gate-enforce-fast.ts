/**
 * The part of the enforcing gate that runs on every tool call of a session
 * with the enforcing hook: the settings, the modes, the tamper rules' context
 * and the check whether a call is enforced at all. Like `gate-fast.ts` it uses
 * the file system only and loads neither the store nor the policy engine, so
 * a call in no enforced class costs what it costs in shadow mode.
 */

import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { MANIFEST_PATH } from "@agent-workspace/core";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyToolCall,
  GATE_KINDS,
  redactText,
  type GateClassification,
} from "@agent-workspace/utils/gate";
import {
  approvalPaths,
  GRANT_MAX_MINUTES,
  loadTrustAnchor,
  policySignatureProblem,
  readGrant,
  SYSTEM_TRUST_FILE,
  type TrustAnchor,
} from "@agent-workspace/utils/gate-approval";
import {
  classifyTamper,
  GATE_TAMPER_CLASS,
  GATE_TAMPER_KINDS,
} from "@agent-workspace/utils/gate-tamper";
import { readChainIndex, type ChainIndex } from "./gate-chain.js";
import {
  cleanName,
  gatePaths,
  gitCommonDir,
  gitInfo,
  inInstalledRepo,
  installedIncludeFiles,
  logGateLine,
  lowerHost,
  repoIdentity,
  tally,
} from "./gate-fast.js";
import type { GateVerdict } from "./gate.js";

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
/** Suffix of the counter of calls, next to the counters by class (`!failopen:<class>`) */
export const TALLY_CALL = ".call";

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
  /** How long a denial holds for the same call by the same session */
  deniedTtlMinutes: number;
  notify: { command?: string; afterMinutes: number };
  /**
   * Classes single projects enforce on their own, by project directory. They
   * are part of the signed fleet policy, so nothing in the project can take
   * them back.
   */
  projects: Record<string, { modes: Record<string, GateMode>; repoId?: string }>;
}

export const GATE_DEFAULTS = {
  strategy: "queue" as GateStrategy,
  waitSeconds: 0,
  pendingTtlMinutes: 24 * 60,
  approvedTtlMinutes: 60,
  deniedTtlMinutes: 60,
  notifyAfterMinutes: 10,
};

export const isObject = (value: unknown): value is Record<string, unknown> =>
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
    throw new Error(
      `gate.${name} must be a number of minutes greater than 0 and at most ${max}${value === 0 ? "; 0 is not accepted, for the shortest time give a fraction such as 0.1" : ""}`
    );
  return value;
}

function parseModes(value: unknown, name: string): Record<string, GateMode> {
  const modes: Record<string, GateMode> = {};
  if (value === undefined) return modes;
  if (!isObject(value)) throw new Error(`${name} must be an object`);
  for (const [key, mode] of Object.entries(value)) {
    checkModeKey(key);
    if (mode !== "shadow" && mode !== "enforce")
      throw new Error(`${name}["${key}"] must be "shadow" or "enforce"`);
    modes[key] = mode;
  }
  return modes;
}

/** Read the `gate` section of a policy. Throws on a value it does not know: a typo must not mean "shadow". */
export function parseGateSettings(policy: unknown): GateSettings {
  const gate = isObject(policy) ? policy.gate : undefined;
  if (gate !== undefined && !isObject(gate)) throw new Error("gate must be an object");
  const g = gate ?? {};
  const modes = parseModes(g.modes, "gate.modes");
  const projects: GateSettings["projects"] = {};
  if (g.projects !== undefined) {
    if (!isObject(g.projects)) throw new Error("gate.projects must be an object");
    for (const [dir, entry] of Object.entries(g.projects)) {
      if (!dir.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(dir))
        throw new Error(`gate.projects names "${dir}", which is not an absolute path`);
      if (!isObject(entry)) throw new Error(`gate.projects["${dir}"] must be an object`);
      if (entry.repoId !== undefined && typeof entry.repoId !== "string")
        throw new Error(`gate.projects["${dir}"].repoId must be a string`);
      projects[dir] = {
        modes: parseModes(entry.modes, `gate.projects["${dir}"].modes`),
        ...(typeof entry.repoId === "string" ? { repoId: entry.repoId } : {}),
      };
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
    deniedTtlMinutes: minutes(
      g.deniedTtlMinutes,
      GATE_DEFAULTS.deniedTtlMinutes,
      "deniedTtlMinutes",
      30 * 24 * 60
    ),
    projects,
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
  /** The project's own gate file, when it has one */
  file?: string;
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

const inside = (dir: string, parent: string): boolean =>
  dir === parent || dir.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

/**
 * What the project that contains `dir` enforces on its own: its entries in the
 * signed fleet policy (by its directory, and by its repository so that another
 * clone or worktree is covered too) together with its own `.awp/gate.json`.
 * The file can add to the entries and never takes one back. Throws when the
 * file is there and cannot be read.
 */
export function projectGateFor(settings: GateSettings, dir: string): ProjectGate | undefined {
  const own = loadProjectGate(dir);
  const modes: Record<string, GateMode> = {};
  const entries = Object.entries(settings.projects);
  if (entries.length > 0) {
    const at = resolve(dir);
    let real = at;
    try {
      real = realpathSync(at);
    } catch {
      // A directory that is gone: its path as given
    }
    let repoId: string | undefined;
    let common: string | undefined;
    for (const [projectDir, entry] of entries) {
      const hit =
        inside(at, projectDir) ||
        inside(real, projectDir) ||
        (entry.repoId !== undefined &&
          entry.repoId.startsWith("git:") &&
          (repoId ??= repoIdentity(at)) === `git:${lowerHost(entry.repoId.slice(4))}`) ||
        // A repository without an origin is known by its git directory, which its worktrees share
        (entry.repoId !== undefined &&
          entry.repoId.startsWith("path:") &&
          (common ??= gitCommonDir(at) ?? "") !== "" &&
          gitCommonDir(projectDir) === common);
      if (!hit) continue;
      for (const [key, mode] of Object.entries(entry.modes))
        if (mode === "enforce") modes[key] = "enforce";
    }
  }
  for (const [key, mode] of Object.entries(own?.modes ?? {}))
    if (mode === "enforce") modes[key] = "enforce";
  if (own === undefined && Object.keys(modes).length === 0) return undefined;
  return { ...(own ? { file: own.file } : {}), modes };
}

/** True when the fleet or any project in its policy enforces a class or kind */
export function anyEnforcedAnywhere(settings: GateSettings): boolean {
  return (
    Object.values(settings.modes).includes("enforce") ||
    Object.values(settings.projects).some((p) => Object.values(p.modes).includes("enforce"))
  );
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

// ─────────────────────────────────────────────────────────────────────────────
// The call, and whether any part of it is enforced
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
  /** What the tamper rules matched, for the message to the session; not stored */
  matched?: string;
  /** For a push: where it goes; part of the digest and of a grant */
  dest?: string;
}

const ID_MAX = 64;
/** Risky parts handled for one call */
export const PARTS_MAX = 50;

/** Protected places of the tamper rules for one call */
function tamperContext(
  fleet: string,
  call: GateCall,
  options: { env?: NodeJS.ProcessEnv; home?: string; cliDir?: string }
) {
  const home = options.home ?? homedir();
  const trustFile = (options.env ?? process.env).AWP_GATE_TRUST_FILE || SYSTEM_TRUST_FILE;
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
    // What gives the worktrees Claude Code creates the hook entry
    leafFiles: installedIncludeFiles(fleet, call.cwd),
    installedRepo: (dir: string): boolean => inInstalledRepo(fleet, dir),
    trustFile,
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

export const stripPart = (part: {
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

/** Read `gate/policy.json` of the fleet workspace as it is on disk */
export function readPolicySync(fleet: string): Record<string, unknown> {
  const file = gatePaths(fleet).policy;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch (err) {
    throw new Error(
      `Cannot read the fleet policy ${file}: ${err instanceof SyntaxError ? "not valid JSON" : (err as Error).message}`
    );
  }
  if (!isObject(parsed)) throw new Error(`Cannot read the fleet policy ${file}: not a JSON object`);
  return parsed;
}

/** Why a call is stopped, or let through, without a decision on its merits */
export type RejectCause =
  /** The policy is missing, damaged, unsigned, or older than one the event log knows */
  | "policy"
  /** The approver key the event log pinned is gone or was replaced */
  | "key"
  /** There is no usable fleet workspace */
  | "fleet"
  /** The command line or the hook input is longer than what is read */
  | "too-large"
  /** The call has more risky parts than are handled for one call */
  | "too-many-parts"
  /** The hook input cannot be read */
  | "unreadable";

/** Class of a call that could not be looked at, in counters and events */
export const UNCHECKED_CLASS = "unchecked";

/** What the first look at a call found */
export type GateTriage =
  /** No part of the call is in an enforced class: it is a shadow observation, as before */
  | { kind: "shadow" }
  /**
   * The gate cannot decide this call. With `hold` it is stopped whatever the
   * settings say; without, each class's `onError` decides.
   */
  | {
      kind: "rejected";
      parts: GatePart[];
      error: string;
      cause: RejectCause;
      hold: boolean;
      /** The settings, when the policy could be read and trusted */
      settings?: GateSettings;
    }
  /** At least one part is enforced */
  | {
      kind: "enforced";
      policy: Record<string, unknown>;
      settings: GateSettings;
      parts: GatePart[];
      /** Risky parts beyond `PARTS_MAX` that are in no enforced class */
      more: number;
      anchor: TrustAnchor | undefined;
      git: { repo?: string; branch?: string };
      chain: ChainIndex;
    };

/** The call with its ids cut and cleaned as they are stored */
export function cleanCall(call: GateCall): GateCall {
  return {
    ...call,
    sessionId: cleanName(call.sessionId, ID_MAX),
    ...(call.toolUseId !== undefined ? { toolUseId: cleanName(call.toolUseId, ID_MAX) } : {}),
    ...(call.agentId !== undefined ? { agentId: cleanName(call.agentId, ID_MAX) } : {}),
  };
}

export interface TriageOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  cliDir?: string;
  now?: Date;
  /**
   * Set by the enforcing hook: a fleet workspace that is missing is then an
   * error, not "the gate was never set up".
   */
  fleetRequired?: boolean;
  /** The call could not be looked at: why, and what to call it */
  unchecked?: { cause: "too-large" | "unreadable"; summary: string };
}

/** The policy and whether it can be followed */
type PolicyState =
  | { state: "trusted"; policy: Record<string, unknown>; settings: GateSettings }
  /** Never set up for enforcing: no key now, and none the event log knows of */
  | { state: "none" }
  | { state: "broken"; cause: "policy" | "key"; error: string };

function policyState(
  fleet: string,
  anchor: TrustAnchor | undefined,
  chain: ChainIndex
): PolicyState {
  const pinned = chain.keyIds.length > 0;
  const keyExists = anchor !== undefined || existsSync(approvalPaths(fleet).key);
  if (pinned && anchor === undefined)
    return {
      state: "broken",
      cause: "key",
      error:
        "the approver key the event log recorded is gone (gate/approver.json); a person restores it from a backup or sets the gate up again with awp gate key init",
    };
  if (
    pinned &&
    anchor?.source === "fleet" &&
    anchor.key.keyId !== chain.keyIds[chain.keyIds.length - 1]
  )
    return {
      state: "broken",
      cause: "key",
      error: `the approver key in gate/approver.json (${anchor.key.keyId}) is not the one the event log recorded last (${chain.keyIds[chain.keyIds.length - 1]})`,
    };
  try {
    const policy = readPolicySync(fleet);
    const settings = parseGateSettings(policy);
    if (keyExists || pinned) {
      const problem = policySignatureProblem(fleet, policy, anchor, chain.policyVersion);
      if (problem) throw new Error(problem);
    }
    return { state: "trusted", policy, settings };
  } catch (err) {
    if (!keyExists && !pinned) return { state: "none" };
    return { state: "broken", cause: "policy", error: redactText((err as Error).message, 200) };
  }
}

/**
 * The settings of a policy that can be followed; undefined otherwise. For what
 * runs a command or changes behaviour on the policy's word (the notification,
 * the wait for a decision): only a policy whose signature verifies counts.
 */
export function trustedSettings(
  fleet: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date()
): GateSettings | undefined {
  const anchor = loadTrustAnchor(fleet, env);
  if (anchor === undefined) return undefined;
  const state = policyState(fleet, anchor, readChainIndex(fleet, now));
  return state.state === "trusted" ? state.settings : undefined;
}

/**
 * Look at a call: is any part of it in an enforced class? Reads the policy,
 * its signature, the event log's index and the project's gate file, and
 * classifies the call. Never throws.
 *
 * With an approver key, now or ever according to the event log, a policy that
 * is missing, damaged, does not match its signature or is older than the
 * newest signed one stops every risky call: letting them through would make
 * damaging or restoring a file the way past the gate. Without any key a
 * policy that cannot be read means the gate was never switched on: shadow, as
 * before.
 *
 * Every risky part's mode is looked at before the list is cut to `PARTS_MAX`:
 * a call with more enforced parts than that is stopped, not let through.
 */
export function triageGateCall(
  fleet: string,
  call: GateCall,
  options: TriageOptions = {}
): GateTriage {
  const env = options.env ?? process.env;
  const git = gitInfo(call.cwd);
  let riskyParts: GateClassification[] | undefined;
  const risky = (): GateClassification[] =>
    (riskyParts ??= options.unchecked
      ? []
      : classifyToolCall(
          {
            harness: "claude-code",
            tool: call.tool,
            input: call.input,
            cwd: call.cwd,
            ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
          },
          { resolveBranch: (dir) => gitInfo(dir).branch }
        ));
  let tamperParts: ReturnType<typeof classifyTamper> | undefined;
  const tamper = (): ReturnType<typeof classifyTamper> =>
    (tamperParts ??= options.unchecked
      ? []
      : classifyTamper(call, tamperContext(fleet, call, options)));
  // A call in no class is nobody's business: neither the policy nor the event log is read for it
  if (!options.unchecked && tamper().length === 0 && risky().length === 0)
    return { kind: "shadow" };
  const anchor = loadTrustAnchor(fleet, env);
  const chain = readChainIndex(fleet, options.now);
  if (chain.cutBack !== undefined) logGateLine(fleet, "event-log", chain.cutBack, options.now);
  /** The call that could not be looked at, as one part */
  const uncheckedPart = (): GatePart[] =>
    options.unchecked
      ? [
          {
            class: UNCHECKED_CLASS,
            kind: options.unchecked.cause,
            effect: "unknown",
            summary: options.unchecked.summary,
            mode: "enforce",
          },
        ]
      : [];
  const allEnforced = (): GatePart[] =>
    options.unchecked
      ? uncheckedPart()
      : [...tamper(), ...risky()]
          .slice(0, PARTS_MAX)
          .map((c) => ({ ...c, mode: "enforce" as const }));

  const state = policyState(fleet, anchor, chain);
  const noFleet = options.fleetRequired === true && !existsSync(join(fleet, MANIFEST_PATH));
  if (state.state === "broken") {
    const parts = allEnforced();
    if (parts.length === 0) return { kind: "shadow" };
    return { kind: "rejected", parts, error: state.error, cause: state.cause, hold: true };
  }
  if (state.state === "none") {
    if (!noFleet) return { kind: "shadow" };
    // The enforcing hook without a fleet workspace: nothing says what is enforced
    const parts = allEnforced();
    if (parts.length === 0) return { kind: "shadow" };
    return {
      kind: "rejected",
      parts,
      error: `there is no fleet workspace at ${fleet}`,
      cause: "fleet",
      hold: false,
    };
  }
  const { policy, settings } = state;
  let project: ProjectGate | undefined;
  try {
    project = projectGateFor(settings, call.cwd);
  } catch (err) {
    const parts = allEnforced();
    if (parts.length === 0) return { kind: "shadow" };
    return {
      kind: "rejected",
      parts,
      error: redactText((err as Error).message, 200),
      cause: "policy",
      hold: true,
      settings,
    };
  }
  if (options.unchecked) {
    // The fleet's projects all count, since the call may not say where it
    // runs; the project's own file counts for the directory the hook runs in
    if (!anyEnforcedAnywhere(settings) && !anyEnforced(settings, project))
      return { kind: "shadow" };
    return {
      kind: "rejected",
      parts: uncheckedPart(),
      error: options.unchecked.summary,
      cause: options.unchecked.cause,
      hold: true,
      settings,
    };
  }
  if (!anyEnforced(settings, project)) return { kind: "shadow" };
  const all: GatePart[] = [...tamper(), ...risky()].map((c) => ({
    ...c,
    mode: modeOf(settings, c.class, c.kind, project),
  }));
  const enforced = all.filter((p) => p.mode === "enforce");
  if (enforced.length === 0) return { kind: "shadow" };
  if (noFleet)
    return {
      kind: "rejected",
      parts: enforced.slice(0, PARTS_MAX),
      error: `the fleet workspace at ${fleet} has lost its marker (.awp/workspace.json)`,
      cause: "fleet",
      hold: false,
      settings,
    };
  if (enforced.length > PARTS_MAX)
    return {
      kind: "rejected",
      parts: enforced.slice(0, PARTS_MAX),
      error: `the call has ${enforced.length} parts in enforced classes; at most ${PARTS_MAX} are handled`,
      cause: "too-many-parts",
      hold: true,
      settings,
    };
  // Every enforced part, and as many of the others as fit
  const parts = [...enforced, ...all.filter((p) => p.mode !== "enforce")].slice(0, PARTS_MAX);
  return {
    kind: "enforced",
    policy,
    settings,
    parts,
    more: all.length - parts.length,
    anchor,
    git,
    chain,
  };
}

/**
 * Where a push to `remote` from `dir` goes: the remote's push URL as git
 * resolves it (with `pushurl` and `url.*.insteadOf`), without scheme and user
 * part, and the remote's push refspecs when it has any. Two short git calls.
 * A remote git cannot resolve gives `unresolved`.
 */
export function pushDestination(dir: string, remote: string): string {
  const git = (...args: string[]): string | undefined => {
    try {
      return execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf-8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      });
    } catch {
      return undefined;
    }
  };
  const clean = (url: string): string =>
    url
      .trim()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .replace(/^[^@/]*@/, "")
      // `host:path` of an ssh remote is the same place as `host/path`
      .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
      .replace(/\.git\/?$/, "")
      .replace(/\/+$/, "");
  const urls = (git("remote", "get-url", "--push", "--all", remote) ?? "")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((url) => lowerHost(clean(url)));
  if (urls.length === 0) return "unresolved";
  const refspecs = (git("config", "--get-all", `remote.${remote}.push`) ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return redactText(
    urls.join(" ") + (refspecs.length > 0 ? ` push=${refspecs.join(",")}` : ""),
    400
  );
}

/** Count a fail-open or fail-closed where no lock is needed, so it shows even when the log cannot be written */
export function tallyFailure(fleet: string, open: boolean, parts: GatePart[], now: Date): void {
  tallyFailedCall(
    fleet,
    open,
    parts.filter((p) => p.mode === "enforce").map((p) => p.class),
    now
  );
}

/** Count one call the gate could not decide: once in all, and once for each class it has a part in */
export function tallyFailedCall(
  fleet: string,
  open: boolean,
  classes: readonly string[],
  now?: Date
): void {
  if (classes.length === 0) return;
  const prefix = open ? TALLY_FAIL_OPEN : TALLY_FAIL_CLOSED;
  tally(fleet, `${prefix}${TALLY_CALL}`, now);
  for (const cls of new Set(classes)) tally(fleet, `${prefix}:${cls}`, now);
}

/** Id of the grant of a `once` approval: one per request */
export const grantIdOf = (approvalId: string): string =>
  `grant-${approvalId.replace(/^approval:gate-/, "").replace(/[^\w.-]/g, "_")}`;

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

export const pendingIndexFile = (fleet: string): string =>
  join(gatePaths(fleet).dir, "pending.json");
const notifyDir = (fleet: string): string => join(gatePaths(fleet).dir, "notify");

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
 * `notifyIfDue` for a call the gate has no other business with. Whether a
 * notification could be due is first read from the policy as it stands, which
 * costs one small file; only then is the policy checked against its signature
 * and the event log, and the command taken from the checked policy alone.
 */
export function notifyFromTrustedPolicy(
  fleet: string,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env
): string[] {
  try {
    const pending = readPendingIndex(fleet);
    if (pending.length === 0) return [];
    const { notify } = parseGateSettings(readPolicySync(fleet));
    if (!notify.command) return [];
    if (
      !pending.some((p) => now.getTime() - Date.parse(p.createdAt) >= notify.afterMinutes * 60_000)
    )
      return [];
    const settings = trustedSettings(fleet, env, now);
    return settings ? notifyIfDue(fleet, settings, now, env) : [];
  } catch {
    return [];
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
// The harness's own prompt (`ask`) and the wait for a decision
// ─────────────────────────────────────────────────────────────────────────────

export const askedFile = (fleet: string, toolUseId: string): string =>
  join(gatePaths(fleet).dir, "asked", `${cleanName(toolUseId, ID_MAX)}.json`);

export function rememberAsk(fleet: string, toolUseId: string, approvalId: string, now: Date): void {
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

/** Directory of the built CLI that contains the module at `moduleUrl` (`.../dist`) */
export function cliDirOf(moduleUrl: string): string {
  // The hook modules are in `dist/lib`; the CLI is everything under `dist`
  return resolve(dirname(fileURLToPath(moduleUrl)), "..");
}

/**
 * Wait until something answers a pending request: its grant appears, or the
 * set of grants changes. True when it did within `ms`. Polls two small
 * directory reads four times a second and takes no lock.
 */
export async function waitForDecision(
  fleet: string,
  approvalId: string,
  ms: number
): Promise<boolean> {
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
