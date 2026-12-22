import type { ApprovalRecord } from "@agent-workspace/store";

/** Presentation only. Preserve every actor, request ID and individual decision. */
export function reviewGroups(items: ApprovalRecord[]) {
  const groups = new Map<string, ApprovalRecord[]>();
  for (const item of items) {
    if (item.status !== "pending") continue;
    const key = item.irreversible
      ? "single:" + item.id
      : JSON.stringify([
          item.orgId,
          item.approver,
          item.escalationPath,
          item.capability,
          item.toolName,
          item.toolArgs,
          item.reason,
          item.expiresAt,
        ]);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups].map(([key, requests]) => ({ key, first: requests[0], requests }));
}

/**
 * The principal the dashboard decides a request on behalf of: its designated
 * approver, or the first escalation step when the approver is the requesting
 * agent. `null` when the request is routed only to its requester, whose
 * decision the policy engine refuses.
 */
export function approvalDecider(item: ApprovalRecord): string | null {
  const requester = item.actorDid.trim();
  return (
    [item.approver, ...(item.escalationPath ?? [])]
      .filter((p): p is string => typeof p === "string" && p.trim() !== "")
      .map((principal) => principal.trim())
      .find((principal) => principal !== requester) ?? null
  );
}
