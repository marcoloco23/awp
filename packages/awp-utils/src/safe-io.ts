/**
 * Safe file I/O utilities.
 *
 * Provides atomic writes (temp file + rename), file locking with per-path
 * in-process mutex serialization, atomic lock-file creation, ownership-checked
 * lock release, stale detection, optional backup rotation, and safe JSON helpers.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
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
   * host (written on another host, or unreadable) is considered stale (default: 30_000).
   * A lock held by a live process on this host is never stale, however old it is.
   */
  staleThreshold?: number;
}

interface LockPayload {
  pid: number;
  createdAt: string;
  token?: string;
  /** Host the holder runs on; absent in lock files written by older builds */
  host?: string;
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
 * Is the lock at `lockPath` stale? On this host only a dead holder makes it stale:
 * a live holder is never broken, however long it holds. A lock without a host was
 * written by an older build, which only ever judged by pid, so it is judged the
 * same way. A lock from another host, or one that cannot be read, is judged by age.
 */
async function isLockStale(lockPath: string, staleThreshold: number): Promise<boolean> {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(lockPath)).mtimeMs;
  } catch {
    return false; // Gone already: the next creation attempt decides
  }
  const payload = await readLockPayload(lockPath);
  if (payload && (payload.host === undefined || payload.host === hostname())) {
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
  const payload = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
  try {
    await createLockFileAtomically(guardPath, payload, randomUUID());
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    // Another breaker is at work; clear its guard only if it crashed long ago
    const info = await stat(guardPath).catch(() => null);
    if (info && Date.now() - info.mtimeMs > staleThreshold) {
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

/**
 * Wait until the lock file can be created for `token`, breaking it only when stale.
 */
async function acquireLockFile(
  lockPath: string,
  token: string,
  timeout: number,
  staleThreshold: number
): Promise<void> {
  const startedAt = Date.now();
  for (let attempt = 1; ; attempt++) {
    // A fresh payload per attempt: `createdAt` is when the lock was taken, not when the wait began
    const payload = JSON.stringify(
      { pid: process.pid, host: hostname(), token, createdAt: new Date().toISOString() },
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

    if (Date.now() - startedAt >= timeout) {
      const lockPayload = await readLockPayload(lockPath);
      const owner = lockPayload?.pid ? `pid=${lockPayload.pid}` : "unknown";
      throw new Error(`File lock timeout (${timeout}ms): ${owner} holds ${lockPath}`);
    }

    // Short, jittered back-off so many waiting processes do not retry in step
    await new Promise((r) => setTimeout(r, Math.min(200, 5 * attempt) + Math.random() * 5));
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
 * - Breaks a lock only when its holder is dead (same host), or when a lock from
 *   another host or an unreadable lock is older than `staleThreshold`
 * - Breakers take turns and re-check, so racing breakers never yield two holders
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
