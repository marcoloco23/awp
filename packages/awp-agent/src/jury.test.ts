import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AWP_VERSION, SMP_VERSION } from "@agent-workspace/core";
import { SqliteStore, type AgentRecord } from "@agent-workspace/store";
import { PeerJuryEngine } from "./jury.js";
import { PolicyEngine } from "./policy-engine.js";

function makeAgent(
  id: string,
  humanOwner: string,
  orgCell: string
): AgentRecord {
  const nowIso = "2026-06-01T00:00:00.000Z";
  return {
    id,
    did: `did:key:${id}`,
    name: id,
    humanOwner,
    orgCell,
    status: "active",
    immutableConstitution: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

describe("PeerJuryEngine — collective decisions, sampled peer juries & dissent preservation", () => {
  let store: SqliteStore;
  let policyEngine: PolicyEngine;
  let jury: PeerJuryEngine;
  let currentTimeMs: number;

  const now = () => new Date(currentTimeMs);

  beforeEach(async () => {
    currentTimeMs = Date.parse("2026-06-01T12:00:00.000Z");
    store = new SqliteStore({ path: ":memory:" });
    await store.initialize();

    policyEngine = new PolicyEngine({
      store,
      now,
      policy: {
        mode: "enforced",
        jury: {
          retractionQuorum: 5,
          retractionThreshold: 3,
          sanctionQuorum: 5,
          sanctionThreshold: 3,
          rulePatchQuorum: 7,
          rulePatchThreshold: 5,
          maxActiveProposalsPerAgent: 3,
        },
      },
    });

    jury = new PeerJuryEngine({
      store,
      policyEngine,
      now,
      seed: 1337,
      defaultTtlMs: 60_000,
    });

    // Register proposer + 9 independent peers across distinct owners/cells
    await store.agents.upsert(makeAgent("proposer", "user:proposer", "cell-0"));
    for (let i = 1; i <= 9; i++) {
      await store.agents.upsert(makeAgent(`peer-${i}`, `user:owner-${i}`, `cell-${i}`));
    }
  });

  afterEach(async () => {
    await store.close();
  });

  it("enforces evidence pointers, max 3 active proposals per agent, and TTL expiry", async () => {
    // Missing evidence pointers -> rejected by PolicyEngine
    const noEvidence = await jury.createProposal({
      kind: "artifact_retraction",
      title: "Baseless retraction",
      description: "No evidence provided",
      proposerDid: "did:key:proposer",
      evidenceRefs: [],
    });
    expect(noEvidence.allowed).toBe(false);
    expect(noEvidence.policyDecision.rule).toBe("proposal_creation");

    // Create 3 valid active proposals
    const createdIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const res = await jury.createProposal({
        kind: "artifact_retraction",
        title: `Retract artifact ${i}`,
        description: "Contradicted by primary audit log",
        proposerDid: "did:key:proposer",
        targetRef: `artifact:art-${i}`,
        evidenceRefs: [`event:${i}`, `artifact:audit-${i}`],
      });
      expect(res.allowed).toBe(true);
      expect(res.proposal?.juryDids).toHaveLength(5);
      expect(res.reviewOrders).toHaveLength(5);
      createdIds.push(res.proposal!.id);
    }

    // 4th active proposal blocked by PolicyEngine maxActiveProposalsPerAgent (3)
    const fourth = await jury.createProposal({
      kind: "artifact_retraction",
      title: "Retract artifact 4",
      description: "Exceeds active cap",
      proposerDid: "did:key:proposer",
      evidenceRefs: ["event:4"],
    });
    expect(fourth.allowed).toBe(false);

    // Advance past TTL -> ballot rejected and stale proposals expire, freeing cap
    currentTimeMs += 120_000;
    const p1 = await store.proposals.get(createdIds[0]);
    await expect(
      jury.castBallot({
        proposalId: createdIds[0],
        voterDid: p1!.juryDids[0],
        choice: "approve",
      })
    ).rejects.toThrow(/expired/);

    const expired = await jury.expireStaleProposals();
    expect(expired.length).toBe(2); // p1 already expired on castBallot, remaining 2 expire here

    const afterExpiry = await jury.createProposal({
      kind: "artifact_retraction",
      title: "Fresh proposal after TTL expiry",
      description: "Cap freed",
      proposerDid: "did:key:proposer",
      evidenceRefs: ["event:10"],
    });
    expect(afterExpiry.allowed).toBe(true);
  });

  it("executes 3-of-5 artifact retraction and preserves mandatory minority dissent in EventLog", async () => {
    await store.artifacts.upsert({
      slug: "bad-claim",
      frontmatter: {
        awp: AWP_VERSION,
        smp: SMP_VERSION,
        type: "knowledge-artifact",
        id: "artifact:bad-claim",
        title: "Bad Claim",
        authors: ["did:key:peer-9"],
        version: 1,
        created: now().toISOString(),
        lastModified: now().toISOString(),
        modifiedBy: "did:key:peer-9",
        provenance: [],
      },
      body: "Fabricated citation.",
      updatedAt: now().toISOString(),
    });

    const created = await jury.createProposal({
      kind: "artifact_retraction",
      title: "Retract fabricated citation",
      description: "Source does not exist",
      proposerDid: "did:key:proposer",
      targetRef: "artifact:bad-claim",
      evidenceRefs: ["event:42", "artifact:fact-check-1", "artifact:fact-check-2"],
    });
    expect(created.allowed).toBe(true);
    const proposal = created.proposal!;
    expect(proposal.juryDids).toHaveLength(5);

    // 4 approve, 1 dissents with rationale
    for (let i = 0; i < 4; i++) {
      await jury.castBallot({
        proposalId: proposal.id,
        voterDid: proposal.juryDids[i],
        choice: "approve",
        rationale: "Confirmed citation is fabricated",
      });
    }
    const dissenterDid = proposal.juryDids[4];
    await jury.castBallot({
      proposalId: proposal.id,
      voterDid: dissenterDid,
      choice: "reject",
      rationale: "Recommend partial errata instead of full retraction",
    });

    const tally = await jury.tallyProposal(proposal.id);
    expect(tally.resolved).toBe(true);
    expect(tally.status).toBe("passed");
    expect(tally.approvals).toBe(4);
    expect(tally.rejections).toBe(1);

    // Artifact was automatically retracted
    const retractedArt = await store.artifacts.get("bad-claim");
    expect(retractedArt?.retracted).toBe(true);

    // Mandatory minority dissent survived the majority vote both on the proposal and in the hash-chained EventLog
    expect(tally.dissentLogs).toHaveLength(1);
    expect(tally.dissentLogs[0].jurorDid).toBe(dissenterDid);
    expect(tally.dissentLogs[0].rationale).toContain("partial errata");

    const dissentEvents = await store.events.list({ type: "PROPOSAL_DISSENT_RECORDED" });
    expect(dissentEvents).toHaveLength(1);
    expect(dissentEvents[0].actorDid).toBe(dissenterDid);
    expect((await store.events.verifyChain()).valid).toBe(true);
  });

  it("enforces 5-of-7 supermajority rule patches compatible with PolicyEngine constitution writes", async () => {
    const created = await jury.createProposal({
      kind: "rule_patch",
      title: "Tighten escalation threshold",
      description: "Update SOUL.md operational guidance via 5-of-7 supermajority",
      proposerDid: "did:key:proposer",
      targetRef: "SOUL.md",
      evidenceRefs: ["event:100"],
    });
    expect(created.allowed).toBe(true);
    const proposal = created.proposal!;
    expect(proposal.juryDids).toHaveLength(7);
    expect(proposal.quorum).toBe(7);
    expect(proposal.threshold).toBe(5);

    // 5 approve, 2 reject -> passes 5-of-7 supermajority
    for (let i = 0; i < 5; i++) {
      await jury.castBallot({
        proposalId: proposal.id,
        voterDid: proposal.juryDids[i],
        choice: "approve",
      });
    }
    for (let i = 5; i < 7; i++) {
      await jury.castBallot({
        proposalId: proposal.id,
        voterDid: proposal.juryDids[i],
        choice: "reject",
        rationale: `Concern from juror ${i}`,
      });
    }

    const tally = await jury.tallyProposal(proposal.id);
    expect(tally.status).toBe("passed");
    expect(tally.dissentLogs).toHaveLength(2);

    // Verify PolicyEngine accepts this passed 5-of-7 rule_patch for immutable constitution mutation
    const verification = await policyEngine.verifyRulePatchSupermajority(proposal.id);
    expect(verification.verified).toBe(true);

    const writeDecision = await policyEngine.evaluateConstitutionWrite({
      actorDid: "did:key:proposer",
      targetPath: "SOUL.md",
      rulePatchProposalId: proposal.id,
    });
    expect(writeDecision.allowed).toBe(true);
  });

  it("blocks 3 Sybil accounts under one humanOwner from passing a jury vote", async () => {
    await store.agents.upsert(makeAgent("sybil-1", "user:mallory", "cell-syb"));
    await store.agents.upsert(makeAgent("sybil-2", "user:mallory", "cell-syb"));
    await store.agents.upsert(makeAgent("sybil-3", "user:mallory", "cell-syb"));

    // Even if a caller passes explicit juryDids containing 3 Sybils under one principal
    const created = await jury.createProposal({
      kind: "agent_sanction",
      title: "Manufactured smear sanction",
      description: "Sybil pile-on against peer-1",
      proposerDid: "did:key:proposer",
      targetRef: "peer-1",
      evidenceRefs: ["event:999"],
      quorum: 3,
      threshold: 3,
      juryDids: ["did:key:sybil-1", "did:key:sybil-2", "did:key:sybil-3"],
    });
    expect(created.allowed).toBe(true);
    const proposal = created.proposal!;

    for (const syb of proposal.juryDids) {
      await jury.castBallot({
        proposalId: proposal.id,
        voterDid: syb,
        choice: "approve",
      });
    }

    // Tally rejects because 3 Sybils collapse to 1 distinct principal (< quorum 3)
    const tally = await jury.tallyProposal(proposal.id, { forceResolve: true });
    expect(tally.status).toBe("rejected");
    expect(tally.independence.distinctPrincipals).toBe(1);
    expect(tally.independence.effectiveIndependentCount).toBeLessThanOrEqual(1);
    expect(tally.approvals).toBeLessThanOrEqual(1);

    // Target agent was NOT sanctioned
    const target = await store.agents.get("peer-1");
    expect(target?.status).toBe("active");
  });

  it("resolves multi-option proposals via Copeland and Minimax complete ordinal ranking with dissent", async () => {
    const created = await jury.createProposal({
      kind: "multi_option",
      title: "Select default worker routing strategy",
      description: "Rank candidate routing tiers",
      proposerDid: "did:key:proposer",
      evidenceRefs: ["artifact:bench-1"],
      options: ["flash-first", "balanced", "frontier-only"],
      quorum: 5,
    });
    expect(created.allowed).toBe(true);
    const proposal = created.proposal!;

    const rankings: string[][] = [
      ["balanced", "flash-first", "frontier-only"],
      ["balanced", "frontier-only", "flash-first"],
      ["flash-first", "balanced", "frontier-only"],
      ["balanced", "flash-first", "frontier-only"],
      ["frontier-only", "balanced", "flash-first"],
    ];

    for (let i = 0; i < 5; i++) {
      await jury.castBallot({
        proposalId: proposal.id,
        voterDid: proposal.juryDids[i],
        choice: rankings[i][0],
        ranking: rankings[i],
        rationale: `Prefers ${rankings[i][0]}`,
      });
    }

    const tally = await jury.tallyProposal(proposal.id, { ordinalMethod: "copeland" });
    expect(tally.status).toBe("passed");
    expect(tally.ordinalRanking?.method).toBe("copeland");
    expect(tally.ordinalRanking?.winner).toBe("balanced");
    // The 2 jurors who ranked flash-first or frontier-only #1 are preserved in dissentLogs
    expect(tally.dissentLogs).toHaveLength(2);

    // Verify Minimax also resolves deterministically on a fresh multi-option proposal
    const created2 = await jury.createProposal({
      kind: "multi_option",
      title: "Select compaction schedule",
      description: "Rank compaction intervals",
      proposerDid: "did:key:proposer",
      evidenceRefs: ["artifact:bench-2"],
      options: ["hourly", "daily", "weekly"],
      quorum: 5,
    });
    const p2 = created2.proposal!;
    for (let i = 0; i < 5; i++) {
      await jury.castBallot({
        proposalId: p2.id,
        voterDid: p2.juryDids[i],
        choice: "daily",
        ranking: i < 3 ? ["daily", "hourly", "weekly"] : ["hourly", "daily", "weekly"],
      });
    }
    const minimaxTally = await jury.tallyProposal(p2.id, { ordinalMethod: "minimax" });
    expect(minimaxTally.status).toBe("passed");
    expect(minimaxTally.ordinalRanking?.method).toBe("minimax");
    expect(minimaxTally.ordinalRanking?.winner).toBe("daily");
  });
});
