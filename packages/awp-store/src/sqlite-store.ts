import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { OrgBudgetLine, ReputationSignal, WorkspaceManifest } from "@agent-workspace/core";
import { assertPathSegment, assertRelativeKey } from "@agent-workspace/utils";
import { applyReputationSignal, computeBudgetDebit } from "./budget-helpers.js";
import { computeEventHash, GENESIS_HASH, verifyEventChain } from "./event-hash.js";
import { ApprovalAlreadyDecidedError } from "./types.js";
import type {
  AddReputationSignalOptions,
  AgentFilter,
  AgentRecord,
  AgentStatus,
  ApprovalConsumption,
  ApprovalDecision,
  ApprovalFilter,
  ApprovalRecord,
  ArtifactFilter,
  ArtifactRecord,
  BallotRecord,
  BudgetDebitOptions,
  BudgetDebitResult,
  ChainVerificationResult,
  ContractFilter,
  ContractRecord,
  EventFilter,
  EventInput,
  EventRecord,
  ExperimentRecord,
  MessageFilter,
  MessageRecord,
  OrgFilter,
  OrgRecord,
  ProjectRecord,
  ProposalFilter,
  ProposalRecord,
  ReputationRecord,
  SocietyRecord,
  SocietyStore,
  SwarmRecord,
  TaskFilter,
  TaskRecord,
  WorkspaceDocRecord,
} from "./types.js";

/**
 * Configuration options for `SqliteStore`.
 */
export interface SqliteStoreOptions {
  /** SQLite database file path, or `":memory:"` for an ephemeral in-memory store (default: `":memory:"`) */
  path?: string;
}

const SQLITE_MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS awp_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS awp_documents (
        key TEXT PRIMARY KEY,
        doc_type TEXT NOT NULL,
        frontmatter_json TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS awp_orgs (
        slug TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        parent TEXT,
        frontmatter_json TEXT NOT NULL,
        body TEXT NOT NULL,
        policy_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_awp_orgs_parent ON awp_orgs(parent);
      CREATE INDEX IF NOT EXISTS idx_awp_orgs_status ON awp_orgs(status);

      CREATE TABLE IF NOT EXISTS awp_agents (
        id TEXT PRIMARY KEY,
        did TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        society_id TEXT,
        org_id TEXT,
        status TEXT NOT NULL,
        human_owner TEXT,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_awp_agents_society ON awp_agents(society_id);
      CREATE INDEX IF NOT EXISTS idx_awp_agents_org ON awp_agents(org_id);
      CREATE INDEX IF NOT EXISTS idx_awp_agents_status ON awp_agents(status);

      CREATE TABLE IF NOT EXISTS awp_artifacts (
        slug TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        scope TEXT,
        channel TEXT,
        retracted INTEGER NOT NULL DEFAULT 0,
        ttl_expires_at TEXT,
        frontmatter_json TEXT NOT NULL,
        body TEXT NOT NULL,
        meta_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_awp_artifacts_scope ON awp_artifacts(scope);
      CREATE INDEX IF NOT EXISTS idx_awp_artifacts_channel ON awp_artifacts(channel);

      CREATE TABLE IF NOT EXISTS awp_messages (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        scope TEXT,
        sender_did TEXT NOT NULL,
        recipient_did TEXT,
        ttl_expires_at TEXT,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_awp_messages_channel ON awp_messages(channel, created_at);
      CREATE INDEX IF NOT EXISTS idx_awp_messages_sender ON awp_messages(sender_did, created_at);

      CREATE TABLE IF NOT EXISTS awp_contracts (
        slug TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        delegator TEXT NOT NULL,
        delegate TEXT NOT NULL,
        delegate_slug TEXT NOT NULL,
        society_id TEXT,
        frontmatter_json TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_awp_contracts_status ON awp_contracts(status);
      CREATE INDEX IF NOT EXISTS idx_awp_contracts_delegate ON awp_contracts(delegate);

      CREATE TABLE IF NOT EXISTS awp_reputation (
        slug TEXT PRIMARY KEY,
        agent_did TEXT NOT NULL,
        frontmatter_json TEXT NOT NULL,
        body TEXT NOT NULL,
        integrity_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_awp_reputation_did ON awp_reputation(agent_did);

      CREATE TABLE IF NOT EXISTS awp_proposals (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        proposer_did TEXT NOT NULL,
        scope_org_id TEXT,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_awp_proposals_status ON awp_proposals(status);

      CREATE TABLE IF NOT EXISTS awp_ballots (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL,
        voter_did TEXT NOT NULL,
        record_json TEXT NOT NULL,
        cast_at TEXT NOT NULL,
        UNIQUE(proposal_id, voter_did)
      );
      CREATE INDEX IF NOT EXISTS idx_awp_ballots_proposal ON awp_ballots(proposal_id);
      CREATE INDEX IF NOT EXISTS idx_awp_ballots_voter ON awp_ballots(voter_did);

      CREATE TABLE IF NOT EXISTS awp_approvals (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        actor_did TEXT NOT NULL,
        org_id TEXT,
        approver TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_awp_approvals_status ON awp_approvals(status);
      CREATE INDEX IF NOT EXISTS idx_awp_approvals_approver ON awp_approvals(approver);

      CREATE TABLE IF NOT EXISTS awp_projects (
        slug TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        frontmatter_json TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS awp_tasks (
        project_slug TEXT NOT NULL,
        task_slug TEXT NOT NULL,
        status TEXT NOT NULL,
        assignee_slug TEXT,
        frontmatter_json TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_slug, task_slug)
      );
      CREATE INDEX IF NOT EXISTS idx_awp_tasks_project ON awp_tasks(project_slug);

      CREATE TABLE IF NOT EXISTS awp_swarms (
        slug TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        frontmatter_json TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS awp_societies (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS awp_experiments (
        society_id TEXT NOT NULL,
        experiment_id TEXT NOT NULL,
        manifesto_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        total_cycles INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY (society_id, experiment_id)
      );

      CREATE TABLE IF NOT EXISTS awp_events (
        seq INTEGER PRIMARY KEY,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        actor_did TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        event_hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_awp_events_type ON awp_events(type);
      CREATE INDEX IF NOT EXISTS idx_awp_events_actor ON awp_events(actor_did);
    `,
  },
];

type SqlRow = Record<string, unknown>;

function parseJson<T>(raw: unknown): T {
  return JSON.parse(String(raw)) as T;
}

/**
 * Local / Tier-1 `SocietyStore` implementation backed by Node 22 `node:sqlite`
 * with WAL journaling and atomic transactions.
 */
export class SqliteStore implements SocietyStore {
  private readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private readonly txContext = new AsyncLocalStorage<{ depth: number }>();
  private txTail: Promise<void> = Promise.resolve();

  constructor(options: SqliteStoreOptions = {}) {
    this.dbPath = options.path ?? ":memory:";
  }

  /**
   * Expose underlying `DatabaseSync` handle for advanced inspection or tamper-test setup.
   */
  public getRawDatabase(): DatabaseSync {
    return this.requireDb();
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
      throw new Error("SqliteStore is not initialized. Call initialize() first.");
    }
    return this.db;
  }

  async initialize(): Promise<void> {
    if (this.db) return;

    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }

    const db = new DatabaseSync(this.dbPath);
    // Before anything that needs a lock: switching to WAL does, and without a
    // busy timeout it fails at once with "database is locked" under concurrent opens
    db.exec("PRAGMA busy_timeout = 5000;");
    if (this.dbPath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec("PRAGMA foreign_keys = ON;");

    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = db
      .prepare("SELECT version FROM schema_migrations")
      .all() as Array<{ version: number }>;
    const applied = new Set(appliedRows.map((r) => r.version));

    for (const migration of SQLITE_MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec(migration.sql);
        db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
          migration.version,
          new Date().toISOString()
        );
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    }

    this.db = db;
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  async withTransaction<T>(fn: (tx: SocietyStore) => Promise<T>): Promise<T> {
    const db = this.requireDb();
    const activeCtx = this.txContext.getStore();

    // Nested transaction inside the same async call chain uses a SAVEPOINT.
    if (activeCtx && activeCtx.depth > 0) {
      const savepoint = `sp_${activeCtx.depth}`;
      activeCtx.depth += 1;
      db.exec(`SAVEPOINT ${savepoint};`);
      try {
        const result = await fn(this);
        db.exec(`RELEASE SAVEPOINT ${savepoint};`);
        return result;
      } catch (err) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
        db.exec(`RELEASE SAVEPOINT ${savepoint};`);
        throw err;
      } finally {
        activeCtx.depth -= 1;
      }
    }

    // Top-level transactions serialize on the single SQLite connection so
    // concurrent async fleet workers never interleave BEGIN/COMMIT/SAVEPOINT.
    let releaseLock!: () => void;
    const prev = this.txTail;
    this.txTail = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prev;

    const ctx = { depth: 1 };
    let begun = false;
    try {
      // Inside the try: a BEGIN that fails (database locked past the busy timeout)
      // must still release the queue, or every later transaction waits forever
      db.exec("BEGIN IMMEDIATE;");
      begun = true;
      const result = await this.txContext.run(ctx, () => fn(this));
      db.exec("COMMIT;");
      return result;
    } catch (err) {
      if (begun) db.exec("ROLLBACK;");
      throw err;
    } finally {
      ctx.depth = 0;
      releaseLock();
    }
  }

  /**
   * `withTransaction` already opens with `BEGIN IMMEDIATE`, which takes SQLite's
   * single write lock up front (waiting up to the busy timeout for other processes).
   */
  withWriteTransaction<T>(fn: (tx: SocietyStore) => Promise<T>): Promise<T> {
    return this.withTransaction(fn);
  }

  async getManifest(): Promise<WorkspaceManifest | null> {
    const row = this.requireDb()
      .prepare("SELECT value_json FROM awp_meta WHERE key = ?")
      .get("manifest") as SqlRow | undefined;
    return row ? parseJson<WorkspaceManifest>(row.value_json) : null;
  }

  async setManifest(manifest: WorkspaceManifest): Promise<void> {
    this.requireDb()
      .prepare(
        `INSERT INTO awp_meta (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run("manifest", JSON.stringify(manifest), new Date().toISOString());
  }

  readonly documents: SocietyStore["documents"] = {
    get: async (key: string): Promise<WorkspaceDocRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT key, doc_type, frontmatter_json, body, updated_at FROM awp_documents WHERE key = ?")
        .get(key) as SqlRow | undefined;
      if (!row) return null;
      return {
        key: String(row.key),
        docType: String(row.doc_type),
        frontmatter: parseJson<Record<string, unknown>>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      };
    },
    list: async (prefix?: string): Promise<WorkspaceDocRecord[]> => {
      const rows = (
        prefix
          ? this.requireDb()
              .prepare(
                "SELECT key, doc_type, frontmatter_json, body, updated_at FROM awp_documents WHERE key LIKE ? ORDER BY key ASC"
              )
              .all(`${prefix}%`)
          : this.requireDb()
              .prepare(
                "SELECT key, doc_type, frontmatter_json, body, updated_at FROM awp_documents ORDER BY key ASC"
              )
              .all()
      ) as SqlRow[];
      return rows.map((row) => ({
        key: String(row.key),
        docType: String(row.doc_type),
        frontmatter: parseJson<Record<string, unknown>>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      }));
    },
    upsert: async (record: WorkspaceDocRecord): Promise<void> => {
      assertRelativeKey(record.key, "document key");
      this.requireDb()
        .prepare(
          `INSERT INTO awp_documents (key, doc_type, frontmatter_json, body, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             doc_type = excluded.doc_type,
             frontmatter_json = excluded.frontmatter_json,
             body = excluded.body,
             updated_at = excluded.updated_at`
        )
        .run(
          record.key,
          record.docType,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt
        );
    },
    delete: async (key: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_documents WHERE key = ?").run(key);
      return Number(res.changes) > 0;
    },
  };

  readonly orgs: SocietyStore["orgs"] = {
    get: async (slug: string): Promise<OrgRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT slug, frontmatter_json, body, policy_json, updated_at FROM awp_orgs WHERE slug = ?")
        .get(slug) as SqlRow | undefined;
      return row ? this.rowToOrg(row) : null;
    },
    getById: async (id: string): Promise<OrgRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT slug, frontmatter_json, body, policy_json, updated_at FROM awp_orgs WHERE id = ?")
        .get(id) as SqlRow | undefined;
      return row ? this.rowToOrg(row) : null;
    },
    list: async (filter?: OrgFilter): Promise<OrgRecord[]> => {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      if (filter?.kind) {
        clauses.push("kind = ?");
        params.push(filter.kind);
      }
      if (filter && "parent" in filter) {
        if (filter.parent === null) {
          clauses.push("parent IS NULL");
        } else if (filter.parent !== undefined) {
          clauses.push("parent = ?");
          params.push(filter.parent);
        }
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.requireDb()
        .prepare(
          `SELECT slug, frontmatter_json, body, policy_json, updated_at FROM awp_orgs ${where} ORDER BY slug ASC`
        )
        .all(...params) as SqlRow[];
      return rows.map((row) => this.rowToOrg(row));
    },
    upsert: async (record: OrgRecord): Promise<void> => {
      assertPathSegment(record.slug, "organization slug");
      this.requireDb()
        .prepare(
          `INSERT INTO awp_orgs (slug, id, kind, status, parent, frontmatter_json, body, policy_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             id = excluded.id,
             kind = excluded.kind,
             status = excluded.status,
             parent = excluded.parent,
             frontmatter_json = excluded.frontmatter_json,
             body = excluded.body,
             policy_json = excluded.policy_json,
             updated_at = excluded.updated_at`
        )
        .run(
          record.slug,
          record.frontmatter.id,
          record.frontmatter.kind,
          record.frontmatter.status,
          record.frontmatter.parent ?? null,
          JSON.stringify(record.frontmatter),
          record.body,
          record.policy ? JSON.stringify(record.policy) : null,
          record.updatedAt
        );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_orgs WHERE slug = ?").run(slug);
      return Number(res.changes) > 0;
    },
    debitBudget: async (
      slug: string,
      delta: OrgBudgetLine,
      options?: BudgetDebitOptions
    ): Promise<BudgetDebitResult> => {
      return this.withTransaction(async (tx) => {
        const allOrgs = await tx.orgs.list();
        const { result, updatedTarget } = computeBudgetDebit(allOrgs, slug, delta, options);
        if (updatedTarget) {
          await tx.orgs.upsert(updatedTarget);
        }
        return result;
      });
    },
  };

  readonly agents: SocietyStore["agents"] = {
    get: async (id: string): Promise<AgentRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT record_json FROM awp_agents WHERE id = ?")
        .get(id) as SqlRow | undefined;
      return row ? parseJson<AgentRecord>(row.record_json) : null;
    },
    getByDid: async (did: string): Promise<AgentRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT record_json FROM awp_agents WHERE did = ?")
        .get(did) as SqlRow | undefined;
      return row ? parseJson<AgentRecord>(row.record_json) : null;
    },
    list: async (filter?: AgentFilter): Promise<AgentRecord[]> => {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.societyId) {
        clauses.push("society_id = ?");
        params.push(filter.societyId);
      }
      if (filter?.orgId) {
        clauses.push("org_id = ?");
        params.push(filter.orgId);
      }
      if (filter?.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      if (filter?.humanOwner) {
        clauses.push("human_owner = ?");
        params.push(filter.humanOwner);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.requireDb()
        .prepare(`SELECT record_json FROM awp_agents ${where} ORDER BY id ASC`)
        .all(...params) as SqlRow[];
      return rows.map((row) => parseJson<AgentRecord>(row.record_json));
    },
    upsert: async (record: AgentRecord): Promise<void> => {
      this.requireDb()
        .prepare(
          `INSERT INTO awp_agents (id, did, name, society_id, org_id, status, human_owner, record_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             did = excluded.did,
             name = excluded.name,
             society_id = excluded.society_id,
             org_id = excluded.org_id,
             status = excluded.status,
             human_owner = excluded.human_owner,
             record_json = excluded.record_json,
             updated_at = excluded.updated_at`
        )
        .run(
          record.id,
          record.did,
          record.name,
          record.societyId ?? null,
          record.orgId ?? null,
          record.status,
          record.humanOwner ?? null,
          JSON.stringify(record),
          record.createdAt,
          record.updatedAt
        );
    },
    updateStatus: async (
      id: string,
      status: AgentStatus,
      reason?: string,
      quarantinedUntil?: string
    ): Promise<AgentRecord | null> => {
      const existing = await this.agents.get(id);
      if (!existing) return null;
      const updated: AgentRecord = {
        ...existing,
        status,
        quarantineReason: reason,
        quarantinedUntil,
        updatedAt: new Date().toISOString(),
      };
      await this.agents.upsert(updated);
      return updated;
    },
    delete: async (id: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_agents WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    },
  };

  readonly artifacts: SocietyStore["artifacts"] = {
    get: async (slug: string): Promise<ArtifactRecord | null> => {
      const row = this.requireDb()
        .prepare(
          "SELECT slug, scope, channel, retracted, ttl_expires_at, frontmatter_json, body, meta_json, updated_at FROM awp_artifacts WHERE slug = ?"
        )
        .get(slug) as SqlRow | undefined;
      return row ? this.rowToArtifact(row) : null;
    },
    list: async (filter?: ArtifactFilter): Promise<ArtifactRecord[]> => {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.scope) {
        clauses.push("scope = ?");
        params.push(filter.scope);
      }
      if (filter?.channel) {
        clauses.push("channel = ?");
        params.push(filter.channel);
      }
      if (!filter?.includeRetracted) {
        clauses.push("retracted = 0");
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const sqlLimit =
        filter?.limit !== undefined && filter.limit >= 0 && !filter.tag ? " LIMIT ?" : "";
      if (sqlLimit) {
        params.push(filter!.limit!);
      }
      const rows = this.requireDb()
        .prepare(
          `SELECT slug, scope, channel, retracted, ttl_expires_at, frontmatter_json, body, meta_json, updated_at FROM awp_artifacts ${where} ORDER BY slug ASC${sqlLimit}`
        )
        .all(...params) as SqlRow[];

      let records = rows.map((row) => this.rowToArtifact(row));
      if (filter?.tag) {
        const tagLower = filter.tag.toLowerCase();
        records = records.filter((a) =>
          a.frontmatter.tags?.some((t) => t.toLowerCase() === tagLower)
        );
        if (filter.limit !== undefined && filter.limit >= 0) {
          records = records.slice(0, filter.limit);
        }
      }
      return records;
    },
    search: async (query: string): Promise<ArtifactRecord[]> => {
      const q = query.toLowerCase();
      const all = await this.artifacts.list();
      return all.filter((a) => {
        const titleMatch = a.frontmatter.title.toLowerCase().includes(q);
        const tagMatch = a.frontmatter.tags?.some((t) => t.toLowerCase().includes(q)) ?? false;
        const bodyMatch = a.body.toLowerCase().includes(q);
        return titleMatch || tagMatch || bodyMatch;
      });
    },
    upsert: async (record: ArtifactRecord): Promise<void> => {
      assertPathSegment(record.slug, "artifact slug");
      const meta = {
        retractedReason: record.retractedReason,
        envelope: record.envelope,
      };
      this.requireDb()
        .prepare(
          `INSERT INTO awp_artifacts (slug, id, scope, channel, retracted, ttl_expires_at, frontmatter_json, body, meta_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             id = excluded.id,
             scope = excluded.scope,
             channel = excluded.channel,
             retracted = excluded.retracted,
             ttl_expires_at = excluded.ttl_expires_at,
             frontmatter_json = excluded.frontmatter_json,
             body = excluded.body,
             meta_json = excluded.meta_json,
             updated_at = excluded.updated_at`
        )
        .run(
          record.slug,
          record.frontmatter.id,
          record.scope ?? null,
          record.channel ?? null,
          record.retracted ? 1 : 0,
          record.ttlExpiresAt ?? null,
          JSON.stringify(record.frontmatter),
          record.body,
          JSON.stringify(meta),
          record.updatedAt
        );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_artifacts WHERE slug = ?").run(slug);
      return Number(res.changes) > 0;
    },
    pruneExpired: async (nowIso: string = new Date().toISOString()): Promise<number> => {
      const res = this.requireDb()
        .prepare(
          "DELETE FROM awp_artifacts WHERE ttl_expires_at IS NOT NULL AND ttl_expires_at <= ?"
        )
        .run(nowIso);
      return Number(res.changes);
    },
  };

  readonly messages: SocietyStore["messages"] = {
    append: async (record: MessageRecord): Promise<void> => {
      this.requireDb()
        .prepare(
          `INSERT INTO awp_messages (id, channel, scope, sender_did, recipient_did, ttl_expires_at, record_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.channel,
          record.scope ?? null,
          record.senderDid,
          record.recipientDid ?? null,
          record.ttlExpiresAt ?? null,
          JSON.stringify(record),
          record.createdAt
        );
    },
    get: async (id: string): Promise<MessageRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT record_json FROM awp_messages WHERE id = ?")
        .get(id) as SqlRow | undefined;
      return row ? parseJson<MessageRecord>(row.record_json) : null;
    },
    list: async (filter?: MessageFilter): Promise<MessageRecord[]> => {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.channel) {
        clauses.push("channel = ?");
        params.push(filter.channel);
      }
      if (filter?.scope) {
        clauses.push("scope = ?");
        params.push(filter.scope);
      }
      if (filter?.senderDid) {
        clauses.push("sender_did = ?");
        params.push(filter.senderDid);
      }
      if (filter?.recipientDid) {
        clauses.push("recipient_did = ?");
        params.push(filter.recipientDid);
      }
      if (filter?.since) {
        clauses.push("created_at >= ?");
        params.push(filter.since);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limitClause = filter?.limit ? `LIMIT ${Math.max(1, Math.floor(filter.limit))}` : "";
      const rows = this.requireDb()
        .prepare(
          `SELECT record_json FROM awp_messages ${where} ORDER BY created_at ASC, id ASC ${limitClause}`
        )
        .all(...params) as SqlRow[];
      return rows.map((row) => parseJson<MessageRecord>(row.record_json));
    },
    countRecentBySender: async (senderDid: string, sinceIso: string): Promise<number> => {
      const row = this.requireDb()
        .prepare(
          "SELECT COUNT(*) AS cnt FROM awp_messages WHERE sender_did = ? AND created_at >= ?"
        )
        .get(senderDid, sinceIso) as SqlRow;
      return Number(row.cnt ?? 0);
    },
    delete: async (id: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_messages WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    },
    pruneExpired: async (nowIso: string = new Date().toISOString()): Promise<number> => {
      const res = this.requireDb()
        .prepare("DELETE FROM awp_messages WHERE ttl_expires_at IS NOT NULL AND ttl_expires_at <= ?")
        .run(nowIso);
      return Number(res.changes);
    },
  };

  readonly contracts: SocietyStore["contracts"] = {
    get: async (slug: string): Promise<ContractRecord | null> => {
      const row = this.requireDb()
        .prepare(
          "SELECT slug, society_id, frontmatter_json, body, updated_at FROM awp_contracts WHERE slug = ?"
        )
        .get(slug) as SqlRow | undefined;
      return row ? this.rowToContract(row) : null;
    },
    list: async (filter?: ContractFilter): Promise<ContractRecord[]> => {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      if (filter?.delegate) {
        clauses.push("delegate = ?");
        params.push(filter.delegate);
      }
      if (filter?.delegator) {
        clauses.push("delegator = ?");
        params.push(filter.delegator);
      }
      if (filter?.delegateSlug) {
        clauses.push("delegate_slug = ?");
        params.push(filter.delegateSlug);
      }
      if (filter?.societyId) {
        clauses.push("society_id = ?");
        params.push(filter.societyId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.requireDb()
        .prepare(
          `SELECT slug, society_id, frontmatter_json, body, updated_at FROM awp_contracts ${where} ORDER BY slug ASC`
        )
        .all(...params) as SqlRow[];
      return rows.map((row) => this.rowToContract(row));
    },
    upsert: async (record: ContractRecord): Promise<void> => {
      assertPathSegment(record.slug, "contract slug");
      this.requireDb()
        .prepare(
          `INSERT INTO awp_contracts (slug, id, status, delegator, delegate, delegate_slug, society_id, frontmatter_json, body, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             id = excluded.id,
             status = excluded.status,
             delegator = excluded.delegator,
             delegate = excluded.delegate,
             delegate_slug = excluded.delegate_slug,
             society_id = excluded.society_id,
             frontmatter_json = excluded.frontmatter_json,
             body = excluded.body,
             updated_at = excluded.updated_at`
        )
        .run(
          record.slug,
          record.frontmatter.id,
          record.frontmatter.status,
          record.frontmatter.delegator,
          record.frontmatter.delegate,
          record.frontmatter.delegateSlug,
          record.societyId ?? null,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt
        );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_contracts WHERE slug = ?").run(slug);
      return Number(res.changes) > 0;
    },
  };

  readonly reputation: SocietyStore["reputation"] = {
    get: async (slug: string): Promise<ReputationRecord | null> => {
      const row = this.requireDb()
        .prepare(
          "SELECT slug, frontmatter_json, body, integrity_json, updated_at FROM awp_reputation WHERE slug = ?"
        )
        .get(slug) as SqlRow | undefined;
      return row ? this.rowToReputation(row) : null;
    },
    getByDid: async (agentDid: string): Promise<ReputationRecord | null> => {
      const row = this.requireDb()
        .prepare(
          "SELECT slug, frontmatter_json, body, integrity_json, updated_at FROM awp_reputation WHERE agent_did = ? LIMIT 1"
        )
        .get(agentDid) as SqlRow | undefined;
      return row ? this.rowToReputation(row) : null;
    },
    list: async (): Promise<ReputationRecord[]> => {
      const rows = this.requireDb()
        .prepare(
          "SELECT slug, frontmatter_json, body, integrity_json, updated_at FROM awp_reputation ORDER BY slug ASC"
        )
        .all() as SqlRow[];
      return rows.map((row) => this.rowToReputation(row));
    },
    upsert: async (record: ReputationRecord): Promise<void> => {
      assertPathSegment(record.slug, "reputation slug");
      this.requireDb()
        .prepare(
          `INSERT INTO awp_reputation (slug, agent_did, frontmatter_json, body, integrity_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             agent_did = excluded.agent_did,
             frontmatter_json = excluded.frontmatter_json,
             body = excluded.body,
             integrity_json = excluded.integrity_json,
             updated_at = excluded.updated_at`
        )
        .run(
          record.slug,
          record.frontmatter.agentDid,
          JSON.stringify(record.frontmatter),
          record.body,
          record.reporterIntegrity ?? record.integrity ?? record.frontmatter.reporterIntegrity
            ? JSON.stringify(
                record.reporterIntegrity ??
                  record.integrity ??
                  record.frontmatter.reporterIntegrity
              )
            : null,
          record.updatedAt
        );
    },
    addSignal: async (
      slug: string,
      signal: ReputationSignal,
      options?: AddReputationSignalOptions
    ): Promise<ReputationRecord> => {
      return this.withTransaction(async (tx) => {
        const existing = await tx.reputation.get(slug);
        const updated = applyReputationSignal(existing, slug, signal, options);
        await tx.reputation.upsert(updated);
        return updated;
      });
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_reputation WHERE slug = ?").run(slug);
      return Number(res.changes) > 0;
    },
  };

  readonly proposals: SocietyStore["proposals"] = {
    get: async (id: string): Promise<ProposalRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT record_json FROM awp_proposals WHERE id = ?")
        .get(id) as SqlRow | undefined;
      return row ? parseJson<ProposalRecord>(row.record_json) : null;
    },
    list: async (filter?: ProposalFilter): Promise<ProposalRecord[]> => {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      if (filter?.proposerDid) {
        clauses.push("proposer_did = ?");
        params.push(filter.proposerDid);
      }
      if (filter?.kind) {
        clauses.push("kind = ?");
        params.push(filter.kind);
      }
      if (filter?.scopeOrgId) {
        clauses.push("scope_org_id = ?");
        params.push(filter.scopeOrgId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.requireDb()
        .prepare(`SELECT record_json FROM awp_proposals ${where} ORDER BY created_at ASC, id ASC`)
        .all(...params) as SqlRow[];
      return rows.map((row) => parseJson<ProposalRecord>(row.record_json));
    },
    upsert: async (record: ProposalRecord): Promise<void> => {
      this.requireDb()
        .prepare(
          `INSERT INTO awp_proposals (id, kind, proposer_did, scope_org_id, status, record_json, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             kind = excluded.kind,
             proposer_did = excluded.proposer_did,
             scope_org_id = excluded.scope_org_id,
             status = excluded.status,
             record_json = excluded.record_json,
             expires_at = excluded.expires_at`
        )
        .run(
          record.id,
          record.kind,
          record.proposerDid,
          record.scopeOrgId ?? null,
          record.status,
          JSON.stringify(record),
          record.createdAt,
          record.expiresAt
        );
    },
    delete: async (id: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_proposals WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    },
  };

  readonly ballots: SocietyStore["ballots"] = {
    cast: async (record: BallotRecord): Promise<void> => {
      this.requireDb()
        .prepare(
          `INSERT INTO awp_ballots (id, proposal_id, voter_did, record_json, cast_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(record.id, record.proposalId, record.voterDid, JSON.stringify(record), record.castAt);
    },
    listByProposal: async (proposalId: string): Promise<BallotRecord[]> => {
      const rows = this.requireDb()
        .prepare(
          "SELECT record_json FROM awp_ballots WHERE proposal_id = ? ORDER BY cast_at ASC, id ASC"
        )
        .all(proposalId) as SqlRow[];
      return rows.map((row) => parseJson<BallotRecord>(row.record_json));
    },
    listByVoter: async (voterDid: string): Promise<BallotRecord[]> => {
      const rows = this.requireDb()
        .prepare(
          "SELECT record_json FROM awp_ballots WHERE voter_did = ? ORDER BY cast_at ASC, id ASC"
        )
        .all(voterDid) as SqlRow[];
      return rows.map((row) => parseJson<BallotRecord>(row.record_json));
    },
  };

  readonly approvals: SocietyStore["approvals"] = {
    create: async (record: ApprovalRecord): Promise<void> => {
      this.requireDb()
        .prepare(
          `INSERT INTO awp_approvals (id, status, actor_did, org_id, approver, record_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.status,
          record.actorDid,
          record.orgId ?? null,
          record.approver,
          JSON.stringify(record),
          record.createdAt
        );
    },
    get: async (id: string): Promise<ApprovalRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT record_json FROM awp_approvals WHERE id = ?")
        .get(id) as SqlRow | undefined;
      return row ? parseJson<ApprovalRecord>(row.record_json) : null;
    },
    list: async (filter?: ApprovalFilter): Promise<ApprovalRecord[]> => {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      if (filter?.approver) {
        clauses.push("approver = ?");
        params.push(filter.approver);
      }
      if (filter?.actorDid) {
        clauses.push("actor_did = ?");
        params.push(filter.actorDid);
      }
      if (filter?.orgId) {
        clauses.push("org_id = ?");
        params.push(filter.orgId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.requireDb()
        .prepare(`SELECT record_json FROM awp_approvals ${where} ORDER BY created_at ASC, id ASC`)
        .all(...params) as SqlRow[];
      return rows.map((row) => parseJson<ApprovalRecord>(row.record_json));
    },
    decide: async (id: string, decision: ApprovalDecision): Promise<ApprovalRecord | null> => {
      return this.withTransaction(async () => {
        const existing = await this.approvals.get(id);
        if (!existing) return null;
        if (existing.status !== "pending") {
          throw new ApprovalAlreadyDecidedError(id, existing.status);
        }
        const updated: ApprovalRecord = {
          ...existing,
          status: decision.status,
          decisionBy: decision.decisionBy,
          decisionNote: decision.decisionNote,
          decidedAt: decision.decidedAt ?? new Date().toISOString(),
          ...(decision.decidedVia ? { decidedVia: decision.decidedVia } : {}),
        };
        // The status guard keeps a decision based on a stale read from overwriting the record.
        const res = this.requireDb()
          .prepare(
            "UPDATE awp_approvals SET status = ?, record_json = ? WHERE id = ? AND status = 'pending'"
          )
          .run(updated.status, JSON.stringify(updated), id);
        if (Number(res.changes) === 0) {
          const current = await this.approvals.get(id);
          throw new ApprovalAlreadyDecidedError(id, current?.status ?? "decided");
        }
        return updated;
      });
    },
    consume: async (
      id: string,
      consumption: ApprovalConsumption
    ): Promise<ApprovalRecord | null> => {
      return this.withTransaction(async () => {
        const existing = await this.approvals.get(id);
        if (!existing || existing.status !== "approved") return null;
        const updated: ApprovalRecord = {
          ...existing,
          status: "consumed",
          consumedBy: consumption.consumedBy,
          consumedAt: consumption.consumedAt ?? new Date().toISOString(),
          ...(consumption.consumedCall !== undefined
            ? { consumedCall: consumption.consumedCall }
            : {}),
        };
        const res = this.requireDb()
          .prepare(
            "UPDATE awp_approvals SET status = ?, record_json = ? WHERE id = ? AND status = 'approved'"
          )
          .run(updated.status, JSON.stringify(updated), id);
        return Number(res.changes) > 0 ? updated : null;
      });
    },
  };

  readonly projects: SocietyStore["projects"] = {
    get: async (slug: string): Promise<ProjectRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT slug, frontmatter_json, body, updated_at FROM awp_projects WHERE slug = ?")
        .get(slug) as SqlRow | undefined;
      return row
        ? {
            slug: String(row.slug),
            frontmatter: parseJson<ProjectRecord["frontmatter"]>(row.frontmatter_json),
            body: String(row.body),
            updatedAt: String(row.updated_at),
          }
        : null;
    },
    list: async (filter?: { status?: ProjectRecord["frontmatter"]["status"] }): Promise<ProjectRecord[]> => {
      const rows = (
        filter?.status
          ? this.requireDb()
              .prepare(
                "SELECT slug, frontmatter_json, body, updated_at FROM awp_projects WHERE status = ? ORDER BY slug ASC"
              )
              .all(filter.status)
          : this.requireDb()
              .prepare("SELECT slug, frontmatter_json, body, updated_at FROM awp_projects ORDER BY slug ASC")
              .all()
      ) as SqlRow[];
      return rows.map((row) => ({
        slug: String(row.slug),
        frontmatter: parseJson<ProjectRecord["frontmatter"]>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      }));
    },
    upsert: async (record: ProjectRecord): Promise<void> => {
      assertPathSegment(record.slug, "project slug");
      this.requireDb()
        .prepare(
          `INSERT INTO awp_projects (slug, status, frontmatter_json, body, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             status = excluded.status,
             frontmatter_json = excluded.frontmatter_json,
             body = excluded.body,
             updated_at = excluded.updated_at`
        )
        .run(
          record.slug,
          record.frontmatter.status,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt
        );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_projects WHERE slug = ?").run(slug);
      return Number(res.changes) > 0;
    },
  };

  readonly tasks: SocietyStore["tasks"] = {
    get: async (projectSlug: string, taskSlug: string): Promise<TaskRecord | null> => {
      const row = this.requireDb()
        .prepare(
          "SELECT project_slug, task_slug, frontmatter_json, body, updated_at FROM awp_tasks WHERE project_slug = ? AND task_slug = ?"
        )
        .get(projectSlug, taskSlug) as SqlRow | undefined;
      return row
        ? {
            projectSlug: String(row.project_slug),
            taskSlug: String(row.task_slug),
            frontmatter: parseJson<TaskRecord["frontmatter"]>(row.frontmatter_json),
            body: String(row.body),
            updatedAt: String(row.updated_at),
          }
        : null;
    },
    list: async (projectSlug?: string, filter?: TaskFilter): Promise<TaskRecord[]> => {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (projectSlug) {
        clauses.push("project_slug = ?");
        params.push(projectSlug);
      }
      if (filter?.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      if (filter?.assigneeSlug) {
        clauses.push("assignee_slug = ?");
        params.push(filter.assigneeSlug);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.requireDb()
        .prepare(
          `SELECT project_slug, task_slug, frontmatter_json, body, updated_at FROM awp_tasks ${where} ORDER BY project_slug ASC, task_slug ASC`
        )
        .all(...params) as SqlRow[];
      return rows.map((row) => ({
        projectSlug: String(row.project_slug),
        taskSlug: String(row.task_slug),
        frontmatter: parseJson<TaskRecord["frontmatter"]>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      }));
    },
    upsert: async (record: TaskRecord): Promise<void> => {
      assertPathSegment(record.projectSlug, "project slug");
      assertPathSegment(record.taskSlug, "task slug");
      this.requireDb()
        .prepare(
          `INSERT INTO awp_tasks (project_slug, task_slug, status, assignee_slug, frontmatter_json, body, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_slug, task_slug) DO UPDATE SET
             status = excluded.status,
             assignee_slug = excluded.assignee_slug,
             frontmatter_json = excluded.frontmatter_json,
             body = excluded.body,
             updated_at = excluded.updated_at`
        )
        .run(
          record.projectSlug,
          record.taskSlug,
          record.frontmatter.status,
          record.frontmatter.assigneeSlug ?? null,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt
        );
    },
    delete: async (projectSlug: string, taskSlug: string): Promise<boolean> => {
      const res = this.requireDb()
        .prepare("DELETE FROM awp_tasks WHERE project_slug = ? AND task_slug = ?")
        .run(projectSlug, taskSlug);
      return Number(res.changes) > 0;
    },
  };

  readonly swarms: SocietyStore["swarms"] = {
    get: async (slug: string): Promise<SwarmRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT slug, frontmatter_json, body, updated_at FROM awp_swarms WHERE slug = ?")
        .get(slug) as SqlRow | undefined;
      return row
        ? {
            slug: String(row.slug),
            frontmatter: parseJson<SwarmRecord["frontmatter"]>(row.frontmatter_json),
            body: String(row.body),
            updatedAt: String(row.updated_at),
          }
        : null;
    },
    list: async (filter?: { status?: SwarmRecord["frontmatter"]["status"] }): Promise<SwarmRecord[]> => {
      const rows = (
        filter?.status
          ? this.requireDb()
              .prepare(
                "SELECT slug, frontmatter_json, body, updated_at FROM awp_swarms WHERE status = ? ORDER BY slug ASC"
              )
              .all(filter.status)
          : this.requireDb()
              .prepare("SELECT slug, frontmatter_json, body, updated_at FROM awp_swarms ORDER BY slug ASC")
              .all()
      ) as SqlRow[];
      return rows.map((row) => ({
        slug: String(row.slug),
        frontmatter: parseJson<SwarmRecord["frontmatter"]>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      }));
    },
    upsert: async (record: SwarmRecord): Promise<void> => {
      assertPathSegment(record.slug, "swarm slug");
      this.requireDb()
        .prepare(
          `INSERT INTO awp_swarms (slug, status, frontmatter_json, body, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             status = excluded.status,
             frontmatter_json = excluded.frontmatter_json,
             body = excluded.body,
             updated_at = excluded.updated_at`
        )
        .run(
          record.slug,
          record.frontmatter.status,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt
        );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_swarms WHERE slug = ?").run(slug);
      return Number(res.changes) > 0;
    },
  };

  readonly societies: SocietyStore["societies"] = {
    get: async (id: string): Promise<SocietyRecord | null> => {
      const row = this.requireDb()
        .prepare("SELECT record_json FROM awp_societies WHERE id = ?")
        .get(id) as SqlRow | undefined;
      return row ? parseJson<SocietyRecord>(row.record_json) : null;
    },
    list: async (filter?: { status?: SocietyRecord["status"] }): Promise<SocietyRecord[]> => {
      const rows = (
        filter?.status
          ? this.requireDb()
              .prepare(
                "SELECT record_json FROM awp_societies WHERE status = ? ORDER BY created_at DESC, id ASC"
              )
              .all(filter.status)
          : this.requireDb()
              .prepare("SELECT record_json FROM awp_societies ORDER BY created_at DESC, id ASC")
              .all()
      ) as SqlRow[];
      return rows.map((row) => parseJson<SocietyRecord>(row.record_json));
    },
    upsert: async (record: SocietyRecord): Promise<void> => {
      assertPathSegment(record.id, "society id");
      this.requireDb()
        .prepare(
          `INSERT INTO awp_societies (id, status, record_json, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             status = excluded.status,
             record_json = excluded.record_json`
        )
        .run(record.id, record.status, JSON.stringify(record), record.createdAt);
    },
    delete: async (id: string): Promise<boolean> => {
      const res = this.requireDb().prepare("DELETE FROM awp_societies WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    },
  };

  readonly experiments: SocietyStore["experiments"] = {
    get: async (societyId: string, experimentId: string): Promise<ExperimentRecord | null> => {
      const row = this.requireDb()
        .prepare(
          "SELECT society_id, experiment_id, manifesto_id, started_at, ended_at, total_cycles, data_json FROM awp_experiments WHERE society_id = ? AND experiment_id = ?"
        )
        .get(societyId, experimentId) as SqlRow | undefined;
      return row ? this.rowToExperiment(row) : null;
    },
    list: async (societyId?: string): Promise<ExperimentRecord[]> => {
      const rows = (
        societyId
          ? this.requireDb()
              .prepare(
                "SELECT society_id, experiment_id, manifesto_id, started_at, ended_at, total_cycles, data_json FROM awp_experiments WHERE society_id = ? ORDER BY started_at DESC, experiment_id ASC"
              )
              .all(societyId)
          : this.requireDb()
              .prepare(
                "SELECT society_id, experiment_id, manifesto_id, started_at, ended_at, total_cycles, data_json FROM awp_experiments ORDER BY started_at DESC, experiment_id ASC"
              )
              .all()
      ) as SqlRow[];
      return rows.map((row) => this.rowToExperiment(row));
    },
    upsert: async (record: ExperimentRecord): Promise<void> => {
      assertPathSegment(record.societyId, "society id");
      assertPathSegment(record.experimentId, "experiment id");
      this.requireDb()
        .prepare(
          `INSERT INTO awp_experiments (society_id, experiment_id, manifesto_id, started_at, ended_at, total_cycles, data_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(society_id, experiment_id) DO UPDATE SET
             manifesto_id = excluded.manifesto_id,
             started_at = excluded.started_at,
             ended_at = excluded.ended_at,
             total_cycles = excluded.total_cycles,
             data_json = excluded.data_json`
        )
        .run(
          record.societyId,
          record.experimentId,
          record.manifestoId,
          record.startedAt,
          record.endedAt,
          record.totalCycles,
          JSON.stringify(record.data)
        );
    },
    delete: async (societyId: string, experimentId: string): Promise<boolean> => {
      const res = this.requireDb()
        .prepare("DELETE FROM awp_experiments WHERE society_id = ? AND experiment_id = ?")
        .run(societyId, experimentId);
      return Number(res.changes) > 0;
    },
  };

  readonly events: SocietyStore["events"] = {
    append: async (input: EventInput): Promise<EventRecord> => {
      const [record] = await this.events.appendBatch([input]);
      return record;
    },
    appendBatch: async (inputs: EventInput[]): Promise<EventRecord[]> => {
      if (inputs.length === 0) return [];
      return this.withTransaction(async () => {
        const db = this.requireDb();
        const latestRow = db
          .prepare("SELECT seq, event_hash FROM awp_events ORDER BY seq DESC LIMIT 1")
          .get() as SqlRow | undefined;

        let nextSeq = latestRow ? Number(latestRow.seq) + 1 : 1;
        let prevHash = latestRow ? String(latestRow.event_hash) : GENESIS_HASH;

        const insert = db.prepare(
          `INSERT INTO awp_events (seq, timestamp, type, actor_did, payload_json, prev_hash, event_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        );

        const created: EventRecord[] = [];
        for (const input of inputs) {
          const timestamp = input.timestamp ?? new Date().toISOString();
          const eventHash = computeEventHash({
            seq: nextSeq,
            timestamp,
            type: input.type,
            actorDid: input.actorDid,
            payload: input.payload,
            prevHash,
          });
          const rec: EventRecord = {
            seq: nextSeq,
            timestamp,
            type: input.type,
            actorDid: input.actorDid,
            payload: input.payload,
            prevHash,
            eventHash,
          };
          insert.run(
            rec.seq,
            rec.timestamp,
            rec.type,
            rec.actorDid,
            JSON.stringify(rec.payload),
            rec.prevHash,
            rec.eventHash
          );
          created.push(rec);
          prevHash = eventHash;
          nextSeq += 1;
        }
        return created;
      });
    },
    list: async (filter?: EventFilter): Promise<EventRecord[]> => {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.type) {
        clauses.push("type = ?");
        params.push(filter.type);
      }
      if (filter?.actorDid) {
        clauses.push("actor_did = ?");
        params.push(filter.actorDid);
      }
      if (filter?.fromSeq !== undefined) {
        clauses.push("seq >= ?");
        params.push(filter.fromSeq);
      }
      if (filter?.toSeq !== undefined) {
        clauses.push("seq <= ?");
        params.push(filter.toSeq);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limitClause = filter?.limit ? `LIMIT ${Math.max(1, Math.floor(filter.limit))}` : "";
      const rows = this.requireDb()
        .prepare(
          `SELECT seq, timestamp, type, actor_did, payload_json, prev_hash, event_hash FROM awp_events ${where} ORDER BY seq ASC ${limitClause}`
        )
        .all(...params) as SqlRow[];
      return rows.map((row) => this.rowToEvent(row));
    },
    latest: async (): Promise<EventRecord | null> => {
      const row = this.requireDb()
        .prepare(
          "SELECT seq, timestamp, type, actor_did, payload_json, prev_hash, event_hash FROM awp_events ORDER BY seq DESC LIMIT 1"
        )
        .get() as SqlRow | undefined;
      return row ? this.rowToEvent(row) : null;
    },
    verifyChain: async (): Promise<ChainVerificationResult> => {
      const all = await this.events.list();
      return verifyEventChain(all);
    },
  };

  // --------------------------------------------------------------------------
  // Row deserializers
  // --------------------------------------------------------------------------

  private rowToOrg(row: SqlRow): OrgRecord {
    const record: OrgRecord = {
      slug: String(row.slug),
      frontmatter: parseJson<OrgRecord["frontmatter"]>(row.frontmatter_json),
      body: String(row.body),
      updatedAt: String(row.updated_at),
    };
    if (row.policy_json) {
      record.policy = parseJson<Record<string, unknown>>(row.policy_json);
    }
    return record;
  }

  private rowToArtifact(row: SqlRow): ArtifactRecord {
    const meta = row.meta_json
      ? parseJson<{ retractedReason?: string; envelope?: ArtifactRecord["envelope"] }>(row.meta_json)
      : {};
    const record: ArtifactRecord = {
      slug: String(row.slug),
      frontmatter: parseJson<ArtifactRecord["frontmatter"]>(row.frontmatter_json),
      body: String(row.body),
      updatedAt: String(row.updated_at),
    };
    if (row.scope !== null && row.scope !== undefined) record.scope = String(row.scope);
    if (row.channel !== null && row.channel !== undefined) record.channel = String(row.channel);
    if (row.ttl_expires_at !== null && row.ttl_expires_at !== undefined) {
      record.ttlExpiresAt = String(row.ttl_expires_at);
    }
    if (Number(row.retracted) === 1) record.retracted = true;
    if (meta.retractedReason !== undefined) record.retractedReason = meta.retractedReason;
    if (meta.envelope !== undefined) record.envelope = meta.envelope;
    return record;
  }

  private rowToContract(row: SqlRow): ContractRecord {
    const record: ContractRecord = {
      slug: String(row.slug),
      frontmatter: parseJson<ContractRecord["frontmatter"]>(row.frontmatter_json),
      body: String(row.body),
      updatedAt: String(row.updated_at),
    };
    if (row.society_id !== null && row.society_id !== undefined) {
      record.societyId = String(row.society_id);
    }
    return record;
  }

  private rowToReputation(row: SqlRow): ReputationRecord {
    const record: ReputationRecord = {
      slug: String(row.slug),
      frontmatter: parseJson<ReputationRecord["frontmatter"]>(row.frontmatter_json),
      body: String(row.body),
      updatedAt: String(row.updated_at),
    };
    if (row.integrity_json) {
      const integrity = parseJson<ReputationRecord["integrity"]>(row.integrity_json);
      record.integrity = integrity;
      record.reporterIntegrity = integrity;
    } else if (record.frontmatter.reporterIntegrity) {
      record.integrity = record.frontmatter.reporterIntegrity;
      record.reporterIntegrity = record.frontmatter.reporterIntegrity;
    }
    return record;
  }

  private rowToExperiment(row: SqlRow): ExperimentRecord {
    return {
      societyId: String(row.society_id),
      experimentId: String(row.experiment_id),
      manifestoId: String(row.manifesto_id),
      startedAt: String(row.started_at),
      endedAt: String(row.ended_at),
      totalCycles: Number(row.total_cycles),
      data: parseJson<Record<string, unknown>>(row.data_json),
    };
  }

  private rowToEvent(row: SqlRow): EventRecord {
    return {
      seq: Number(row.seq),
      timestamp: String(row.timestamp),
      type: String(row.type),
      actorDid: String(row.actor_did),
      payload: parseJson<Record<string, unknown>>(row.payload_json),
      prevHash: String(row.prev_hash),
      eventHash: String(row.event_hash),
    };
  }
}
