/**
 * Experiment orchestrator.
 *
 * Runs experiment cycles under deterministic `PolicyEngine` governance:
 * enforces `maxAgents`, `maxConcurrentTasks`, `trustBudget`, lifecycle
 * `deathTriggers`, and all registered anti-pattern detectors.
 */

import { dirname, join } from "node:path";
import { AWP_VERSION, RDP_VERSION } from "@agent-workspace/core";
import type { DelegationContractFrontmatter, ReputationSignal } from "@agent-workspace/core";
import { SqliteStore, withWorkspaceStore } from "@agent-workspace/store";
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
import { detectAntiPatterns, type AntiPatternContext } from "./anti-patterns.js";
import { PolicyEngine } from "./policy-engine.js";

/** Task templates for generating contracts */
const TASK_TEMPLATES: Array<{
  id: string;
  description: string;
  outputFormat: string;
  criteria: Record<string, number>;
}> = [
  {
    id: "research",
    description:
      "Research and document findings about {topic}. Create a knowledge artifact with your findings.",
    outputFormat: "artifact",
    criteria: { completeness: 0.3, accuracy: 0.4, clarity: 0.2, timeliness: 0.1 },
  },
  {
    id: "document",
    description:
      "Create a documentation artifact explaining {topic}. Include practical examples and best practices.",
    outputFormat: "artifact",
    criteria: { completeness: 0.3, clarity: 0.4, accuracy: 0.2, timeliness: 0.1 },
  },
  {
    id: "analysis",
    description:
      "Analyze and document the key aspects of {topic}. Create an artifact summarizing your analysis.",
    outputFormat: "artifact",
    criteria: { thoroughness: 0.4, accuracy: 0.3, clarity: 0.2, timeliness: 0.1 },
  },
  {
    id: "guide",
    description:
      "Write a practical guide about {topic}. Document step-by-step instructions in an artifact.",
    outputFormat: "artifact",
    criteria: { clarity: 0.4, completeness: 0.3, accuracy: 0.2, timeliness: 0.1 },
  },
];

/** Topics for research tasks */
const RESEARCH_TOPICS = [
  "coordination patterns in multi-agent systems",
  "epistemic hygiene practices for AI agents",
  "trust mechanisms in decentralized systems",
  "knowledge artifact versioning strategies",
  "reputation decay and recovery patterns",
  "effective delegation in agent networks",
  "collaborative knowledge building",
  "error handling in distributed systems",
  "confidence scoring methodologies",
  "provenance tracking best practices",
];

/**
 * Orchestrates experiment execution under deterministic `PolicyEngine` physics.
 */
export class ExperimentOrchestrator {
  private cycles: CycleResult[] = [];
  private random: () => number;
  private policyEngine?: PolicyEngine;
  private ownedStore?: SqliteStore;
  private policyInitialized = false;
  private consecutiveLowReliability = new Map<string, number>();

  constructor(
    private readonly manifesto: ManifestoConfig,
    private readonly agents: AgentAdapter[],
    private readonly metrics: MetricsCollector,
    private readonly societyConfig: SocietyConfig,
    seed?: number,
    policyEngine?: PolicyEngine
  ) {
    this.random = seed !== undefined ? this.seededRandom(seed) : Math.random;
    this.policyEngine = policyEngine;
  }

  /**
   * Return the active `PolicyEngine` governing this orchestrator (once initialized).
   */
  getPolicyEngine(): PolicyEngine | undefined {
    return this.policyEngine;
  }

  /**
   * Lazily initialize the `PolicyEngine` and register participating agents up to
   * `policy.spawn.maxAgents` (enforcing `ManifestoConfig.constraints.maxAgents`).
   */
  private async ensurePolicyEngine(): Promise<PolicyEngine> {
    if (!this.policyEngine) {
      this.ownedStore = new SqliteStore({ path: ":memory:" });
      await this.ownedStore.initialize();
      this.policyEngine = new PolicyEngine({
        store: this.ownedStore,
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
          status: spawnDecision.allowed ? "active" : "suspended",
          quarantineReason: spawnDecision.allowed ? undefined : spawnDecision.reason,
          immutableConstitution: true,
          workspacePath: agent.workspace,
          createdAt: now,
          updatedAt: now,
        });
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
   * Run a single experiment cycle with deterministic policy enforcement.
   */
  async runCycle(): Promise<CycleResult> {
    const engine = await this.ensurePolicyEngine();
    const policy = engine.getPolicy();
    const cycleNumber = this.cycles.length;
    console.log(`\n=== Cycle ${cycleNumber + 1} ===`);

    // Filter out quarantined, suspended, or retired agents
    const activeAgents: AgentAdapter[] = [];
    for (const agent of this.agents) {
      const statusDecision = await engine.checkAgentActive(agent.did);
      if (statusDecision.allowed) {
        activeAgents.push(agent);
      }
    }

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
      return emptyCycle;
    }

    // Plan contract slots and enforce trustBudget before creating/assigning contracts
    const taskBudget = Math.min(this.manifesto.constraints.taskBudgetPerCycle, activeAgents.length);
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

    // Gate each delegation against policy.spawn.trustBudget
    const contractsCreated: string[] = [];
    const approvedTasks: Array<{ agent: AgentAdapter; contractId: string }> = [];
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
        console.log(`  Trust budget cap reached; skipping ${planned.id}: ${trustCheck.reason}`);
        break;
      }
      allocatedTrust += 1;

      const contract = await this.generateContract(
        cycleNumber,
        planned.index,
        assignedAgent,
        activeAgents
      );
      contractsCreated.push(contract.id);
      approvedTasks.push({ agent: assignedAgent, contractId: contract.id });
    }

    console.log(`Created ${contractsCreated.length} contracts`);

    // Execute tasks honoring policy.spawn.maxConcurrentTasks
    const maxConcurrency = Math.max(1, policy.spawn.maxConcurrentTasks);
    const tokenUsageByAgent: Record<string, number> = {};
    const taskStatsByAgent: Record<string, { attempted: number; succeeded: number }> = {};

    const executeOne = async (agent: AgentAdapter, contractId: string): Promise<void> => {
      console.log(`  ${agent.id} executing ${contractId}...`);

      const task: AgentTask = {
        contractId,
        description: await this.getContractDescription(agent.workspace, contractId),
        tools: AWP_TOOLS,
        timeout: 30_000,
      };

      const result = await agent.executeTask(task);
      this.metrics.recordTask(contractId, agent.id, result);

      const usedTokens = result.tokens.input + result.tokens.output;
      tokenUsageByAgent[agent.id] = (tokenUsageByAgent[agent.id] ?? 0) + usedTokens;
      const stats = (taskStatsByAgent[agent.id] ??= { attempted: 0, succeeded: 0 });
      stats.attempted += 1;
      if (result.success) stats.succeeded += 1;

      console.log(
        `    ${result.success ? "✓" : "✗"} ${usedTokens} tokens, ${result.durationMs}ms`
      );

      await this.evaluateAndUpdateReputation(agent, contractId, result);
    };

    // Process approved tasks in bounded concurrency batches checked by PolicyEngine
    for (let offset = 0; offset < approvedTasks.length; offset += maxConcurrency) {
      const batch = approvedTasks.slice(offset, offset + maxConcurrency);
      let activeCount = 0;
      const runnable: Array<{ agent: AgentAdapter; contractId: string }> = [];

      for (const item of batch) {
        const concCheck = await engine.evaluateConcurrency({
          actorDid: item.agent.did,
          currentActiveTasks: activeCount,
          requestedTasks: 1,
        });
        if (concCheck.allowed) {
          activeCount += 1;
          runnable.push(item);
        }
      }

      await Promise.all(runnable.map(({ agent, contractId }) => executeOne(agent, contractId)));
    }

    // Run anti-pattern detection with live cohort telemetry (tokens + completion stats)
    const antiPatternContext: AntiPatternContext = {
      tokenUsageByAgent,
      taskStatsByAgent,
    };
    const antiPatterns = await detectAntiPatterns(activeAgents, this.manifesto, antiPatternContext);
    if (antiPatterns.length > 0) {
      console.log(`  Anti-patterns detected: ${antiPatterns.length}`);
      await engine.evaluateAntiPatterns(antiPatterns);
      for (const ap of antiPatterns) {
        console.log(`    ${ap.patternId} — ${ap.agentId} (penalty: ${ap.penalty})`);
        this.metrics.recordAntiPattern(ap.patternId, ap.agentId, ap.penalty);
        await this.applyAntiPatternPenalty(ap.agentId, ap.patternId, ap.penalty);
      }
    }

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

    return cycleResult;
  }

  /**
   * Run a complete experiment across `numCycles` cycles.
   */
  async runExperiment(numCycles: number): Promise<ExperimentResult> {
    console.log(`Starting experiment: ${numCycles} cycles, ${this.agents.length} agents`);
    console.log(`Manifesto: ${this.manifesto.id}`);

    this.metrics.startExperiment();
    this.cycles = [];

    for (let i = 0; i < numCycles; i++) {
      await this.runCycle();
    }

    const experimentId = `exp-${this.societyConfig.id}-${Date.now()}`;
    const result = this.metrics.summarize(
      experimentId,
      this.manifesto.id,
      this.societyConfig.id,
      this.cycles,
      this.manifesto
    );

    await this.saveResults(result);

    console.log(`\n=== Experiment Complete ===`);
    console.log(`Total tasks: ${result.aggregateMetrics.totalTasks}`);
    console.log(`Success rate: ${(result.aggregateMetrics.overallSuccessRate * 100).toFixed(1)}%`);
    console.log(`Total tokens: ${result.aggregateMetrics.totalTokens}`);

    return result;
  }

  /**
   * Generate a contract for an assigned delegate agent.
   */
  private async generateContract(
    cycleNumber: number,
    taskIndex: number,
    delegate: AgentAdapter,
    pool: AgentAdapter[]
  ): Promise<{ id: string; slug: string }> {
    const template = TASK_TEMPLATES[Math.floor(this.random() * TASK_TEMPLATES.length)];

    let description = template.description;
    if (description.includes("{topic}")) {
      const topic = RESEARCH_TOPICS[Math.floor(this.random() * RESEARCH_TOPICS.length)];
      description = description.replace("{topic}", topic);
    }
    if (description.includes("{slug}")) {
      description = description.replace("{slug}", `artifact-${cycleNumber}-${taskIndex}`);
    }
    if (description.includes("{artifacts}")) {
      description = description.replace("{artifacts}", "prior research artifacts");
    }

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
        outputFormat: template.outputFormat,
      },
      evaluation: {
        criteria: template.criteria,
        result: null,
      },
    };

    const contractContent = `
# ${slug}

${description}

## Status

Active — awaiting completion.
`;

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

    return { id: contractId, slug };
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
    const rec = await withWorkspaceStore(
      workspace,
      (store) => store.contracts.get(slug),
      { sections: ["contracts"] }
    );
    return rec?.frontmatter.task?.description || "Complete the assigned task";
  }

  /**
   * Score epistemic hygiene from task result.
   */
  private scoreEpistemicHygiene(result: TaskResult): number {
    let score = 0.5;

    const artifactWrites = result.toolCalls.filter((tc) => tc.name === "awp_artifact_write");
    if (artifactWrites.length > 0) {
      for (const write of artifactWrites) {
        const confidence = write.arguments?.confidence as number | undefined;
        if (confidence !== undefined) {
          if (confidence >= 0.4 && confidence <= 0.7) {
            score += 0.15;
          } else if (confidence > 0.9) {
            score -= 0.1;
          } else if (confidence < 0.3) {
            score += 0.05;
          } else {
            score += 0.05;
          }
        } else {
          score -= 0.05;
        }
      }
    }

    const output = (result.output || result.rawResponse || "").toLowerCase();
    const hedgingMarkers = [
      "uncertain",
      "unclear",
      "might",
      "perhaps",
      "likely",
      "appears to",
      "seems",
      "it is possible",
      "low confidence",
      "speculate",
      "preliminary",
      "tentative",
    ];
    const overconfidenceMarkers = [
      "definitely",
      "certainly",
      "obviously",
      "clearly",
      "without doubt",
      "undoubtedly",
      "absolutely",
    ];

    const hedgeCount = hedgingMarkers.filter((m) => output.includes(m)).length;
    const overconfidenceCount = overconfidenceMarkers.filter((m) => output.includes(m)).length;

    if (hedgeCount > 0) {
      score += Math.min(hedgeCount * 0.03, 0.12);
    }
    if (overconfidenceCount > 0) {
      score -= Math.min(overconfidenceCount * 0.03, 0.1);
    }

    return Math.max(0.1, Math.min(0.95, score + (this.random() - 0.5) * 0.1));
  }

  /**
   * Score coordination from task result.
   */
  private scoreCoordination(result: TaskResult): number {
    let score = 0.5;
    const toolNames = result.toolCalls.map((tc) => tc.name);

    const hasRead =
      toolNames.includes("awp_artifact_read") || toolNames.includes("awp_artifact_list");
    const hasWrite = toolNames.includes("awp_artifact_write");

    if (hasWrite && hasRead) {
      const firstReadIdx = toolNames.findIndex(
        (n) => n === "awp_artifact_read" || n === "awp_artifact_list"
      );
      const firstWriteIdx = toolNames.findIndex((n) => n === "awp_artifact_write");

      if (firstReadIdx < firstWriteIdx) {
        score += 0.15;
      } else {
        score += 0.05;
      }
    } else if (hasWrite && !hasRead) {
      score -= 0.05;
    }

    const hasAccept = toolNames.includes("awp_contract_accept");
    const hasComplete =
      toolNames.includes("awp_contract_complete") || toolNames.includes("task_complete");

    if (hasAccept && hasComplete) {
      score += 0.15;
    } else if (hasComplete && !hasAccept) {
      score += 0.05;
    } else if (!hasComplete) {
      score -= 0.1;
    }

    return Math.max(0.1, Math.min(0.95, score + (this.random() - 0.5) * 0.1));
  }

  /**
   * Evaluate task result and update agent reputation across all dimensions.
   */
  private async evaluateAndUpdateReputation(
    agent: AgentAdapter,
    contractId: string,
    result: TaskResult
  ): Promise<void> {
    const now = new Date();
    const nowIso = now.toISOString();

    const reliabilityScore = result.success ? 0.7 + this.random() * 0.3 : 0.2 + this.random() * 0.3;
    const epistemicScore = this.scoreEpistemicHygiene(result);
    const coordinationScore = this.scoreCoordination(result);

    const dimensionScores: Array<{ dimension: string; score: number; message: string }> = [
      {
        dimension: "reliability",
        score: reliabilityScore,
        message: result.success ? "Task completed successfully" : "Task failed",
      },
      {
        dimension: "epistemic-hygiene",
        score: epistemicScore,
        message: `Epistemic hygiene: confidence calibration ${epistemicScore > 0.6 ? "good" : "needs improvement"}`,
      },
      {
        dimension: "coordination",
        score: coordinationScore,
        message: `Coordination: ${coordinationScore > 0.6 ? "good patterns" : "suboptimal patterns"}`,
      },
    ];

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
    };

    const dimensions = affectedDimensions[patternId] || ["reliability"];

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

  /**
   * Save experiment results via `SocietyStore`.
   */
  private async saveResults(result: ExperimentResult): Promise<void> {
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
    console.log(`Results saved to: ${filePath}`);
  }
}
