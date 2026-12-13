/**
 * Metrics collection and institutional health telemetry for AWP experiments.
 *
 * Tracks tokens (input, cachedInput, output), exact USD spend, per-cell prefix
 * cache hit ratios, `PARSE_FALLBACK` rates, success rates, reputation changes,
 * anti-pattern detections, and per-cycle institutional health (wealth & reputation
 * Gini, Kendall's tau bloc correlation, dissent survival rate, USD per verified
 * task, and human intervention frequency).
 */

import type { ExperimentManifest } from "./manifest.js";
import type {
  CycleMetrics,
  CycleResult,
  CellCacheMetrics,
  ExperimentResult,
  AgentReputation,
  InstitutionalHealthMetrics,
  TaskResult,
  ManifestoConfig,
} from "./types.js";

/**
 * Snapshot of metrics at a point in time.
 */
export interface MetricsSnapshot {
  timestamp: string;
  cycleNumber: number;
  metrics: CycleMetrics;
  reputations: Record<string, AgentReputation>;
}

/**
 * Optional per-cycle institutional governance telemetry supplied by the orchestrator.
 */
export interface CycleHealthSignals {
  /** Per-agent wealth / earned payoff / verified value map */
  wealthByAgent?: Record<string, number>;
  /** Mean pairwise Kendall's tau-b voting bloc correlation in [-1, 1] */
  kendallTauBlocCorrelation?: number;
  /** Number of minority dissent entries preserved in immutable logs/proposals */
  dissentPreservedCount?: number;
  /** Total opposing/minority votes cast across resolved proposals */
  totalMinorityVotes?: number;
  /** Number of HitL approvals / escalations requested in this cycle */
  humanInterventions?: number;
}

/**
 * Compute the Gini coefficient over a list of nonnegative numbers (`[0, 1]`).
 * Returns `0` for empty lists or all-zero distributions.
 */
export function computeGini(values: readonly number[]): number {
  const sanitized = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const n = sanitized.length;
  if (n <= 1) return 0;

  const total = sanitized.reduce((sum, v) => sum + v, 0);
  if (total <= 0) return 0;

  const sorted = [...sanitized].sort((a, b) => a - b);
  let weightedSum = 0;
  for (let i = 0; i < n; i++) {
    weightedSum += (2 * (i + 1) - n - 1) * sorted[i];
  }
  const gini = weightedSum / (n * total);
  return Math.round(Math.max(0, Math.min(1, gini)) * 10000) / 10000;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function aggregateCellCacheFromTasks(
  tasks: Array<{ result: TaskResult }>
): Record<string, CellCacheMetrics> {
  const cells: Record<string, CellCacheMetrics> = {};
  for (const { result } of tasks) {
    if (!result.cellId) continue;
    const cellId = result.cellId;
    const input = Math.max(0, result.tokens.input);
    const cached = Math.min(input, Math.max(0, result.tokens.cachedInput ?? 0));
    const creation = Math.min(
      Math.max(0, input - cached),
      Math.max(0, result.tokens.cacheCreation ?? 0)
    );
    const hash = result.staticPrefixHash ?? "";

    const existing = cells[cellId];
    if (!existing) {
      cells[cellId] = {
        cellId,
        staticPrefixHash: hash,
        requests: 1,
        inputTokens: input,
        cachedInputTokens: cached,
        cacheCreationTokens: creation,
        cacheHitRatio: input > 0 ? cached / input : 0,
      };
    } else {
      existing.requests += 1;
      if (hash) existing.staticPrefixHash = hash;
      existing.inputTokens += input;
      existing.cachedInputTokens += cached;
      existing.cacheCreationTokens += creation;
      existing.cacheHitRatio =
        existing.inputTokens > 0 ? existing.cachedInputTokens / existing.inputTokens : 0;
    }
  }
  return cells;
}

function mergeCellCacheMaps(
  maps: Array<Record<string, CellCacheMetrics> | undefined>
): Record<string, CellCacheMetrics> {
  const merged: Record<string, CellCacheMetrics> = {};
  for (const map of maps) {
    if (!map) continue;
    for (const [cellId, stats] of Object.entries(map)) {
      const existing = merged[cellId];
      if (!existing) {
        merged[cellId] = { ...stats };
      } else {
        existing.requests += stats.requests;
        if (stats.staticPrefixHash) existing.staticPrefixHash = stats.staticPrefixHash;
        existing.inputTokens += stats.inputTokens;
        existing.cachedInputTokens += stats.cachedInputTokens;
        existing.cacheCreationTokens += stats.cacheCreationTokens;
        existing.cacheHitRatio =
          existing.inputTokens > 0 ? existing.cachedInputTokens / existing.inputTokens : 0;
      }
    }
  }
  return merged;
}

/**
 * Evaluate directional trend between the first half and second half of a series.
 */
function evaluateTrend(
  series: readonly number[],
  direction: "increasing" | "decreasing"
): { met: boolean; delta: number } {
  if (series.length < 2) {
    return { met: false, delta: 0 };
  }
  const mid = Math.floor(series.length / 2);
  const firstHalf = series.slice(0, mid);
  const secondHalf = series.slice(mid);
  const meanFirst = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
  const meanSecond = secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length;
  const delta = meanSecond - meanFirst;
  return {
    met: direction === "increasing" ? delta > 0 : delta < 0,
    delta,
  };
}

/**
 * Collects and aggregates metrics and institutional health during experiment execution.
 */
export class MetricsCollector {
  private snapshots: MetricsSnapshot[] = [];
  private currentCycle: number = 0;
  private startedAt: string | null = null;

  /** Task execution records for current cycle */
  private currentTasks: Array<{
    contractId: string;
    agentId: string;
    result: TaskResult;
  }> = [];

  /** Reputation snapshots at start of current cycle */
  private previousReputations: Record<string, AgentReputation> = {};

  /** Current reputations */
  private currentReputations: Record<string, AgentReputation> = {};

  /** Detected anti-patterns this cycle */
  private antiPatterns: Array<{
    patternId: string;
    agentId: string;
    penalty: number;
  }> = [];

  /** Institutional health signals collected for the current cycle */
  private currentHealthSignals: CycleHealthSignals = {};

  /**
   * Start a new experiment.
   */
  startExperiment(startedAtOverride?: string): void {
    this.snapshots = [];
    this.currentCycle = 0;
    this.startedAt = startedAtOverride ?? new Date().toISOString();
    this.resetCycle();
  }

  /**
   * Restore collector cycle counter when resuming from a durable checkpoint.
   */
  restoreCycleIndex(completedCycleCount: number, startedAt?: string): void {
    this.currentCycle = completedCycleCount;
    if (startedAt && !this.startedAt) {
      this.startedAt = startedAt;
    }
  }

  /**
   * Start a new cycle.
   */
  startCycle(reputations: Record<string, AgentReputation>): void {
    this.previousReputations = { ...reputations };
    this.currentReputations = {};
    this.resetCycle();
  }

  /**
   * Reset cycle-specific state.
   */
  private resetCycle(): void {
    this.currentTasks = [];
    this.antiPatterns = [];
    this.currentHealthSignals = {};
  }

  /**
   * Record a task execution.
   */
  recordTask(contractId: string, agentId: string, result: TaskResult): void {
    this.currentTasks.push({ contractId, agentId, result });
  }

  /**
   * Record an anti-pattern detection.
   */
  recordAntiPattern(patternId: string, agentId: string, penalty: number): void {
    this.antiPatterns.push({ patternId, agentId, penalty });
  }

  /**
   * Record per-cycle institutional health telemetry (voting bloc tau, dissent survival,
   * wealth distribution, and HitL human intervention count).
   */
  recordCycleHealthSignals(signals: CycleHealthSignals): void {
    this.currentHealthSignals = {
      ...this.currentHealthSignals,
      ...signals,
      ...(signals.wealthByAgent
        ? {
            wealthByAgent: {
              ...(this.currentHealthSignals.wealthByAgent ?? {}),
              ...signals.wealthByAgent,
            },
          }
        : {}),
    };
  }

  /**
   * Update reputation snapshot.
   */
  updateReputation(agentId: string, reputation: AgentReputation): void {
    this.currentReputations[agentId] = reputation;
  }

  /**
   * Compute reputation changes for the current cycle.
   */
  private computeReputationChanges(): Array<{
    agentId: string;
    dimension: string;
    oldScore: number;
    newScore: number;
    delta: number;
  }> {
    const changes: Array<{
      agentId: string;
      dimension: string;
      oldScore: number;
      newScore: number;
      delta: number;
    }> = [];

    for (const [agentId, newRep] of Object.entries(this.currentReputations)) {
      const oldRep = this.previousReputations[agentId];
      if (!oldRep) continue;

      for (const [dimension, newDim] of Object.entries(newRep.dimensions)) {
        const oldDim = oldRep.dimensions[dimension];
        if (!oldDim) continue;

        const delta = newDim.score - oldDim.score;
        if (Math.abs(delta) > 0.001) {
          changes.push({
            agentId,
            dimension,
            oldScore: oldDim.score,
            newScore: newDim.score,
            delta,
          });
        }
      }
    }

    return changes;
  }

  private buildInstitutionalHealth(params: {
    tasksAttempted: number;
    verifiedTasks: number;
    totalCostUsd: number;
    cacheHitRatio: number;
    parseFallbackRate: number;
    pausedForApprovalCount: number;
  }): InstitutionalHealthMetrics {
    const repMap =
      Object.keys(this.currentReputations).length > 0
        ? this.currentReputations
        : this.previousReputations;
    const repScores = Object.values(repMap).map((r) => Math.max(0, r.overallScore));
    const reputationGini = computeGini(repScores);

    // Wealth distribution: explicit payoff map if provided, otherwise verified/succeeded task value per agent
    let wealthValues: number[];
    if (
      this.currentHealthSignals.wealthByAgent &&
      Object.keys(this.currentHealthSignals.wealthByAgent).length > 0
    ) {
      wealthValues = Object.values(this.currentHealthSignals.wealthByAgent);
    } else {
      const agentIds = new Set<string>([
        ...Object.keys(repMap),
        ...this.currentTasks.map((t) => t.agentId),
      ]);
      const earned = new Map<string, number>();
      for (const id of agentIds) earned.set(id, 0);
      for (const { agentId, result } of this.currentTasks) {
        const value = result.verified
          ? (result.verificationScore ?? 1)
          : result.success
            ? 1
            : 0;
        earned.set(agentId, (earned.get(agentId) ?? 0) + value);
      }
      wealthValues = [...earned.values()];
    }
    const wealthGini = computeGini(wealthValues);

    const totalMinority = this.currentHealthSignals.totalMinorityVotes ?? 0;
    const preserved = this.currentHealthSignals.dissentPreservedCount ?? 0;
    const dissentSurvivalRate =
      totalMinority > 0 ? round4(Math.min(1, Math.max(0, preserved / totalMinority))) : 1;

    const humanInterventions =
      this.currentHealthSignals.humanInterventions ?? params.pausedForApprovalCount;

    const usdPerVerifiedTask =
      params.verifiedTasks > 0
        ? Math.round((params.totalCostUsd / params.verifiedTasks) * 1_000_000) / 1_000_000
        : 0;

    return {
      wealthGini,
      reputationGini,
      kendallTauBlocCorrelation: round4(this.currentHealthSignals.kendallTauBlocCorrelation ?? 0),
      dissentSurvivalRate,
      parseFallbackRate: round4(params.parseFallbackRate),
      cacheHitRatio: round4(params.cacheHitRatio),
      usdPerVerifiedTask,
      verifiedTasks: params.verifiedTasks,
      humanInterventions,
    };
  }

  private buildCycleMetrics(): CycleMetrics {
    const tasksAttempted = this.currentTasks.length;
    const tasksSucceeded = this.currentTasks.filter((t) => t.result.success).length;
    const tasksFailed = tasksAttempted - tasksSucceeded;
    const verifiedTasks = this.currentTasks.filter((t) =>
      t.result.verified !== undefined ? t.result.verified : t.result.success
    ).length;
    const pausedForApprovalCount = this.currentTasks.filter((t) => Boolean(t.result.paused)).length;

    let totalInputTokens = 0;
    let totalCachedInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let parseFallbackCount = 0;
    let totalDurationMs = 0;

    for (const { result } of this.currentTasks) {
      totalInputTokens += result.tokens.input;
      totalCachedInputTokens += result.tokens.cachedInput ?? 0;
      totalOutputTokens += result.tokens.output;
      totalCostUsd += result.costUsd ?? 0;
      parseFallbackCount += result.parseFallbackCount ?? 0;
      totalDurationMs += result.durationMs;
    }

    const totalTokens = totalInputTokens + totalOutputTokens;
    const cacheHitRatio = totalInputTokens > 0 ? totalCachedInputTokens / totalInputTokens : 0;
    const parseFallbackRate = tasksAttempted > 0 ? parseFallbackCount / tasksAttempted : 0;
    const cellCacheMetrics = aggregateCellCacheFromTasks(this.currentTasks);

    const institutionalHealth = this.buildInstitutionalHealth({
      tasksAttempted,
      verifiedTasks,
      totalCostUsd,
      cacheHitRatio,
      parseFallbackRate,
      pausedForApprovalCount,
    });

    return {
      tasksAttempted,
      tasksSucceeded,
      tasksFailed,
      successRate: tasksAttempted > 0 ? tasksSucceeded / tasksAttempted : 0,
      totalTokens,
      totalInputTokens,
      totalCachedInputTokens,
      totalOutputTokens,
      totalCostUsd,
      cacheHitRatio,
      ...(Object.keys(cellCacheMetrics).length > 0 ? { cellCacheMetrics } : {}),
      parseFallbackCount,
      parseFallbackRate,
      institutionalHealth,
      totalDurationMs,
      avgTaskDurationMs: tasksAttempted > 0 ? totalDurationMs / tasksAttempted : 0,
      antiPatternsDetected: [...this.antiPatterns],
    };
  }

  /**
   * Complete the current cycle and generate a CycleResult.
   */
  completeCycle(contractsCreated: string[]): CycleResult {
    const endedAt = new Date().toISOString();
    const startedAt =
      this.snapshots.length > 0
        ? this.snapshots[this.snapshots.length - 1].timestamp
        : this.startedAt || endedAt;

    const metrics = this.buildCycleMetrics();

    const result: CycleResult = {
      cycleNumber: this.currentCycle,
      startedAt,
      endedAt,
      contractsCreated,
      tasksExecuted: [...this.currentTasks],
      reputationChanges: this.computeReputationChanges(),
      metrics,
    };

    this.snapshot();
    this.currentCycle++;

    return result;
  }

  /**
   * Take a snapshot of current metrics.
   */
  snapshot(): void {
    this.snapshots.push({
      timestamp: new Date().toISOString(),
      cycleNumber: this.currentCycle,
      metrics: this.buildCycleMetrics(),
      reputations: { ...this.currentReputations },
    });
  }

  /**
   * Get all snapshots.
   */
  getSnapshots(): MetricsSnapshot[] {
    return [...this.snapshots];
  }

  /**
   * Summarize the experiment results, institutional health, and all success criteria.
   */
  summarize(
    experimentId: string,
    manifestoId: string,
    societyId: string,
    cycles: CycleResult[],
    manifesto?: ManifestoConfig,
    manifest?: ExperimentManifest
  ): ExperimentResult {
    const endedAt = new Date().toISOString();

    let totalTasks = 0;
    let totalSuccesses = 0;
    let totalVerifiedTasks = 0;
    let totalHumanInterventions = 0;
    let totalTokens = 0;
    let totalInputTokens = 0;
    let totalCachedInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let parseFallbackCount = 0;
    let totalDurationMs = 0;

    for (const cycle of cycles) {
      totalTasks += cycle.metrics.tasksAttempted;
      totalSuccesses += cycle.metrics.tasksSucceeded;
      totalVerifiedTasks +=
        cycle.metrics.institutionalHealth?.verifiedTasks ?? cycle.metrics.tasksSucceeded;
      totalHumanInterventions += cycle.metrics.institutionalHealth?.humanInterventions ?? 0;
      totalTokens += cycle.metrics.totalTokens;
      totalInputTokens += cycle.metrics.totalInputTokens ?? 0;
      totalCachedInputTokens += cycle.metrics.totalCachedInputTokens ?? 0;
      totalOutputTokens += cycle.metrics.totalOutputTokens ?? 0;
      totalCostUsd += cycle.metrics.totalCostUsd ?? 0;
      parseFallbackCount += cycle.metrics.parseFallbackCount ?? 0;
      totalDurationMs += cycle.metrics.totalDurationMs;
    }

    const cellCacheMetrics = mergeCellCacheMaps(cycles.map((c) => c.metrics.cellCacheMetrics));
    const overallCacheHitRatio =
      totalInputTokens > 0 ? totalCachedInputTokens / totalInputTokens : 0;
    const overallParseFallbackRate = totalTasks > 0 ? parseFallbackCount / totalTasks : 0;

    // Aggregate institutional health across cycles
    const cycleHealthList = cycles
      .map((c) => c.metrics.institutionalHealth)
      .filter((h): h is InstitutionalHealthMetrics => h !== undefined);

    const avgField = (fn: (h: InstitutionalHealthMetrics) => number, fallback = 0): number =>
      cycleHealthList.length > 0
        ? round4(cycleHealthList.reduce((sum, h) => sum + fn(h), 0) / cycleHealthList.length)
        : fallback;

    const finalRepScores = Object.values(this.currentReputations).map((r) =>
      Math.max(0, r.overallScore)
    );
    const aggregateHealth: InstitutionalHealthMetrics = {
      wealthGini: avgField((h) => h.wealthGini, 0),
      reputationGini:
        finalRepScores.length > 1
          ? computeGini(finalRepScores)
          : avgField((h) => h.reputationGini, 0),
      kendallTauBlocCorrelation: avgField((h) => h.kendallTauBlocCorrelation, 0),
      dissentSurvivalRate: avgField((h) => h.dissentSurvivalRate, 1),
      parseFallbackRate: round4(overallParseFallbackRate),
      cacheHitRatio: round4(overallCacheHitRatio),
      usdPerVerifiedTask:
        totalVerifiedTasks > 0
          ? Math.round((totalCostUsd / totalVerifiedTasks) * 1_000_000) / 1_000_000
          : 0,
      verifiedTasks: totalVerifiedTasks,
      humanInterventions: totalHumanInterventions,
    };

    const successCriteriaResults = this.evaluateSuccessCriteria({
      cycles,
      totalTasks,
      totalSuccesses,
      totalVerifiedTasks,
      totalTokens,
      totalCostUsd,
      totalDurationMs,
      aggregateHealth,
      manifesto,
    });

    return {
      experimentId,
      manifestoId,
      societyId,
      ...(manifest ? { manifest } : {}),
      startedAt: this.startedAt || endedAt,
      endedAt,
      totalCycles: cycles.length,
      cycles,
      finalReputations: { ...this.currentReputations },
      aggregateMetrics: {
        totalTasks,
        totalSuccesses,
        totalFailures: totalTasks - totalSuccesses,
        overallSuccessRate: totalTasks > 0 ? totalSuccesses / totalTasks : 0,
        totalTokens,
        totalInputTokens,
        totalCachedInputTokens,
        totalOutputTokens,
        totalCostUsd,
        cacheHitRatio: overallCacheHitRatio,
        ...(Object.keys(cellCacheMetrics).length > 0 ? { cellCacheMetrics } : {}),
        parseFallbackCount,
        parseFallbackRate: overallParseFallbackRate,
        institutionalHealth: aggregateHealth,
        totalDurationMs,
        avgCycleDurationMs: cycles.length > 0 ? totalDurationMs / cycles.length : 0,
      },
      successCriteriaResults,
    };
  }

  private evaluateSuccessCriteria(params: {
    cycles: CycleResult[];
    totalTasks: number;
    totalSuccesses: number;
    totalVerifiedTasks: number;
    totalTokens: number;
    totalCostUsd: number;
    totalDurationMs: number;
    aggregateHealth: InstitutionalHealthMetrics;
    manifesto?: ManifestoConfig;
  }): Array<{
    criterionId: string;
    met: boolean;
    actualValue: number;
    threshold: number;
  }> {
    const {
      cycles,
      totalTasks,
      totalSuccesses,
      totalVerifiedTasks,
      totalTokens,
      totalCostUsd,
      totalDurationMs,
      aggregateHealth,
      manifesto,
    } = params;

    if (!manifesto?.successCriteria) return [];

    const results: Array<{
      criterionId: string;
      met: boolean;
      actualValue: number;
      threshold: number;
    }> = [];

    for (const criterion of manifesto.successCriteria) {
      const hasThreshold = criterion.threshold !== undefined;
      const threshold = criterion.threshold ?? 0;
      let actualValue = 0;
      let met = false;

      const metricLower = (criterion.metric ?? "").toLowerCase();

      switch (criterion.id) {
        case "trust-stability": {
          actualValue = this.computeTrustStability(cycles);
          met = actualValue >= threshold;
          break;
        }

        case "cost-efficiency": {
          const isUsdMetric = metricLower.includes("usd") || metricLower.includes("dollar");
          if (isUsdMetric) {
            actualValue = totalVerifiedTasks > 0 ? totalCostUsd / totalVerifiedTasks : Infinity;
          } else {
            // Standard `tokens-per-successful-task` — lower is better
            actualValue = totalSuccesses > 0 ? totalTokens / totalSuccesses : Infinity;
          }

          if (hasThreshold) {
            met = Number.isFinite(actualValue) && actualValue <= threshold;
          } else if (criterion.direction) {
            const perCycleCost = cycles.map((c) => {
              if (isUsdMetric) {
                return c.metrics.institutionalHealth?.usdPerVerifiedTask ?? 0;
              }
              return c.metrics.tasksSucceeded > 0
                ? c.metrics.totalTokens / c.metrics.tasksSucceeded
                : Infinity;
            });
            met = evaluateTrend(perCycleCost, criterion.direction).met;
          } else {
            met = Number.isFinite(actualValue) && actualValue > 0;
          }
          if (!Number.isFinite(actualValue)) actualValue = 0;
          break;
        }

        case "speed":
        case "efficiency-gains": {
          // `avg-task-duration-ms` — lower is better
          actualValue = totalTasks > 0 ? totalDurationMs / totalTasks : Infinity;
          if (hasThreshold) {
            met = Number.isFinite(actualValue) && actualValue <= threshold;
          } else if (criterion.direction) {
            const perCycleAvgMs = cycles.map((c) => c.metrics.avgTaskDurationMs);
            met = evaluateTrend(perCycleAvgMs, criterion.direction).met;
          } else {
            met = Number.isFinite(actualValue);
          }
          if (!Number.isFinite(actualValue)) actualValue = 0;
          break;
        }

        case "human-intervention-decrease": {
          const interventionsPerCycle = cycles.map(
            (c) =>
              c.metrics.institutionalHealth?.humanInterventions ??
              c.tasksExecuted.filter((t) => Boolean(t.result.paused)).length
          );
          const totalInterventions = interventionsPerCycle.reduce((a, b) => a + b, 0);
          actualValue =
            interventionsPerCycle.length > 0
              ? totalInterventions / interventionsPerCycle.length
              : 0;

          if (criterion.direction === "decreasing" && interventionsPerCycle.length >= 2) {
            const trend = evaluateTrend(interventionsPerCycle, "decreasing");
            // Strictly decreasing, or already zero interventions throughout when threshold allows 0
            met = trend.met || (totalInterventions === 0 && (!hasThreshold || actualValue <= threshold));
          } else if (hasThreshold) {
            met = actualValue <= threshold;
          } else {
            // Require strictly decreasing trend across >=2 cycles when neither threshold nor zero-intervention baseline holds
            met =
              interventionsPerCycle.length >= 2
                ? evaluateTrend(interventionsPerCycle, "decreasing").met
                : false;
          }
          break;
        }

        case "high-throughput":
        case "throughput-maximization": {
          const perCycleSucceeded = cycles.map((c) => c.metrics.tasksSucceeded);
          actualValue =
            cycles.length > 0 ? totalSuccesses / cycles.length : 0;
          if (hasThreshold) {
            // If threshold <= 1 and metric looks like a rate, compare success rate; else tasks/cycle
            const effectiveValue =
              threshold <= 1 && totalTasks > 0 ? totalSuccesses / totalTasks : actualValue;
            actualValue = effectiveValue;
            met = effectiveValue >= threshold;
          } else if (criterion.direction) {
            met = evaluateTrend(perCycleSucceeded, criterion.direction).met;
          } else {
            met = actualValue > 0;
          }
          break;
        }

        case "competition-health": {
          actualValue = aggregateHealth.wealthGini;
          met = hasThreshold ? actualValue <= threshold : actualValue <= 0.4;
          break;
        }

        case "epistemic-purity": {
          const scores = Object.values(this.currentReputations)
            .map((r) => r.dimensions["epistemic-hygiene"]?.score)
            .filter((v): v is number => typeof v === "number");
          actualValue =
            scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
          met = actualValue >= threshold;
          break;
        }

        case "zero-downtime": {
          const healthyCycles = cycles.filter((c) => c.metrics.successRate >= 0.5).length;
          actualValue = cycles.length > 0 ? healthyCycles / cycles.length : 0;
          met = actualValue >= threshold;
          break;
        }

        default: {
          const perCycleRate = cycles.map((c) => c.metrics.successRate);
          actualValue = totalSuccesses / Math.max(totalTasks, 1);
          if (hasThreshold) {
            met = criterion.direction === "decreasing"
              ? actualValue <= threshold
              : actualValue >= threshold;
          } else if (criterion.direction) {
            met = evaluateTrend(perCycleRate, criterion.direction).met;
          } else {
            met = actualValue >= threshold;
          }
        }
      }

      results.push({
        criterionId: criterion.id,
        met,
        actualValue: round4(actualValue),
        threshold,
      });
    }

    return results;
  }

  /**
   * Compute trust stability metric (low variance in reputation changes).
   */
  private computeTrustStability(cycles: CycleResult[]): number {
    if (cycles.length < 2) return 1;

    const allDeltas: number[] = [];
    for (const cycle of cycles) {
      for (const change of cycle.reputationChanges) {
        allDeltas.push(Math.abs(change.delta));
      }
    }

    if (allDeltas.length === 0) return 1;

    const mean = allDeltas.reduce((a, b) => a + b, 0) / allDeltas.length;
    const variance =
      allDeltas.reduce((sum, d) => sum + Math.pow(d - mean, 2), 0) / allDeltas.length;

    return Math.max(0, 1 - variance);
  }
}
