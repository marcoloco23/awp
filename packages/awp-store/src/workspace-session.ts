import { join } from "node:path";
import { withFileLock } from "@agent-workspace/utils";
import {
  exportMarkdown,
  importMarkdown,
  type SnapshotSection,
} from "./markdown-snapshot.js";
import { PostgresStore, type PgPoolLike } from "./postgres-store.js";
import { SqliteStore } from "./sqlite-store.js";
import type { SocietyStore } from "./types.js";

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
 * 3. Backward-compatible file-backed workspace snapshot: imports canonical Markdown
 *    files into an ephemeral `SqliteStore`, executes `fn(store)`, and — when
 *    `mutate: true` — atomically exports modified sections back via `exportMarkdown`
 *    under a workspace-level file lock.
 */
export async function withWorkspaceStore<T>(
  workspaceRoot: string,
  fn: (store: SocietyStore) => Promise<T>,
  options: WorkspaceStoreSessionOptions = {}
): Promise<T> {
  if (options.store) {
    return fn(options.store);
  }

  const envUrl = !options.ignoreEnvStore ? process.env.AWP_STORE_URL : undefined;
  if (envUrl) {
    const store = await openSocietyStore({ url: envUrl });
    try {
      return await fn(store);
    } finally {
      await store.close();
    }
  }

  const runSession = async (): Promise<T> => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      const imported = await importMarkdown(workspaceRoot, store, {
        sections: options.sections,
        societiesRoot: options.societiesRoot,
      });
      const knownDocuments = options.mutate
        ? (await store.documents.list()).map((doc) => doc.key)
        : [];
      const result = await fn(store);
      if (options.mutate) {
        // A file the import could not read is absent from the store, not from disk:
        // the export refuses to write over it (UnreadableFileError), and writes a
        // document only where the path is free or the session loaded that document.
        await exportMarkdown(store, workspaceRoot, {
          sections: options.sections,
          societiesRoot: options.societiesRoot,
          protectedFiles: imported.skipped,
          knownDocuments,
        });
      }
      return result;
    } finally {
      await store.close();
    }
  };

  if (options.mutate) {
    const lockTarget = join(workspaceRoot, ".awp", "store.sync");
    return withFileLock(lockTarget, runSession);
  }

  return runSession();
}
