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
}

/** How a decided or expired request is labelled: only an approval a call used reads as one that ran */
export function historyBadge(item: GateApprovalItem): { label: string; variant: "success" | "danger" | "muted" } {
  if (item.expired) return { label: "expired", variant: "muted" };
  if (item.closedUnused) return { label: item.closedUnused, variant: "muted" };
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
