/**
 * The part of the shadow gate that runs on every tool call of an opted-in
 * session. It uses the file system only and imports nothing heavy: a call in no
 * risky class costs one small append.
 */

import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { MANIFEST_PATH } from "@agent-workspace/core";
import { redactText } from "@agent-workspace/utils/gate";

/** Largest per-day tally log; calls beyond it that day are not counted */
const TALLY_LOG_MAX_BYTES = 4 * 1024 * 1024;
/** Size at which the error log is rotated to `hook.log.1` */
const ERROR_LOG_MAX_BYTES = 256 * 1024;

/** Tally lines that are not tool names */
export const TALLY_DROPPED = "!dropped";
export const TALLY_ERROR = "!error";
/** `!lost:<cause>`: a risky part that was seen and could not be recorded */
export const TALLY_LOST = "!lost";
/** A call with more risky parts than are recorded for one call */
export const TALLY_OVERFLOW = "!overflow";
/** A cut-off last line of the event log was set aside */
export const TALLY_REPAIRED = "!repaired";

/** A name as it is stored: word characters, dots, colons and hyphens only, and capped */
export function cleanName(value: string, max: number): string {
  return value.replace(/[^\w.:-]/g, "_").slice(0, max);
}

/** The one fleet workspace of this machine: `AWP_FLEET_DIR`, or `~/.awp/fleet` */
export function fleetDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.AWP_FLEET_DIR || join(homedir(), ".awp", "fleet"));
}

/** Files of the gate inside the fleet workspace */
export function gatePaths(fleet: string): {
  dir: string;
  policy: string;
  projects: string;
  tallyDir: string;
  tally: string;
  errorLog: string;
} {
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

/** Local calendar day of a time, `YYYY-MM-DD` */
export function localDay(at: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** Path of the tally log of a day */
export function tallyLogPath(fleet: string, day: string): string {
  return join(gatePaths(fleet).tallyDir, `${day}.log`);
}

/**
 * Count one call: append one short line to the day's tally log. One `write` of a
 * few bytes in append mode, so concurrent sessions never interleave. Returns
 * true when this call started the day's log. Never throws.
 */
export function tally(fleet: string, name: string, at: Date = new Date()): boolean {
  try {
    const file = tallyLogPath(fleet, localDay(at));
    let size = -1;
    try {
      size = statSync(file).size;
    } catch {
      // First call of the day
    }
    if (size > TALLY_LOG_MAX_BYTES) return false;
    appendFileSync(file, `${name.replace(/[^\w.:!/-]/g, "_").slice(0, 100)}\n`);
    return size === -1;
  } catch {
    return false;
  }
}

/**
 * Append one line to the gate's log, redacted and capped. The log is rotated
 * once, so it holds at most twice its size limit. Never throws.
 */
export function logGateLine(
  fleet: string,
  where: string,
  err: unknown,
  at: Date = new Date()
): void {
  try {
    const file = gatePaths(fleet).errorLog;
    try {
      if (statSync(file).size > ERROR_LOG_MAX_BYTES) renameSync(file, `${file}.1`);
    } catch {
      // No log yet
    }
    const message = err instanceof Error ? err.message : String(err);
    appendFileSync(file, `${at.toISOString()} ${where}: ${redactText(message, 300)}\n`);
  } catch {
    // An unwritable workspace: nothing to do, and nothing to tell the session
  }
}

/** Log an error of the hook and count it. Never throws. */
export function logGateError(
  fleet: string,
  where: string,
  err: unknown,
  at: Date = new Date()
): void {
  logGateLine(fleet, where, err, at);
  tally(fleet, TALLY_ERROR, at);
}

/**
 * Remove the lock files and queue tickets of this process in the fleet
 * workspace, synchronously: for a hook that has to exit while it holds or
 * waits for a lock. Other processes would break such a lock once they see that
 * its holder is gone; this spares them the wait. Never throws.
 */
export function releaseOwnLocksSync(fleet: string): void {
  for (const lock of [join(fleet, ".awp", "store.sync.lock"), `${gatePaths(fleet).tally}.lock`]) {
    try {
      const holder = JSON.parse(readFileSync(lock, "utf-8")) as { pid?: unknown };
      if (holder.pid === process.pid) unlinkSync(lock);
    } catch {
      // No lock, or not ours to read
    }
    try {
      const queue = `${lock}.queue`;
      for (const ticket of readdirSync(queue)) {
        if (ticket.split(".")[2] === String(process.pid)) unlinkSync(join(queue, ticket));
      }
      rmdirSync(queue); // Succeeds only when nobody else waits
    } catch {
      // No queue, or others are waiting in it
    }
  }
}

/** Branch and repository name of the git checkout that contains `dir`, read from its files */
export function gitInfo(dir: string): { branch?: string; repo?: string } {
  try {
    for (let at = resolve(dir); ; at = dirname(at)) {
      const dotGit = join(at, ".git");
      if (existsSync(dotGit)) {
        let gitDir = dotGit;
        let repo = basename(at);
        if (statSync(dotGit).isFile()) {
          // A linked worktree or submodule: `.git` is a file that points at the git directory
          const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf-8"));
          if (!pointer) return { repo };
          gitDir = isAbsolute(pointer[1]) ? pointer[1] : resolve(at, pointer[1]);
          const main = /^(.*)\/\.git\/worktrees\/[^/]+$/.exec(gitDir);
          if (main) repo = basename(main[1]);
        }
        const head = readFileSync(join(gitDir, "HEAD"), "utf-8").trim();
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
        return { repo, ...(ref ? { branch: ref[1] } : {}) };
      }
      if (dirname(at) === at) return {};
    }
  } catch {
    return {};
  }
}

/** Marks the gate's handler in a settings file, so install and uninstall find exactly it */
export const GATE_HOOK_MARK = "# awp-shadow-gate";

/**
 * The git directories of the installed projects, one per line, in the fleet
 * workspace: what the user-level hook asks before it does anything.
 */
export const USER_REPOS_FILE = "gate/user-repos";

/**
 * The git directory shared by every worktree of the repository that contains
 * `dir`, resolved, read from its files. Undefined outside a repository.
 */
export function gitCommonDir(dir: string): string | undefined {
  try {
    for (let at = resolve(dir); ; at = dirname(at)) {
      const dotGit = join(at, ".git");
      if (existsSync(dotGit)) {
        let gitDir = dotGit;
        if (statSync(dotGit).isFile()) {
          const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf-8"));
          if (!pointer) return undefined;
          gitDir = isAbsolute(pointer[1]) ? pointer[1] : resolve(at, pointer[1]);
          try {
            const common = readFileSync(join(gitDir, "commondir"), "utf-8").trim();
            gitDir = isAbsolute(common) ? common : resolve(gitDir, common);
          } catch {
            // A submodule: its own git directory
          }
        }
        return realpathSync(gitDir);
      }
      if (dirname(at) === at) return undefined;
    }
  } catch {
    return undefined;
  }
}

/**
 * For the user-level hook: true when the call's directory is in a repository
 * of an installed project, and the session does not already run the gate's
 * project hook from its own settings (the directory it started in,
 * `CLAUDE_PROJECT_DIR`, or the top of that checkout), which would count the
 * call twice. For the enforcing user-level hook only a project hook that
 * enforces counts. Reads two or three small files; never throws.
 */
export function userScopeAllows(
  fleet: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  enforce = false
): boolean {
  try {
    const common = gitCommonDir(cwd);
    if (common === undefined) return false;
    const listed = readFileSync(join(fleet, USER_REPOS_FILE), "utf-8").split("\n");
    if (!listed.includes(common)) return false;
    const started = env.CLAUDE_PROJECT_DIR;
    if (started) {
      const tops = [resolve(started)];
      for (let at = resolve(started); dirname(at) !== at; at = dirname(at))
        if (existsSync(join(at, ".git"))) {
          tops.push(at);
          break;
        }
      for (const dir of tops) {
        try {
          const local = readFileSync(join(dir, ".claude", "settings.local.json"), "utf-8");
          if (local.includes(enforce ? `--enforce 2>/dev/null ${GATE_HOOK_MARK}` : GATE_HOOK_MARK))
            return false;
        } catch {
          // No local settings there
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The `.worktreeinclude` files that hand the gate's hook entry to the
 * worktrees Claude Code creates, when the repository that contains `cwd` has
 * an installed project (`gate/user-repos`): the main checkout's and the one at
 * the top of the checkout `cwd` is in. Empty elsewhere. Never throws.
 */
export function installedIncludeFiles(fleet: string, cwd: string): string[] {
  try {
    const common = gitCommonDir(cwd);
    if (common === undefined) return [];
    if (!readFileSync(join(fleet, USER_REPOS_FILE), "utf-8").split("\n").includes(common))
      return [];
    const files = new Set<string>();
    if (basename(common) === ".git") files.add(join(dirname(common), ".worktreeinclude"));
    for (let at = resolve(cwd); ; at = dirname(at)) {
      if (existsSync(join(at, ".git"))) {
        files.add(join(at, ".worktreeinclude"));
        break;
      }
      if (dirname(at) === at) break;
    }
    return [...files];
  } catch {
    return [];
  }
}

/** Claude Code's user settings, where `awp gate install --user` writes */
export const userSettingsFile = (): string => join(homedir(), ".claude", "settings.json");

/**
 * For the shadow project hook: true when the enforcing user-level hook is
 * installed and takes this call (see `userScopeAllows`). That hook counts and
 * records the call itself, so the shadow hook leaves it alone and the call is
 * counted once. Never throws.
 */
export function enforcingUserHookTakes(
  fleet: string,
  cwd: string,
  env: NodeJS.ProcessEnv
): boolean {
  try {
    if (
      !readFileSync(userSettingsFile(), "utf-8").includes(
        `--enforce --user 2>/dev/null ${GATE_HOOK_MARK}`
      )
    )
      return false;
    // The user hook's first test runs in the hook's own directory, the second on the call's
    return (
      userScopeAllows(fleet, process.cwd(), env, true) && userScopeAllows(fleet, cwd, env, true)
    );
  } catch {
    return false;
  }
}

/** `host/path` with the host in lower case: a host name reads the same in any case, a path does not */
export const lowerHost = (url: string): string =>
  url.replace(/^[^/]+/, (host) => host.toLowerCase());

/**
 * What identifies the repository that contains `dir`, for an approval: the URL
 * of its `origin` remote without scheme, user part and `.git` (so two clones
 * and two worktrees of one repository are the same), or the path of the
 * checkout when it has no origin. For a directory outside any repository, the
 * directory itself.
 */
export function repoIdentity(dir: string): string {
  try {
    for (let at = resolve(dir); ; at = dirname(at)) {
      const dotGit = join(at, ".git");
      if (existsSync(dotGit)) {
        let gitDir = dotGit;
        let top = at;
        if (statSync(dotGit).isFile()) {
          const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf-8"));
          if (!pointer) return `path:${at}`;
          gitDir = isAbsolute(pointer[1]) ? pointer[1] : resolve(at, pointer[1]);
          try {
            // A linked worktree keeps its configuration in the main git directory
            const common = readFileSync(join(gitDir, "commondir"), "utf-8").trim();
            gitDir = isAbsolute(common) ? common : resolve(gitDir, common);
            // The main checkout holds the git directory as `.git`; a bare repository is its git directory
            top = basename(gitDir) === ".git" ? dirname(gitDir) : gitDir;
          } catch {
            // A submodule: its own git directory
          }
        }
        let config = "";
        try {
          config = readFileSync(join(gitDir, "config"), "utf-8");
        } catch {
          // No configuration
        }
        const origin = /\[remote\s+"origin"\][^[]*?^\s*url\s*=\s*(\S+)\s*$/m.exec(config)?.[1];
        if (origin === undefined) return `path:${top}`;
        const url = origin
          .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
          .replace(/^[^@/]*@/, "")
          .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
          .replace(/\.git\/?$/, "")
          .replace(/\/+$/, "");
        return `git:${lowerHost(url)}`;
      }
      if (dirname(at) === at) return `dir:${resolve(dir)}`;
    }
  } catch {
    return `dir:${resolve(dir)}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// One tool call, several hook processes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Where the hook processes of one tool call find each other: a session whose
 * worktree has the gate's entry may also run its parent session's hook, and
 * Claude Code starts the matching hooks of a call in parallel.
 */
export const callsDir = (fleet: string): string => join(gatePaths(fleet).dir, "calls");
/** How long the files of a call are kept; the hooks of one call start together */
const CALL_KEEP_MS = 10 * 60_000;
/** A process that has started is never older than this, whatever its clock says */
const CALL_ID_MAX = 64;

/** What the process that took a call left when it finished */
export interface CallFinish {
  /** When it finished, milliseconds since the epoch */
  at: number;
  /** What it answered Claude Code (enforcing hook); "" for nothing */
  output?: string;
}

/** This process takes the call, or another one already has it */
export type CallClaim =
  | {
      own: true;
      /** Say what this process answered; written once, also on exit */
      finish: (output?: string) => void;
    }
  | {
      own: false;
      /** `shadow` or `enforce`: the hook that took it */
      kind: string;
      pid: number;
      /** Set when it has finished */
      finished?: CallFinish;
    };

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

function readFinish(file: string): CallFinish | undefined {
  try {
    const done = JSON.parse(readFileSync(file, "utf-8")) as { at?: unknown; output?: unknown };
    if (typeof done.at !== "number") return undefined;
    return { at: done.at, ...(typeof done.output === "string" ? { output: done.output } : {}) };
  } catch {
    return undefined;
  }
}

/** Delete the files of calls older than `CALL_KEEP_MS`, at most once in that time */
function pruneCalls(dir: string, now: number): void {
  const stamp = join(dir, "@pruned");
  try {
    if (now - statSync(stamp).mtimeMs < CALL_KEEP_MS) return;
    utimesSync(stamp, now / 1000, now / 1000);
  } catch {
    writeFileSync(stamp, "");
  }
  for (const name of readdirSync(dir)) {
    if (name === "@pruned") continue;
    try {
      if (now - statSync(join(dir, name)).mtimeMs > CALL_KEEP_MS) unlinkSync(join(dir, name));
    } catch {
      // Gone already
    }
  }
}

/**
 * Take one tool call (`session_id` and `tool_use_id` of the hook input) for
 * this process, or learn which process has it. The first process to link its
 * claim file takes it; another one that started before the first had finished
 * is a second hook of the same call. A claim whose process finished before
 * this one started, or died without finishing, is an earlier call with the
 * same ids, and is taken over. `kind` says what this process does with it;
 * `onExit` is the output recorded when it exits without saying. Undefined when
 * the files cannot be written: the caller then handles the call, as before.
 * Never throws.
 */
export function claimCall(
  fleet: string,
  sessionId: string,
  toolUseId: string,
  kind: "shadow" | "enforce",
  options: { startedAt?: number; onExit?: string } = {}
): CallClaim | undefined {
  try {
    const dir = callsDir(fleet);
    const key = `${cleanName(sessionId, CALL_ID_MAX)}@${cleanName(toolUseId, CALL_ID_MAX)}`;
    const file = join(dir, key);
    const doneFile = `${file}@done`;
    const startedAt = options.startedAt ?? performance.timeOrigin;
    const tmp = `${file}@${process.pid}`;
    try {
      writeFileSync(tmp, `${kind} ${process.pid}\n`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, `${kind} ${process.pid}\n`);
    }
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // A link is made whole or not at all: the claim is never seen half written
          linkSync(tmp, file);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          const [holderKind, pidText] = readFileSync(file, "utf-8").trim().split(" ");
          const pid = Number(pidText);
          const finished = readFinish(doneFile);
          const same = finished ? startedAt < finished.at : pid !== process.pid && alive(pid);
          if (same) return { own: false, kind: holderKind, pid, ...(finished ? { finished } : {}) };
          // An earlier call with the same ids, or a process that died on it
          for (const old of [doneFile, file]) {
            try {
              unlinkSync(old);
            } catch {
              // Another process took it over first
            }
          }
          continue;
        }
        let written = false;
        const finish = (output?: string): void => {
          if (written) return;
          written = true;
          try {
            const part = `${doneFile}@${process.pid}`;
            writeFileSync(
              part,
              JSON.stringify({ at: Date.now(), ...(output !== undefined ? { output } : {}) })
            );
            renameSync(part, doneFile);
          } catch {
            // A second hook then waits for this one to exit, and takes the call over
          }
        };
        process.on("exit", () => finish(options.onExit));
        pruneCalls(dir, Date.now());
        return { own: true, finish };
      }
      return undefined;
    } finally {
      unlinkSync(tmp);
    }
  } catch {
    return undefined;
  }
}

/**
 * Wait until the process that took a call has finished, or is gone without
 * finishing (undefined), or `ms` have passed (undefined).
 */
export async function waitForCall(
  fleet: string,
  sessionId: string,
  toolUseId: string,
  pid: number,
  ms: number
): Promise<CallFinish | undefined> {
  const doneFile = join(
    callsDir(fleet),
    `${cleanName(sessionId, CALL_ID_MAX)}@${cleanName(toolUseId, CALL_ID_MAX)}@done`
  );
  const until = Date.now() + ms;
  for (;;) {
    const finished = readFinish(doneFile);
    if (finished) return finished;
    if (!alive(pid) || Date.now() >= until) return readFinish(doneFile);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
