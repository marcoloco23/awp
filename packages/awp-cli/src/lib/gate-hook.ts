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
  fleetDir,
  gitInfo,
  isFleetWorkspace,
  logGateError,
  tally,
  TALLY_DROPPED,
} from "./gate-fast.js";

/** After this long the hook exits, whatever it is doing */
export const GATE_HOOK_TIMEOUT_MS = 1500;
/** Longest wait for the fleet workspace lock; an observation that waits longer is dropped and counted */
export const GATE_LOCK_BUDGET_MS = 800;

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
    const tool = text(input.tool_name);
    if (tool === undefined) return;

    const cwd = text(input.cwd) ?? process.cwd();
    const git = gitInfo(cwd);
    const call: GateToolCall = {
      harness: "claude-code",
      tool,
      input: input.tool_input,
      cwd,
      ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
    };
    const found = classifyToolCall(call, { resolveBranch: (dir) => gitInfo(dir).branch });

    if (found.length === 0) {
      // Not risky: counted per tool and day, never recorded individually
      if (tally(fleet, tool.replace(/^!+/, "_"))) {
        const { foldTally } = await import("./gate.js");
        await foldTally(fleet).catch(() => undefined);
      }
      return;
    }

    pending = { fleet, found };
    const { recordObservations } = await import("./gate.js");
    const outcome = await recordObservations(
      fleet,
      {
        harness: call.harness,
        sessionId: text(input.session_id) ?? "unknown",
        projectDir: cwd,
        ...(git.repo !== undefined ? { repo: git.repo } : {}),
        ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
        tool,
        ...(text(input.tool_use_id) !== undefined ? { toolUseId: text(input.tool_use_id) } : {}),
      },
      found,
      { lockTimeoutMs: GATE_LOCK_BUDGET_MS, onAppended: () => (pending = undefined) }
    );
    if (outcome === "dropped") drop();
  } catch (err) {
    pending = undefined;
    logGateError(fleet, "hook", err);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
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
    process.exit(0);
  };
  setTimeout(giveUp, GATE_HOOK_TIMEOUT_MS);
  process.on("uncaughtException", giveUp);
  process.on("unhandledRejection", giveUp);
  try {
    await handleGateHookInput(await readStdin());
  } catch {
    // Fail open
  }
  process.exit(0);
}
