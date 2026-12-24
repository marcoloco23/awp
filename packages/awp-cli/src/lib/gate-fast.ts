/**
 * The part of the shadow gate that runs on every tool call of an opted-in
 * session. It uses the file system only and imports nothing heavy: a call in no
 * risky class costs one small append.
 */

import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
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
  for (const lock of [
    join(fleet, ".awp", "store.sync.lock"),
    `${gatePaths(fleet).tally}.lock`,
    callLockPath(fleet),
  ]) {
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
  try {
    unlinkSync(`${callLockPath(fleet)}.${process.pid}`);
  } catch {
    // Not waiting for the list of calls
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

/** The git directories of the repositories with an installed project (`gate/user-repos`) */
function installedRepos(fleet: string): string[] {
  try {
    return readFileSync(join(fleet, USER_REPOS_FILE), "utf-8")
      .split("\n")
      .filter((line) => line !== "");
  } catch {
    return [];
  }
}

/** True when `dir` is in a repository with an installed project. Never throws. */
export function inInstalledRepo(fleet: string, dir: string): boolean {
  try {
    const common = gitCommonDir(dir);
    return common !== undefined && installedRepos(fleet).includes(common);
  } catch {
    return false;
  }
}

/**
 * The `.worktreeinclude` files that hand the gate's hook entry to the
 * worktrees Claude Code creates: the main checkout's of every repository with
 * an installed project (`gate/user-repos`), wherever the call runs, and the
 * one at the top of the checkout `cwd` is in when that repository has one.
 * Empty when no project is installed. Never throws.
 */
export function installedIncludeFiles(fleet: string, cwd: string): string[] {
  try {
    const repos = installedRepos(fleet);
    const files = new Set<string>();
    for (const common of repos)
      if (basename(common) === ".git") files.add(join(dirname(common), ".worktreeinclude"));
    const common = gitCommonDir(cwd);
    if (common !== undefined && repos.includes(common))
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
 * The calls whose records are written. A session whose worktree has the
 * gate's entry may also run its parent session's hook, and Claude Code starts
 * the matching hooks of a call in parallel: each hook process decides the call
 * itself, and this list keeps two of its records, the tally line of a call in
 * no class and the shadow observation, from being written twice. No answer is
 * ever read from it, and it holds back no other event: a line that is planted
 * or lost can only drop such a duplicate or let one through. One line
 * per record, `<call key> <what> <written at> <pid>`, and one when the process
 * that wrote it exits, `end <pid> <exited at>` (times in milliseconds since the
 * epoch). A record counts as written for a hook process that started before
 * the writer exited; without its end line, before `CALL_SPAN_MS` after it was
 * written. A hook that starts after the writer exited is an identical call
 * made again, or a hook of the same call that started late: it records again.
 */
export const callLedgerPath = (fleet: string): string => join(gatePaths(fleet).dir, "calls.log");
const callLockPath = (fleet: string): string => join(gatePaths(fleet).dir, "calls.lock");
/** The longest a hook process runs: the 60 s timeout of the gate's entries */
export const CALL_SPAN_MS = 60_000;
/** When this process started, milliseconds since the epoch */
export const processStart = (): number => performance.timeOrigin;
/** Size at which the list is cut back to the records of the last two `CALL_SPAN_MS` */
const CALL_LEDGER_MAX_BYTES = 64 * 1024;
/** Size above which the list is not read before it is cut back: every hook then records */
const CALL_LEDGER_READ_MAX_BYTES = 4 * CALL_LEDGER_MAX_BYTES;
/** Longest wait for the list's lock, which is held for a read and an append; then the hook records */
const CALL_LOCK_WAIT_MS = 50;
/** A lock older than this, or this far in the future, is broken: it is held for microseconds */
const CALL_LOCK_STALE_MS = 5000;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * What names one tool call: a SHA-256 over the session and tool call ids, the
 * tool, its input and the directory, as Claude Code sent them. Undefined
 * without a `tool_use_id`: such a call is recorded by every hook, as before.
 */
export function callKey(input: unknown): string | undefined {
  const i = input as {
    session_id?: unknown;
    tool_use_id?: unknown;
    tool_name?: unknown;
    tool_input?: unknown;
    cwd?: unknown;
  } | null;
  if (typeof i?.tool_use_id !== "string" || i.tool_use_id === "") return undefined;
  return createHash("sha256")
    .update(
      JSON.stringify([
        i.session_id ?? null,
        i.tool_use_id,
        i.tool_name ?? null,
        i.tool_input ?? null,
        i.cwd ?? null,
      ])
    )
    .digest("hex")
    .slice(0, 32);
}

let lockDirNoted = false;

/**
 * Run `fn` holding the list's lock; undefined when the lock is not had within
 * `CALL_LOCK_WAIT_MS`. A lock whose holder has exited, that is older than
 * `CALL_LOCK_STALE_MS` or as far in the future, or that cannot be read and is
 * that old, is broken. A directory in its place is left alone: the lock is
 * then not had at all, and `gate/hook.log` says so once per process.
 */
function withCallLock<T>(fleet: string, fn: () => T): { value: T } | undefined {
  const lock = callLockPath(fleet);
  const mine = `${lock}.${process.pid}`;
  const until = Date.now() + CALL_LOCK_WAIT_MS;
  try {
    writeFileSync(mine, JSON.stringify({ pid: process.pid }));
  } catch {
    return undefined;
  }
  try {
    for (;;) {
      try {
        // A link is made whole or not at all: the lock is never seen without its holder
        linkSync(mine, lock);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      }
      let stale = false;
      try {
        const st = statSync(lock);
        if (st.isDirectory()) {
          if (!lockDirNoted) {
            lockDirNoted = true;
            logGateLine(
              fleet,
              "calls",
              "gate/calls.lock is a directory; duplicates are not looked for"
            );
          }
          return undefined;
        }
        stale = Math.abs(Date.now() - st.mtimeMs) > CALL_LOCK_STALE_MS;
        let pid: unknown;
        try {
          pid = (JSON.parse(readFileSync(lock, "utf-8")) as { pid?: unknown } | null)?.pid;
        } catch {
          // Not a lock this process can read: broken once it is old enough
        }
        if (stale || (typeof pid === "number" && pid !== process.pid && !alive(pid))) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        // Released meanwhile
      }
      if (Date.now() >= until) return undefined;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
    try {
      return { value: fn() };
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        // Broken by another process after it waited too long
      }
    }
  } finally {
    try {
      unlinkSync(mine);
    } catch {
      // Gone already
    }
  }
}

/** Whether `<key> <what>` is in the list, written since `startedAt`; called holding the lock */
function inLedger(fleet: string, key: string, what: string, startedAt: number): boolean {
  const file = callLedgerPath(fleet);
  try {
    if (statSync(file).size > CALL_LEDGER_READ_MAX_BYTES) return false;
  } catch {
    return false;
  }
  const text = readFileSync(file, "utf-8");
  const needle = `${key} ${what} `;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    if (at > 0 && text[at - 1] !== "\n") continue;
    const eol = text.indexOf("\n", at);
    if (eol === -1) break;
    const [written, pid] = text
      .slice(at + needle.length, eol)
      .split(" ")
      .map(Number);
    // Written long after this process started: a clock that jumped
    if (!(written - CALL_SPAN_MS <= startedAt)) continue;
    const end = `end ${pid} `;
    let exited = written + CALL_SPAN_MS;
    for (let e = text.indexOf(end, eol); e !== -1; e = text.indexOf(end, e + 1)) {
      if (text[e - 1] !== "\n") continue;
      exited = Number(text.slice(e + end.length, text.indexOf("\n", e)));
      break;
    }
    if (startedAt <= exited) return true;
  }
  return false;
}

let endNoted = false;
/**
 * Write this process's end line when it exits, once it has written a record:
 * under the list's lock like every other line, so that a cut does not lose it,
 * and also when the process is ended with SIGTERM.
 */
function noteEnd(fleet: string): void {
  if (endNoted) return;
  endNoted = true;
  process.on("exit", () => {
    const line = `end ${process.pid} ${Date.now()}\n`;
    try {
      if (withCallLock(fleet, () => appendFileSync(callLedgerPath(fleet), line)) === undefined)
        appendFileSync(callLedgerPath(fleet), line);
    } catch {
      // Then the record holds for CALL_SPAN_MS
    }
  });
  process.once("SIGTERM", () => process.exit(143));
}

/**
 * Whether a record `what` of the call `key` was written by a process that had
 * not exited when this one started (`startedAt`). False when the list cannot be read in time: a record
 * written twice is better than none. Never throws.
 */
export function callRecorded(
  fleet: string,
  key: string,
  what: string,
  startedAt: number = processStart()
): boolean {
  try {
    return withCallLock(fleet, () => inLedger(fleet, key, what, startedAt))?.value === true;
  } catch {
    return false;
  }
}

/** Note that the record `what` of the call `key` is written. Never throws. */
export function noteRecorded(fleet: string, key: string, what: string): void {
  try {
    noteEnd(fleet);
    withCallLock(fleet, () =>
      appendFileSync(callLedgerPath(fleet), `${key} ${what} ${Date.now()} ${process.pid}\n`)
    );
  } catch {
    // A second hook of the call then records it again
  }
}

/**
 * Count one call (`tally`) unless another hook of the same call has counted
 * it. The look and the count are made under the list's lock; without the lock
 * the call is counted. Returns what `tally` returns, false when not counted.
 */
export function tallyCall(
  fleet: string,
  name: string,
  key: string | undefined,
  startedAt: number = processStart()
): boolean {
  if (key === undefined) return tally(fleet, name);
  try {
    const done = withCallLock(fleet, () => {
      if (inLedger(fleet, key, "tally", startedAt)) return false;
      const first = tally(fleet, name);
      noteEnd(fleet);
      appendFileSync(callLedgerPath(fleet), `${key} tally ${Date.now()} ${process.pid}\n`);
      return first;
    });
    return done === undefined ? tally(fleet, name) : done.value;
  } catch {
    return tally(fleet, name);
  }
}

/**
 * Cut the list back once it is over its size: to the calls of the last
 * two `CALL_SPAN_MS` among its newest `CALL_LEDGER_MAX_BYTES / 2` bytes, so that
 * a pass reads a bounded part whatever the size, and stamps from a clock that
 * jumped go too. Run after a hook has answered, never before. Never throws.
 */
export function trimCallLedger(fleet: string, now: number = Date.now()): void {
  try {
    const file = callLedgerPath(fleet);
    if (statSync(file).size <= CALL_LEDGER_MAX_BYTES) return;
    withCallLock(fleet, () => {
      const fd = openSync(file, "r");
      let tail: string;
      try {
        const size = fstatSync(fd).size;
        const length = Math.min(size, CALL_LEDGER_MAX_BYTES / 2);
        const buffer = Buffer.alloc(length);
        readSync(fd, buffer, 0, length, size - length);
        tail = buffer.toString("utf-8");
      } finally {
        closeSync(fd);
      }
      // The first line of the tail may be cut
      const kept = tail
        .split("\n")
        .slice(1)
        .filter((line) => {
          // `<key> <what> <written at> <pid>` and `end <pid> <exited at>`
          const stamp = Number(line.split(" ")[2]);
          return line !== "" && Math.abs(now - stamp) <= 2 * CALL_SPAN_MS;
        });
      const part = `${file}.${process.pid}`;
      writeFileSync(part, kept.map((line) => `${line}\n`).join(""));
      renameSync(part, file);
    });
  } catch {
    // Tried again after the next call
  }
}
