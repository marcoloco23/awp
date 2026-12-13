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
  /** Age in milliseconds after which a lock is considered stale (default: 1_800_000 = 30min) */
  staleThreshold?: number;
}

interface LockPayload {
  pid: number;
  createdAt: string;
  token?: string;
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

/** Grace period (ms) before treating an unreadable lock file as corrupt */
const CORRUPT_LOCK_GRACE_MS = 250;

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Check if a process is still alive via signal 0.
 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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
 * - Detects stale locks via timestamp age and PID liveness
 * - Verifies lock ownership before unlinking on release
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  options?: FileLockOptions
): Promise<T> {
  const timeout = options?.timeout ?? 10_000;
  const staleThreshold = options?.staleThreshold ?? 30 * 60 * 1000;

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
    const startedAt = Date.now();
    let attempt = 0;

    while (Date.now() - startedAt < timeout) {
      attempt++;

      const payload = JSON.stringify(
        { pid: process.pid, token, createdAt: new Date().toISOString() },
        null,
        2
      );

      try {
        await createLockFileAtomically(lockPath, payload, token);

        const nextContext = new Set(heldInChain);
        nextContext.add(normalizedPath);

        try {
          return await LOCK_CONTEXT.run(nextContext, fn);
        } finally {
          await releaseLockFile(lockPath, token);
        }
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw err;

        // Lock file exists — check if stale or owned by a dead process
        const lockPayload = await readLockPayload(lockPath);
        if (lockPayload) {
          const createdAt = Date.parse(lockPayload.createdAt);
          const isStale =
            !Number.isFinite(createdAt) || Date.now() - createdAt > staleThreshold;
          const isAlive = isProcessAlive(lockPayload.pid);

          if (isStale || !isAlive) {
            await rm(lockPath, { force: true }).catch(() => {});
            continue;
          }
        } else {
          // Only remove an unreadable/corrupt lock file after a brief grace window
          try {
            const info = await stat(lockPath);
            if (Date.now() - info.mtimeMs >= CORRUPT_LOCK_GRACE_MS) {
              await rm(lockPath, { force: true }).catch(() => {});
              continue;
            }
          } catch {
            // Lock disappeared between EEXIST and stat — retry immediately
            continue;
          }
        }

        // Lock is held by a live process — wait with backoff
        const delay = Math.min(1000, 50 * attempt);
        await new Promise((r) => setTimeout(r, delay));
      }
    }

    // Timeout
    const lockPayload = await readLockPayload(lockPath);
    const owner = lockPayload?.pid ? `pid=${lockPayload.pid}` : "unknown";
    throw new Error(`File lock timeout (${timeout}ms): ${owner} holds ${lockPath}`);
  } finally {
    releaseQueue();
    if (PROCESS_MUTEXES.get(normalizedPath) === chained) {
      PROCESS_MUTEXES.delete(normalizedPath);
    }
  }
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
