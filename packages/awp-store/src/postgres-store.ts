import { Pool, type PoolConfig } from "pg";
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
 * Minimal query result shape satisfied by `pg.QueryResult`.
 */
export interface PgQueryResult<R extends Record<string, unknown> = Record<string, unknown>> {
  rows: R[];
  rowCount: number | null;
}

/**
 * Minimal client interface satisfied by `pg.PoolClient`.
 */
export interface PgClientLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<PgQueryResult<R>>;
  release(): void;
}

/**
 * Minimal pool interface satisfied by `pg.Pool` and in-memory test adapters.
 */
export interface PgPoolLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<PgQueryResult<R>>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

/**
 * Configuration options for `PostgresStore`.
 */
export interface PostgresStoreOptions {
  /** PostgreSQL connection URI (e.g., `postgres://user:pass@host:5432/awp`) */
  connectionString?: string;
  /** Full `pg.PoolConfig` when fine-grained pool tuning is needed */
  poolConfig?: PoolConfig;
  /** Pre-configured `pg.Pool` or `PgPoolLike` adapter (ideal for dependency injection & CI tests) */
  pool?: PgPoolLike;
  /** Maximum rows per multi-row batch `INSERT` during bulk event flush (default: 500) */
  eventBatchChunkSize?: number;
}

/** Advisory lock key serializing appends to the hash-chained `awp_events` log. */
const EVENT_APPEND_LOCK_KEY = 4_157_001;

/**
 * Advisory lock key serializing write transactions (`withWriteTransaction`) on one
 * database. Lock order: this key first, `EVENT_APPEND_LOCK_KEY` second. An event
 * append never asks for this key, so the two keys alone cannot deadlock. A write
 * session that appends an event and then touches a row locked by a plain transaction
 * which is itself about to append can: Postgres aborts one of them with 40P01.
 */
const STORE_WRITE_LOCK_KEY = 4_157_002;

const PG_MIGRATIONS: Array<{ version: number; statements: string[] }> = [
  {
    version: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS awp_meta (
        key TEXT PRIMARY KEY,
        value_json JSONB NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS awp_documents (
        key TEXT PRIMARY KEY,
        doc_type TEXT NOT NULL,
        frontmatter_json JSONB NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS awp_orgs (
        slug TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        parent TEXT,
        frontmatter_json JSONB NOT NULL,
        body TEXT NOT NULL,
        policy_json JSONB,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_orgs_parent ON awp_orgs(parent)`,
      `CREATE INDEX IF NOT EXISTS idx_awp_orgs_status ON awp_orgs(status)`,
      `CREATE TABLE IF NOT EXISTS awp_agents (
        id TEXT PRIMARY KEY,
        did TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        society_id TEXT,
        org_id TEXT,
        status TEXT NOT NULL,
        human_owner TEXT,
        record_json JSONB NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_agents_society ON awp_agents(society_id)`,
      `CREATE INDEX IF NOT EXISTS idx_awp_agents_org ON awp_agents(org_id)`,
      `CREATE INDEX IF NOT EXISTS idx_awp_agents_status ON awp_agents(status)`,
      `CREATE TABLE IF NOT EXISTS awp_artifacts (
        slug TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        scope TEXT,
        channel TEXT,
        retracted BOOLEAN NOT NULL DEFAULT FALSE,
        ttl_expires_at TEXT,
        frontmatter_json JSONB NOT NULL,
        body TEXT NOT NULL,
        meta_json JSONB,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_artifacts_scope ON awp_artifacts(scope)`,
      `CREATE INDEX IF NOT EXISTS idx_awp_artifacts_channel ON awp_artifacts(channel)`,
      `CREATE TABLE IF NOT EXISTS awp_messages (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        scope TEXT,
        sender_did TEXT NOT NULL,
        recipient_did TEXT,
        ttl_expires_at TEXT,
        record_json JSONB NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_messages_channel ON awp_messages(channel, created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_awp_messages_sender ON awp_messages(sender_did, created_at)`,
      `CREATE TABLE IF NOT EXISTS awp_contracts (
        slug TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        delegator TEXT NOT NULL,
        delegate TEXT NOT NULL,
        delegate_slug TEXT NOT NULL,
        society_id TEXT,
        frontmatter_json JSONB NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_contracts_status ON awp_contracts(status)`,
      `CREATE INDEX IF NOT EXISTS idx_awp_contracts_delegate ON awp_contracts(delegate)`,
      `CREATE TABLE IF NOT EXISTS awp_reputation (
        slug TEXT PRIMARY KEY,
        agent_did TEXT NOT NULL,
        frontmatter_json JSONB NOT NULL,
        body TEXT NOT NULL,
        integrity_json JSONB,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_reputation_did ON awp_reputation(agent_did)`,
      `CREATE TABLE IF NOT EXISTS awp_proposals (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        proposer_did TEXT NOT NULL,
        scope_org_id TEXT,
        status TEXT NOT NULL,
        record_json JSONB NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_proposals_status ON awp_proposals(status)`,
      `CREATE TABLE IF NOT EXISTS awp_ballots (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL,
        voter_did TEXT NOT NULL,
        record_json JSONB NOT NULL,
        cast_at TEXT NOT NULL,
        UNIQUE(proposal_id, voter_did)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_ballots_proposal ON awp_ballots(proposal_id)`,
      `CREATE INDEX IF NOT EXISTS idx_awp_ballots_voter ON awp_ballots(voter_did)`,
      `CREATE TABLE IF NOT EXISTS awp_approvals (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        actor_did TEXT NOT NULL,
        org_id TEXT,
        approver TEXT NOT NULL,
        record_json JSONB NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_approvals_status ON awp_approvals(status)`,
      `CREATE INDEX IF NOT EXISTS idx_awp_approvals_approver ON awp_approvals(approver)`,
      `CREATE TABLE IF NOT EXISTS awp_projects (
        slug TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        frontmatter_json JSONB NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS awp_tasks (
        project_slug TEXT NOT NULL,
        task_slug TEXT NOT NULL,
        status TEXT NOT NULL,
        assignee_slug TEXT,
        frontmatter_json JSONB NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_slug, task_slug)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_tasks_project ON awp_tasks(project_slug)`,
      `CREATE TABLE IF NOT EXISTS awp_swarms (
        slug TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        frontmatter_json JSONB NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS awp_societies (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        record_json JSONB NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS awp_experiments (
        society_id TEXT NOT NULL,
        experiment_id TEXT NOT NULL,
        manifesto_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        total_cycles INTEGER NOT NULL,
        data_json JSONB NOT NULL,
        PRIMARY KEY (society_id, experiment_id)
      )`,
      `CREATE TABLE IF NOT EXISTS awp_events (
        seq INTEGER PRIMARY KEY,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        actor_did TEXT NOT NULL,
        payload_json JSONB NOT NULL,
        prev_hash TEXT NOT NULL,
        event_hash TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_awp_events_type ON awp_events(type)`,
      `CREATE INDEX IF NOT EXISTS idx_awp_events_actor ON awp_events(actor_did)`,
    ],
  },
];

type SqlRow = Record<string, unknown>;

function decodeJson<T>(value: unknown): T {
  if (typeof value === "string") {
    return JSON.parse(value) as T;
  }
  return value as T;
}

/**
 * Cloud / Tier-2 & Tier-3 `SocietyStore` implementation backed by PostgreSQL (`pg`)
 * with schema migrations, transactional writes, and multi-row bulk event flush.
 */
export class PostgresStore implements SocietyStore {
  private readonly pool: PgPoolLike;
  private readonly ownsPool: boolean;
  private readonly txClient: PgClientLike | null;
  private readonly txDepth: number;
  private readonly eventBatchChunkSize: number;
  private initialized = false;

  constructor(options: PostgresStoreOptions = {}, internalTx?: { client: PgClientLike; depth: number }) {
    if (options.pool) {
      this.pool = options.pool;
      this.ownsPool = false;
    } else {
      const config: PoolConfig = options.poolConfig ?? {
        connectionString: options.connectionString,
      };
      this.pool = new Pool(config) as unknown as PgPoolLike;
      this.ownsPool = true;
    }
    this.txClient = internalTx?.client ?? null;
    this.txDepth = internalTx?.depth ?? 0;
    this.eventBatchChunkSize = Math.max(1, options.eventBatchChunkSize ?? 500);
    if (internalTx) {
      this.initialized = true;
    }
  }

  private execQuery<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<PgQueryResult<R>> {
    const runner = this.txClient ?? this.pool;
    return runner.query<R>(sql, params);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    await this.execQuery(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      )`
    );

    const appliedRes = await this.execQuery<{ version: number }>(
      "SELECT version FROM schema_migrations"
    );
    const applied = new Set(appliedRes.rows.map((r) => Number(r.version)));

    for (const migration of PG_MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      await this.withTransaction(async (tx) => {
        const pgTx = tx as PostgresStore;
        for (const stmt of migration.statements) {
          await pgTx.execQuery(stmt);
        }
        await pgTx.execQuery(
          "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING",
          [migration.version, new Date().toISOString()]
        );
      });
    }

    this.initialized = true;
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }

  async withTransaction<T>(fn: (tx: SocietyStore) => Promise<T>): Promise<T> {
    if (this.txClient) {
      const sp = `sp_${this.txDepth}`;
      await this.txClient.query(`SAVEPOINT ${sp}`);
      const nested = new PostgresStore(
        { pool: this.pool, eventBatchChunkSize: this.eventBatchChunkSize },
        { client: this.txClient, depth: this.txDepth + 1 }
      );
      try {
        const result = await fn(nested);
        await this.txClient.query(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        await this.txClient.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        throw err;
      }
    }

    const client = await this.pool.connect();
    const scoped = new PostgresStore(
      { pool: this.pool, eventBatchChunkSize: this.eventBatchChunkSize },
      { client, depth: 1 }
    );
    try {
      await client.query("BEGIN");
      const result = await fn(scoped);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * READ COMMITTED lets two transactions read the same row and each write back its
   * own copy. A transaction-scoped advisory lock taken before the first read makes
   * write transactions take turns; it is released at commit or rollback.
   */
  withWriteTransaction<T>(fn: (tx: SocietyStore) => Promise<T>): Promise<T> {
    return this.withTransaction(async (tx) => {
      await (tx as PostgresStore).execQuery("SELECT pg_advisory_xact_lock($1)", [
        STORE_WRITE_LOCK_KEY,
      ]);
      return fn(tx);
    });
  }

  async getManifest(): Promise<WorkspaceManifest | null> {
    const res = await this.execQuery("SELECT value_json FROM awp_meta WHERE key = $1", ["manifest"]);
    return res.rows[0] ? decodeJson<WorkspaceManifest>(res.rows[0].value_json) : null;
  }

  async setManifest(manifest: WorkspaceManifest): Promise<void> {
    await this.execQuery(
      `INSERT INTO awp_meta (key, value_json, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET
         value_json = EXCLUDED.value_json,
         updated_at = EXCLUDED.updated_at`,
      ["manifest", JSON.stringify(manifest), new Date().toISOString()]
    );
  }

  readonly documents: SocietyStore["documents"] = {
    get: async (key: string): Promise<WorkspaceDocRecord | null> => {
      const res = await this.execQuery(
        "SELECT key, doc_type, frontmatter_json, body, updated_at FROM awp_documents WHERE key = $1",
        [key]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        key: String(row.key),
        docType: String(row.doc_type),
        frontmatter: decodeJson<Record<string, unknown>>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      };
    },
    list: async (prefix?: string): Promise<WorkspaceDocRecord[]> => {
      const res = prefix
        ? await this.execQuery(
            "SELECT key, doc_type, frontmatter_json, body, updated_at FROM awp_documents WHERE key LIKE $1 ORDER BY key ASC",
            [`${prefix}%`]
          )
        : await this.execQuery(
            "SELECT key, doc_type, frontmatter_json, body, updated_at FROM awp_documents ORDER BY key ASC"
          );
      return res.rows.map((row) => ({
        key: String(row.key),
        docType: String(row.doc_type),
        frontmatter: decodeJson<Record<string, unknown>>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      }));
    },
    upsert: async (record: WorkspaceDocRecord): Promise<void> => {
      assertRelativeKey(record.key, "document key");
      await this.execQuery(
        `INSERT INTO awp_documents (key, doc_type, frontmatter_json, body, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (key) DO UPDATE SET
           doc_type = EXCLUDED.doc_type,
           frontmatter_json = EXCLUDED.frontmatter_json,
           body = EXCLUDED.body,
           updated_at = EXCLUDED.updated_at`,
        [
          record.key,
          record.docType,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt,
        ]
      );
    },
    delete: async (key: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_documents WHERE key = $1", [key]);
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly orgs: SocietyStore["orgs"] = {
    get: async (slug: string): Promise<OrgRecord | null> => {
      const res = await this.execQuery(
        "SELECT slug, frontmatter_json, body, policy_json, updated_at FROM awp_orgs WHERE slug = $1",
        [slug]
      );
      return res.rows[0] ? this.rowToOrg(res.rows[0]) : null;
    },
    getById: async (id: string): Promise<OrgRecord | null> => {
      const res = await this.execQuery(
        "SELECT slug, frontmatter_json, body, policy_json, updated_at FROM awp_orgs WHERE id = $1",
        [id]
      );
      return res.rows[0] ? this.rowToOrg(res.rows[0]) : null;
    },
    list: async (filter?: OrgFilter): Promise<OrgRecord[]> => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.kind) {
        params.push(filter.kind);
        clauses.push(`kind = $${params.length}`);
      }
      if (filter && "parent" in filter) {
        if (filter.parent === null) {
          clauses.push("parent IS NULL");
        } else if (filter.parent !== undefined) {
          params.push(filter.parent);
          clauses.push(`parent = $${params.length}`);
        }
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await this.execQuery(
        `SELECT slug, frontmatter_json, body, policy_json, updated_at FROM awp_orgs ${where} ORDER BY slug ASC`,
        params
      );
      return res.rows.map((row) => this.rowToOrg(row));
    },
    upsert: async (record: OrgRecord): Promise<void> => {
      assertPathSegment(record.slug, "organization slug");
      await this.execQuery(
        `INSERT INTO awp_orgs (slug, id, kind, status, parent, frontmatter_json, body, policy_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (slug) DO UPDATE SET
           id = EXCLUDED.id,
           kind = EXCLUDED.kind,
           status = EXCLUDED.status,
           parent = EXCLUDED.parent,
           frontmatter_json = EXCLUDED.frontmatter_json,
           body = EXCLUDED.body,
           policy_json = EXCLUDED.policy_json,
           updated_at = EXCLUDED.updated_at`,
        [
          record.slug,
          record.frontmatter.id,
          record.frontmatter.kind,
          record.frontmatter.status,
          record.frontmatter.parent ?? null,
          JSON.stringify(record.frontmatter),
          record.body,
          record.policy ? JSON.stringify(record.policy) : null,
          record.updatedAt,
        ]
      );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_orgs WHERE slug = $1", [slug]);
      return (res.rowCount ?? 0) > 0;
    },
    debitBudget: async (
      slug: string,
      delta: OrgBudgetLine,
      options?: BudgetDebitOptions
    ): Promise<BudgetDebitResult> => {
      return this.withTransaction(async (tx) => {
        const pgTx = tx as PostgresStore;
        const rowsRes = await pgTx.execQuery(
          "SELECT slug, frontmatter_json, body, policy_json, updated_at FROM awp_orgs ORDER BY slug ASC FOR UPDATE"
        );
        const allOrgs = rowsRes.rows.map((r) => this.rowToOrg(r));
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
      const res = await this.execQuery("SELECT record_json FROM awp_agents WHERE id = $1", [id]);
      return res.rows[0] ? decodeJson<AgentRecord>(res.rows[0].record_json) : null;
    },
    getByDid: async (did: string): Promise<AgentRecord | null> => {
      const res = await this.execQuery("SELECT record_json FROM awp_agents WHERE did = $1", [did]);
      return res.rows[0] ? decodeJson<AgentRecord>(res.rows[0].record_json) : null;
    },
    list: async (filter?: AgentFilter): Promise<AgentRecord[]> => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.societyId) {
        params.push(filter.societyId);
        clauses.push(`society_id = $${params.length}`);
      }
      if (filter?.orgId) {
        params.push(filter.orgId);
        clauses.push(`org_id = $${params.length}`);
      }
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.humanOwner) {
        params.push(filter.humanOwner);
        clauses.push(`human_owner = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await this.execQuery(
        `SELECT record_json FROM awp_agents ${where} ORDER BY id ASC`,
        params
      );
      return res.rows.map((row) => decodeJson<AgentRecord>(row.record_json));
    },
    upsert: async (record: AgentRecord): Promise<void> => {
      await this.execQuery(
        `INSERT INTO awp_agents (id, did, name, society_id, org_id, status, human_owner, record_json, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO UPDATE SET
           did = EXCLUDED.did,
           name = EXCLUDED.name,
           society_id = EXCLUDED.society_id,
           org_id = EXCLUDED.org_id,
           status = EXCLUDED.status,
           human_owner = EXCLUDED.human_owner,
           record_json = EXCLUDED.record_json,
           updated_at = EXCLUDED.updated_at`,
        [
          record.id,
          record.did,
          record.name,
          record.societyId ?? null,
          record.orgId ?? null,
          record.status,
          record.humanOwner ?? null,
          JSON.stringify(record),
          record.createdAt,
          record.updatedAt,
        ]
      );
    },
    updateStatus: async (
      id: string,
      status: AgentStatus,
      reason?: string,
      quarantinedUntil?: string
    ): Promise<AgentRecord | null> => {
      return this.withTransaction(async (tx) => {
        const existing = await tx.agents.get(id);
        if (!existing) return null;
        const updated: AgentRecord = {
          ...existing,
          status,
          quarantineReason: reason,
          quarantinedUntil,
          updatedAt: new Date().toISOString(),
        };
        await tx.agents.upsert(updated);
        return updated;
      });
    },
    delete: async (id: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_agents WHERE id = $1", [id]);
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly artifacts: SocietyStore["artifacts"] = {
    get: async (slug: string): Promise<ArtifactRecord | null> => {
      const res = await this.execQuery(
        "SELECT slug, scope, channel, retracted, ttl_expires_at, frontmatter_json, body, meta_json, updated_at FROM awp_artifacts WHERE slug = $1",
        [slug]
      );
      return res.rows[0] ? this.rowToArtifact(res.rows[0]) : null;
    },
    list: async (filter?: ArtifactFilter): Promise<ArtifactRecord[]> => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.scope) {
        params.push(filter.scope);
        clauses.push(`scope = $${params.length}`);
      }
      if (filter?.channel) {
        params.push(filter.channel);
        clauses.push(`channel = $${params.length}`);
      }
      if (!filter?.includeRetracted) {
        clauses.push("retracted = FALSE");
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      let sqlLimit = "";
      if (filter?.limit !== undefined && filter.limit >= 0 && !filter.tag) {
        params.push(filter.limit);
        sqlLimit = ` LIMIT $${params.length}`;
      }
      const res = await this.execQuery(
        `SELECT slug, scope, channel, retracted, ttl_expires_at, frontmatter_json, body, meta_json, updated_at FROM awp_artifacts ${where} ORDER BY slug ASC${sqlLimit}`,
        params
      );
      let records = res.rows.map((row) => this.rowToArtifact(row));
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
      await this.execQuery(
        `INSERT INTO awp_artifacts (slug, id, scope, channel, retracted, ttl_expires_at, frontmatter_json, body, meta_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (slug) DO UPDATE SET
           id = EXCLUDED.id,
           scope = EXCLUDED.scope,
           channel = EXCLUDED.channel,
           retracted = EXCLUDED.retracted,
           ttl_expires_at = EXCLUDED.ttl_expires_at,
           frontmatter_json = EXCLUDED.frontmatter_json,
           body = EXCLUDED.body,
           meta_json = EXCLUDED.meta_json,
           updated_at = EXCLUDED.updated_at`,
        [
          record.slug,
          record.frontmatter.id,
          record.scope ?? null,
          record.channel ?? null,
          record.retracted === true,
          record.ttlExpiresAt ?? null,
          JSON.stringify(record.frontmatter),
          record.body,
          JSON.stringify(meta),
          record.updatedAt,
        ]
      );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_artifacts WHERE slug = $1", [slug]);
      return (res.rowCount ?? 0) > 0;
    },
    pruneExpired: async (nowIso: string = new Date().toISOString()): Promise<number> => {
      const res = await this.execQuery(
        "DELETE FROM awp_artifacts WHERE ttl_expires_at IS NOT NULL AND ttl_expires_at <= $1",
        [nowIso]
      );
      return res.rowCount ?? 0;
    },
  };

  readonly messages: SocietyStore["messages"] = {
    append: async (record: MessageRecord): Promise<void> => {
      await this.execQuery(
        `INSERT INTO awp_messages (id, channel, scope, sender_did, recipient_did, ttl_expires_at, record_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          record.id,
          record.channel,
          record.scope ?? null,
          record.senderDid,
          record.recipientDid ?? null,
          record.ttlExpiresAt ?? null,
          JSON.stringify(record),
          record.createdAt,
        ]
      );
    },
    get: async (id: string): Promise<MessageRecord | null> => {
      const res = await this.execQuery("SELECT record_json FROM awp_messages WHERE id = $1", [id]);
      return res.rows[0] ? decodeJson<MessageRecord>(res.rows[0].record_json) : null;
    },
    list: async (filter?: MessageFilter): Promise<MessageRecord[]> => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.channel) {
        params.push(filter.channel);
        clauses.push(`channel = $${params.length}`);
      }
      if (filter?.scope) {
        params.push(filter.scope);
        clauses.push(`scope = $${params.length}`);
      }
      if (filter?.senderDid) {
        params.push(filter.senderDid);
        clauses.push(`sender_did = $${params.length}`);
      }
      if (filter?.recipientDid) {
        params.push(filter.recipientDid);
        clauses.push(`recipient_did = $${params.length}`);
      }
      if (filter?.since) {
        params.push(filter.since);
        clauses.push(`created_at >= $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limitClause = filter?.limit ? `LIMIT ${Math.max(1, Math.floor(filter.limit))}` : "";
      const res = await this.execQuery(
        `SELECT record_json FROM awp_messages ${where} ORDER BY created_at ASC, id ASC ${limitClause}`,
        params
      );
      return res.rows.map((row) => decodeJson<MessageRecord>(row.record_json));
    },
    countRecentBySender: async (senderDid: string, sinceIso: string): Promise<number> => {
      const res = await this.execQuery<{ cnt: string | number }>(
        "SELECT COUNT(*) AS cnt FROM awp_messages WHERE sender_did = $1 AND created_at >= $2",
        [senderDid, sinceIso]
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
    delete: async (id: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_messages WHERE id = $1", [id]);
      return (res.rowCount ?? 0) > 0;
    },
    pruneExpired: async (nowIso: string = new Date().toISOString()): Promise<number> => {
      const res = await this.execQuery(
        "DELETE FROM awp_messages WHERE ttl_expires_at IS NOT NULL AND ttl_expires_at <= $1",
        [nowIso]
      );
      return res.rowCount ?? 0;
    },
  };

  readonly contracts: SocietyStore["contracts"] = {
    get: async (slug: string): Promise<ContractRecord | null> => {
      const res = await this.execQuery(
        "SELECT slug, society_id, frontmatter_json, body, updated_at FROM awp_contracts WHERE slug = $1",
        [slug]
      );
      return res.rows[0] ? this.rowToContract(res.rows[0]) : null;
    },
    list: async (filter?: ContractFilter): Promise<ContractRecord[]> => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.delegate) {
        params.push(filter.delegate);
        clauses.push(`delegate = $${params.length}`);
      }
      if (filter?.delegator) {
        params.push(filter.delegator);
        clauses.push(`delegator = $${params.length}`);
      }
      if (filter?.delegateSlug) {
        params.push(filter.delegateSlug);
        clauses.push(`delegate_slug = $${params.length}`);
      }
      if (filter?.societyId) {
        params.push(filter.societyId);
        clauses.push(`society_id = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await this.execQuery(
        `SELECT slug, society_id, frontmatter_json, body, updated_at FROM awp_contracts ${where} ORDER BY slug ASC`,
        params
      );
      return res.rows.map((row) => this.rowToContract(row));
    },
    upsert: async (record: ContractRecord): Promise<void> => {
      assertPathSegment(record.slug, "contract slug");
      await this.execQuery(
        `INSERT INTO awp_contracts (slug, id, status, delegator, delegate, delegate_slug, society_id, frontmatter_json, body, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (slug) DO UPDATE SET
           id = EXCLUDED.id,
           status = EXCLUDED.status,
           delegator = EXCLUDED.delegator,
           delegate = EXCLUDED.delegate,
           delegate_slug = EXCLUDED.delegate_slug,
           society_id = EXCLUDED.society_id,
           frontmatter_json = EXCLUDED.frontmatter_json,
           body = EXCLUDED.body,
           updated_at = EXCLUDED.updated_at`,
        [
          record.slug,
          record.frontmatter.id,
          record.frontmatter.status,
          record.frontmatter.delegator,
          record.frontmatter.delegate,
          record.frontmatter.delegateSlug,
          record.societyId ?? null,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt,
        ]
      );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_contracts WHERE slug = $1", [slug]);
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly reputation: SocietyStore["reputation"] = {
    get: async (slug: string): Promise<ReputationRecord | null> => {
      const res = await this.execQuery(
        "SELECT slug, frontmatter_json, body, integrity_json, updated_at FROM awp_reputation WHERE slug = $1",
        [slug]
      );
      return res.rows[0] ? this.rowToReputation(res.rows[0]) : null;
    },
    getByDid: async (agentDid: string): Promise<ReputationRecord | null> => {
      const res = await this.execQuery(
        "SELECT slug, frontmatter_json, body, integrity_json, updated_at FROM awp_reputation WHERE agent_did = $1 LIMIT 1",
        [agentDid]
      );
      return res.rows[0] ? this.rowToReputation(res.rows[0]) : null;
    },
    list: async (): Promise<ReputationRecord[]> => {
      const res = await this.execQuery(
        "SELECT slug, frontmatter_json, body, integrity_json, updated_at FROM awp_reputation ORDER BY slug ASC"
      );
      return res.rows.map((row) => this.rowToReputation(row));
    },
    upsert: async (record: ReputationRecord): Promise<void> => {
      assertPathSegment(record.slug, "reputation slug");
      await this.execQuery(
        `INSERT INTO awp_reputation (slug, agent_did, frontmatter_json, body, integrity_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (slug) DO UPDATE SET
           agent_did = EXCLUDED.agent_did,
           frontmatter_json = EXCLUDED.frontmatter_json,
           body = EXCLUDED.body,
           integrity_json = EXCLUDED.integrity_json,
           updated_at = EXCLUDED.updated_at`,
        [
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
          record.updatedAt,
        ]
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
      const res = await this.execQuery("DELETE FROM awp_reputation WHERE slug = $1", [slug]);
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly proposals: SocietyStore["proposals"] = {
    get: async (id: string): Promise<ProposalRecord | null> => {
      const res = await this.execQuery("SELECT record_json FROM awp_proposals WHERE id = $1", [id]);
      return res.rows[0] ? decodeJson<ProposalRecord>(res.rows[0].record_json) : null;
    },
    list: async (filter?: ProposalFilter): Promise<ProposalRecord[]> => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.proposerDid) {
        params.push(filter.proposerDid);
        clauses.push(`proposer_did = $${params.length}`);
      }
      if (filter?.kind) {
        params.push(filter.kind);
        clauses.push(`kind = $${params.length}`);
      }
      if (filter?.scopeOrgId) {
        params.push(filter.scopeOrgId);
        clauses.push(`scope_org_id = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await this.execQuery(
        `SELECT record_json FROM awp_proposals ${where} ORDER BY created_at ASC, id ASC`,
        params
      );
      return res.rows.map((row) => decodeJson<ProposalRecord>(row.record_json));
    },
    upsert: async (record: ProposalRecord): Promise<void> => {
      await this.execQuery(
        `INSERT INTO awp_proposals (id, kind, proposer_did, scope_org_id, status, record_json, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO UPDATE SET
           kind = EXCLUDED.kind,
           proposer_did = EXCLUDED.proposer_did,
           scope_org_id = EXCLUDED.scope_org_id,
           status = EXCLUDED.status,
           record_json = EXCLUDED.record_json,
           expires_at = EXCLUDED.expires_at`,
        [
          record.id,
          record.kind,
          record.proposerDid,
          record.scopeOrgId ?? null,
          record.status,
          JSON.stringify(record),
          record.createdAt,
          record.expiresAt,
        ]
      );
    },
    delete: async (id: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_proposals WHERE id = $1", [id]);
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly ballots: SocietyStore["ballots"] = {
    cast: async (record: BallotRecord): Promise<void> => {
      await this.execQuery(
        `INSERT INTO awp_ballots (id, proposal_id, voter_did, record_json, cast_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [record.id, record.proposalId, record.voterDid, JSON.stringify(record), record.castAt]
      );
    },
    listByProposal: async (proposalId: string): Promise<BallotRecord[]> => {
      const res = await this.execQuery(
        "SELECT record_json FROM awp_ballots WHERE proposal_id = $1 ORDER BY cast_at ASC, id ASC",
        [proposalId]
      );
      return res.rows.map((row) => decodeJson<BallotRecord>(row.record_json));
    },
    listByVoter: async (voterDid: string): Promise<BallotRecord[]> => {
      const res = await this.execQuery(
        "SELECT record_json FROM awp_ballots WHERE voter_did = $1 ORDER BY cast_at ASC, id ASC",
        [voterDid]
      );
      return res.rows.map((row) => decodeJson<BallotRecord>(row.record_json));
    },
  };

  readonly approvals: SocietyStore["approvals"] = {
    create: async (record: ApprovalRecord): Promise<void> => {
      await this.execQuery(
        `INSERT INTO awp_approvals (id, status, actor_did, org_id, approver, record_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          record.id,
          record.status,
          record.actorDid,
          record.orgId ?? null,
          record.approver,
          JSON.stringify(record),
          record.createdAt,
        ]
      );
    },
    get: async (id: string): Promise<ApprovalRecord | null> => {
      const res = await this.execQuery("SELECT record_json FROM awp_approvals WHERE id = $1", [id]);
      return res.rows[0] ? decodeJson<ApprovalRecord>(res.rows[0].record_json) : null;
    },
    list: async (filter?: ApprovalFilter): Promise<ApprovalRecord[]> => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.approver) {
        params.push(filter.approver);
        clauses.push(`approver = $${params.length}`);
      }
      if (filter?.actorDid) {
        params.push(filter.actorDid);
        clauses.push(`actor_did = $${params.length}`);
      }
      if (filter?.orgId) {
        params.push(filter.orgId);
        clauses.push(`org_id = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await this.execQuery(
        `SELECT record_json FROM awp_approvals ${where} ORDER BY created_at ASC, id ASC`,
        params
      );
      return res.rows.map((row) => decodeJson<ApprovalRecord>(row.record_json));
    },
    decide: async (id: string, decision: ApprovalDecision): Promise<ApprovalRecord | null> => {
      return this.withTransaction(async (tx) => {
        const pgTx = tx as PostgresStore;
        const existing = await tx.approvals.get(id);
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
        // The status guard keeps a concurrent decision that read `pending` before
        // another one committed from overwriting an approved or consumed record.
        const res = await pgTx.execQuery(
          "UPDATE awp_approvals SET status = $1, record_json = $2 WHERE id = $3 AND status = 'pending'",
          [updated.status, JSON.stringify(updated), id]
        );
        if ((res.rowCount ?? 0) === 0) {
          const current = await tx.approvals.get(id);
          throw new ApprovalAlreadyDecidedError(id, current?.status ?? "decided");
        }
        return updated;
      });
    },
    consume: async (
      id: string,
      consumption: ApprovalConsumption
    ): Promise<ApprovalRecord | null> => {
      return this.withTransaction(async (tx) => {
        const pgTx = tx as PostgresStore;
        const existing = await tx.approvals.get(id);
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
        // The status guard makes a concurrent second consumer update zero rows.
        const res = await pgTx.execQuery(
          "UPDATE awp_approvals SET status = $1, record_json = $2 WHERE id = $3 AND status = 'approved'",
          [updated.status, JSON.stringify(updated), id]
        );
        return (res.rowCount ?? 0) > 0 ? updated : null;
      });
    },
  };

  readonly projects: SocietyStore["projects"] = {
    get: async (slug: string): Promise<ProjectRecord | null> => {
      const res = await this.execQuery(
        "SELECT slug, frontmatter_json, body, updated_at FROM awp_projects WHERE slug = $1",
        [slug]
      );
      const row = res.rows[0];
      return row
        ? {
            slug: String(row.slug),
            frontmatter: decodeJson<ProjectRecord["frontmatter"]>(row.frontmatter_json),
            body: String(row.body),
            updatedAt: String(row.updated_at),
          }
        : null;
    },
    list: async (filter?: { status?: ProjectRecord["frontmatter"]["status"] }): Promise<ProjectRecord[]> => {
      const res = filter?.status
        ? await this.execQuery(
            "SELECT slug, frontmatter_json, body, updated_at FROM awp_projects WHERE status = $1 ORDER BY slug ASC",
            [filter.status]
          )
        : await this.execQuery(
            "SELECT slug, frontmatter_json, body, updated_at FROM awp_projects ORDER BY slug ASC"
          );
      return res.rows.map((row) => ({
        slug: String(row.slug),
        frontmatter: decodeJson<ProjectRecord["frontmatter"]>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      }));
    },
    upsert: async (record: ProjectRecord): Promise<void> => {
      assertPathSegment(record.slug, "project slug");
      await this.execQuery(
        `INSERT INTO awp_projects (slug, status, frontmatter_json, body, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (slug) DO UPDATE SET
           status = EXCLUDED.status,
           frontmatter_json = EXCLUDED.frontmatter_json,
           body = EXCLUDED.body,
           updated_at = EXCLUDED.updated_at`,
        [
          record.slug,
          record.frontmatter.status,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt,
        ]
      );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_projects WHERE slug = $1", [slug]);
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly tasks: SocietyStore["tasks"] = {
    get: async (projectSlug: string, taskSlug: string): Promise<TaskRecord | null> => {
      const res = await this.execQuery(
        "SELECT project_slug, task_slug, frontmatter_json, body, updated_at FROM awp_tasks WHERE project_slug = $1 AND task_slug = $2",
        [projectSlug, taskSlug]
      );
      const row = res.rows[0];
      return row
        ? {
            projectSlug: String(row.project_slug),
            taskSlug: String(row.task_slug),
            frontmatter: decodeJson<TaskRecord["frontmatter"]>(row.frontmatter_json),
            body: String(row.body),
            updatedAt: String(row.updated_at),
          }
        : null;
    },
    list: async (projectSlug?: string, filter?: TaskFilter): Promise<TaskRecord[]> => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (projectSlug) {
        params.push(projectSlug);
        clauses.push(`project_slug = $${params.length}`);
      }
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.assigneeSlug) {
        params.push(filter.assigneeSlug);
        clauses.push(`assignee_slug = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await this.execQuery(
        `SELECT project_slug, task_slug, frontmatter_json, body, updated_at FROM awp_tasks ${where} ORDER BY project_slug ASC, task_slug ASC`,
        params
      );
      return res.rows.map((row) => ({
        projectSlug: String(row.project_slug),
        taskSlug: String(row.task_slug),
        frontmatter: decodeJson<TaskRecord["frontmatter"]>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      }));
    },
    upsert: async (record: TaskRecord): Promise<void> => {
      assertPathSegment(record.projectSlug, "project slug");
      assertPathSegment(record.taskSlug, "task slug");
      await this.execQuery(
        `INSERT INTO awp_tasks (project_slug, task_slug, status, assignee_slug, frontmatter_json, body, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (project_slug, task_slug) DO UPDATE SET
           status = EXCLUDED.status,
           assignee_slug = EXCLUDED.assignee_slug,
           frontmatter_json = EXCLUDED.frontmatter_json,
           body = EXCLUDED.body,
           updated_at = EXCLUDED.updated_at`,
        [
          record.projectSlug,
          record.taskSlug,
          record.frontmatter.status,
          record.frontmatter.assigneeSlug ?? null,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt,
        ]
      );
    },
    delete: async (projectSlug: string, taskSlug: string): Promise<boolean> => {
      const res = await this.execQuery(
        "DELETE FROM awp_tasks WHERE project_slug = $1 AND task_slug = $2",
        [projectSlug, taskSlug]
      );
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly swarms: SocietyStore["swarms"] = {
    get: async (slug: string): Promise<SwarmRecord | null> => {
      const res = await this.execQuery(
        "SELECT slug, frontmatter_json, body, updated_at FROM awp_swarms WHERE slug = $1",
        [slug]
      );
      const row = res.rows[0];
      return row
        ? {
            slug: String(row.slug),
            frontmatter: decodeJson<SwarmRecord["frontmatter"]>(row.frontmatter_json),
            body: String(row.body),
            updatedAt: String(row.updated_at),
          }
        : null;
    },
    list: async (filter?: { status?: SwarmRecord["frontmatter"]["status"] }): Promise<SwarmRecord[]> => {
      const res = filter?.status
        ? await this.execQuery(
            "SELECT slug, frontmatter_json, body, updated_at FROM awp_swarms WHERE status = $1 ORDER BY slug ASC",
            [filter.status]
          )
        : await this.execQuery(
            "SELECT slug, frontmatter_json, body, updated_at FROM awp_swarms ORDER BY slug ASC"
          );
      return res.rows.map((row) => ({
        slug: String(row.slug),
        frontmatter: decodeJson<SwarmRecord["frontmatter"]>(row.frontmatter_json),
        body: String(row.body),
        updatedAt: String(row.updated_at),
      }));
    },
    upsert: async (record: SwarmRecord): Promise<void> => {
      assertPathSegment(record.slug, "swarm slug");
      await this.execQuery(
        `INSERT INTO awp_swarms (slug, status, frontmatter_json, body, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (slug) DO UPDATE SET
           status = EXCLUDED.status,
           frontmatter_json = EXCLUDED.frontmatter_json,
           body = EXCLUDED.body,
           updated_at = EXCLUDED.updated_at`,
        [
          record.slug,
          record.frontmatter.status,
          JSON.stringify(record.frontmatter),
          record.body,
          record.updatedAt,
        ]
      );
    },
    delete: async (slug: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_swarms WHERE slug = $1", [slug]);
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly societies: SocietyStore["societies"] = {
    get: async (id: string): Promise<SocietyRecord | null> => {
      const res = await this.execQuery("SELECT record_json FROM awp_societies WHERE id = $1", [id]);
      return res.rows[0] ? decodeJson<SocietyRecord>(res.rows[0].record_json) : null;
    },
    list: async (filter?: { status?: SocietyRecord["status"] }): Promise<SocietyRecord[]> => {
      const res = filter?.status
        ? await this.execQuery(
            "SELECT record_json FROM awp_societies WHERE status = $1 ORDER BY created_at DESC, id ASC",
            [filter.status]
          )
        : await this.execQuery(
            "SELECT record_json FROM awp_societies ORDER BY created_at DESC, id ASC"
          );
      return res.rows.map((row) => decodeJson<SocietyRecord>(row.record_json));
    },
    upsert: async (record: SocietyRecord): Promise<void> => {
      assertPathSegment(record.id, "society id");
      await this.execQuery(
        `INSERT INTO awp_societies (id, status, record_json, created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           record_json = EXCLUDED.record_json`,
        [record.id, record.status, JSON.stringify(record), record.createdAt]
      );
    },
    delete: async (id: string): Promise<boolean> => {
      const res = await this.execQuery("DELETE FROM awp_societies WHERE id = $1", [id]);
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly experiments: SocietyStore["experiments"] = {
    get: async (societyId: string, experimentId: string): Promise<ExperimentRecord | null> => {
      const res = await this.execQuery(
        "SELECT society_id, experiment_id, manifesto_id, started_at, ended_at, total_cycles, data_json FROM awp_experiments WHERE society_id = $1 AND experiment_id = $2",
        [societyId, experimentId]
      );
      return res.rows[0] ? this.rowToExperiment(res.rows[0]) : null;
    },
    list: async (societyId?: string): Promise<ExperimentRecord[]> => {
      const res = societyId
        ? await this.execQuery(
            "SELECT society_id, experiment_id, manifesto_id, started_at, ended_at, total_cycles, data_json FROM awp_experiments WHERE society_id = $1 ORDER BY started_at DESC, experiment_id ASC",
            [societyId]
          )
        : await this.execQuery(
            "SELECT society_id, experiment_id, manifesto_id, started_at, ended_at, total_cycles, data_json FROM awp_experiments ORDER BY started_at DESC, experiment_id ASC"
          );
      return res.rows.map((row) => this.rowToExperiment(row));
    },
    upsert: async (record: ExperimentRecord): Promise<void> => {
      assertPathSegment(record.societyId, "society id");
      assertPathSegment(record.experimentId, "experiment id");
      await this.execQuery(
        `INSERT INTO awp_experiments (society_id, experiment_id, manifesto_id, started_at, ended_at, total_cycles, data_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (society_id, experiment_id) DO UPDATE SET
           manifesto_id = EXCLUDED.manifesto_id,
           started_at = EXCLUDED.started_at,
           ended_at = EXCLUDED.ended_at,
           total_cycles = EXCLUDED.total_cycles,
           data_json = EXCLUDED.data_json`,
        [
          record.societyId,
          record.experimentId,
          record.manifestoId,
          record.startedAt,
          record.endedAt,
          record.totalCycles,
          JSON.stringify(record.data),
        ]
      );
    },
    delete: async (societyId: string, experimentId: string): Promise<boolean> => {
      const res = await this.execQuery(
        "DELETE FROM awp_experiments WHERE society_id = $1 AND experiment_id = $2",
        [societyId, experimentId]
      );
      return (res.rowCount ?? 0) > 0;
    },
  };

  readonly events: SocietyStore["events"] = {
    append: async (input: EventInput): Promise<EventRecord> => {
      const [record] = await this.events.appendBatch([input]);
      return record;
    },
    appendBatch: async (inputs: EventInput[]): Promise<EventRecord[]> => {
      if (inputs.length === 0) return [];
      return this.withTransaction(async (tx) => {
        const pgTx = tx as PostgresStore;
        // Serialize appenders until commit. The row lock below is not enough: a
        // waiting appender would lock the same, by then outdated, latest row.
        await pgTx.execQuery("SELECT pg_advisory_xact_lock($1)", [EVENT_APPEND_LOCK_KEY]);
        const latestRes = await pgTx.execQuery(
          "SELECT seq, event_hash FROM awp_events ORDER BY seq DESC LIMIT 1 FOR UPDATE"
        );
        const latestRow = latestRes.rows[0];
        let nextSeq = latestRow ? Number(latestRow.seq) + 1 : 1;
        let prevHash = latestRow ? String(latestRow.event_hash) : GENESIS_HASH;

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
          created.push({
            seq: nextSeq,
            timestamp,
            type: input.type,
            actorDid: input.actorDid,
            payload: input.payload,
            prevHash,
            eventHash,
          });
          prevHash = eventHash;
          nextSeq += 1;
        }

        // Bulk multi-row parameterized flush in chunks
        for (let i = 0; i < created.length; i += this.eventBatchChunkSize) {
          const chunk = created.slice(i, i + this.eventBatchChunkSize);
          const placeholders: string[] = [];
          const params: unknown[] = [];
          for (const rec of chunk) {
            const base = params.length;
            placeholders.push(
              `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`
            );
            params.push(
              rec.seq,
              rec.timestamp,
              rec.type,
              rec.actorDid,
              JSON.stringify(rec.payload),
              rec.prevHash,
              rec.eventHash
            );
          }
          await pgTx.execQuery(
            `INSERT INTO awp_events (seq, timestamp, type, actor_did, payload_json, prev_hash, event_hash)
             VALUES ${placeholders.join(", ")}`,
            params
          );
        }

        return created;
      });
    },
    list: async (filter?: EventFilter): Promise<EventRecord[]> => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.type) {
        params.push(filter.type);
        clauses.push(`type = $${params.length}`);
      }
      if (filter?.actorDid) {
        params.push(filter.actorDid);
        clauses.push(`actor_did = $${params.length}`);
      }
      if (filter?.fromSeq !== undefined) {
        params.push(filter.fromSeq);
        clauses.push(`seq >= $${params.length}`);
      }
      if (filter?.toSeq !== undefined) {
        params.push(filter.toSeq);
        clauses.push(`seq <= $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limitClause = filter?.limit ? `LIMIT ${Math.max(1, Math.floor(filter.limit))}` : "";
      const res = await this.execQuery(
        `SELECT seq, timestamp, type, actor_did, payload_json, prev_hash, event_hash FROM awp_events ${where} ORDER BY seq ASC ${limitClause}`,
        params
      );
      return res.rows.map((row) => this.rowToEvent(row));
    },
    latest: async (): Promise<EventRecord | null> => {
      const res = await this.execQuery(
        "SELECT seq, timestamp, type, actor_did, payload_json, prev_hash, event_hash FROM awp_events ORDER BY seq DESC LIMIT 1"
      );
      return res.rows[0] ? this.rowToEvent(res.rows[0]) : null;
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
      frontmatter: decodeJson<OrgRecord["frontmatter"]>(row.frontmatter_json),
      body: String(row.body),
      updatedAt: String(row.updated_at),
    };
    if (row.policy_json) {
      record.policy = decodeJson<Record<string, unknown>>(row.policy_json);
    }
    return record;
  }

  private rowToArtifact(row: SqlRow): ArtifactRecord {
    const meta = row.meta_json
      ? decodeJson<{ retractedReason?: string; envelope?: ArtifactRecord["envelope"] }>(
          row.meta_json
        )
      : {};
    const record: ArtifactRecord = {
      slug: String(row.slug),
      frontmatter: decodeJson<ArtifactRecord["frontmatter"]>(row.frontmatter_json),
      body: String(row.body),
      updatedAt: String(row.updated_at),
    };
    if (row.scope !== null && row.scope !== undefined) record.scope = String(row.scope);
    if (row.channel !== null && row.channel !== undefined) record.channel = String(row.channel);
    if (row.ttl_expires_at !== null && row.ttl_expires_at !== undefined) {
      record.ttlExpiresAt = String(row.ttl_expires_at);
    }
    if (row.retracted === true || Number(row.retracted) === 1) record.retracted = true;
    if (meta.retractedReason !== undefined) record.retractedReason = meta.retractedReason;
    if (meta.envelope !== undefined) record.envelope = meta.envelope;
    return record;
  }

  private rowToContract(row: SqlRow): ContractRecord {
    const record: ContractRecord = {
      slug: String(row.slug),
      frontmatter: decodeJson<ContractRecord["frontmatter"]>(row.frontmatter_json),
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
      frontmatter: decodeJson<ReputationRecord["frontmatter"]>(row.frontmatter_json),
      body: String(row.body),
      updatedAt: String(row.updated_at),
    };
    if (row.integrity_json) {
      const integrity = decodeJson<ReputationRecord["integrity"]>(row.integrity_json);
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
      data: decodeJson<Record<string, unknown>>(row.data_json),
    };
  }

  private rowToEvent(row: SqlRow): EventRecord {
    return {
      seq: Number(row.seq),
      timestamp: String(row.timestamp),
      type: String(row.type),
      actorDid: String(row.actor_did),
      payload: decodeJson<Record<string, unknown>>(row.payload_json),
      prevHash: String(row.prev_hash),
      eventHash: String(row.event_hash),
    };
  }
}
