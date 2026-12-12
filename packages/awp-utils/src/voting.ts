// ============================================================================
// Sampled Peer Juries, Randomized Review Order & Ordinal Social Choice
// (Copeland & Minimax Complete Rankings)
// ============================================================================

/**
 * Create a deterministic mulberry32 PRNG returning values in `[0, 1)`.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Produce a Fisher-Yates randomized copy of `items` to neutralize position and
 * first-mover biases during peer review and multi-option deliberation.
 */
export function randomizeReviewOrder<T>(
  items: readonly T[],
  rng: () => number = Math.random
): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Candidate eligible for peer jury sampling.
 */
export interface JuryCandidate {
  did: string;
  humanOwner?: string;
  orgCell?: string;
  /** Optional Track B reporter integrity score (0.0-1.0) */
  integrityScore?: number;
  /** Whether agent is currently active (defaults to true) */
  active?: boolean;
}

/**
 * Configuration for principal-diverse peer jury sampling.
 */
export interface JurySampleOptions {
  /** Number of jurors to sample (e.g., 5 for 3-of-5 sanctions/retractions, 7 for 5-of-7 rule patches) */
  jurySize: number;
  /** DIDs excluded due to conflict of interest (proposer, target) */
  excludeDids?: string[];
  /** Human owners excluded due to conflict of interest (e.g., proposer's owner) */
  excludeOwners?: string[];
  /** Minimum Track B integrity score required for jury eligibility (default: 0.4) */
  minIntegrity?: number;
  /** Enforce at most one juror per distinct `humanOwner` (default: true) */
  enforcePrincipalDiversity?: boolean;
  /** Optional deterministic RNG (defaults to `Math.random`) */
  rng?: () => number;
}

/**
 * Result of sampling an independent peer jury.
 */
export interface JurySampleResult {
  juryDids: string[];
  distinctPrincipals: number;
  distinctOrgCells: number;
  eligibleCount: number;
  satisfiedQuorum: boolean;
}

/**
 * Sample a randomized peer jury enforcing conflict-of-interest exclusion,
 * Track B integrity floor, and principal diversity (at most one juror per
 * distinct `humanOwner`, preferring diverse `orgCell`s).
 */
export function samplePeerJury(
  candidates: readonly JuryCandidate[],
  options: JurySampleOptions
): JurySampleResult {
  const rng = options.rng ?? Math.random;
  const minIntegrity = options.minIntegrity ?? 0.4;
  const enforcePrincipalDiversity = options.enforcePrincipalDiversity ?? true;
  const excludedDids = new Set(options.excludeDids ?? []);
  const excludedOwners = new Set(options.excludeOwners ?? []);

  const eligible = candidates.filter((c) => {
    if (c.active === false) return false;
    if (excludedDids.has(c.did)) return false;
    if (c.humanOwner && excludedOwners.has(c.humanOwner)) return false;
    if (c.integrityScore !== undefined && c.integrityScore < minIntegrity) return false;
    return true;
  });

  // Shuffle eligible pool first for unbiased selection
  const shuffled = randomizeReviewOrder(eligible, rng);

  const selected: JuryCandidate[] = [];
  const usedOwners = new Set<string>();
  const usedCells = new Set<string>();

  // Pass 1: maximize both principal diversity and org-cell diversity
  for (const cand of shuffled) {
    if (selected.length >= options.jurySize) break;
    const ownerKey = cand.humanOwner ? `owner:${cand.humanOwner}` : `did:${cand.did}`;
    if (enforcePrincipalDiversity && usedOwners.has(ownerKey)) continue;
    if (cand.orgCell && usedCells.has(cand.orgCell)) continue;

    selected.push(cand);
    usedOwners.add(ownerKey);
    if (cand.orgCell) usedCells.add(cand.orgCell);
  }

  // Pass 2: fill remaining seats while still strictly respecting principal diversity
  if (selected.length < options.jurySize) {
    const selectedDids = new Set(selected.map((s) => s.did));
    for (const cand of shuffled) {
      if (selected.length >= options.jurySize) break;
      if (selectedDids.has(cand.did)) continue;
      const ownerKey = cand.humanOwner ? `owner:${cand.humanOwner}` : `did:${cand.did}`;
      if (enforcePrincipalDiversity && usedOwners.has(ownerKey)) continue;

      selected.push(cand);
      selectedDids.add(cand.did);
      usedOwners.add(ownerKey);
      if (cand.orgCell) usedCells.add(cand.orgCell);
    }
  }

  return {
    juryDids: selected.map((s) => s.did),
    distinctPrincipals: usedOwners.size,
    distinctOrgCells: usedCells.size,
    eligibleCount: eligible.length,
    satisfiedQuorum: selected.length >= options.jurySize,
  };
}

// ============================================================================
// Complete Ordinal Social Choice: Copeland & Minimax (Simpson-Kramer)
// ============================================================================

/**
 * A voter's complete ordinal ranking over all proposal options with an
 * independence weight (typically produced by `checkIndependence`).
 */
export interface WeightedRankingBallot {
  voterDid: string;
  /** Ordered options from most preferred (index 0) to least preferred */
  ranking: string[];
  /** Independence weight (default: 1.0; N Sybils share <= 1.0 total) */
  weight?: number;
}

/**
 * Complete ordinal ranking outcome for a multi-option collective decision.
 */
export interface OrdinalRankingResult {
  method: "copeland" | "minimax";
  /** Winning option (rank 1) */
  winner: string;
  /** Complete ordered ranking from best to worst */
  orderedOptions: string[];
  /** Score per option (higher is better for both Copeland and negated worst-defeat Minimax) */
  scores: Record<string, number>;
  /** Pairwise weighted vote matrix: `pairwise[a][b]` = total weight preferring `a` over `b` */
  pairwise: Record<string, Record<string, number>>;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Validate that every ballot contains a complete permutation of `options` and build
 * the weighted pairwise preference matrix `pairwise[a][b]`.
 */
function buildPairwiseMatrix(
  options: readonly string[],
  ballots: readonly WeightedRankingBallot[]
): Record<string, Record<string, number>> {
  if (options.length < 2) {
    throw new Error("Multi-option ordinal ranking requires at least 2 options");
  }

  const optionSet = new Set(options);
  if (optionSet.size !== options.length) {
    throw new Error("Proposal options must be unique");
  }

  const pairwise: Record<string, Record<string, number>> = {};
  for (const a of options) {
    pairwise[a] = {};
    for (const b of options) {
      pairwise[a][b] = 0;
    }
  }

  for (const ballot of ballots) {
    const weight = ballot.weight ?? 1;
    if (weight <= 0) continue;

    if (ballot.ranking.length !== options.length) {
      throw new Error(
        `Ballot from "${ballot.voterDid}" must provide a complete ordinal ranking of all ${options.length} options`
      );
    }

    const pos = new Map<string, number>();
    for (let idx = 0; idx < ballot.ranking.length; idx++) {
      const opt = ballot.ranking[idx];
      if (!optionSet.has(opt) || pos.has(opt)) {
        throw new Error(
          `Ballot from "${ballot.voterDid}" contains invalid or duplicate option "${opt}"`
        );
      }
      pos.set(opt, idx);
    }

    for (let i = 0; i < options.length; i++) {
      for (let j = i + 1; j < options.length; j++) {
        const a = options[i];
        const b = options[j];
        if (pos.get(a)! < pos.get(b)!) {
          pairwise[a][b] = round4(pairwise[a][b] + weight);
        } else {
          pairwise[b][a] = round4(pairwise[b][a] + weight);
        }
      }
    }
  }

  return pairwise;
}

/**
 * Compute a complete ordinal ranking over `options` using the **Copeland** method:
 * each option scores `+1` per pairwise majority win, `+0.5` per tie, and `0` per loss,
 * breaking ties deterministically by net pairwise margin then lexicographical option ID.
 */
export function computeCopelandRanking(
  options: readonly string[],
  ballots: readonly WeightedRankingBallot[]
): OrdinalRankingResult {
  const pairwise = buildPairwiseMatrix(options, ballots);
  const scores: Record<string, number> = {};
  const netMargin: Record<string, number> = {};

  for (const a of options) {
    let score = 0;
    let margin = 0;
    for (const b of options) {
      if (a === b) continue;
      const diff = pairwise[a][b] - pairwise[b][a];
      margin += diff;
      if (diff > 1e-9) score += 1;
      else if (Math.abs(diff) <= 1e-9) score += 0.5;
    }
    scores[a] = round4(score);
    netMargin[a] = round4(margin);
  }

  const orderedOptions = [...options].sort((a, b) => {
    if (scores[b] !== scores[a]) return scores[b] - scores[a];
    if (netMargin[b] !== netMargin[a]) return netMargin[b] - netMargin[a];
    return a < b ? -1 : a > b ? 1 : 0;
  });

  return {
    method: "copeland",
    winner: orderedOptions[0],
    orderedOptions,
    scores,
    pairwise,
  };
}

/**
 * Compute a complete ordinal ranking over `options` using the **Minimax (Simpson-Kramer)**
 * method: each option is scored by the negation of its worst pairwise defeat margin
 * (`-max_b (pairwise[b][a] - pairwise[a][b])`), preferring Condorcet winners and options
 * with the smallest worst-case opposition.
 */
export function computeMinimaxRanking(
  options: readonly string[],
  ballots: readonly WeightedRankingBallot[]
): OrdinalRankingResult {
  const pairwise = buildPairwiseMatrix(options, ballots);
  const scores: Record<string, number> = {};
  const netMargin: Record<string, number> = {};

  for (const a of options) {
    let worstDefeat = -Infinity;
    let margin = 0;
    for (const b of options) {
      if (a === b) continue;
      const defeatMargin = pairwise[b][a] - pairwise[a][b];
      margin += -defeatMargin;
      if (defeatMargin > worstDefeat) {
        worstDefeat = defeatMargin;
      }
    }
    scores[a] = round4(-worstDefeat);
    netMargin[a] = round4(margin);
  }

  const orderedOptions = [...options].sort((a, b) => {
    if (scores[b] !== scores[a]) return scores[b] - scores[a];
    if (netMargin[b] !== netMargin[a]) return netMargin[b] - netMargin[a];
    return a < b ? -1 : a > b ? 1 : 0;
  });

  return {
    method: "minimax",
    winner: orderedOptions[0],
    orderedOptions,
    scores,
    pairwise,
  };
}
