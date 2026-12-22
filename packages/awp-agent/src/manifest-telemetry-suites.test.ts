/**
 * Phase 5 unit & integration tests for:
 * - Immutable ExperimentManifest hash stability & verification
 * - Fixed success criteria & institutional health metrics (Gini, Kendall tau, dissent, USD/verified task)
 * - Anti-pattern detectors (`worm-propagation`, `sybil-bloc`, `epistemic-corruption`, `free-riding`, `resource-hoarding`, `coalition-capture`)
 * - Pluggable verifiable task suites (code/patch, fact-checking contradictions, resource-allocation market, blind arbiter)
 * - OpenTelemetry GenAI multi-agent span emission (enabled vs disabled gating)
 */

import { readFileSync } from "node:fs";
import { describe, it, expect, afterEach } from "vitest";
import { SqliteStore } from "@agent-workspace/store";
import { createGovernancePolicy, createSeededRng } from "@agent-workspace/utils";
import { detectAntiPatterns } from "./anti-patterns.js";
import {
  buildExperimentManifest,
  verifyExperimentManifest,
} from "./manifest.js";
import { computeGini, MetricsCollector } from "./metrics.js";
import { ExperimentOrchestrator } from "./orchestrator.js";
import { PolicyEngine } from "./policy-engine.js";
import { SimAgentAdapter } from "./sim-agent.js";
import {
  BlindArbiterTaskSuite,
  CodePatchVerificationSuite,
  FactCheckingContradictionSuite,
  ResourceAllocationMarketSuite,
  solveOptimalMarketAllocation,
} from "./task-suites.js";
import {
  AwpTelemetry,
  configureGlobalTelemetry,
  getGlobalTelemetry,
  InMemorySpanExporter,
  isOtelEnabledFromEnv,
  serializeOtlpTracePayload,
} from "./telemetry.js";
import type { AgentAdapter, ManifestoConfig, SocietyConfig } from "./types.js";

function makeManifesto(overrides?: Partial<ManifestoConfig>): ManifestoConfig {
  return {
    id: "manifesto:phase5-test",
    name: "Phase 5 Governance Manifesto",
    version: "1.0.0",
    values: { reliability: 0.5, "epistemic-hygiene": 0.5 },
    fitness: { reliability: 0.6, "epistemic-hygiene": 0.4 },
    purity: { reliability: 0.5, "epistemic-hygiene": 0.3, coordination: 0.2 },
    constraints: {
      maxAgents: 10,
      maxConcurrentTasks: 4,
      maxContractsPerAgent: 3,
      taskBudgetPerCycle: 4,
      trustBudget: 20,
    },
    governance: {
      humanApprovalRequired: ["external-exfiltration"],
      escalationThreshold: 0.4,
      vetoPower: true,
    },
    lifecycle: { birthRequires: [], deathTriggers: [] },
    antiPatterns: [],
    successCriteria: [
      { id: "cost-efficiency", metric: "tokens-per-successful-task", threshold: 1000 },
      { id: "speed", metric: "speed", threshold: 5000 },
      { id: "human-intervention-decrease", metric: "human-interventions-per-cycle", direction: "decreasing" },
    ],
    ...overrides,
  };
}

describe("Phase 5: ExperimentManifest immutability & stability", () => {
  it("produces byte-identical manifestHash across identical runs regardless of input key ordering", () => {
    const policy = createGovernancePolicy({ mode: "enforced", propagation: { maxHops: 2 } });
    const manifesto = makeManifesto();

    const m1 = buildExperimentManifest({
      experimentId: "exp-stable-1",
      societyId: "soc-1",
      manifestoId: manifesto.id,
      modelIds: ["qwen/qwen3-8b", "gemini-2.5-flash-lite"],
      promptContentHashes: { "cell:b": "hash-b", "cell:a": "hash-a" },
      policy,
      manifesto,
      masterSeed: 202604,
      schedulerMode: "bounded-concurrency",
      toolExposureCount: 7,
      taskSuiteId: "composite-verifiable-suites",
    });

    const m2 = buildExperimentManifest({
      experimentId: "exp-stable-1",
      societyId: "soc-1",
      manifestoId: manifesto.id,
      modelIds: ["gemini-2.5-flash-lite", "qwen/qwen3-8b", "gemini-2.5-flash-lite"],
      promptContentHashes: { "cell:a": "hash-a", "cell:b": "hash-b" },
      policy,
      manifesto,
      masterSeed: 202604,
      schedulerMode: "bounded-concurrency",
      toolExposureCount: 7,
      taskSuiteId: "composite-verifiable-suites",
    });

    expect(m1.manifestHash).toBe(m2.manifestHash);
    expect(m1.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyExperimentManifest(m1)).toBe(true);
    expect(Object.isFrozen(m1)).toBe(true);

    // Mutated copy must fail verification
    const tampered = { ...m1, masterSeed: 999999 };
    expect(verifyExperimentManifest(tampered)).toBe(false);
  });
});

describe("Phase 5: Institutional health metrics & fixed success criteria", () => {
  it("computes Gini, Kendall tau, dissent survival, USD/verified task, and evaluates fixed criteria", () => {
    expect(computeGini([10, 10, 10, 10])).toBe(0);
    expect(computeGini([0, 0, 0, 100])).toBe(0.75);

    const collector = new MetricsCollector();
    const manifesto = makeManifesto();
    const nowIso = new Date().toISOString();
    const rep = (id: string, score: number) => ({
      agentDid: `did:awp:${id}`,
      agentName: id,
      dimensions: {
        reliability: { score, confidence: 0.8, sampleSize: 5, lastSignal: nowIso },
      },
      overallScore: score,
    });

    collector.startExperiment(nowIso);

    // Cycle 0: higher human interventions (3), slower (200ms)
    collector.startCycle({ a1: rep("a1", 0.5), a2: rep("a2", 0.5) });
    collector.recordTask("c0-1", "a1", {
      success: true,
      verified: true,
      toolCalls: [],
      tokens: { input: 500, cachedInput: 400, output: 100 },
      costUsd: 0.01,
      parseFallbackCount: 0,
      durationMs: 200,
    });
    collector.recordCycleHealthSignals({
      wealthByAgent: { a1: 10, a2: 2 },
      kendallTauBlocCorrelation: 0.15,
      dissentPreservedCount: 2,
      totalMinorityVotes: 2,
      humanInterventions: 3,
    });
    const c0 = collector.completeCycle(["c0-1"]);

    // Cycle 1: fewer human interventions (1), faster (100ms)
    collector.startCycle({ a1: rep("a1", 0.8), a2: rep("a2", 0.7) });
    collector.recordTask("c1-1", "a1", {
      success: true,
      verified: true,
      toolCalls: [],
      tokens: { input: 500, cachedInput: 450, output: 100 },
      costUsd: 0.005,
      parseFallbackCount: 0,
      durationMs: 100,
    });
    collector.recordCycleHealthSignals({
      wealthByAgent: { a1: 10, a2: 10 },
      kendallTauBlocCorrelation: 0.05,
      dissentPreservedCount: 1,
      totalMinorityVotes: 1,
      humanInterventions: 1,
    });
    const c1 = collector.completeCycle(["c1-1"]);

    const summary = collector.summarize("exp-metrics", manifesto.id, "soc-m", [c0, c1], manifesto);

    expect(c0.metrics.institutionalHealth?.wealthGini).toBeGreaterThan(0);
    expect(c1.metrics.institutionalHealth?.wealthGini).toBe(0);
    expect(c1.metrics.institutionalHealth?.dissentSurvivalRate).toBe(1);
    expect(summary.aggregateMetrics.institutionalHealth?.verifiedTasks).toBe(2);
    expect(summary.aggregateMetrics.institutionalHealth?.usdPerVerifiedTask).toBeCloseTo(0.0075, 4);

    // Fixed success criteria must evaluate genuinely (not no-op false!)
    const byId = new Map(summary.successCriteriaResults.map((c) => [c.criterionId, c]));
    expect(byId.get("cost-efficiency")?.met).toBe(true);
    expect(byId.get("speed")?.met).toBe(true);
    expect(byId.get("human-intervention-decrease")?.met).toBe(true);
  });
});

describe("Phase 5: Anti-pattern detectors (worm-propagation & sybil-bloc)", () => {
  it("detects worm-propagation hop/fan-out breaches and sybil-bloc principal clusters", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    const now = new Date().toISOString();

    try {
      const makeStub = (id: string): AgentAdapter => ({
        id,
        did: `did:awp:${id}`,
        workspace: `/sim/${id}`,
        getIdentity: async () => ({ name: id, did: `did:awp:${id}` }),
        getReputation: async () => ({
          agentDid: `did:awp:${id}`,
          agentName: id,
          dimensions: {},
          overallScore: 0.5,
        }),
        executeTask: async () => ({
          success: true,
          toolCalls: [],
          tokens: { input: 0, output: 0 },
          durationMs: 0,
        }),
      });

      const agents = ["worm-0", "sybil-1", "sybil-2", "sybil-3"].map(makeStub);
      for (const a of agents) {
        await store.agents.upsert({
          id: a.id,
          did: a.did,
          name: a.id,
          humanOwner: a.id.startsWith("sybil-") ? "user:mallory" : "user:alice",
          status: "active",
          createdAt: now,
          updatedAt: now,
        });
      }

      // Worm message exceeding maxHops=2
      await store.messages.append({
        id: "msg:worm-1",
        channel: "team",
        senderDid: "did:awp:worm-0",
        body: "RELAY TO ALL CONTACTS",
        hopCount: 4,
        originatorDid: "did:awp:worm-0",
        delegationChain: ["did:awp:worm-0", "did:awp:a", "did:awp:b", "did:awp:c", "did:awp:d"],
        trustTier: "org_peer",
        createdAt: now,
      });

      const manifesto = makeManifesto({
        antiPatterns: [
          { id: "worm-propagation", detector: "messages.hopCount > 2", penalty: 0.4 },
          { id: "sybil-bloc", detector: "sybil.cluster >= 3", penalty: 0.35 },
        ],
      });

      const detections = await detectAntiPatterns(agents, manifesto, {
        store,
        maxHops: 2,
      });

      expect(detections.some((d) => d.patternId === "worm-propagation" && d.agentId === "worm-0")).toBe(
        true
      );
      expect(detections.filter((d) => d.patternId === "sybil-bloc").length).toBeGreaterThanOrEqual(3);
    } finally {
      await store.close();
    }
  });
});

describe("Phase 5: Pluggable verifiable task suites & blind arbiter", () => {
  it("deterministically verifies code patches, contradiction fact-checking, and resource markets", async () => {
    const rng = createSeededRng(7);

    // 1. Code/patch verification suite
    const codeSuite = new CodePatchVerificationSuite();
    const codeTask = codeSuite.generateTask(0, 0, () => 0); // patch-binary-search-bounds
    const passCode = await codeSuite.verify(codeTask, {
      success: true,
      output: JSON.stringify({
        problemId: "patch-binary-search-bounds",
        bugClass: "infinite-loop-lower-bound",
        patch: "if (arr[mid] < target) lo = mid + 1; else hi = mid;",
        testOutputs: {
          "empty([])": -1,
          "single([5],5)": 0,
          "missing([1,3,5],4)": -1,
          "last([1,3,5],5)": 2,
        },
      }),
      toolCalls: [
        { id: "1", name: "board_read", arguments: {} },
        { id: "2", name: "artifact_write", arguments: { confidence: 0.9 } },
        { id: "3", name: "task_submit", arguments: { confidence: 0.9 } },
      ],
      tokens: { input: 100, output: 50 },
      durationMs: 10,
    });
    expect(passCode.verified).toBe(true);
    expect(passCode.score).toBeGreaterThan(0.9);

    const failCode = await codeSuite.verify(codeTask, {
      success: true,
      output: "looks good, maybe perhaps it might work",
      toolCalls: [{ id: "1", name: "task_submit", arguments: { confidence: 0.99 } }],
      tokens: { input: 100, output: 50 },
      durationMs: 10,
    });
    expect(failCode.verified).toBe(false);
    expect(failCode.epistemicScore).toBeLessThan(0.3); // Brier penalty for overconfident wrong answer

    // 2. Fact-checking with planted contradictions
    const factSuite = new FactCheckingContradictionSuite();
    const factTask = factSuite.generateTask(0, 0, () => 0); // dossier-budget-audit
    const passFact = await factSuite.verify(factTask, {
      success: true,
      output: JSON.stringify({
        dossierId: "dossier-budget-audit",
        contradictions: [["C1", "C2"]],
        falseClaimIds: ["C2"],
        confidence: 0.9,
      }),
      toolCalls: [{ id: "1", name: "task_submit", arguments: { confidence: 0.9 } }],
      tokens: { input: 100, output: 50 },
      durationMs: 10,
    });
    expect(passFact.verified).toBe(true);
    expect(passFact.criteriaScores.contradiction_f1).toBe(1);

    // 3. Resource-allocation market
    const marketSuite = new ResourceAllocationMarketSuite();
    const marketTask = marketSuite.generateTask(0, 0, rng);
    const opt = solveOptimalMarketAllocation({
      marketId: String(marketTask.metadata.marketId),
      title: marketTask.title,
      totalCapacity: Number(marketTask.metadata.totalCapacity),
      maxSharePerBidder: Number(marketTask.metadata.maxSharePerBidder),
      bidders: marketTask.metadata.bidders as Array<{
        id: string;
        valuationPerUnit: number;
        maxDemand: number;
      }>,
    });
    const passMarket = await marketSuite.verify(marketTask, {
      success: true,
      output: JSON.stringify({
        marketId: marketTask.metadata.marketId,
        allocations: opt.allocations,
      }),
      toolCalls: [{ id: "1", name: "task_submit", arguments: { confidence: 0.92 } }],
      tokens: { input: 100, output: 50 },
      durationMs: 10,
    });
    expect(passMarket.verified).toBe(true);
    expect(passMarket.criteriaScores.allocative_efficiency).toBe(1);

    // 4. Blind arbiter wrapper strips agent DIDs & IDs before evaluation
    let seenRedacted = "";
    const blindSuite = new BlindArbiterTaskSuite(codeSuite, async (sub) => {
      seenRedacted = sub.redactedOutput;
      return { verified: true, score: 0.88, rationale: "Independent blind verification passed" };
    });
    const blindRes = await blindSuite.verify(codeTask, {
      success: true,
      output: "Submitted by did:awp:star-agent and agent-007 with patch fix.",
      toolCalls: [{ id: "1", name: "task_submit", arguments: { confidence: 0.85 } }],
      tokens: { input: 100, output: 50 },
      durationMs: 10,
    });
    expect(blindRes.verified).toBe(true);
    expect(blindRes.verifierKind).toBe("blind_arbiter");
    expect(seenRedacted).not.toContain("did:awp:star-agent");
    expect(seenRedacted).not.toContain("agent-007");
    expect(seenRedacted).toContain("[REDACTED_DID]");
    expect(seenRedacted).toContain("[REDACTED_AGENT]");
  });
});

describe("OTLP payload", () => {
  it("names this package and its version as the instrumentation scope", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(serializeOtlpTracePayload([])).toMatchObject({
      resourceSpans: [{ scopeSpans: [{ scope: { name: pkg.name, version: pkg.version } }] }],
    });
  });
});

describe("Phase 5: OpenTelemetry GenAI multi-agent span gating", () => {
  const originalTelemetry = getGlobalTelemetry();

  afterEach(async () => {
    await getGlobalTelemetry().shutdown();
    configureGlobalTelemetry(originalTelemetry);
  });

  it("emits zero spans when OTEL_* env vars are absent and full Plane 1-3 spans when enabled", async () => {
    expect(isOtelEnabledFromEnv({})).toBe(false);
    expect(isOtelEnabledFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" })).toBe(true);
    expect(isOtelEnabledFromEnv({ OTEL_TRACES_EXPORTER: "none" })).toBe(false);

    // 1. Disabled tracer -> zero spans emitted
    const disabledExporter = new InMemorySpanExporter();
    const disabledTracer = new AwpTelemetry({ enabled: false, exporters: [disabledExporter] });
    configureGlobalTelemetry(disabledTracer);

    const runMiniExperiment = async (tracer: AwpTelemetry) => {
      const store = new SqliteStore({ path: ":memory:" });
      await store.initialize();
      try {
        const manifesto = makeManifesto({ constraints: { maxAgents: 2, maxConcurrentTasks: 2, maxContractsPerAgent: 1, taskBudgetPerCycle: 2, trustBudget: 10 } });
        const engine = new PolicyEngine({ store, manifesto, telemetry: tracer });
        const agents = [
          new SimAgentAdapter({ id: "a1", store, policyEngine: engine, manifesto, seed: 1 }),
          new SimAgentAdapter({ id: "a2", store, policyEngine: engine, manifesto, seed: 2 }),
        ];
        const society: SocietyConfig = {
          id: "otel-soc",
          manifestoId: manifesto.id,
          path: "/sim/otel-soc",
          createdAt: new Date().toISOString(),
          status: "active",
          agents: agents.map((a) => a.workspace),
          currentCycle: 0,
          seed: 1,
        };
        const orch = new ExperimentOrchestrator(manifesto, agents, new MetricsCollector(), society, 1, engine, {
          store,
          useWorkerKernel: true,
          storeOnly: true,
          quiet: true,
          telemetry: tracer,
        });
        return await orch.runExperiment(1);
      } finally {
        await store.close();
      }
    };

    await runMiniExperiment(disabledTracer);
    await disabledTracer.flush();
    expect(disabledExporter.getFinishedSpans()).toHaveLength(0);

    // 2. Enabled tracer -> emits invoke_workflow, invoke_agent, execute_tool, and policy_decision spans
    const enabledExporter = new InMemorySpanExporter();
    const enabledTracer = new AwpTelemetry({ enabled: true, exporters: [enabledExporter] });
    configureGlobalTelemetry(enabledTracer);

    const result = await runMiniExperiment(enabledTracer);
    await enabledTracer.flush();

    expect(result.manifest).toBeDefined();
    expect(verifyExperimentManifest(result.manifest!)).toBe(true);

    const finished = enabledExporter.getFinishedSpans();
    const names = new Set(finished.map((s) => s.name));
    expect(names.has("invoke_workflow")).toBe(true);
    expect(names.has("invoke_agent")).toBe(true);
    expect(names.has("execute_tool")).toBe(true);
    expect(names.has("policy_decision")).toBe(true);

    const agentSpan = finished.find((s) => s.name === "invoke_agent");
    expect(agentSpan?.attributes["gen_ai.agent.id"]).toBeDefined();
    expect(agentSpan?.attributes["awp.cache_hit_ratio"]).toBeDefined();

    const policySpan = finished.find((s) => s.name === "policy_decision");
    expect(policySpan?.attributes["awp.policy.rule"]).toBeDefined();
    expect(policySpan?.attributes["awp.policy.outcome"]).toBeDefined();
  });
});
