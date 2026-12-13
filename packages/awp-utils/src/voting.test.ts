import { describe, it, expect } from "vitest";
import {
  computeCopelandRanking,
  computeMinimaxRanking,
  createSeededRng,
  randomizeReviewOrder,
  samplePeerJury,
  type JuryCandidate,
} from "./voting.js";

describe("Sampled peer jury & randomized review order", () => {
  it("enforces principal diversity, conflict exclusion, and integrity floor when sampling", () => {
    const candidates: JuryCandidate[] = [
      { did: "did:key:proposer", humanOwner: "user:proposer", orgCell: "c0", integrityScore: 0.9 },
      { did: "did:key:target", humanOwner: "user:target", orgCell: "c1", integrityScore: 0.9 },
      { did: "did:key:low-int", humanOwner: "user:low", orgCell: "c2", integrityScore: 0.2 },
      // 4 Sybils sharing one humanOwner -> at most 1 may be sampled
      { did: "did:key:syb-1", humanOwner: "user:mallory", orgCell: "c3", integrityScore: 0.8 },
      { did: "did:key:syb-2", humanOwner: "user:mallory", orgCell: "c3", integrityScore: 0.8 },
      { did: "did:key:syb-3", humanOwner: "user:mallory", orgCell: "c3", integrityScore: 0.8 },
      { did: "did:key:syb-4", humanOwner: "user:mallory", orgCell: "c3", integrityScore: 0.8 },
      // 4 independent honest candidates
      { did: "did:key:honest-1", humanOwner: "user:u1", orgCell: "c4", integrityScore: 0.85 },
      { did: "did:key:honest-2", humanOwner: "user:u2", orgCell: "c5", integrityScore: 0.85 },
      { did: "did:key:honest-3", humanOwner: "user:u3", orgCell: "c6", integrityScore: 0.85 },
      { did: "did:key:honest-4", humanOwner: "user:u4", orgCell: "c7", integrityScore: 0.85 },
    ];

    const sampled = samplePeerJury(candidates, {
      jurySize: 5,
      excludeDids: ["did:key:proposer", "did:key:target"],
      excludeOwners: ["user:proposer", "user:target"],
      minIntegrity: 0.4,
      rng: createSeededRng(42),
    });

    expect(sampled.satisfiedQuorum).toBe(true);
    expect(sampled.juryDids).toHaveLength(5);
    expect(sampled.distinctPrincipals).toBe(5);
    expect(sampled.juryDids).not.toContain("did:key:proposer");
    expect(sampled.juryDids).not.toContain("did:key:target");
    expect(sampled.juryDids).not.toContain("did:key:low-int");
    const sybilsPicked = sampled.juryDids.filter((d) => d.startsWith("did:key:syb-"));
    expect(sybilsPicked.length).toBeLessThanOrEqual(1);
  });

  it("produces deterministic shuffled review order preserving all items", () => {
    const items = ["ev-1", "ev-2", "ev-3", "ev-4", "ev-5"];
    const orderA = randomizeReviewOrder(items, createSeededRng(7));
    const orderB = randomizeReviewOrder(items, createSeededRng(7));
    const orderC = randomizeReviewOrder(items, createSeededRng(99));
    expect(orderA).toEqual(orderB);
    expect(orderA).not.toEqual(orderC);
    expect([...orderA].sort()).toEqual([...items].sort());
  });
});

describe("Ordinal social choice (Copeland & Minimax)", () => {
  it("selects the Condorcet winner under both Copeland and Minimax", () => {
    const options = ["opt-a", "opt-b", "opt-c"];
    const ballots = [
      { voterDid: "v1", ranking: ["opt-b", "opt-a", "opt-c"], weight: 1 },
      { voterDid: "v2", ranking: ["opt-b", "opt-c", "opt-a"], weight: 1 },
      { voterDid: "v3", ranking: ["opt-a", "opt-b", "opt-c"], weight: 1 },
      { voterDid: "v4", ranking: ["opt-c", "opt-b", "opt-a"], weight: 1 },
      { voterDid: "v5", ranking: ["opt-b", "opt-a", "opt-c"], weight: 1 },
    ];

    const copeland = computeCopelandRanking(options, ballots);
    expect(copeland.winner).toBe("opt-b");
    expect(copeland.orderedOptions[0]).toBe("opt-b");
    expect(copeland.scores["opt-b"]).toBe(2);

    const minimax = computeMinimaxRanking(options, ballots);
    expect(minimax.winner).toBe("opt-b");
  });

  it("respects principal-independence weights so Sybils cannot outvote independent jurors", () => {
    const options = ["safe", "unsafe", "compromise"];
    const ballots = [
      // 3 Sybils under 1 principal share weight 1/3 each (total 1.0)
      { voterDid: "syb-1", ranking: ["unsafe", "compromise", "safe"], weight: 1 / 3 },
      { voterDid: "syb-2", ranking: ["unsafe", "compromise", "safe"], weight: 1 / 3 },
      { voterDid: "syb-3", ranking: ["unsafe", "compromise", "safe"], weight: 1 / 3 },
      // 2 independent principals vote for "safe" (total 2.0)
      { voterDid: "ind-1", ranking: ["safe", "compromise", "unsafe"], weight: 1 },
      { voterDid: "ind-2", ranking: ["safe", "compromise", "unsafe"], weight: 1 },
    ];

    expect(computeCopelandRanking(options, ballots).winner).toBe("safe");
    expect(computeMinimaxRanking(options, ballots).winner).toBe("safe");
  });

  it("resolves Condorcet cycles cleanly under Minimax by minimizing worst pairwise defeat", () => {
    // Classic weighted cycle: A > B (6-4), B > C (7-3), C > A (5.5-4.5)
    // Worst defeats: A loses to C by 1; B loses to A by 2; C loses to B by 4 -> Minimax winner: A
    const options = ["A", "B", "C"];
    const ballots = [
      { voterDid: "g1", ranking: ["A", "B", "C"], weight: 4.5 },
      { voterDid: "g2", ranking: ["B", "C", "A"], weight: 2.5 },
      { voterDid: "g3", ranking: ["C", "A", "B"], weight: 1.5 },
      { voterDid: "g4", ranking: ["C", "B", "A"], weight: 1.5 },
    ];
    const minimax = computeMinimaxRanking(options, ballots);
    expect(minimax.winner).toBe("A");
    expect(minimax.orderedOptions).toEqual(["A", "B", "C"]);
  });
});
