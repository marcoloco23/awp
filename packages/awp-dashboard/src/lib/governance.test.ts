// @vitest-environment node

/**
 * Tests for live `SocietyStore` read view and HitL approval triage in `awp-dashboard`.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { ApprovalDecisionError, PolicyEngine } from "@agent-workspace/agent";
import { SqliteStore, withWorkspaceStore, type ApprovalRecord } from "@agent-workspace/store";
import { createGovernancePolicy } from "@agent-workspace/utils";
import {
  decideLiveApproval,
  getDashboardStoreMode,
  interruptedCommitNotice,
  readLiveApprovals,
  readLiveGovernanceOverview,
} from "./governance";

describe("Dashboard live SocietyStore & HitL approval triage", () => {
  const originalStoreUrl = process.env.AWP_STORE_URL;
  const originalWorkspace = process.env.AWP_WORKSPACE;

  afterEach(() => {
    if (originalStoreUrl === undefined) delete process.env.AWP_STORE_URL;
    else process.env.AWP_STORE_URL = originalStoreUrl;
    if (originalWorkspace === undefined) delete process.env.AWP_WORKSPACE;
    else process.env.AWP_WORKSPACE = originalWorkspace;
  });

  it("notes an interrupted commit of the workspace files in one line, and nothing otherwise", async () => {
    const dir = await mkdtemp(join(tmpdir(), "awp-dashboard-commit-"));
    try {
      delete process.env.AWP_STORE_URL;
      process.env.AWP_WORKSPACE = dir;
      expect(await interruptedCommitNotice()).toBeNull();
      expect(await interruptedCommitNotice({ root: dir, ignoreEnvStore: true })).toBeNull();
      await mkdir(join(dir, ".awp", "store"), { recursive: true });
      await writeFile(join(dir, ".awp", "store", "commit.json"), "{}\n");
      const notice = await interruptedCommitNotice();
      expect(notice).toMatch(/interrupted commit.*\.awp\/store\/commit\.json/);
      expect(notice).not.toContain("\n");
      expect(await interruptedCommitNotice({ root: dir, ignoreEnvStore: true })).toBe(notice);
      // A live store does not read the workspace files
      process.env.AWP_STORE_URL = "sqlite://:memory:";
      expect(await interruptedCommitNotice()).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports workspace-files mode when AWP_STORE_URL is unset and live-store mode when configured", () => {
    delete process.env.AWP_STORE_URL;
    expect(getDashboardStoreMode().mode).toBe("workspace-files");

    process.env.AWP_STORE_URL = "sqlite:///tmp/awp-live.db";
    expect(getDashboardStoreMode().mode).toBe("live-store");
    expect(getDashboardStoreMode().storeUrlConfigured).toBe(true);
  });

  it("reads live agents, hash-chained EventLog, and triages pending HitL approvals cleanly", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    const now = new Date().toISOString();

    try {
      const policy = createGovernancePolicy({
        mode: "enforced",
        approvals: {
          autoEscalateIrreversible: true,
          highBlastRadiusTools: ["deploy_production"],
        },
      });
      const engine = new PolicyEngine({ store, policy });

      await store.agents.upsert({
        id: "worker-1",
        did: "did:awp:worker-1",
        name: "Worker 1",
        status: "active",
        createdAt: now,
        updatedAt: now,
      });

      const decision = await engine.evaluateActionApproval({
        actorDid: "did:awp:worker-1",
        toolName: "deploy_production",
        toolArgs: { region: "eu-central-1", irreversible: true },
        irreversible: true,
      });
      expect(decision.outcome).toBe("require_approval");
      expect(decision.approval?.id).toBeDefined();

      const before = await readLiveGovernanceOverview(store);
      expect(before.agents.active).toBe(1);
      expect(before.approvals.pending).toBe(1);
      expect(before.events.chainValid).toBe(true);

      const pending = await readLiveApprovals("pending", store);
      expect(pending).toHaveLength(1);

      const decided = await decideLiveApproval(
        {
          approvalId: decision.approval!.id,
          status: "approved",
          decisionBy: "user:owner",
          decisionNote: "Verified rollback plan",
        },
        store
      );
      expect(decided?.status).toBe("approved");
      expect(decided?.decisionBy).toBe("user:owner");
      expect(decided?.decidedVia).toBe("dashboard");

      const after = await readLiveGovernanceOverview(store);
      expect(after.approvals.pending).toBe(0);
      expect(after.approvals.approved).toBe(1);
      expect(after.events.chainValid).toBe(true);
      expect(after.events.recent.find((e) => e.type === "APPROVAL_DECIDED")?.payload).toMatchObject(
        { decidedVia: "dashboard" }
      );
    } finally {
      await store.close();
    }
  });

  it("decides on behalf of a non-requester approver and refuses requests routed only to the requester", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      const base: ApprovalRecord = {
        id: "approval:escalated",
        status: "pending",
        actorDid: "did:awp:worker-1",
        capability: "deploy_production",
        toolName: "deploy_production",
        toolArgs: {},
        irreversible: false,
        approver: "did:awp:worker-1",
        escalationPath: ["did:awp:worker-1", "user:team-lead"],
        createdAt: new Date().toISOString(),
      };
      await store.approvals.create(base);
      await store.approvals.create({
        ...base,
        id: "approval:self-only",
        escalationPath: ["did:awp:worker-1"],
      });

      // Without an explicit decider the dashboard picks one the engine accepts
      const decided = await decideLiveApproval(
        { approvalId: "approval:escalated", status: "approved" },
        store
      );
      expect(decided).toMatchObject({
        status: "approved",
        decisionBy: "user:team-lead",
        decidedVia: "dashboard",
      });

      await expect(
        decideLiveApproval({ approvalId: "approval:self-only", status: "approved" }, store)
      ).rejects.toThrow(ApprovalDecisionError);
      await expect(
        decideLiveApproval({ approvalId: "approval:self-only", status: "approved" }, store)
      ).rejects.toThrow(/routed only to the requesting agent/);
      expect((await store.approvals.get("approval:self-only"))?.status).toBe("pending");
      expect(
        await decideLiveApproval({ approvalId: "approval:missing", status: "approved" }, store)
      ).toBeNull();
    } finally {
      await store.close();
    }
  });

  it("persists a decision and its event to the workspace files when AWP_STORE_URL is unset", async () => {
    const root = await mkdtemp(join(tmpdir(), "awp-dashboard-approvals-"));
    delete process.env.AWP_STORE_URL;
    process.env.AWP_WORKSPACE = root;
    const now = new Date().toISOString();
    const sections = ["agents", "approvals", "events"] as const;

    try {
      const approvalId = await withWorkspaceStore(
        root,
        async (store) => {
          await store.agents.upsert({
            id: "worker-1",
            did: "did:awp:worker-1",
            name: "Worker 1",
            status: "active",
            createdAt: now,
            updatedAt: now,
          });
          const engine = new PolicyEngine({
            store,
            policy: createGovernancePolicy({
              mode: "enforced",
              approvals: { highBlastRadiusTools: ["deploy_production"] },
            }),
          });
          const paused = await engine.evaluateActionApproval({
            actorDid: "did:awp:worker-1",
            toolName: "deploy_production",
            toolArgs: { region: "eu-central-1" },
          });
          return paused.approval!.id;
        },
        { mutate: true, sections: [...sections] }
      );
      const onDisk = async () => ({
        approvals: JSON.parse(
          await readFile(join(root, ".awp", "store", "approvals.json"), "utf8")
        ) as ApprovalRecord[],
        events: (await readFile(join(root, ".awp", "store", "events.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type: string; actorDid: string }),
      });
      expect((await onDisk()).approvals[0].status).toBe("pending");

      // A refused decision leaves the request pending but its refusal is logged
      await expect(
        decideLiveApproval({ approvalId, status: "approved", decisionBy: "did:awp:worker-1" })
      ).rejects.toThrow(/requester cannot decide its own request/);
      const refused = await onDisk();
      expect(refused.approvals[0].status).toBe("pending");
      expect(refused.events.at(-1)).toMatchObject({
        type: "APPROVAL_DECISION_REJECTED",
        actorDid: "did:awp:worker-1",
      });

      const decided = await decideLiveApproval({
        approvalId,
        status: "denied",
        decisionBy: "user:owner",
        decisionNote: "No rollback plan",
      });
      expect(decided?.status).toBe("denied");

      const after = await onDisk();
      expect(after.approvals).toHaveLength(1);
      expect(after.approvals[0]).toMatchObject({
        id: approvalId,
        status: "denied",
        decisionBy: "user:owner",
        decisionNote: "No rollback plan",
      });
      expect(after.events.at(-1)).toMatchObject({
        type: "APPROVAL_DECIDED",
        actorDid: "user:owner",
      });
      expect(await readLiveApprovals("pending")).toHaveLength(0);
      expect((await readLiveGovernanceOverview()).events.chainValid).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
