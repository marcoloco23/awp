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
import {
  cleanName,
  fleetDir,
  gitInfo,
  isFleetWorkspace,
  logGateError,
  logGateLine,
  releaseOwnLocksSync,
  tally,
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
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const fleet = fleetDir(env);
  try {
    // Without `awp gate init` the hook does nothing at all
    if (!isFleetWorkspace(fleet)) return;

    let input: PreToolUseInput;
    try {
      input = JSON.parse(raw) as PreToolUseInput;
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
      const firstOfDay = tally(fleet, tool.replace(/^!+/, "_"));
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

/**
 * Process entry of the hook. Fails open on everything: no output, exit code 0,
 * and a hard stop after `GATE_HOOK_TIMEOUT_MS`.
 */
export async function gateHookMain(): Promise<never> {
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
    // A call with more input than is read (a file of tens of megabytes) is neither counted nor recorded
    if (input !== undefined) await handleGateHookInput(input);
  } catch {
    // Fail open
  }
  process.exit(0);
}
