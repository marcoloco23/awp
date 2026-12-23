import { AsyncLocalStorage } from "node:async_hooks";
import { withStoreLock, type FileLockOptions } from "@agent-workspace/utils";
import {
  appendEventLogFile,
  type AppendEventsOptions,
  importMarkdown,
  openMarkdownSession,
  type SnapshotSection,
} from "./markdown-snapshot.js";
import { PostgresStore, type PgPoolLike } from "./postgres-store.js";
import { SqliteStore } from "./sqlite-store.js";
import type { EventInput, EventRecord, SocietyStore } from "./types.js";

/**
 * Configuration options for opening a live `SocietyStore`.
 */
export interface OpenSocietyStoreOptions {
  /** Store URL (`postgres://...`, `postgresql://...`, `sqlite:///path`, or `sqlite://:memory:`) */
  url?: string;
  /** Explicit SQLite database file path (defaults to `":memory:"`) */
  sqlitePath?: string;
  /** Optional injected PostgreSQL pool */
  pool?: PgPoolLike;
}

/**
 * Open and initialize a `SocietyStore` backend from a connection URL or local path.
 */
export async function openSocietyStore(
  options: OpenSocietyStoreOptions = {}
): Promise<SocietyStore> {
  if (options.pool) {
    const store = new PostgresStore({ pool: options.pool });
    await store.initialize();
    return store;
  }

  const url = options.url;
  if (url && (url.startsWith("postgres://") || url.startsWith("postgresql://"))) {
    const store = new PostgresStore({ connectionString: url });
    await store.initialize();
    return store;
  }

  let sqlitePath = options.sqlitePath ?? ":memory:";
  if (url?.startsWith("sqlite://")) {
    sqlitePath = url.slice("sqlite://".length) || ":memory:";
  }

  const store = new SqliteStore({ path: sqlitePath });
  await store.initialize();
  return store;
}

/** A live database: the store object the caller passed, or the `AWP_STORE_URL` it was opened from */
type LiveStoreKey = SocietyStore | string;

/** A write session and the transaction-scoped store it runs on */
interface WriteSession {
  tx: SocietyStore;
  /** False once the transaction has ended; work that outlives the session must not join it */
  open: boolean;
}

/**
 * Write sessions open in the current async chain. A session nested in one of them
 * joins its transaction (as a savepoint) instead of opening a second one that would
 * wait for the first forever.
 */
const OPEN_WRITE_SESSIONS = new AsyncLocalStorage<Map<LiveStoreKey, WriteSession>>();

/** Per-URL tail of the write sessions this process has queued */
const WRITE_SESSION_QUEUES = new Map<string, Promise<void>>();

/**
 * Run `fn` against a live database. A mutating session is one write transaction:
 * what it reads cannot change before it writes, and a throw rolls all of it back.
 */
function runOnLiveStore<T>(
  key: LiveStoreKey,
  store: SocietyStore,
  fn: (store: SocietyStore) => Promise<T>,
  mutate: boolean | undefined
): Promise<T> {
  if (!mutate) return fn(store);
  const inSession = async (tx: SocietyStore): Promise<T> => {
    const session: WriteSession = { tx, open: true };
    const sessions = new Map(OPEN_WRITE_SESSIONS.getStore()).set(key, session);
    try {
      return await OPEN_WRITE_SESSIONS.run(sessions, () => fn(tx));
    } finally {
      session.open = false;
    }
  };
  if (store.withWriteTransaction) return store.withWriteTransaction(inSession);
  return store.withTransaction(inSession);
}

/**
 * Let the write sessions one process opens on the same URL take turns. Each has its
 * own connection, and SQLite waits for the write lock synchronously: without the
 * queue a second session would block the event loop the first one needs to finish.
 */
async function inWriteSessionQueue<T>(url: string, run: () => Promise<T>): Promise<T> {
  const prev = WRITE_SESSION_QUEUES.get(url) ?? Promise.resolve();
  let release!: () => void;
  const tail = prev.then(() => new Promise<void>((resolve) => (release = resolve)));
  WRITE_SESSION_QUEUES.set(url, tail);
  await prev;
  try {
    return await run();
  } finally {
    release();
    if (WRITE_SESSION_QUEUES.get(url) === tail) WRITE_SESSION_QUEUES.delete(url);
  }
}

/**
 * Options for executing an operation against a workspace-scoped `SocietyStore`.
 */
export interface WorkspaceStoreSessionOptions {
  /** When true, persists mutated store sections back to the Markdown workspace via `exportMarkdown` */
  mutate?: boolean;
  /** Optional subset of snapshot sections to load (and export on mutation) */
  sections?: SnapshotSection[];
  /** Custom societies root directory for societies/experiments */
  societiesRoot?: string;
  /** Optional pre-opened `SocietyStore` to reuse directly without Markdown snapshot I/O */
  store?: SocietyStore;
  /** When true, ignores `process.env.AWP_STORE_URL` and always uses the Markdown workspace */
  ignoreEnvStore?: boolean;
}

/**
 * Execute an async callback against a `SocietyStore` for a given workspace root.
 *
 * Resolution order:
 * 1. Explicit `options.store` (live runtime DB — zero Markdown I/O).
 * 2. `process.env.AWP_STORE_URL` (live SQLite/Postgres DB when configured).
 *    In both cases a `mutate: true` session runs as one write transaction.
 * 3. Backward-compatible file-backed workspace snapshot: imports canonical Markdown
 *    files into an ephemeral `SqliteStore`, executes `fn(store)`, and — when
 *    `mutate: true` — writes back the files of the records `fn` created, changed or
 *    deleted (and no other file) under a workspace-level file lock. Fails with a
 *    `MarkdownConflictError` if one of those files was edited on disk meanwhile.
 */
export async function withWorkspaceStore<T>(
  workspaceRoot: string,
  fn: (store: SocietyStore) => Promise<T>,
  options: WorkspaceStoreSessionOptions = {}
): Promise<T> {
  const liveKey: LiveStoreKey | undefined =
    options.store ?? (!options.ignoreEnvStore ? process.env.AWP_STORE_URL : undefined);
  if (liveKey) {
    const joined = OPEN_WRITE_SESSIONS.getStore()?.get(liveKey);
    if (joined?.open) {
      return runOnLiveStore(liveKey, joined.tx, fn, options.mutate);
    }
  }

  if (options.store) {
    return runOnLiveStore(options.store, options.store, fn, options.mutate);
  }

  const envUrl = !options.ignoreEnvStore ? process.env.AWP_STORE_URL : undefined;
  if (envUrl) {
    const runSession = async (): Promise<T> => {
      const store = await openSocietyStore({ url: envUrl });
      try {
        return await runOnLiveStore(envUrl, store, fn, options.mutate);
      } finally {
        await store.close();
      }
    };
    return options.mutate ? inWriteSessionQueue(envUrl, runSession) : runSession();
  }

  const runSession = async (): Promise<T> => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      const snapshotOptions = {
        sections: options.sections,
        societiesRoot: options.societiesRoot,
      };
      if (!options.mutate) {
        await importMarkdown(workspaceRoot, store, snapshotOptions);
        return await fn(store);
      }
      // The session refuses to write over a file the import could not read
      // (UnreadableFileError), over a file that is not a document, and over a file
      // that changed on disk since the session saw it (MarkdownConflictError).
      const session = await openMarkdownSession(store, workspaceRoot, snapshotOptions);
      const result = await fn(store);
      await session.commit();
      return result;
    } finally {
      await store.close();
    }
  };

  if (options.mutate) {
    return withStoreLock(workspaceRoot, runSession);
  }

  return runSession();
}

/**
 * Append events to the event log of a Markdown workspace under the workspace store
 * lock, without loading the workspace. For a writer that only logs and must stay
 * cheap however long the log is: a mutating `withWorkspaceStore` session appends too,
 * but it loads the workspace's other sections, and the whole log when it reads events.
 * `lock.timeout` bounds the wait for the lock; the call
 * throws `File lock timeout ...` when it runs out, and nothing is written.
 * With `options.repairTornTail` a last line cut off by a crash is set aside.
 */
export function appendWorkspaceEvents(
  workspaceRoot: string,
  inputs: EventInput[],
  lock?: FileLockOptions,
  options?: AppendEventsOptions
): Promise<EventRecord[]> {
  return withStoreLock(
    workspaceRoot,
    () => appendEventLogFile(workspaceRoot, inputs, options),
    lock
  );
}
