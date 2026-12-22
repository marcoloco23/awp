// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { withWorkspaceStore } from "@agent-workspace/store";
import { POST } from "./route";

const env = { url: process.env.AWP_STORE_URL, root: process.env.AWP_WORKSPACE };
afterEach(() => {
  for (const [key, value] of [
    ["AWP_STORE_URL", env.url],
    ["AWP_WORKSPACE", env.root],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const decide = (body: object) =>
  POST(new Request("http://localhost/api/approvals", { method: "POST", body: JSON.stringify(body) }));

it("answers a lost decision race with 409 and a refused decider with 403", async () => {
  const root = await mkdtemp(join(tmpdir(), "awp-dashboard-route-"));
  delete process.env.AWP_STORE_URL;
  process.env.AWP_WORKSPACE = root;
  try {
    await withWorkspaceStore(
      root,
      (store) =>
        store.approvals.create({
          id: "approval:1",
          status: "pending",
          actorDid: "did:awp:worker-1",
          capability: "deploy",
          toolName: "deploy",
          toolArgs: {},
          irreversible: false,
          approver: "user:owner",
          escalationPath: ["user:owner"],
          createdAt: new Date().toISOString(),
        }),
      { mutate: true, sections: ["approvals"] }
    );
    const refused = await decide({
      approvalId: "approval:1",
      status: "approved",
      decisionBy: "did:awp:worker-1",
    });
    expect(refused.status).toBe(403);

    expect((await decide({ approvalId: "approval:1", status: "approved" })).status).toBe(200);
    const second = await decide({ approvalId: "approval:1", status: "denied" });
    expect(second.status).toBe(409);
    expect((await second.json()).error).toMatch(/already approved/);
    expect((await decide({ approvalId: "approval:none", status: "denied" })).status).toBe(404);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
