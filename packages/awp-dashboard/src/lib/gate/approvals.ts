/**
 * The seam between the Gate section's approvals queue and whatever records
 * and decides gate approvals.
 *
 * Today that is the approvals store of the fleet workspace, through the same
 * server code as the Human oversight page (`readLiveApprovals`,
 * `decideLiveApproval`): the policy engine decides, it refuses a decider
 * outside the approver and escalation path and the requesting agent, a
 * request routed only to its requester is not decidable, a decision is final
 * (a second one is refused) and an approval authorizes one execution.
 *
 * Enforce mode replaces the body of `gateApprovals` (signed decisions, scoped
 * grants, revocation) and `gateMode`; the queue UI and the API route only see
 * `GateApprovals` and `GateApprovalItem`.
 */

import { isPastExpiry } from "@agent-workspace/agent";
import type { ApprovalRecord, SocietyStore } from "@agent-workspace/store";
import { decideLiveApproval, readLiveApprovals } from "@/lib/governance";
import { approvalDecider } from "@/lib/review";
import type { GateApprovalItem } from "./queue";

export type { GateApprovalItem } from "./queue";

/** How the gate runs: shadow records and never blocks. Enforce mode will be detected here. */
export type GateMode = "shadow";

export function gateMode(_fleet: string): GateMode {
  return "shadow";
}

/** A decision the queue sends */
export interface GateDecision {
  approvalId: string;
  status: "approved" | "denied";
  /** Required for a denial */
  reason?: string;
}

/** The decision is not well-formed (answered with 400) */
export class GateDecisionInputError extends Error {}

export interface GateApprovals {
  list(): Promise<GateApprovalItem[]>;
  /** The decided item; null when there is no such request */
  decide(decision: GateDecision): Promise<GateApprovalItem | null>;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const sessionOf = (actorDid: string): string | undefined =>
  /^session:[^:]+:(.+)$/.exec(actorDid)?.[1];

/** The queue's view of an approval record; gate fields come from its tool arguments */
export function toGateItem(record: ApprovalRecord, now: Date = new Date()): GateApprovalItem {
  const args = record.toolArgs ?? {};
  // The engine's rule, so the queue shows as expired what deciding refuses as expired
  const expired = record.status === "pending" && isPastExpiry(record.expiresAt, now.getTime());
  return {
    id: record.id,
    status: record.status,
    expired,
    tool: record.toolName,
    capability: record.capability,
    class: text(args.class) ?? (record.capability.startsWith("gate:") ? record.capability.slice(5) : undefined),
    kind: text(args.kind),
    effect: text(args.effect),
    target: text(args.target),
    summary: text(args.summary),
    repo: text(args.repo),
    sessionId: text(args.sessionId) ?? sessionOf(record.actorDid),
    digest: text(args.digest),
    reason: record.reason,
    irreversible: record.irreversible,
    approver: record.approver,
    decider: approvalDecider(record),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    decidedAt: record.decidedAt,
    decisionBy: record.decisionBy,
    decisionNote: record.decisionNote,
    decidedVia: record.decidedVia,
    consumedAt: record.consumedAt,
    // The gate closes an approval it takes back, or that ran out unused, under these names
    ...(record.status === "consumed" && record.consumedBy === "system:gate:revoked"
      ? { closedUnused: "revoked" as const }
      : record.status === "consumed" && record.consumedBy === "system:gate:expired-unused"
        ? { closedUnused: "expired" as const }
        : {}),
  };
}

/** The approvals of the fleet workspace (its own files, whatever `AWP_STORE_URL` says) */
export function gateApprovals(fleet: string, storeOverride?: SocietyStore): GateApprovals {
  const workspace = { root: fleet, ignoreEnvStore: true };
  return {
    async list() {
      const records = await readLiveApprovals(undefined, storeOverride, workspace);
      const now = new Date();
      return records.map((r) => toGateItem(r, now));
    },
    async decide(decision) {
      if (!decision.approvalId) throw new GateDecisionInputError("approvalId is required");
      if (decision.status !== "approved" && decision.status !== "denied")
        throw new GateDecisionInputError('status must be "approved" or "denied"');
      const reason = decision.reason?.trim();
      if (decision.status === "denied" && !reason)
        throw new GateDecisionInputError("A denial needs a reason");
      // The dashboard always decides on behalf of the designated approver, as the Human oversight page does
      const record = await decideLiveApproval(
        { approvalId: decision.approvalId, status: decision.status, decisionNote: reason || undefined },
        storeOverride,
        workspace
      );
      return record ? toGateItem(record) : null;
    },
  };
}
