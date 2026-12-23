import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import {
  access,
  chmod,
  constants,
  mkdir,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  interruptedCommitPending,
  openSocietyStore,
  withWorkspaceStore,
} from "@agent-workspace/store";
import { atomicWriteFile, loadJsonFile, withFileLock } from "@agent-workspace/utils";
import {
  classifyToolCall,
  DEFAULT_FLEET_POLICY,
  type GateToolCall,
} from "@agent-workspace/utils/gate";
import { initCommand } from "./init.js";
import {
  fleetDir,
  gatePaths,
  gitCommonDir,
  gitInfo,
  isFleetWorkspace,
  localDay,
  USER_REPOS_FILE,
} from "../lib/gate-fast.js";
import {
  mainCheckoutDir,
  otherWorktrees,
  readWorktreeScript,
  repoLayout,
  worktreeChainLine,
  WORKTREE_HOOK_MARK,
  worktreeHookPaths,
  worktreeHookState,
  worktreeScript,
  worktreeStub,
  type RepoLayout,
} from "../lib/gate-worktrees.js";
import {
  addGateHook,
  buildGateReport,
  describePolicy,
  evaluateGate,
  foldTally,
  gateActor,
  gateHookHandler,
  gateHookKind,
  gateHookTarget,
  gateHookVariant,
  gatePostHandler,
  gateUserHookHandler,
  hasGateHook,
  loadFleetPolicy,
  parseSince,
  readObservations,
  readTally,
  removeGateHook,
  setGatePostHooks,
  settingsText,
  type GateLedger,
  type GateReport,
} from "../lib/gate.js";
import { gateHookMain } from "../lib/gate-hook.js";
import { approvalPaths, loadTrustAnchor } from "@agent-workspace/utils/gate-approval";
import { readChainIndex } from "../lib/gate-chain.js";
import {
  anyEnforcedAnywhere,
  listGateApprovals,
  readObservationsLenient,
  listScopedGrants,
  parseGateSettings,
  loadProjectGate,
  readGateEvents,
  replayEnforce,
  summarizeEnforcement,
  type EnforcementSummary,
  type GateApprovalView,
  type GateReplay,
  type GrantView,
} from "../lib/gate-enforce.js";
import { approvalLine, modeTable, trustStatus } from "./gate-enforce.js";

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

/** Read a project's local Claude Code settings, following a symlink to the file that holds them. Throws with the reason it cannot. */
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
      throw new Error(`${file} is a link to a file that does not exist. Nothing was changed.`);
  }
  if (raw === undefined) return { file, target, raw, settings: {} };
  try {
    return { file, target, raw, settings: JSON.parse(raw) as unknown };
  } catch {
    throw new Error(
      `${file} is not valid JSON. Nothing was changed; fix the file, then run the command again.`
    );
  }
}

/**
 * Write the settings back to the file that holds them, keeping its mode. A
 * read-only file is refused, not replaced. Throws with the reason it cannot.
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
    throw new Error(
      `${from.file} is read-only. Nothing was changed; make it writable, then run the command again.`
    );
  }
  const { mode } = await stat(from.target);
  try {
    await atomicWriteFile(from.target, content);
  } catch (err) {
    throw new Error(`Cannot write ${from.target}: ${(err as Error).message}. Nothing was changed.`);
  }
  await chmod(from.target, mode & 0o7777);
}

/** A settings file and what a command makes of it */
interface SettingsChange {
  from: SettingsFile;
  /** False when the settings stay as they are */
  changed: boolean;
  /** The text the file gets (its own text when nothing changes) */
  content: string;
}

/** Read a settings file and apply `change` to it; throws with the reason it cannot be done */
async function planSettings(
  file: string,
  change: (settings: unknown) => unknown
): Promise<SettingsChange> {
  const from = await readSettings(file);
  let next: unknown;
  try {
    next = change(from.settings);
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}. Nothing was changed.`);
  }
  const changed = next !== from.settings;
  if (!changed && from.raw !== undefined) return { from, changed, content: from.raw };
  try {
    return { from, changed, content: settingsText(next, from.raw) };
  } catch (err) {
    throw new Error(`${from.file}: ${(err as Error).message}. Nothing was changed.`);
  }
}

/** `planSettings`, or exit with its reason */
async function planSettingsOrFail(
  file: string,
  change: (settings: unknown) => unknown
): Promise<SettingsChange> {
  try {
    return await planSettings(file, change);
  } catch (err) {
    return fail((err as Error).message);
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
    await writeUserRepos(fleet, [...known]);
  });
}

/** The git directories of the installed projects, for the user-level hook (`gate/user-repos`) */
async function writeUserRepos(fleet: string, projects: string[]): Promise<void> {
  const dirs = new Set(projects.flatMap((dir) => gitCommonDir(dir) ?? []));
  await atomicWriteFile(join(fleet, USER_REPOS_FILE), [...dirs].sort().join("\n") + "\n");
}

/** Where the user-level hook goes: Claude Code's user settings */
const userSettingsPath = (): string => join(homedir(), ".claude", "settings.json");

/** A worktree's settings file and what install or uninstall makes of it, or why it is left alone */
type WorktreeTarget =
  | { dir: string; file: string; plan: SettingsChange }
  | { dir: string; file: string; skipped: string };

async function planWorktrees(
  layout: RepoLayout | undefined,
  change: (settings: unknown) => unknown
): Promise<WorktreeTarget[]> {
  const targets: WorktreeTarget[] = [];
  for (const { dir, missing, worktree } of layout ? otherWorktrees(layout) : []) {
    const file = settingsPath(dir);
    if (missing) {
      targets.push({
        dir,
        file,
        skipped: worktree.prunable
          ? `the worktree's directory is missing ("git worktree prune" removes its entry)`
          : "the directory does not exist in this worktree",
      });
      continue;
    }
    try {
      targets.push({ dir, file, plan: await planSettings(file, change) });
    } catch (err) {
      targets.push({ dir, file, skipped: (err as Error).message });
    }
  }
  return targets;
}

/** Write the planned worktree settings; one line each */
async function writeWorktrees(
  targets: WorktreeTarget[],
  done: string,
  already: string
): Promise<void> {
  for (const t of targets) {
    if ("skipped" in t) {
      console.log(`  Skipped the worktree ${t.dir}: ${t.skipped}`);
      continue;
    }
    if (!t.plan.changed) {
      console.log(`  Worktree: ${already} ${t.file}.`);
      continue;
    }
    try {
      await writeSettings(t.plan.from, t.plan.content);
      console.log(`  Worktree: ${done} ${t.file}.`);
    } catch (err) {
      console.log(`  Skipped the worktree ${t.dir}: ${(err as Error).message}`);
    }
  }
}

function printPlans(main: { file: string; plan: SettingsChange }, targets: WorktreeTarget[]): void {
  console.log(`# ${main.file}${main.plan.changed ? "" : " (no change)"}`);
  process.stdout.write(main.plan.content);
  for (const t of targets) {
    if ("skipped" in t) {
      console.log(`# ${t.file} (skipped: ${t.skipped})`);
      continue;
    }
    console.log(`# ${t.file}${t.plan.changed ? "" : " (no change)"}`);
    process.stdout.write(t.plan.content);
  }
}

const readText = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return undefined;
  }
};

/**
 * Add (with `content`) or remove (undefined) this project's entry in the
 * script that git's `post-checkout` hook runs for a new worktree, and the hook
 * itself when the repository has none of its own. A hook somebody else wrote is
 * never changed: the line that chains the gate's script is printed instead.
 */
async function updateWorktreeHook(
  layout: RepoLayout,
  content: string | undefined,
  print: boolean
): Promise<void> {
  const { script, stub, writable } = worktreeHookPaths(layout);
  const key = layout.rel === "" ? "." : layout.rel;
  if (!writable) {
    if (content !== undefined)
      console.log(
        `New worktrees: core.hooksPath sends git's hooks to ${layout.hooksDir}, so the gate writes no git hook. A worktree created from now on has no gate hook until you run this install again ("awp gate status" lists such worktrees).`
      );
    return;
  }
  const entries = readWorktreeScript(readText(script));
  if (content === undefined) entries.delete(key);
  else entries.set(key, content);
  const nextScript = entries.size > 0 ? worktreeScript(entries) : undefined;
  const hook = readText(stub);
  const ours = hook !== undefined && hook.includes(WORKTREE_HOOK_MARK);
  const stubText = worktreeStub(script);
  if (print) {
    if (nextScript !== undefined) {
      console.log(`# ${script}`);
      process.stdout.write(nextScript);
      if (hook === undefined || ours) {
        console.log(`# ${stub}`);
        process.stdout.write(stubText);
      }
    }
    return;
  }
  if (nextScript === undefined) {
    const had = readText(script) !== undefined;
    if (had) await unlink(script);
    if (ours) await unlink(stub);
    if (had && hook !== undefined && !ours && hook.includes(script))
      console.log(
        `Removed ${script}. ${stub} still names it; that line does nothing without the file, and you can delete it.`
      );
    return;
  }
  await mkdir(layout.hooksDir, { recursive: true });
  if (readText(script) !== nextScript) await atomicWriteFile(script, nextScript);
  await chmod(script, 0o755);
  if (hook === undefined || (ours && hook !== stubText)) {
    await atomicWriteFile(stub, stubText);
    await chmod(stub, 0o755);
  }
  if (content === undefined) return;
  if (hook !== undefined && !ours && !hook.includes(script)) {
    console.log(
      `New worktrees: NOT COVERED. ${stub} belongs to the repository and was left alone. To give new worktrees the gate hook, add this line to it:`
    );
    console.log(`  ${worktreeChainLine(script)}`);
  } else console.log(`New worktrees get the hook entry from git's post-checkout hook (${stub}).`);
}

/** awp gate install <project-dir> — add the hook to the project's .claude/settings.local.json and its worktrees' */
export async function gateInstallCommand(
  projectDir: string | undefined,
  options: { print?: boolean; sync?: boolean; enforce?: boolean; strict?: boolean; user?: boolean }
): Promise<void> {
  if (options.strict && !options.enforce) fail("--strict belongs to --enforce.");
  if (options.user) return gateUserInstall(projectDir, options);
  if (projectDir === undefined) return fail("Give a project directory, or --user.");
  const project = requireProjectDir(projectDir);
  const file = settingsPath(project);
  const change = (settings: unknown): unknown =>
    // The enforcing hook hears from Claude Code when a call it handed to the prompt ran
    setGatePostHooks(
      addGateHook(
        settings,
        gateHookHandler(process.execPath, HOOK_ENTRY, {
          sync: options.sync,
          enforce: options.enforce,
          strict: options.strict,
        })
      ),
      options.enforce ? gatePostHandler(process.execPath, HOOK_ENTRY) : undefined
    );
  const plan = await planSettingsOrFail(file, change);
  const layout = repoLayout(project);
  const worktrees = await planWorktrees(layout, change);
  const fresh = settingsText(change({}), undefined);
  if (options.print) {
    printPlans({ file, plan }, worktrees);
    if (layout) await updateWorktreeHook(layout, fresh, true);
    return;
  }
  if (!plan.changed) {
    console.log(`The gate hook is already installed in ${file}.`);
  } else {
    try {
      await writeSettings(plan.from, plan.content);
    } catch (err) {
      fail((err as Error).message);
    }
    console.log(
      `Installed the ${options.enforce ? "enforcing gate hook" : "gate hook"} in ${file}.`
    );
    if (options.enforce)
      console.log(
        'It stops calls only in classes that are set to enforce ("awp gate mode"); everything else is recorded as before.'
      );
    console.log(
      "Sessions that are already running in this project pick it up when Claude Code reloads its settings."
    );
  }
  await writeWorktrees(
    worktrees,
    "installed the gate hook in",
    "the gate hook is already installed in"
  );
  if (layout) await updateWorktreeHook(layout, fresh, false);
  // A project is known by its main checkout, which outlives the worktrees
  const main = layout ? mainCheckoutDir(layout) : undefined;
  const record =
    main !== undefined && layout && layout.worktrees[0].path !== layout.top ? main : project;
  if (record !== project) console.log(`Recorded the project as its main checkout, ${record}.`);
  await rememberProject(record, true);
  if (!isFleetWorkspace(fleetDir())) {
    console.log(
      `The fleet workspace ${fleetDir()} does not exist yet: the hook does nothing until you run "awp gate init".`
    );
  }
}

/** awp gate uninstall <project-dir> — remove the hook from the project's settings and its worktrees' */
export async function gateUninstallCommand(
  projectDir: string | undefined,
  options: { print?: boolean; user?: boolean }
): Promise<void> {
  if (options.user) return gateUserUninstall(projectDir, options);
  if (projectDir === undefined) return fail("Give a project directory, or --user.");
  const project = requireProjectDir(projectDir);
  const file = settingsPath(project);
  const change = (settings: unknown): unknown =>
    setGatePostHooks(removeGateHook(settings), undefined);
  const plan = await planSettingsOrFail(file, change);
  const layout = repoLayout(project);
  const worktrees = await planWorktrees(layout, change);
  if (options.print) {
    printPlans({ file, plan }, worktrees);
    return;
  }
  if (!plan.changed) {
    console.log(`The gate hook is not installed in ${file}.`);
  } else {
    try {
      await writeSettings(plan.from, plan.content);
    } catch (err) {
      fail((err as Error).message);
    }
    console.log(`Removed the gate hook from ${file}.`);
  }
  await writeWorktrees(
    worktrees,
    "removed the gate hook from",
    "the gate hook is not installed in"
  );
  if (layout) await updateWorktreeHook(layout, undefined, false);
  const main = layout ? mainCheckoutDir(layout) : undefined;
  await rememberProject(project, false);
  if (main !== undefined && main !== project) await rememberProject(main, false);
}

/** awp gate install --user — the hook in the user's Claude Code settings, acting only in installed projects */
async function gateUserInstall(
  projectDir: string | undefined,
  options: { print?: boolean; sync?: boolean; enforce?: boolean; strict?: boolean }
): Promise<void> {
  if (projectDir !== undefined)
    fail("--user installs one hook for every installed project: give no project directory.");
  if (options.strict)
    fail(
      "--strict is not offered with --user: a missing node binary would block every tool call of every session on this machine."
    );
  const file = userSettingsPath();
  const plan = await planSettingsOrFail(file, (settings) =>
    addGateHook(
      settings,
      gateUserHookHandler(process.execPath, HOOK_ENTRY, {
        sync: options.sync,
        enforce: options.enforce,
      })
    )
  );
  if (options.print) {
    console.log(`# ${file}${plan.changed ? "" : " (no change)"}`);
    process.stdout.write(plan.content);
    return;
  }
  if (!plan.changed) console.log(`The user-level gate hook is already installed in ${file}.`);
  else {
    try {
      await writeSettings(plan.from, plan.content);
    } catch (err) {
      fail((err as Error).message);
    }
    console.log(
      `Installed the user-level ${options.enforce ? "enforcing gate hook" : "gate hook"} in ${file}.`
    );
  }
  console.log(
    'It runs for every tool call of every Claude Code session of this user. Outside the repositories of the installed projects ("awp gate status") it ends after one git call, without starting node; inside them it does what the project hook does, unless the session\'s own settings already run the project hook.'
  );
  const fleet = fleetDir();
  if (!isFleetWorkspace(fleet)) {
    console.log(
      `The fleet workspace ${fleet} does not exist yet: the hook does nothing until you run "awp gate init" and install a project.`
    );
    return;
  }
  const projects = gatePaths(fleet).projects;
  await withFileLock(projects, async () =>
    writeUserRepos(fleet, (await loadJsonFile<string[]>(projects)) ?? [])
  );
}

/** awp gate uninstall --user */
async function gateUserUninstall(
  projectDir: string | undefined,
  options: { print?: boolean }
): Promise<void> {
  if (projectDir !== undefined)
    fail("--user removes the user-level hook: give no project directory.");
  const file = userSettingsPath();
  const plan = await planSettingsOrFail(file, (settings) => removeGateHook(settings));
  if (options.print) {
    console.log(`# ${file}${plan.changed ? "" : " (no change)"}`);
    process.stdout.write(plan.content);
    return;
  }
  if (!plan.changed) {
    console.log(`The user-level gate hook is not installed in ${file}.`);
    return;
  }
  try {
    await writeSettings(plan.from, plan.content);
  } catch (err) {
    fail((err as Error).message);
  }
  console.log(`Removed the user-level gate hook from ${file}.`);
}

/** Whether the hook is in a project's settings, and whether what it points at is there */
async function projectState(project: string): Promise<{
  hook: "installed" | "installed but not running" | "not installed" | "missing";
  problem?: string;
  /** Set for the hook that can stop a call */
  kind?: "enforce";
  /** Classes this project enforces on its own (`.awp/gate.json`) */
  ownModes?: Record<string, string>;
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
  const kind = gateHookKind(settings);
  let ownModes: Record<string, string> | undefined;
  try {
    ownModes = loadProjectGate(project)?.modes;
  } catch {
    // An unreadable project gate file: the hook reports it on the next call
  }
  // A shadow install is reported exactly as before; only the enforcing hook is named
  const extra = { ...(kind === "enforce" ? { kind } : {}), ...(ownModes ? { ownModes } : {}) };
  return gone !== undefined
    ? { hook: "installed but not running", problem: `${gone} does not exist`, ...extra }
    : { hook: "installed", ...extra };
}

/** Which gate handler a settings file holds: shadow, enforce, strict; undefined for none or an unreadable file */
function variantOf(file: string): "shadow" | "enforce" | "strict" | undefined {
  try {
    return gateHookVariant(JSON.parse(readFileSync(file, "utf-8")));
  } catch {
    return undefined;
  }
}

/** The command that gives every worktree the hook the project has */
function installCommandFor(file: string, project: string): string {
  const variant = variantOf(file);
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    // Not installed
  }
  const flags =
    variant === "strict"
      ? "--enforce --strict "
      : variant === "enforce"
        ? "--enforce "
        : gateHookKind(settings) === "sync"
          ? "--sync "
          : "";
  return `awp gate install ${flags}${project}`;
}

/**
 * The worktrees of a project's repository and whether each has the gate's
 * hook entry, of the same kind as the project's. Nothing outside a git
 * repository, or without git.
 */
function worktreeStatus(project: string, userHook: string | undefined): Record<string, unknown> {
  if (!existsSync(project)) return {};
  const layout = repoLayout(project);
  if (!layout) return {};
  const own = variantOf(settingsPath(project));
  const worktrees: Record<string, unknown>[] = [];
  let present = 0;
  let uncovered = 0;
  for (const { dir, missing } of otherWorktrees(layout)) {
    if (missing) {
      worktrees.push({ dir, hook: "missing" });
      continue;
    }
    present++;
    const hook = variantOf(settingsPath(dir));
    worktrees.push({
      dir,
      hook: hook ?? "none",
      ...(hook === undefined && userHook !== undefined ? { userHook } : {}),
    });
    if (own !== undefined && (hook ?? userHook) !== own) uncovered++;
  }
  const next = worktreeHookState(layout);
  return {
    worktrees,
    newWorktrees: next.covered
      ? { covered: true, via: next.stub }
      : { covered: false, reason: next.reason },
    uncovered,
    ...(uncovered > 0
      ? { worktreesTotal: present, fix: installCommandFor(settingsPath(project), project) }
      : {}),
  };
}

/**
 * Read the ledger, or exit 1 with the reason it cannot be read. Once the gate
 * is set up to enforce (there is or was an approver key), a damaged line in
 * the middle of the log is skipped and reported instead: what waits for
 * approval and what failed must stay visible then.
 */
async function readLedger(fleet: string): Promise<GateLedger & { damagedLines?: number[] }> {
  try {
    return await readObservations(fleet);
  } catch (err) {
    const setUp =
      existsSync(approvalPaths(fleet).key) ||
      loadTrustAnchor(fleet) !== undefined ||
      readChainIndex(fleet).keyIds.length > 0;
    if (!setUp) return fail((err as Error).message);
    return readObservationsLenient(fleet);
  }
}

const damagedNote = (lines: number[]): string =>
  `DAMAGED EVENT LOG: line${lines.length === 1 ? "" : "s"} ${lines.slice(0, 10).join(", ")}${lines.length > 10 ? ", ..." : ""} of .awp/store/events.jsonl ${lines.length === 1 ? "is" : "are"} not ${lines.length === 1 ? "an event" : "events"}. Skipped here; everything else is shown. The hash chain does not verify past the first of them: keep the file and find out what wrote it.`;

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
  const userVariant = variantOf(userSettingsPath());
  const userHook = userVariant ? { file: userSettingsPath(), hook: userVariant } : undefined;
  if (userHook) status.userHook = userHook;
  if (!initialised) {
    // The enforcing hook counts and logs what it did without a workspace
    const days = await readTally(fleet).catch(() => ({}));
    const without = summarizeEnforcement([], days, new Date(0), now);
    if (without.failOpen.total > 0 || without.failClosed.total > 0)
      status.withoutWorkspace = {
        failOpen: without.failOpen,
        failClosed: without.failClosed,
        lastLog: (await lastLine(paths.errorLog)) ?? null,
      };
  }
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
    const settings = await loadFleetPolicy(fleet).then(
      (p) => parseGateSettings(p.policy),
      () => undefined
    );
    const trust = await trustStatus(fleet);
    const enforcing = settings !== undefined && anyEnforcedAnywhere(settings);
    if (enforcing || trust.keyFile || trust.pinnedKeys.length > 0) {
      const gateEvents = readGateEvents(fleet);
      const approvals = await listGateApprovals(fleet, { now }).catch(() => []);
      Object.assign(status, {
        mode: enforcing ? "enforce" : "shadow",
        classes: settings ? modeTable(settings) : [],
        projectModes: settings?.projects ?? {},
        keyProblem: trust.keyProblem ?? null,
        keyResets: trust.keyResets,
        policyVersion: trust.policyVersion,
        strategy: settings?.strategy,
        approverKey: trust.key,
        policySignature: trust.policySignature,
        pendingApprovals: approvals.filter((a) => a.status === "pending"),
        unsignedDecisions: approvals.filter(
          (a) => a.status === "approved" && a.signature !== "valid"
        ).length,
        grants: listScopedGrants(fleet, gateEvents, { now }),
        enforcement: summarizeEnforcement(gateEvents, await readTally(fleet), new Date(0), now),
      });
    }
    Object.assign(status, {
      policy,
      interruptedCommit: await interruptedCommitPending(fleet).catch(() => false),
      projects: await Promise.all(
        projects.map(async (dir) => ({
          dir,
          ...(await projectState(dir)),
          ...worktreeStatus(dir, userHook?.hook),
        }))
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
      log: {
        tornLastLine: ledger.tornLastLine,
        ...(ledger.damagedLines?.length ? { damagedLines: ledger.damagedLines } : {}),
      },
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
  const classes = status.classes as ReturnType<typeof modeTable> | undefined;
  const enforcedNames = (classes ?? []).flatMap((c) =>
    c.mode === "enforce"
      ? [c.class]
      : Object.entries(c.kinds)
          .filter(([, m]) => m === "enforce")
          .map(([kind]) => `${c.class}/${kind}`)
  );
  const projectModes = (status.projectModes ?? {}) as Record<
    string,
    { modes: Record<string, string> }
  >;
  if (status.mode === "enforce")
    console.log(
      enforcedNames.length > 0
        ? `Mode: ENFORCE for ${enforcedNames.join(", ")}; shadow for everything else`
        : `Mode: ENFORCE in ${Object.keys(projectModes).length} project${Object.keys(projectModes).length === 1 ? "" : "s"} only; shadow for everything else`
    );
  else console.log("Mode: shadow (records, never blocks)");
  console.log(`Hook entry: ${HOOK_ENTRY}`);
  if (userHook) console.log(`User-level hook: ${userHook.hook} in ${userHook.file}`);
  const without = status.withoutWorkspace as
    | { failOpen: { total: number }; failClosed: { total: number }; lastLog: string | null }
    | undefined;
  if (without)
    console.log(
      `NO FLEET WORKSPACE, AND THE ENFORCING HOOK IS RUNNING: ${without.failOpen.total} calls were let through unchecked (fail-open), ${without.failClosed.total} stopped.${without.lastLog ? ` Last: ${without.lastLog}` : ""}\n  Restore the workspace ("awp gate init") or remove the hook ("awp gate uninstall <project>").`
    );
  if (!initialised) return;
  const policy = status.policy as { id?: string; hash?: string; error?: string };
  console.log(`Policy: ${policy.error ?? `${policy.id} (${policy.hash})`}`);
  const projects = status.projects as { dir: string; hook: string; problem?: string }[];
  console.log(`Projects: ${projects.length === 0 ? "none" : projects.length}`);
  for (const p of projects as ((typeof projects)[number] & {
    kind?: string;
    ownModes?: Record<string, string>;
  })[]) {
    const own = Object.keys(p.ownModes ?? {});
    console.log(
      `  ${p.dir} (${p.hook}${p.problem ? `: ${p.problem}` : ""}${p.kind === "enforce" ? ", enforcing hook" : ""}${own.length > 0 ? `, enforces on its own: ${own.join(", ")}` : ""})`
    );
    if (
      p.hook === "installed" &&
      p.kind !== "enforce" &&
      (status.mode === "enforce" || own.length > 0)
    )
      console.log(
        `    NOT ENFORCED HERE: this project has the shadow hook, which never stops a call. Run: awp gate install --enforce ${p.dir}`
      );
    if (p.problem)
      console.log(
        `    Nothing is recorded for this project. Build the CLI, then run: awp gate install ${p.dir}`
      );
    printWorktrees(p, p.hook === "installed" || p.hook === "installed but not running");
  }
  const obs = status.observations as { total: number; today: number; asksToday: number };
  console.log(
    `Observations: ${obs.total} risky parts recorded, ${obs.today} today (${obs.asksToday} tool calls would have asked)`
  );
  if ((status.log as { tornLastLine: boolean }).tornLastLine) console.log(TORN_NOTE);
  const damaged = (status.log as { damagedLines?: number[] }).damagedLines;
  if (damaged) console.log(damagedNote(damaged));
  console.log(`Other tool calls counted: ${status.otherCalls as number}`);
  console.log(`Dropped (lock busy or out of time): ${status.dropped as number}`);
  console.log(`Lost observations: ${lostText(status.lost as GateReport["lost"])}`);
  if ((status.overflowCalls as number) > 0)
    console.log(`Calls with more risky parts than are recorded: ${status.overflowCalls as number}`);
  if ((status.logRepairs as number) > 0)
    console.log(`Cut-off log lines set aside: ${status.logRepairs as number}`);
  console.log(`Hook errors: ${status.errors as number}`);
  console.log(`Last error: ${(status.lastError as string | null) ?? "none"}`);
  if (status.interruptedCommit)
    console.log(
      `INTERRUPTED COMMIT PENDING: a store session stopped in the middle of writing (${join(status.workspace as string, ".awp", "store", "commit.json")}). The next writing session finishes it. If it cannot (see "Last error"), nothing is recorded, no approval can be requested, decided or used, and an enforced call follows its class's rule for when the gate cannot decide, until the cause is fixed or the record is moved away.`
    );
  if (classes) printEnforcementStatus(status);
}

/** The worktree lines of a project in `awp gate status` */
function printWorktrees(p: Record<string, unknown>, installed: boolean): void {
  for (const w of (p.worktrees ?? []) as { dir: string; hook: string; userHook?: string }[])
    console.log(
      `    worktree ${w.dir}: ${
        w.hook === "none"
          ? w.userHook
            ? `no entry of its own; the user-level hook (${w.userHook}) covers it`
            : "NO GATE HOOK"
          : w.hook === "missing"
            ? "directory missing"
            : w.hook
      }`
    );
  const next = p.newWorktrees as { covered: boolean; via?: string; reason?: string } | undefined;
  if (next && installed)
    console.log(
      next.covered
        ? `    New worktrees: get the hook entry from git's post-checkout hook (${next.via})`
        : `    New worktrees: NOT COVERED (${next.reason}). Run the install again after creating one.`
    );
  if (typeof p.uncovered === "number" && p.uncovered > 0)
    console.log(
      `    UNCOVERED: ${p.uncovered} of ${p.worktreesTotal as number} worktrees have no gate hook, or another kind than the project's; Claude Code sessions started there are not gated as this project. Run: ${p.fix as string}`
    );
}

/** The enforcement part of `awp gate status`: shown once a class is enforced or an approver key exists */
function printEnforcementStatus(status: Record<string, unknown>): void {
  const classes = status.classes as ReturnType<typeof modeTable>;
  const key = status.approverKey as {
    keyId: string;
    source: string;
    file: string;
    problem?: string;
  } | null;
  const enforcement = status.enforcement as EnforcementSummary;
  const pending = status.pendingApprovals as GateApprovalView[];
  const grants = status.grants as GrantView[];
  console.log("");
  console.log("Enforcement:");
  for (const c of classes) {
    const kinds = Object.entries(c.kinds)
      .map(([kind, m]) => `${kind}: ${m}`)
      .join(", ");
    console.log(
      `  ${c.class.padEnd(16)} ${c.mode.padEnd(8)} when the gate cannot decide: ${c.onError === "allow" ? "ALLOW (fail open)" : "deny"}${kinds ? `   (${kinds})` : ""}`
    );
  }
  console.log(
    `  A call that needs approval is: ${status.strategy === "ask" ? "handed to the session's own permission prompt (ask)" : "blocked until a person approves (queue)"}`
  );
  for (const [dir, entry] of Object.entries(
    (status.projectModes ?? {}) as Record<string, { modes: Record<string, string> }>
  ))
    console.log(
      `  ${dir} enforces on its own (signed fleet policy): ${Object.keys(entry.modes).join(", ")}`
    );
  console.log(
    key
      ? `  Approver key: ${key.keyId}, trusted from ${key.file}${key.source === "fleet" ? " (a file sessions could replace; see the threat model in docs/GATE.md)" : " (system file)"}`
      : "  Approver key: NONE THE GATE TRUSTS: no approval can be accepted"
  );
  if (key?.problem)
    console.log(
      `    WARNING: the system trust file protects nothing as it is: ${key.problem}. The file and the directory it is in should be owned by root and writable by nobody else (sudo chown root ${key.file}; sudo chmod 644 ${key.file}; the same with 755 for the directory).`
    );
  if (status.keyProblem) console.log(`    KEY PROBLEM: ${status.keyProblem as string}`);
  for (const r of (status.keyResets ?? []) as { at: string; keyId: string; previous: string }[])
    console.log(
      `    KEY RESET: key ${r.keyId} was created ${r.at} without the passphrase of the key before it (${r.previous}). If that was not you, somebody else holds the gate now.`
    );
  const version = status.policyVersion as { signed: number; log: number } | undefined;
  console.log(
    `  Policy signature: ${status.policySignature as string}${version ? ` (version ${version.signed}; the event log has ${version.log})` : ""}`
  );
  if (status.policySignature !== "valid" && key)
    console.log('    Every risky call is stopped until a person runs "awp gate sign".');
  console.log(`  Waiting for approval: ${pending.length}`);
  for (const a of pending) console.log(`    ${approvalLine(a)}`);
  console.log(`  Grants in force: ${grants.filter((g) => !g.problem).length}`);
  for (const g of grants)
    console.log(
      `    ${g.grantId}  ${g.scope} ${g.scope === "repo" ? g.repoId : g.session}  ${g.class}/${g.kind}  ${g.target ?? "-"}  ${g.minutesLeft} min left, used ${g.uses}x${g.problem ? `  NOT ACCEPTED: ${g.problem}` : ""}`
    );
  const byClass = (counts: Record<string, number>): string =>
    Object.entries(counts)
      .map(([cls, n]) => `${cls} ${n}`)
      .join(", ");
  console.log(
    `  FAIL-OPEN (enforced calls let through because the gate could not decide): ${enforcement.failOpen.total}${enforcement.failOpen.total > 0 ? ` (${byClass(enforcement.failOpen.byClass)}${enforcement.failOpen.last ? `; last ${enforcement.failOpen.last}` : ""})` : ""}`
  );
  console.log(
    `  Stopped because the gate could not decide: ${enforcement.failClosed.total}${enforcement.failClosed.total > 0 ? ` (${byClass(enforcement.failClosed.byClass)})` : ""}`
  );
  if ((status.unsignedDecisions as number) > 0 || enforcement.ignoredDecisions > 0)
    console.log(
      `  Decisions without a valid signature: ${status.unsignedDecisions as number} in the store, ignored ${enforcement.ignoredDecisions} times`
    );
  const t = enforcement.lastTamper;
  console.log(
    `  Tamper attempts denied: ${enforcement.tamperAttempts}${t ? `; last ${t.at} by session ${t.session}: ${t.summary}` : ""}`
  );
}

/** What enforce would have done with the shadow observations, and what it did */
function printEnforceEvidence(replay: GateReplay, enforcement: EnforcementSummary): void {
  console.log("");
  console.log("If these classes had been enforced (replay of the shadow observations):");
  if (replay.classes.length === 0) console.log("  (no call would have needed approval)");
  for (const c of replay.classes) {
    console.log(
      `  ${c.class}: ${c.asks} asks${c.asksPerDay === null ? "" : ` (${c.asksPerDay} per day)`}, about ${c.blockedMinutes} min blocked at ${replay.assumedResponseMinutes} min per answer`
    );
    console.log(
      `      a grant given at the first ask would have covered: session 15 min ${c.covered.session15}, session 60 min ${c.covered.session60}, repo 15 min ${c.covered.repo15}, repo 60 min ${c.covered.repo60}`
    );
  }
  const decisions = Object.entries(enforcement.decisions);
  if (
    decisions.length === 0 &&
    enforcement.failOpen.total === 0 &&
    enforcement.failClosed.total === 0
  )
    return;
  console.log("");
  console.log(`Enforced parts: ${decisions.map(([d, n]) => `${d} ${n}`).join(", ") || "none"}`);
  console.log(
    `FAIL-OPEN (enforced calls let through because the gate could not decide): ${enforcement.failOpen.total}   stopped for the same reason: ${enforcement.failClosed.total}`
  );
  console.log(
    `Tamper attempts denied: ${enforcement.tamperAttempts}   decisions without a valid signature ignored: ${enforcement.ignoredDecisions}`
  );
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
  enforce?: boolean;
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
  const tallyDays = await readTally(fleet);
  const report = buildGateReport(ledger.events, tallyDays, since, now);
  if (ledger.damagedLines?.length && !options.json) console.log(damagedNote(ledger.damagedLines));
  const replay = replayEnforce(ledger.events, since, now);
  const enforcement = summarizeEnforcement(readGateEvents(fleet), tallyDays, since, now);
  if (options.json)
    console.log(
      JSON.stringify(
        {
          ...report,
          tornLastLine: ledger.tornLastLine,
          // The shadow report keeps its shape: the dashboard derives the same object
          ...(options.enforce
            ? {
                ...(ledger.damagedLines?.length ? { damagedLines: ledger.damagedLines } : {}),
                enforceReplay: replay,
                enforcement,
              }
            : {}),
        },
        null,
        2
      )
    );
  else {
    printReport(report, ledger.tornLastLine);
    printEnforceEvidence(replay, enforcement);
  }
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
