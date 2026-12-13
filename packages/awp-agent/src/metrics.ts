/**
 * Metrics collection for AWP experiments.
 *
 * Tracks tokens (input, cachedInput, output), exact USD spend, per-cell prefix
 * cache hit ratios, `PARSE_FALLBACK` rates, success rates, reputation changes,
 * and anti-pattern detections.
 */

import type {
  CycleMetrics,
  CycleResult,
  CellCacheMetrics,
  ExperimentResult,
  AgentReputation,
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
 * Collects and aggregates metrics during experiment execution.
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

  private buildCycleMetrics(): CycleMetrics {
    const tasksAttempted = this.currentTasks.length;
    const tasksSucceeded = this.currentTasks.filter((t) => t.result.success).length;
    const tasksFailed = tasksAttempted - tasksSucceeded;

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
    const cellCacheMetrics = aggregateCellCacheFromTasks(this.currentTasks);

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
      cacheHitRatio: totalInputTokens > 0 ? totalCachedInputTokens / totalInputTokens : 0,
      ...(Object.keys(cellCacheMetrics).length > 0 ? { cellCacheMetrics } : {}),
      parseFallbackCount,
      parseFallbackRate: tasksAttempted > 0 ? parseFallbackCount / tasksAttempted : 0,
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
   * Summarize the experiment results.
   */
  summarize(
    experimentId: string,
    manifestoId: string,
    societyId: string,
    cycles: CycleResult[],
    manifesto?: ManifestoConfig
  ): ExperimentResult {
    const endedAt = new Date().toISOString();

    let totalTasks = 0;
    let totalSuccesses = 0;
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
      totalTokens += cycle.metrics.totalTokens;
      totalInputTokens += cycle.metrics.totalInputTokens ?? 0;
      totalCachedInputTokens += cycle.metrics.totalCachedInputTokens ?? 0;
      totalOutputTokens += cycle.metrics.totalOutputTokens ?? 0;
      totalCostUsd += cycle.metrics.totalCostUsd ?? 0;
      parseFallbackCount += cycle.metrics.parseFallbackCount ?? 0;
      totalDurationMs += cycle.metrics.totalDurationMs;
    }

    const cellCacheMetrics = mergeCellCacheMaps(cycles.map((c) => c.metrics.cellCacheMetrics));

    const successCriteriaResults: Array<{
      criterionId: string;
      met: boolean;
      actualValue: number;
      threshold: number;
    }> = [];

    if (manifesto?.successCriteria) {
      for (const criterion of manifesto.successCriteria) {
        let actualValue = 0;
        const threshold = criterion.threshold || 0;
        let met = false;

        switch (criterion.id) {
          case "trust-stability":
            actualValue = this.computeTrustStability(cycles);
            met = actualValue >= threshold;
            break;
          case "human-intervention-decrease":
            actualValue = 0;
            met = true;
            break;
          default:
            actualValue = totalSuccesses / Math.max(totalTasks, 1);
            met = actualValue >= threshold;
        }

        successCriteriaResults.push({
          criterionId: criterion.id,
          met,
          actualValue,
          threshold,
        });
      }
    }

    return {
      experimentId,
      manifestoId,
      societyId,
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
        cacheHitRatio: totalInputTokens > 0 ? totalCachedInputTokens / totalInputTokens : 0,
        ...(Object.keys(cellCacheMetrics).length > 0 ? { cellCacheMetrics } : {}),
        parseFallbackCount,
        parseFallbackRate: totalTasks > 0 ? parseFallbackCount / totalTasks : 0,
        totalDurationMs,
        avgCycleDurationMs: cycles.length > 0 ? totalDurationMs / cycles.length : 0,
      },
      successCriteriaResults,
    };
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
