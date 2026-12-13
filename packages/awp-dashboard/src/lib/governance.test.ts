// @vitest-environment node

/**
 * Tests for live `SocietyStore` read view and HitL approval triage in `awp-dashboard`.
 */

import { describe, it, expect, afterEach } from "vitest";
import { PolicyEngine } from "@agent-workspace/agent";
import { SqliteStore } from "@agent-workspace/store";
import { createGovernancePolicy } from "@agent-workspace/utils";
import {
  decideLiveApproval,
  getDashboardStoreMode,
  readLiveApprovals,
  readLiveGovernanceOverview,
} from "./governance";

describe("Dashboard live SocietyStore & HitL approval triage", () => {
  const originalStoreUrl = process.env.AWP_STORE_URL;

  afterEach(() => {
    if (originalStoreUrl === undefined) delete process.env.AWP_STORE_URL;
    else process.env.AWP_STORE_URL = originalStoreUrl;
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
          decisionBy: "user:marc",
          decisionNote: "Verified rollback plan",
        },
        store
      );
      expect(decided?.status).toBe("approved");
      expect(decided?.decisionBy).toBe("user:marc");

      const after = await readLiveGovernanceOverview(store);
      expect(after.approvals.pending).toBe(0);
      expect(after.approvals.approved).toBe(1);
      expect(after.events.chainValid).toBe(true);
      expect(after.events.recent.some((e) => e.type === "APPROVAL_DECIDED")).toBe(true);
    } finally {
      await store.close();
    }
  });
});
