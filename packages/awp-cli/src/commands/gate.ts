import { existsSync, lstatSync, statSync } from "node:fs";
import {
  access,
  chmod,
  constants,
  mkdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openSocietyStore, withWorkspaceStore } from "@agent-workspace/store";
import { atomicWriteFile, loadJsonFile, withFileLock } from "@agent-workspace/utils";
import {
  classifyToolCall,
  DEFAULT_FLEET_POLICY,
  type GateToolCall,
} from "@agent-workspace/utils/gate";
import { initCommand } from "./init.js";
import { fleetDir, gatePaths, gitInfo, isFleetWorkspace, localDay } from "../lib/gate-fast.js";
import {
  addGateHook,
  buildGateReport,
  describePolicy,
  evaluateGate,
  foldTally,
  gateActor,
  gateHookHandler,
  gateHookTarget,
  hasGateHook,
  loadFleetPolicy,
  parseSince,
  readObservations,
  readTally,
  removeGateHook,
  settingsText,
  type GateLedger,
  type GateReport,
} from "../lib/gate.js";
import { gateHookMain } from "../lib/gate-hook.js";

/** `dist/gate-hook.js` next to the CLI entry that is running */
const HOOK_ENTRY = fileURLToPath(new URL("../gate-hook.js", import.meta.url));

/** True when something is at `path`, also a link that points nowhere */
function existsSyncNoFollow(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

/** awp gate hook — the Claude Code hook; reads the hook JSON from stdin */
export async function gateHookCommand(): Promise<void> {
  await gateHookMain();
}

/** awp gate init — create the fleet workspace and its default policy; keeps what is there */
export async function gateInitCommand(): Promise<void> {
  const fleet = fleetDir();
  const paths = gatePaths(fleet);
  await mkdir(fleet, { recursive: true });
  await initCommand(fleet, { name: "fleet" });
  await mkdir(paths.tallyDir, { recursive: true });
  try {
    await writeFile(paths.policy, JSON.stringify(DEFAULT_FLEET_POLICY, null, 2) + "\n", {
      encoding: "utf-8",
      flag: "wx",
    });
    console.log("  Created gate/policy.json");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    console.log("  Kept gate/policy.json (already exists)");
  }
  console.log("");
  console.log(`Fleet workspace ready at ${fleet}.`);
  console.log(
    "The gate is in shadow mode: it records what the policy engine would decide and never blocks."
  );
  console.log("Next: awp gate install <project-dir>");
}

function settingsPath(projectDir: string): string {
  return join(projectDir, ".claude", "settings.local.json");
}

/** A project's local Claude Code settings as they are on disk */
interface SettingsFile {
  /** The path the user knows */
  file: string;
  /** The file that is written: `file`, or what it links to */
  target: string;
  /** The text of the file; undefined when it does not exist */
  raw: string | undefined;
  /** The parsed settings; `{}` when the file does not exist */
  settings: unknown;
}

/** Read a project's local Claude Code settings, following a symlink to the file that holds them */
async function readSettings(file: string): Promise<SettingsFile> {
  let target = file;
  let raw: string | undefined;
  try {
    target = await realpath(file);
    raw = await readFile(target, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // No file yet; a link to nowhere is not followed
    if (statSync(file, { throwIfNoEntry: false }) === undefined && existsSyncNoFollow(file))
      fail(`${file} is a link to a file that does not exist. Nothing was changed.`);
  }
  if (raw === undefined) return { file, target, raw, settings: {} };
  try {
    return { file, target, raw, settings: JSON.parse(raw) as unknown };
  } catch {
    return fail(
      `${file} is not valid JSON. Nothing was changed; fix the file, then run the command again.`
    );
  }
}

/**
 * Write the settings back to the file that holds them, keeping its mode. A
 * read-only file is refused, not replaced.
 */
async function writeSettings(from: SettingsFile, content: string): Promise<void> {
  if (from.raw === undefined) {
    await mkdir(dirname(from.target), { recursive: true });
    await atomicWriteFile(from.target, content);
    return;
  }
  try {
    await access(from.target, constants.W_OK);
  } catch {
    fail(
      `${from.file} is read-only. Nothing was changed; make it writable, then run the command again.`
    );
  }
  const { mode } = await stat(from.target);
  try {
    await atomicWriteFile(from.target, content);
  } catch (err) {
    fail(`Cannot write ${from.target}: ${(err as Error).message}. Nothing was changed.`);
  }
  await chmod(from.target, mode & 0o7777);
}

/** The new text of the settings file, or exit with the reason it cannot be written back */
function nextSettingsText(from: SettingsFile, next: unknown): string {
  try {
    return settingsText(next, from.raw);
  } catch (err) {
    return fail(`${from.file}: ${(err as Error).message}. Nothing was changed.`);
  }
}

function requireProjectDir(projectDir: string): string {
  const project = resolve(projectDir);
  if (!existsSync(project) || !statSync(project).isDirectory())
    fail(`${project} is not a directory.`);
  return project;
}

/** Keep the list of projects the gate was installed into (`gate/projects.json`) */
async function rememberProject(project: string, installed: boolean): Promise<void> {
  const fleet = fleetDir();
  if (!isFleetWorkspace(fleet)) return;
  const file = gatePaths(fleet).projects;
  await withFileLock(file, async () => {
    const known = new Set((await loadJsonFile<string[]>(file)) ?? []);
    if (installed) known.add(project);
    else known.delete(project);
    await atomicWriteFile(file, JSON.stringify([...known].sort(), null, 2) + "\n");
  });
}

/** awp gate install <project-dir> — add the hook to the project's .claude/settings.local.json */
export async function gateInstallCommand(
  projectDir: string,
  options: { print?: boolean; sync?: boolean }
): Promise<void> {
  const project = requireProjectDir(projectDir);
  const file = settingsPath(project);
  const from = await readSettings(file);
  const { settings } = from;
  let next: unknown;
  try {
    next = addGateHook(
      settings,
      gateHookHandler(process.execPath, HOOK_ENTRY, { sync: options.sync })
    );
  } catch (err) {
    fail(`${file}: ${(err as Error).message}. Nothing was changed.`);
  }
  const content =
    next === settings && from.raw !== undefined ? from.raw : nextSettingsText(from, next);
  if (options.print) {
    console.log(`# ${file}${next === settings ? " (no change)" : ""}`);
    process.stdout.write(content);
    return;
  }
  if (next === settings) {
    console.log(`The gate hook is already installed in ${file}.`);
  } else {
    await writeSettings(from, content);
    console.log(`Installed the gate hook in ${file}.`);
    console.log(
      "Sessions that are already running in this project pick it up when Claude Code reloads its settings."
    );
  }
  await rememberProject(project, true);
  if (!isFleetWorkspace(fleetDir())) {
    console.log(
      `The fleet workspace ${fleetDir()} does not exist yet: the hook does nothing until you run "awp gate init".`
    );
  }
}

/** awp gate uninstall <project-dir> — remove the hook from the project's settings */
export async function gateUninstallCommand(
  projectDir: string,
  options: { print?: boolean }
): Promise<void> {
  const project = requireProjectDir(projectDir);
  const file = settingsPath(project);
  const from = await readSettings(file);
  const { settings } = from;
  let next: unknown;
  try {
    next = removeGateHook(settings);
  } catch (err) {
    fail(`${file}: ${(err as Error).message}. Nothing was changed.`);
  }
  const content =
    next === settings && from.raw !== undefined ? from.raw : nextSettingsText(from, next);
  if (options.print) {
    console.log(`# ${file}${next === settings ? " (no change)" : ""}`);
    process.stdout.write(content);
    return;
  }
  if (next === settings) {
    console.log(`The gate hook is not installed in ${file}.`);
  } else {
    await writeSettings(from, content);
    console.log(`Removed the gate hook from ${file}.`);
  }
  await rememberProject(project, false);
}

/** Whether the hook is in a project's settings, and whether what it points at is there */
async function projectState(project: string): Promise<{
  hook: "installed" | "installed but not running" | "not installed" | "missing";
  problem?: string;
}> {
  if (!existsSync(project)) return { hook: "missing" };
  let settings: unknown;
  try {
    settings = JSON.parse(await readFile(settingsPath(project), "utf-8"));
  } catch {
    return { hook: "not installed" };
  }
  if (!hasGateHook(settings)) return { hook: "not installed" };
  const target = gateHookTarget(settings);
  const gone = target && [target.entry, target.node].find((path) => !existsSync(path));
  return gone !== undefined
    ? { hook: "installed but not running", problem: `${gone} does not exist` }
    : { hook: "installed" };
}

/** Read the ledger, or exit 1 with the reason it cannot be read */
async function readLedger(fleet: string): Promise<GateLedger> {
  try {
    return await readObservations(fleet);
  } catch (err) {
    return fail((err as Error).message);
  }
}

const lostText = (lost: GateReport["lost"]): string =>
  lost.total === 0
    ? "0"
    : `${lost.total} (${Object.entries(lost.byCause)
        .sort((a, b) => b[1] - a[1])
        .map(([cause, n]) => `${cause} ${n}`)
        .join(", ")})`;

const TORN_NOTE =
  "The last line of the event log is cut off (a hook was stopped in the middle of a write). It is skipped here; the next recorded call sets it aside.";

async function lastLine(file: string): Promise<string | undefined> {
  const text = await readFile(file, "utf-8").catch(() => "");
  return text.trimEnd().split("\n").pop() || undefined;
}

/** awp gate status — the fleet workspace, installed projects, counts and the last error */
export async function gateStatusCommand(options: { json?: boolean }): Promise<void> {
  const fleet = fleetDir();
  const paths = gatePaths(fleet);
  const initialised = isFleetWorkspace(fleet);
  const now = new Date();
  const status: Record<string, unknown> = {
    workspace: fleet,
    initialised,
    mode: "shadow",
    hookEntry: HOOK_ENTRY,
  };
  if (initialised) {
    await foldTally(fleet).catch(() => undefined);
    const ledger = await readLedger(fleet);
    const report = buildGateReport(ledger.events, await readTally(fleet), new Date(0), now);
    const today = report.byDay.find((d) => d.day === localDay(now));
    const policy = await loadFleetPolicy(fleet).then(
      (p) => p.ref,
      (err: Error) => ({ error: err.message })
    );
    const projects = (await loadJsonFile<string[]>(paths.projects)) ?? [];
    Object.assign(status, {
      policy,
      projects: await Promise.all(
        projects.map(async (dir) => ({ dir, ...(await projectState(dir)) }))
      ),
      observations: {
        total: report.observations,
        today: today?.observations ?? 0,
        asksToday: today?.askCalls ?? 0,
      },
      otherCalls: report.otherCalls.total,
      dropped: report.dropped,
      lost: report.lost,
      overflowCalls: report.overflowCalls,
      logRepairs: report.logRepairs,
      log: { tornLastLine: ledger.tornLastLine },
      errors: report.errors,
      lastError: (await lastLine(paths.errorLog)) ?? null,
    });
  }
  if (options.json) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  console.log(
    `Fleet workspace: ${fleet}${initialised ? "" : ' (not initialised: run "awp gate init")'}`
  );
  console.log("Mode: shadow (records, never blocks)");
  console.log(`Hook entry: ${HOOK_ENTRY}`);
  if (!initialised) return;
  const policy = status.policy as { id?: string; hash?: string; error?: string };
  console.log(`Policy: ${policy.error ?? `${policy.id} (${policy.hash})`}`);
  const projects = status.projects as { dir: string; hook: string; problem?: string }[];
  console.log(`Projects: ${projects.length === 0 ? "none" : projects.length}`);
  for (const p of projects) {
    console.log(`  ${p.dir} (${p.hook}${p.problem ? `: ${p.problem}` : ""})`);
    if (p.problem)
      console.log(
        `    Nothing is recorded for this project. Build the CLI, then run: awp gate install ${p.dir}`
      );
  }
  const obs = status.observations as { total: number; today: number; asksToday: number };
  console.log(
    `Observations: ${obs.total} risky parts recorded, ${obs.today} today (${obs.asksToday} tool calls would have asked)`
  );
  if ((status.log as { tornLastLine: boolean }).tornLastLine) console.log(TORN_NOTE);
  console.log(`Other tool calls counted: ${status.otherCalls as number}`);
  console.log(`Dropped (lock busy or out of time): ${status.dropped as number}`);
  console.log(`Lost observations: ${lostText(status.lost as GateReport["lost"])}`);
  if ((status.overflowCalls as number) > 0)
    console.log(`Calls with more risky parts than are recorded: ${status.overflowCalls as number}`);
  if ((status.logRepairs as number) > 0)
    console.log(`Cut-off log lines set aside: ${status.logRepairs as number}`);
  console.log(`Hook errors: ${status.errors as number}`);
  console.log(`Last error: ${(status.lastError as string | null) ?? "none"}`);
}

function printReport(report: GateReport, tornLastLine: boolean): void {
  console.log(
    `Shadow gate report, ${report.since.slice(0, 16)}Z to ${report.until.slice(0, 16)}Z (${report.days} days of data)`
  );
  console.log("");
  const counts = `${report.askCalls} of ${report.calls} risky tool calls; ${report.askParts} of ${report.observations} risky parts; ${report.sessions} sessions`;
  if (report.calls === 0) {
    console.log("No risky tool calls recorded in this period.");
  } else if (report.asksPerDay === null) {
    console.log(
      `Less than one full day of data (${Math.round(report.days * 24 * 10) / 10} hours), so no rate per day yet.`
    );
    console.log(`Would have asked you ${report.askCalls} times so far (${counts}).`);
  } else {
    console.log(`Would have asked you ${report.asksPerDay} times per day (${counts}).`);
    console.log(
      `Counted per risky part, where one command line can have several: ${report.askPartsPerDay} per day.`
    );
  }
  if (tornLastLine) {
    console.log("");
    console.log(TORN_NOTE);
  }
  if (report.byDay.length > 0) {
    console.log("");
    console.log("Per day:");
    for (const d of report.byDay)
      console.log(
        `  ${d.day}  ${String(d.calls).padStart(5)} risky calls  ${String(d.askCalls).padStart(5)} would ask  (${d.observations} parts, ${d.askParts} would ask)`
      );
  }
  console.log("");
  console.log("By class, kind, effect and project:");
  if (report.groups.length === 0) console.log("  (nothing recorded)");
  for (const g of report.groups) {
    const verdicts = Object.entries(g.verdicts)
      .map(([v, n]) => `${v} ${n}`)
      .join(", ");
    console.log(
      `  ${g.class}/${g.kind}/${g.effect}  ${g.project}  ${g.count}x  [${verdicts}]  ${g.sessions} session${g.sessions === 1 ? "" : "s"}`
    );
    for (const t of g.topTargets) console.log(`      ${String(t.count).padStart(4)}x ${t.target}`);
  }
  console.log("");
  const tools = Object.entries(report.otherCalls.byTool).sort((a, b) => b[1] - a[1]);
  console.log(`Other tool calls (counted only): ${report.otherCalls.total}`);
  for (const [tool, n] of tools.slice(0, 15)) console.log(`  ${String(n).padStart(6)}  ${tool}`);
  if (tools.length > 15) console.log(`  ... and ${tools.length - 15} more tools`);
  console.log("");
  console.log(
    `Dropped (lock busy or out of time): ${report.dropped}   Hook errors: ${report.errors}`
  );
  console.log(`Lost observations: ${lostText(report.lost)}`);
  if (report.lost.total > 0)
    console.log(
      '  Risky calls were seen and not recorded: see "awp gate status" for the last error.'
    );
  if (report.overflowCalls > 0)
    console.log(`Calls with more risky parts than are recorded: ${report.overflowCalls}`);
}

/** awp gate report — what was observed and how often the gate would have asked */
export async function gateReportCommand(options: {
  since?: string;
  json?: boolean;
}): Promise<void> {
  const fleet = fleetDir();
  if (!isFleetWorkspace(fleet)) fail(`No fleet workspace at ${fleet}. Run "awp gate init" first.`);
  const now = new Date();
  let since: Date;
  try {
    since = parseSince(options.since ?? "7d", now);
  } catch (err) {
    fail((err as Error).message);
  }
  const ledger = await readLedger(fleet);
  const report = buildGateReport(ledger.events, await readTally(fleet), since, now);
  if (options.json)
    console.log(JSON.stringify({ ...report, tornLastLine: ledger.tornLastLine }, null, 2));
  else printReport(report, ledger.tornLastLine);
}

/** awp gate check — classify one tool call and show the verdict, without recording anything */
export async function gateCheckCommand(options: {
  tool: string;
  command?: string;
  input?: string;
  cwd?: string;
  branch?: string;
  json?: boolean;
}): Promise<void> {
  let input: unknown = options.command !== undefined ? { command: options.command } : {};
  if (options.input !== undefined) {
    try {
      input = JSON.parse(options.input) as unknown;
    } catch {
      fail("--input is not valid JSON.");
    }
  }
  const cwd = resolve(options.cwd ?? process.cwd());
  const call: GateToolCall = {
    harness: "claude-code",
    tool: options.tool,
    input,
    cwd,
    gitBranch: options.branch ?? gitInfo(cwd).branch,
  };
  const found = classifyToolCall(call, { resolveBranch: (dir) => gitInfo(dir).branch });

  const fleet = fleetDir();
  const initialised = isFleetWorkspace(fleet);
  const { policy, ref } = initialised
    ? await loadFleetPolicy(fleet)
    : describePolicy(DEFAULT_FLEET_POLICY);
  const actor = gateActor({ harness: call.harness, sessionId: "check" });
  const verdicts = initialised
    ? await withWorkspaceStore(
        fleet,
        (store) => evaluateGate(store, policy, actor, call.tool, found),
        {
          sections: ["orgs", "agents"],
          ignoreEnvStore: true,
        }
      )
    : await (async () => {
        const store = await openSocietyStore();
        try {
          return await evaluateGate(store, policy, actor, call.tool, found);
        } finally {
          await store.close();
        }
      })();
  const result = found.map((c, i) => ({ ...c, ...verdicts[i] }));

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          tool: call.tool,
          gitBranch: call.gitBranch ?? null,
          policy: ref,
          classifications: result,
        },
        null,
        2
      )
    );
    return;
  }
  if (result.length === 0) {
    console.log("Not in a risky class: the call is counted, not recorded.");
    return;
  }
  for (const r of result) {
    console.log(`${r.class}/${r.kind}/${r.effect}${r.target ? `  ${r.target}` : ""}`);
    console.log(`  verdict: ${r.verdict} (${r.reason})`);
    console.log(`  stored summary: ${r.summary}`);
  }
  console.log(
    `Policy: ${ref.id} (${ref.hash})${initialised ? "" : ", the built-in default: no fleet workspace yet"}`
  );
}
