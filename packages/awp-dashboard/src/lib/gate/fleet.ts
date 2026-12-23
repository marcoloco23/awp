/**
 * The gate's files in the fleet workspace, read-only: where the workspace is,
 * whether it exists, the tally of counted calls and the gate's own counters,
 * the installed projects and the last hook error.
 *
 * These mirror `gate-fast.ts` and `gate.ts` of the CLI, which the CLI package
 * does not export. Nothing here creates or changes a file.
 */

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MANIFEST_PATH } from "@agent-workspace/core";

/** Tally lines that are not tool names (`TALLY_*` of the CLI) */
export const TALLY_DROPPED = "!dropped";
export const TALLY_ERROR = "!error";
export const TALLY_LOST = "!lost";
export const TALLY_OVERFLOW = "!overflow";
export const TALLY_REPAIRED = "!repaired";

/** Marks the gate's handler in a project's settings (`GATE_HOOK_MARK` of the CLI) */
export const GATE_HOOK_MARK = "# awp-shadow-gate";

/** The fleet workspace the dashboard shows: `AWP_FLEET_DIR`, or `~/.awp/fleet` (as the CLI) */
export function fleetDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.AWP_FLEET_DIR || join(homedir(), ".awp", "fleet"));
}

export function gatePaths(fleet: string) {
  const dir = join(fleet, "gate");
  return {
    dir,
    policy: join(dir, "policy.json"),
    projects: join(dir, "projects.json"),
    tallyDir: join(dir, "tally"),
    tally: join(dir, "tally.json"),
    errorLog: join(dir, "hook.log"),
  };
}

/** True once `awp gate init` has created the fleet workspace */
export function isFleetWorkspace(fleet: string): boolean {
  return existsSync(join(fleet, MANIFEST_PATH)) && existsSync(gatePaths(fleet).tallyDir);
}

/** Calls per name per local day. Names starting with `!` are the gate's own counters. */
export type Tally = Record<string, Record<string, number>>;

function countLines(text: string, into: Record<string, number>): void {
  for (const line of text.split("\n")) {
    if (line !== "") into[line] = (into[line] ?? 0) + 1;
  }
}

/** The whole tally: folded days plus the day logs not folded yet (the CLI's `readTally`) */
export async function readTally(fleet: string): Promise<Tally> {
  const paths = gatePaths(fleet);
  let days: Tally = {};
  try {
    const parsed = JSON.parse(await readFile(paths.tally, "utf-8")) as { days?: Tally };
    days = parsed.days && typeof parsed.days === "object" ? parsed.days : {};
  } catch {
    days = {};
  }
  const names = await readdir(paths.tallyDir).catch(() => [] as string[]);
  for (const day of names
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.log$/.test(n))
    .map((n) => n.slice(0, 10))
    .sort()) {
    const text = await readFile(join(paths.tallyDir, `${day}.log`), "utf-8").catch(() => "");
    countLines(text, (days[day] ??= {}));
  }
  return days;
}

/** The policy file as it is, with its parsed content or the reason it cannot be read */
export async function readPolicyFile(
  fleet: string
): Promise<{ text: string | null; policy: Record<string, unknown> | null; error: string | null }> {
  const file = gatePaths(fleet).policy;
  let text: string;
  try {
    text = await readFile(file, "utf-8");
  } catch (err) {
    return { text: null, policy: null, error: `Cannot read ${file}: ${(err as Error).message}` };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return { text, policy: null, error: `${file} is not a JSON object` };
    return { text, policy: parsed as Record<string, unknown>, error: null };
  } catch {
    return { text, policy: null, error: `${file} is not valid JSON` };
  }
}

export interface GateProjectState {
  dir: string;
  hook: "installed" | "installed but not running" | "not installed" | "missing";
  problem?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The gate's handler in a project's settings, and the node binary and entry it runs */
function gateHandler(settings: unknown): { node?: string; entry?: string } | null {
  if (!isObject(settings) || !isObject(settings.hooks) || !Array.isArray(settings.hooks.PreToolUse))
    return null;
  for (const group of settings.hooks.PreToolUse) {
    if (!isObject(group) || !Array.isArray(group.hooks)) continue;
    const handler = group.hooks.find(
      (h) => isObject(h) && typeof h.command === "string" && h.command.includes(GATE_HOOK_MARK)
    ) as Record<string, unknown> | undefined;
    if (!handler) continue;
    const words = [...String(handler.command).matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) =>
      m[1].replace(/'\\''/g, "'")
    );
    return words.length >= 2 ? { node: words[0], entry: words[1] } : {};
  }
  return null;
}

/** Whether the hook is in a project's settings and whether what it runs is there (`awp gate status`) */
export async function projectState(dir: string): Promise<GateProjectState> {
  if (!existsSync(dir)) return { dir, hook: "missing" };
  let settings: unknown;
  try {
    settings = JSON.parse(await readFile(join(dir, ".claude", "settings.local.json"), "utf-8"));
  } catch {
    return { dir, hook: "not installed" };
  }
  const handler = gateHandler(settings);
  if (!handler) return { dir, hook: "not installed" };
  const gone = handler.entry !== undefined && [handler.entry, handler.node].find((p) => p && !existsSync(p));
  return gone
    ? { dir, hook: "installed but not running", problem: `${gone} does not exist` }
    : { dir, hook: "installed" };
}

/** The projects the gate was installed into, with the state of each */
export async function readProjects(fleet: string): Promise<GateProjectState[]> {
  let dirs: unknown;
  try {
    dirs = JSON.parse(await readFile(gatePaths(fleet).projects, "utf-8"));
  } catch {
    return [];
  }
  if (!Array.isArray(dirs)) return [];
  return Promise.all(dirs.filter((d): d is string => typeof d === "string").map(projectState));
}

/** The last line of the hook's error log, and when the log was last written */
export async function readLastError(fleet: string): Promise<{ line: string | null; at: string | null }> {
  const file = gatePaths(fleet).errorLog;
  try {
    const [text, info] = await Promise.all([readFile(file, "utf-8"), stat(file)]);
    return { line: text.trimEnd().split("\n").pop() || null, at: info.mtime.toISOString() };
  } catch {
    return { line: null, at: null };
  }
}
