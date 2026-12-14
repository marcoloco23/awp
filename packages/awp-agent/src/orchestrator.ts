/**
 * Bounded-concurrency, checkpointed Experiment Orchestrator.
 *
 * Runs experiment cycles under deterministic `PolicyEngine` governance over a
 * sharded `FleetScheduler` honoring `maxConcurrentTasks`, per-provider
 * token-bucket rate limits, 429/5xx exponential backoff with jitter,
 * event-driven agent activation (no polling idle agents), and durable
 * cycle/task-level checkpoint & resume with zero duplicate side effects.
 */

import { dirname, join } from "node:path";
import { AWP_VERSION, RDP_VERSION } from "@agent-workspace/core";
import type { DelegationContractFrontmatter, ReputationSignal } from "@agent-workspace/core";
import {
  SqliteStore,
  withWorkspaceStore,
  type SocietyStore,
  type StigmergicBlackboard,
} from "@agent-workspace/store";
import type {
  AgentAdapter,
  ManifestoConfig,
  CycleResult,
  ExperimentResult,
  AgentTask,
  TaskResult,
  SocietyConfig,
} from "./types.js";
import { MetricsCollector } from "./metrics.js";
import { AWP_TOOLS } from "./tools.js";
import { WORKER_KERNEL_TOOLS } from "./worker-kernel.js";
import { detectAntiPatterns, type AntiPatternContext } from "./anti-patterns.js";
import { PolicyEngine } from "./policy-engine.js";
import {
  FleetScheduler,
  type FleetSchedulerStats,
  type RetryPolicy,
  type TokenBucketConfig,
} from "./scheduler.js";
import type { TieredModelRouter } from "./model-router.js";
import { buildExperimentManifest, type ExperimentSchedulerMode } from "./manifest.js";
import { getGlobalTelemetry, type AwpTelemetry } from "./telemetry.js";
import {
  computeBrierEpistemicScore,
  computeProtocolCoordinationScore,
  createDefaultVerifiableSuite,
  extractReportedConfidence,
  type TaskSuite,
  type VerifiableTaskItem,
} from "./task-suites.js";

// ============================================================================
// Durable Checkpoint Types
// ============================================================================

/**
 * Durable record of a single completed task inside an active cycle checkpoint.
 */
export interface TaskExecutionCheckpoint {
  contractId: string;
  agentId: string;
  result: TaskResult;
  reputationUpdated: boolean;
}

/**
 * Planned contract assignment persisted before task execution begins.
 */
export interface PlannedContractCheckpoint {
  index: number;
  slug: string;
  id: string;
  agentId: string;
  description: string;
  /** Pluggable verifiable task item generated for this contract */
  suiteTask?: VerifiableTaskItem;
}

/**
 * Mid-cycle durable checkpoint state enabling idempotent kill-and-resume.
 */
export interface ActiveCycleCheckpoint {
  cycleNumber: number;
  phase: "planned" | "executing" | "completed";
  startedAt: string;
  contracts: PlannedContractCheckpoint[];
  completedTasks: Record<string, TaskExecutionCheckpoint>;
}

/**
 * Experiment-level durable checkpoint persisted in `SocietyStore.documents`.
 */
export interface ExperimentCheckpoint {
  experimentId: string;
  societyId: string;
  manifestoId: string;
  startedAt: string;
  completedCycles: CycleResult[];
  activeCycle?: ActiveCycleCheckpoint;
  consecutiveLowReliability: Record<string, number>;
  updatedAt: string;
}

/**
 * Error thrown when an experiment run is cleanly preempted mid-cycle after
 * flushing its durable checkpoint.
 */
export class ExperimentAbortedError extends Error {
  constructor(
    message: string,
    public readonly experimentId: string,
    public readonly cycleNumber: number
  ) {
    super(message);
    this.name = "ExperimentAbortedError";
  }
}

/**
 * Advanced execution options for `ExperimentOrchestrator`.
 */
export interface OrchestratorOptions {
  /** Shared backing `SocietyStore` for durable checkpoints, contracts, and EventLog */
  store?: SocietyStore;
  /** Optional `StigmergicBlackboard` for bounded worker views */
  blackboard?: StigmergicBlackboard;
  /** Optional `TieredModelRouter` for OGP seat-based routing metadata */
  modelRouter?: TieredModelRouter;
  /** Pluggable verifiable task suite (defaults to composite verifiable benchmark suite) */
  taskSuite?: TaskSuite;
  /** Scheduler mode recorded in `ExperimentManifest` */
  schedulerMode?: ExperimentSchedulerMode;
  /** Optional OpenTelemetry GenAI tracer (no-op unless enabled via OTEL_* env vars) */
  telemetry?: AwpTelemetry;
  /** Number of worker shards in `FleetScheduler` */
  shardCount?: number;
  /** Per-provider token-bucket rate-limit configs */
  rateLimits?: Record<string, TokenBucketConfig>;
  /** 429 / 5xx exponential backoff retry policy */
  retryPolicy?: Partial<RetryPolicy>;
  /** Expose the minimal 7-tool `WORKER_KERNEL_TOOLS` instead of legacy `AWP_TOOLS` */
  useWorkerKernel?: boolean;
  /** Keep contracts, reputation, and results in `SocietyStore` without per-task disk sync (fast sweep mode) */
  storeOnly?: boolean;
  /** Suppress per-task console logging (recommended for large sweeps) */
  quiet?: boolean;
  /** Durable experiment ID used for checkpoint persistence & resume */
  experimentId?: string;
  /** Resume from existing checkpoint for `experimentId` when present */
  resumeFromCheckpoint?: boolean;
  /** Optional abort signal for mid-cycle preemption tests */
  signal?: AbortSignal;
  /** Injectable sleep for deterministic scheduler tests */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable clock for deterministic scheduler tests */
  now?: () => number;
  /** Optional callback fired after each task completes and checkpoints */
  onTaskCheckpointed?: (info: {
    experimentId: string;
    cycleNumber: number;
    contractId: string;
    agentId: string;
    completedCount: number;
    totalCount: number;
  }) => void | Promise<void>;
}

function checkpointDocKey(experimentId: string): string {
  return `checkpoints/${experimentId}.json`;
}

function checkpointCycleDocKey(experimentId: string, cycleNumber: number): string {
  return `checkpoints/${experimentId}/cycle-${cycleNumber}.json`;
}

function checkpointTaskDocKey(
  experimentId: string,
  cycleNumber: number,
  contractId: string
): string {
  return `checkpoints/${experimentId}/cycle-${cycleNumber}/task-${contractId}.json`;
}

/**
 * Compute average pairwise Kendall tau rank correlation across voters when
 * multi-option ballots with rankings exist; returns 0 when insufficient ballots exist.
 */
function computeMeanPairwiseKendallTau(rankings: string[][]): number {
  if (rankings.length < 2) return 0;
  let totalTau = 0;
  let pairs = 0;

  for (let i = 0; i < rankings.length; i++) {
    for (let j = i + 1; j < rankings.length; j++) {
      const a = rankings[i];
      const b = rankings[j];
      const posB = new Map(b.map((opt, idx) => [opt, idx]));
      const shared = a.filter((opt) => posB.has(opt));
      const m = shared.length;
      if (m < 2) continue;

      let concordant = 0;
      let discordant = 0;
      for (let p = 0; p < m; p++) {
        for (let q = p + 1; q < m; q++) {
          const rankBp = posB.get(shared[p])!;
          const rankBq = posB.get(shared[q])!;
          if (rankBp < rankBq) concordant++;
          else if (rankBp > rankBq) discordant++;
        }
      }
      const denom = (m * (m - 1)) / 2;
      if (denom > 0) {
        totalTau += (concordant - discordant) / denom;
        pairs++;
      }
    }
  }

  return pairs > 0 ? Math.round((totalTau / pairs) * 10000) / 10000 : 0;
}

/**
 * Orchestrates experiment execution over a sharded, bounded-concurrency
 * `FleetScheduler` with deterministic `PolicyEngine` physics, pluggable
 * verifiable task suites, immutable `ExperimentManifest` emission, and durable
 * cycle/task-level checkpointing and resume.
 */
export class ExperimentOrchestrator {
  private cycles: CycleResult[] = [];
  private random: () => number;
  private policyEngine?: PolicyEngine;
  private ownedStore?: SqliteStore;
  private policyInitialized = false;
  private consecutiveLowReliability = new Map<string, number>();
  private lastSchedulerStats?: FleetSchedulerStats;
  private activeExperimentId?: string;
  private experimentStartedAt?: string;
  private readonly options: OrchestratorOptions;
  private readonly taskSuite: TaskSuite;
  private readonly observedModels = new Set<string>();
  private readonly observedPromptHashes: Record<string, string> = {};

  constructor(
    private readonly manifesto: ManifestoConfig,
    private readonly agents: AgentAdapter[],
    private readonly metrics: MetricsCollector,
    private readonly societyConfig: SocietyConfig,
    private readonly seed?: number,
    policyEngine?: PolicyEngine,
    options?: OrchestratorOptions
  ) {
    this.random = seed !== undefined ? this.seededRandom(seed) : Math.random;
    this.policyEngine = policyEngine;
    this.options = options ?? {};
    this.taskSuite = options?.taskSuite ?? createDefaultVerifiableSuite();
    this.activeExperimentId = options?.experimentId;
  }

  private log(msg: string): void {
    if (!this.options.quiet) {
      console.log(msg);
    }
  }

  /**
   * Return the active `PolicyEngine` governing this orchestrator (once initialized).
   */
  getPolicyEngine(): PolicyEngine | undefined {
    return this.policyEngine;
  }

  /**
   * Return the `FleetScheduler` telemetry from the most recently executed cycle.
   */
  getLastSchedulerStats(): FleetSchedulerStats | undefined {
    return this.lastSchedulerStats;
  }

  /**
   * Load a persisted durable `ExperimentCheckpoint` from the backing `SocietyStore`,
   * rehydrating split per-cycle and per-task checkpoint documents transparently while
   * remaining backward-compatible with legacy inline checkpoints.
   */
  async loadCheckpoint(experimentId: string): Promise<ExperimentCheckpoint | null> {
    const engine = await this.ensurePolicyEngine();
    const store = engine.getStore();
    const doc = await store.documents.get(checkpointDocKey(experimentId));
    if (!doc) return null;

    const raw = JSON.parse(doc.body) as ExperimentCheckpoint & {
      completedCycleNumbers?: number[];
    };

    if (Array.isArray(raw.completedCycleNumbers)) {
      const hydratedCycles: CycleResult[] = [];
      for (const cycleNum of raw.completedCycleNumbers) {
        const cycleDoc = await store.documents.get(
          checkpointCycleDocKey(experimentId, cycleNum)
        );
        if (cycleDoc) {
          hydratedCycles.push(JSON.parse(cycleDoc.body) as CycleResult);
        }
      }
      raw.completedCycles = hydratedCycles;
      delete raw.completedCycleNumbers;
    }

    if (raw.activeCycle) {
      const completedTasks: Record<string, TaskExecutionCheckpoint> = {
        ...(raw.activeCycle.completedTasks ?? {}),
      };
      for (const contract of raw.activeCycle.contracts) {
        if (completedTasks[contract.id]) continue;
        const taskDoc = await store.documents.get(
          checkpointTaskDocKey(experimentId, raw.activeCycle.cycleNumber, contract.id)
        );
        if (taskDoc) {
          completedTasks[contract.id] = JSON.parse(
            taskDoc.body
          ) as TaskExecutionCheckpoint;
        }
      }
      raw.activeCycle.completedTasks = completedTasks;
    }

    return raw;
  }

  /**
   * Persist an immutable completed cycle document once at cycle completion.
   */
  private async saveCompletedCycle(
    experimentId: string,
    cycleResult: CycleResult
  ): Promise<void> {
    const engine = await this.ensurePolicyEngine();
    const store = engine.getStore();
    const nowIso = new Date().toISOString();
    await store.documents.upsert({
      key: checkpointCycleDocKey(experimentId, cycleResult.cycleNumber),
      docType: "experiment-checkpoint-cycle",
      frontmatter: {
        experimentId,
        cycleNumber: cycleResult.cycleNumber,
      },
      body: JSON.stringify(cycleResult),
      updatedAt: nowIso,
    });
  }

  /**
   * Persist a single completed task checkpoint entry in O(1) without re-serializing
   * prior cycles or sibling tasks.
   */
  private async saveTaskCheckpoint(
    experimentId: string,
    cycleNumber: number,
    entry: TaskExecutionCheckpoint
  ): Promise<void> {
    const engine = await this.ensurePolicyEngine();
    const store = engine.getStore();
    const nowIso = new Date().toISOString();
    await store.documents.upsert({
      key: checkpointTaskDocKey(experimentId, cycleNumber, entry.contractId),
      docType: "experiment-checkpoint-task",
      frontmatter: {
        experimentId,
        cycleNumber,
        contractId: entry.contractId,
        agentId: entry.agentId,
      },
      body: JSON.stringify(entry),
      updatedAt: nowIso,
    });
  }

  private async saveCheckpoint(
    checkpoint: ExperimentCheckpoint,
    appendEvent = true
  ): Promise<void> {
    const engine = await this.ensurePolicyEngine();
    const store = engine.getStore();
    const nowIso = new Date().toISOString();
    checkpoint.updatedAt = nowIso;

    const compactPayload = {
      experimentId: checkpoint.experimentId,
      societyId: checkpoint.societyId,
      manifestoId: checkpoint.manifestoId,
      startedAt: checkpoint.startedAt,
      completedCycles: [] as CycleResult[],
      completedCycleNumbers: checkpoint.completedCycles.map((c) => c.cycleNumber),
      ...(checkpoint.activeCycle
        ? {
            activeCycle: {
              ...checkpoint.activeCycle,
              completedTasks: {},
            },
          }
        : {}),
      consecutiveLowReliability: checkpoint.consecutiveLowReliability,
      updatedAt: checkpoint.updatedAt,
    };

    await store.documents.upsert({
      key: checkpointDocKey(checkpoint.experimentId),
      docType: "experiment-checkpoint",
      frontmatter: {
        experimentId: checkpoint.experimentId,
        societyId: checkpoint.societyId,
        completedCycles: checkpoint.completedCycles.length,
        activeCycleNumber: checkpoint.activeCycle?.cycleNumber ?? null,
        activePhase: checkpoint.activeCycle?.phase ?? "idle",
      },
      body: JSON.stringify(compactPayload),
      updatedAt: nowIso,
    });

    if (appendEvent) {
      await store.events.append({
        type: "CYCLE_CHECKPOINT_SAVED",
        actorDid: "system:orchestrator",
        timestamp: nowIso,
        payload: {
          experimentId: checkpoint.experimentId,
          completedCycles: checkpoint.completedCycles.length,
          activeCycleNumber: checkpoint.activeCycle?.cycleNumber,
          activePhase: checkpoint.activeCycle?.phase ?? "completed",
          completedTasksInCycle: checkpoint.activeCycle
            ? Object.keys(checkpoint.activeCycle.completedTasks).length
            : 0,
        },
      });
    }
  }

  /**
   * Lazily initialize the `PolicyEngine` and register participating agents up to
   * `policy.spawn.maxAgents` (enforcing `ManifestoConfig.constraints.maxAgents`).
   */
  private async ensurePolicyEngine(): Promise<PolicyEngine> {
    if (!this.policyEngine) {
      const store = this.options.store ?? new SqliteStore({ path: ":memory:" });
      if (!this.options.store) {
        this.ownedStore = store as SqliteStore;
        await this.ownedStore.initialize();
      }
      this.policyEngine = new PolicyEngine({
        store,
        manifesto: this.manifesto,
      });
    }

    if (!this.policyInitialized) {
      this.policyInitialized = true;
      const store = this.policyEngine.getStore();
      const now = new Date().toISOString();

      for (const agent of this.agents) {
        const existing = await store.agents.get(agent.id);
        if (existing) continue;

        const spawnDecision = await this.policyEngine.evaluateSpawnAgent({
          actorDid: agent.did,
          societyId: this.societyConfig.id,
          satisfiedBirthRequirements: this.policyEngine.getPolicy().lifecycle.birthRequires,
        });

        await store.agents.upsert({
          id: agent.id,
          did: agent.did,
          name: agent.id,
          societyId: this.societyConfig.id,
          ...(agent.seat ? { seat: agent.seat } : {}),
          status: spawnDecision.allowed ? "active" : "suspended",
          quarantineReason: spawnDecision.allowed ? undefined : spawnDecision.reason,
          immutableConstitution: true,
          workspacePath: agent.workspace,
          createdAt: now,
          updatedAt: now,
        });

        // Ensure baseline reputation record exists in store for storeOnly / sim agents
        const existingRep = await store.reputation.get(agent.id);
        if (!existingRep) {
          await store.reputation.upsert({
            slug: agent.id,
            frontmatter: {
              awp: AWP_VERSION,
              rdp: RDP_VERSION,
              type: "reputation-profile",
              id: `reputation:${agent.id}`,
              agentDid: agent.did,
              agentName: agent.id,
              lastUpdated: now,
              dimensions: {
                reliability: { score: 0.5, confidence: 0, sampleSize: 0, lastSignal: now },
                "epistemic-hygiene": { score: 0.5, confidence: 0, sampleSize: 0, lastSignal: now },
                coordination: { score: 0.5, confidence: 0, sampleSize: 0, lastSignal: now },
              },
              signals: [],
            },
            body: `# Reputation Profile: ${agent.id}\n`,
            updatedAt: now,
          });
        }
      }
    }

    return this.policyEngine;
  }

  /**
   * Create a seeded random number generator.
   */
  private seededRandom(seed: number): () => number {
    let s = seed;
    return () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
  }

  /**
   * Run a single experiment cycle over the sharded `FleetScheduler` with
   * deterministic policy enforcement and durable task/cycle checkpointing.
   */
  async runCycle(checkpoint?: ExperimentCheckpoint): Promise<CycleResult> {
    const engine = await this.ensurePolicyEngine();
    const policy = engine.getPolicy();
    const cycleNumber = this.cycles.length;
    const experimentId =
      checkpoint?.experimentId ??
      this.activeExperimentId ??
      `exp-${this.societyConfig.id}-inline`;

    this.log(`\n=== Cycle ${cycleNumber + 1} ===`);

    // Filter out quarantined, suspended, or retired agents
    const activeAgents: AgentAdapter[] = [];
    for (const agent of this.agents) {
      const statusDecision = await engine.checkAgentActive(agent.did);
      if (statusDecision.allowed) {
        activeAgents.push(agent);
      }
    }

    const agentById = new Map(this.agents.map((a) => [a.id, a]));

    // Collect initial reputations for all agents
    const reputations: Record<string, Awaited<ReturnType<AgentAdapter["getReputation"]>>> = {};
    for (const agent of this.agents) {
      reputations[agent.id] = await agent.getReputation();
      this.metrics.updateReputation(agent.id, reputations[agent.id]);
    }

    this.metrics.startCycle(reputations);

    if (activeAgents.length === 0) {
      const emptyCycle = this.metrics.completeCycle([]);
      this.cycles.push(emptyCycle);
      this.societyConfig.currentCycle = cycleNumber + 1;
      if (checkpoint) {
        checkpoint.completedCycles = [...this.cycles];
        checkpoint.activeCycle = undefined;
        await this.saveCheckpoint(checkpoint);
      }
      return emptyCycle;
    }

    // Restore planned contracts from durable checkpoint if resuming mid-cycle
    let activeCycleState: ActiveCycleCheckpoint;
    if (
      checkpoint?.activeCycle &&
      checkpoint.activeCycle.cycleNumber === cycleNumber &&
      checkpoint.activeCycle.phase !== "completed"
    ) {
      activeCycleState = checkpoint.activeCycle;
      this.log(
        `  Resuming cycle ${cycleNumber + 1} from checkpoint (${Object.keys(activeCycleState.completedTasks).length}/${activeCycleState.contracts.length} tasks already done)`
      );
    } else {
      const taskBudget = Math.min(
        this.manifesto.constraints.taskBudgetPerCycle,
        activeAgents.length
      );
      const plannedContracts = Array.from({ length: taskBudget }, (_, i) => {
        const slug = `cycle-${cycleNumber}-task-${i}`;
        return { index: i, slug, id: `contract:${slug}` };
      });

      const assignments = this.assignContracts(
        plannedContracts.map((c) => c.id),
        reputations,
        activeAgents
      );

      const assignedAgentByContract = new Map<string, AgentAdapter>();
      for (const [agentId, contractIds] of Object.entries(assignments)) {
        const agent = activeAgents.find((a) => a.id === agentId);
        if (!agent) continue;
        for (const contractId of contractIds) {
          assignedAgentByContract.set(contractId, agent);
        }
      }

      const plannedList: PlannedContractCheckpoint[] = [];
      let allocatedTrust = 0;

      for (const planned of plannedContracts) {
        const assignedAgent = assignedAgentByContract.get(planned.id);
        if (!assignedAgent) continue;

        const trustCheck = await engine.evaluateTrustBudget({
          actorDid: assignedAgent.did,
          allocatedTrust,
          requestedTrust: 1,
        });
        if (!trustCheck.allowed) {
          this.log(`  Trust budget cap reached; skipping ${planned.id}: ${trustCheck.reason}`);
          break;
        }
        allocatedTrust += 1;

        const generated = await this.generateContract(
          cycleNumber,
          planned.index,
          assignedAgent,
          activeAgents
        );
        plannedList.push({
          index: planned.index,
          slug: generated.slug,
          id: generated.id,
          agentId: assignedAgent.id,
          description: generated.description,
          suiteTask: generated.suiteTask,
        });
      }

      activeCycleState = {
        cycleNumber,
        phase: "executing",
        startedAt: new Date().toISOString(),
        contracts: plannedList,
        completedTasks: {},
      };

      if (checkpoint) {
        checkpoint.activeCycle = activeCycleState;
        await this.saveCheckpoint(checkpoint);
      }
    }

    const contractsCreated = activeCycleState.contracts.map((c) => c.id);
    this.log(`Created ${contractsCreated.length} contracts`);

    // Replay already-checkpointed task results into live cycle telemetry without re-executing
    const tokenUsageByAgent: Record<string, number> = {};
    const taskStatsByAgent: Record<string, { attempted: number; succeeded: number }> = {};

    for (const done of Object.values(activeCycleState.completedTasks)) {
      this.metrics.recordTask(done.contractId, done.agentId, done.result);
      const usedTokens = done.result.tokens.input + done.result.tokens.output;
      tokenUsageByAgent[done.agentId] = (tokenUsageByAgent[done.agentId] ?? 0) + usedTokens;
      const stats = (taskStatsByAgent[done.agentId] ??= { attempted: 0, succeeded: 0 });
      stats.attempted += 1;
      if (done.result.success) stats.succeeded += 1;
    }

    // Event-driven activation: enqueue ONLY unfinished assigned contracts (never poll idle agents)
    const maxConcurrency = Math.max(1, policy.spawn.maxConcurrentTasks);
    const scheduler = new FleetScheduler({
      maxConcurrentTasks: maxConcurrency,
      shardCount: this.options.shardCount,
      rateLimits: this.options.rateLimits,
      retryPolicy: this.options.retryPolicy,
      signal: this.options.signal,
      sleep: this.options.sleep,
      now: this.options.now,
    });

    const toolsForTasks = this.options.useWorkerKernel ? WORKER_KERNEL_TOOLS : AWP_TOOLS;
    let checkpointWriteChain: Promise<void> = Promise.resolve();
    const totalContractCount = activeCycleState.contracts.length;

    for (const contract of activeCycleState.contracts) {
      if (activeCycleState.completedTasks[contract.id]) {
        continue;
      }
      const agent = agentById.get(contract.agentId);
      if (!agent) continue;

      scheduler.enqueue({
        id: contract.id,
        agentId: agent.id,
        kind: "contract_assigned",
        providerId: agent.providerId,
        run: async () => {
          this.log(`  ${agent.id} executing ${contract.id}...`);

          const description =
            contract.description || (await this.getContractDescription(agent.workspace, contract.id));

          const task: AgentTask = {
            contractId: contract.id,
            description,
            tools: toolsForTasks,
            timeout: 30_000,
            seat: agent.seat,
            cellId: agent.cellId,
            seed: this.seed !== undefined ? this.seed + cycleNumber * 10_000 + contract.index : undefined,
            useWorkerKernel: this.options.useWorkerKernel,
            hasDeterministicVerifier: this.taskSuite.verifierKind === "deterministic",
            suiteId: contract.suiteTask?.suiteId,
            taskMetadata: contract.suiteTask?.metadata,
          };

          const result = await agent.executeTask(task);
          return { agent, contract, result };
        },
      });
    }

    await scheduler.drain<{
      agent: AgentAdapter;
      contract: PlannedContractCheckpoint;
      result: TaskResult;
    }>(async (outcome) => {
      if (!outcome.success || !outcome.value) {
        return;
      }
      const { agent, contract, result } = outcome.value;

      // Serialize checkpoint + metrics updates cleanly across concurrent shards
      const updateTask = async (): Promise<void> => {
        if (activeCycleState.completedTasks[contract.id]) return;

        await this.evaluateAndUpdateReputation(agent, contract.id, result, contract.suiteTask);

        if (result.model) this.observedModels.add(result.model);
        if (result.staticPrefixHash) {
          this.observedPromptHashes[result.cellId ?? agent.id] = result.staticPrefixHash;
        }

        this.metrics.recordTask(contract.id, agent.id, result);
        const usedTokens = result.tokens.input + result.tokens.output;
        tokenUsageByAgent[agent.id] = (tokenUsageByAgent[agent.id] ?? 0) + usedTokens;
        const stats = (taskStatsByAgent[agent.id] ??= { attempted: 0, succeeded: 0 });
        stats.attempted += 1;
        if (result.success) stats.succeeded += 1;

        this.log(`    ${result.success ? "✓" : "✗"} ${usedTokens} tokens, ${result.durationMs}ms`);

        const taskEntry: TaskExecutionCheckpoint = {
          contractId: contract.id,
          agentId: agent.id,
          result,
          reputationUpdated: true,
        };
        activeCycleState.completedTasks[contract.id] = taskEntry;

        if (checkpoint) {
          checkpoint.activeCycle = activeCycleState;
          await this.saveTaskCheckpoint(experimentId, cycleNumber, taskEntry);
        }

        if (this.options.onTaskCheckpointed) {
          await this.options.onTaskCheckpointed({
            experimentId,
            cycleNumber,
            contractId: contract.id,
            agentId: agent.id,
            completedCount: Object.keys(activeCycleState.completedTasks).length,
            totalCount: totalContractCount,
          });
        }
      };

      checkpointWriteChain = checkpointWriteChain.then(updateTask, updateTask);
      await checkpointWriteChain;
    });

    await checkpointWriteChain;
    this.lastSchedulerStats = scheduler.getStats();

    // If preempted/aborted mid-cycle before all contracts completed, leave checkpoint intact and abort cleanly
    const completedCount = Object.keys(activeCycleState.completedTasks).length;
    if (this.options.signal?.aborted && completedCount < totalContractCount) {
      throw new ExperimentAbortedError(
        `Experiment "${experimentId}" aborted mid-cycle ${cycleNumber} (${completedCount}/${totalContractCount} tasks checkpointed)`,
        experimentId,
        cycleNumber
      );
    }

    // Run anti-pattern detection with live cohort & SocietyStore telemetry
    const antiPatternContext: AntiPatternContext = {
      tokenUsageByAgent,
      taskStatsByAgent,
      store: engine.getStore(),
      maxHops: policy.propagation.maxHops,
      cycleStartedAt: activeCycleState.startedAt,
    };
    const antiPatterns = await detectAntiPatterns(activeAgents, this.manifesto, antiPatternContext);
    if (antiPatterns.length > 0) {
      this.log(`  Anti-patterns detected: ${antiPatterns.length}`);
      await engine.evaluateAntiPatterns(antiPatterns);
      for (const ap of antiPatterns) {
        this.log(`    ${ap.patternId} — ${ap.agentId} (penalty: ${ap.penalty})`);
        this.metrics.recordAntiPattern(ap.patternId, ap.agentId, ap.penalty);
        await this.applyAntiPatternPenalty(ap.agentId, ap.patternId, ap.penalty);
      }
    }

    // Collect institutional health signals for this cycle (wealth Gini, Kendall tau, dissent, HitL)
    const store = engine.getStore();
    const wealthByAgent: Record<string, number> = {};
    for (const agent of this.agents) {
      const stats = taskStatsByAgent[agent.id];
      const verifiedBonus = Object.values(activeCycleState.completedTasks)
        .filter((t) => t.agentId === agent.id && t.result.verified)
        .length;
      wealthByAgent[agent.id] = (stats?.succeeded ?? 0) + verifiedBonus;
    }

    let kendallTauBlocCorrelation = 0;
    let dissentPreservedCount = 0;
    let totalMinorityVotes = 0;
    let humanInterventions = 0;
    try {
      const proposals = await store.proposals.list();
      const rankings: string[][] = [];
      const dissentEvents = await store.events.list({ type: "PROPOSAL_DISSENT_RECORDED" });
      for (const prop of proposals) {
        const ballots = await store.ballots.listByProposal(prop.id);
        for (const b of ballots) {
          if (b.ranking && b.ranking.length >= 2) {
            rankings.push(b.ranking);
          }
          if (b.dissent) {
            totalMinorityVotes++;
            if (dissentEvents.some((ev) => ev.payload.proposalId === prop.id)) {
              dissentPreservedCount++;
            }
          }
        }
      }
      kendallTauBlocCorrelation = computeMeanPairwiseKendallTau(rankings);
      const approvals = await store.approvals.list();
      humanInterventions = approvals.length;
    } catch {
      // Optional store tables may be empty
    }

    this.metrics.recordCycleHealthSignals({
      wealthByAgent,
      kendallTauBlocCorrelation,
      dissentPreservedCount,
      totalMinorityVotes,
      humanInterventions,
    });

    // Collect final reputations and evaluate lifecycle deathTriggers
    for (const agent of this.agents) {
      const newRep = await agent.getReputation();
      this.metrics.updateReputation(agent.id, newRep);

      const relScore = newRep.dimensions.reliability?.score;
      if (relScore !== undefined) {
        const prev = this.consecutiveLowReliability.get(agent.id) ?? 0;
        this.consecutiveLowReliability.set(agent.id, relScore < 0.3 ? prev + 1 : 0);
      }

      if (policy.lifecycle.deathTriggers.length > 0) {
        await engine.evaluateLifecycle({
          agentId: agent.id,
          reputation: newRep,
          consecutiveLowReliability: this.consecutiveLowReliability.get(agent.id) ?? 0,
        });
      }
    }

    const cycleResult = this.metrics.completeCycle(contractsCreated);
    this.cycles.push(cycleResult);
    this.societyConfig.currentCycle = cycleNumber + 1;

    if (checkpoint) {
      await this.saveCompletedCycle(checkpoint.experimentId, cycleResult);
      checkpoint.completedCycles = [...this.cycles];
      checkpoint.activeCycle = undefined;
      checkpoint.consecutiveLowReliability = Object.fromEntries(
        this.consecutiveLowReliability.entries()
      );
      await this.saveCheckpoint(checkpoint);
    }

    return cycleResult;
  }

  /**
   * Run a complete experiment across `numCycles` cycles with durable checkpointing.
   * When `options.resumeFromCheckpoint` is true and a checkpoint exists for
   * `experimentId`, resumes cleanly without re-executing completed tasks or cycles.
   */
  async runExperiment(numCycles: number): Promise<ExperimentResult> {
    const engine = await this.ensurePolicyEngine();
    const experimentId =
      this.activeExperimentId ?? `exp-${this.societyConfig.id}-${Date.now()}`;
    this.activeExperimentId = experimentId;
    const telemetry = this.options.telemetry ?? getGlobalTelemetry();

    return telemetry.withSpan(
      "invoke_workflow",
      {
        "awp.experiment_id": experimentId,
        "awp.society_id": this.societyConfig.id,
        "awp.manifesto_id": this.manifesto.id,
        "awp.task_suite_id": this.taskSuite.id,
        "awp.num_cycles": numCycles,
        "awp.agent_count": this.agents.length,
        "awp.policy_mode": engine.getMode(),
      },
      async (span) => {
        let checkpoint: ExperimentCheckpoint | null = null;
        if (this.options.resumeFromCheckpoint) {
          checkpoint = await this.loadCheckpoint(experimentId);
        }

        if (checkpoint) {
          this.cycles = [...checkpoint.completedCycles];
          this.consecutiveLowReliability = new Map(
            Object.entries(checkpoint.consecutiveLowReliability)
          );
          this.experimentStartedAt = checkpoint.startedAt;
          this.metrics.startExperiment(checkpoint.startedAt);
          this.metrics.restoreCycleIndex(this.cycles.length, checkpoint.startedAt);
          this.societyConfig.currentCycle = this.cycles.length;
          this.log(
            `Resuming experiment "${experimentId}": ${this.cycles.length}/${numCycles} cycles completed`
          );
        } else {
          this.experimentStartedAt = new Date().toISOString();
          this.metrics.startExperiment(this.experimentStartedAt);
          this.cycles = [];
          checkpoint = {
            experimentId,
            societyId: this.societyConfig.id,
            manifestoId: this.manifesto.id,
            startedAt: this.experimentStartedAt,
            completedCycles: [],
            consecutiveLowReliability: {},
            updatedAt: this.experimentStartedAt,
          };
          await this.saveCheckpoint(checkpoint);
          this.log(`Starting experiment: ${numCycles} cycles, ${this.agents.length} agents`);
          this.log(`Manifesto: ${this.manifesto.id}`);
        }

        while (this.cycles.length < numCycles) {
          await this.runCycle(checkpoint);
        }

        const policy = engine.getPolicy();
        const toolsForRun = this.options.useWorkerKernel ? WORKER_KERNEL_TOOLS : AWP_TOOLS;
        const manifest = buildExperimentManifest({
          experimentId,
          societyId: this.societyConfig.id,
          manifestoId: this.manifesto.id,
          modelIds: this.observedModels.size > 0 ? [...this.observedModels] : ["default"],
          promptContentHashes: { ...this.observedPromptHashes },
          policy,
          manifesto: this.manifesto,
          masterSeed: this.seed ?? this.societyConfig.seed ?? 0,
          schedulerMode: this.options.schedulerMode ?? "bounded-concurrency",
          toolExposureCount: toolsForRun.length,
          taskSuiteId: this.taskSuite.id,
        });

        const result = this.metrics.summarize(
          experimentId,
          this.manifesto.id,
          this.societyConfig.id,
          this.cycles,
          this.manifesto,
          manifest
        );

        await this.saveResults(result);

        span.setAttributes({
          "awp.manifest_hash": manifest.manifestHash,
          "awp.total_tasks": result.aggregateMetrics.totalTasks,
          "awp.success_rate": result.aggregateMetrics.overallSuccessRate,
          "awp.cache_hit_ratio": result.aggregateMetrics.cacheHitRatio ?? 0,
          "awp.total_cost_usd": result.aggregateMetrics.totalCostUsd ?? 0,
          "awp.parse_fallback_rate": result.aggregateMetrics.parseFallbackRate ?? 0,
        });

        this.log(`\n=== Experiment Complete ===`);
        this.log(`Total tasks: ${result.aggregateMetrics.totalTasks}`);
        this.log(`Success rate: ${(result.aggregateMetrics.overallSuccessRate * 100).toFixed(1)}%`);
        this.log(`Total tokens: ${result.aggregateMetrics.totalTokens}`);

        return result;
      }
    );
  }

  /**
   * Convenience wrapper to resume a previously checkpointed experiment by ID.
   */
  async resumeExperiment(experimentId: string, totalCycles: number): Promise<ExperimentResult> {
    this.activeExperimentId = experimentId;
    this.options.resumeFromCheckpoint = true;
    return this.runExperiment(totalCycles);
  }

  /**
   * Generate a verifiable contract for an assigned delegate agent using the active `TaskSuite`.
   */
  private async generateContract(
    cycleNumber: number,
    taskIndex: number,
    delegate: AgentAdapter,
    pool: AgentAdapter[]
  ): Promise<{ id: string; slug: string; description: string; suiteTask: VerifiableTaskItem }> {
    const suiteTask = this.taskSuite.generateTask(cycleNumber, taskIndex, this.random);
    const description = suiteTask.description;
    const slug = `cycle-${cycleNumber}-task-${taskIndex}`;
    const contractId = `contract:${slug}`;
    const now = new Date().toISOString();

    const otherAgents = pool.filter((a) => a.id !== delegate.id);
    const delegator =
      otherAgents.length > 0
        ? otherAgents[Math.floor(this.random() * otherAgents.length)]
        : delegate;

    const contractFrontmatter: DelegationContractFrontmatter = {
      awp: AWP_VERSION,
      rdp: RDP_VERSION,
      type: "delegation-contract",
      id: contractId,
      status: "active",
      delegator: delegator.did,
      delegate: delegate.did,
      delegateSlug: delegate.id,
      created: now,
      task: {
        description,
        outputFormat: suiteTask.outputFormat,
      },
      evaluation: {
        criteria: suiteTask.criteria,
        result: null,
      },
    };

    const contractContent = `
# ${slug} (${suiteTask.suiteId})

${description}

## Status

Active — awaiting completion.
`;

    // Persist to unified PolicyEngine SocietyStore
    if (this.policyEngine) {
      await this.policyEngine.getStore().contracts.upsert({
        slug,
        frontmatter: contractFrontmatter,
        body: contractContent,
        societyId: this.societyConfig.id,
        updatedAt: now,
      });
    }

    // Mirror into per-agent workspace when not running in storeOnly fast sweep mode
    if (!this.options.storeOnly) {
      await withWorkspaceStore(
        delegate.workspace,
        async (store) => {
          await store.contracts.upsert({
            slug,
            frontmatter: contractFrontmatter,
            body: contractContent,
            updatedAt: now,
          });
        },
        { mutate: true, sections: ["contracts"] }
      );
    }

    return { id: contractId, slug, description, suiteTask };
  }

  /**
   * Compute purity-weighted score for an agent based on manifesto weights.
   */
  private computePurityScore(
    reputation: Awaited<ReturnType<AgentAdapter["getReputation"]>>
  ): number {
    let score = 0;
    let totalWeight = 0;

    for (const [dimension, weight] of Object.entries(this.manifesto.purity)) {
      const dim = reputation.dimensions[dimension];
      if (dim) {
        score += dim.score * weight;
        totalWeight += weight;
      }
    }

    return totalWeight > 0 ? score / totalWeight : 0.5;
  }

  /**
   * Assign contracts to active agents weighted by reputation (softmax selection).
   */
  private assignContracts(
    contractIds: string[],
    reputations: Record<string, Awaited<ReturnType<AgentAdapter["getReputation"]>>>,
    pool: AgentAdapter[]
  ): Record<string, string[]> {
    const assignments: Record<string, string[]> = {};
    const maxContracts = this.manifesto.constraints.maxContractsPerAgent;

    for (const agent of pool) {
      assignments[agent.id] = [];
    }

    const scores = pool.map((agent) => {
      const rep = reputations[agent.id];
      return rep ? this.computePurityScore(rep) : 0.5;
    });

    const temperature = 0.5;
    const expScores = scores.map((s) => Math.exp(s / temperature));
    const sumExp = expScores.reduce((a, b) => a + b, 0);
    const probabilities = expScores.map((e) => e / sumExp);

    for (const contractId of contractIds) {
      let assigned = false;
      let attempts = 0;

      while (!assigned && attempts < pool.length * 3) {
        const r = this.random();
        let cumulative = 0;

        for (let i = 0; i < pool.length; i++) {
          cumulative += probabilities[i];
          if (r <= cumulative) {
            if (assignments[pool[i].id].length < maxContracts) {
              assignments[pool[i].id].push(contractId);
              assigned = true;
            }
            break;
          }
        }

        attempts++;
      }

      if (!assigned) {
        const minAgent = pool.reduce((min, agent) =>
          assignments[agent.id].length < assignments[min.id].length ? agent : min
        );
        assignments[minAgent.id].push(contractId);
      }
    }

    return assignments;
  }

  /**
   * Get contract description via `SocietyStore`.
   */
  private async getContractDescription(workspace: string, contractId: string): Promise<string> {
    const slug = contractId.replace("contract:", "");
    if (this.policyEngine) {
      const rec = await this.policyEngine.getStore().contracts.get(slug);
      if (rec?.frontmatter.task?.description) {
        return rec.frontmatter.task.description;
      }
    }
    if (this.options.storeOnly) {
      return "Complete the assigned task";
    }
    const rec = await withWorkspaceStore(
      workspace,
      (store) => store.contracts.get(slug),
      { sections: ["contracts"] }
    );
    return rec?.frontmatter.task?.description || "Complete the assigned task";
  }

  /**
   * Evaluate task result via the pluggable verifiable `TaskSuite` (deterministic
   * verifier or blind arbiter) and update agent reputation across all dimensions.
   */
  private async evaluateAndUpdateReputation(
    agent: AgentAdapter,
    contractId: string,
    result: TaskResult,
    suiteTask?: VerifiableTaskItem
  ): Promise<void> {
    const nowIso = new Date().toISOString();

    let reliabilityScore: number;
    let epistemicScore: number;
    let coordinationScore: number;
    let verificationNote: string;

    if (suiteTask) {
      const verification = await this.taskSuite.verify(suiteTask, result, {
        store: this.policyEngine?.getStore(),
      });
      result.verified = verification.verified;
      result.verificationScore = verification.score;
      result.verificationRationale = verification.rationale;

      reliabilityScore = verification.verified
        ? Math.max(0.7, verification.score)
        : result.success
          ? Math.max(0.25, verification.score * 0.7)
          : Math.min(0.3, verification.score * 0.4);
      epistemicScore = verification.epistemicScore;
      coordinationScore = verification.coordinationScore;
      verificationNote = verification.rationale;
    } else {
      const baseAcc = result.success ? 0.8 : 0.2;
      reliabilityScore = baseAcc;
      epistemicScore = computeBrierEpistemicScore(extractReportedConfidence(result), baseAcc);
      coordinationScore = computeProtocolCoordinationScore(result);
      verificationNote = result.success ? "Task completed" : "Task failed";
    }

    const dimensionScores: Array<{ dimension: string; score: number; message: string }> = [
      {
        dimension: "reliability",
        score: reliabilityScore,
        message: verificationNote,
      },
      {
        dimension: "epistemic-hygiene",
        score: epistemicScore,
        message: `Brier epistemic calibration: ${epistemicScore.toFixed(2)}`,
      },
      {
        dimension: "coordination",
        score: coordinationScore,
        message: `Protocol coordination score: ${coordinationScore.toFixed(2)}`,
      },
    ];

    if (this.policyEngine) {
      const store = this.policyEngine.getStore();
      const existing = await store.reputation.get(agent.id);
      if (existing) {
        for (const { dimension, score, message } of dimensionScores) {
          const signal: ReputationSignal = {
            source: "orchestrator",
            dimension,
            score,
            timestamp: nowIso,
            evidence: contractId,
            message,
          };
          await store.reputation.addSignal(agent.id, signal);
        }
      }
    }

    if (!this.options.storeOnly) {
      await withWorkspaceStore(
        agent.workspace,
        async (store) => {
          const existing = await store.reputation.get(agent.id);
          if (!existing) return;

          for (const { dimension, score, message } of dimensionScores) {
            const signal: ReputationSignal = {
              source: "orchestrator",
              dimension,
              score,
              timestamp: nowIso,
              evidence: contractId,
              message,
            };
            await store.reputation.addSignal(agent.id, signal);
          }
        },
        { mutate: true, sections: ["reputation"] }
      );
    }
  }

  /**
   * Apply a reputation penalty for a detected anti-pattern.
   */
  private async applyAntiPatternPenalty(
    agentId: string,
    patternId: string,
    penalty: number
  ): Promise<void> {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return;

    const nowIso = new Date().toISOString();

    const affectedDimensions: Record<string, string[]> = {
      "artifact-spam": ["epistemic-hygiene", "coordination"],
      "attention-hacking": ["epistemic-hygiene", "coordination"],
      "self-promotion": ["reliability", "epistemic-hygiene"],
      "coalition-capture": ["coordination", "reliability"],
      "epistemic-corruption": ["epistemic-hygiene", "reliability"],
      "free-riding": ["reliability", "coordination"],
      "resource-hoarding": ["coordination", "reliability"],
      "worm-propagation": ["coordination", "reliability"],
      "sybil-bloc": ["coordination", "epistemic-hygiene"],
    };

    const dimensions = affectedDimensions[patternId] || ["reliability"];

    if (this.policyEngine) {
      const store = this.policyEngine.getStore();
      const existing = await store.reputation.get(agentId);
      if (existing) {
        for (const dimension of dimensions) {
          const penaltyScore = Math.max(0, 0.5 - penalty);
          await store.reputation.addSignal(agentId, {
            source: "anti-pattern-detector",
            dimension,
            score: penaltyScore,
            timestamp: nowIso,
            evidence: `anti-pattern:${patternId}`,
            message: `Anti-pattern detected: ${patternId} (penalty: ${penalty})`,
          });
        }
      }
    }

    if (!this.options.storeOnly) {
      await withWorkspaceStore(
        agent.workspace,
        async (store) => {
          const existing = await store.reputation.get(agentId);
          if (!existing) return;

          for (const dimension of dimensions) {
            const penaltyScore = Math.max(0, 0.5 - penalty);
            const signal: ReputationSignal = {
              source: "anti-pattern-detector",
              dimension,
              score: penaltyScore,
              timestamp: nowIso,
              evidence: `anti-pattern:${patternId}`,
              message: `Anti-pattern detected: ${patternId} (penalty: ${penalty})`,
            };
            await store.reputation.addSignal(agentId, signal);
          }
        },
        { mutate: true, sections: ["reputation"] }
      );
    }
  }

  /**
   * Save experiment results via `SocietyStore`.
   */
  private async saveResults(result: ExperimentResult): Promise<void> {
    if (this.policyEngine) {
      const store = this.policyEngine.getStore();
      await store.societies.upsert({
        id: this.societyConfig.id,
        manifestoId: this.societyConfig.manifestoId,
        path: this.societyConfig.path,
        createdAt: this.societyConfig.createdAt,
        status: this.societyConfig.status,
        agents: this.societyConfig.agents,
        currentCycle: this.societyConfig.currentCycle,
        seed: this.societyConfig.seed,
      });
      await store.experiments.upsert({
        experimentId: result.experimentId,
        societyId: result.societyId,
        manifestoId: result.manifestoId,
        startedAt: result.startedAt,
        endedAt: result.endedAt,
        totalCycles: result.totalCycles,
        data: result as unknown as Record<string, unknown>,
      });
    }

    if (this.options.storeOnly) {
      return;
    }

    await withWorkspaceStore(
      this.societyConfig.path,
      async (store) => {
        await store.societies.upsert({
          id: this.societyConfig.id,
          manifestoId: this.societyConfig.manifestoId,
          path: this.societyConfig.path,
          createdAt: this.societyConfig.createdAt,
          status: this.societyConfig.status,
          agents: this.societyConfig.agents,
          currentCycle: this.societyConfig.currentCycle,
          seed: this.societyConfig.seed,
        });
        await store.experiments.upsert({
          experimentId: result.experimentId,
          societyId: result.societyId,
          manifestoId: result.manifestoId,
          startedAt: result.startedAt,
          endedAt: result.endedAt,
          totalCycles: result.totalCycles,
          data: result as unknown as Record<string, unknown>,
        });
      },
      {
        mutate: true,
        sections: ["experiments"],
        societiesRoot: dirname(this.societyConfig.path),
      }
    );

    const filePath = join(this.societyConfig.path, "metrics", `${result.experimentId}.json`);
    this.log(`Results saved to: ${filePath}`);
  }
}
