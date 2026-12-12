import { describe, it, expect } from "vitest";
import {
  checkIndependence,
  computeHHI,
  computeKendallTau,
  detectVotingBlocs,
  type VotingHistoryEntry,
} from "./sybil.js";

describe("Sybil & principal independence checks", () => {
  it("collapses 3 Sybil accounts under one principal to <= 1 independent corroborator", () => {
    const result = checkIndependence(
      [
        { actorDid: "did:key:sybil-1", humanOwner: "user:mallory", orgCell: "cell-a", value: 1.0 },
        { actorDid: "did:key:sybil-2", humanOwner: "user:mallory", orgCell: "cell-a", value: 1.0 },
        { actorDid: "did:key:sybil-3", humanOwner: "user:mallory", orgCell: "cell-a", value: 1.0 },
      ],
      { minIndependentCorroborators: 2 }
    );

    expect(result.passed).toBe(false);
    expect(result.rawCount).toBe(3);
    expect(result.distinctPrincipals).toBe(1);
    expect(result.effectiveIndependentCount).toBeLessThanOrEqual(1);
    expect(result.sybilClusters).toHaveLength(1);
    expect(result.sybilClusters[0].count).toBe(3);
  });

  it("passes when distinct humanOwners across independent org cells corroborate", () => {
    const result = checkIndependence(
      [
        { actorDid: "did:key:a", humanOwner: "user:alice", orgCell: "cell-1", value: 0.9 },
        { actorDid: "did:key:b", humanOwner: "user:bob", orgCell: "cell-2", value: 0.8 },
        { actorDid: "did:key:c", humanOwner: "user:carol", orgCell: "cell-3", value: 0.85 },
      ],
      { minIndependentCorroborators: 3, minDistinctOrgCells: 2 }
    );

    expect(result.passed).toBe(true);
    expect(result.distinctPrincipals).toBe(3);
    expect(result.distinctOrgCells).toBe(3);
    expect(result.effectiveIndependentCount).toBe(3);
    expect(result.sybilClusters).toHaveLength(0);
    expect(result.weightedValue).toBeCloseTo(0.85, 3);
  });

  it("dampens multiple distinct principals inside the same orgCell", () => {
    const sameCell = checkIndependence(
      [
        { actorDid: "did:key:a", humanOwner: "user:alice", orgCell: "cell-1" },
        { actorDid: "did:key:b", humanOwner: "user:bob", orgCell: "cell-1" },
        { actorDid: "did:key:c", humanOwner: "user:carol", orgCell: "cell-1" },
        { actorDid: "did:key:d", humanOwner: "user:dave", orgCell: "cell-1" },
      ],
      { minIndependentCorroborators: 2, orgCellWeighting: "sqrt" }
    );
    // 4 principals in 1 cell -> sqrt(4) = 2.0 effective weight instead of 4.0
    expect(sameCell.effectiveIndependentCount).toBe(2);

    const cappedCell = checkIndependence(
      [
        { actorDid: "did:key:a", humanOwner: "user:alice", orgCell: "cell-1" },
        { actorDid: "did:key:b", humanOwner: "user:bob", orgCell: "cell-1" },
      ],
      { minIndependentCorroborators: 2, orgCellWeighting: "cap" }
    );
    expect(cappedCell.passed).toBe(false);
    expect(cappedCell.effectiveIndependentCount).toBe(1);
  });
});

describe("Kendall's tau-b, HHI concentration & coordinated voting bloc detection", () => {
  it("computes exact Kendall's tau-b for agreement, reversal, ties, and ordinal rankings", () => {
    expect(computeKendallTau([1, 2, 3, 4], [1, 2, 3, 4])).toBe(1);
    expect(computeKendallTau([1, 2, 3, 4], [4, 3, 2, 1])).toBe(-1);
    expect(computeKendallTau(["opt-a", "opt-b", "opt-c"], ["opt-a", "opt-b", "opt-c"])).toBe(1);
    expect(computeKendallTau(["opt-a", "opt-b", "opt-c"], ["opt-c", "opt-b", "opt-a"])).toBe(-1);
    // With ties: tau-b stays strictly within [-1, 1]
    const withTies = computeKendallTau([1, 1, 2, 3], [1, 2, 2, 3]);
    expect(withTies).toBeGreaterThan(0.5);
    expect(withTies).toBeLessThanOrEqual(1);
  });

  it("computes HHI concentration for uniform vs concentrated distributions", () => {
    const uniform = computeHHI([1, 1, 1, 1]);
    expect(uniform.hhi).toBe(0.25);
    expect(uniform.normalizedHhi).toBe(0);
    expect(uniform.effectiveEntities).toBe(4);

    const monopoly = computeHHI([10]);
    expect(monopoly.hhi).toBe(1);
    expect(monopoly.effectiveEntities).toBe(1);

    const skewed = computeHHI([8, 1, 1]);
    expect(skewed.hhi).toBeGreaterThan(0.6);
  });

  it("detects a coordinated 3-voter bloc via Kendall's tau and HHI", () => {
    const proposals = ["p1", "p2", "p3", "p4", "p5"];
    const blocPattern = [1, -1, 1, 1, -1];
    const independentPatterns: Record<string, number[]> = {
      "did:key:ind-1": [1, 1, -1, 1, 1],
      "did:key:ind-2": [-1, 1, 1, -1, 1],
    };

    const entries: VotingHistoryEntry[] = [];
    for (let i = 0; i < proposals.length; i++) {
      for (const member of ["did:key:bloc-1", "did:key:bloc-2", "did:key:bloc-3"]) {
        entries.push({
          voterDid: member,
          proposalId: proposals[i],
          numericChoice: blocPattern[i],
          humanOwner: "user:cartel",
          orgCell: "cell-cartel",
        });
      }
      for (const [ind, pat] of Object.entries(independentPatterns)) {
        entries.push({
          voterDid: ind,
          proposalId: proposals[i],
          numericChoice: pat[i],
          humanOwner: `owner:${ind}`,
          orgCell: `cell:${ind}`,
        });
      }
    }

    const report = detectVotingBlocs(entries, { tauThreshold: 0.75, minBlocSize: 3 });
    expect(report.collusionDetected).toBe(true);
    expect(report.blocs.some((b) => b.size === 3 && b.meanPairwiseTau === 1)).toBe(true);
    expect(report.principalHHI.hhi).toBeGreaterThan(0.35);
  });
});
