import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  AWP_VERSION,
  CDP_VERSION,
  OGP_VERSION,
  RDP_VERSION,
  SMP_VERSION,
} from "@agent-workspace/core";
import { GENESIS_HASH } from "./event-hash.js";
import {
  PostgresStore,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from "./postgres-store.js";
import { SqliteStore } from "./sqlite-store.js";
import { ApprovalAlreadyDecidedError } from "./types.js";
import type {
  AgentRecord,
  ApprovalRecord,
  ArtifactRecord,
  ContractRecord,
  MessageRecord,
  OrgRecord,
  ProjectRecord,
  ProposalRecord,
  SocietyStore,
  SwarmRecord,
  TaskRecord,
} from "./types.js";

/**
 * In-memory PostgreSQL-compatible SQL adapter backed by Node 22 `node:sqlite`.
 * Executes real SQL statements, migrations, transactions, savepoints, and
 * parameterized bulk inserts so the full `SocietyStore` contract suite verifies
 * `PostgresStore` without requiring an external PostgreSQL daemon in CI.
 */
class InMemoryPgPool implements PgPoolLike {
  readonly db: DatabaseSync;
  readonly executedSql: string[] = [];

  /** Test hook invoked before each statement, to interleave a concurrent writer. */
  onQuery?: (sql: string) => void;

  constructor() {
    this.db = new DatabaseSync(":memory:");
  }

  private translateSql(sql: string): string {
    return sql
      .replace(/\bJSONB\b/gi, "TEXT")
      .replace(/\bBOOLEAN\b/gi, "INTEGER")
      .replace(/\bDEFAULT\s+FALSE\b/gi, "DEFAULT 0")
      .replace(/\bDEFAULT\s+TRUE\b/gi, "DEFAULT 1")
      .replace(/\bFALSE\b/g, "0")
      .replace(/\bTRUE\b/g, "1")
      .replace(/\s+FOR\s+UPDATE\b/gi, "");
  }

  private normalizeParam(v: unknown): SQLInputValue {
    if (v === undefined || v === null) return null;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "number" || typeof v === "string" || typeof v === "bigint") {
      return v;
    }
    return JSON.stringify(v);
  }

  private normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      if (k === "retracted") {
        out[k] = Boolean(v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  private execQuery<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): PgQueryResult<T> {
    this.onQuery?.(text.trim());
    this.executedSql.push(text.trim());
    const translated = this.translateSql(text).trim();

    // One SQLite connection needs no cross-connection append lock
    if (/pg_advisory_xact_lock/i.test(translated)) return { rows: [], rowCount: 0 };

    if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT)\b/i.test(translated)) {
      this.db.exec(translated);
      return { rows: [], rowCount: 0 };
    }

    if (!values || values.length === 0) {
      const statements = translated
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      if (statements.length > 1) {
        for (const stmt of statements) {
          this.db.exec(stmt);
        }
        return { rows: [], rowCount: 0 };
      }
    }

    // SQLite treats $1 as a named parameter. Bind by name to preserve repeated
    // and out-of-order placeholders across node:sqlite versions.
    const params = Object.fromEntries(
      (values ?? []).map((v, i) => ["$" + (i + 1), this.normalizeParam(v)])
    );
    const stmt = this.db.prepare(translated);

    if (/^SELECT\b/i.test(translated) || /\bRETURNING\b/i.test(translated)) {
      const rawRows = stmt.all(params) as Record<string, unknown>[];
      const rows = rawRows.map((r) => this.normalizeRow(r)) as unknown as T[];
      return { rows, rowCount: rows.length };
    }

    const res = stmt.run(params);
    return { rows: [], rowCount: Number(res.changes) };
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<PgQueryResult<T>> {
    return this.execQuery<T>(text, values);
  }

  async connect(): Promise<PgClientLike> {
    return {
      query: async <T extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        values?: unknown[]
      ) => this.execQuery<T>(text, values),
      release: () => {
        // No-op for single-connection in-memory database
      },
    };
  }

  async end(): Promise<void> {
    this.db.close();
  }
}

interface StoreHarness {
  store: SocietyStore;
  tamperEventPayload: (seq: number, tamperedPayloadJson: string) => void;
  tamperEventPrevHash: (seq: number, tamperedPrevHash: string) => void;
  cleanup: () => Promise<void>;
}

function makeOrg(slug: string, overrides?: Partial<OrgRecord["frontmatter"]>): OrgRecord {
  const now = "2026-06-01T00:00:00.000Z";
  return {
    slug,
    frontmatter: {
      awp: AWP_VERSION,
      ogp: OGP_VERSION,
      type: "organization",
      id: `org:${slug}`,
      name: slug,
      kind: "division",
      mission: `Mission for ${slug}`,
      status: "active",
      created: now,
      parent: null,
      children: [],
      accountableAgent: "did:awp:agent-a",
      humanOwner: "user:marc",
      members: [],
      capabilities: [],
      ...overrides,
    },
    body: `\n# ${slug}\n`,
    updatedAt: now,
  };
}

function makeArtifact(slug: string, overrides?: Partial<ArtifactRecord>): ArtifactRecord {
  const now = "2026-06-01T00:00:00.000Z";
  return {
    slug,
    frontmatter: {
      awp: AWP_VERSION,
      smp: SMP_VERSION,
      type: "knowledge-artifact",
      id: `artifact:${slug}`,
      title: `Artifact ${slug}`,
      authors: ["did:awp:agent-a"],
      version: 1,
      confidence: 0.85,
      tags: ["research"],
      created: now,
      lastModified: now,
      provenance: [
        {
          agent: "did:awp:agent-a",
          action: "created",
          timestamp: now,
          confidence: 0.85,
        },
      ],
    },
    body: `\n# Artifact ${slug}\n\nFindings.\n`,
    scope: "society",
    channel: "research",
    updatedAt: now,
    ...overrides,
  };
}

function makeContract(
  slug: string,
  status: ContractRecord["frontmatter"]["status"] = "active"
): ContractRecord {
  const now = "2026-06-01T00:00:00.000Z";
  return {
    slug,
    frontmatter: {
      awp: AWP_VERSION,
      rdp: RDP_VERSION,
      type: "delegation-contract",
      id: `contract:${slug}`,
      status,
      delegator: "did:awp:human-owner",
      delegate: "did:awp:agent-a",
      delegateSlug: "agent-a",
      created: now,
      task: {
        description: `Deliver ${slug}`,
      },
      evaluation: {
        criteria: { reliability: 0.5, "epistemic-hygiene": 0.5 },
        result: null,
      },
    },
    body: `\n# Contract ${slug}\n`,
    updatedAt: now,
  };
}

function runSocietyStoreContractSuite(
  backendName: string,
  createHarness: () => Promise<StoreHarness>
): void {
  describe(`SocietyStore contract [${backendName}]`, () => {
    it("persists manifest and workspace documents", async () => {
      const h = await createHarness();
      try {
        expect(await h.store.getManifest()).toBeNull();
        const manifest = {
          awp: AWP_VERSION,
          id: "did:awp:ws-01",
          name: "Test Workspace",
          created: "2026-06-01T00:00:00.000Z",
          agent: { did: "did:awp:alpha", identityFile: "IDENTITY.md" },
        };
        await h.store.setManifest(manifest);
        expect(await h.store.getManifest()).toEqual(manifest);

        await h.store.documents.upsert({
          key: "IDENTITY.md",
          docType: "identity",
          frontmatter: { awp: AWP_VERSION, type: "identity", name: "Alpha" },
          body: "\n# Alpha\n",
          updatedAt: "2026-06-01T00:00:00.000Z",
        });
        await h.store.documents.upsert({
          key: "memory/2026-06-01.md",
          docType: "memory-daily",
          frontmatter: { awp: AWP_VERSION, type: "memory-daily", date: "2026-06-01" },
          body: "\n- Bootstrapped society\n",
          updatedAt: "2026-06-01T01:00:00.000Z",
        });

        expect((await h.store.documents.get("IDENTITY.md"))?.body).toContain("# Alpha");
        expect(await h.store.documents.list("memory/")).toHaveLength(1);
        expect(await h.store.documents.delete("IDENTITY.md")).toBe(true);
        expect(await h.store.documents.get("IDENTITY.md")).toBeNull();
      } finally {
        await h.cleanup();
      }
    });

    it("manages OGP org hierarchy and enforces ancestor budget rollups atomically", async () => {
      const h = await createHarness();
      try {
        const root = makeOrg("root-org", {
          kind: "org",
          budget: {
            currency: "tokens",
            allocation: { tokens: 1000, toolCalls: 20 },
            consumption: { tokens: 100, toolCalls: 2 },
          },
        });
        const child = makeOrg("research-cell", {
          kind: "team",
          parent: "org:root-org",
          budget: {
            currency: "tokens",
            allocation: { tokens: 800, toolCalls: 15 },
            consumption: { tokens: 200, toolCalls: 3 },
          },
        });
        await h.store.orgs.upsert(root);
        await h.store.orgs.upsert(child);

        expect(await h.store.orgs.list({ parent: "org:root-org" })).toHaveLength(1);

        // Debit within both cell and parent ceiling -> allowed
        const okDebit = await h.store.orgs.debitBudget(
          "research-cell",
          { tokens: 500, toolCalls: 5 },
          { enforce: true }
        );
        expect(okDebit.allowed).toBe(true);
        expect(okDebit.exceededOrgs).toEqual([]);
        expect(okDebit.consumption.tokens).toBe(700);

        // Next debit pushes parent org:root-org over 1000 (100 + 700 + 250 = 1050) -> rejected when enforce=true
        const blocked = await h.store.orgs.debitBudget(
          "research-cell",
          { tokens: 250 },
          { enforce: true }
        );
        expect(blocked.allowed).toBe(false);
        expect(blocked.exceededOrgs.map((e) => e.orgId)).toContain("org:root-org");
        expect(blocked.consumption.tokens).toBe(700);

        // Confirm DB state was not mutated by rejected debit
        const reloaded = await h.store.orgs.get("research-cell");
        expect(reloaded?.frontmatter.budget?.consumption.tokens).toBe(700);
      } finally {
        await h.cleanup();
      }
    });

    it("manages agents, artifacts with provenance envelopes, and messages", async () => {
      const h = await createHarness();
      try {
        const agent: AgentRecord = {
          id: "agent-a",
          did: "did:awp:agent-a",
          name: "Agent A",
          role: "researcher",
          orgId: "org:research-cell",
          orgCell: "cell-research",
          humanOwner: "did:awp:human-owner",
          status: "active",
          seat: "contributor",
          immutableConstitution: true,
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
        };
        await h.store.agents.upsert(agent);
        expect((await h.store.agents.getByDid("did:awp:agent-a"))?.humanOwner).toBe(
          "did:awp:human-owner"
        );
        expect(await h.store.agents.list({ orgId: "org:research-cell" })).toHaveLength(1);
        await h.store.agents.updateStatus("agent-a", "quarantined", "Drift anomaly");
        expect((await h.store.agents.get("agent-a"))?.status).toBe("quarantined");

        const art = makeArtifact("policy-brief", {
          envelope: {
            originatorDid: "did:awp:agent-a",
            humanOwner: "did:awp:human-owner",
            delegationChain: ["did:awp:human-owner"],
            signature: "ed25519:sig-1",
            contentHash: "sha256:abc",
            trustTier: "org_peer",
            hopCount: 0,
            signedAt: "2026-06-01T00:00:00.000Z",
          },
        });
        await h.store.artifacts.upsert(art);
        const fetchedArt = await h.store.artifacts.get("policy-brief");
        expect(fetchedArt?.envelope?.trustTier).toBe("org_peer");
        expect(await h.store.artifacts.list({ tag: "research", channel: "research" })).toHaveLength(
          1
        );

        // Retracted artifacts hidden by default
        await h.store.artifacts.upsert({ ...art, retracted: true, retractedReason: "outdated" });
        expect(await h.store.artifacts.list()).toHaveLength(0);
        expect(await h.store.artifacts.list({ includeRetracted: true })).toHaveLength(1);

        // Messages + rate-limit window + TTL pruning
        const msg1: MessageRecord = {
          id: "msg-1",
          channel: "general",
          senderDid: "did:awp:agent-a",
          recipientDid: "did:awp:agent-b",
          contentType: "proposal",
          body: "Let's coordinate",
          hopCount: 1,
          maxHops: 4,
          originatorDid: "did:awp:agent-a",
          delegationChain: ["did:awp:human-owner"],
          trustTier: "org_peer",
          ttlExpiresAt: "2026-06-01T02:00:00.000Z",
          createdAt: "2026-06-01T01:00:00.000Z",
        };
        const msg2: MessageRecord = {
          ...msg1,
          id: "msg-2",
          ttlExpiresAt: "2026-06-02T00:00:00.000Z",
          createdAt: "2026-06-01T01:30:00.000Z",
        };
        await h.store.messages.append(msg1);
        await h.store.messages.append(msg2);
        expect(
          await h.store.messages.countRecentBySender("did:awp:agent-a", "2026-06-01T00:30:00.000Z")
        ).toBe(2);
        const pruned = await h.store.messages.pruneExpired("2026-06-01T03:00:00.000Z");
        expect(pruned).toBe(1);
        expect(await h.store.messages.list({ channel: "general" })).toHaveLength(1);
        expect(await h.store.messages.delete("msg-2")).toBe(true);
        expect(await h.store.messages.list({ channel: "general" })).toHaveLength(0);

        // Artifact TTL expiry pruning
        await h.store.artifacts.upsert(
          makeArtifact("expiring-art", { ttlExpiresAt: "2026-06-01T02:00:00.000Z" })
        );
        expect(await h.store.artifacts.pruneExpired("2026-06-01T03:00:00.000Z")).toBe(1);
        expect(await h.store.artifacts.get("expiring-art")).toBeNull();
      } finally {
        await h.cleanup();
      }
    });

    it("manages contracts, reputation signals, proposals, ballots, approvals, and CDP entities", async () => {
      const h = await createHarness();
      try {
        await h.store.contracts.upsert(makeContract("c1", "active"));
        await h.store.contracts.upsert(makeContract("c2", "evaluated"));
        expect(await h.store.contracts.list({ status: "active" })).toHaveLength(1);

        // Atomic reputation signal creation + incremental update
        const rep1 = await h.store.reputation.addSignal(
          "agent-a",
          {
            source: "did:awp:human-owner",
            dimension: "reliability",
            score: 0.9,
            timestamp: "2026-06-01T00:00:00.000Z",
            message: "Delivered cleanly",
          },
          {
            agentDid: "did:awp:agent-a",
            agentName: "Agent A",
            now: new Date("2026-06-01T00:00:00.000Z"),
            reportEvaluation: { referenceScore: 0.85 },
          }
        );
        expect(rep1.frontmatter.dimensions?.reliability?.score).toBe(0.9);
        expect(rep1.reporterIntegrity?.alpha).toBe(3);
        expect(rep1.reporterIntegrity?.falseReportCount).toBe(0);
        const rep2 = await h.store.reputation.addSignal(
          "agent-a",
          {
            source: "did:awp:human-owner",
            dimension: "domain-competence",
            domain: "governance",
            score: 0.85,
            timestamp: "2026-06-02T00:00:00.000Z",
          },
          { now: new Date("2026-06-02T00:00:00.000Z") }
        );
        expect(rep2.frontmatter.domainCompetence?.governance?.score).toBe(0.85);
        expect(rep2.frontmatter.signals).toHaveLength(2);

        // Proposals & ballots (one ballot per voter per proposal)
        const proposal: ProposalRecord = {
          id: "prop-1",
          kind: "artifact_retraction",
          title: "Adjudicate contested artifact",
          description: "Retract unverified claim in policy-brief",
          proposerDid: "did:awp:agent-a",
          targetRef: "artifact:policy-brief",
          evidenceRefs: ["event:1"],
          juryDids: ["did:awp:juror-1", "did:awp:juror-2", "did:awp:juror-3"],
          status: "open",
          quorum: 3,
          threshold: 0.67,
          dissentLogs: [],
          createdAt: "2026-06-01T00:00:00.000Z",
          expiresAt: "2026-06-08T00:00:00.000Z",
        };
        await h.store.proposals.upsert(proposal);
        await h.store.ballots.cast({
          id: "b-1",
          proposalId: "prop-1",
          voterDid: "did:awp:juror-1",
          choice: "approve",
          confidence: 0.9,
          rationale: "Evidence verified",
          castAt: "2026-06-01T00:10:00.000Z",
        });
        await expect(
          h.store.ballots.cast({
            id: "b-dup",
            proposalId: "prop-1",
            voterDid: "did:awp:juror-1",
            choice: "reject",
            castAt: "2026-06-01T00:11:00.000Z",
          })
        ).rejects.toThrow();
        expect(await h.store.ballots.listByProposal("prop-1")).toHaveLength(1);

        // HitL approvals
        const approval: ApprovalRecord = {
          id: "appr-1",
          actorDid: "did:awp:agent-a",
          orgId: "org:research-cell",
          capability: "org.spawn",
          toolName: "spawn_agent",
          toolArgs: { name: "SubAgent", orgCell: "org:research-cell" },
          irreversible: true,
          approver: "did:awp:human-owner",
          escalationPath: ["did:awp:human-owner"],
          reason: "Spawn action requires human approval",
          status: "pending",
          createdAt: "2026-06-01T00:00:00.000Z",
        };
        await h.store.approvals.create(approval);
        expect(await h.store.approvals.list({ status: "pending" })).toHaveLength(1);
        const decided = await h.store.approvals.decide("appr-1", {
          status: "approved",
          decisionBy: "did:awp:human-owner",
          decisionNote: "Approved for Q3 sprint",
          decidedAt: "2026-06-01T00:05:00.000Z",
        });
        expect(decided?.status).toBe("approved");
        expect(decided?.toolArgs).toEqual({ name: "SubAgent", orgCell: "org:research-cell" });
        await expect(
          h.store.approvals.decide("appr-1", { status: "denied", decisionBy: "did:awp:human-owner" })
        ).rejects.toBeInstanceOf(ApprovalAlreadyDecidedError);

        // An approved record is consumed exactly once; anything else is not consumable
        await h.store.approvals.create({ ...approval, id: "appr-2" });
        expect(
          await h.store.approvals.consume("appr-2", { consumedBy: "did:awp:agent-a" })
        ).toBeNull();
        expect(
          await h.store.approvals.consume("appr-missing", { consumedBy: "did:awp:agent-a" })
        ).toBeNull();
        const consumed = await h.store.approvals.consume("appr-1", {
          consumedBy: "did:awp:agent-a",
          consumedAt: "2026-06-01T00:06:00.000Z",
        });
        expect(consumed).toMatchObject({
          status: "consumed",
          decisionBy: "did:awp:human-owner",
          consumedBy: "did:awp:agent-a",
          consumedAt: "2026-06-01T00:06:00.000Z",
        });
        expect(await h.store.approvals.get("appr-1")).toEqual(consumed);
        expect(
          await h.store.approvals.consume("appr-1", { consumedBy: "did:awp:agent-a" })
        ).toBeNull();
        expect(await h.store.approvals.list({ status: "approved" })).toHaveLength(0);
        expect(await h.store.approvals.list({ status: "consumed" })).toHaveLength(1);
        // What names the use is kept when the consumer gives it, and absent when it does not
        expect(await h.store.approvals.get("appr-1")).not.toHaveProperty("consumedCall");
        await h.store.approvals.create({ ...approval, id: "appr-3" });
        await h.store.approvals.decide("appr-3", {
          status: "approved",
          decisionBy: "did:awp:human-owner",
        });
        const named = await h.store.approvals.consume("appr-3", {
          consumedBy: "did:awp:agent-a",
          consumedCall: "call-1",
        });
        expect(named).toMatchObject({ status: "consumed", consumedCall: "call-1" });
        expect(await h.store.approvals.get("appr-3")).toEqual(named);
        expect(
          await h.store.approvals.consume("appr-3", {
            consumedBy: "did:awp:agent-a",
            consumedCall: "call-2",
          })
        ).toBeNull();
        expect((await h.store.approvals.get("appr-3"))?.consumedCall).toBe("call-1");
        expect(await h.store.approvals.list({ status: "consumed" })).toHaveLength(2);

        // Projects, tasks, swarms, societies, experiments
        const project: ProjectRecord = {
          slug: "gov-v1",
          frontmatter: {
            awp: AWP_VERSION,
            cdp: CDP_VERSION,
            type: "project",
            id: "project:gov-v1",
            title: "Governance v1",
            status: "active",
            owner: "did:awp:human-owner",
            created: "2026-06-01T00:00:00.000Z",
            members: [],
            taskCount: 1,
            completedCount: 0,
          },
          body: "\n# Governance v1\n",
          updatedAt: "2026-06-01T00:00:00.000Z",
        };
        const task: TaskRecord = {
          projectSlug: "gov-v1",
          taskSlug: "build-store",
          frontmatter: {
            awp: AWP_VERSION,
            cdp: CDP_VERSION,
            type: "task",
            id: "task:gov-v1/build-store",
            projectId: "project:gov-v1",
            title: "Build SocietyStore",
            status: "in-progress",
            priority: "high",
            blockedBy: [],
            blocks: [],
            created: "2026-06-01T00:00:00.000Z",
          },
          body: "\n# Build SocietyStore\n",
          updatedAt: "2026-06-01T00:00:00.000Z",
        };
        const swarm: SwarmRecord = {
          slug: "alpha-swarm",
          frontmatter: {
            awp: AWP_VERSION,
            cdp: CDP_VERSION,
            type: "swarm",
            id: "swarm:alpha-swarm",
            name: "Alpha Swarm",
            goal: "Ship Phase 1",
            status: "active",
            created: "2026-06-01T00:00:00.000Z",
            roles: [],
          },
          body: "\n# Alpha Swarm\n",
          updatedAt: "2026-06-01T00:00:00.000Z",
        };
        await h.store.projects.upsert(project);
        await h.store.tasks.upsert(task);
        await h.store.swarms.upsert(swarm);
        await h.store.societies.upsert({
          id: "soc-alpha",
          path: "/tmp/soc-alpha",
          manifestoId: "manifesto-1",
          createdAt: "2026-06-01T00:00:00.000Z",
          status: "active",
          agents: [],
          currentCycle: 0,
        });
        await h.store.experiments.upsert({
          experimentId: "exp-1",
          societyId: "soc-alpha",
          manifestoId: "manifesto-1",
          startedAt: "2026-06-01T00:00:00.000Z",
          endedAt: "2026-06-01T01:00:00.000Z",
          totalCycles: 3,
          data: { experimentId: "exp-1", totalCycles: 3 },
        });

        expect(await h.store.projects.list()).toHaveLength(1);
        expect(await h.store.tasks.list("gov-v1", { status: "in-progress" })).toHaveLength(1);
        expect(await h.store.swarms.list()).toHaveLength(1);
        expect(await h.store.societies.list()).toHaveLength(1);
        expect(await h.store.experiments.list("soc-alpha")).toHaveLength(1);
      } finally {
        await h.cleanup();
      }
    });

    it("rolls back failed transactions cleanly and commits successful ones", async () => {
      const h = await createHarness();
      try {
        await h.store.withTransaction(async () => {
          await h.store.orgs.upsert(makeOrg("committed-org"));
        });
        expect(await h.store.orgs.get("committed-org")).not.toBeNull();

        await expect(
          h.store.withTransaction(async () => {
            await h.store.orgs.upsert(makeOrg("rolled-back-org"));
            throw new Error("Simulated failure");
          })
        ).rejects.toThrow("Simulated failure");

        expect(await h.store.orgs.get("rolled-back-org")).toBeNull();
      } finally {
        await h.cleanup();
      }
    });

    it("maintains an append-only SHA-256 hash-chained EventLog and detects tampering", async () => {
      const h = await createHarness();
      try {
        expect((await h.store.events.verifyChain()).valid).toBe(true);

        const e1 = await h.store.events.append({
          type: "society.initialized",
          actorDid: "did:awp:human-owner",
          payload: { version: 1, meta: { b: 2, a: 1 } },
          timestamp: "2026-06-01T00:00:00.000Z",
        });
        expect(e1.seq).toBe(1);
        expect(e1.prevHash).toBe(GENESIS_HASH);

        const batch = await h.store.events.appendBatch([
          {
            type: "artifact.created",
            actorDid: "did:awp:agent-a",
            payload: { slug: "policy-brief", confidence: 0.85 },
            timestamp: "2026-06-01T00:01:00.000Z",
          },
          {
            type: "budget.debited",
            actorDid: "did:awp:agent-a",
            payload: { org: "research-cell", tokens: 500 },
            timestamp: "2026-06-01T00:02:00.000Z",
          },
        ]);
        expect(batch.map((e) => e.seq)).toEqual([2, 3]);
        expect(batch[0].prevHash).toBe(e1.eventHash);
        expect(batch[1].prevHash).toBe(batch[0].eventHash);

        const validResult = await h.store.events.verifyChain();
        expect(validResult).toMatchObject({
          valid: true,
          checkedCount: 3,
          lastSeq: 3,
          lastHash: batch[1].eventHash,
        });

        expect(await h.store.events.list({ type: "artifact.created" })).toHaveLength(1);
        expect(await h.store.events.list({ fromSeq: 2 })).toHaveLength(2);

        // Tamper payload on event #2 -> verifyChain() MUST flag seq 2
        h.tamperEventPayload(2, JSON.stringify({ slug: "policy-brief", confidence: 0.99 }));
        const tamperedPayloadResult = await h.store.events.verifyChain();
        expect(tamperedPayloadResult.valid).toBe(false);
        expect(tamperedPayloadResult.firstBrokenSeq).toBe(2);

        // Restore payload and tamper prevHash on event #3 -> verifyChain() MUST flag seq 3
        h.tamperEventPayload(2, JSON.stringify({ slug: "policy-brief", confidence: 0.85 }));
        h.tamperEventPrevHash(3, "f".repeat(64));
        const tamperedLinkResult = await h.store.events.verifyChain();
        expect(tamperedLinkResult.valid).toBe(false);
        expect(tamperedLinkResult.firstBrokenSeq).toBe(3);
      } finally {
        await h.cleanup();
      }
    });

    it("rejects path-unsafe slugs, ids and document keys but keeps legacy single-segment names", async () => {
      const h = await createHarness();
      try {
        const now = "2026-06-01T00:00:00.000Z";
        const unsafeSlugs = [
          "../escape",
          "../../escape",
          "/abs/escape",
          "nested/slug",
          "back\\slash",
          "nul\0byte",
          "..",
          ".",
          "",
        ];
        const project = (slug: string): ProjectRecord => ({
          slug,
          frontmatter: {
            awp: AWP_VERSION,
            cdp: CDP_VERSION,
            type: "project",
            id: `project:${slug}`,
            title: "P",
            status: "active",
            owner: "did:awp:human-owner",
            created: now,
            members: [],
            taskCount: 0,
            completedCount: 0,
          },
          body: "\n# P\n",
          updatedAt: now,
        });
        const task = (projectSlug: string, taskSlug: string): TaskRecord => ({
          projectSlug,
          taskSlug,
          frontmatter: {
            awp: AWP_VERSION,
            cdp: CDP_VERSION,
            type: "task",
            id: `task:${projectSlug}/${taskSlug}`,
            projectId: `project:${projectSlug}`,
            title: "T",
            status: "pending",
            priority: "medium",
            blockedBy: [],
            blocks: [],
            created: now,
          },
          body: "\n# T\n",
          updatedAt: now,
        });
        const swarm = (slug: string): SwarmRecord => ({
          slug,
          frontmatter: {
            awp: AWP_VERSION,
            cdp: CDP_VERSION,
            type: "swarm",
            id: `swarm:${slug}`,
            name: "S",
            goal: "G",
            status: "active",
            created: now,
            roles: [],
          },
          body: "\n# S\n",
          updatedAt: now,
        });
        const signal = {
          source: "did:awp:human-owner",
          dimension: "reliability",
          score: 0.9,
          timestamp: now,
        };

        for (const bad of unsafeSlugs) {
          await expect(h.store.artifacts.upsert(makeArtifact(bad))).rejects.toThrow(/Invalid/);
          await expect(h.store.orgs.upsert(makeOrg(bad))).rejects.toThrow(/Invalid/);
          await expect(h.store.contracts.upsert(makeContract(bad))).rejects.toThrow(/Invalid/);
          await expect(h.store.projects.upsert(project(bad))).rejects.toThrow(/Invalid/);
          await expect(h.store.tasks.upsert(task("ok", bad))).rejects.toThrow(/Invalid/);
          await expect(h.store.tasks.upsert(task(bad, "ok"))).rejects.toThrow(/Invalid/);
          await expect(h.store.swarms.upsert(swarm(bad))).rejects.toThrow(/Invalid/);
          await expect(
            h.store.reputation.addSignal(bad, signal, {
              agentDid: "did:awp:agent-x",
              agentName: "X",
            })
          ).rejects.toThrow(/Invalid/);
        }

        for (const bad of ["../escape", "a/b", "back\\slash", "..", ".", ""]) {
          await expect(
            h.store.societies.upsert({
              id: bad,
              path: "/tmp/soc",
              manifestoId: "m",
              createdAt: now,
              status: "active",
              agents: [],
              currentCycle: 0,
            })
          ).rejects.toThrow(/Invalid/);
          await expect(
            h.store.experiments.upsert({
              experimentId: bad,
              societyId: "soc-alpha",
              manifestoId: "m",
              startedAt: now,
              endedAt: now,
              totalCycles: 0,
              data: {},
            })
          ).rejects.toThrow(/Invalid/);
          await expect(
            h.store.experiments.upsert({
              experimentId: "exp-1",
              societyId: bad,
              manifestoId: "m",
              startedAt: now,
              endedAt: now,
              totalCycles: 0,
              data: {},
            })
          ).rejects.toThrow(/Invalid/);
        }

        for (const badKey of [
          "../IDENTITY.md",
          "memory/../../escape.md",
          "memory/../IDENTITY.md",
          "/etc/escape.md",
          "memory//2026-06-01.md",
          "memory/./2026-06-01.md",
          "memory\\..\\escape.md",
          "",
        ]) {
          await expect(
            h.store.documents.upsert({
              key: badKey,
              docType: "memory-daily",
              frontmatter: {},
              body: "x",
              updatedAt: now,
            })
          ).rejects.toThrow(/Invalid/);
        }

        expect(await h.store.artifacts.list({ includeRetracted: true })).toEqual([]);
        expect(await h.store.orgs.list()).toEqual([]);
        expect(await h.store.contracts.list()).toEqual([]);
        expect(await h.store.projects.list()).toEqual([]);
        expect(await h.store.tasks.list()).toEqual([]);
        expect(await h.store.swarms.list()).toEqual([]);
        expect(await h.store.reputation.list()).toEqual([]);
        expect(await h.store.societies.list()).toEqual([]);
        expect(await h.store.experiments.list()).toEqual([]);
        expect(await h.store.documents.list()).toEqual([]);

        // Reads with a traversal slug stay a plain "not found"
        expect(await h.store.artifacts.get("../IDENTITY")).toBeNull();
        expect(await h.store.documents.get("memory/../IDENTITY.md")).toBeNull();

        // Schema slugs and legacy names that are a single safe path segment both keep working:
        // the store only guarantees containment, the strict pattern applies where names are created.
        for (const good of [
          "a",
          "0",
          "llm-context-research",
          "trailing-",
          "x".repeat(150),
          "Legacy_Art",
          "My Notes",
          "dot.ted",
          "-leading-hyphen",
        ]) {
          await h.store.artifacts.upsert(makeArtifact(good));
          expect((await h.store.artifacts.get(good))?.slug).toBe(good);
        }
        for (const goodKey of [
          "IDENTITY.md",
          "memory/2026-06-01.md",
          "checkpoints/exp-1/cycle-2/task-contract:abc.json",
        ]) {
          await h.store.documents.upsert({
            key: goodKey,
            docType: "document",
            frontmatter: {},
            body: "x",
            updatedAt: now,
          });
          expect((await h.store.documents.get(goodKey))?.key).toBe(goodKey);
        }
      } finally {
        await h.cleanup();
      }
    });
  });
}

// 1. SqliteStore (in-memory)
runSocietyStoreContractSuite("SqliteStore :memory:", async () => {
  const store = new SqliteStore({ path: ":memory:" });
  await store.initialize();
  return {
    store,
    tamperEventPayload: (seq, json) => {
      store
        .getRawDatabase()
        .prepare("UPDATE awp_events SET payload_json = ? WHERE seq = ?")
        .run(json, seq);
    },
    tamperEventPrevHash: (seq, hash) => {
      store
        .getRawDatabase()
        .prepare("UPDATE awp_events SET prev_hash = ? WHERE seq = ?")
        .run(hash, seq);
    },
    cleanup: async () => {
      await store.close();
    },
  };
});

// 2. SqliteStore (file-backed WAL mode)
runSocietyStoreContractSuite("SqliteStore WAL file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "awp-sqlite-wal-"));
  const dbPath = join(dir, "society.db");
  const store = new SqliteStore({ path: dbPath });
  await store.initialize();
  const journalModeRow = store
    .getRawDatabase()
    .prepare("PRAGMA journal_mode")
    .get() as { journal_mode: string };
  expect(journalModeRow.journal_mode.toLowerCase()).toBe("wal");
  return {
    store,
    tamperEventPayload: (seq, json) => {
      store
        .getRawDatabase()
        .prepare("UPDATE awp_events SET payload_json = ? WHERE seq = ?")
        .run(json, seq);
    },
    tamperEventPrevHash: (seq, hash) => {
      store
        .getRawDatabase()
        .prepare("UPDATE awp_events SET prev_hash = ? WHERE seq = ?")
        .run(hash, seq);
    },
    cleanup: async () => {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
});

// 3. PostgresStore (verified with real SQL & transaction execution via InMemoryPgPool)
runSocietyStoreContractSuite("PostgresStore (pg SQL + tx)", async () => {
  const pool = new InMemoryPgPool();
  const store = new PostgresStore({ pool, eventBatchChunkSize: 2 });
  await store.initialize();
  return {
    store,
    tamperEventPayload: (seq, json) => {
      pool.db.prepare("UPDATE awp_events SET payload_json = ? WHERE seq = ?").run(json, seq);
    },
    tamperEventPrevHash: (seq, hash) => {
      pool.db.prepare("UPDATE awp_events SET prev_hash = ? WHERE seq = ?").run(hash, seq);
    },
    cleanup: async () => {
      await store.close();
    },
  };
});

describe("SqliteStore approval consumption under concurrency", () => {
  it("lets exactly one of many concurrent consumers use an approved record", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      await store.approvals.create({
        id: "appr-race",
        actorDid: "did:awp:agent-a",
        capability: "payments.wire",
        toolName: "wire_money",
        toolArgs: { amount: 100 },
        irreversible: true,
        approver: "did:awp:human-owner",
        escalationPath: ["did:awp:human-owner"],
        status: "pending",
        createdAt: "2026-06-01T00:00:00.000Z",
      });
      await store.approvals.decide("appr-race", {
        status: "approved",
        decisionBy: "did:awp:human-owner",
      });

      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          store.approvals.consume("appr-race", { consumedBy: "did:awp:agent-a" })
        )
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await store.approvals.get("appr-race"))?.status).toBe("consumed");
    } finally {
      await store.close();
    }
  });
});

describe("approval decisions that lose a race", () => {
  const pending: ApprovalRecord = {
    id: "appr-late",
    actorDid: "did:awp:agent-a",
    capability: "payments.wire",
    toolName: "wire_money",
    toolArgs: { amount: 100 },
    irreversible: true,
    approver: "did:awp:human-owner",
    escalationPath: ["did:awp:human-owner"],
    status: "pending",
    createdAt: "2026-06-01T00:00:00.000Z",
  };
  const consumedJson = JSON.stringify({
    ...pending,
    status: "consumed",
    decisionBy: "did:awp:human-owner",
    consumedBy: "did:awp:agent-a",
  });
  const late = { status: "approved", decisionBy: "did:awp:human-owner" } as const;

  it("SqliteStore: a decision based on a stale pending read cannot overwrite a consumed record", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      await store.approvals.create(pending);
      await store.approvals.decide(pending.id, late);
      await store.approvals.consume(pending.id, { consumedBy: "did:awp:agent-a" });
      const realGet = store.approvals.get;
      let staleReads = 1;
      store.approvals.get = async (id) => (staleReads-- > 0 ? pending : realGet(id));
      await expect(store.approvals.decide(pending.id, late)).rejects.toThrow(/already consumed/);
      await expect(store.approvals.decide(pending.id, late)).rejects.toBeInstanceOf(
        ApprovalAlreadyDecidedError
      );
      expect(await realGet(pending.id)).toMatchObject({
        status: "consumed",
        consumedBy: "did:awp:agent-a",
      });
      expect(await store.approvals.list({ status: "approved" })).toHaveLength(0);
    } finally {
      await store.close();
    }
  });

  it("PostgresStore: a decision whose record was consumed after its read cannot overwrite it", async () => {
    const pool = new InMemoryPgPool();
    const store = new PostgresStore({ pool });
    await store.initialize();
    try {
      await store.approvals.create(pending);
      // Another writer approves and consumes between this decision's read and its UPDATE
      pool.onQuery = (sql) => {
        if (!sql.startsWith("UPDATE awp_approvals")) return;
        pool.onQuery = undefined;
        pool.db
          .prepare("UPDATE awp_approvals SET status = 'consumed', record_json = ? WHERE id = ?")
          .run(consumedJson, pending.id);
      };
      // The single-connection adapter rolls the other writer back with the decision, so
      // only the refusal is checked here; postgres.integration.test.ts checks the record.
      await expect(store.approvals.decide(pending.id, late)).rejects.toThrow(/already consumed/);
    } finally {
      await store.close();
    }
  });
});

describe("PostgresStore-specific SQL & batch flush guarantees", () => {
  it("uses FOR UPDATE locks and chunked multi-row bulk INSERTs for event flush", async () => {
    const pool = new InMemoryPgPool();
    const store = new PostgresStore({ pool, eventBatchChunkSize: 2 });
    await store.initialize();
    try {
      const appended = await store.events.appendBatch([
        { type: "e.1", actorDid: "did:awp:a", payload: { n: 1 }, timestamp: "2026-06-01T00:00:01.000Z" },
        { type: "e.2", actorDid: "did:awp:a", payload: { n: 2 }, timestamp: "2026-06-01T00:00:02.000Z" },
        { type: "e.3", actorDid: "did:awp:a", payload: { n: 3 }, timestamp: "2026-06-01T00:00:03.000Z" },
      ]);
      expect(appended).toHaveLength(3);
      expect((await store.events.verifyChain()).valid).toBe(true);

      const lockQuery = pool.executedSql.find((s) => /FOR UPDATE/i.test(s));
      expect(lockQuery).toBeDefined();

      // Chunk size 2 over 3 events -> 2 bulk INSERT statements
      const bulkInserts = pool.executedSql.filter((s) => s.startsWith("INSERT INTO awp_events"));
      expect(bulkInserts).toHaveLength(2);
    } finally {
      await store.close();
    }
  });
});
