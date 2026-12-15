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
