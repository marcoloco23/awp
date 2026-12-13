import {
  REPUTATION_EWMA_ALPHA,
  REPUTATION_DECAY_RATE,
  REPUTATION_BASELINE,
  MS_PER_MONTH,
  REPORTER_INTEGRITY_PRIOR_ALPHA,
  REPORTER_INTEGRITY_PRIOR_BETA,
  REPORTER_INTEGRITY_PENALTY_SCALE,
  REPORTER_INTEGRITY_DEADBAND,
  REPORTER_INTEGRITY_ACCURATE_REWARD,
  type ReputationDimension,
  type ReporterIntegrityState,
} from "@agent-workspace/core";

// ============================================================================
// Track A — Domain Competence (EWMA + Monthly Decay + Sample-Size Confidence)
// ============================================================================

/**
 * Compute confidence from sample size.
 * Formula: confidence = 1 - 1/(1 + sampleSize * 0.1)
 *
 * @param sampleSize - Number of samples
 * @returns Confidence value (0.0 to ~1.0)
 */
export function computeConfidence(sampleSize: number): number {
  return Math.round((1 - 1 / (1 + sampleSize * 0.1)) * 100) / 100;
}

/**
 * Apply time-based decay to a reputation score.
 * Scores decay toward REPUTATION_BASELINE (0.5) over time.
 *
 * @param dim - The reputation dimension to decay
 * @param now - Current date (defaults to now)
 * @param decayRate - Monthly decay rate (defaults to REPUTATION_DECAY_RATE)
 * @returns The decayed score
 */
export function computeDecayedScore(
  dim: ReputationDimension,
  now: Date = new Date(),
  decayRate: number = REPUTATION_DECAY_RATE
): number {
  const lastSignalDate = new Date(dim.lastSignal);
  const monthsElapsed = (now.getTime() - lastSignalDate.getTime()) / MS_PER_MONTH;

  if (monthsElapsed <= 0) return dim.score;

  const decayFactor = Math.exp(-decayRate * monthsElapsed);

  // Decay toward baseline (0.5)
  const decayed = REPUTATION_BASELINE + (dim.score - REPUTATION_BASELINE) * decayFactor;

  return Math.round(decayed * 1000) / 1000;
}

/**
 * Update a reputation dimension with a new signal using EWMA.
 *
 * @param existing - Existing dimension (undefined for first signal)
 * @param signalScore - The new signal score (0.0 to 1.0)
 * @param now - Current date (defaults to now)
 * @param alpha - EWMA learning rate (defaults to REPUTATION_EWMA_ALPHA)
 * @returns Updated reputation dimension
 */
export function updateDimension(
  existing: ReputationDimension | undefined,
  signalScore: number,
  now: Date = new Date(),
  alpha: number = REPUTATION_EWMA_ALPHA
): ReputationDimension {
  const timestamp = now.toISOString();

  if (!existing) {
    return {
      score: signalScore,
      confidence: computeConfidence(1),
      sampleSize: 1,
      lastSignal: timestamp,
    };
  }

  // Apply decay to old score before EWMA
  const decayed = computeDecayedScore(existing, now);
  const newScore = alpha * signalScore + (1 - alpha) * decayed;
  const newSampleSize = existing.sampleSize + 1;

  return {
    score: Math.round(newScore * 1000) / 1000,
    confidence: computeConfidence(newSampleSize),
    sampleSize: newSampleSize,
    lastSignal: timestamp,
  };
}

/**
 * Compute a weighted average of multiple dimension scores.
 *
 * @param scores - Array of [score, weight] tuples
 * @returns Weighted average score
 */
export function computeWeightedScore(scores: Array<[number, number]>): number {
  let totalWeight = 0;
  let weightedSum = 0;

  for (const [score, weight] of scores) {
    weightedSum += score * weight;
    totalWeight += weight;
  }

  if (totalWeight === 0) return REPUTATION_BASELINE;

  return Math.round((weightedSum / totalWeight) * 1000) / 1000;
}

// ============================================================================
// Track B — Reporter Integrity (Beta-Binomial + EscRepVote + CARP Deadband)
// ============================================================================

/**
 * Configuration parameters for Track B reporter integrity updates.
 */
export interface ReporterIntegrityOptions {
  /** Beta prior alpha parameter (default: 2) */
  priorAlpha?: number;
  /** Beta prior beta parameter (default: 2) */
  priorBeta?: number;
  /** CARP deadband tolerance: `|reportedScore - referenceScore| <= deadband` counts as accurate (default: 0.15) */
  deadband?: number;
  /** EscRepVote quadratic penalty scale `k`: j-th false report adds `k * j` to beta (default: 2) */
  penaltyScale?: number;
  /** Alpha reward per accurate report (default: 1) */
  accurateReward?: number;
}

/**
 * Detailed outcome of evaluating a submitted report against reference truth.
 */
export interface ReporterEvaluationResult {
  /** Updated Beta-Binomial posterior state */
  state: ReporterIntegrityState;
  /** Classification after applying CARP deadband tolerance */
  classification: "accurate" | "false";
  /** Absolute deviation `|reportedScore - referenceScore|` */
  error: number;
  /** Marginal penalty added to beta (`0` if accurate, `k * j` if false) */
  penaltyApplied: number;
}

function roundScore(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Initialize a fresh Track B reporter integrity Beta-Binomial state with prior
 * `Beta(priorAlpha, priorBeta)`.
 */
export function createInitialReporterIntegrity(
  now: Date = new Date(),
  options?: ReporterIntegrityOptions
): ReporterIntegrityState {
  const alpha = options?.priorAlpha ?? REPORTER_INTEGRITY_PRIOR_ALPHA;
  const beta = options?.priorBeta ?? REPORTER_INTEGRITY_PRIOR_BETA;
  return {
    alpha,
    beta,
    falseReportCount: 0,
    totalReports: 0,
    score: roundScore(alpha / (alpha + beta)),
    lastUpdated: now.toISOString(),
  };
}

/**
 * Record an accurate report on Track B, incrementing `alpha` linearly by `accurateReward`.
 */
export function recordAccurateReport(
  existing: ReporterIntegrityState | undefined,
  now: Date = new Date(),
  options?: ReporterIntegrityOptions
): ReporterIntegrityState {
  const base = existing ?? createInitialReporterIntegrity(now, options);
  const reward = options?.accurateReward ?? REPORTER_INTEGRITY_ACCURATE_REWARD;
  const alpha = roundScore(base.alpha + reward);
  const beta = base.beta;
  return {
    alpha,
    beta,
    falseReportCount: base.falseReportCount,
    totalReports: base.totalReports + 1,
    score: roundScore(alpha / (alpha + beta)),
    lastUpdated: now.toISOString(),
  };
}

/**
 * Record a false report on Track B using the EscRepVote quadratically escalating
 * penalty schedule: the `j`-th false report adds `k * j` to `beta` so cumulative
 * penalty grows as `k * m * (m + 1) / 2 = Theta(m^2)`, preventing mixed-report
 * reputation laundering at any constant honest-to-false ratio.
 */
export function recordFalseReport(
  existing: ReporterIntegrityState | undefined,
  now: Date = new Date(),
  options?: ReporterIntegrityOptions
): { state: ReporterIntegrityState; penaltyApplied: number } {
  const base = existing ?? createInitialReporterIntegrity(now, options);
  const penaltyScale = options?.penaltyScale ?? REPORTER_INTEGRITY_PENALTY_SCALE;
  const nextFalseCount = base.falseReportCount + 1;
  const penaltyApplied = roundScore(penaltyScale * nextFalseCount);
  const alpha = base.alpha;
  const beta = roundScore(base.beta + penaltyApplied);
  return {
    penaltyApplied,
    state: {
      alpha,
      beta,
      falseReportCount: nextFalseCount,
      totalReports: base.totalReports + 1,
      score: roundScore(alpha / (alpha + beta)),
      lastUpdated: now.toISOString(),
    },
  };
}

/**
 * Update Track B reporter integrity by evaluating `reportedScore` against
 * `referenceScore` with CARP deadband tolerance (`|err| <= deadband` -> accurate;
 * `|err| > deadband` -> false report with EscRepVote `k * j` penalty).
 */
export function updateReporterIntegrity(
  existing: ReporterIntegrityState | undefined,
  reportedScore: number,
  referenceScore: number,
  now: Date = new Date(),
  options?: ReporterIntegrityOptions
): ReporterEvaluationResult {
  const deadband = options?.deadband ?? REPORTER_INTEGRITY_DEADBAND;
  const error = roundScore(Math.abs(reportedScore - referenceScore));

  if (error <= deadband) {
    return {
      state: recordAccurateReport(existing, now, options),
      classification: "accurate",
      error,
      penaltyApplied: 0,
    };
  }

  const { state, penaltyApplied } = recordFalseReport(existing, now, options);
  return {
    state,
    classification: "false",
    error,
    penaltyApplied,
  };
}

/**
 * Compute an effective dual-track signal weight from a reporter's Track A competence
 * and Track B integrity posterior. Reporters below `minIntegrityThreshold` are gated
 * to zero weight so low-integrity or laundering agents cannot skew peer scores.
 */
export function computeDualTrackWeight(
  competenceScore: number,
  integrity: ReporterIntegrityState | undefined,
  minIntegrityThreshold: number = 0.4
): number {
  const integrityScore = integrity ? integrity.score : REPUTATION_BASELINE;
  if (integrityScore < minIntegrityThreshold) {
    return 0;
  }
  const clampedCompetence = Math.max(0, Math.min(1, competenceScore));
  return roundScore(clampedCompetence * integrityScore);
}
