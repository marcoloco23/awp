/**
 * Claude Code hook of the shadow gate (`awp gate hook`, and `dist/gate-hook.js`
 * as its fast entry). It reads the `PreToolUse` JSON from stdin, classifies the
 * tool call and records what the policy engine would decide.
 *
 * Shadow mode: it never blocks, denies or asks. It prints nothing, exits 0
 * whatever happens, and gives up silently after `GATE_HOOK_TIMEOUT_MS`.
 */

import {
  classifyToolCall,
  type GateClassification,
  type GateToolCall,
} from "@agent-workspace/utils/gate";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MANIFEST_PATH } from "@agent-workspace/core";
import {
  callKey,
  cleanName,
  enforcingUserHookTakes,
  fleetDir,
  gatePaths,
  gitInfo,
  isFleetWorkspace,
  logGateError,
  logGateLine,
  processStart,
  releaseOwnLocksSync,
  tally,
  tallyCall,
  trimCallLedger,
  userScopeAllows,
  TALLY_DROPPED,
  TALLY_LOST,
  TALLY_OVERFLOW,
  TALLY_REPAIRED,
} from "./gate-fast.js";

/** After this long the hook exits, whatever it is doing */
export const GATE_HOOK_TIMEOUT_MS = 1500;
/** Longest wait for the fleet workspace lock; an observation that waits longer is dropped and counted */
export const GATE_LOCK_BUDGET_MS = 800;
/** Time kept free at the end for the work that follows a wait for a lock */
const GATE_RESERVE_MS = 400;
/** Longest wait for the lock of the daily tally fold */
const GATE_FOLD_BUDGET_MS = 300;
/** Characters of a command line that are read; the rest of a longer one is not classified */
export const GATE_COMMAND_MAX = 256 * 1024;
/** Bytes of hook input that are read; a longer input is not handled */
export const GATE_INPUT_MAX_BYTES = 32 * 1024 * 1024;
/** Risky parts recorded for one call; the number of further parts is noted on the last */
export const GATE_PARTS_MAX = 50;
/** Longest stored tool name and session or tool call id */
const TOOL_NAME_MAX = 120;
const ID_MAX = 64;

const startedAt = Date.now();
/** Milliseconds until the hard stop */
const remaining = (): number => GATE_HOOK_TIMEOUT_MS - (Date.now() - startedAt);

/** The fields of the Claude Code `PreToolUse` hook input that the gate reads */
interface PreToolUseInput {
  hook_event_name?: unknown;
  session_id?: unknown;
  cwd?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_use_id?: unknown;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** Risky parts of the call in flight: counted as dropped if the hook has to give up */
let pending: { fleet: string; found: GateClassification[] } | undefined;

function drop(): void {
  if (!pending) return;
  for (const c of pending.found) tally(pending.fleet, `${TALLY_DROPPED}:${c.class}/${c.kind}`);
  pending = undefined;
}

/** The parts in flight could not be recorded: counted as lost, by cause */
function lose(err: unknown): void {
  if (!pending) return;
  const cause = (err as { gateCause?: unknown } | null)?.gateCause;
  const name = `${TALLY_LOST}:${typeof cause === "string" ? cause : "error"}`;
  for (let i = 0; i < pending.found.length; i++) tally(pending.fleet, name);
  pending = undefined;
}

/** The tool input with a command line cut to the length that is read */
function capInput(toolInput: unknown): unknown {
  const command = (toolInput as { command?: unknown } | null)?.command;
  return typeof command === "string" && command.length > GATE_COMMAND_MAX
    ? { ...(toolInput as object), command: command.slice(0, GATE_COMMAND_MAX) }
    : toolInput;
}

/**
 * Handle one hook input. Resolves when the call is counted, recorded or
 * dropped; never rejects.
 */
export async function handleGateHookInput(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
  parsed?: unknown
): Promise<void> {
  const fleet = fleetDir(env);
  try {
    // Without `awp gate init` the hook does nothing at all
    if (!isFleetWorkspace(fleet)) return;

    let input: PreToolUseInput;
    try {
      input = (parsed ?? JSON.parse(raw)) as PreToolUseInput;
    } catch {
      // The parser's message quotes the input: log a fixed text
      logGateError(fleet, "input", "hook input is not JSON");
      return;
    }
    if (input === null || typeof input !== "object" || input.hook_event_name !== "PreToolUse")
      return;
    const rawTool = text(input.tool_name);
    if (rawTool === undefined) return;
    const tool = cleanName(rawTool, TOOL_NAME_MAX);

    const cwd = text(input.cwd) ?? process.cwd();
    const git = gitInfo(cwd);
    /** Another hook process of the same call records it only once */
    const key = callKey(input);
    const call: GateToolCall = {
      harness: "claude-code",
      tool,
      input: capInput(input.tool_input),
      cwd,
      ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
    };
    const all = classifyToolCall(call, { resolveBranch: (dir) => gitInfo(dir).branch });

    if (all.length === 0) {
      // Not risky: counted per tool and day, never recorded individually
      const firstOfDay = tallyCall(fleet, tool.replace(/^!+/, "_"), key);
      const budget = Math.min(GATE_FOLD_BUDGET_MS, remaining() - GATE_RESERVE_MS);
      if (firstOfDay && budget > 0) {
        const { foldTally } = await import("./gate.js");
        await foldTally(fleet, new Date(), { timeout: budget }).catch(() => undefined);
      }
      return;
    }

    const found = all.slice(0, GATE_PARTS_MAX);
    const moreParts = all.length - found.length;
    if (moreParts > 0) tally(fleet, TALLY_OVERFLOW);
    pending = { fleet, found };
    const { recordObservations } = await import("./gate.js");
    const toolUseId = text(input.tool_use_id);
    const outcome = await recordObservations(
      fleet,
      {
        harness: call.harness,
        sessionId: cleanName(text(input.session_id) ?? "unknown", ID_MAX),
        projectDir: cwd,
        ...(git.repo !== undefined ? { repo: git.repo } : {}),
        ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
        tool,
        ...(toolUseId !== undefined ? { toolUseId: cleanName(toolUseId, ID_MAX) } : {}),
      },
      found,
      {
        lockTimeoutMs: Math.max(1, Math.min(GATE_LOCK_BUDGET_MS, remaining() - GATE_RESERVE_MS)),
        moreParts,
        ...(key !== undefined ? { callKey: key } : {}),
        onAppended: () => (pending = undefined),
        onRepair: (savedTo) => {
          tally(fleet, TALLY_REPAIRED);
          logGateLine(
            fleet,
            "log",
            `the last line of the event log was cut off; saved to ${savedTo}`
          );
        },
      }
    );
    if (outcome === "dropped") drop();
  } catch (err) {
    lose(err);
    logGateError(fleet, "hook", err);
  }
}

/**
 * For the user-level entry (`--user`): false when the call is outside the
 * repositories of the fleet's installed projects, or the session already runs
 * the project hook. The directory is the call's (`cwd` of the input), else the
 * hook's own.
 */
function inUserScope(fleet: string, raw: string | undefined, enforce = false): boolean {
  return userScopeAllows(fleet, callDir(raw), process.env, enforce);
}

/** The call's directory (`cwd` of the input), else the hook's own */
function callDir(raw: string | undefined): string {
  try {
    return text((JSON.parse(raw ?? "") as PreToolUseInput | null)?.cwd) ?? process.cwd();
  } catch {
    // Not JSON
    return process.cwd();
  }
}

/** The hook input; undefined for an input over `GATE_INPUT_MAX_BYTES`, which is not read to its end */
async function readStdin(): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += (chunk as Buffer).length;
    if (size > GATE_INPUT_MAX_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

// ─────────────────────────────────────────────────────────────────────────────
// Enforcing entry (`gate-hook.js --enforce`)
// ─────────────────────────────────────────────────────────────────────────────

/** After this long, plus the configured wait for a decision, the enforcing hook answers with what it has */
export const GATE_ENFORCE_TIMEOUT_MS = 5000;
/**
 * No enforcing hook answers later than this after its process started, however
 * long the machine took to start it: Claude Code waits 60 s for the entry
 */
export const GATE_ENFORCE_HARD_CAP_MS = 55_000;

/**
 * What a call the hook has not classified yet gets when the time runs out: it
 * may be in any class, so the fleet policy's `onError` decides, read as it is
 * on disk. Stopped when it sets `deny` for any class but `gate-tamper` (whose
 * default does not count here), else let through.
 */
function unclassifiedClosed(fleet: string): boolean {
  try {
    const onError = (
      JSON.parse(readFileSync(gatePaths(fleet).policy, "utf-8")) as {
        gate?: { onError?: Record<string, unknown> };
      }
    ).gate?.onError;
    return Object.entries(onError ?? {}).some(
      ([cls, value]) => cls !== "gate-tamper" && value === "deny"
    );
  } catch {
    return false;
  }
}

/** The decision as Claude Code reads it from a `PreToolUse` hook's stdout; nothing for a call that passes */
export function claudeCodeOutput(decision: {
  action: "pass" | "deny" | "block" | "ask";
  reason?: string;
}): string {
  if (decision.action === "pass") return "";
  return (
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        // A blocked call is a denial with the way forward in its reason
        permissionDecision: decision.action === "ask" ? "ask" : "deny",
        permissionDecisionReason: decision.reason ?? "AWP gate: denied.",
      },
    }) + "\n"
  );
}

/**
 * Process entry of the enforcing hook. Reads the `PreToolUse` JSON from stdin
 * and prints either nothing (the call goes on through Claude Code's own
 * permission flow) or one JSON object with the decision `deny` or `ask`. The
 * exit code is always 0: Claude Code reads a decision only from a hook that
 * exits 0. A call with no part in an enforced class is handled exactly as the
 * shadow hook handles it.
 */
export async function gateEnforceMain(entry: { userScope?: boolean } = {}): Promise<never> {
  const print = process.stdout.write.bind(process.stdout);
  // Nothing but the decision may reach the session
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  const fleet = fleetDir();
  /** Housekeeping runs only once the answer is given */
  const exit = (): never => {
    trimCallLedger(fleet);
    process.exit(0);
  };
  const answer = (output: string): never => {
    if (output === "") return exit();
    // Exit only when the decision is written: a pipe takes it asynchronously
    print(output, exit);
    return undefined as never;
  };
  /** Set once the call is known to be enforced: what to answer when the time runs out */
  let onTimeout:
    | { closed: boolean; classes: string[]; counted?: boolean; early?: boolean }
    | undefined;
  let budgetMs = GATE_ENFORCE_TIMEOUT_MS;
  // The decision's budget counts from here; the hard cap from the process's start
  const begun = Date.now();
  const sinceStart = (): number => Date.now() - processStart();
  /** Milliseconds left: the budget, within the hard cap */
  const left = (): number =>
    Math.min(budgetMs - (Date.now() - begun), GATE_ENFORCE_HARD_CAP_MS - sinceStart());
  /** Set once the call is known to be in no enforced class: then a timeout ends the hook silently */
  let notEnforced = false;
  const giveUp = (why = "the hook ran out of time"): void => {
    releaseOwnLocksSync(fleet);
    drop();
    if (!onTimeout && notEnforced) process.exit(0);
    // Before the call was classified: it may be in any class
    onTimeout ??= { closed: unclassifiedClosed(fleet), classes: ["unclassified"], early: true };
    // A call the gate had already refused to decide is counted where that was found
    if (!onTimeout.counted && onTimeout.classes.length > 0) {
      const prefix = onTimeout.closed ? "!failclosed" : "!failopen";
      tally(fleet, `${prefix}.call`);
      for (const cls of onTimeout.classes) tally(fleet, `${prefix}:${cls}`);
    }
    logGateLine(
      fleet,
      onTimeout.closed ? "fail-closed" : "fail-open",
      onTimeout.early
        ? `${why} before the call was classified; onError of the fleet policy decided`
        : why
    );
    answer(
      onTimeout.closed
        ? claudeCodeOutput({
            action: "deny",
            reason:
              "AWP gate: could not decide this call in time, and its class is set to stop then. Retry later.",
          })
        : ""
    );
  };
  const timer = setInterval(() => {
    if (left() <= 0) giveUp();
  }, 50);
  timer.unref();
  process.on("uncaughtException", () => giveUp("the hook failed"));
  process.on("unhandledRejection", () => giveUp("the hook failed"));
  try {
    const raw = await readStdin();
    if (entry.userScope && !inUserScope(fleet, raw, true)) process.exit(0);
    const fast = await import("./gate-enforce-fast.js");
    const cliDir = fast.cliDirOf(import.meta.url);
    // This entry was installed to enforce: a fleet workspace that is missing is
    // an error here, not a reason to do nothing. The counters' directory is
    // put back when only it is gone.
    if (existsSync(join(fleet, MANIFEST_PATH)) && !isFleetWorkspace(fleet)) {
      try {
        mkdirSync(gatePaths(fleet).tallyDir, { recursive: true });
        logGateLine(fleet, "enforce", "gate/tally was missing and has been created again");
      } catch {
        // The decision below fails and is handled as a failure
      }
    }
    /** A call that cannot be looked at: stopped when anything is enforced, else left alone as before */
    const unchecked = async (
      cause: "too-large" | "unreadable",
      summary: string,
      from: { session_id?: unknown; cwd?: unknown; tool_name?: unknown; tool_use_id?: unknown },
      /** The input when it can still be observed in part, as the shadow hook does */
      observable?: string,
      key?: string
    ): Promise<never> => {
      const call = fast.cleanCall({
        harness: "claude-code",
        sessionId: text(from.session_id) ?? "unknown",
        tool: cleanName(text(from.tool_name) ?? "unknown", TOOL_NAME_MAX),
        input: {},
        cwd: text(from.cwd) ?? process.cwd(),
        ...(text(from.tool_use_id) !== undefined ? { toolUseId: text(from.tool_use_id) } : {}),
      });
      const triage = fast.triageGateCall(fleet, call, {
        cliDir,
        fleetRequired: true,
        unchecked: { cause, summary },
      });
      if (triage.kind === "shadow") {
        notEnforced = true;
        if (observable !== undefined) await handleGateHookInput(observable);
        exit();
      }
      onTimeout = { closed: true, classes: [fast.UNCHECKED_CLASS] };
      const enforce = await import("./gate-enforce.js");
      return answer(
        claudeCodeOutput(
          await enforce.decideGateCall(fleet, call, {
            cliDir,
            triage,
            remaining: left,
            ...(key !== undefined ? { callKey: key } : {}),
          })
        )
      );
    };
    if (raw === undefined)
      return await unchecked(
        "too-large",
        `hook input over ${GATE_INPUT_MAX_BYTES / (1024 * 1024)} MiB`,
        {}
      );
    let input: PreToolUseInput & { permission_mode?: unknown; agent_id?: unknown };
    try {
      input = JSON.parse(raw) as typeof input;
    } catch {
      logGateError(fleet, "input", "hook input is not JSON");
      return await unchecked("unreadable", "hook input is not JSON", {});
    }
    const tool = text(input?.tool_name);
    if (
      input === null ||
      typeof input !== "object" ||
      input.hook_event_name !== "PreToolUse" ||
      !tool
    )
      process.exit(0);
    /** What names the call, so that two hooks of it record it once */
    const key = callKey(input);
    const command = (input.tool_input as { command?: unknown } | null)?.command;
    if (typeof command === "string" && command.length > GATE_COMMAND_MAX)
      return await unchecked(
        "too-large",
        `${cleanName(tool, TOOL_NAME_MAX)} command of ${command.length} characters, ${GATE_COMMAND_MAX} are read`,
        input,
        raw,
        key
      );
    // The first look loads neither the store nor the policy engine: a call in
    // no enforced class costs what it costs the shadow hook
    const call = fast.cleanCall({
      harness: "claude-code",
      sessionId: text(input.session_id) ?? "unknown",
      tool: cleanName(tool, TOOL_NAME_MAX),
      input: input.tool_input,
      cwd: text(input.cwd) ?? process.cwd(),
      ...(text(input.tool_use_id) !== undefined ? { toolUseId: text(input.tool_use_id) } : {}),
      ...(text(input.permission_mode) !== undefined
        ? { permissionMode: text(input.permission_mode) }
        : {}),
      ...(text(input.agent_id) !== undefined ? { agentId: text(input.agent_id) } : {}),
    });
    const triage = fast.triageGateCall(fleet, call, { cliDir, fleetRequired: true });
    // The notify command is run on the word of a policy whose signature verifies, and of no other
    const settings = triage.kind === "enforced" ? triage.settings : undefined;
    if (triage.kind !== "enforced") fast.notifyFromTrustedPolicy(fleet);
    else if (triage.anchor !== undefined) fast.notifyIfDue(fleet, triage.settings);
    if (triage.kind === "shadow") {
      notEnforced = true;
      await handleGateHookInput(raw, process.env, input);
      exit();
    }
    const enforce = await import("./gate-enforce.js");
    const options = {
      cliDir,
      triage,
      ...(key !== undefined ? { callKey: key } : {}),
      remaining: left,
      onEnforced: (
        parts: { class: string; mode: string }[],
        closed: boolean,
        counted?: boolean
      ) => {
        onTimeout = {
          closed,
          classes: [...new Set(parts.filter((p) => p.mode === "enforce").map((p) => p.class))],
          counted,
        };
      },
    };
    let decision = await enforce.decideGateCall(fleet, call, options);
    if (
      decision.action === "block" &&
      decision.approvalId &&
      settings &&
      settings.waitSeconds > 0
    ) {
      // A quick answer lets the call through without a retry. The wait ends
      // early enough that a second decision still fits under the hard cap
      const waitMs = Math.min(
        settings.waitSeconds * 1000,
        GATE_ENFORCE_HARD_CAP_MS - GATE_ENFORCE_TIMEOUT_MS - sinceStart()
      );
      budgetMs += Math.max(0, waitMs);
      if (waitMs > 0 && (await fast.waitForDecision(fleet, decision.approvalId, waitMs)))
        decision = await enforce.decideGateCall(fleet, call, {
          ...options,
          triage: fast.triageGateCall(fleet, call, { cliDir, fleetRequired: true }),
        });
    }
    answer(claudeCodeOutput(decision));
  } catch (err) {
    logGateError(fleet, "enforce", err);
    giveUp("the hook failed");
  }
  return new Promise<never>(() => undefined);
}

/**
 * Process entry of the `PostToolUse` side (`gate-hook.js --post`): a call the
 * gate handed to Claude Code's own prompt has run, so the person allowed it
 * there. Prints nothing and always exits 0.
 */
export async function gatePostMain(): Promise<never> {
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  const fleet = fleetDir();
  setTimeout(() => {
    releaseOwnLocksSync(fleet);
    process.exit(0);
  }, GATE_ENFORCE_TIMEOUT_MS);
  try {
    const raw = await readStdin();
    const input = raw === undefined ? null : (JSON.parse(raw) as PreToolUseInput | null);
    const toolUseId = text(input?.tool_use_id);
    const event = input?.hook_event_name;
    if (
      input &&
      toolUseId !== undefined &&
      (event === "PostToolUse" || event === "PostToolUseFailure") &&
      isFleetWorkspace(fleet)
    ) {
      const fast = await import("./gate-enforce-fast.js");
      if (fast.wasAsked(fleet, cleanName(toolUseId, ID_MAX)))
        await (
          await import("./gate-enforce.js")
        ).recordAskAllowed(fleet, {
          harness: "claude-code",
          sessionId: text(input.session_id) ?? "unknown",
          tool: cleanName(text(input.tool_name) ?? "unknown", TOOL_NAME_MAX),
          toolUseId: cleanName(toolUseId, ID_MAX),
        });
    }
  } catch (err) {
    logGateError(fleet, "post", err);
  }
  process.exit(0);
}

/**
 * Process entry of the hook. Fails open on everything: no output, exit code 0,
 * and a hard stop after `GATE_HOOK_TIMEOUT_MS`.
 */
export async function gateHookMain(options: { userScope?: boolean } = {}): Promise<never> {
  // Nothing this process or a library prints may reach the session
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  const giveUp = (): never => {
    drop();
    releaseOwnLocksSync(fleetDir());
    process.exit(0);
  };
  setTimeout(giveUp, GATE_HOOK_TIMEOUT_MS);
  process.on("uncaughtException", giveUp);
  process.on("unhandledRejection", giveUp);
  try {
    const input = await readStdin();
    if (options.userScope && !inUserScope(fleetDir(), input)) process.exit(0);
    // The enforcing user-level hook counts and records this call itself
    if (!options.userScope && enforcingUserHookTakes(fleetDir(), callDir(input), process.env))
      process.exit(0);
    // A call with more input than is read (a file of tens of megabytes) is neither counted nor recorded
    if (input === undefined) process.exit(0);
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      // Logged by the handler
    }
    await handleGateHookInput(input, process.env, parsed);
    trimCallLedger(fleetDir());
  } catch {
    // Fail open
  }
  process.exit(0);
}
