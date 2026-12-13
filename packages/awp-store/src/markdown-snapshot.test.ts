import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AWP_VERSION,
  CDP_VERSION,
  OGP_VERSION,
  RDP_VERSION,
  SMP_VERSION,
} from "@agent-workspace/core";
import { MarkdownSnapshotIO } from "./markdown-snapshot.js";
import { SqliteStore } from "./sqlite-store.js";
import { withWorkspaceStore } from "./workspace-session.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("MarkdownSnapshotIO lossless round-trip", () => {
  it("exports every SocietyStore collection and re-imports it identically", async () => {
    const dir = await makeTempDir("awp-snapshot-rt-");
    const io = new MarkdownSnapshotIO();
    const source = new SqliteStore({ path: ":memory:" });
    const target = new SqliteStore({ path: ":memory:" });

    await source.initialize();
    await target.initialize();

    try {
      const now = "2026-06-01T12:00:00.000Z";

      await source.setManifest({
        awp: AWP_VERSION,
        id: "did:awp:society-01",
        name: "Governance Society",
        created: now,
        agent: { did: "did:awp:agent-steward", identityFile: "IDENTITY.md" },
      });

      await source.documents.upsert({
        key: "IDENTITY.md",
        docType: "identity",
        frontmatter: { awp: AWP_VERSION, type: "identity", name: "Steward" },
        body: "\n# Steward\n\nPrimary governance steward.\n",
        updatedAt: now,
      });
      await source.documents.upsert({
        key: "memory/2026-06-01.md",
        docType: "memory-daily",
        frontmatter: { awp: AWP_VERSION, type: "memory-daily", date: "2026-06-01" },
        body: "\n- Completed Phase 1 schema verification.\n",
        updatedAt: now,
      });

      await source.orgs.upsert({
        slug: "governance-root",
        frontmatter: {
          awp: AWP_VERSION,
          ogp: OGP_VERSION,
          type: "organization",
          id: "org:governance-root",
          name: "Governance Root",
          kind: "org",
          mission: "Oversee autonomous societies",
          status: "active",
          created: now,
          parent: null,
          children: [],
          accountableAgent: "did:awp:agent-steward",
          humanOwner: "user:marc",
          members: [],
          capabilities: [],
          budget: {
            currency: "tokens",
            allocation: { tokens: 50000, toolCalls: 200 },
            consumption: { tokens: 1200, toolCalls: 4 },
          },
        },
        body: "\n# Governance Root\n",
        policy: { maxSpawnDepth: 3, requireApprovalFor: ["spawn_agent"] },
        updatedAt: now,
      });

      await source.agents.upsert({
        id: "steward",
        did: "did:awp:agent-steward",
        name: "Steward",
        role: "steward",
        orgId: "org:governance-root",
        orgCell: "cell-governance",
        humanOwner: "did:awp:human-marc",
        status: "active",
        seat: "accountable",
        immutableConstitution: true,
        createdAt: now,
        updatedAt: now,
      });

      await source.artifacts.upsert({
        slug: "audit-findings",
        frontmatter: {
          awp: AWP_VERSION,
          smp: SMP_VERSION,
          type: "knowledge-artifact",
          id: "artifact:audit-findings",
          title: "Audit Findings",
          authors: ["did:awp:agent-steward"],
          version: 2,
          confidence: 0.91,
          tags: ["governance", "audit"],
          created: now,
          lastModified: now,
          provenance: [
            {
              agent: "did:awp:agent-steward",
              action: "created",
              timestamp: now,
              confidence: 0.91,
            },
          ],
        },
        body: "\n# Audit Findings\n\nAll checks verified.\n",
        scope: "society",
        channel: "governance",
        envelope: {
          originatorDid: "did:awp:agent-steward",
          humanOwner: "did:awp:human-marc",
          delegationChain: ["did:awp:human-marc"],
          signature: "ed25519:deadbeef",
          contentHash: "sha256:cafebabe",
          trustTier: "org_peer",
          hopCount: 0,
          signedAt: now,
        },
        updatedAt: now,
      });

      await source.messages.append({
        id: "msg-001",
        channel: "governance",
        senderDid: "did:awp:agent-steward",
        recipientDid: "did:awp:agent-auditor",
        contentType: "proposal",
        body: "Please verify audit-findings.",
        hopCount: 1,
        maxHops: 3,
        originatorDid: "did:awp:agent-steward",
        delegationChain: ["did:awp:human-marc"],
        trustTier: "org_peer",
        createdAt: now,
      });

      await source.contracts.upsert({
        slug: "verify-audit",
        frontmatter: {
          awp: AWP_VERSION,
          rdp: RDP_VERSION,
          type: "delegation-contract",
          id: "contract:verify-audit",
          status: "active",
          delegator: "did:awp:human-marc",
          delegate: "did:awp:agent-steward",
          delegateSlug: "steward",
          created: now,
          task: { description: "Audit governance policies" },
          evaluation: { criteria: { reliability: 0.5, "epistemic-hygiene": 0.5 }, result: null },
        },
        body: "\n# Verify Audit\n",
        societyId: "soc-gov",
        updatedAt: now,
      });

      await source.reputation.upsert({
        slug: "steward",
        frontmatter: {
          awp: AWP_VERSION,
          rdp: RDP_VERSION,
          type: "reputation-profile",
          id: "reputation:steward",
          agentDid: "did:awp:agent-steward",
          agentName: "Steward",
          lastUpdated: now,
          dimensions: {
            reliability: { score: 0.92, confidence: 0.6, sampleSize: 4, lastSignal: now },
          },
          signals: [
            {
              source: "did:awp:human-marc",
              dimension: "reliability",
              score: 0.92,
              timestamp: now,
            },
          ],
        },
        body: "\n# Steward — Reputation Profile\n",
        integrity: {
          alpha: 5,
          beta: 1,
          falseReportCount: 0,
          totalReports: 4,
          score: 5 / 6,
          lastUpdated: now,
        },
        updatedAt: now,
      });

      await source.proposals.upsert({
        id: "prop-001",
        kind: "rule_patch",
        title: "Raise quorum to 5",
        description: "Increase jury quorum for capture resistance",
        proposerDid: "did:awp:agent-steward",
        evidenceRefs: ["event:1"],
        juryDids: ["did:awp:agent-steward", "did:awp:agent-critic"],
        status: "open",
        quorum: 5,
        threshold: 0.6,
        dissentLogs: [
          {
            jurorDid: "did:awp:agent-critic",
            rationale: "May slow urgent responses",
            timestamp: now,
          },
        ],
        createdAt: now,
        expiresAt: "2026-06-08T12:00:00.000Z",
      });

      await source.ballots.cast({
        id: "ballot-001",
        proposalId: "prop-001",
        voterDid: "did:awp:agent-steward",
        choice: "approve",
        confidence: 0.95,
        rationale: "Improves capture resistance",
        castAt: now,
      });

      await source.approvals.create({
        id: "appr-001",
        actorDid: "did:awp:agent-steward",
        orgId: "org:governance-root",
        capability: "org.spawn",
        toolName: "spawn_agent",
        toolArgs: { name: "Auditor" },
        irreversible: true,
        approver: "did:awp:human-marc",
        escalationPath: ["did:awp:human-marc"],
        reason: "Requires human approval",
        status: "pending",
        createdAt: now,
      });

      await source.projects.upsert({
        slug: "substrate",
        frontmatter: {
          awp: AWP_VERSION,
          cdp: CDP_VERSION,
          type: "project",
          id: "project:substrate",
          title: "Governance Substrate",
          status: "active",
          owner: "did:awp:human-marc",
          created: now,
          members: [],
          taskCount: 1,
          completedCount: 0,
        },
        body: "\n# Governance Substrate\n",
        updatedAt: now,
      });

      await source.tasks.upsert({
        projectSlug: "substrate",
        taskSlug: "phase-1",
        frontmatter: {
          awp: AWP_VERSION,
          cdp: CDP_VERSION,
          type: "task",
          id: "task:substrate/phase-1",
          projectId: "project:substrate",
          title: "Phase 1 Unified Store",
          status: "in-progress",
          priority: "high",
          blockedBy: [],
          blocks: [],
          created: now,
        },
        body: "\n# Phase 1\n",
        updatedAt: now,
      });

      await source.swarms.upsert({
        slug: "audit-swarm",
        frontmatter: {
          awp: AWP_VERSION,
          cdp: CDP_VERSION,
          type: "swarm",
          id: "swarm:audit-swarm",
          name: "Audit Swarm",
          goal: "Verify compliance",
          status: "active",
          created: now,
          roles: [],
        },
        body: "\n# Audit Swarm\n",
        updatedAt: now,
      });

      await source.societies.upsert({
        id: "soc-gov",
        path: join(dir, "societies", "soc-gov"),
        manifestoId: "gov-01",
        createdAt: now,
        status: "active",
        agents: ["steward"],
        currentCycle: 2,
      });

      await source.experiments.upsert({
        experimentId: "exp-gov-01",
        societyId: "soc-gov",
        manifestoId: "gov-01",
        startedAt: now,
        endedAt: now,
        totalCycles: 2,
        data: {
          experimentId: "exp-gov-01",
          societyId: "soc-gov",
          manifestoId: "gov-01",
          totalCycles: 2,
        },
      });

      await source.events.appendBatch([
        { type: "society.boot", actorDid: "did:awp:human-marc", payload: { ok: true }, timestamp: now },
        { type: "artifact.write", actorDid: "did:awp:agent-steward", payload: { slug: "audit-findings" }, timestamp: now },
      ]);

      // Export -> Import
      const exported = await io.exportMarkdown(source, dir);
      expect(exported.manifest).toBe(true);
      expect(exported.artifacts).toBe(1);
      expect(exported.events).toBe(2);

      // Verify canonical Markdown file on disk
      const artRaw = await readFile(join(dir, "artifacts", "audit-findings.md"), "utf-8");
      expect(artRaw).toContain("type: knowledge-artifact");
      expect(artRaw).toContain("Audit Findings");

      const imported = await io.importMarkdown(dir, target);
      expect(imported).toEqual(exported);

      // Deep equality across every entity collection
      expect(await target.getManifest()).toEqual(await source.getManifest());
      expect((await target.documents.get("IDENTITY.md"))?.frontmatter).toEqual(
        (await source.documents.get("IDENTITY.md"))?.frontmatter
      );
      expect((await target.orgs.get("governance-root"))?.policy).toEqual({
        maxSpawnDepth: 3,
        requireApprovalFor: ["spawn_agent"],
      });
      expect(await target.agents.list()).toEqual(await source.agents.list());
      expect((await target.artifacts.get("audit-findings"))?.envelope).toEqual(
        (await source.artifacts.get("audit-findings"))?.envelope
      );
      expect(await target.messages.list()).toEqual(await source.messages.list());
      expect((await target.contracts.get("verify-audit"))?.societyId).toBe("soc-gov");
      expect((await target.reputation.get("steward"))?.integrity).toEqual(
        (await source.reputation.get("steward"))?.integrity
      );
      expect(await target.proposals.list()).toEqual(await source.proposals.list());
      expect(await target.ballots.listByProposal("prop-001")).toEqual(
        await source.ballots.listByProposal("prop-001")
      );
      expect(await target.approvals.list()).toEqual(await source.approvals.list());
      expect(await target.projects.list()).toHaveLength(1);
      expect(await target.tasks.list("substrate")).toHaveLength(1);
      expect(await target.swarms.list()).toHaveLength(1);
      expect(await target.societies.list()).toHaveLength(1);
      expect(await target.experiments.list("soc-gov")).toHaveLength(1);

      // Hash-chained EventLog preserved with identical SHA-256 hashes!
      const srcEvents = await source.events.list();
      const dstEvents = await target.events.list();
      expect(dstEvents).toEqual(srcEvents);
      expect(await target.events.verifyChain()).toMatchObject({
        valid: true,
        checkedCount: 2,
        lastSeq: 2,
      });
    } finally {
      await source.close();
      await target.close();
    }
  });

  it("rejects tampered events.jsonl during Markdown import", async () => {
    const dir = await makeTempDir("awp-snapshot-tamper-");
    const io = new MarkdownSnapshotIO();
    const source = new SqliteStore({ path: ":memory:" });
    const target = new SqliteStore({ path: ":memory:" });
    await source.initialize();
    await target.initialize();

    try {
      await source.events.append({
        type: "policy.decision",
        actorDid: "did:awp:policy",
        payload: { allowed: false },
        timestamp: "2026-06-01T00:00:00.000Z",
      });
      await io.exportMarkdown(source, dir);

      const eventsPath = join(dir, ".awp", "store", "events.jsonl");
      const original = await readFile(eventsPath, "utf-8");
      await writeFile(eventsPath, original.replace('"allowed":false', '"allowed":true'), "utf-8");

      await expect(io.importMarkdown(dir, target)).rejects.toThrow(
        /EventLog integrity check failed/
      );
    } finally {
      await source.close();
      await target.close();
    }
  });

  it("supports workspace-scoped mutations via withWorkspaceStore", async () => {
    const dir = await makeTempDir("awp-ws-session-");
    const now = "2026-06-01T00:00:00.000Z";

    await withWorkspaceStore(
      dir,
      async (store) => {
        await store.artifacts.upsert({
          slug: "session-note",
          frontmatter: {
            awp: AWP_VERSION,
            smp: SMP_VERSION,
            type: "knowledge-artifact",
            id: "artifact:session-note",
            title: "Session Note",
            authors: ["did:awp:agent-a"],
            version: 1,
            created: now,
            lastModified: now,
            provenance: [],
          },
          body: "\n# Session Note\n\nPersisted atomically.\n",
          updatedAt: now,
        });
      },
      { mutate: true, sections: ["artifacts"], ignoreEnvStore: true }
    );

    const readBack = await withWorkspaceStore(
      dir,
      async (store) => store.artifacts.get("session-note"),
      { sections: ["artifacts"], ignoreEnvStore: true }
    );
    expect(readBack?.frontmatter.title).toBe("Session Note");
    expect(readBack?.body).toContain("Persisted atomically.");
  });
});
