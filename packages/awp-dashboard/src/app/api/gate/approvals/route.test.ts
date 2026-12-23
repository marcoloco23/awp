// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { PolicyEngine } from "@agent-workspace/agent";
import { appendWorkspaceEvents, withWorkspaceStore, type ApprovalRecord } from "@agent-workspace/store";
import { CLI } from "../../../../../scripts/gate-fixture.mjs";
import { gateApprovals, toGateItem } from "@/lib/gate/approvals";
import { groupPending, historyBadge } from "@/lib/gate/queue";
import { GET, POST } from "./route";

const saved = { fleet: process.env.AWP_FLEET_DIR, url: process.env.AWP_STORE_URL };
let root: string;
let fleet: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "awp-dashboard-gate-queue-"));
});

afterAll(async () => {
  for (const [key, value] of [
    ["AWP_FLEET_DIR", saved.fleet],
    ["AWP_STORE_URL", saved.url],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  await rm(root, { recursive: true, force: true });
});

let count = 0;
beforeEach(async () => {
  fleet = join(root, `fleet-${++count}`);
  execFileSync(process.execPath, [CLI, "gate", "init"], {
    env: { ...process.env, AWP_FLEET_DIR: fleet },
    stdio: "ignore",
  });
  process.env.AWP_FLEET_DIR = fleet;
  // The fleet workspace is its own files: a store URL for the project must not redirect the queue
  process.env.AWP_STORE_URL = `sqlite://${join(root, "elsewhere.db")}`;
});

const gateRecord = (id: string, over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  id,
  status: "pending",
  actorDid: "session:claude-code:sess-1",
  capability: "gate:cloud-prod",
  toolName: "Bash",
  toolArgs: {
    class: "cloud-prod",
    kind: "aws",
    effect: "write",
    classKind: "cloud-prod/aws",
    classEffect: "cloud-prod/write",
    target: "ecs update-service @prod",
    summary: "aws ecs update-service --cluster --service --profile prod",
    repo: "infra",
  },
  irreversible: false,
  approver: "human:owner",
  escalationPath: ["human:owner"],
  reason: "Write to cloud or production",
  createdAt: new Date(Date.now() - 60_000).toISOString(),
  ...over,
});

async function seed(records: ApprovalRecord[]) {
  await withWorkspaceStore(
    fleet,
    async (store) => {
      for (const r of records) await store.approvals.create(r);
    },
    { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
  );
}

/** As the page's own fetch sends it */
const SAME_ORIGIN = { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" };

const post = (body: string, headers: Record<string, string>) =>
  POST(new Request("http://localhost:3000/api/gate/approvals", { method: "POST", headers, body }));
const decide = (body: object) => post(JSON.stringify(body), SAME_ORIGIN);

it("is empty in shadow mode", async () => {
  const res = await GET();
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ mode: "shadow", exists: true, items: [] });
});

it("lists gate requests with their class, target, project, session and summary, grouped", async () => {
  await seed([gateRecord("approval:1"), gateRecord("approval:2", { actorDid: "session:claude-code:sess-2" })]);
  const { items } = await (await GET()).json();
  expect(items).toHaveLength(2);
  expect(items[0]).toMatchObject({
    class: "cloud-prod",
    kind: "aws",
    target: "ecs update-service @prod",
    repo: "infra",
    sessionId: "sess-1",
    decider: "human:owner",
    expired: false,
  });
  const groups = groupPending(items);
  expect(groups).toHaveLength(1);
  expect(groups[0].requests.map((r: { id: string }) => r.id).sort()).toEqual(["approval:1", "approval:2"]);
});

it("decides once through the policy engine and refuses what the Human oversight page refuses", async () => {
  await seed([
    gateRecord("approval:ok"),
    gateRecord("approval:self", { approver: "session:claude-code:sess-1", escalationPath: [] }),
  ]);
  // A denial needs a reason; malformed decisions are refused before the store is touched
  expect((await decide({ approvalId: "approval:ok", status: "denied" })).status).toBe(400);
  expect((await decide({ approvalId: "approval:ok", status: "maybe" })).status).toBe(400);
  expect((await decide({ status: "approved" })).status).toBe(400);

  // decisionBy in the body is ignored: the request's approver decides, via the dashboard
  const ok = await decide({ approvalId: "approval:ok", status: "approved", decisionBy: "session:claude-code:sess-1" });
  expect(ok.status).toBe(200);
  expect((await ok.json()).item).toMatchObject({
    status: "approved",
    decisionBy: "human:owner",
    decidedVia: "dashboard",
  });
  // Single decision
  const again = await decide({ approvalId: "approval:ok", status: "denied", reason: "changed my mind" });
  expect(again.status).toBe(409);
  // Routed only to the requester
  expect((await decide({ approvalId: "approval:self", status: "approved" })).status).toBe(403);
  expect((await decide({ approvalId: "approval:none", status: "approved" })).status).toBe(404);

  const items = await (await gateApprovals(fleet)).list();
  expect(items.find((i) => i.id === "approval:self")).toMatchObject({ status: "pending", decider: null });
  // Everything went to the fleet workspace's own files, not to the store URL of the environment
  const { existsSync } = await import("node:fs");
  expect(existsSync(join(root, "elsewhere.db"))).toBe(false);
});

it("records a denial with its reason", async () => {
  await seed([gateRecord("approval:deny")]);
  const res = await decide({ approvalId: "approval:deny", status: "denied", reason: "  not on a Friday " });
  expect(res.status).toBe(200);
  expect((await res.json()).item).toMatchObject({ status: "denied", decisionNote: "not on a Friday" });
});

it.each<[string, Record<string, string>, string, number]>([
  ["a foreign Origin", { ...SAME_ORIGIN, origin: "https://evil.example" }, "approved", 403],
  ["a rebinding Host", { ...SAME_ORIGIN, host: "evil.example:3000", origin: "http://evil.example:3000" }, "approved", 403],
  [
    "a cross-site Sec-Fetch-Site",
    { host: "localhost:3000", "sec-fetch-site": "cross-site", "content-type": "application/json" },
    "denied",
    403,
  ],
  ["a form content type", { ...SAME_ORIGIN, "content-type": "application/x-www-form-urlencoded" }, "approved", 415],
])("refuses a decision with %s and writes nothing", async (_name, headers, status, code) => {
  await seed([gateRecord("approval:guarded")]);
  const body = JSON.stringify({ approvalId: "approval:guarded", status, reason: "from elsewhere" });
  const res = await post(body, headers);
  expect(res.status).toBe(code);
  expect((await (await gateApprovals(fleet)).list())[0]).toMatchObject({ id: "approval:guarded", status: "pending" });
  // The same decision from the page itself goes through
  expect((await post(body, SAME_ORIGIN)).status).toBe(200);
});

it("answers 409 and writes nothing when the event log changed while deciding", async () => {
  await seed([gateRecord("approval:raced")]);
  const decideApproval = PolicyEngine.prototype.decideApproval;
  const spy = vi
    .spyOn(PolicyEngine.prototype, "decideApproval")
    .mockImplementation(async function (this: PolicyEngine, ...args) {
      // A writer that did not wait for the workspace lock
      await appendWorkspaceEvents(fleet, [{ type: "ELSEWHERE", actorDid: "did:awp:other", payload: {} }]);
      return decideApproval.apply(this, args);
    });
  try {
    const res = await decide({ approvalId: "approval:raced", status: "approved" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(
      "The event log changed on disk while deciding; nothing was written. Try again."
    );
  } finally {
    spy.mockRestore();
  }
  expect((await (await gateApprovals(fleet)).list())[0]).toMatchObject({ id: "approval:raced", status: "pending" });
});

it.each(["approved", "denied"])("refuses to decide a request past its expiry (%s) with 409 and writes nothing", async (status) => {
  await seed([gateRecord("approval:old", { expiresAt: new Date(Date.now() - 1000).toISOString() })]);
  const { existsSync, readFileSync } = await import("node:fs");
  const file = join(fleet, ".awp", "store", "events.jsonl");
  const log = () => (existsSync(file) ? readFileSync(file, "utf-8") : null);
  const before = log();
  const res = await decide({ approvalId: "approval:old", status, reason: "too late" });
  expect(res.status).toBe(409);
  expect(log()).toBe(before);
  expect((await res.json()).error).toMatch(/expired/);
  expect((await (await gateApprovals(fleet)).list())[0]).toMatchObject({ id: "approval:old", status: "pending", expired: true });
});

it.each([
  ["null", "null"],
  ["an array", "[]"],
  ["a string", '"approve"'],
  ["no JSON", "{"],
  ["nothing", ""],
])("answers a body that is %s with 400", async (_name, body) => {
  expect((await post(body, SAME_ORIGIN)).status).toBe(400);
});

it("answers 503 with a plain reason while the ledger's last line is cut off, and decides once it is whole", async () => {
  await seed([gateRecord("approval:torn")]);
  const { appendWorkspaceEvents } = await import("@agent-workspace/store");
  await appendWorkspaceEvents(fleet, [{ type: "GATE_SHADOW_OBSERVED", actorDid: "session:x", payload: {} }]);
  const { appendFileSync, readFileSync, writeFileSync } = await import("node:fs");
  const file = join(fleet, ".awp", "store", "events.jsonl");
  const whole = readFileSync(file, "utf-8");
  appendFileSync(file, '{"seq":2,"type":"GATE_SHA');
  const res = await decide({ approvalId: "approval:torn", status: "approved" });
  expect(res.status).toBe(503);
  expect((await res.json()).error).toMatch(/last line is incomplete.*repairs itself at the next recorded call/);
  expect((await (await gateApprovals(fleet)).list().catch(() => [{ status: "pending" }]))[0].status).toBe("pending");
  writeFileSync(file, whole);
  expect((await decide({ approvalId: "approval:torn", status: "approved" })).status).toBe(200);
});

it("does not show an approval that was taken back or ran out unused as one that ran", () => {
  const closed = (consumedBy: string) =>
    historyBadge(
      toGateItem(
        gateRecord("approval:x", { status: "consumed", consumedBy, consumedAt: new Date().toISOString() } as Partial<ApprovalRecord>)
      )
    );
  expect(closed("system:gate:revoked")).toEqual({ label: "revoked", variant: "muted" });
  expect(closed("system:gate:expired-unused")).toEqual({ label: "expired", variant: "muted" });
  expect(closed("session:claude-code:abc")).toEqual({ label: "consumed", variant: "success" });
  expect(historyBadge(toGateItem(gateRecord("approval:y", { status: "denied" })))).toEqual({ label: "denied", variant: "danger" });
  expect(historyBadge(toGateItem(gateRecord("approval:z", { expiresAt: "2020-01-01T00:00:00Z" })))).toEqual({
    label: "expired",
    variant: "muted",
  });
});

it("shows a pending request past its expiry as expired", () => {
  const item = toGateItem(gateRecord("approval:old", { expiresAt: new Date(Date.now() - 1000).toISOString() }));
  expect(item.expired).toBe(true);
});

it("shows a pending request whose expiry is not a valid date as expired, as the engine treats it", () => {
  const item = toGateItem(gateRecord("approval:bad", { expiresAt: "not a date" }));
  expect(item.expired).toBe(true);
  expect(toGateItem(gateRecord("approval:none")).expired).toBe(false);
});

it("answers 404 without a fleet workspace, and creates none", async () => {
  process.env.AWP_FLEET_DIR = join(root, "absent");
  expect((await decide({ approvalId: "x", status: "approved" })).status).toBe(404);
  expect(await (await GET()).json()).toMatchObject({ exists: false, items: [] });
  const { existsSync } = await import("node:fs");
  expect(existsSync(join(root, "absent"))).toBe(false);
});

it("answers a revocation in shadow mode with what revocation needs, also on a server reachable from the network", async () => {
  const { POST: revoke } = await import("../revoke/route");
  process.env.AWP_DASHBOARD_EXPOSED = "1";
  try {
    const res = await revoke(
      new Request("http://localhost:3000/api/gate/revoke", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ id: "grant-x" }) })
    );
    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error).toMatch(/only for a gate with an approver key/);
    expect(error).not.toMatch(/clear text/);
  } finally {
    delete process.env.AWP_DASHBOARD_EXPOSED;
  }
});
