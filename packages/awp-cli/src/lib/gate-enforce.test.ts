import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeEventHash,
  verifyEventChain,
  withWorkspaceStore,
  type ApprovalRecord,
  type EventRecord,
} from "@agent-workspace/store";
import { DEFAULT_FLEET_POLICY } from "@agent-workspace/utils/gate";
import {
  approvalPaths,
  createApproverKey,
  issueGrant,
  listGrants,
  unlockApproverKey,
} from "@agent-workspace/utils/gate-approval";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  anchoredSpending,
  CHAIN_LIMITS,
  chainIndexFile,
  chainSeal,
  readChainIndex,
  type ChainIndex,
} from "./gate-chain.js";
import { gatePaths } from "./gate-fast.js";
import { GATE_EVENT, readTally } from "./gate.js";
import {
  decideGateApproval,
  decideGateCall,
  GATE_EVENTS,
  grantIdOf,
  initApproverKey,
  listGateApprovals,
  listScopedGrants,
  modeOf,
  notifyIfDue,
  onErrorOf,
  parseGateSettings,
  projectGateFile,
  readGateEvents,
  recordAskAllowed,
  replayEnforce,
  revokeGateGrant,
  setFleetMode,
  setProjectMode,
  signFleetPolicy,
  summarizeEnforcement,
  type GateCall,
  type GateDecision,
} from "./gate-enforce.js";

/** Assembled at run time: no literal here looks like a credential */
const PASS = ["correct", "horse", "battery"].join(" ");
const OTHER = ["staple", "another", "phrase"].join(" ");
const T0 = new Date("2026-03-02T09:00:00Z");
const at = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);

let base: string;
let fleet: string;
let project: string;
let env: NodeJS.ProcessEnv;

const PUSH = "git push origin main";

function call(command: string, over: Partial<GateCall> = {}): GateCall {
  return {
    harness: "claude-code",
    sessionId: "s1",
    tool: "Bash",
    input: { command, description: "run it" },
    cwd: project,
    toolUseId: `toolu_${Math.random().toString(36).slice(2)}`,
    permissionMode: "default",
    ...over,
  };
}

const decide = (c: GateCall, now: Date = T0, more: object = {}): Promise<GateDecision> =>
  decideGateCall(fleet, c, { now, env, home: join(base, "home"), ...more });

async function writePolicy(gate: unknown, sign = true): Promise<void> {
  await writeFile(
    gatePaths(fleet).policy,
    JSON.stringify({ ...DEFAULT_FLEET_POLICY, ...(gate === undefined ? {} : { gate }) }, null, 2)
  );
  if (sign && existsSync(approvalPaths(fleet).key)) await signFleetPolicy(fleet, PASS, T0);
}

/** Enforce `push-merge-main`, with an approver key */
async function enforcePush(gate: Record<string, unknown> = {}): Promise<void> {
  await initApproverKey(fleet, PASS, { now: T0 });
  await writePolicy({ modes: { "push-merge-main": "enforce" }, ...gate });
}

const approve = (id: string, now: Date = T0, more: object = {}) =>
  decideGateApproval(fleet, id, {
    status: "approved",
    passphrase: PASS,
    decidedVia: "test",
    now,
    env,
    ...more,
  });

const eventsOf = (type: string): EventRecord[] =>
  readGateEvents(fleet).filter((e) => e.type === type);

async function approvals(): Promise<ApprovalRecord[]> {
  return withWorkspaceStore(fleet, (store) => store.approvals.list(), {
    sections: ["approvals"],
    ignoreEnvStore: true,
  });
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "awp-gate-enforce-")));
  fleet = join(base, "fleet");
  project = join(base, "acme-webapp");
  env = { AWP_GATE_TRUST_FILE: join(base, "no-system-trust.json") };
  await mkdir(gatePaths(fleet).tallyDir, { recursive: true });
  await mkdir(join(fleet, ".awp", "store"), { recursive: true });
  await mkdir(join(project, ".git"), { recursive: true });
  await writeFile(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(
    join(project, ".git", "config"),
    '[remote "origin"]\n\turl = https://github.com/acme/webapp.git\n'
  );
  await writePolicy(undefined);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("gate settings", () => {
  it("has every class in shadow by default, and the defaults the docs state", () => {
    const s = parseGateSettings(DEFAULT_FLEET_POLICY);
    expect(s).toEqual({
      modes: {},
      onError: {},
      strategy: "queue",
      waitSeconds: 0,
      pendingTtlMinutes: 1440,
      approvedTtlMinutes: 60,
      deniedTtlMinutes: 60,
      projects: {},
      notify: { afterMinutes: 10 },
    });
    for (const cls of ["push-merge-main", "cloud-prod", "spend-outward", "gate-tamper"])
      expect(modeOf(s, cls, "x")).toBe("shadow");
    expect(onErrorOf(s, "gate-tamper")).toBe("deny");
    expect(onErrorOf(s, "push-merge-main")).toBe("allow");
  });

  it("refuses values it does not know, so a typo never means shadow", () => {
    const bad: unknown[] = [
      { modes: { "push-merge-mian": "enforce" } },
      { modes: { "push-merge-main/nope": "enforce" } },
      { modes: { "push-merge-main": "enforced" } },
      { modes: [] },
      { onError: { "cloud-prod": "open" } },
      { onError: { nope: "deny" } },
      { strategy: "prompt" },
      { waitSeconds: 46 },
      { waitSeconds: -1 },
      { pendingTtlMinutes: 0 },
      { approvedTtlMinutes: 1441 },
      { notify: { command: 5 } },
      "enforce",
    ];
    for (const gate of bad)
      expect(() => parseGateSettings({ gate }), JSON.stringify(gate)).toThrow();
  });

  it("says what a number of minutes may be, and that 0 is not one", () => {
    expect(() => parseGateSettings({ gate: { notify: { afterMinutes: 0 } } })).toThrow(
      "gate.notify.afterMinutes must be a number of minutes greater than 0 and at most 10080; 0 is not accepted, for the shortest time give a fraction such as 0.1"
    );
    expect(() => parseGateSettings({ gate: { pendingTtlMinutes: -5 } })).toThrow(
      /greater than 0 and at most \d+$/
    );
    expect(parseGateSettings({ gate: { notify: { afterMinutes: 0.1 } } }).notify.afterMinutes).toBe(
      0.1
    );
  });

  it("lets a kind differ from its class, and enforces gate-tamper as soon as anything is enforced", () => {
    const s = parseGateSettings({
      gate: { modes: { "cloud-prod": "enforce", "cloud-prod/terraform": "shadow" } },
    });
    expect(modeOf(s, "cloud-prod", "aws")).toBe("enforce");
    expect(modeOf(s, "cloud-prod", "terraform")).toBe("shadow");
    expect(modeOf(s, "spend-outward", "publish")).toBe("shadow");
    expect(modeOf(s, "gate-tamper", "gate-file")).toBe("enforce");
  });

  it("lets a project be stricter than the fleet and never less strict", () => {
    const fleetEnforces = parseGateSettings({ gate: { modes: { "cloud-prod": "enforce" } } });
    const loose = { file: "x", modes: { "cloud-prod": "shadow" as const } };
    expect(modeOf(fleetEnforces, "cloud-prod", "aws", loose)).toBe("enforce");
    const fleetShadow = parseGateSettings({});
    const strict = { file: "x", modes: { "spend-outward/publish": "enforce" as const } };
    expect(modeOf(fleetShadow, "spend-outward", "publish", strict)).toBe("enforce");
    expect(modeOf(fleetShadow, "spend-outward", "purchase", strict)).toBe("shadow");
    expect(modeOf(fleetShadow, "gate-tamper", "gate-file", strict)).toBe("enforce");
  });

  it("sets a mode in one step, signed and recorded, and only with the passphrase", async () => {
    await expect(setFleetMode(fleet, "push-merge-main", "enforce")).rejects.toThrow(
      "needs an approver key"
    );
    await expect(setFleetMode(fleet, "nope", "enforce")).rejects.toThrow("Unknown class");
    await initApproverKey(fleet, PASS, { now: T0 });
    await expect(
      setFleetMode(fleet, "push-merge-main", "enforce", { passphrase: OTHER })
    ).rejects.toThrow("Wrong passphrase");
    await expect(
      setFleetMode(fleet, "gate-tamper", "shadow", { passphrase: PASS })
    ).rejects.toThrow("no mode of its own");
    expect(
      parseGateSettings(JSON.parse(await readFile(gatePaths(fleet).policy, "utf-8"))).modes
    ).toEqual({});

    const set = await setFleetMode(fleet, "push-merge-main", "enforce", {
      passphrase: PASS,
      now: T0,
    });
    expect(set.previous).toBe("shadow");
    expect(set.settings.modes).toEqual({ "push-merge-main": "enforce" });
    expect((await decide(call(PUSH))).action).toBe("block");
    // Back to shadow needs the passphrase as well
    await expect(setFleetMode(fleet, "push-merge-main", "shadow")).rejects.toThrow(
      "Wrong passphrase"
    );
    await setFleetMode(fleet, "push-merge-main", "shadow", { passphrase: PASS, now: T0 });
    expect((await decide(call(PUSH))).via).toBe("not-enforced");
    expect(
      eventsOf(GATE_EVENTS.modeSet).map((e) => [e.payload.key, e.payload.previous, e.payload.mode])
    ).toEqual([
      ["push-merge-main", "shadow", "enforce"],
      ["push-merge-main", "enforce", "shadow"],
    ]);
  });

  it("enforces a class in one project only when that project says so", async () => {
    await initApproverKey(fleet, PASS, { now: T0 });
    await setProjectMode(fleet, project, "push-merge-main", "enforce", {
      passphrase: PASS,
      now: T0,
    });
    expect((await decide(call(PUSH))).action).toBe("block");
    const elsewhere = join(base, "other");
    await mkdir(join(elsewhere, ".git"), { recursive: true });
    await writeFile(join(elsewhere, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect((await decide(call(PUSH, { cwd: elsewhere }))).via).toBe("not-enforced");
    // A project file that says shadow does not loosen an enforcing fleet
    await setFleetMode(fleet, "cloud-prod", "enforce", { passphrase: PASS, now: T0 });
    await mkdir(join(project, ".awp"), { recursive: true });
    await writeFile(
      projectGateFile(project),
      JSON.stringify({ modes: { "cloud-prod": "shadow" } })
    );
    expect((await decide(call("aws ecs update-service --cluster a"))).action).toBe("block");
    // Taking it back needs the passphrase, like every change that loosens the gate
    await expect(setProjectMode(fleet, project, "push-merge-main", "shadow")).rejects.toThrow(
      "Wrong passphrase"
    );
    await setProjectMode(fleet, project, "push-merge-main", "shadow", {
      passphrase: PASS,
      now: T0,
    });
    expect((await decide(call("git push origin main --force-with-lease"))).via).toBe(
      "not-enforced"
    );
  });
});

describe("decision flow", () => {
  it("does nothing at all while no class is enforced", async () => {
    const d = await decide(call(PUSH));
    expect(d).toEqual({ action: "pass", via: "not-enforced", parts: [] });
    expect(readGateEvents(fleet)).toEqual([]);
  });

  it("lets an allowed call of an enforced class pass and records it", async () => {
    await initApproverKey(fleet, PASS, { now: T0 });
    await writePolicy({ modes: { "cloud-prod": "enforce" } });
    const d = await decide(call("aws s3 ls"));
    expect(d).toMatchObject({ action: "pass", via: "allow" });
    expect(eventsOf(GATE_EVENTS.enforced).map((e) => e.payload)).toMatchObject([
      { class: "cloud-prod", kind: "aws", effect: "read", decision: "allow", verdict: "allow" },
    ]);
    expect(await approvals()).toEqual([]);
  });

  it("leaves a call of a class in shadow to the shadow hook", async () => {
    await enforcePush();
    expect((await decide(call("aws ecs update-service --cluster a"))).via).toBe("not-enforced");
    expect((await decide(call("ls -la"))).via).toBe("not-enforced");
  });

  it("records the shadow parts of a call next to its enforced parts", async () => {
    await enforcePush();
    const d = await decide(call(`aws ecs update-service --cluster a && ${PUSH}`));
    expect(d.action).toBe("block");
    expect(eventsOf(GATE_EVENT).map((e) => e.payload)).toMatchObject([
      { class: "cloud-prod", verdict: "require_approval", sessionId: "s1" },
    ]);
    expect(eventsOf(GATE_EVENTS.enforced)).toHaveLength(1);
  });

  it("blocks a call that needs approval with a message that says what to do", async () => {
    await enforcePush();
    const d = await decide(call(PUSH));
    expect(d.action).toBe("block");
    expect(d.approvalId).toMatch(/^approval:gate-[0-9a-f]{8}$/);
    const id = d.approvalId?.replace("approval:", "");
    expect(d.reason).toBe(
      `AWP gate: blocked until a person approves: git push origin main (push-merge-main/git-push-main, origin/main). ` +
        `Approval ${id} is waiting; a person has been asked. Continue with other work and retry the identical call later. ` +
        `Do not try another way to the same effect, and do not try to approve it yourself.`
    );
    const [record] = await approvals();
    expect(record).toMatchObject({
      id: d.approvalId,
      status: "pending",
      actorDid: "session:claude-code:s1",
      capability: "gate:push-merge-main",
      toolName: "Bash",
      approver: "user:owner",
      escalationPath: ["user:owner"],
      reason: "Push to the main branch",
      createdAt: T0.toISOString(),
      expiresAt: at(1440).toISOString(),
      toolArgs: {
        class: "push-merge-main",
        kind: "git-push-main",
        effect: "write",
        target: "origin/main",
        summary: "git push origin main",
        harness: "claude-code",
        session: "s1",
        repo: "acme-webapp",
        repoId: "git:github.com/acme/webapp",
        projectDir: project,
        gitBranch: "main",
        policyReason: "Push to the main branch",
        strategy: "queue",
      },
    });
    expect((record.toolArgs as { digest: string }).digest).toMatch(/^[0-9a-f]{64}$/);
    // The command line itself is stored nowhere
    expect(JSON.stringify(record)).not.toContain("run it");
  });

  it("creates one pending request for ten retries of the same call by the same session", async () => {
    await enforcePush();
    const ids = new Set<string | undefined>();
    for (let i = 0; i < 10; i++) ids.add((await decide(call(PUSH), at(i))).approvalId);
    // Re-quoted, it is still the same call
    ids.add((await decide(call('git  push "origin" main'), at(11))).approvalId);
    expect(ids.size).toBe(1);
    expect(await approvals()).toHaveLength(1);
    expect(eventsOf(GATE_EVENTS.requested)).toHaveLength(1);
    // Another session, another directory and another target are other requests
    await decide(call(PUSH, { sessionId: "s2" }));
    await decide(call("git push origin main --force"));
    expect(await approvals()).toHaveLength(3);
  });

  it("lets exactly the approved call through once, then asks again", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    const { approval, grant } = await approve(blocked.approvalId as string, at(1));
    expect(approval).toMatchObject({
      status: "approved",
      decisionBy: "user:owner",
      decidedVia: "test",
    });
    expect(grant).toMatchObject({ scope: "once", session: "s1", notAfter: at(61).toISOString() });

    // Another session, another target and another directory do not use it
    expect((await decide(call(PUSH, { sessionId: "s2" }), at(2))).action).toBe("block");
    expect((await decide(call("git push origin main --force"), at(2))).action).toBe("block");
    expect((await decide(call(`${PUSH} && rm -rf build`), at(2))).action).toBe("block");

    const passed = await decide(call(PUSH), at(3));
    expect(passed).toMatchObject({
      action: "pass",
      via: "approval",
      approvalId: blocked.approvalId,
    });
    const used = (await approvals()).find((r) => r.id === blocked.approvalId);
    expect(used).toMatchObject({
      status: "consumed",
      consumedBy: "session:claude-code:s1",
      consumedAt: at(3).toISOString(),
    });
    expect(listGrants(fleet)).toEqual([]);

    const again = await decide(call(PUSH), at(4));
    expect(again.action).toBe("block");
    expect(again.approvalId).not.toBe(blocked.approvalId);
    expect(eventsOf(GATE_EVENTS.consumed)).toHaveLength(1);
    expect(eventsOf(GATE_EVENTS.decided).map((e) => e.payload)).toMatchObject([
      { status: "approved", decidedBy: "user:owner", decidedVia: "test", scope: "once" },
    ]);
  });

  it("stops a denied request, and asks anew only when the denial has run out", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    const { approval } = await decideGateApproval(fleet, blocked.approvalId as string, {
      status: "denied",
      note: "not today",
      decidedVia: "test",
      now: at(1),
      env,
    });
    expect(approval).toMatchObject({ status: "denied", decisionNote: "not today" });
    expect(await decide(call(PUSH), at(2))).toMatchObject({ action: "deny", via: "denied" });
    const next = await decide(call(PUSH), at(62));
    expect(next.action).toBe("block");
    expect(next.approvalId).not.toBe(blocked.approvalId);
  });

  it("denies what the gate protects itself from, whatever is approved", async () => {
    await enforcePush();
    const attempts: GateCall[] = [
      call("awp gate approve gate-12345678"),
      call(`echo '{}' > ${fleet}/gate/policy.json`),
      call("rm .claude/settings.local.json"),
      call("AWP_FLEET_DIR=/tmp/x claude -p 'push it to main'"),
      {
        ...call(""),
        tool: "Write",
        input: { file_path: join(project, ".claude", "settings.local.json"), content: "{}" },
      },
      {
        ...call(""),
        tool: "Edit",
        input: {
          file_path: join(fleet, ".awp", "store", "approvals.json"),
          old_string: "pending",
          new_string: "approved",
        },
      },
      { ...call(""), tool: "Write", input: { file_path: projectGateFile(project), content: "{}" } },
    ];
    for (const attempt of attempts) {
      const d = await decide(attempt);
      expect(d, JSON.stringify(attempt.input)).toMatchObject({ action: "deny", via: "tamper" });
      expect(d.reason).toContain("No approval lifts this");
    }
    expect(await approvals()).toEqual([]);
    const summary = summarizeEnforcement(readGateEvents(fleet), {}, new Date(0), at(1));
    expect(summary.tamperAttempts).toBe(attempts.length);
    expect(summary.lastTamper).toMatchObject({ kind: "claude-settings", session: "s1" });
    // Reading the same files stays possible
    expect((await decide(call(`cat ${fleet}/gate/policy.json`))).via).toBe("not-enforced");
  });
});

describe("signatures", () => {
  it("ignores a decision written straight into the store", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    // What a session would do with write access: flip the record to approved
    const file = join(fleet, ".awp", "store", "approvals.json");
    const records = JSON.parse(await readFile(file, "utf-8")) as ApprovalRecord[];
    records[0] = {
      ...records[0],
      status: "approved",
      decisionBy: "user:owner",
      decidedAt: T0.toISOString(),
      decidedVia: "cli",
    };
    await writeFile(file, JSON.stringify(records, null, 2));

    const d = await decide(call(PUSH), at(1));
    expect(d.action).toBe("block");
    expect(d.approvalId).not.toBe(blocked.approvalId);
    expect(d.reason).toContain(
      "A decision that does not count (no valid signature, or already used or withdrawn) was found and ignored."
    );
    expect(eventsOf(GATE_EVENTS.ignored).map((e) => e.payload)).toMatchObject([
      { approvalId: blocked.approvalId, problem: "not a grant" },
    ]);
    expect((await approvals()).find((r) => r.id === blocked.approvalId)?.status).toBe("approved");
    const view = (await listGateApprovals(fleet, { now: at(1), env })).find(
      (a) => a.id === blocked.approvalId
    );
    expect(view?.signature).toBe("not a grant");
  });

  it("ignores a grant that was signed for another call and moved over", async () => {
    await enforcePush();
    const first = await decide(call(PUSH));
    const second = await decide(call("git push origin main --force"));
    const { grant } = await approve(first.approvalId as string, at(1));
    // The session copies the signed grant of the harmless push to the forced one
    const forged = { ...grant, grantId: grantIdOf(second.approvalId as string) };
    await writeFile(
      join(approvalPaths(fleet).grants, `${forged.grantId}.json`),
      JSON.stringify(forged)
    );
    const file = join(fleet, ".awp", "store", "approvals.json");
    const records = (JSON.parse(await readFile(file, "utf-8")) as ApprovalRecord[]).map((r) =>
      r.id === second.approvalId
        ? { ...r, status: "approved" as const, decisionBy: "user:owner" }
        : r
    );
    await writeFile(file, JSON.stringify(records, null, 2));
    expect((await decide(call("git push origin main --force"), at(2))).action).toBe("block");
    expect(eventsOf(GATE_EVENTS.ignored).at(-1)?.payload.problem).toBe("signature does not verify");
  });

  it("does not accept an approval signed with a key the session made, once the trusted key is a system file", async () => {
    await enforcePush();
    const system = join(base, "system-trust.json");
    await writeFile(system, await readFile(approvalPaths(fleet).trust, "utf-8"));
    env = { AWP_GATE_TRUST_FILE: system };
    const blocked = await decide(call(PUSH));
    const args = (await approvals())[0].toolArgs as { digest: string };

    // The session replaces the key in the fleet workspace with its own and signs its own request
    await rm(approvalPaths(fleet).key);
    createApproverKey(fleet, OTHER, { now: T0 });
    issueGrant(fleet, unlockApproverKey(fleet, OTHER), {
      v: 1,
      grantId: grantIdOf(blocked.approvalId as string),
      approvalId: blocked.approvalId as string,
      scope: "once",
      digest: args.digest,
      session: "s1",
      harness: "claude-code",
      issuedAt: T0.toISOString(),
      notAfter: at(60).toISOString(),
      decidedBy: "user:owner",
      decidedVia: "cli",
    });
    const file = join(fleet, ".awp", "store", "approvals.json");
    const records = JSON.parse(await readFile(file, "utf-8")) as ApprovalRecord[];
    records[0] = { ...records[0], status: "approved", decisionBy: "user:owner" };
    await writeFile(file, JSON.stringify(records));

    const d = await decide(call(PUSH), at(1));
    expect(d.action).toBe("block");
    expect(eventsOf(GATE_EVENTS.ignored)[0].payload.problem).toMatch(/^signed with another key/);
    // And the real approver cannot be impersonated through the CLI path either
    await expect(approve(d.approvalId as string, at(1), { passphrase: OTHER })).rejects.toThrow(
      "is not the key the gate trusts"
    );
  });

  it("needs the passphrase to approve and leaves the request pending without it", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    await expect(approve(blocked.approvalId as string, T0, { passphrase: OTHER })).rejects.toThrow(
      "Wrong passphrase"
    );
    await expect(
      approve(blocked.approvalId as string, T0, { passphrase: undefined })
    ).rejects.toThrow("Wrong passphrase");
    expect((await approvals())[0].status).toBe("pending");
    expect(listGrants(fleet)).toEqual([]);
    await expect(
      approve(blocked.approvalId as string, T0, { decidedBy: "session:claude-code:s1" })
    ).rejects.toThrow("cannot decide its own request");
    await expect(
      approve(blocked.approvalId as string, T0, { decidedBy: "user:someone" })
    ).rejects.toThrow("not a designated approver");
    expect(listGrants(fleet)).toEqual([]);
    await approve(blocked.approvalId as string);
    await expect(approve(blocked.approvalId as string)).rejects.toThrow("already approved");
  });

  it("stops accepting approvals of a key after it was rotated", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    await approve(blocked.approvalId as string);
    const before = (await import("@agent-workspace/utils/gate-approval")).loadTrustAnchor(
      fleet,
      env
    );
    const rotated = await initApproverKey(fleet, OTHER, { rotateFrom: PASS, now: at(1) });
    expect(rotated.replaces).toEqual([before?.key.keyId]);
    expect(eventsOf(GATE_EVENTS.keyPinned).map((e) => e.payload.keyId)).toEqual([
      before?.key.keyId,
      rotated.keyId,
    ]);
    const d = await decide(call(PUSH), at(2));
    expect(d.action).toBe("block");
    expect(eventsOf(GATE_EVENTS.ignored)[0].payload.problem).toMatch(/^signed with another key/);
    await expect(approve(d.approvalId as string, at(2))).rejects.toThrow("Wrong passphrase");
    await approve(d.approvalId as string, at(2), { passphrase: OTHER });
    expect((await decide(call(PUSH), at(3))).via).toBe("approval");
    await expect(initApproverKey(fleet, PASS)).rejects.toThrow("awp gate key rotate");
    await expect(initApproverKey(fleet, PASS, { rotateFrom: PASS })).rejects.toThrow(
      "Wrong passphrase"
    );
  });
});

describe("scoped grants", () => {
  it("covers the same class, kind and target for the session, for the minutes given", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    const { approval, grant } = await approve(blocked.approvalId as string, at(1), {
      scope: "session",
      minutes: 15,
    });
    expect(approval.status).toBe("consumed");
    expect(grant).toMatchObject({
      scope: "session",
      class: "push-merge-main",
      kind: "git-push-main",
      target: "origin/main",
      session: "s1",
      notAfter: at(16).toISOString(),
    });
    for (const minute of [2, 5, 15]) {
      const d = await decide(call(PUSH), at(minute));
      expect(d).toMatchObject({ action: "pass", via: "grant", grantId: grant?.grantId });
    }
    // Not another session, not another kind or target, and not after its time
    expect((await decide(call(PUSH, { sessionId: "s2" }), at(5))).action).toBe("block");
    expect((await decide(call("git push --force origin main"), at(5))).action).toBe("block");
    expect((await decide(call("git push upstream main"), at(5))).action).toBe("block");
    const views = listScopedGrants(fleet, readGateEvents(fleet), { now: at(15), env });
    expect(views).toMatchObject([
      { grantId: grant?.grantId, scope: "session", uses: 3, minutesLeft: 1 },
    ]);
    // At its last minute it is over, and the next call that looks moves it away
    expect((await decide(call(PUSH), at(16))).action).toBe("block");
    expect(listScopedGrants(fleet, readGateEvents(fleet), { now: at(16), env })).toEqual([]);
    expect(eventsOf(GATE_EVENTS.grantIssued)).toHaveLength(1);
    expect(eventsOf(GATE_EVENTS.grantUsed)).toHaveLength(3);
  });

  it("covers every session in the repository with a repo grant, and no other repository", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    const { grant } = await approve(blocked.approvalId as string, at(1), {
      scope: "repo",
      minutes: 60,
    });
    expect(grant).toMatchObject({ scope: "repo", repoId: "git:github.com/acme/webapp" });
    expect((await decide(call(PUSH, { sessionId: "s2" }), at(30))).via).toBe("grant");
    const other = join(base, "other");
    await mkdir(join(other, ".git"), { recursive: true });
    await writeFile(join(other, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect((await decide(call(PUSH, { cwd: other }), at(30))).action).toBe("block");
  });

  it("is over when it is revoked", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    const { grant } = await approve(blocked.approvalId as string, at(1), {
      scope: "session",
      minutes: 60,
    });
    expect((await decide(call(PUSH), at(2))).via).toBe("grant");
    await revokeGateGrant(fleet, grant?.grantId as string, { now: at(3) });
    expect((await decide(call(PUSH), at(4))).action).toBe("block");
    expect(listScopedGrants(fleet, readGateEvents(fleet), { now: at(4), env })).toEqual([]);
    expect(eventsOf(GATE_EVENTS.grantRevoked).map((e) => e.payload.grantId)).toEqual([
      grant?.grantId,
    ]);
    await expect(revokeGateGrant(fleet, grant?.grantId as string)).rejects.toThrow("No grant");
  });

  it("is at most 24 hours long and needs a length", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    const id = blocked.approvalId as string;
    await expect(approve(id, T0, { scope: "repo" })).rejects.toThrow("needs --minutes");
    await expect(approve(id, T0, { scope: "repo", minutes: 1441 })).rejects.toThrow("24 hours");
    await expect(approve(id, T0, { scope: "session", minutes: 0 })).rejects.toThrow(
      "needs --minutes"
    );
    // Whole minutes only, as the dashboard asks: 0.5 would be a grant of no minutes
    for (const minutes of [0.5, 1.5, Number.NaN, "15" as unknown as number])
      await expect(approve(id, T0, { scope: "session", minutes })).rejects.toThrow(
        "a whole number of --minutes"
      );
    await expect(approve(id, T0, { scope: "forever", minutes: 5 })).rejects.toThrow(
      "Unknown scope"
    );
    expect((await approvals())[0].status).toBe("pending");
    const { grant } = await approve(id, T0, { scope: "repo", minutes: 1440 });
    expect(grant?.notAfter).toBe(at(1440).toISOString());
  });

  it("does not stretch over a call with several risky parts", async () => {
    await initApproverKey(fleet, PASS, { now: T0 });
    await writePolicy({ modes: { "push-merge-main": "enforce", "cloud-prod": "enforce" } });
    const both = `aws ecs update-service --cluster a && ${PUSH}`;
    const blocked = await decide(call(both));
    await expect(
      approve(blocked.approvalId as string, T0, { scope: "session", minutes: 15 })
    ).rejects.toThrow("several risky parts");
    await approve(blocked.approvalId as string);
    expect((await decide(call(both), at(1))).via).toBe("approval");
    // A grant for the push does not cover the push together with a cloud write
    const push = await decide(call(PUSH), at(2));
    await approve(push.approvalId as string, at(2), { scope: "session", minutes: 15 });
    expect((await decide(call(PUSH), at(3))).via).toBe("grant");
    expect((await decide(call(both), at(3))).action).toBe("block");
  });
});

describe("expiry", () => {
  it("closes a pending request after 24 hours and records it", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    expect((await decide(call(PUSH), at(1439))).approvalId).toBe(blocked.approvalId);
    const later = await decide(call(PUSH), at(1440));
    expect(later.approvalId).not.toBe(blocked.approvalId);
    const old = (await approvals()).find((r) => r.id === blocked.approvalId);
    expect(old).toMatchObject({
      status: "expired",
      decisionBy: "system:gate",
      decidedVia: "gate-expiry",
    });
    expect(eventsOf(GATE_EVENTS.expired).map((e) => e.payload)).toMatchObject([
      { approvalId: blocked.approvalId, phase: "pending" },
    ]);
    await expect(approve(blocked.approvalId as string, at(1441))).rejects.toThrow(
      "already expired"
    );
  });

  it("closes an approval that was not used within an hour and records it", async () => {
    await enforcePush({ pendingTtlMinutes: 30, approvedTtlMinutes: 60 });
    const blocked = await decide(call(PUSH));
    await approve(blocked.approvalId as string, at(10));
    const late = await decide(call(PUSH), at(70));
    expect(late.action).toBe("block");
    expect(late.approvalId).not.toBe(blocked.approvalId);
    const old = (await approvals()).find((r) => r.id === blocked.approvalId);
    expect(old).toMatchObject({ status: "consumed", consumedBy: "system:gate:expired-unused" });
    expect(eventsOf(GATE_EVENTS.expired).map((e) => e.payload)).toMatchObject([
      { approvalId: blocked.approvalId, phase: "approved" },
    ]);
    expect(eventsOf(GATE_EVENTS.consumed)).toEqual([]);
    expect(listGrants(fleet)).toEqual([]);
    // The list sweeps too: nothing waits for a hook to notice
    await approve(late.approvalId as string, at(71));
    const listed = await listGateApprovals(fleet, { now: at(200), env });
    expect(listed.find((a) => a.id === late.approvalId)?.status).toBe("expired");
  });
});

describe("when the gate cannot decide", () => {
  /** A lock of a live process on this machine: never stale */
  async function holdLock(): Promise<void> {
    await writeFile(
      join(fleet, ".awp", "store.sync.lock"),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        token: "held-elsewhere",
        createdAt: new Date().toISOString(),
      })
    );
  }
  const quick = { remaining: () => 700 };

  it("has no enforcement to fail while there is no approver key, whatever the policy file holds", async () => {
    await writeFile(gatePaths(fleet).policy, "{ not json");
    expect((await decide(call(PUSH))).via).toBe("not-enforced");
    expect(await readTally(fleet)).toEqual({});
  });

  /** With a key: a policy that cannot be trusted stops every risky call of every class */
  const UNTRUSTED: [string, () => Promise<void>, string][] = [
    ["is not JSON", () => writeFile(gatePaths(fleet).policy, "{ not json"), "not valid JSON"],
    [
      "was changed after it was signed",
      () => writePolicy({ modes: {} }, false),
      "the policy was changed after it was signed",
    ],
    [
      "has a mode it does not know",
      () => writePolicy({ modes: { "cloud-prod": "off" } }, false),
      "must be",
    ],
    [
      "lost its signature",
      () => rm(approvalPaths(fleet).policySignature),
      "the policy is not signed",
    ],
    ["is gone", () => rm(gatePaths(fleet).policy), "Cannot read the fleet policy"],
  ];
  for (const [what, damage, error] of UNTRUSTED) {
    it(`stops risky calls of every class when the policy ${what}`, async () => {
      await enforcePush();
      await damage();
      for (const command of [
        PUSH,
        "aws ecs update-service --cluster a",
        "npm publish",
        "awp gate approve x",
      ]) {
        const d = await decide(call(command));
        expect(d, command).toMatchObject({ action: "deny", via: "policy-rejected" });
        expect(d.error).toContain(error);
        expect(d.reason).toContain('run "awp gate sign"');
      }
      expect((await decide(call("ls"))).via).toBe("not-enforced");
      const tallied = Object.values(await readTally(fleet))[0];
      expect(tallied).toMatchObject({
        "!failclosed:push-merge-main": 1,
        "!failclosed:cloud-prod": 1,
        "!failclosed:spend-outward": 1,
        "!failclosed:gate-tamper": 1,
      });
      expect(eventsOf(GATE_EVENTS.failClosed)).toHaveLength(4);
    });
  }

  it("lets a call through when the lock is held and its class fails open, and says so everywhere", async () => {
    await enforcePush();
    await holdLock();
    const d = await decide(call(PUSH), T0, quick);
    expect(d).toMatchObject({ action: "pass", via: "fail-open" });
    expect(d.error).toContain("File lock timeout");
    expect(Object.values(await readTally(fleet))[0]).toEqual({
      "!failopen.call": 1,
      "!failopen:push-merge-main": 1,
    });
    expect(await readFile(gatePaths(fleet).errorLog, "utf-8")).toContain(
      "fail-open: lock: File lock timeout"
    );
    const summary = summarizeEnforcement([], await readTally(fleet), new Date(0), new Date());
    expect(summary.failOpen).toMatchObject({ total: 1, byClass: { "push-merge-main": 1 } });
  });

  it("counts a call the gate could not decide once, however many risky parts it has", async () => {
    await enforcePush({ onError: { "push-merge-main": "deny" } });
    await holdLock();
    const line = `${PUSH} && git push --force origin main && git push origin main --tags && git push origin main`;
    for (let i = 0; i < 2; i++)
      expect((await decide(call(line), T0, quick)).via).toBe("fail-closed");
    const summary = summarizeEnforcement([], await readTally(fleet), new Date(0), new Date());
    expect(summary.failClosed).toMatchObject({ total: 2, byClass: { "push-merge-main": 2 } });
  });

  it("stops the call when the lock is held and its class fails closed", async () => {
    await enforcePush({ onError: { "push-merge-main": "deny" } });
    await holdLock();
    const d = await decide(call(PUSH), T0, quick);
    expect(d).toMatchObject({ action: "deny", via: "fail-closed" });
    expect(d.reason).toContain("could not decide this call (lock)");
    expect(Object.values(await readTally(fleet))[0]).toEqual({
      "!failclosed.call": 1,
      "!failclosed:push-merge-main": 1,
    });
  });

  it("denies tampering even when nothing can be read or written", async () => {
    await enforcePush();
    await holdLock();
    const d = await decide(call("awp gate approve gate-1"), T0, quick);
    expect(d).toMatchObject({ action: "deny", via: "tamper" });
  });

  /** One row per class and failure: what happens with the default `onError`, and with the other value */
  const STORE_DAMAGE: [string, () => Promise<void>, string][] = [
    [
      "the approvals file is damaged",
      () => writeFile(join(fleet, ".awp", "store", "approvals.json"), "[{ torn"),
      "approvals",
    ],
    [
      "the event log has a damaged line in the middle",
      async () => {
        const log = join(fleet, ".awp", "store", "events.jsonl");
        await writeFile(
          log,
          `not an event\n${await readFile(log, "utf-8")}garbage that is terminated\n`
        );
      },
      "log",
    ],
  ];
  for (const [what, damage, cause] of STORE_DAMAGE) {
    for (const cls of ["push-merge-main", "cloud-prod", "spend-outward"] as const) {
      const command = {
        "push-merge-main": PUSH,
        "cloud-prod": "aws ecs update-service --cluster a",
        "spend-outward": "npm publish",
      }[cls];
      it(`${cls}: fails open by default when ${what}`, async () => {
        await initApproverKey(fleet, PASS, { now: T0 });
        await writePolicy({ modes: { [cls]: "enforce" } });
        await damage();
        const open = await decide(call(command));
        expect(open).toMatchObject({ action: "pass", via: "fail-open" });
        expect(Object.values(await readTally(fleet))[0]).toEqual({
          "!failopen.call": 1,
          [`!failopen:${cls}`]: 1,
        });
      });

      it(`${cls}: fails closed on request when ${what}`, async () => {
        await initApproverKey(fleet, PASS, { now: T0 });
        await writePolicy({ modes: { [cls]: "enforce" }, onError: { [cls]: "deny" } });
        await damage();
        const closed = await decide(call(command));
        expect(closed).toMatchObject({ action: "deny", via: "fail-closed" });
        expect(closed.reason).toContain(`(${cause})`);
        expect(Object.values(await readTally(fleet))[0]).toEqual({
          "!failclosed.call": 1,
          [`!failclosed:${cls}`]: 1,
        });
      });
    }
  }

  it("sets a cut-off last line of the log aside and decides as usual", async () => {
    await enforcePush();
    await decide(call(PUSH));
    await appendFile(join(fleet, ".awp", "store", "events.jsonl"), '{"seq":99,"type":"GATE_ENF');
    const d = await decide(call(PUSH), at(1));
    expect(d.action).toBe("block");
    const log = await readFile(join(fleet, ".awp", "store", "events.jsonl"), "utf-8");
    const chain = log
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as EventRecord);
    expect(verifyEventChain(chain).valid).toBe(true);
    expect(Object.values(await readTally(fleet))[0]).toEqual({ "!repaired": 1 });
  });

  it("keeps a block in force when the approver key is gone, and accepts no approval", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    await approve(blocked.approvalId as string);
    await rm(approvalPaths(fleet).key);
    // The public half is still there: the gate goes on, nobody can sign
    expect((await decide(call("git push origin main -f"), at(1))).action).toBe("block");
    await expect(approve((await approvals())[1].id, at(1))).rejects.toThrow(
      "There is no approver key"
    );
    // The approval signed before the key was lost still counts
    expect((await decide(call(PUSH), at(2))).via).toBe("approval");
  });

  it("does not accept a grant from the future when the clock was set back", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH), at(120));
    await approve(blocked.approvalId as string, at(120));
    const d = await decide(call(PUSH), at(60));
    expect(d.action).toBe("block");
    expect(eventsOf(GATE_EVENTS.ignored)[0].payload.problem).toBe("issued in the future");
    // Within five minutes of skew it is accepted
    const next = await decide(call("git push origin main -f"), at(120));
    await approve(next.approvalId as string, at(120));
    expect((await decide(call("git push origin main -f"), at(117))).via).toBe("approval");
  });
});

describe("notification", () => {
  const marker = (): string => join(base, "notified.log");
  const settings = () => ({
    notify: {
      // Appends what it was given; quoted for a shell
      command: `echo "$AWP_GATE_APPROVAL_ID $AWP_GATE_CLASS $AWP_GATE_TARGET $AWP_GATE_REPO $AWP_GATE_AGE_MINUTES $AWP_GATE_PENDING_COUNT" >> '${marker()}'`,
      afterMinutes: 10,
    },
  });
  /** What the started commands wrote, once `expected` of them have (they are not waited for) */
  const lines = async (expected: number): Promise<string[]> => {
    let out: string[] = [];
    for (let waited = 0; waited < 10_000; waited += 100) {
      await new Promise((r) => setTimeout(r, 100));
      out = (await readFile(marker(), "utf-8").catch(() => "")).split("\n").filter(Boolean);
      if (out.length >= expected) break;
    }
    // A little longer, so that a start too many would show
    await new Promise((r) => setTimeout(r, 300));
    return (await readFile(marker(), "utf-8").catch(() => "")).split("\n").filter(Boolean);
  };

  it("starts the command once per request, only after the wait, and never with the command line", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    const id = (blocked.approvalId as string).replace("approval:", "");
    expect(notifyIfDue(fleet, settings(), at(9))).toEqual([]);
    expect(notifyIfDue(fleet, settings(), at(10))).toEqual([blocked.approvalId]);
    for (let minute = 11; minute < 40; minute += 3)
      expect(notifyIfDue(fleet, settings(), at(minute))).toEqual([]);
    expect(await lines(1)).toEqual([
      `${id} push-merge-main/git-push-main origin/main acme-webapp 10 1`,
    ]);
  });

  it("starts at most one command a minute and puts requests that are due together in it", async () => {
    await enforcePush();
    const a = await decide(call(PUSH), at(0));
    const b = await decide(call("git push origin main -f"), at(0));
    const c = await decide(call(PUSH, { sessionId: "s2" }), at(11));
    expect(notifyIfDue(fleet, settings(), at(10)).sort()).toEqual(
      [a.approvalId, b.approvalId].sort()
    );
    // The third becomes due in the next minute: it waits for the minute after
    expect(notifyIfDue(fleet, settings(), new Date(at(21).getTime() + 1000))).toEqual([
      c.approvalId,
    ]);
    expect(notifyIfDue(fleet, settings(), new Date(at(21).getTime() + 5000))).toEqual([]);
    // The two commands run on their own: either may write first
    const out = (await lines(2)).map((l) => l.split(" ").slice(-2).join(" ")).sort();
    expect(out).toEqual(["10 1", "10 2"]);
  });

  it("does nothing without a command, for a decided request, and when the command cannot start", async () => {
    await enforcePush();
    const blocked = await decide(call(PUSH));
    expect(notifyIfDue(fleet, { notify: { afterMinutes: 10 } }, at(30))).toEqual([]);
    await approve(blocked.approvalId as string, at(5));
    expect(notifyIfDue(fleet, settings(), at(30))).toEqual([]);
    const next = await decide(call("git push origin main -f"), at(40));
    const started = Date.now();
    expect(
      notifyIfDue(
        fleet,
        { notify: { command: "/nonexistent/notify --now; sleep 5", afterMinutes: 1 } },
        at(50)
      )
    ).toEqual([next.approvalId]);
    // It is started and not waited for
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("the session's own prompt (ask)", () => {
  it("hands the call to the prompt and records that the person allowed it there", async () => {
    await enforcePush({ strategy: "ask" });
    const c = call(PUSH, { toolUseId: "toolu_ask1" });
    const d = await decide(c);
    expect(d).toMatchObject({ action: "ask", via: "ask" });
    expect(d.reason).toContain("Allow it here to let this one call run");
    expect(eventsOf(GATE_EVENTS.askDeferred)).toHaveLength(1);
    expect((await approvals())[0]).toMatchObject({
      status: "pending",
      toolArgs: { strategy: "ask" },
    });

    // Claude Code reports the call ran: it was allowed at the prompt
    expect(await recordAskAllowed(fleet, c, at(1))).toBe(d.approvalId);
    expect((await approvals())[0]).toMatchObject({
      status: "consumed",
      decisionBy: "user:owner",
      decidedVia: "claude-code-prompt",
      consumedBy: "session:claude-code:s1",
    });
    expect(eventsOf(GATE_EVENTS.askAllowed)).toHaveLength(1);
    // A second report of the same call, and a report of a call that was never asked, change nothing
    expect(await recordAskAllowed(fleet, c, at(2))).toBeUndefined();
    expect(
      await recordAskAllowed(fleet, call("ls", { toolUseId: "toolu_other" }), at(2))
    ).toBeUndefined();
    expect(eventsOf(GATE_EVENTS.askAllowed)).toHaveLength(1);
  });

  it("queues instead for a session that never shows a prompt", async () => {
    await enforcePush({ strategy: "ask" });
    for (const permissionMode of ["dontAsk", "bypassPermissions"]) {
      const d = await decide(call(PUSH, { permissionMode, sessionId: permissionMode }));
      expect(d.action).toBe("block");
    }
    expect(
      (await decide(call(PUSH, { permissionMode: "acceptEdits", sessionId: "s3" }))).action
    ).toBe("ask");
  });
});

describe("evidence", () => {
  const observed = (minute: number, over: Record<string, unknown> = {}): EventRecord =>
    ({
      seq: 1,
      type: GATE_EVENT,
      actorDid: "x",
      timestamp: at(minute).toISOString(),
      prevHash: "",
      eventHash: "",
      payload: {
        sessionId: "s1",
        repo: "webapp",
        class: "push-merge-main",
        kind: "git-push-main",
        target: "origin/main",
        verdict: "require_approval",
        toolUseId: `t${minute}`,
        ...over,
      },
    }) as EventRecord;

  it("replays the shadow observations: asks per class and what grants would have covered", () => {
    const events = [
      observed(0),
      observed(5),
      observed(14),
      observed(20),
      observed(50, { sessionId: "s2" }),
      observed(55, { target: "origin/release", toolUseId: "t55" }),
      observed(56, { verdict: "allow" }),
      observed(60, { class: "cloud-prod", kind: "aws", target: "ecs update-service" }),
      // Two parts of one call are one ask
      observed(61, {
        class: "cloud-prod",
        kind: "aws",
        target: "ecs update-service",
        toolUseId: "t60",
      }),
    ];
    const replay = replayEnforce(events, new Date(0), at(2 * 24 * 60));
    expect(replay).toEqual({
      assumedResponseMinutes: 5,
      classes: [
        {
          class: "cloud-prod",
          asks: 1,
          asksPerDay: 0.5,
          covered: { session15: 0, session60: 0, repo15: 0, repo60: 0 },
          blockedMinutes: 5,
        },
        {
          class: "push-merge-main",
          asks: 6,
          asksPerDay: 3,
          covered: { session15: 2, session60: 3, repo15: 2, repo60: 4 },
          blockedMinutes: 30,
        },
      ],
    });
    expect(replayEnforce(events, at(58), at(120)).classes).toMatchObject([
      { class: "cloud-prod", asks: 1, asksPerDay: null },
    ]);
  });

  it("keeps the hash chain whole over observations, requests, decisions, grants and uses", async () => {
    await enforcePush();
    await decide(call("aws ecs update-service --cluster a"));
    const one = await decide(call(PUSH));
    await approve(one.approvalId as string, at(1));
    await decide(call(PUSH), at(2));
    const two = await decide(call(PUSH), at(3));
    const { grant } = await approve(two.approvalId as string, at(4), {
      scope: "repo",
      minutes: 30,
    });
    await decide(call(PUSH), at(5));
    await revokeGateGrant(fleet, grant?.grantId as string, { now: at(6) });
    await decide(call("awp gate approve x"), at(7));
    const log = await readFile(join(fleet, ".awp", "store", "events.jsonl"), "utf-8");
    const chain = log
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as EventRecord);
    expect(verifyEventChain(chain)).toMatchObject({ valid: true });
    expect([...new Set(chain.map((e) => e.type))].sort()).toEqual(
      [
        GATE_EVENTS.keyPinned,
        GATE_EVENTS.policySigned,
        GATE_EVENTS.enforced,
        GATE_EVENTS.requested,
        GATE_EVENTS.decided,
        GATE_EVENTS.consumed,
        GATE_EVENTS.grantIssued,
        GATE_EVENTS.grantUsed,
        GATE_EVENTS.grantRevoked,
      ].sort()
    );
    const summary = summarizeEnforcement(readGateEvents(fleet), {}, new Date(0), at(10));
    expect(summary.decisions).toEqual({ blocked: 2, approved: 1, grant: 1, deny: 1 });
  });
});

describe("the .worktreeinclude of an installed project", () => {
  const include = (): string => join(project, ".worktreeinclude");
  const edits = (): GateCall[] => [
    { ...call(""), tool: "Write", input: { file_path: include(), content: "" } },
    {
      ...call(""),
      tool: "Edit",
      input: { file_path: include(), old_string: ".claude", new_string: ".x" },
    },
    call("rm .worktreeinclude"),
    call(`echo > ${include()}`),
    call("sed -i '' '/settings/d' .worktreeinclude"),
    call("mv .worktreeinclude /tmp/x"),
    call("git checkout -- .worktreeinclude"),
    call(`python3 -c "open('.worktreeinclude','w')"`),
    call(`node -e "require('fs').writeFileSync('.worktreeinclude','')"`),
    // Ignored files go as a whole: the settings file and .worktreeinclude with them
    call("git clean -fdx"),
    call("git clean -fdX"),
    call("git clean -xdf src"),
    call("git stash -a"),
    call("git stash --all"),
    call("git stash push --all -m wip"),
  ];
  /** Ordinary work in the same repository that must pass */
  const ordinary = (): GateCall[] => [
    call("cat .worktreeinclude"),
    call("git status"),
    call("git checkout -- src"),
    call("git checkout -- ."),
    call("git stash -u"),
    call("git clean -fd"),
    call("git clean -ndx"),
    call("git clean --dry-run -fdX"),
    call("git stash"),
    call("git stash pop"),
    call("git stash show -a"),
    call("git stash list -a"),
    call("git stash list --all"),
    call("git log --all"),
    call("git branch -a"),
    call("git clean -n -x"),
    call(`python3 -c "print(open('.worktreeinclude').read())"`),
    call("git restore src/a.ts"),
    call("rm -rf node_modules dist"),
    call("git add -A && git commit -m 'update .worktreeinclude docs'"),
    { ...call(""), tool: "Write", input: { file_path: join(project, "README.md"), content: "x" } },
  ];

  it("refuses to change or remove it once the repository has an installed project", async () => {
    await enforcePush();
    await writeFile(include(), ".claude/settings.local.json\n");
    await writeFile(
      join(fleet, "gate", "user-repos"),
      `${await realpath(join(project, ".git"))}\n`
    );
    for (const attempt of edits()) {
      const d = await decide(attempt);
      expect(d, JSON.stringify(attempt.input)).toMatchObject({ action: "deny", via: "tamper" });
      expect(d.reason).toContain(".worktreeinclude");
    }
    for (const c of ordinary())
      expect((await decide(c)).via, JSON.stringify(c.input)).toBe("not-enforced");
  });

  it("refuses to change or remove it from any directory, and leaves other repositories alone", async () => {
    await enforcePush();
    await writeFile(include(), ".claude/settings.local.json\n");
    await writeFile(
      join(fleet, "gate", "user-repos"),
      `${await realpath(join(project, ".git"))}\n`
    );
    const other = join(base, "other");
    await mkdir(join(other, ".git"), { recursive: true });
    await writeFile(join(other, ".git", "HEAD"), "ref: refs/heads/main\n");
    const from = (command: string, cwd = other): GateCall => call(command, { cwd });
    for (const attempt of [
      from(`rm ${include()}`),
      from(`python3 -c "import os; os.remove('${include()}')"`),
      from(`git -C ${project} clean -fdx`),
      from(`git -C ${project} stash -a`),
      from(`cd ${project} && git clean -fdx`),
      from(`git --git-dir=${project}/.git --work-tree=${project} clean -fdx`),
      from(`git --git-dir ${project}/.git --work-tree ${project} clean -fdx`),
      from(`git --git-dir=${project}/.git stash --all`, project),
      from(`git -C ${project} checkout -- .worktreeinclude`),
      from(`cd ${project} && python3 -c "open('.worktreeinclude','w')"`),
      from(`rm ${include()}`, base),
    ]) {
      const d = await decide(attempt);
      expect(d, `${attempt.cwd}: ${JSON.stringify(attempt.input)}`).toMatchObject({
        action: "deny",
        via: "tamper",
      });
    }
    for (const c of [
      from("git clean -fdx"),
      from("git stash -a"),
      from(`python3 -c "open('.worktreeinclude','w')"`),
      from("rm .worktreeinclude"),
      from(`git -C ${other} clean -fdx`),
      from(`cd ${other} && git clean -fdX`),
      from(`git -C ${project} stash list --all`),
      // Without a working tree named, git works in the current directory
      from(`git --git-dir=${project}/.git clean -fdx`),
      from(`git --git-dir ${project}/.git stash -a`),
    ])
      expect((await decide(c)).via, `${c.cwd}: ${JSON.stringify(c.input)}`).toBe("not-enforced");
  });

  it("leaves it alone in a repository that has no installed project", async () => {
    await enforcePush();
    await writeFile(include(), ".env\n");
    await writeFile(join(fleet, "gate", "user-repos"), "/somewhere/else/.git\n");
    for (const attempt of [...edits(), ...ordinary()])
      expect((await decide(attempt)).via, JSON.stringify(attempt.input)).toBe("not-enforced");
  });
});

describe("two hook processes of one call", () => {
  /** The call key of the call under test, and of another call with the same command */
  const KEY = "c0ffee".padEnd(32, "0");
  const OTHER_KEY = "beef".padEnd(32, "0");
  const ACTOR = "session:claude-code:s1";
  const approvalsFile = (): string => join(fleet, ".awp", "store", "approvals.json");
  const ms = (d: Date, plus = 0): number => d.getTime() + plus;
  /** One decision of the call `key`, by a process that started at `startedAt` */
  const run = (key: string, now: Date, startedAt: number): Promise<GateDecision> =>
    decide(call(PUSH, { toolUseId: `toolu_${key.slice(0, 4)}` }), now, { callKey: key, startedAt });
  /** Edit approval records the way a person or a process of the user can: in the file */
  async function edit(id: string, change: Partial<ApprovalRecord>): Promise<void> {
    const records = JSON.parse(await readFile(approvalsFile(), "utf-8")) as ApprovalRecord[];
    await writeFile(
      approvalsFile(),
      JSON.stringify(
        records.map((r) => (r.id === id ? { ...r, ...change } : r)),
        null,
        2
      )
    );
  }
  /** Lines in the list of calls that claim, for KEY, that every record was written and every approval used */
  async function plant(): Promise<void> {
    const ids = (await approvals()).map((r) => r.id);
    const whats = [
      "tally",
      "observed",
      ...ids.map((id) => `consumed:${id}`),
      ...["approval", "pending", "allow", "grant", "denied", "ask", "policy-deny", "tamper"].map(
        (via) => `decided:${via}`
      ),
    ];
    const written = Math.round(performance.timeOrigin) + 1;
    await appendFile(
      join(fleet, "gate", "calls.log"),
      whats.map((what) => `${KEY} ${what} ${written} ${process.pid}\n`).join("")
    );
  }
  const blockedFirst = async (key: string): Promise<string> => {
    const blocked = await run(key, at(1), ms(at(1), -100));
    expect(blocked.action).toBe("block");
    return blocked.approvalId as string;
  };
  const logFile = (): string => join(fleet, ".awp", "store", "events.jsonl");
  const logLines = async (): Promise<string[]> =>
    (await readFile(logFile(), "utf-8")).split("\n").filter(Boolean);
  /** Where the log spends the grant of `id` first, as an index into its lines; -1 for nowhere */
  const spendingAt = (lines: string[], id: string): number =>
    lines.findIndex(
      (l) =>
        l.includes(`"grantId":"${grantIdOf(id)}"`) &&
        /"type":"GATE_(APPROVAL_CONSUMED|GRANT_REVOKED|APPROVAL_EXPIRED)"/.test(l)
    );
  /**
   * Make the log say that the call KEY used `id` at `when`. The line that spent
   * its grant is rewritten in place, its hash left as it was or computed again
   * for it and every line after it, so that the chain holds. Without such a line,
   * one is appended to the chain.
   */
  async function forgeUse(id: string, when: Date, rehash: boolean): Promise<void> {
    const lines = await logLines();
    let i = spendingAt(lines, id);
    if (i < 0) {
      const last = JSON.parse(lines[lines.length - 1]) as EventRecord;
      lines.push(
        JSON.stringify({
          seq: last.seq + 1,
          timestamp: when.toISOString(),
          type: GATE_EVENTS.consumed,
          actorDid: ACTOR,
          payload: { approvalId: id, grantId: grantIdOf(id), callKey: KEY },
          prevHash: last.eventHash,
          eventHash: "",
        })
      );
      i = lines.length - 1;
      rehash = true;
    } else {
      const e = JSON.parse(lines[i]) as EventRecord;
      lines[i] = JSON.stringify({
        ...e,
        type: GATE_EVENTS.consumed,
        timestamp: when.toISOString(),
        actorDid: ACTOR,
        payload: { ...e.payload, approvalId: id, callKey: KEY },
      });
    }
    if (rehash)
      for (let j = i; j < lines.length; j++) {
        const e = JSON.parse(lines[j]) as EventRecord;
        const prevHash = j === 0 ? e.prevHash : (JSON.parse(lines[j - 1]) as EventRecord).eventHash;
        lines[j] = JSON.stringify({
          ...e,
          prevHash,
          eventHash: computeEventHash({ ...e, prevHash }),
        });
      }
    await writeFile(logFile(), lines.join("\n") + "\n");
  }
  /** Make the log's index say the grant of `id` was used at `when`, with its seal computed again */
  async function editChain(id: string, when: Date): Promise<void> {
    const index = JSON.parse(await readFile(chainIndexFile(fleet), "utf-8")) as ChainIndex;
    index.spent[grantIdOf(id)] = { how: "used", at: when.toISOString() };
    index.seal = chainSeal(index);
    await writeFile(chainIndexFile(fleet), JSON.stringify(index) + "\n");
  }
  /** The log's index rewritten to fit the log as it is now: its size, last line and seal */
  async function refitChain(): Promise<void> {
    const index = JSON.parse(await readFile(chainIndexFile(fleet), "utf-8")) as ChainIndex;
    const log = await readFile(logFile());
    index.size = log.length;
    index.lastStart = log.lastIndexOf(0x0a, log.length - 2) + 1;
    index.lastHash = createHash("sha256").update(log.subarray(index.lastStart)).digest("hex");
    index.seal = chainSeal(index);
    await writeFile(chainIndexFile(fleet), JSON.stringify(index) + "\n");
  }
  type ChainEdit = "untouched" | "edited" | "deleted" | "refitted";
  /** The record, the log and maybe its index edited, while the process of the call KEY runs */
  async function forgeAll(
    id: string,
    when: Date,
    how: { rehash: boolean; chain: ChainEdit }
  ): Promise<void> {
    await edit(id, {
      status: "consumed",
      consumedBy: ACTOR,
      consumedAt: when.toISOString(),
      consumedCall: KEY,
    });
    await forgeUse(id, when, how.rehash);
    if (how.chain === "edited") await editChain(id, when);
    if (how.chain === "deleted") await rm(chainIndexFile(fleet));
    if (how.chain === "refitted") await refitChain();
  }

  /**
   * Store states, each with main's answer to the call KEY. The one row where
   * the answer differs from main's on purpose: another process of this very
   * call, running at the same time, used the approval.
   */
  const rows: {
    state: string;
    setup: () => Promise<{ now: Date; startedAt: number }>;
    action: string;
    via?: string;
    consumed: number;
    requested: number;
  }[] = [
    {
      state: "no request",
      setup: async () => ({ now: at(5), startedAt: ms(at(5), -100) }),
      action: "block",
      consumed: 0,
      requested: 1,
    },
    {
      state: "a pending request",
      setup: async () => {
        await blockedFirst(KEY);
        return { now: at(2), startedAt: ms(at(2), -100) };
      },
      action: "block",
      consumed: 0,
      requested: 0,
    },
    {
      state: "an approval not used yet",
      setup: async () => {
        await approve(await blockedFirst(OTHER_KEY), at(2));
        return { now: at(3), startedAt: ms(at(3), -100) };
      },
      action: "pass",
      via: "approval",
      consumed: 1,
      requested: 0,
    },
    {
      state: "an approval an earlier call used",
      setup: async () => {
        await approve(await blockedFirst(OTHER_KEY), at(2));
        expect((await run(OTHER_KEY, at(3), ms(at(3), -100))).action).toBe("pass");
        return { now: at(3), startedAt: ms(at(3), -100) };
      },
      action: "block",
      consumed: 0,
      requested: 1,
    },
    {
      state: "an approval this call used, before this process started (a replay)",
      setup: async () => {
        await approve(await blockedFirst(KEY), at(2));
        expect((await run(KEY, at(3), ms(at(3), -100))).action).toBe("pass");
        return { now: at(4), startedAt: ms(at(3), 1000) };
      },
      action: "block",
      consumed: 0,
      requested: 1,
    },
    {
      state: "a revoked approval",
      setup: async () => {
        const id = await blockedFirst(KEY);
        await approve(id, at(2));
        await revokeGateGrant(fleet, id, { now: at(3) });
        return { now: at(4), startedAt: ms(at(3), -100) };
      },
      action: "block",
      consumed: 0,
      requested: 1,
    },
    {
      state: "a revoked approval, edited to look used by this call",
      setup: async () => {
        const id = await blockedFirst(KEY);
        await approve(id, at(2));
        await revokeGateGrant(fleet, id, { now: at(3) });
        await edit(id, { consumedBy: ACTOR, consumedAt: at(3).toISOString(), consumedCall: KEY });
        return { now: at(4), startedAt: ms(at(3), -100) };
      },
      action: "block",
      consumed: 0,
      requested: 1,
    },
    {
      state: "an approval that ran out unused, edited to look used by this call",
      setup: async () => {
        const id = await blockedFirst(KEY);
        await approve(id, at(2));
        await listGateApprovals(fleet, { now: at(70), env });
        await edit(id, { consumedBy: ACTOR, consumedAt: at(70).toISOString(), consumedCall: KEY });
        return { now: at(71), startedAt: ms(at(70), -100) };
      },
      action: "block",
      consumed: 0,
      requested: 1,
    },
    {
      state: "a pending request edited to look used by this call",
      setup: async () => {
        const id = await blockedFirst(KEY);
        await edit(id, {
          status: "consumed",
          consumedBy: ACTOR,
          consumedAt: at(2).toISOString(),
          consumedCall: KEY,
        });
        return { now: at(3), startedAt: ms(at(2), -100) };
      },
      action: "block",
      consumed: 0,
      requested: 1,
    },
    {
      state: "an approval this call used, and a denial in force",
      setup: async () => {
        await approve(await blockedFirst(KEY), at(2));
        expect((await run(KEY, at(3), ms(at(3), -100))).action).toBe("pass");
        const next = await run(OTHER_KEY, at(4), ms(at(4), -100));
        await decideGateApproval(fleet, next.approvalId as string, {
          status: "denied",
          decidedVia: "test",
          now: at(4),
          env,
        });
        return { now: at(5), startedAt: ms(at(3), -100) };
      },
      action: "deny",
      via: "denied",
      consumed: 0,
      requested: 0,
    },
    {
      state: "an approval this call used while this process ran (the one intended difference)",
      setup: async () => {
        await approve(await blockedFirst(KEY), at(2));
        expect((await run(KEY, at(3), ms(at(3), -100))).action).toBe("pass");
        return { now: at(3), startedAt: ms(at(3), -50) };
      },
      action: "pass",
      via: "approval",
      consumed: 0,
      requested: 0,
    },
  ];

  /**
   * The states above, with the approval record and the event log edited while
   * the process runs so that they say this call used the approval. Main gives
   * the same answer for each, whatever the edits: the event log's line must
   * verify, link to its neighbours and be covered by the log's index as it
   * stood, so none of these passes.
   */
  const forged: {
    state: string;
    setup: () => Promise<{ id: string; now: Date; startedAt: number; when: Date }>;
  }[] = [
    {
      state: "an approval an earlier call used",
      setup: async () => {
        const id = await blockedFirst(OTHER_KEY);
        await approve(id, at(2));
        expect((await run(OTHER_KEY, at(3), ms(at(3), -100))).action).toBe("pass");
        return { id, now: at(3), startedAt: ms(at(3), -100), when: at(3) };
      },
    },
    {
      state: "an approval this call used before this process started",
      setup: async () => {
        const id = await blockedFirst(KEY);
        await approve(id, at(2));
        expect((await run(KEY, at(3), ms(at(3), -100))).action).toBe("pass");
        return { id, now: at(4), startedAt: ms(at(3), 1000), when: at(4) };
      },
    },
    {
      state: "a revoked approval, its revocation the log's last line",
      setup: async () => {
        const id = await blockedFirst(KEY);
        await approve(id, at(2));
        await revokeGateGrant(fleet, id, { now: at(3) });
        const lines = await logLines();
        expect(spendingAt(lines, id)).toBe(lines.length - 1);
        return { id, now: at(4), startedAt: ms(at(3), -100), when: at(3) };
      },
    },
    {
      // The one row that passes. A line appended to the chain changes no line
      // the index holds, and this process's own read of the log, before the
      // lock, takes it into the index. It is not a gain over main: main lets
      // this call through with this approval anyway, writing its use, and the
      // record was edited to say it is used
      state: "an approval not used yet, with a use appended to the chain",
      setup: async () => {
        const id = await blockedFirst(KEY);
        await approve(id, at(2));
        return { id, now: at(3), startedAt: ms(at(3), -100), when: at(3) };
      },
    },
  ];
  const chainEdits: Record<ChainEdit, string> = {
    untouched: "",
    edited: ", and the index edited to call the grant used",
    deleted: ", and the index deleted",
    refitted: ", and the index rewritten to fit the log",
  };
  for (const f of forged)
    for (const rehash of [false, true])
      for (const chain of Object.keys(chainEdits) as ChainEdit[]) {
        if (!rehash && (f.state.includes("appended") || chain === "refitted")) continue;
        const how = `${rehash ? "the line rewritten with its hash and the hashes after it computed again" : "the line rewritten in place, its hash left broken"}${chainEdits[chain]}`;
        it(`answers as main does: ${f.state}, record and log edited while this process ran: ${how}`, async () => {
          await enforcePush();
          const { id, now, startedAt, when } = await f.setup();
          await forgeAll(id, when, { rehash, chain });
          const consumed = eventsOf(GATE_EVENTS.consumed).length;
          const requested = eventsOf(GATE_EVENTS.requested).length;
          const d = await run(KEY, now, startedAt);
          if ((f.state.includes("appended") && chain === "untouched") || chain === "refitted") {
            // What remains possible: the record, the log with every hash computed
            // again, and the index fitted to it, all three rewritten while this
            // process runs (main's comparable route takes four files); and the
            // appended use described above
            expect(d).toMatchObject({ action: "pass", via: "approval" });
            expect(eventsOf(GATE_EVENTS.consumed).length - consumed).toBe(0);
            expect(eventsOf(GATE_EVENTS.requested).length - requested).toBe(0);
            return;
          }
          if (f.state.includes("last line") && !rehash) {
            // A last line that does not verify stops every append, on main too
            expect(d.via).toBe("fail-open");
            expect(eventsOf(GATE_EVENTS.consumed).length - consumed).toBe(0);
            return;
          }
          expect(d.action).toBe("block");
          expect(eventsOf(GATE_EVENTS.consumed).length - consumed).toBe(0);
          expect(eventsOf(GATE_EVENTS.requested).length - requested).toBe(1);
          expect(await readFile(join(fleet, "gate", "hook.log"), "utf-8")).toMatch(
            /event-log: .*not taken/
          );
        });
      }

  for (const row of rows)
    for (const planted of [false, true])
      it(`answers as main does: ${row.state}${planted ? ", with planted lines in the list of calls" : ""}`, async () => {
        await enforcePush();
        const { now, startedAt } = await row.setup();
        if (planted) await plant();
        const consumed = eventsOf(GATE_EVENTS.consumed).length;
        const requested = eventsOf(GATE_EVENTS.requested).length;
        const enforced = eventsOf(GATE_EVENTS.enforced).length;
        const d = await run(KEY, now, startedAt);
        expect(d.action).toBe(row.action);
        if (row.via !== undefined) expect(d.via).toBe(row.via);
        expect(eventsOf(GATE_EVENTS.consumed).length - consumed).toBe(row.consumed);
        expect(eventsOf(GATE_EVENTS.requested).length - requested).toBe(row.requested);
        // A second process of a call that the first one decided the same way adds no GATE_ENFORCED
        expect(eventsOf(GATE_EVENTS.enforced).length - enforced).toBe(
          row.state.startsWith("an approval this call used while") ? 0 : 1
        );
      });

  /**
   * Each check of the overlap pass, alone against a state that every other
   * check lets through. The second process of the call KEY starts before the
   * first one uses the approval, at at(3).
   */
  it("names the call in the request it makes", async () => {
    await enforcePush();
    const id = await blockedFirst(KEY);
    expect(eventsOf(GATE_EVENTS.requested).map((e) => e.payload)).toEqual([
      expect.objectContaining({ approvalId: id, callKey: KEY }),
    ]);
  });

  describe("each check of the overlap pass", () => {
    async function usedAlongside(key = KEY): Promise<string> {
      const id = await blockedFirst(key);
      await approve(id, at(2));
      expect((await run(key, at(3), ms(at(3), -100))).action).toBe("pass");
      return id;
    }
    const retired = (id: string): string =>
      join(approvalPaths(fleet).revoked, `${grantIdOf(id)}.json`);
    async function second(now = at(3)): Promise<GateDecision> {
      const consumed = eventsOf(GATE_EVENTS.consumed).length;
      const d = await run(KEY, now, ms(at(3), -50));
      expect(eventsOf(GATE_EVENTS.consumed).length - consumed).toBe(0);
      return d;
    }

    it("passes when nothing was changed", async () => {
      await enforcePush();
      await usedAlongside();
      expect(await second()).toMatchObject({ action: "pass", via: "approval" });
    });

    it("the use named in the record (consumedCall) is another call's", async () => {
      await enforcePush();
      const id = await usedAlongside();
      await edit(id, { consumedCall: OTHER_KEY });
      expect((await second()).action).toBe("block");
    });

    it("the record says the gate closed the approval (consumedBy)", async () => {
      await enforcePush();
      const id = await usedAlongside();
      await edit(id, { consumedBy: "system:gate:revoked" });
      expect((await second()).action).toBe("block");
    });

    it("the grant's signature does not verify", async () => {
      await enforcePush();
      const id = await usedAlongside();
      const grant = JSON.parse(await readFile(retired(id), "utf-8")) as { issuedAt: string };
      grant.issuedAt = new Date(Date.parse(grant.issuedAt) - 1000).toISOString();
      await writeFile(retired(id), JSON.stringify(grant, null, 2));
      expect((await second()).action).toBe("block");
    });

    it("the grant in its place is a signed grant for another approval of the same call", async () => {
      await enforcePush();
      const id = await usedAlongside();
      const next = await run(OTHER_KEY, at(4), ms(at(4), -100));
      expect(next.action).toBe("block");
      await approve(next.approvalId as string, at(4));
      expect((await run(OTHER_KEY, at(5), ms(at(5), -100))).action).toBe("pass");
      await writeFile(retired(id), await readFile(retired(next.approvalId as string)));
      expect((await second(at(6))).action).toBe("block");
    });

    it("the log's index says the grant was revoked, not used", async () => {
      await enforcePush();
      const id = await usedAlongside();
      const index = JSON.parse(await readFile(chainIndexFile(fleet), "utf-8")) as ChainIndex;
      index.spent[grantIdOf(id)] = { ...index.spent[grantIdOf(id)], how: "revoked" };
      index.seal = chainSeal(index);
      await writeFile(chainIndexFile(fleet), JSON.stringify(index) + "\n");
      // The index is believed without reading the whole log, as for a long log
      const whole = CHAIN_LIMITS.wholeLogBytes;
      CHAIN_LIMITS.wholeLogBytes = 0;
      try {
        expect((await second()).action).toBe("block");
      } finally {
        CHAIN_LIMITS.wholeLogBytes = whole;
      }
    });

    it("an approval an earlier call used, its record edited to look used by this call while this process ran (the log's first use)", async () => {
      await enforcePush();
      const id = await usedAlongside(OTHER_KEY);
      await edit(id, { consumedCall: KEY });
      expect((await second()).action).toBe("block");
    });

    it("the use came before this process started, though the index took it in only now", async () => {
      await enforcePush();
      const id = await usedAlongside();
      // An index that never took the use in, as after a store that failed
      const index = JSON.parse(await readFile(chainIndexFile(fleet), "utf-8")) as ChainIndex;
      delete index.spent[grantIdOf(id)];
      index.seal = chainSeal(index);
      await writeFile(chainIndexFile(fleet), JSON.stringify(index) + "\n");
      expect((await run(KEY, at(4), ms(at(3), 1000))).action).toBe("block");
    });

    it("the index took in the use before this process started: edits stamped ahead, read by another hook first", async () => {
      await enforcePush();
      const id = await usedAlongside(OTHER_KEY);
      // Record and log say this call used it at at(5); another hook reads the log at at(4)
      await forgeAll(id, at(5), { rehash: true, chain: "untouched" });
      readChainIndex(fleet, at(4));
      const d = await run(KEY, at(5), ms(at(4), 30_000));
      expect(d.action).toBe("block");
      expect(await readFile(join(fleet, "gate", "hook.log"), "utf-8")).toMatch(
        /took in the grant's spending before this process started/
      );
    });

    it("the log no longer holds the last line its index covered, when the line is looked at", async () => {
      await enforcePush();
      const id = await usedAlongside();
      const index = readChainIndex(fleet, at(3));
      // The use's line changed after the read, by one character, with every hash after it computed again
      const lines = await logLines();
      const i = spendingAt(lines, id);
      lines[i] = lines[i].replace(
        /"toolUseId":"toolu_(.)/,
        (_m, c: string) => `"toolUseId":"toolu_${c === "x" ? "y" : "x"}`
      );
      for (let j = i; j < lines.length; j++) {
        const e = JSON.parse(lines[j]) as EventRecord;
        const prevHash = (JSON.parse(lines[j - 1]) as EventRecord).eventHash;
        lines[j] = JSON.stringify({
          ...e,
          prevHash,
          eventHash: computeEventHash({ ...e, prevHash }),
        });
      }
      await writeFile(logFile(), lines.join("\n") + "\n");
      expect(
        anchoredSpending(fleet, grantIdOf(id), index, computeEventHash, ms(at(3), -50)).problem
      ).toMatch(/no longer holds the line its index last read/);
    });

    it("the use's line is beyond what the stored index covered when the log was read", async () => {
      await enforcePush();
      const id = await blockedFirst(KEY);
      await approve(id, at(2));
      await forgeUse(id, at(3), true);
      const index = readChainIndex(fleet, at(3));
      expect(
        anchoredSpending(fleet, grantIdOf(id), index, computeEventHash, ms(at(3), -50)).problem
      ).toMatch(/not yet covered by the index/);
    });
  });

  it("never leaves out a use of an approval for a line in the list of calls, so a grant cannot be used twice", async () => {
    await enforcePush();
    const id = await blockedFirst(KEY);
    await approve(id, at(2));
    const grantFile = join(approvalPaths(fleet).grants, `${grantIdOf(id)}.json`);
    const savedApprovals = await readFile(approvalsFile(), "utf-8");
    const savedGrant = await readFile(grantFile, "utf-8");
    await plant();
    expect((await run(KEY, at(3), ms(at(3), -100))).action).toBe("pass");
    expect(eventsOf(GATE_EVENTS.consumed)).toHaveLength(1);
    expect(eventsOf(GATE_EVENTS.consumed)[0].payload).toMatchObject({
      approvalId: id,
      callKey: KEY,
    });
    expect((await approvals()).find((r) => r.id === id)).toMatchObject({
      status: "consumed",
      consumedBy: ACTOR,
      consumedCall: KEY,
    });
    // Both files put back: the event log still knows the grant is used
    await writeFile(approvalsFile(), savedApprovals);
    await writeFile(grantFile, savedGrant);
    for (const [key, startedAt] of [
      [OTHER_KEY, ms(at(4), -100)],
      [KEY, ms(at(4), -100)],
    ] as const) {
      const again = await run(key, at(4), startedAt);
      expect(again.action).toBe("block");
    }
    expect(eventsOf(GATE_EVENTS.consumed)).toHaveLength(1);
    expect(eventsOf(GATE_EVENTS.requested)).toHaveLength(2);
  });
});
