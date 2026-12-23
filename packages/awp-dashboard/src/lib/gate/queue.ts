/**
 * The approvals queue's item and grouping, safe for the browser. The server
 * side of the queue is the seam in `approvals.ts`.
 */

import type { ApprovalStatus } from "@agent-workspace/store";

/** One approval request as the queue shows it */
export interface GateApprovalItem {
  id: string;
  status: ApprovalStatus;
  /** Still pending, but past its expiry: shown as expired, not decidable */
  expired: boolean;
  tool: string;
  capability: string;
  class?: string;
  kind?: string;
  effect?: string;
  target?: string;
  /** Redacted summary of the call, when the request carries one */
  summary?: string;
  repo?: string;
  sessionId?: string;
  /** Digest of the exact call, when the request carries one (enforce mode) */
  digest?: string;
  reason?: string;
  irreversible: boolean;
  approver: string;
  /** Whom the dashboard decides on behalf of; null when nobody but the requester could */
  decider: string | null;
  createdAt: string;
  expiresAt?: string;
  decidedAt?: string;
  decisionBy?: string;
  decisionNote?: string;
  decidedVia?: string;
  consumedAt?: string;
  /** Set when the approval was closed without a call having used it */
  closedUnused?: "revoked" | "expired";

  // Signed mode only (a fleet with an approver key): what the gate stored with the request
  /** The whole call as the gate rendered it for the person who decides */
  call?: GateCallView;
  /** For an approved request: "valid" when its signature is accepted, else why the gate ignores the decision */
  signature?: string;
  /** For an approval waiting for its one call: its grant, which can be revoked, and until when it holds */
  grantId?: string;
  grantUntil?: string;
  /** For a denied request: until when the identical call by that session stays denied */
  deniedUntil?: string;
  denialInForce?: boolean;
  /** Set when a session or repository grant answered the request */
  answeredByGrant?: string;
}

/** The whole call of a gate request: `args.fullSummary` and what goes with it */
export interface GateCallView {
  /** The whole command line or tool input, redacted, cut at 2,000 characters */
  fullSummary: string;
  /** Characters left out at the end of `fullSummary` */
  fullCut: number;
  /** Commands on the line besides the parts that need the approval */
  otherParts: number;
  /** Every part that needs the approval, when there is more than one */
  parts?: { class: string; kind: string; effect: string; target?: string; summary: string }[];
  /** For a push: where it goes */
  dest?: string;
  projectDir?: string;
  gitBranch?: string;
  repoId?: string;
  policyReason?: string;
  /** For an approval of a denied request: the denied request's id */
  lifts?: string;
}

/** A session or repository grant in force, as the queue shows it */
export interface GateGrantItem {
  grantId: string;
  scope: "once" | "session" | "repo";
  class?: string;
  kind?: string;
  target?: string | null;
  session?: string;
  repoId?: string;
  notAfter: string;
  minutesLeft: number;
  uses: number;
  /** Set when the gate does not accept the grant */
  problem?: string;
}

/** How a decided or expired request is labelled: only an approval a call used reads as one that ran */
export function historyBadge(item: GateApprovalItem): { label: string; variant: "success" | "danger" | "muted" } {
  if (item.expired) return { label: "expired", variant: "muted" };
  if (item.closedUnused) return { label: item.closedUnused, variant: "muted" };
  if (item.answeredByGrant) return { label: "granted", variant: "success" };
  if (item.status === "approved" && item.signature !== undefined && item.signature !== "valid")
    return { label: "NOT SIGNED", variant: "danger" };
  return {
    label: item.status,
    variant: item.status === "approved" || item.status === "consumed" ? "success" : item.status === "denied" ? "danger" : "muted",
  };
}

/** Pending requests grouped by identical class, target and project; irreversible ones stand alone */
export function groupPending(items: readonly GateApprovalItem[]) {
  const groups = new Map<string, GateApprovalItem[]>();
  for (const item of items) {
    if (item.status !== "pending") continue;
    const key = item.irreversible
      ? `single:${item.id}`
      : JSON.stringify([item.class ?? item.capability, item.kind ?? item.tool, item.target ?? "", item.repo ?? ""]);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups].map(([key, requests]) => ({
    key,
    first: requests[0],
    requests: [...requests].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  }));
}
