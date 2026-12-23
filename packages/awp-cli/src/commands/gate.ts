import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
  hasGateHook,
  loadFleetPolicy,
  parseSince,
  readObservations,
  readTally,
  removeGateHook,
  type GateReport,
} from "../lib/gate.js";
import { gateHookMain } from "../lib/gate-hook.js";

/** `dist/gate-hook.js` next to the CLI entry that is running */
const HOOK_ENTRY = fileURLToPath(new URL("../gate-hook.js", import.meta.url));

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

/** Read a project's local Claude Code settings; `{}` when the file does not exist */
async function readSettings(file: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return fail(
      `${file} is not valid JSON. Nothing was changed; fix the file, then run the command again.`
    );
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
  const settings = await readSettings(file);
  let next: unknown;
  try {
    next = addGateHook(
      settings,
      gateHookHandler(process.execPath, HOOK_ENTRY, { sync: options.sync })
    );
  } catch (err) {
    fail(`${file}: ${(err as Error).message}. Nothing was changed.`);
  }
  const content = JSON.stringify(next, null, 2) + "\n";
  if (options.print) {
    console.log(`# ${file}${next === settings ? " (no change)" : ""}`);
    process.stdout.write(content);
    return;
  }
  if (next === settings) {
    console.log(`The gate hook is already installed in ${file}.`);
  } else {
    await mkdir(dirname(file), { recursive: true });
    await atomicWriteFile(file, content);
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
  const settings = await readSettings(file);
  let next: unknown;
  try {
    next = removeGateHook(settings);
  } catch (err) {
    fail(`${file}: ${(err as Error).message}. Nothing was changed.`);
  }
  const content = JSON.stringify(next, null, 2) + "\n";
  if (options.print) {
    console.log(`# ${file}${next === settings ? " (no change)" : ""}`);
    process.stdout.write(content);
    return;
  }
  if (next === settings) {
    console.log(`The gate hook is not installed in ${file}.`);
  } else {
    await atomicWriteFile(file, content);
    console.log(`Removed the gate hook from ${file}.`);
  }
  await rememberProject(project, false);
}

async function projectState(project: string): Promise<"installed" | "not installed" | "missing"> {
  if (!existsSync(project)) return "missing";
  try {
    return hasGateHook(JSON.parse(await readFile(settingsPath(project), "utf-8")))
      ? "installed"
      : "not installed";
  } catch {
    return "not installed";
  }
}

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
    const report = buildGateReport(
      await readObservations(fleet),
      await readTally(fleet),
      new Date(0),
      now
    );
    const today = report.byDay.find((d) => d.day === localDay(now));
    const policy = await loadFleetPolicy(fleet).then(
      (p) => p.ref,
      (err: Error) => ({ error: err.message })
    );
    const projects = (await loadJsonFile<string[]>(paths.projects)) ?? [];
    Object.assign(status, {
      policy,
      projects: await Promise.all(
        projects.map(async (dir) => ({ dir, hook: await projectState(dir) }))
      ),
      observations: {
        total: report.observations,
        today: today?.observations ?? 0,
        asksToday: today?.asks ?? 0,
      },
      otherCalls: report.otherCalls.total,
      dropped: report.dropped,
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
  const projects = status.projects as { dir: string; hook: string }[];
  console.log(`Projects: ${projects.length === 0 ? "none" : projects.length}`);
  for (const p of projects) console.log(`  ${p.dir} (${p.hook})`);
  const obs = status.observations as { total: number; today: number; asksToday: number };
  console.log(
    `Observations: ${obs.total} recorded, ${obs.today} today (${obs.asksToday} would have asked)`
  );
  console.log(`Other tool calls counted: ${status.otherCalls as number}`);
  console.log(`Dropped: ${status.dropped as number}`);
  console.log(`Hook errors: ${status.errors as number}`);
  console.log(`Last error: ${(status.lastError as string | null) ?? "none"}`);
}

function printReport(report: GateReport): void {
  console.log(
    `Shadow gate report, ${report.since.slice(0, 16)}Z to ${report.until.slice(0, 16)}Z (${report.days} days)`
  );
  console.log("");
  console.log(
    `Would have asked you ${report.asksPerDay} times per day (${report.asks} of ${report.observations} risky calls, ${report.sessions} sessions).`
  );
  if (report.byDay.length > 0) {
    console.log("");
    console.log("Per day:");
    for (const d of report.byDay)
      console.log(
        `  ${d.day}  ${String(d.observations).padStart(5)} risky  ${String(d.asks).padStart(5)} would ask`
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
  const report = buildGateReport(await readObservations(fleet), await readTally(fleet), since, now);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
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
