/**
 * Safe file I/O utilities.
 *
 * Provides atomic writes (temp file + rename), file locking with per-path
 * in-process mutex serialization, atomic lock-file creation, ownership-checked
 * lock release, stale detection, optional backup rotation, and safe JSON helpers.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface AtomicWriteOptions {
  /** Enable backup rotation on overwrite (default: false) */
  backup?: boolean;
  /** Maximum number of backup copies to keep (default: 5) */
  maxBackups?: number;
}

export interface FileLockOptions {
  /** Lock acquisition timeout in milliseconds (default: 10_000) */
  timeout?: number;
  /**
   * Age in milliseconds after which a lock that cannot be tied to a process on this
   * machine (written on another machine, or unreadable) is considered stale (default:
   * 30_000). A lock held by a live process on this machine is never stale, however old.
   */
  staleThreshold?: number;
}

interface LockPayload {
  pid: number;
  createdAt: string;
  token?: string;
  /** Host name the holder runs under; absent in lock files written by older builds */
  host?: string;
  /** Stable id of the holder's machine (`getMachineId`); absent when it has none */
  machine?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// In-process mutex queue & re-entrancy tracking
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Per-path FIFO promise chain that serializes concurrent coroutines within the
 * same Node.js process before they contend on the filesystem lock.
 */
const PROCESS_MUTEXES = new Map<string, Promise<void>>();

/**
 * Tracks lock paths held by the current async execution chain so genuinely
 * nested `withFileLock(p, () => withFileLock(p, ...))` calls do not deadlock,
 * while sibling concurrent calls still serialize on `PROCESS_MUTEXES`.
 */
const LOCK_CONTEXT = new AsyncLocalStorage<Set<string>>();

/** Default age (ms) after which a lock from another host, or an unreadable one, is stale */
const FOREIGN_LOCK_STALE_MS = 30_000;

/** Subdirectory of the workspace root whose `store.sync` lock serializes workspace writes */
const STORE_LOCK_TARGET = [".awp", "store.sync"] as const;

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Check if a process is still alive via signal 0. A process we may not signal
 * (EPERM: it belongs to another user) exists, so it counts as alive.
 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const MACHINE_IDS = new Map<string, string | undefined>();

function readMachineId(path: string): string | undefined {
  try {
    const id = readFileSync(path, "utf-8").trim();
    return /^[\w-]{8,64}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A random id for this user on this machine, created on first use and kept in the
 * user's configuration directory (`$XDG_CONFIG_HOME/awp/machine-id`, `%APPDATA%` on
 * Windows; `AWP_MACHINE_ID_FILE` overrides the path). Unlike the host name it does
 * not change when the network does. Undefined when the file can be neither read nor
 * created; lock files then carry the host name only.
 */
export function getMachineId(): string | undefined {
  // `||`, not `??`: a variable set to the empty string counts as unset, or the
  // file would land in the current directory
  const path =
    process.env.AWP_MACHINE_ID_FILE ||
    join(
      process.platform === "win32"
        ? process.env.APPDATA || join(homedir(), "AppData", "Roaming")
        : process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
      "awp",
      "machine-id"
    );
  if (MACHINE_IDS.has(path)) return MACHINE_IDS.get(path);
  let id = readMachineId(path);
  if (id === undefined) {
    // Written in full to a temp file and then linked into place: processes that
    // start together all end up reading the one id whose link came first
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(tmp, `${randomUUID()}\n`, { flag: "wx" });
      linkSync(tmp, path);
    } catch {
      // Lost the race, or the directory cannot be written: whatever is there decides
    }
    try {
      unlinkSync(tmp);
    } catch {
      // Never created
    }
    id = readMachineId(path);
  }
  MACHINE_IDS.set(path, id);
  return id;
}

/** Who a lock, guard or queue ticket of this process says it belongs to */
function selfIdentity(): { pid: number; host: string; machine?: string } {
  const machine = getMachineId();
  return { pid: process.pid, host: hostname(), ...(machine !== undefined ? { machine } : {}) };
}

/**
 * Was this payload written on this machine? Decided by the machine id when both
 * sides have one, else by the host name. A payload with neither comes from an older
 * build, which only ever judged by pid, so it counts as local.
 */
function isFromThisMachine(payload: { host?: string; machine?: string }): boolean {
  const mine = getMachineId();
  if (payload.machine !== undefined && mine !== undefined) return payload.machine === mine;
  return payload.host === undefined || payload.host === hostname();
}

/**
 * Read and parse lock file payload.
 */
async function readLockPayload(lockPath: string): Promise<LockPayload | null> {
  try {
    const raw = await readFile(lockPath, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.pid !== "number" || typeof parsed.createdAt !== "string") return null;
    return {
      pid: parsed.pid,
      createdAt: parsed.createdAt,
      token: typeof parsed.token === "string" ? parsed.token : undefined,
      host: typeof parsed.host === "string" ? parsed.host : undefined,
      machine: typeof parsed.machine === "string" ? parsed.machine : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Atomically create a lock file containing `payload` so other callers never
 * observe a zero-byte lock file between creation and write.
 */
async function createLockFileAtomically(
  lockPath: string,
  payload: string,
  token: string
): Promise<void> {
  const dir = dirname(lockPath);
  const tmpPath = join(dir, `.${basename(lockPath)}.${process.pid}.${token}.tmp`);

  await mkdir(dir, { recursive: true });
  await writeFile(tmpPath, payload, { encoding: "utf-8", flag: "wx" });

  try {
    await link(tmpPath, lockPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EXDEV" || code === "EPERM" || code === "ENOSYS") {
      // Filesystems without hard-link support: fall back to exclusive open
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(payload, "utf-8");
      } finally {
        await handle.close();
      }
      return;
    }
    throw err;
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * Is the lock at `lockPath` stale? On this machine only a dead holder makes it stale:
 * a live holder is never broken, however long it holds. A lock from another machine,
 * or one that cannot be read, is judged by age.
 */
async function isLockStale(lockPath: string, staleThreshold: number): Promise<boolean> {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(lockPath)).mtimeMs;
  } catch {
    return false; // Gone already: the next creation attempt decides
  }
  const payload = await readLockPayload(lockPath);
  if (payload && isFromThisMachine(payload)) {
    return !isProcessAlive(payload.pid);
  }
  const at = payload ? Date.parse(payload.createdAt) : mtimeMs;
  return !Number.isFinite(at) || Date.now() - at > staleThreshold;
}

/**
 * Remove a stale lock. Breakers take turns through a `.break` guard file and judge
 * the lock again under it, so a lock that a faster breaker already replaced with a
 * live one is never removed. Returns true when this call removed the lock.
 */
async function breakStaleLock(lockPath: string, staleThreshold: number): Promise<boolean> {
  const guardPath = `${lockPath}.break`;
  const payload = JSON.stringify({ ...selfIdentity(), createdAt: new Date().toISOString() });
  try {
    await createLockFileAtomically(guardPath, payload, randomUUID());
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    // Another breaker is at work; clear its guard only if that breaker is gone
    if (await isLockStale(guardPath, staleThreshold)) {
      await unlink(guardPath).catch(() => {});
    }
    return false;
  }
  try {
    if (!(await isLockStale(lockPath, staleThreshold))) return false;
    await unlink(lockPath).catch(() => {});
    return true;
  } finally {
    await unlink(guardPath).catch(() => {});
  }
}

/** Temp files of lock creation that are at least this old (ms) were left by a crash */
const LEFTOVER_TEMP_MS = 5_000;

/**
 * Remove the temp files that crashed processes left next to `lockPath`
 * (`.<lock name>.<pid>.<uuid>.tmp`, and the same for the `.break` guard).
 */
async function removeLeftoverTempFiles(lockPath: string): Promise<void> {
  const dir = dirname(lockPath);
  const prefix = `.${basename(lockPath)}.`;
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(?:break\.)?(\d+)\.[0-9a-f-]{36}\.tmp$/.exec(name.slice(prefix.length));
    if (!match || isProcessAlive(Number(match[1]))) continue;
    const info = await stat(join(dir, name)).catch(() => null);
    if (info && Date.now() - info.mtimeMs > LEFTOVER_TEMP_MS) {
      await unlink(join(dir, name)).catch(() => {});
    }
  }
}

// Waiters take turns through tickets: empty files in `<lock>.queue/`, named
// `<queued at>.<gives up at>.<pid>.<machine tag>.<random>` so that sorting the names
// gives the order of arrival. Tickets only decide who may try next; the lock file
// alone decides who holds the lock, so a lost or wrong ticket can cost a turn, never
// mutual exclusion.

/** A ticket this long (ms) past the time its waiter gives up belongs to nobody */
const TICKET_GRACE_MS = 2_000;

/** No ticket is honoured for longer than this (ms) after it was queued, whatever deadline it names */
const TICKET_MAX_MS = 60_000;

/**
 * The first waiter looks every few ms. One that leaves a free lock alone for this
 * long (ms) is not running (stopped, paused in a debugger) and is passed.
 */
const IDLE_HEAD_MS = 500;

function machineTag(): string {
  return createHash("sha256")
    .update(getMachineId() ?? hostname())
    .digest("hex")
    .slice(0, 8);
}

/** Does the ticket belong to a process that is no longer waiting? */
function isTicketAbandoned(name: string): boolean {
  const [queuedAt, deadline, pid, tag] = name.split(".");
  const until = Math.min(Number(deadline), Number(queuedAt) + TICKET_MAX_MS);
  if (!(Date.now() <= until + TICKET_GRACE_MS)) return true;
  return tag === machineTag() && !isProcessAlive(Number(pid));
}

/** Put a ticket into the queue; `name` re-creates a ticket that somebody removed */
async function enqueueTicket(queueDir: string, deadline: number, name?: string): Promise<string> {
  const pad = (ms: number) => String(Math.min(ms, 1e14 - 1)).padStart(14, "0");
  const ticket =
    name ??
    [pad(Date.now()), pad(deadline), process.pid, machineTag(), randomUUID().slice(0, 8)].join(".");
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(queueDir, { recursive: true });
      await writeFile(join(queueDir, ticket), "");
      return ticket;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      // The last waiter to leave removed the directory just now, under either call
      if (code === "ENOENT" && attempt < 20) continue;
      if (code === "EEXIST" || code === "ENOTDIR") {
        throw new Error(
          `Cannot wait for the lock: ${queueDir} is not a directory. Move that file away, then try again.`
        );
      }
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        throw new Error(`Cannot wait for the lock: ${queueDir} cannot be written (${code}).`);
      }
      throw err;
    }
  }
}

/**
 * Look at the queue: how many waiters are ahead of `ticket` (ahead of everybody
 * still to come, without one) and which is first. Abandoned tickets are removed on
 * the way, and a ticket of the caller that somebody removed is put back.
 */
async function waitersAhead(
  queueDir: string,
  ticket?: string
): Promise<{ ahead: number; first?: string }> {
  const names = await readdir(queueDir).catch(() => [] as string[]);
  if (ticket !== undefined && !names.includes(ticket)) {
    await enqueueTicket(queueDir, 0, ticket);
  }
  const live: string[] = [];
  let removed = false;
  for (const name of names.sort()) {
    if (ticket !== undefined && name >= ticket) break;
    if (isTicketAbandoned(name)) {
      await unlink(join(queueDir, name)).catch(() => {});
      removed = true;
    } else {
      live.push(name);
    }
  }
  if (removed) await rmdir(queueDir).catch(() => {}); // Succeeds only when it is empty now
  return { ahead: live.length, first: live[0] };
}

/**
 * Wait until the lock file can be created for `token`, breaking it only when stale.
 * A caller that finds the lock taken, or others waiting for it, queues up; the first
 * in the queue is the only one that tries for the lock. A first waiter that leaves a
 * free lock untaken for `IDLE_HEAD_MS` is passed.
 */
async function acquireLockFile(
  lockPath: string,
  token: string,
  timeout: number,
  staleThreshold: number
): Promise<void> {
  const startedAt = Date.now();
  const queueDir = `${lockPath}.queue`;
  let ticket: string | undefined;
  let idleHead: { name: string; since: number } | undefined;
  try {
    for (;;) {
      const { ahead, first } = await waitersAhead(queueDir, ticket);
      if (first !== undefined) {
        // Tickets only order the waiters, so passing one never costs exclusion. Its
        // ticket is removed: a waiter that is running puts it back at its next look
        // and keeps its place, one that is not no longer holds up every hand-over.
        const free = !existsSync(lockPath) || (await isLockStale(lockPath, staleThreshold));
        if (!free || idleHead?.name !== first) {
          idleHead = { name: first, since: Date.now() };
        } else if (Date.now() - idleHead.since > IDLE_HEAD_MS) {
          await unlink(join(queueDir, first)).catch(() => {});
          idleHead = undefined;
          continue;
        }
      }
      if (ahead === 0) {
        // A fresh payload per attempt: `createdAt` is when the lock was taken, not when the wait began
        const payload = JSON.stringify(
          { ...selfIdentity(), token, createdAt: new Date().toISOString() },
          null,
          2
        );
        try {
          await createLockFileAtomically(lockPath, payload, token);
          return;
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
        if (
          (await isLockStale(lockPath, staleThreshold)) &&
          (await breakStaleLock(lockPath, staleThreshold))
        ) {
          continue;
        }
      }

      if (Date.now() - startedAt >= timeout) {
        const lockPayload = await readLockPayload(lockPath);
        const owner = lockPayload?.pid ? `pid=${lockPayload.pid}` : "unknown";
        throw new Error(`File lock timeout (${timeout}ms): ${owner} holds ${lockPath}`);
      }

      if (ticket === undefined) {
        ticket = await enqueueTicket(queueDir, startedAt + timeout);
        await removeLeftoverTempFiles(lockPath);
        continue; // Look again: an earlier ticket may have appeared meanwhile
      }
      // The first in the queue looks often; the others only need to notice their turn
      const pause = ahead === 0 ? 5 : Math.min(50, 10 * ahead);
      await new Promise((r) => setTimeout(r, pause + Math.random() * 5));
    }
  } finally {
    if (ticket !== undefined) {
      await unlink(join(queueDir, ticket)).catch(() => {});
      await rmdir(queueDir).catch(() => {}); // Succeeds only when nobody else waits
    }
  }
}

/**
 * Release a lock file only if it still belongs to `token`.
 */
async function releaseLockFile(lockPath: string, token: string): Promise<void> {
  const current = await readLockPayload(lockPath);
  if (!current || (current.token !== undefined && current.token !== token)) {
    return;
  }
  await rm(lockPath, { force: true }).catch(() => {});
}

/**
 * Rotate backup files: .bak → .bak.1, .bak.1 → .bak.2, etc.
 * Deletes the oldest backup if at max capacity.
 */
async function rotateBackups(filePath: string, maxBackups: number): Promise<void> {
  if (maxBackups <= 1) return;

  const backupBase = `${filePath}.bak`;
  const maxIndex = maxBackups - 1;

  // Delete oldest
  await unlink(`${backupBase}.${maxIndex}`).catch(() => {});

  // Shift all down
  for (let i = maxIndex - 1; i >= 1; i--) {
    await rename(`${backupBase}.${i}`, `${backupBase}.${i + 1}`).catch(() => {});
  }

  // Move current .bak to .bak.1
  await rename(backupBase, `${backupBase}.1`).catch(() => {});
}

// ─────────────────────────────────────────────────────────────────────────────
// atomicWriteFile
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Write a file atomically using temp file + rename.
 *
 * - Writes content to a uniquely-named temp file
 * - Optionally backs up the existing file with rotation (`backup: true`)
 * - Atomically renames the temp file to the target
 * - Falls back to copyFile on cross-device or Windows errors
 * - Cleans up the temp file on failure
 */
export async function atomicWriteFile(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions
): Promise<void> {
  const doBackup = options?.backup === true;
  const maxBackups = options?.maxBackups ?? 5;

  const dir = dirname(filePath);
  const base = basename(filePath);
  const tmp = join(dir, `${base}.${process.pid}.${randomUUID()}.tmp`);

  // Ensure directory exists
  await mkdir(dir, { recursive: true });

  // Write to temp file
  await writeFile(tmp, content, { encoding: "utf-8" });

  try {
    // Backup existing file only when explicitly enabled
    if (doBackup && existsSync(filePath)) {
      await rotateBackups(filePath, maxBackups);
      await copyFile(filePath, `${filePath}.bak`).catch(() => {});
    }

    // Atomic rename
    await rename(tmp, filePath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;

    // Cross-device rename or Windows permission error: fall back to copy
    if (code === "EXDEV" || code === "EPERM" || code === "EEXIST") {
      await copyFile(tmp, filePath);
      await unlink(tmp).catch(() => {});
      return;
    }

    // Clean up temp file on unexpected error
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// withFileLock
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Execute a function while holding an exclusive file lock.
 *
 * - Serializes concurrent same-process coroutines via a per-path Promise mutex queue
 * - Allows genuine nested re-entrant calls within the same async execution chain
 * - Creates the OS lock file atomically with a unique owner token (no empty-file TOCTOU)
 * - Breaks a lock only when its holder is dead (same machine), or when a lock from
 *   another machine or an unreadable lock is older than `staleThreshold`
 * - Breakers take turns and re-check, so racing breakers never yield two holders
 * - Waiting processes queue up and get the lock in the order they arrived
 * - Verifies lock ownership before unlinking on release
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  options?: FileLockOptions
): Promise<T> {
  const timeout = options?.timeout ?? 10_000;
  const staleThreshold = options?.staleThreshold ?? FOREIGN_LOCK_STALE_MS;

  const normalizedPath = resolve(filePath);
  const lockPath = `${normalizedPath}.lock`;

  // Allow nested re-entrancy only within the same async call chain
  const heldInChain = LOCK_CONTEXT.getStore();
  if (heldInChain?.has(normalizedPath)) {
    return fn();
  }

  // Enqueue behind any active in-process holder for this path
  const prev = PROCESS_MUTEXES.get(normalizedPath) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const next = new Promise<void>((resolveQueue) => {
    releaseQueue = resolveQueue;
  });
  const chained = prev.then(() => next);
  PROCESS_MUTEXES.set(normalizedPath, chained);

  await prev;

  try {
    const token = randomUUID();
    await acquireLockFile(lockPath, token, timeout, staleThreshold);

    const nextContext = new Set(heldInChain);
    nextContext.add(normalizedPath);

    try {
      return await LOCK_CONTEXT.run(nextContext, fn);
    } finally {
      await releaseLockFile(lockPath, token);
    }
  } finally {
    releaseQueue();
    if (PROCESS_MUTEXES.get(normalizedPath) === chained) {
      PROCESS_MUTEXES.delete(normalizedPath);
    }
  }
}

/**
 * Execute a function while holding the workspace store lock (`.awp/store.sync`).
 *
 * Every writer of workspace state takes this one lock: store sessions
 * (`withWorkspaceStore` with `mutate`) and `awp sync` pulls, conflict resolutions
 * and signal imports. Nested calls in the same async chain re-enter. Take it
 * before any per-file lock, never after.
 */
export function withStoreLock<T>(
  workspaceRoot: string,
  fn: () => Promise<T>,
  options?: FileLockOptions
): Promise<T> {
  return withFileLock(join(workspaceRoot, ...STORE_LOCK_TARGET), fn, options);
}

// ─────────────────────────────────────────────────────────────────────────────
// safeWriteJson
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Write a JSON file atomically with directory creation.
 */
export async function safeWriteJson(
  filePath: string,
  data: unknown,
  options?: AtomicWriteOptions
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await atomicWriteFile(filePath, JSON.stringify(data, null, 2) + "\n", options);
}

// ─────────────────────────────────────────────────────────────────────────────
// loadJsonFile
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Load and parse a JSON file, returning undefined if missing or corrupt.
 */
export async function loadJsonFile<T = unknown>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await readFile(filePath, "utf-8");
    return JSON.parse(raw) as T;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || err instanceof SyntaxError) {
      return undefined;
    }
    throw err;
  }
}
