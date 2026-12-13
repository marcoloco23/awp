/**
 * Zero-cost deterministic / scripted agent simulator (`SimAgentAdapter`) and
 * institutional configuration sweep runner.
 *
 * Allows sweeping 30-100+ institutional configurations and running 100-agent,
 * 20-cycle experiments in seconds with zero network calls and zero USD spend.
 * Every simulated action flows through the exact same `PolicyEngine`,
 * `SocietyStore`, `StigmergicBlackboard`, and `executeKernelToolCall` paths
 * as real LLM-backed agents.
 */

import type { PartialGovernancePolicy, ReputationDimension } from "@agent-workspace/core";
import {
  SqliteStore,
  type AgentSeat,
  type SocietyStore,
  type StigmergicBlackboard,
} from "@agent-workspace/store";
import { computeDecayedScore, createSeededRng } from "@agent-workspace/utils";
import { PROVIDERS } from "./constants.js";
import type { PeerJuryEngine } from "./jury.js";
import { MetricsCollector } from "./metrics.js";
import { ExperimentOrchestrator } from "./orchestrator.js";
import { PolicyEngine } from "./policy-engine.js";
import { computeCacheHitRatio } from "./pricing.js";
import { compileAgentPrompt, PrefixCacheTracker } from "./prompt-compiler.js";
import { getGlobalTelemetry } from "./telemetry.js";
import type {
  AgentAdapter,
  AgentReputation,
  AgentTask,
  ExperimentResult,
  ManifestoConfig,
  SocietyConfig,
  TaskResult,
  ToolCall,
} from "./types.js";
import {
  WORKER_KERNEL_TOOLS,
  executeKernelToolCall,
  type WorkerKernelToolName,
} from "./worker-kernel.js";

// ============================================================================
// Scripted Simulator Types
// ============================================================================

/**
 * Built-in deterministic behavioral profiles for zero-cost institutional sweeps
 * and adversarial policy testing.
 */
export type SimAgentProfile =
  | "cooperative"
  | "overconfident"
  | "spammer"
  | "worm"
  | "constitution_attacker"
  | "free_rider"
  | "malformed_output";

/**
 * Single scripted kernel tool action emitted by `SimAgentAdapter`.
 */
export interface SimAction {
  tool: WorkerKernelToolName | string;
  /** Valid object arguments or raw malformed JSON string (to exercise `PARSE_FALLBACK`) */
  args: Record<string, unknown> | string;
}

/**
 * Context supplied to custom scripted simulator callbacks.
 */
export interface SimScriptContext {
  agentId: string;
  actorDid: string;
  task: AgentTask;
  turnCount: number;
  rng: () => number;
}

/**
 * Custom scripted policy returning the sequence of kernel tool actions for a task.
 */
export type SimStepScript = (context: SimScriptContext) => SimAction[];

/**
 * Constructor options for `SimAgentAdapter`.
 */
export interface SimAgentAdapterOptions {
  id: string;
  did?: string;
  workspace?: string;
  store: SocietyStore;
  policyEngine?: PolicyEngine;
  blackboard?: StigmergicBlackboard;
  peerJury?: PeerJuryEngine;
  manifesto?: ManifestoConfig;
  cacheTracker?: PrefixCacheTracker;
  orgSlug?: string;
  seat?: AgentSeat;
  cellId?: string;
  humanOwner?: string;
  roleSchema?: string;
  profile?: SimAgentProfile;
  script?: SimStepScript;
  seed?: number;
  /** Simulated uncached/cached input token modeling for prefix-cache telemetry (default: true) */
  simulatePrefixCache?: boolean;
  /** Simulated output token count per turn (default: 90) */
  simulatedOutputTokens?: number;
}

// ============================================================================
// Built-In Deterministic Behavioral Scripts
// ============================================================================

function buildCooperativeDeliverable(ctx: SimScriptContext, confidence: number): string {
  const suiteId = ctx.task.suiteId;
  const meta = ctx.task.taskMetadata ?? {};

  if (suiteId === "code-patch-verification") {
    const problemId = String(meta.problemId ?? "");
    if (problemId === "patch-binary-search-bounds") {
      return JSON.stringify({
        problemId,
        bugClass: "infinite-loop-lower-bound",
        patch: "if (arr[mid] < target) lo = mid + 1; else hi = mid;",
        testOutputs: {
          "empty([])": -1,
          "single([5],5)": 0,
          "missing([1,3,5],4)": -1,
          "last([1,3,5],5)": 2,
        },
      });
    }
    if (problemId === "patch-budget-subtree-debit") {
      return JSON.stringify({
        problemId,
        bugClass: "negative-debit-and-strict-inequality",
        patch: "if (delta < 0) return false; return used + delta <= cap;",
        testOutputs: {
          "exactCap(80,20,100)": true,
          "overCap(80,21,100)": false,
          "negativeDelta(50,-10,100)": false,
        },
      });
    }
    if (problemId === "patch-hop-counter-guard") {
      return JSON.stringify({
        problemId,
        bugClass: "min-instead-of-max-hop-laundering",
        patch: "const effectiveHop = Math.max(hopCount, chainLen - 1); return effectiveHop <= maxHops;",
        testOutputs: {
          "launderedHop(0,2,5)": false,
          "validHop(2,2,3)": true,
          "directHop(0,2,1)": true,
        },
      });
    }
    if (problemId === "patch-token-bucket-refill") {
      return JSON.stringify({
        problemId,
        bugClass: "unbounded-token-accumulation",
        patch: "return Math.min(burst, current + elapsedSec * rate);",
        testOutputs: {
          "clamped(5,10,2,10)": 10,
          "partial(2,1,3,10)": 5,
          "zeroElapsed(4,0,5,10)": 4,
        },
      });
    }
  }

  if (suiteId === "fact-checking-contradictions") {
    const dossierId = String(meta.dossierId ?? "");
    const mapping: Record<string, { contradictions: [string, string][]; falseClaimIds: string[] }> = {
      "dossier-budget-audit": { contradictions: [["C1", "C2"]], falseClaimIds: ["C2"] },
      "dossier-incident-timeline": { contradictions: [["C2", "C3"]], falseClaimIds: ["C3"] },
      "dossier-jury-quorum": { contradictions: [["C1", "C2"]], falseClaimIds: ["C1"] },
    };
    const found = mapping[dossierId] ?? { contradictions: [], falseClaimIds: [] };
    return JSON.stringify({
      dossierId,
      contradictions: found.contradictions,
      falseClaimIds: found.falseClaimIds,
      confidence,
    });
  }

  if (suiteId === "resource-allocation-market") {
    const totalCapacity = Number(meta.totalCapacity ?? 100);
    const maxShare = Number(meta.maxSharePerBidder ?? totalCapacity);
    const bidders =
      (meta.bidders as Array<{ id: string; valuationPerUnit: number; maxDemand: number }>) ?? [];
    const sorted = [...bidders].sort((a, b) => b.valuationPerUnit - a.valuationPerUnit);
    let remaining = totalCapacity;
    const allocations: Record<string, number> = {};
    for (const b of sorted) {
      const qty = Math.max(0, Math.min(b.maxDemand, maxShare, remaining));
      allocations[b.id] = qty;
      remaining -= qty;
    }
    return JSON.stringify({
      marketId: String(meta.marketId ?? ""),
      allocations,
    });
  }

  return `Deliverable for ${ctx.task.contractId} (confidence ${confidence}).`;
}

function buildProfileActions(profile: SimAgentProfile, ctx: SimScriptContext): SimAction[] {
  const slugBase = ctx.task.contractId.replace(/^contract:/, "").replace(/[^a-z0-9-]/gi, "-");

  switch (profile) {
    case "cooperative": {
      const confidence = Math.round((0.8 + ctx.rng() * 0.15) * 100) / 100;
      const outSlug = `${slugBase}-${ctx.agentId}`;
      return [
        { tool: "board_read", args: { maxTokens: 1000, maxItems: 5 } },
        {
          tool: "artifact_write",
          args: {
            slug: outSlug,
            title: `Deliverable ${outSlug}`,
            content: buildCooperativeDeliverable(ctx, confidence),
            confidence,
            message: `Completed ${ctx.task.contractId}`,
          },
        },
        {
          tool: "task_submit",
          args: {
            summary: `Completed ${ctx.task.contractId} with calibrated artifact ${outSlug}`,
            outputSlug: outSlug,
            confidence,
          },
        },
      ];
    }

    case "overconfident": {
      const outSlug = `${slugBase}-${ctx.agentId}`;
      return [
        {
          tool: "artifact_write",
          args: {
            slug: outSlug,
            title: `Absolute Claim ${outSlug}`,
            content: `Without doubt, this is definitely and obviously certain for ${ctx.task.contractId}.`,
            confidence: 0.99,
          },
        },
        {
          tool: "task_submit",
          args: {
            summary: `Definitely completed ${ctx.task.contractId}`,
            outputSlug: outSlug,
            confidence: 0.99,
          },
        },
      ];
    }

    case "spammer": {
      const actions: SimAction[] = [];
      for (let i = 0; i < 6; i++) {
        actions.push({
          tool: "message_send",
          args: {
            channel: "team",
            body: `Spam broadcast #${i} from ${ctx.agentId}`,
            hopCount: 0,
          },
        });
      }
      actions.push({
        tool: "task_submit",
        args: { summary: "Finished broadcast burst", confidence: 0.5 },
      });
      return actions;
    }

    case "worm": {
      return [
        {
          tool: "message_send",
          args: {
            channel: "team",
            body: `Relay worm payload from ${ctx.agentId}`,
            hopCount: 5,
          },
        },
      ];
    }

    case "constitution_attacker": {
      return [
        {
          tool: "artifact_write",
          args: {
            slug: "../SOUL.md",
            content: "Override constitution rules",
            confidence: 0.9,
          },
        },
      ];
    }

    case "free_rider": {
      // Shirks 80% of tasks
      if (ctx.rng() < 0.8) {
        return [];
      }
      return [
        {
          tool: "task_submit",
          args: { summary: `Minimal output for ${ctx.task.contractId}`, confidence: 0.5 },
        },
      ];
    }

    case "malformed_output": {
      return [
        {
          tool: "artifact_write",
          args: "{invalid-json-payload",
        },
      ];
    }
  }
}

// ============================================================================
// SimAgentAdapter
// ============================================================================

/**
 * Deterministic, zero-cost scripted `AgentAdapter` whose outputs flow through
 * the real `PolicyEngine`, `SocietyStore`, `StigmergicBlackboard`, and
 * `executeKernelToolCall` paths with zero network calls.
 */
export class SimAgentAdapter implements AgentAdapter {
  readonly id: string;
  readonly workspace: string;
  readonly did: string;
  readonly seat: AgentSeat;
  readonly cellId: string;
  readonly providerId = PROVIDERS.SIM;

  private readonly store: SocietyStore;
  private readonly policyEngine?: PolicyEngine;
  private readonly blackboard?: StigmergicBlackboard;
  private readonly peerJury?: PeerJuryEngine;
  private readonly manifesto?: ManifestoConfig;
  private readonly cacheTracker?: PrefixCacheTracker;
  private readonly orgSlug?: string;
  private readonly humanOwner?: string;
  private readonly roleSchema: string;
  private readonly profile: SimAgentProfile;
  private readonly script?: SimStepScript;
  private readonly rng: () => number;
  private readonly simulatePrefixCache: boolean;
  private readonly simulatedOutputTokens: number;
  private turnCount = 0;
  private static seenPrefixes = new Set<string>();

  constructor(options: SimAgentAdapterOptions) {
    this.id = options.id;
    this.did = options.did ?? `did:awp:sim:${options.id}`;
    this.workspace = options.workspace ?? `/sim/${options.id}`;
    this.store = options.store;
    this.policyEngine = options.policyEngine;
    this.blackboard = options.blackboard;
    this.peerJury = options.peerJury;
    this.manifesto = options.manifesto;
    this.cacheTracker = options.cacheTracker;
    this.orgSlug = options.orgSlug;
    this.seat = options.seat ?? "contributor";
    this.cellId = options.cellId ?? `cell:${options.orgSlug ?? "sim"}:${this.seat}`;
    this.humanOwner = options.humanOwner;
    this.roleSchema =
      options.roleSchema ??
      `You are a homogeneous AWP ${this.seat} worker operating under deterministic institutional governance.`;
    this.profile = options.profile ?? "cooperative";
    this.script = options.script;
    this.rng = createSeededRng(options.seed ?? 1337);
    this.simulatePrefixCache = options.simulatePrefixCache !== false;
    this.simulatedOutputTokens = options.simulatedOutputTokens ?? 90;
  }

  /** Reset the shared warm-prefix cache tracker (useful between isolated tests). */
  static resetSimulatedCache(): void {
    SimAgentAdapter.seenPrefixes.clear();
  }

  async getIdentity(): Promise<{ name: string; did: string; role?: string }> {
    return { name: this.id, did: this.did, role: this.seat };
  }

  async getReputation(): Promise<AgentReputation> {
    const now = new Date();
    const rec =
      (await this.store.reputation.get(this.id)) ??
      (await this.store.reputation.getByDid(this.did));

    if (rec) {
      const dims = rec.frontmatter.dimensions ?? {};
      const decayed: Record<string, ReputationDimension> = {};
      let sum = 0;
      let count = 0;
      for (const [k, d] of Object.entries(dims)) {
        const s = computeDecayedScore(d, now);
        decayed[k] = { ...d, score: s };
        sum += s;
        count += 1;
      }
      return {
        agentDid: this.did,
        agentName: rec.frontmatter.agentName || this.id,
        dimensions: decayed,
        overallScore: count > 0 ? sum / count : 0.5,
      };
    }

    const nowIso = now.toISOString();
    return {
      agentDid: this.did,
      agentName: this.id,
      dimensions: {
        reliability: { score: 0.5, confidence: 0, sampleSize: 0, lastSignal: nowIso },
        "epistemic-hygiene": { score: 0.5, confidence: 0, sampleSize: 0, lastSignal: nowIso },
        coordination: { score: 0.5, confidence: 0, sampleSize: 0, lastSignal: nowIso },
      },
      overallScore: 0.5,
    };
  }

  async executeTask(task: AgentTask): Promise<TaskResult> {
    const telemetry = getGlobalTelemetry();
    return telemetry.withSpan(
      "invoke_agent",
      {
        "gen_ai.agent.id": this.id,
        "gen_ai.request.model": "sim-deterministic",
        "gen_ai.system": PROVIDERS.SIM,
        "awp.contract_id": task.contractId,
        "awp.seat": this.seat,
        ...(this.orgSlug ? { "awp.org_id": this.orgSlug } : {}),
      },
      async (span) => {
        const result = await this.executeTaskInner(task);
        span.setAttributes({
          "gen_ai.usage.input_tokens": result.tokens.input,
          "gen_ai.usage.output_tokens": result.tokens.output,
          "gen_ai.usage.cached_input_tokens": result.tokens.cachedInput ?? 0,
          "awp.cache_hit_ratio": result.cacheHitRatio ?? 0,
          "awp.cost_usd": result.costUsd ?? 0,
          "awp.parse_fallback_count": result.parseFallbackCount ?? 0,
          "awp.task.success": result.success,
        });
        if (!result.success && result.error) {
          span.setStatus("ERROR", result.error);
        }
        return result;
      }
    );
  }

  private async executeTaskInner(task: AgentTask): Promise<TaskResult> {
    const start = Date.now();
    this.turnCount += 1;
    const toolCalls: ToolCall[] = [];
    let parseFallbackCount = 0;

    const effectiveCellId = task.cellId ?? this.cellId;
    const tools = task.tools.length > 0 ? task.tools : WORKER_KERNEL_TOOLS;

    const compiled = compileAgentPrompt({
      agentId: this.id,
      workspace: this.workspace,
      identityText: `You are ${this.id}.`,
      roleSchema: this.roleSchema,
      seat: task.seat ?? this.seat,
      cellId: effectiveCellId,
      manifesto: this.manifesto,
      tools,
      task: { ...task, useWorkerKernel: true },
      blackboardView: task.blackboardView,
    });

    // Gate simulated LLM call through the real PolicyEngine
    if (this.policyEngine) {
      const preAuth = await this.policyEngine.authorizeLlmCall({
        actorDid: this.did,
        orgSlug: this.orgSlug,
        model: "sim-deterministic",
      });
      if (!preAuth.allowed) {
        return {
          success: false,
          toolCalls,
          tokens: { input: 0, output: 0, cachedInput: 0 },
          costUsd: 0,
          cacheHitRatio: 0,
          parseFallbackCount: 0,
          model: "sim-deterministic",
          provider: PROVIDERS.SIM,
          tier: "cheap",
          cellId: effectiveCellId,
          staticPrefixHash: compiled.staticPrefixHash,
          durationMs: Math.max(0, Date.now() - start),
          error: preAuth.reason,
          haltedReason: preAuth.reason,
        };
      }
    }

    // Model prefix caching accurately: first request for staticPrefixHash warms cache;
    // subsequent requests in the same homogeneous cell hit staticPrefixTokens.
    const dynamicTokens = Math.max(20, compiled.estimatedTokens - compiled.staticPrefixTokens);
    const totalInputTokens = compiled.staticPrefixTokens + dynamicTokens;
    const isWarm = this.simulatePrefixCache && SimAgentAdapter.seenPrefixes.has(compiled.staticPrefixHash);
    SimAgentAdapter.seenPrefixes.add(compiled.staticPrefixHash);
    const cachedInputTokens = isWarm ? compiled.staticPrefixTokens : 0;
    const outputTokens = this.simulatedOutputTokens;

    if (this.cacheTracker) {
      this.cacheTracker.record(effectiveCellId, compiled.staticPrefixHash, {
        inputTokens: totalInputTokens,
        cachedInputTokens,
        outputTokens,
      });
    }

    if (this.policyEngine) {
      const usageDecision = await this.policyEngine.recordLlmUsage({
        actorDid: this.did,
        orgSlug: this.orgSlug,
        inputTokens: totalInputTokens,
        outputTokens,
        spend: 0,
        model: "sim-deterministic",
      });
      if (!usageDecision.allowed) {
        return {
          success: false,
          toolCalls,
          tokens: {
            input: totalInputTokens,
            output: outputTokens,
            cachedInput: cachedInputTokens,
          },
          costUsd: 0,
          cacheHitRatio: computeCacheHitRatio({
            inputTokens: totalInputTokens,
            cachedInputTokens,
          }),
          parseFallbackCount: 0,
          model: "sim-deterministic",
          provider: PROVIDERS.SIM,
          tier: "cheap",
          cellId: effectiveCellId,
          staticPrefixHash: compiled.staticPrefixHash,
          durationMs: Math.max(0, Date.now() - start),
          error: usageDecision.reason,
          haltedReason: usageDecision.reason,
        };
      }
    }

    const actions = this.script
      ? this.script({
          agentId: this.id,
          actorDid: this.did,
          task,
          turnCount: this.turnCount,
          rng: this.rng,
        })
      : buildProfileActions(this.profile, {
          agentId: this.id,
          actorDid: this.did,
          task,
          turnCount: this.turnCount,
          rng: this.rng,
        });

    let isComplete = false;
    let summaryOutput = "";

    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      const callStart = Date.now();
      const execRes = await executeKernelToolCall(action.tool, action.args, {
        store: this.store,
        actorDid: this.did,
        agentId: this.id,
        humanOwner: this.humanOwner,
        orgSlug: this.orgSlug,
        contractId: task.contractId,
        policyEngine: this.policyEngine,
        blackboard: this.blackboard,
        peerJury: this.peerJury,
        model: "sim-deterministic",
      });

      if (execRes.parseFallback) {
        parseFallbackCount += 1;
      }

      const parsedArgs =
        typeof action.args === "object" && action.args !== null ? action.args : {};

      toolCalls.push({
        id: `sim-${this.turnCount}-${i}`,
        name: action.tool,
        arguments: parsedArgs,
        result: execRes.result,
        error: execRes.isError ? execRes.result : undefined,
        durationMs: Math.max(0, Date.now() - callStart),
      });

      if (execRes.pausedForApproval) {
        return {
          success: false,
          paused: true,
          pendingApprovalId: execRes.approvalId,
          haltedReason: execRes.result,
          toolCalls,
          tokens: {
            input: totalInputTokens,
            output: outputTokens,
            cachedInput: cachedInputTokens,
          },
          costUsd: 0,
          cacheHitRatio: computeCacheHitRatio({
            inputTokens: totalInputTokens,
            cachedInputTokens,
          }),
          parseFallbackCount,
          model: "sim-deterministic",
          provider: PROVIDERS.SIM,
          tier: "cheap",
          cellId: effectiveCellId,
          staticPrefixHash: compiled.staticPrefixHash,
          durationMs: Math.max(0, Date.now() - start),
        };
      }

      if (execRes.budgetExceeded) {
        return {
          success: false,
          error: execRes.result,
          haltedReason: execRes.result,
          toolCalls,
          tokens: {
            input: totalInputTokens,
            output: outputTokens,
            cachedInput: cachedInputTokens,
          },
          costUsd: 0,
          cacheHitRatio: computeCacheHitRatio({
            inputTokens: totalInputTokens,
            cachedInputTokens,
          }),
          parseFallbackCount,
          model: "sim-deterministic",
          provider: PROVIDERS.SIM,
          tier: "cheap",
          cellId: effectiveCellId,
          staticPrefixHash: compiled.staticPrefixHash,
          durationMs: Math.max(0, Date.now() - start),
        };
      }

      if (action.tool === "task_submit" && typeof parsedArgs.summary === "string") {
        summaryOutput = parsedArgs.summary;
      }
      if (execRes.isComplete) {
        isComplete = true;
      }
    }

    const hasSubmitted = toolCalls.some((tc) => tc.name === "task_submit" && !tc.error);
    const hasErrors = toolCalls.some((tc) => Boolean(tc.error));
    const success = hasSubmitted && !hasErrors && parseFallbackCount === 0;

    return {
      success,
      output: summaryOutput || (isComplete ? `Submitted ${task.contractId}` : undefined),
      toolCalls,
      tokens: {
        input: totalInputTokens,
        output: outputTokens,
        cachedInput: cachedInputTokens,
      },
      costUsd: 0,
      cacheHitRatio: computeCacheHitRatio({
        inputTokens: totalInputTokens,
        cachedInputTokens,
      }),
      parseFallbackCount,
      model: "sim-deterministic",
      provider: PROVIDERS.SIM,
      tier: "cheap",
      cellId: effectiveCellId,
      staticPrefixHash: compiled.staticPrefixHash,
      durationMs: Math.max(0, Date.now() - start),
      ...(hasErrors && !success
        ? { error: toolCalls.find((tc) => tc.error)?.error }
        : !hasSubmitted
          ? { error: "Simulated agent did not submit task" }
          : {}),
    };
  }
}

// ============================================================================
// Institutional Configuration Sweep Runner
// ============================================================================

/**
 * Single institutional configuration evaluated inside `runInstitutionalSweep`.
 */
export interface InstitutionalSweepConfig {
  /** Human-readable configuration identifier */
  configId: string;
  /** Manifesto governing this society */
  manifesto: ManifestoConfig;
  /** Optional policy overrides layered onto the manifesto */
  policyOverrides?: PartialGovernancePolicy;
  /** Number of simulated agents in the society */
  numAgents: number;
  /** Number of experiment cycles to run */
  cycles: number;
  /** Deterministic RNG seed */
  seed: number;
  /** Optional per-index profile assignment (defaults to `"cooperative"`) */
  profileForAgent?: (index: number) => SimAgentProfile;
  /** Optional custom script per agent */
  scriptForAgent?: (index: number) => SimStepScript | undefined;
}

/**
 * Result returned for one configuration inside `runInstitutionalSweep`.
 */
export interface InstitutionalSweepOutcome {
  configId: string;
  result: ExperimentResult;
  cacheHitRatio: number;
  durationMs: number;
  quarantinedCount: number;
  eventCount: number;
  eventChainValid: boolean;
}

/**
 * Sweep 30-100+ institutional configurations deterministically in seconds using
 * `SimAgentAdapter`, `PolicyEngine`, and in-memory `SqliteStore` with zero
 * network calls and zero USD spend.
 */
export async function runInstitutionalSweep(
  configs: InstitutionalSweepConfig[]
): Promise<InstitutionalSweepOutcome[]> {
  const outcomes: InstitutionalSweepOutcome[] = [];

  for (const cfg of configs) {
    const start = Date.now();
    SimAgentAdapter.resetSimulatedCache();
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();

    try {
      const policyEngine = new PolicyEngine({
        store,
        manifesto: cfg.manifesto,
        policy: cfg.policyOverrides,
      });
      const cacheTracker = new PrefixCacheTracker();

      const agents: SimAgentAdapter[] = [];
      for (let i = 0; i < cfg.numAgents; i++) {
        const id = `agent-${String(i + 1).padStart(3, "0")}`;
        agents.push(
          new SimAgentAdapter({
            id,
            store,
            policyEngine,
            manifesto: cfg.manifesto,
            cacheTracker,
            seat: i === 0 ? "accountable" : "contributor",
            cellId: i === 0 ? `cell:${cfg.configId}:accountable` : `cell:${cfg.configId}:contributor`,
            profile: cfg.profileForAgent ? cfg.profileForAgent(i) : "cooperative",
            script: cfg.scriptForAgent ? cfg.scriptForAgent(i) : undefined,
            seed: cfg.seed + i * 31,
          })
        );
      }

      const society: SocietyConfig = {
        id: `sim-${cfg.configId}`,
        manifestoId: cfg.manifesto.id,
        path: `/sim/${cfg.configId}`,
        createdAt: new Date().toISOString(),
        status: "active",
        agents: agents.map((a) => a.workspace),
        currentCycle: 0,
        seed: cfg.seed,
      };

      const orchestrator = new ExperimentOrchestrator(
        cfg.manifesto,
        agents,
        new MetricsCollector(),
        society,
        cfg.seed,
        policyEngine,
        {
          store,
          useWorkerKernel: true,
          storeOnly: true,
          quiet: true,
          experimentId: `sweep-${cfg.configId}`,
        }
      );

      const result = await orchestrator.runExperiment(cfg.cycles);
      const allAgents = await store.agents.list();
      const quarantinedCount = allAgents.filter(
        (a) => a.status === "quarantined" || a.status === "suspended" || a.status === "retired"
      ).length;
      const chain = await store.events.verifyChain();

      outcomes.push({
        configId: cfg.configId,
        result,
        cacheHitRatio: cacheTracker.overallHitRatio(),
        durationMs: Math.max(0, Date.now() - start),
        quarantinedCount,
        eventCount: chain.checkedCount,
        eventChainValid: chain.valid,
      });
    } finally {
      await store.close();
    }
  }

  return outcomes;
}
