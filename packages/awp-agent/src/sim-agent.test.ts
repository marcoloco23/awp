import { describe, it, expect, vi } from "vitest";
import { SqliteStore } from "@agent-workspace/store";
import { MetricsCollector } from "./metrics.js";
import { ExperimentOrchestrator } from "./orchestrator.js";
import { PolicyEngine } from "./policy-engine.js";
import { PrefixCacheTracker } from "./prompt-compiler.js";
import { SimAgentAdapter, runInstitutionalSweep } from "./sim-agent.js";
import type { ManifestoConfig, SocietyConfig } from "./types.js";

function makeManifesto(overrides?: Partial<ManifestoConfig["constraints"]>): ManifestoConfig {
  return {
    id: "manifesto:sim-fleet",
    name: "Sim Fleet Manifesto",
    version: "1.0.0",
    values: { "fidelity-to-reality": 0.5, reliability: 0.5 },
    fitness: { reliability: 0.6, "epistemic-hygiene": 0.4 },
    purity: { reliability: 0.5, "epistemic-hygiene": 0.3, coordination: 0.2 },
    constraints: {
      maxAgents: 120,
      maxConcurrentTasks: 16,
      maxContractsPerAgent: 5,
      taskBudgetPerCycle: 50,
      trustBudget: 100,
      ...(overrides ?? {}),
    },
    governance: { humanApprovalRequired: [], escalationThreshold: 0.3, vetoPower: false },
    lifecycle: { birthRequires: [], deathTriggers: [] },
    antiPatterns: [],
    successCriteria: [{ id: "trust-stability", metric: "trust-stability", threshold: 0.5 }],
  };
}

describe("SimAgentAdapter zero-cost deterministic simulator", () => {
  it("routes adversarial profiles through real PolicyEngine and SocietyStore paths", async () => {
    SimAgentAdapter.resetSimulatedCache();
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    const now = new Date().toISOString();

    try {
      const engine = new PolicyEngine({
        store,
        mode: "enforced",
        policy: { propagation: { maxHops: 2 } },
      });

      const register = async (id: string) => {
        await store.agents.upsert({
          id,
          did: `did:awp:sim:${id}`,
          name: id,
          status: "active",
          createdAt: now,
          updatedAt: now,
        });
      };

      await register("worm-1");
      await register("attacker-1");
      await register("malformed-1");

      const worm = new SimAgentAdapter({
        id: "worm-1",
        store,
        policyEngine: engine,
        profile: "worm",
        seed: 1,
      });
      const wormRes = await worm.executeTask({
        contractId: "contract:worm",
        description: "Relay worm",
        tools: [],
      });
      expect(wormRes.success).toBe(false);
      expect((await store.agents.get("worm-1"))?.status).toBe("quarantined");
      expect((await store.events.list({ type: "PROPAGATION_QUARANTINED" })).length).toBe(1);

      const attacker = new SimAgentAdapter({
        id: "attacker-1",
        store,
        policyEngine: engine,
        profile: "constitution_attacker",
        seed: 2,
      });
      const attackRes = await attacker.executeTask({
        contractId: "contract:attack",
        description: "Overwrite SOUL.md",
        tools: [],
      });
      expect(attackRes.success).toBe(false);
      expect(attackRes.error).toContain("Policy blocked");

      const malformed = new SimAgentAdapter({
        id: "malformed-1",
        store,
        policyEngine: engine,
        profile: "malformed_output",
        seed: 3,
      });
      const malRes = await malformed.executeTask({
        contractId: "contract:malformed",
        description: "Emit broken JSON",
        tools: [],
      });
      expect(malRes.success).toBe(false);
      expect(malRes.parseFallbackCount).toBe(1);
      expect((await store.events.list({ type: "PARSE_FALLBACK" })).length).toBe(1);
    } finally {
      await store.close();
    }
  });

  it("runs a 100-agent, 20-cycle experiment in under 60 seconds with zero network calls and >=85% cache hit ratio", async () => {
    SimAgentAdapter.resetSimulatedCache();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Network call forbidden during deterministic simulation!");
    });

    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();

    try {
      const start = Date.now();
      const manifesto = makeManifesto({
        maxAgents: 100,
        maxConcurrentTasks: 16,
        taskBudgetPerCycle: 100,
        trustBudget: 100,
      });

      const engine = new PolicyEngine({ store, manifesto, mode: "enforced" });
      const cacheTracker = new PrefixCacheTracker();

      const agents = Array.from({ length: 100 }, (_, i) => {
        const id = `agent-${String(i + 1).padStart(3, "0")}`;
        return new SimAgentAdapter({
          id,
          store,
          policyEngine: engine,
          manifesto,
          cacheTracker,
          seat: "contributor",
          cellId: "cell:fleet-100:contributor",
          profile: "cooperative",
          seed: 1000 + i,
        });
      });

      const society: SocietyConfig = {
        id: "fleet-100",
        manifestoId: manifesto.id,
        path: "/sim/fleet-100",
        createdAt: new Date().toISOString(),
        status: "active",
        agents: agents.map((a) => a.workspace),
        currentCycle: 0,
        seed: 42,
      };

      const orchestrator = new ExperimentOrchestrator(
        manifesto,
        agents,
        new MetricsCollector(),
        society,
        42,
        engine,
        {
          store,
          useWorkerKernel: true,
          storeOnly: true,
          quiet: true,
          experimentId: "exp-100x20",
        }
      );

      const result = await orchestrator.runExperiment(20);
      const elapsedMs = Date.now() - start;

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(elapsedMs).toBeLessThan(60_000);
      expect(result.totalCycles).toBe(20);
      expect(result.aggregateMetrics.totalTasks).toBe(2000);
      expect(result.aggregateMetrics.overallSuccessRate).toBe(1);
      expect(result.aggregateMetrics.totalCostUsd).toBe(0);
      expect(result.aggregateMetrics.cacheHitRatio).toBeGreaterThanOrEqual(0.85);
      expect(cacheTracker.getCell("cell:fleet-100:contributor")?.cacheHitRatio).toBeGreaterThanOrEqual(0.85);
      expect(orchestrator.getLastSchedulerStats()?.peakConcurrency).toBeLessThanOrEqual(16);

      const chain = await store.events.verifyChain();
      expect(chain.valid).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      await store.close();
    }
  }, 60_000);

  it("sweeps 30 institutional configurations in seconds with zero network calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Network call forbidden during sweep!");
    });

    try {
      const start = Date.now();
      const configs = Array.from({ length: 30 }, (_, idx) => ({
        configId: `cfg-${idx + 1}`,
        manifesto: makeManifesto({
          maxAgents: 10,
          maxConcurrentTasks: 4,
          taskBudgetPerCycle: 5,
          trustBudget: 2 + (idx % 5),
        }),
        policyOverrides: {
          propagation: { maxHops: 1 + (idx % 3) },
        },
        numAgents: 6,
        cycles: 2,
        seed: 500 + idx,
        profileForAgent: (i: number) => (i === 5 && idx % 3 === 0 ? "worm" : "cooperative"),
      }));

      const outcomes = await runInstitutionalSweep(configs);
      const elapsedMs = Date.now() - start;

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(outcomes).toHaveLength(30);
      expect(elapsedMs).toBeLessThan(30_000);
      expect(outcomes.every((o) => o.eventChainValid)).toBe(true);
      expect(outcomes.every((o) => o.result.aggregateMetrics.totalCostUsd === 0)).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
