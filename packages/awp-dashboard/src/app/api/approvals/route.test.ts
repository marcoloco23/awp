// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PolicyEngine } from "@agent-workspace/agent";
import { appendWorkspaceEvents, withWorkspaceStore } from "@agent-workspace/store";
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

const SAME_ORIGIN = { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" };

const post = (body: string, headers: Record<string, string>) =>
  POST(new Request("http://localhost:3000/api/approvals", { method: "POST", headers, body }));
const decide = (body: object) => post(JSON.stringify(body), SAME_ORIGIN);

async function pendingWorkspace() {
  const root = await mkdtemp(join(tmpdir(), "awp-dashboard-route-"));
  delete process.env.AWP_STORE_URL;
  process.env.AWP_WORKSPACE = root;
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
  return root;
}

it.each([
  ["null", "null"],
  ["an array", "[]"],
  ["no JSON", "{"],
])("answers a body that is %s with 400", async (_name, body) => {
  const root = await pendingWorkspace();
  try {
    expect((await post(body, SAME_ORIGIN)).status).toBe(400);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("answers 409 and writes nothing when the event log changed while deciding", async () => {
  const root = await pendingWorkspace();
  const decideApproval = PolicyEngine.prototype.decideApproval;
  const spy = vi
    .spyOn(PolicyEngine.prototype, "decideApproval")
    .mockImplementation(async function (this: PolicyEngine, ...args) {
      // A writer that did not wait for the workspace lock
      await appendWorkspaceEvents(root, [{ type: "ELSEWHERE", actorDid: "did:awp:other", payload: {} }]);
      return decideApproval.apply(this, args);
    });
  try {
    const res = await decide({ approvalId: "approval:1", status: "approved" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(
      "The event log changed on disk while deciding; nothing was written. Try again."
    );
    const record = await withWorkspaceStore(root, (store) => store.approvals.get("approval:1"), {
      sections: ["approvals"],
    });
    expect(record?.status).toBe("pending");
  } finally {
    spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses to decide a request past its expiry with 409 and writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "awp-dashboard-route-"));
  delete process.env.AWP_STORE_URL;
  process.env.AWP_WORKSPACE = root;
  try {
    await withWorkspaceStore(
      root,
      (store) =>
        store.approvals.create({
          id: "approval:old",
          status: "pending",
          actorDid: "did:awp:worker-1",
          capability: "deploy",
          toolName: "deploy",
          toolArgs: {},
          irreversible: false,
          approver: "user:owner",
          escalationPath: ["user:owner"],
          createdAt: new Date(Date.now() - 120_000).toISOString(),
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        }),
      { mutate: true, sections: ["approvals"] }
    );
    const res = await decide({ approvalId: "approval:old", status: "approved" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/expired/);
    const record = await withWorkspaceStore(root, (store) => store.approvals.get("approval:old"), {
      sections: ["approvals"],
    });
    expect(record?.status).toBe("pending");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each<[string, Record<string, string>, number]>([
  ["a foreign Origin", { ...SAME_ORIGIN, origin: "https://evil.example" }, 403],
  ["a rebinding Host", { ...SAME_ORIGIN, host: "evil.example:3000", origin: "http://evil.example:3000" }, 403],
  ["a cross-site Sec-Fetch-Site", { host: "localhost:3000", "sec-fetch-site": "cross-site", "content-type": "application/json" }, 403],
  ["a form content type", { ...SAME_ORIGIN, "content-type": "application/x-www-form-urlencoded" }, 415],
])("refuses a decision with %s and writes nothing", async (_name, headers, code) => {
  const root = await pendingWorkspace();
  try {
    const body = JSON.stringify({ approvalId: "approval:1", status: "approved" });
    expect((await post(body, headers)).status).toBe(code);
    const pending = await withWorkspaceStore(root, (store) => store.approvals.get("approval:1"), {
      sections: ["approvals"],
    });
    expect(pending?.status).toBe("pending");
    expect((await post(body, SAME_ORIGIN)).status).toBe(200);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
