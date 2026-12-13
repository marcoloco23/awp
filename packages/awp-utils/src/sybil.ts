// ============================================================================
// Sybil Resistance, Principal Independence & Coordinated Voting Bloc Detection
// ============================================================================

/**
 * An endorsement, reputation report, or vote attributed to an agent, its
 * accountable `humanOwner` principal, and optional organizational cell.
 */
export interface AttributedObservation {
  /** Acting agent DID */
  actorDid: string;
  /** Accountable human principal ID (used to collapse Sybil accounts) */
  humanOwner?: string;
  /** Organizational cell ID (used for org-cell independence dampening) */
  orgCell?: string;
  /** Optional numeric score or value contributed by this observation */
  value?: number;
  /** Optional Track B reporter integrity multiplier in [0, 1] */
  reporterIntegrity?: number;
}

/**
 * Configuration options for Sybil and independence checks.
 */
export interface IndependenceOptions {
  /** Minimum effective independent corroborators required to pass (default: 2) */
  minIndependentCorroborators?: number;
  /** Minimum distinct `humanOwner` principals required to pass (default: `minIndependentCorroborators`) */
  minDistinctPrincipals?: number;
  /** Minimum distinct `orgCell`s required when org cells are supplied (default: 1) */
  minDistinctOrgCells?: number;
  /**
   * How multiple distinct principals inside the same `orgCell` are weighted:
   * - `"sqrt"` (default): `c` distinct principals in one cell contribute `sqrt(c)` total weight
   * - `"cap"`: at most `1.0` total weight per `orgCell`
   * - `"none"`: no additional org-cell dampening beyond per-principal cap
   */
  orgCellWeighting?: "sqrt" | "cap" | "none";
}

/**
 * Per-observation computed independence weight.
 */
export interface WeightedObservation {
  actorDid: string;
  principalKey: string;
  orgCell?: string;
  weight: number;
  value?: number;
}

/**
 * Detected cluster of multiple agents sharing one accountable principal.
 */
export interface SybilCluster {
  principalKey: string;
  actorDids: string[];
  count: number;
}

/**
 * Outcome of evaluating Sybil independence across endorsements, reports, or votes.
 */
export interface IndependenceCheckResult {
  /** True when both distinct principal count and effective independent weight satisfy thresholds */
  passed: boolean;
  /** Raw number of observations submitted */
  rawCount: number;
  /** Number of distinct accountable principals (`humanOwner`, falling back to `actorDid`) */
  distinctPrincipals: number;
  /** Number of distinct organizational cells represented */
  distinctOrgCells: number;
  /** Total effective independent corroborators (guaranteed `<= distinctPrincipals`, and `<= 1` per principal) */
  effectiveIndependentCount: number;
  /** Independence-weighted mean of `value` fields, when present */
  weightedValue?: number;
  /** Per-observation normalized weights */
  weights: WeightedObservation[];
  /** Principals with 2+ participating agents (potential Sybil clusters) */
  sybilClusters: SybilCluster[];
  /** Human-readable explanation of the check result */
  reason: string;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Weight endorsements, reports, or votes by distinct `humanOwner` and `orgCell`
 * provenance so `N` Sybil accounts under one principal count as at most `1.0`
 * independent corroborator.
 */
export function checkIndependence(
  observations: AttributedObservation[],
  options?: IndependenceOptions
): IndependenceCheckResult {
  const minIndependent = options?.minIndependentCorroborators ?? 2;
  const minPrincipals = options?.minDistinctPrincipals ?? minIndependent;
  const minOrgCells = options?.minDistinctOrgCells ?? 1;
  const orgCellMode = options?.orgCellWeighting ?? "sqrt";

  if (observations.length === 0) {
    return {
      passed: false,
      rawCount: 0,
      distinctPrincipals: 0,
      distinctOrgCells: 0,
      effectiveIndependentCount: 0,
      weights: [],
      sybilClusters: [],
      reason: `No observations provided (required at least ${minIndependent} independent corroborators)`,
    };
  }

  // Group observations by accountable principal (`humanOwner` if provided, else `actorDid`)
  const byPrincipal = new Map<string, AttributedObservation[]>();
  for (const obs of observations) {
    const key = obs.humanOwner ? `owner:${obs.humanOwner}` : `did:${obs.actorDid}`;
    const list = byPrincipal.get(key) ?? [];
    list.push(obs);
    byPrincipal.set(key, list);
  }

  // Count distinct principals per orgCell to compute org-cell independence factor
  const principalsByCell = new Map<string, Set<string>>();
  for (const [principalKey, group] of byPrincipal.entries()) {
    for (const obs of group) {
      if (obs.orgCell) {
        const set = principalsByCell.get(obs.orgCell) ?? new Set<string>();
        set.add(principalKey);
        principalsByCell.set(obs.orgCell, set);
      }
    }
  }

  const sybilClusters: SybilCluster[] = [];
  for (const [principalKey, group] of byPrincipal.entries()) {
    if (group.length > 1) {
      sybilClusters.push({
        principalKey,
        actorDids: group.map((g) => g.actorDid),
        count: group.length,
      });
    }
  }

  const weights: WeightedObservation[] = [];
  let effectiveIndependentCount = 0;
  let weightedSum = 0;
  let valueWeightSum = 0;

  for (const [principalKey, group] of byPrincipal.entries()) {
    // Hard Sybil invariant: N observations under one principal split a max budget of 1.0
    const basePerActor = 1 / group.length;

    for (const obs of group) {
      let cellFactor = 1;
      if (obs.orgCell && orgCellMode !== "none") {
        const cellPrincipalCount = principalsByCell.get(obs.orgCell)?.size ?? 1;
        if (cellPrincipalCount > 1) {
          cellFactor =
            orgCellMode === "cap"
              ? 1 / cellPrincipalCount
              : 1 / Math.sqrt(cellPrincipalCount);
        }
      }

      const integrityFactor =
        obs.reporterIntegrity !== undefined
          ? Math.max(0, Math.min(1, obs.reporterIntegrity))
          : 1;

      const weight = round4(basePerActor * cellFactor * integrityFactor);
      weights.push({
        actorDid: obs.actorDid,
        principalKey,
        ...(obs.orgCell !== undefined ? { orgCell: obs.orgCell } : {}),
        weight,
        ...(obs.value !== undefined ? { value: obs.value } : {}),
      });

      effectiveIndependentCount += weight;
      if (obs.value !== undefined) {
        weightedSum += obs.value * weight;
        valueWeightSum += weight;
      }
    }
  }

  effectiveIndependentCount = round4(effectiveIndependentCount);
  const distinctPrincipals = byPrincipal.size;
  const distinctOrgCells = principalsByCell.size;

  const failures: string[] = [];
  if (distinctPrincipals < minPrincipals) {
    failures.push(
      `only ${distinctPrincipals} distinct principal(s) across ${observations.length} observation(s) (need >= ${minPrincipals})`
    );
  }
  if (effectiveIndependentCount < minIndependent) {
    failures.push(
      `effective independent weight ${effectiveIndependentCount} is below minimum ${minIndependent}`
    );
  }
  if (distinctOrgCells > 0 && distinctOrgCells < minOrgCells) {
    failures.push(
      `only ${distinctOrgCells} distinct org cell(s) represented (need >= ${minOrgCells})`
    );
  }

  const passed = failures.length === 0;
  return {
    passed,
    rawCount: observations.length,
    distinctPrincipals,
    distinctOrgCells,
    effectiveIndependentCount,
    ...(valueWeightSum > 0 ? { weightedValue: round4(weightedSum / valueWeightSum) } : {}),
    weights,
    sybilClusters,
    reason: passed
      ? `Independence satisfied: ${distinctPrincipals} distinct principals, effective weight ${effectiveIndependentCount}`
      : `Independence check failed: ${failures.join("; ")}`,
  };
}

// ============================================================================
// Kendall's Tau-b & Herfindahl-Hirschman Index (HHI) Concentration
// ============================================================================

/**
 * Compute Kendall's tau-b rank correlation coefficient (`[-1, 1]`) with exact tie
 * adjustment. Accepts either numeric score vectors of equal length or complete
 * ordinal rankings (`string[]` ordered from best to worst) over shared items.
 */
export function computeKendallTau(
  a: readonly number[] | readonly string[],
  b: readonly number[] | readonly string[]
): number {
  let vecA: number[];
  let vecB: number[];

  if (a.length === 0 || b.length === 0) return 0;

  if (typeof a[0] === "string" && typeof b[0] === "string") {
    const rankA = new Map<string, number>();
    (a as readonly string[]).forEach((item, idx) => rankA.set(item, idx));
    const rankB = new Map<string, number>();
    (b as readonly string[]).forEach((item, idx) => rankB.set(item, idx));

    const common = [...rankA.keys()].filter((k) => rankB.has(k));
    if (common.length < 2) return 0;
    vecA = common.map((k) => rankA.get(k)!);
    vecB = common.map((k) => rankB.get(k)!);
  } else {
    const numA = a as readonly number[];
    const numB = b as readonly number[];
    const len = Math.min(numA.length, numB.length);
    if (len < 2) return 0;
    vecA = numA.slice(0, len);
    vecB = numB.slice(0, len);
  }

  let concordant = 0;
  let discordant = 0;
  let tiesA = 0;
  let tiesB = 0;

  for (let i = 0; i < vecA.length; i++) {
    for (let j = i + 1; j < vecA.length; j++) {
      const diffA = vecA[i] - vecA[j];
      const diffB = vecB[i] - vecB[j];

      if (diffA === 0 && diffB === 0) {
        // Joint tie: excluded from both concordant/discordant and tie-only counts
        continue;
      } else if (diffA === 0) {
        tiesA += 1;
      } else if (diffB === 0) {
        tiesB += 1;
      } else if (diffA * diffB > 0) {
        concordant += 1;
      } else {
        discordant += 1;
      }
    }
  }

  const denom = Math.sqrt((concordant + discordant + tiesA) * (concordant + discordant + tiesB));
  if (denom === 0) return 0;
  return round4((concordant - discordant) / denom);
}

/**
 * Result of computing Herfindahl-Hirschman Index (HHI) concentration.
 */
export interface HHIResult {
  /** Raw HHI in `[1/N, 1]` (0 when empty); > 0.25 indicates high concentration */
  hhi: number;
  /** Normalized HHI in `[0, 1]`: `(HHI - 1/N) / (1 - 1/N)` */
  normalizedHhi: number;
  /** Effective number of equal-sized independent entities (`1 / HHI`) */
  effectiveEntities: number;
}

/**
 * Compute Herfindahl-Hirschman Index (HHI) concentration over positive counts or weights.
 */
export function computeHHI(weights: readonly number[]): HHIResult {
  const positive = weights.filter((w) => w > 0);
  if (positive.length === 0) {
    return { hhi: 0, normalizedHhi: 0, effectiveEntities: 0 };
  }
  const total = positive.reduce((sum, w) => sum + w, 0);
  if (total <= 0) {
    return { hhi: 0, normalizedHhi: 0, effectiveEntities: 0 };
  }

  let hhi = 0;
  for (const w of positive) {
    const share = w / total;
    hhi += share * share;
  }

  const n = positive.length;
  const normalizedHhi = n > 1 ? (hhi - 1 / n) / (1 - 1 / n) : 1;
  return {
    hhi: round4(hhi),
    normalizedHhi: round4(Math.max(0, Math.min(1, normalizedHhi))),
    effectiveEntities: hhi > 0 ? round4(1 / hhi) : 0,
  };
}

// ============================================================================
// Coordinated Voting Bloc Detection
// ============================================================================

/**
 * A single vote record used for pairwise Kendall's tau and HHI bloc detection.
 */
export interface VotingHistoryEntry {
  voterDid: string;
  proposalId: string;
  /** Numeric encoding of the vote (e.g., approve=1, abstain=0, reject=-1) or choice rank */
  numericChoice?: number;
  /** Optional categorical choice ("approve" | "reject" | "abstain" | optionId) */
  choice?: string;
  /** Optional complete ordinal ranking over proposal options */
  ranking?: string[];
  humanOwner?: string;
  orgCell?: string;
}

/**
 * A detected coordinated voting bloc whose members exhibit abnormally high rank correlation.
 */
export interface VotingBloc {
  memberDids: string[];
  size: number;
  meanPairwiseTau: number;
  distinctPrincipals: number;
}

/**
 * Configuration for `detectVotingBlocs`.
 */
export interface BlocDetectionOptions {
  /** Pairwise Kendall's tau threshold linking two voters into a bloc (default: 0.75) */
  tauThreshold?: number;
  /** Minimum shared proposals/items needed to correlate a voter pair (default: 3) */
  minSharedItems?: number;
  /** Minimum correlated bloc size to flag collusion (default: 3) */
  minBlocSize?: number;
  /** Principal HHI concentration threshold flagging centralization (default: 0.35) */
  hhiThreshold?: number;
}

/**
 * Result of coordinated voting bloc and HHI concentration analysis.
 */
export interface BlocDetectionResult {
  collusionDetected: boolean;
  blocs: VotingBloc[];
  pairwiseCorrelations: Array<{
    voterA: string;
    voterB: string;
    tau: number;
    sharedItems: number;
  }>;
  meanPairwiseTau: number;
  principalHHI: HHIResult;
  orgCellHHI: HHIResult;
  blocHHI: HHIResult;
  summary: string;
}

function encodeChoiceToNumeric(entry: VotingHistoryEntry): number {
  if (entry.numericChoice !== undefined) return entry.numericChoice;
  switch (entry.choice) {
    case "approve":
      return 1;
    case "reject":
      return -1;
    case "abstain":
      return 0;
    default: {
      // Deterministic hash bucket for custom categorical choices
      let hash = 0;
      const str = entry.choice ?? "";
      for (let i = 0; i < str.length; i++) {
        hash = (hash * 31 + str.charCodeAt(i)) | 0;
      }
      return hash;
    }
  }
}

/**
 * Detect coordinated voting blocs across proposals or ordinal rankings using
 * pairwise Kendall's tau-b rank correlation and HHI concentration metrics.
 */
export function detectVotingBlocs(
  entries: VotingHistoryEntry[],
  options?: BlocDetectionOptions
): BlocDetectionResult {
  const tauThreshold = options?.tauThreshold ?? 0.75;
  const minSharedItems = options?.minSharedItems ?? 3;
  const minBlocSize = options?.minBlocSize ?? 3;
  const hhiThreshold = options?.hhiThreshold ?? 0.35;

  // Organize votes by voterDid
  const votesByVoter = new Map<string, Map<string, VotingHistoryEntry>>();
  const ownerByVoter = new Map<string, string>();
  const cellByVoter = new Map<string, string>();

  for (const entry of entries) {
    const map = votesByVoter.get(entry.voterDid) ?? new Map<string, VotingHistoryEntry>();
    map.set(entry.proposalId, entry);
    votesByVoter.set(entry.voterDid, map);
    if (entry.humanOwner) ownerByVoter.set(entry.voterDid, entry.humanOwner);
    if (entry.orgCell) cellByVoter.set(entry.voterDid, entry.orgCell);
  }

  const voters = [...votesByVoter.keys()].sort();
  const pairwiseCorrelations: BlocDetectionResult["pairwiseCorrelations"] = [];
  const adjacency = new Map<string, Set<string>>();
  for (const v of voters) adjacency.set(v, new Set());

  for (let i = 0; i < voters.length; i++) {
    for (let j = i + 1; j < voters.length; j++) {
      const voterA = voters[i];
      const voterB = voters[j];
      const mapA = votesByVoter.get(voterA)!;
      const mapB = votesByVoter.get(voterB)!;

      const sharedProposals = [...mapA.keys()].filter((pid) => mapB.has(pid)).sort();
      if (sharedProposals.length === 0) continue;

      let tau: number;
      let sharedItems: number;

      // If comparing ordinal rankings on a single multi-option proposal, correlate the rankings directly
      if (
        sharedProposals.length === 1 &&
        mapA.get(sharedProposals[0])?.ranking &&
        mapB.get(sharedProposals[0])?.ranking
      ) {
        const rankA = mapA.get(sharedProposals[0])!.ranking!;
        const rankB = mapB.get(sharedProposals[0])!.ranking!;
        const commonCount = rankA.filter((opt) => rankB.includes(opt)).length;
        sharedItems = commonCount;
        if (sharedItems < minSharedItems) continue;
        tau = computeKendallTau(rankA, rankB);
      } else {
        sharedItems = sharedProposals.length;
        if (sharedItems < minSharedItems) continue;
        const vecA = sharedProposals.map((pid) => encodeChoiceToNumeric(mapA.get(pid)!));
        const vecB = sharedProposals.map((pid) => encodeChoiceToNumeric(mapB.get(pid)!));
        // If both vectors are constant and identical across all shared proposals, tau is 1.0
        const allSameA = vecA.every((v) => v === vecA[0]);
        const allSameB = vecB.every((v) => v === vecB[0]);
        if (allSameA && allSameB) {
          tau = vecA[0] === vecB[0] ? 1 : -1;
        } else {
          tau = computeKendallTau(vecA, vecB);
        }
      }

      pairwiseCorrelations.push({ voterA, voterB, tau, sharedItems });
      if (tau >= tauThreshold) {
        adjacency.get(voterA)!.add(voterB);
        adjacency.get(voterB)!.add(voterA);
      }
    }
  }

  // Extract connected components as candidate voting blocs
  const visited = new Set<string>();
  const blocs: VotingBloc[] = [];
  const componentSizes: number[] = [];

  for (const v of voters) {
    if (visited.has(v)) continue;
    const queue = [v];
    visited.add(v);
    const component: string[] = [];

    while (queue.length > 0) {
      const curr = queue.shift()!;
      component.push(curr);
      for (const next of adjacency.get(curr) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }

    component.sort();
    componentSizes.push(component.length);

    if (component.length >= 2) {
      const memberSet = new Set(component);
      const internalPairs = pairwiseCorrelations.filter(
        (p) => memberSet.has(p.voterA) && memberSet.has(p.voterB)
      );
      const meanTau =
        internalPairs.length > 0
          ? round4(internalPairs.reduce((s, p) => s + p.tau, 0) / internalPairs.length)
          : 0;
      const distinctPrincipals = new Set(
        component.map((m) => ownerByVoter.get(m) ?? m)
      ).size;

      blocs.push({
        memberDids: component,
        size: component.length,
        meanPairwiseTau: meanTau,
        distinctPrincipals,
      });
    }
  }

  // Compute principal and org-cell HHI concentration across participating voters
  const principalCounts = new Map<string, number>();
  const cellCounts = new Map<string, number>();
  for (const v of voters) {
    const pKey = ownerByVoter.get(v) ?? v;
    principalCounts.set(pKey, (principalCounts.get(pKey) ?? 0) + 1);
    const cell = cellByVoter.get(v);
    if (cell) {
      cellCounts.set(cell, (cellCounts.get(cell) ?? 0) + 1);
    }
  }

  const principalHHI = computeHHI([...principalCounts.values()]);
  const orgCellHHI = computeHHI([...cellCounts.values()]);
  const blocHHI = computeHHI(componentSizes);

  const meanPairwiseTau =
    pairwiseCorrelations.length > 0
      ? round4(
          pairwiseCorrelations.reduce((sum, p) => sum + p.tau, 0) /
            pairwiseCorrelations.length
        )
      : 0;

  const flaggedBlocs = blocs.filter((b) => b.size >= minBlocSize);
  const principalConcentrated =
    voters.length >= minBlocSize && principalHHI.hhi >= hhiThreshold;
  const collusionDetected = flaggedBlocs.length > 0 || principalConcentrated;

  const reasons: string[] = [];
  if (flaggedBlocs.length > 0) {
    reasons.push(
      `detected ${flaggedBlocs.length} coordinated bloc(s) (largest size ${Math.max(
        ...flaggedBlocs.map((b) => b.size)
      )}, tau >= ${tauThreshold})`
    );
  }
  if (principalConcentrated) {
    reasons.push(
      `principal voting concentration HHI=${principalHHI.hhi} >= ${hhiThreshold}`
    );
  }

  return {
    collusionDetected,
    blocs,
    pairwiseCorrelations,
    meanPairwiseTau,
    principalHHI,
    orgCellHHI,
    blocHHI,
    summary: collusionDetected
      ? `Collusion risk detected: ${reasons.join("; ")}`
      : `No coordinated voting bloc detected (mean tau=${meanPairwiseTau}, principal HHI=${principalHHI.hhi})`,
  };
}
