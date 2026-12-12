/**
 * Collective Decisions & Ostrom Sampled Peer Juries Engine.
 *
 * Orchestrates proposal creation, randomized review order, Sybil-resistant
 * sampled peer juries (3-of-5 for artifact retraction / agent sanction,
 * 5-of-7 supermajority for operational rule patches), complete ordinal ranking
 * (Copeland / Minimax) for multi-option decisions, Kendall's tau + HHI voting
 * bloc detection, and mandatory minority dissent records appended to the
 * hash-chained EventLog.
 */

import { randomUUID } from "node:crypto";
import type {
  BallotRecord,
  DissentEntry,
  ProposalKind,
  ProposalRecord,
  SocietyStore,
} from "@agent-workspace/store";
import {
  checkIndependence,
  computeCopelandRanking,
  computeMinimaxRanking,
  createSeededRng,
  detectVotingBlocs,
  randomizeReviewOrder,
  samplePeerJury,
  type BlocDetectionResult,
  type IndependenceCheckResult,
  type JuryCandidate,
  type OrdinalRankingResult,
  type VotingHistoryEntry,
  type WeightedRankingBallot,
} from "@agent-workspace/utils";
import type { PolicyDecision, PolicyEngine } from "./policy-engine.js";

// ============================================================================
// Types
// ============================================================================

/**
 * Ordinal ranking method for `multi_option` collective proposals.
 */
export type OrdinalVotingMethod = "copeland" | "minimax";

/**
 * Per-juror randomized review assignment preventing position / first-mover bias.
 */
export interface JurorReviewOrder {
  jurorDid: string;
  evidenceOrder: string[];
  optionsOrder?: string[];
}

/**
 * Configuration options for `PeerJuryEngine`.
 */
export interface PeerJuryEngineOptions {
  /** Backing unified `SocietyStore` */
  store: SocietyStore;
  /** Deterministic `PolicyEngine` (enforces evidence pointers, max active proposals, supermajority rules) */
  policyEngine: PolicyEngine;
  /** Default proposal TTL in milliseconds (default: 24h) */
  defaultTtlMs?: number;
  /** Minimum Track B reporter integrity score required for jury sampling (default: 0.4) */
  minJurorIntegrity?: number;
  /** Default ordinal social-choice method for multi-option proposals (default: `"copeland"`) */
  defaultOrdinalMethod?: OrdinalVotingMethod;
  /** Optional RNG seed for deterministic jury sampling and review-order randomization */
  seed?: number;
  /** Injectable clock for deterministic TTL expiry tests */
  now?: () => Date;
}

/**
 * Input for creating a collective decision or peer jury proposal.
 */
export interface CreateProposalInput {
  id?: string;
  kind: ProposalKind;
  title: string;
  description: string;
  proposerDid: string;
  scopeOrgId?: string;
  /** Target entity reference (e.g. artifact slug or agent ID/DID) */
  targetRef?: string;
  /** Mandatory evidence pointers (enforced by PolicyEngine) */
  evidenceRefs: string[];
  /** Candidate options (required with >= 2 unique entries for `"multi_option"`) */
  options?: string[];
  /** Optional explicit TTL in milliseconds (defaults to `defaultTtlMs`) */
  ttlMs?: number;
  /** Optional explicit jury size override (defaults: 5 for retraction/sanction, 7 for rule_patch) */
  quorum?: number;
  /** Optional explicit approval threshold override (defaults: 3 for retraction/sanction, 5 for rule_patch) */
  threshold?: number;
  /** Optional explicit jury DIDs (skips sampling when provided; independence still checked on tally) */
  juryDids?: string[];
  /** Optional explicit sanction action when `kind === "agent_sanction"` (default: `"quarantined"`) */
  sanctionStatus?: "quarantined" | "suspended";
}

/**
 * Result of creating a proposal through `PeerJuryEngine`.
 */
export interface CreateProposalResult {
  allowed: boolean;
  policyDecision: PolicyDecision;
  proposal?: ProposalRecord;
  reviewOrders?: JurorReviewOrder[];
  reason: string;
}

/**
 * Input for casting a juror ballot on an open proposal.
 */
export interface CastBallotInput {
  id?: string;
  proposalId: string;
  voterDid: string;
  /** Binary choice (`"approve" | "reject" | "abstain"`) or preferred option ID */
  choice: string;
  /** Complete ordinal ranking over `proposal.options` (required for `"multi_option"`) */
  ranking?: string[];
  confidence?: number;
  rationale?: string;
  /** Explicit humanOwner override (auto-populated from `store.agents` when omitted) */
  humanOwner?: string;
  /** Explicit orgCell override (auto-populated from `store.agents` when omitted) */
  orgCell?: string;
  /** Explicitly flag this ballot as minority dissent */
  dissent?: boolean;
}

/**
 * Structured resolution returned by `tallyProposal`.
 */
export interface ProposalTallyResult {
  proposal: ProposalRecord;
  resolved: boolean;
  status: ProposalRecord["status"];
  independence: IndependenceCheckResult;
  blocAnalysis: BlocDetectionResult;
  approvals?: number;
  rejections?: number;
  abstentions?: number;
  ordinalRanking?: OrdinalRankingResult;
  dissentLogs: DissentEntry[];
  reason: string;
}

/**
 * Options for `tallyProposal`.
 */
export interface TallyProposalOptions {
  /** Ordinal method override for `"multi_option"` proposals (`"copeland" | "minimax"`) */
  ordinalMethod?: OrdinalVotingMethod;
  /** Enforce strict independence quorum even if raw ballot count >= quorum (default: true) */
  enforceIndependenceQuorum?: boolean;
  /** Force resolution before TTL expiry even if fewer than quorum ballots arrived (default: false) */
  forceResolve?: boolean;
  /** Target status applied on passed `"agent_sanction"` proposals (default: `"quarantined"`) */
  sanctionStatus?: "quarantined" | "suspended";
}

// ============================================================================
// Internal Helpers
// ============================================================================

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function stripPrefix(ref: string, prefix: string): string {
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

// ============================================================================
// PeerJuryEngine
// ============================================================================

/**
 * Ostrom sampled peer jury and collective decision engine backed by `SocietyStore`
 * and `PolicyEngine`.
 */
export class PeerJuryEngine {
  private readonly store: SocietyStore;
  private readonly policyEngine: PolicyEngine;
  private readonly defaultTtlMs: number;
  private readonly minJurorIntegrity: number;
  private readonly defaultOrdinalMethod: OrdinalVotingMethod;
  private readonly rng: () => number;
  private readonly now: () => Date;

  constructor(options: PeerJuryEngineOptions) {
    this.store = options.store;
    this.policyEngine = options.policyEngine;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
    this.minJurorIntegrity = options.minJurorIntegrity ?? 0.4;
    this.defaultOrdinalMethod = options.defaultOrdinalMethod ?? "copeland";
    this.rng = options.seed !== undefined ? createSeededRng(options.seed) : Math.random;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Resolve default `(quorum, threshold)` rules from `GovernancePolicy.jury`
   * for each proposal kind:
   * - `artifact_retraction`: 3-of-5
   * - `agent_sanction`: 3-of-5
   * - `rule_patch`: 5-of-7 supermajority
   * - `multi_option` / `custom`: 3-of-5 (or caller override)
   */
  resolveKindDefaults(kind: ProposalKind): { quorum: number; threshold: number } {
    const jury = this.policyEngine.getPolicy().jury;
    const constitution = this.policyEngine.getPolicy().constitution;
    switch (kind) {
      case "artifact_retraction":
        return {
          quorum: jury?.retractionQuorum ?? 5,
          threshold: jury?.retractionThreshold ?? 3,
        };
      case "agent_sanction":
        return {
          quorum: jury?.sanctionQuorum ?? 5,
          threshold: jury?.sanctionThreshold ?? 3,
        };
      case "rule_patch": {
        const quorum = jury?.rulePatchQuorum ?? constitution.rulePatchQuorum ?? 7;
        const threshold =
          jury?.rulePatchThreshold ??
          Math.ceil(quorum * (constitution.supermajorityFraction ?? 5 / 7));
        return { quorum, threshold };
      }
      case "multi_option":
      case "custom":
        return { quorum: 5, threshold: 3 };
    }
  }

  /**
   * Create a proposal after validating evidence pointers and active proposal caps
   * via `PolicyEngine.evaluateProposalCreation`, sampling an independent peer jury,
   * and generating randomized per-juror review orders.
   */
  async createProposal(input: CreateProposalInput): Promise<CreateProposalResult> {
    // Expire any stale proposals first so expired proposals do not count against active cap
    await this.expireStaleProposals();

    const policyDecision = await this.policyEngine.evaluateProposalCreation({
      actorDid: input.proposerDid,
      kind: input.kind,
      scopeOrgId: input.scopeOrgId,
      evidenceRefs: input.evidenceRefs,
    });

    if (!policyDecision.allowed) {
      return {
        allowed: false,
        policyDecision,
        reason: policyDecision.reason,
      };
    }

    if (input.kind === "multi_option") {
      const uniqueOptions = new Set(input.options ?? []);
      if (!input.options || input.options.length < 2 || uniqueOptions.size !== input.options.length) {
        throw new Error(
          'multi_option proposals require at least 2 unique candidate options'
        );
      }
    }

    const defaults = this.resolveKindDefaults(input.kind);
    const quorum = input.quorum ?? defaults.quorum;
    const threshold = input.threshold ?? defaults.threshold;

    let juryDids: string[];
    if (input.juryDids && input.juryDids.length > 0) {
      juryDids = [...new Set(input.juryDids)];
    } else {
      const allAgents = await this.store.agents.list();
      const allReps = await this.store.reputation.list();
      const repByDid = new Map(allReps.map((r) => [r.frontmatter.agentDid, r]));

      const proposerAgent = allAgents.find((a) => a.did === input.proposerDid);
      const targetAgent = input.targetRef
        ? allAgents.find(
            (a) =>
              a.did === input.targetRef ||
              a.id === input.targetRef ||
              a.id === stripPrefix(input.targetRef!, "agent:")
          )
        : undefined;

      const excludeDids = [input.proposerDid];
      if (targetAgent) excludeDids.push(targetAgent.did);
      if (input.targetRef?.startsWith("did:")) excludeDids.push(input.targetRef);

      const excludeOwners: string[] = [];
      if (proposerAgent?.humanOwner) excludeOwners.push(proposerAgent.humanOwner);
      if (targetAgent?.humanOwner) excludeOwners.push(targetAgent.humanOwner);

      const candidates: JuryCandidate[] = allAgents.map((agent) => {
        const rep = repByDid.get(agent.did);
        const integrity =
          rep?.reporterIntegrity ?? rep?.integrity ?? rep?.frontmatter.reporterIntegrity;
        return {
          did: agent.did,
          humanOwner: agent.humanOwner,
          orgCell: agent.orgCell,
          integrityScore: integrity?.score,
          active: agent.status === "active",
        };
      });

      const sampled = samplePeerJury(candidates, {
        jurySize: quorum,
        excludeDids,
        excludeOwners,
        minIntegrity: this.minJurorIntegrity,
        enforcePrincipalDiversity: true,
        rng: this.rng,
      });

      if (!sampled.satisfiedQuorum) {
        return {
          allowed: false,
          policyDecision,
          reason:
            `Insufficient independent jurors for ${input.kind} ` +
            `(sampled ${sampled.juryDids.length}/${quorum} across ${sampled.distinctPrincipals} distinct principals)`,
        };
      }

      juryDids = sampled.juryDids;
    }

    // Randomize review order per juror to eliminate first-mover and position biases
    const reviewOrders: JurorReviewOrder[] = juryDids.map((jurorDid) => ({
      jurorDid,
      evidenceOrder: randomizeReviewOrder(input.evidenceRefs, this.rng),
      ...(input.options ? { optionsOrder: randomizeReviewOrder(input.options, this.rng) } : {}),
    }));

    const now = this.now();
    const nowIso = now.toISOString();
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

    const proposal: ProposalRecord = {
      id: input.id ?? `proposal:${randomUUID()}`,
      kind: input.kind,
      title: input.title,
      description: input.description,
      proposerDid: input.proposerDid,
      ...(input.scopeOrgId ? { scopeOrgId: input.scopeOrgId } : {}),
      ...(input.targetRef ? { targetRef: input.targetRef } : {}),
      evidenceRefs: [...input.evidenceRefs],
      ...(input.options ? { options: [...input.options] } : {}),
      juryDids,
      quorum,
      threshold,
      status: "open",
      outcome: {
        reviewOrders,
        ...(input.sanctionStatus ? { sanctionStatus: input.sanctionStatus } : {}),
      },
      dissentLogs: [],
      createdAt: nowIso,
      expiresAt,
    };

    await this.store.proposals.upsert(proposal);

    await this.store.events.append({
      type: "PROPOSAL_CREATED",
      actorDid: input.proposerDid,
      timestamp: nowIso,
      payload: {
        proposalId: proposal.id,
        kind: proposal.kind,
        targetRef: proposal.targetRef,
        evidenceRefs: proposal.evidenceRefs,
        juryDids: proposal.juryDids,
        quorum: proposal.quorum,
        threshold: proposal.threshold,
        expiresAt: proposal.expiresAt,
      },
    });

    return {
      allowed: true,
      policyDecision,
      proposal,
      reviewOrders,
      reason: `Created ${proposal.kind} proposal "${proposal.id}" with ${juryDids.length}-member sampled jury`,
    };
  }

  /**
   * Cast a juror ballot on an open, non-expired proposal.
   */
  async castBallot(input: CastBallotInput): Promise<BallotRecord> {
    const proposal = await this.store.proposals.get(input.proposalId);
    if (!proposal) {
      throw new Error(`Proposal "${input.proposalId}" not found`);
    }

    const now = this.now();
    const nowIso = now.toISOString();

    if (proposal.status !== "open") {
      throw new Error(`Proposal "${proposal.id}" is not open (status: ${proposal.status})`);
    }

    if (new Date(proposal.expiresAt).getTime() <= now.getTime()) {
      await this.markProposalExpired(proposal, nowIso);
      throw new Error(`Proposal "${proposal.id}" has expired at ${proposal.expiresAt}`);
    }

    if (proposal.juryDids.length > 0 && !proposal.juryDids.includes(input.voterDid)) {
      throw new Error(`Voter "${input.voterDid}" is not a sampled juror for proposal "${proposal.id}"`);
    }

    if (proposal.kind === "multi_option") {
      if (!proposal.options || !input.ranking) {
        throw new Error(
          `Ballot for multi_option proposal "${proposal.id}" must include a complete ordinal ranking`
        );
      }
      const optionSet = new Set(proposal.options);
      const rankSet = new Set(input.ranking);
      if (
        input.ranking.length !== proposal.options.length ||
        rankSet.size !== proposal.options.length ||
        input.ranking.some((opt) => !optionSet.has(opt))
      ) {
        throw new Error(
          `Ballot ranking must be a complete permutation of options: ${proposal.options.join(", ")}`
        );
      }
    }

    const voterAgent = await this.store.agents.getByDid(input.voterDid);
    const ballot: BallotRecord = {
      id: input.id ?? `ballot:${randomUUID()}`,
      proposalId: proposal.id,
      voterDid: input.voterDid,
      ...(input.humanOwner ?? voterAgent?.humanOwner
        ? { humanOwner: input.humanOwner ?? voterAgent?.humanOwner }
        : {}),
      ...(input.orgCell ?? voterAgent?.orgCell
        ? { orgCell: input.orgCell ?? voterAgent?.orgCell }
        : {}),
      choice: input.choice,
      ...(input.ranking ? { ranking: [...input.ranking] } : {}),
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      ...(input.dissent !== undefined ? { dissent: input.dissent } : {}),
      castAt: nowIso,
    };

    await this.store.ballots.cast(ballot);

    await this.store.events.append({
      type: "BALLOT_CAST",
      actorDid: input.voterDid,
      timestamp: nowIso,
      payload: {
        ballotId: ballot.id,
        proposalId: proposal.id,
        choice: ballot.choice,
        ...(ballot.ranking ? { ranking: ballot.ranking } : {}),
        humanOwner: ballot.humanOwner,
        orgCell: ballot.orgCell,
      },
    });

    return ballot;
  }

  /**
   * Tally cast ballots with Sybil independence weighting, Kendall's tau + HHI
   * voting-bloc detection, binary majority/supermajority or Copeland/Minimax
   * complete ordinal ranking, and mandatory minority dissent logging to the EventLog.
   */
  async tallyProposal(
    proposalId: string,
    options?: TallyProposalOptions
  ): Promise<ProposalTallyResult> {
    const proposal = await this.store.proposals.get(proposalId);
    if (!proposal) {
      throw new Error(`Proposal "${proposalId}" not found`);
    }

    const now = this.now();
    const nowIso = now.toISOString();
    const ballots = await this.store.ballots.listByProposal(proposalId);
    const enforceIndependence = options?.enforceIndependenceQuorum !== false;

    const independence = checkIndependence(
      ballots.map((b) => ({
        actorDid: b.voterDid,
        humanOwner: b.humanOwner,
        orgCell: b.orgCell,
      })),
      {
        minIndependentCorroborators: proposal.quorum,
        minDistinctPrincipals: proposal.quorum,
        orgCellWeighting: "none",
      }
    );

    const historyEntries: VotingHistoryEntry[] = ballots.map((b) => ({
      voterDid: b.voterDid,
      proposalId: b.proposalId,
      choice: b.choice,
      ranking: b.ranking,
      humanOwner: b.humanOwner,
      orgCell: b.orgCell,
    }));
    const blocAnalysis = detectVotingBlocs(historyEntries);

    const isExpired = new Date(proposal.expiresAt).getTime() <= now.getTime();
    const quorumMet = enforceIndependence
      ? independence.distinctPrincipals >= proposal.quorum &&
        independence.effectiveIndependentCount >= proposal.quorum
      : ballots.length >= proposal.quorum;

    // If expired without reaching independent quorum, transition to expired
    if (isExpired && !quorumMet) {
      const expired = await this.markProposalExpired(proposal, nowIso);
      return {
        proposal: expired,
        resolved: true,
        status: "expired",
        independence,
        blocAnalysis,
        dissentLogs: expired.dissentLogs ?? [],
        reason: `Proposal "${proposal.id}" expired without reaching independent quorum (${independence.distinctPrincipals}/${proposal.quorum} distinct principals)`,
      };
    }

    // If still open and quorum not reached yet (and not force-resolving), stay open
    if (!quorumMet && !options?.forceResolve) {
      return {
        proposal,
        resolved: false,
        status: proposal.status,
        independence,
        blocAnalysis,
        dissentLogs: proposal.dissentLogs ?? [],
        reason: `Awaiting independent quorum (${independence.distinctPrincipals}/${proposal.quorum} distinct principals; ${ballots.length} raw ballots)`,
      };
    }

    // Map each voter to their principal-independence weight (N Sybils share <= 1.0)
    const weightByVoter = new Map(independence.weights.map((w) => [w.actorDid, w.weight]));

    let nextStatus: ProposalRecord["status"];
    let ordinalRanking: OrdinalRankingResult | undefined;
    let approvals = 0;
    let rejections = 0;
    let abstentions = 0;
    const dissentLogs: DissentEntry[] = [];
    let reason: string;

    if (proposal.kind === "multi_option" && proposal.options) {
      const method = options?.ordinalMethod ?? this.defaultOrdinalMethod;
      const weightedBallots: WeightedRankingBallot[] = ballots
        .filter((b) => Array.isArray(b.ranking) && b.ranking.length === proposal.options!.length)
        .map((b) => ({
          voterDid: b.voterDid,
          ranking: b.ranking!,
          weight: weightByVoter.get(b.voterDid) ?? 1,
        }));

      ordinalRanking =
        method === "minimax"
          ? computeMinimaxRanking(proposal.options, weightedBallots)
          : computeCopelandRanking(proposal.options, weightedBallots);

      nextStatus = quorumMet ? "passed" : "rejected";
      reason =
        nextStatus === "passed"
          ? `Multi-option proposal resolved via ${method}: winner "${ordinalRanking.winner}" (order: ${ordinalRanking.orderedOptions.join(" > ")})`
          : `Multi-option proposal failed independent quorum (${independence.distinctPrincipals}/${proposal.quorum})`;

      // Preserve minority dissent for jurors whose #1 choice was not the winner or who flagged dissent
      for (const b of ballots) {
        const topChoice = b.ranking?.[0] ?? b.choice;
        if (b.dissent || topChoice !== ordinalRanking.winner) {
          dissentLogs.push({
            jurorDid: b.voterDid,
            rationale:
              b.rationale ??
              `Minority preference "${topChoice}" differed from ${method} winner "${ordinalRanking.winner}"`,
            timestamp: b.castAt,
          });
        }
      }
    } else {
      // Binary collective decision (3-of-5 retraction/sanction, 5-of-7 rule_patch)
      for (const b of ballots) {
        const w = weightByVoter.get(b.voterDid) ?? 1;
        if (b.choice === "approve") approvals += w;
        else if (b.choice === "reject") rejections += w;
        else abstentions += w;
      }
      approvals = Math.round(approvals * 10000) / 10000;
      rejections = Math.round(rejections * 10000) / 10000;
      abstentions = Math.round(abstentions * 10000) / 10000;

      const requiredApprovals =
        proposal.threshold >= 1
          ? proposal.threshold
          : Math.ceil(proposal.quorum * proposal.threshold);

      nextStatus = quorumMet && approvals >= requiredApprovals ? "passed" : "rejected";
      reason =
        nextStatus === "passed"
          ? `Proposal "${proposal.id}" passed (${approvals}/${requiredApprovals} independent approvals, ${independence.distinctPrincipals} distinct principals)`
          : `Proposal "${proposal.id}" rejected (${approvals}/${requiredApprovals} independent approvals, ${independence.distinctPrincipals}/${proposal.quorum} distinct principals)`;

      // Mandatory minority dissent preservation: record every juror voting against outcome (or explicitly dissenting)
      const winningChoice = nextStatus === "passed" ? "approve" : "reject";
      for (const b of ballots) {
        if (b.dissent || (b.choice !== winningChoice && b.choice !== "abstain")) {
          dissentLogs.push({
            jurorDid: b.voterDid,
            rationale:
              b.rationale ??
              `Minority vote "${b.choice}" opposing ${nextStatus} outcome on proposal "${proposal.id}"`,
            timestamp: b.castAt,
          });
        }
      }
    }

    const updated: ProposalRecord = {
      ...proposal,
      status: nextStatus,
      dissentLogs,
      resolvedAt: nowIso,
      outcome: {
        ...(proposal.outcome ?? {}),
        resolvedBy: "peer_jury",
        approvals,
        rejections,
        abstentions,
        distinctPrincipals: independence.distinctPrincipals,
        effectiveIndependentCount: independence.effectiveIndependentCount,
        sybilClusters: independence.sybilClusters,
        principalHHI: blocAnalysis.principalHHI.hhi,
        collusionDetected: blocAnalysis.collusionDetected,
        ...(ordinalRanking ? { ordinalRanking } : {}),
        dissentCount: dissentLogs.length,
        reason,
      },
    };

    await this.store.proposals.upsert(updated);

    // Append mandatory minority dissent records to the immutable hash-chained EventLog
    for (const entry of dissentLogs) {
      await this.store.events.append({
        type: "PROPOSAL_DISSENT_RECORDED",
        actorDid: entry.jurorDid,
        timestamp: nowIso,
        payload: {
          proposalId: updated.id,
          kind: updated.kind,
          proposalStatus: updated.status,
          jurorDid: entry.jurorDid,
          rationale: entry.rationale,
          castAt: entry.timestamp,
        },
      });
    }

    // Execute deterministic governance side effects for passed retraction / sanction proposals
    if (nextStatus === "passed" && updated.targetRef) {
      if (updated.kind === "artifact_retraction") {
        const slug = stripPrefix(updated.targetRef, "artifact:");
        const artifact = await this.store.artifacts.get(slug);
        if (artifact) {
          await this.store.artifacts.upsert({
            ...artifact,
            retracted: true,
            retractedReason: `Retracted by peer jury proposal ${updated.id}: ${updated.title}`,
            updatedAt: nowIso,
          });
        }
      } else if (updated.kind === "agent_sanction" && this.policyEngine.getMode() === "enforced") {
        const targetIdOrDid = stripPrefix(updated.targetRef, "agent:");
        const agent =
          (await this.store.agents.get(targetIdOrDid)) ??
          (await this.store.agents.getByDid(updated.targetRef));
        if (agent) {
          const sanctionStatus =
            options?.sanctionStatus ??
            (updated.outcome?.sanctionStatus as "quarantined" | "suspended" | undefined) ??
            "quarantined";
          await this.store.agents.updateStatus(
            agent.id,
            sanctionStatus,
            `Sanctioned by peer jury proposal ${updated.id}: ${updated.title}`
          );
        }
      }
    }

    await this.store.events.append({
      type: "PROPOSAL_RESOLVED",
      actorDid: "system:jury",
      timestamp: nowIso,
      payload: {
        proposalId: updated.id,
        kind: updated.kind,
        status: updated.status,
        targetRef: updated.targetRef,
        distinctPrincipals: independence.distinctPrincipals,
        effectiveIndependentCount: independence.effectiveIndependentCount,
        dissentCount: dissentLogs.length,
        ...(ordinalRanking ? { winner: ordinalRanking.winner, method: ordinalRanking.method } : {}),
        reason,
      },
    });

    return {
      proposal: updated,
      resolved: true,
      status: updated.status,
      independence,
      blocAnalysis,
      ...(proposal.kind !== "multi_option" ? { approvals, rejections, abstentions } : {}),
      ...(ordinalRanking ? { ordinalRanking } : {}),
      dissentLogs,
      reason,
    };
  }

  /**
   * Expire all currently open proposals whose `expiresAt <= now` and log
   * `PROPOSAL_EXPIRED` events to the hash-chained EventLog.
   */
  async expireStaleProposals(nowOverride?: Date): Promise<ProposalRecord[]> {
    const now = nowOverride ?? this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const open = await this.store.proposals.list({ status: "open" });
    const expired: ProposalRecord[] = [];

    for (const proposal of open) {
      if (new Date(proposal.expiresAt).getTime() <= nowMs) {
        expired.push(await this.markProposalExpired(proposal, nowIso));
      }
    }
    return expired;
  }

  private async markProposalExpired(
    proposal: ProposalRecord,
    nowIso: string
  ): Promise<ProposalRecord> {
    const updated: ProposalRecord = {
      ...proposal,
      status: "expired",
      resolvedAt: nowIso,
      outcome: {
        ...(proposal.outcome ?? {}),
        expiredAt: nowIso,
      },
    };
    await this.store.proposals.upsert(updated);
    await this.store.events.append({
      type: "PROPOSAL_EXPIRED",
      actorDid: "system:jury",
      timestamp: nowIso,
      payload: {
        proposalId: proposal.id,
        kind: proposal.kind,
        expiresAt: proposal.expiresAt,
      },
    });
    return updated;
  }
}
