import { expect, it } from "vitest";
import type { ApprovalRecord } from "@agent-workspace/store";
import { approvalDecider, reviewGroups } from "./review";
const request: ApprovalRecord = {
  id: "1",
  actorDid: "a",
  createdAt: "2026-12-01",
  status: "pending",
  approver: "owner",
  escalationPath: ["owner"],
  toolName: "classify",
  capability: "classify",
  toolArgs: { case: 1, action: "track" },
  irreversible: false,
};
const other = { ...request, id: "2", actorDid: "b" };
it("keeps all pending IDs and actors without resolving anything", () => {
  expect(
    reviewGroups([request, other, { ...other, id: "3", status: "approved" }])[0].requests
  ).toEqual([request, other]);
});
it("isolates irreversible requests and different approval contexts", () => {
  for (const change of [
    { orgId: "new" },
    { approver: "other" },
    { escalationPath: ["other"] },
    { expiresAt: "tomorrow" },
    { toolName: "other" },
    { capability: "other" },
    { reason: "mandatory" },
    { toolArgs: { case: 2, action: "track" } },
    { toolArgs: { case: 1, action: "rebook" } },
  ])
    expect(reviewGroups([request, { ...other, ...change }])).toHaveLength(2);
  expect(reviewGroups([request, other].map((r) => ({ ...r, irreversible: true })))).toHaveLength(2);
});
it("decides as the designated approver, or the first escalation step that is not the requester", () => {
  expect(approvalDecider(request)).toBe("owner");
  expect(approvalDecider({ ...request, approver: "a", escalationPath: ["a", "lead", "owner"] })).toBe(
    "lead"
  );
  expect(approvalDecider({ ...request, approver: " a ", escalationPath: ["a"] })).toBeNull();
  const { escalationPath: _path, ...legacy } = { ...request, approver: "a" };
  expect(approvalDecider(legacy as ApprovalRecord)).toBeNull();
});
it("skips null and blank escalation entries instead of failing", () => {
  const path = (escalationPath: unknown[]) =>
    approvalDecider({ ...request, approver: "a", escalationPath } as ApprovalRecord);
  expect(path([null, "", "  ", "lead"])).toBe("lead");
  expect(path([null, undefined, 7])).toBeNull();
  expect(approvalDecider({ ...request, approver: null, escalationPath: [null] } as never)).toBeNull();
});
