import { describe, it, expect } from "vitest";
import { SqliteStore } from "@agent-workspace/store";
import { MetricsCollector } from "./metrics.js";
import { ExperimentAbortedError, ExperimentOrchestrator } from "./orchestrator.js";
import { PolicyEngine } from "./policy-engine.js";
import { ProviderHttpError } from "./providers.js";
import { FleetScheduler, executeWithRetry } from "./scheduler.js";
import type {
  AgentAdapter,
  AgentReputation,
  AgentTask,
  ManifestoConfig,
  SocietyConfig,
  TaskResult,
} from "./types.js";

const testManifesto: ManifestoConfig = {
  id: "manifesto:scheduler-test",
  name: "Scheduler Test Manifesto",
  version: "1.0.0",
  values: { reliability: 1.0 },
  fitness: { reliability: 1.0 },
  purity: { reliability: 1.0 },
  constraints: {
    maxAgents: 20,
    maxConcurrentTasks: 3,
    maxContractsPerAgent: 5,
    taskBudgetPerCycle: 5,
    trustBudget: 50,
  },
  governance: { humanApprovalRequired: [], escalationThreshold: 0.3, vetoPower: false },
  lifecycle: { birthRequires: [], deathTriggers: [] },
  antiPatterns: [],
  successCriteria: [],
};

describe("FleetScheduler concurrency, rate limiting, retries, and event-driven activation", () => {
  it("strictly respects maxConcurrentTasks under heavy burst load across shards", async () => {
    const maxConcurrent = 4;
    let inFlight = 0;
    let observedPeak = 0;

    const scheduler = new FleetScheduler({
      maxConcurrentTasks: maxConcurrent,
      shardCount: 8,
    });

    for (let i = 0; i < 40; i++) {
      scheduler.enqueue({
        id: `work-${i}`,
        agentId: `agent-${i % 10}`,
        kind: "contract_assigned",
        run: async () => {
          inFlight += 1;
          if (inFlight > observedPeak) observedPeak = inFlight;
          await new Promise((r) => setTimeout(r, 5));
          inFlight -= 1;
          return i;
        },
      });
    }

    const outcomes = await scheduler.drain<number>();
    const stats = scheduler.getStats();

    expect(outcomes).toHaveLength(40);
    expect(outcomes.every((o) => o.success)).toBe(true);
    expect(observedPeak).toBeLessThanOrEqual(maxConcurrent);
    expect(observedPeak).toBe(maxConcurrent);
    expect(stats.peakConcurrency).toBe(maxConcurrent);
    expect(stats.currentConcurrency).toBe(0);
  });

  it("retries 429 and 5xx with exponential backoff + jitter and does not retry 400", async () => {
    const delays: number[] = [];
    let attempts = 0;

    const { value, retries } = await executeWithRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new ProviderHttpError("rate limited", 429, "openai", 500);
        }
        if (attempts === 2) {
          throw new ProviderHttpError("server error", 503, "openai");
        }
        return "recovered";
      },
      { maxRetries: 4, baseDelayMs: 100, maxDelayMs: 5000, jitterSeed: 99 },
      {
        sleep: async (ms) => {
          delays.push(ms);
        },
      }
    );

    expect(value).toBe("recovered");
    expect(retries).toBe(2);
    expect(delays).toHaveLength(2);
    // Attempt 1 honors Retry-After >= 500ms; attempt 2 applies jittered exponential backoff
    expect(delays[0]).toBeGreaterThanOrEqual(500);
    expect(delays[1]).toBeGreaterThan(0);

    // Non-retryable 400 fails immediately without retries
    let badReqAttempts = 0;
    await expect(
      executeWithRetry(
        async () => {
          badReqAttempts += 1;
          throw new ProviderHttpError("bad request", 400, "openai");
        },
        { maxRetries: 3, baseDelayMs: 10 },
        { sleep: async () => {} }
      )
    ).rejects.toThrow("bad request");
    expect(badReqAttempts).toBe(1);
  });

  it("throttles per-provider token buckets and never polls idle agents", async () => {
    let virtualTime = 0;
    const sleeps: number[] = [];

    const scheduler = new FleetScheduler({
      maxConcurrentTasks: 4,
      rateLimits: {
        openai: { requestsPerSecond: 2, burstCapacity: 1 },
      },
      now: () => virtualTime,
      sleep: async (ms) => {
        sleeps.push(ms);
        virtualTime += ms;
      },
    });

    const activated: string[] = [];
    for (let i = 0; i < 3; i++) {
      scheduler.enqueue({
        id: `job-${i}`,
        agentId: "agent-active",
        kind: "contract_assigned",
        providerId: "openai",
        run: async () => {
          activated.push(`job-${i}`);
          return true;
        },
      });
    }

    await scheduler.drain();
    expect(activated).toHaveLength(3);
    expect(sleeps.length).toBeGreaterThanOrEqual(2);
    expect(scheduler.getStats().activatedAgentIds).toEqual(["agent-active"]);
  });
});

describe("Durable mid-cycle kill-and-resume with zero duplicate side effects", () => {
  it("resumes an aborted cycle executing only unfinished tasks with zero duplicate side effects", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();

    try {
      const executionCounts = new Map<string, number>();

      class CountingAgent implements AgentAdapter {
        constructor(
          public readonly id: string,
          public readonly did: string,
          public readonly workspace: string
        ) {}

        async getIdentity() {
          return { name: this.id, did: this.did };
        }

        async getReputation(): Promise<AgentReputation> {
          const rec = await store.reputation.get(this.id);
          const score = rec?.frontmatter.dimensions?.reliability?.score ?? 0.6;
          return {
            agentDid: this.did,
            agentName: this.id,
            dimensions: {
              reliability: {
                score,
                confidence: 0.5,
                sampleSize: rec?.frontmatter.signals?.length ?? 0,
                lastSignal: new Date().toISOString(),
              },
            },
            overallScore: score,
          };
        }

        async executeTask(task: AgentTask): Promise<TaskResult> {
          executionCounts.set(task.contractId, (executionCounts.get(task.contractId) ?? 0) + 1);
          await store.artifacts.upsert({
            slug: `${task.contractId.replace("contract:", "")}-out`,
            frontmatter: {
              awp: "1.0.0",
              smp: "1.0.0",
              type: "knowledge-artifact",
              id: `artifact:${task.contractId.replace("contract:", "")}-out`,
              title: task.contractId,
              authors: [this.did],
              version: 1,
              confidence: 0.6,
              created: new Date().toISOString(),
              lastModified: new Date().toISOString(),
              modifiedBy: this.did,
              provenance: [],
            },
            body: `Output for ${task.contractId}`,
            updatedAt: new Date().toISOString(),
          });
          return {
            success: true,
            output: `Done ${task.contractId}`,
            toolCalls: [
              { id: "t1", name: "task_submit", arguments: { summary: "done", confidence: 0.6 } },
            ],
            tokens: { input: 200, cachedInput: 170, output: 40 },
            costUsd: 0.0001,
            durationMs: 2,
          };
        }
      }

      const agents = Array.from(
        { length: 5 },
        (_, i) => new CountingAgent(`agent-${i + 1}`, `did:awp:a${i + 1}`, `/sim/a${i + 1}`)
      );

      const society: SocietyConfig = {
        id: "soc-resume",
        manifestoId: testManifesto.id,
        path: "/sim/soc-resume",
        createdAt: new Date().toISOString(),
        status: "active",
        agents: agents.map((a) => a.workspace),
        currentCycle: 0,
        seed: 77,
      };

      const abortController = new AbortController();

      // Run 1: concurrency=1 so we deterministically abort right after task #2 of 5 in cycle 0
      const serialManifesto: ManifestoConfig = {
        ...testManifesto,
        constraints: { ...testManifesto.constraints, maxConcurrentTasks: 1 },
      };
      const engine1 = new PolicyEngine({ store, manifesto: serialManifesto });

      const orch1 = new ExperimentOrchestrator(
        serialManifesto,
        agents,
        new MetricsCollector(),
        society,
        77,
        engine1,
        {
          store,
          storeOnly: true,
          quiet: true,
          experimentId: "exp-crash-resume",
          signal: abortController.signal,
          onTaskCheckpointed: ({ completedCount }) => {
            if (completedCount === 2) {
              abortController.abort();
            }
          },
        }
      );

      await expect(orch1.runExperiment(2)).rejects.toBeInstanceOf(ExperimentAbortedError);

      // Verify exactly 2 tasks ran before kill
      expect([...executionCounts.values()].reduce((a, b) => a + b, 0)).toBe(2);

      // Run 2: brand-new orchestrator resumes from durable checkpoint across the same SocietyStore
      const engine2 = new PolicyEngine({ store, manifesto: serialManifesto });
      const orch2 = new ExperimentOrchestrator(
        serialManifesto,
        agents,
        new MetricsCollector(),
        { ...society },
        77,
        engine2,
        {
          store,
          storeOnly: true,
          quiet: true,
        }
      );

      const resumed = await orch2.resumeExperiment("exp-crash-resume", 2);

      expect(resumed.totalCycles).toBe(2);
      expect(resumed.aggregateMetrics.totalTasks).toBe(10);

      // Every single contract across both cycles executed EXACTLY ONCE — zero duplicate side effects
      expect(executionCounts.size).toBe(10);
      for (const [contractId, count] of executionCounts.entries()) {
        expect(count, `Duplicate execution for ${contractId}`).toBe(1);
      }

      // Verify total reputation signals per contract (3 dimensions * 10 tasks = 30 signals total)
      const allReps = await store.reputation.list();
      const totalSignals = allReps.reduce(
        (sum, r) => sum + (r.frontmatter.signals?.length ?? 0),
        0
      );
      expect(totalSignals).toBe(30);

      const chain = await store.events.verifyChain();
      expect(chain.valid).toBe(true);
    } finally {
      await store.close();
    }
  });

  it("persists split per-cycle and per-task checkpoints and preserves legacy inline load compatibility", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    const now = new Date().toISOString();

    try {
      const agents: AgentAdapter[] = Array.from({ length: 2 }, (_, idx) => {
        const id = `split-agent-${idx}`;
        const did = `did:awp:split:${idx}`;
        return {
          id,
          did,
          workspace: `/mem/${id}`,
          getIdentity: async () => ({ name: id, did }),
          executeTask: async (task: AgentTask): Promise<TaskResult> => ({
            success: true,
            output: `Done ${task.contractId}`,
            tokens: { input: 50, output: 20 },
            durationMs: 1,
            toolCalls: [],
          }),
          getReputation: async () => ({
            agentDid: did,
            agentName: id,
            dimensions: {
              reliability: { score: 0.8, confidence: 0.7, sampleSize: 1, lastSignal: now },
            },
            overallScore: 0.8,
          }),
        };
      });

      const society: SocietyConfig = {
        id: "soc-split",
        manifestoId: testManifesto.id,
        path: "/mem/soc-split",
        createdAt: now,
        status: "active",
        agents: agents.map((a) => a.workspace),
        currentCycle: 0,
        seed: 11,
      };

      const manifesto: ManifestoConfig = {
        ...testManifesto,
        constraints: { ...testManifesto.constraints, taskBudgetPerCycle: 2 },
      };
      const engine = new PolicyEngine({ store, manifesto });
      const orch = new ExperimentOrchestrator(
        manifesto,
        agents,
        new MetricsCollector(),
        society,
        11,
        engine,
        { store, storeOnly: true, quiet: true, experimentId: "exp-split-ckpt" }
      );

      await orch.runExperiment(2);

      // Header document stays compact while per-cycle docs hold immutable cycle payloads
      const headerDoc = await store.documents.get("checkpoints/exp-split-ckpt.json");
      expect(headerDoc).not.toBeNull();
      if (!headerDoc) throw new Error("Expected checkpoint header document");
      const rawHeader = JSON.parse(headerDoc.body) as {
        completedCycles: unknown[];
        completedCycleNumbers: number[];
      };
      expect(rawHeader.completedCycles).toEqual([]);
      expect(rawHeader.completedCycleNumbers).toEqual([0, 1]);
      expect(await store.documents.get("checkpoints/exp-split-ckpt/cycle-0.json")).not.toBeNull();
      expect(await store.documents.get("checkpoints/exp-split-ckpt/cycle-1.json")).not.toBeNull();

      // loadCheckpoint transparently rehydrates full completedCycles
      const loaded = await orch.loadCheckpoint("exp-split-ckpt");
      expect(loaded).not.toBeNull();
      if (!loaded) throw new Error("Expected hydrated checkpoint");
      expect(loaded.completedCycles).toHaveLength(2);
      expect(loaded.completedCycles.map((c) => c.cycleNumber)).toEqual([0, 1]);

      // Legacy inline checkpoint (without completedCycleNumbers) still loads verbatim
      await store.documents.upsert({
        key: "checkpoints/exp-legacy-inline.json",
        docType: "experiment-checkpoint",
        frontmatter: { experimentId: "exp-legacy-inline" },
        body: JSON.stringify({
          experimentId: "exp-legacy-inline",
          societyId: "soc-split",
          manifestoId: manifesto.id,
          startedAt: now,
          completedCycles: [loaded.completedCycles[0]],
          consecutiveLowReliability: {},
          updatedAt: now,
        }),
        updatedAt: now,
      });

      const legacyLoaded = await orch.loadCheckpoint("exp-legacy-inline");
      expect(legacyLoaded).not.toBeNull();
      if (!legacyLoaded) throw new Error("Expected legacy inline checkpoint");
      expect(legacyLoaded.completedCycles).toHaveLength(1);
      expect(legacyLoaded.completedCycles[0].cycleNumber).toBe(0);
    } finally {
      await store.close();
    }
  });
});
