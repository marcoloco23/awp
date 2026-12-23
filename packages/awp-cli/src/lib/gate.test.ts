import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSocietyStore, type EventRecord, type SocietyStore } from "@agent-workspace/store";
import {
  classifyToolCall,
  DEFAULT_FLEET_POLICY,
  GATE_KINDS,
  type GateClassification,
} from "@agent-workspace/utils/gate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatePaths, gitInfo, localDay, logGateError, tally, tallyLogPath } from "./gate-fast.js";
import {
  addGateHook,
  buildGateReport,
  describePolicy,
  evaluateGate,
  foldTally,
  GATE_EVENT,
  GATE_HOOK_MARK,
  gateHookHandler,
  hasGateHook,
  parseSince,
  readTally,
  removeGateHook,
} from "./gate.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "awp-gate-lib-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("settings entry", () => {
  const handler = gateHookHandler("/opt/node/bin/node", "/opt/awp/dist/gate-hook.js");
  const other = {
    matcher: "Bash",
    hooks: [{ type: "command", command: "/usr/local/bin/lint-commands.sh", timeout: 30 }],
  };

  it("is a background command hook that names node and the entry by absolute path", () => {
    expect(handler).toEqual({
      type: "command",
      command: `'/opt/node/bin/node' '/opt/awp/dist/gate-hook.js' ${GATE_HOOK_MARK}`,
      timeout: 5,
      async: true,
    });
    expect(gateHookHandler("/n", "/e", { sync: true })).not.toHaveProperty("async");
    expect(gateHookHandler("/it's here/node", "/e").command).toBe(
      `'/it'\\''s here/node' '/e' ${GATE_HOOK_MARK}`
    );
  });

  it("adds the hook to empty settings", () => {
    expect(addGateHook({}, handler)).toEqual({
      hooks: { PreToolUse: [{ matcher: "*", hooks: [handler] }] },
    });
  });

  it("keeps every other setting and every other hook", () => {
    const settings = {
      permissions: { allow: ["Bash(npm test:*)"], deny: [] },
      env: { FOO: "1" },
      hooks: {
        PreToolUse: [other],
        PostToolUse: [
          { matcher: "Write", hooks: [{ type: "command", command: "prettier --write" }] },
        ],
      },
    };
    const before = JSON.stringify(settings);
    const next = addGateHook(settings, handler) as typeof settings;
    expect(JSON.stringify(settings)).toBe(before);
    expect(next.permissions).toEqual(settings.permissions);
    expect(next.env).toEqual(settings.env);
    expect(next.hooks.PostToolUse).toEqual(settings.hooks.PostToolUse);
    expect(next.hooks.PreToolUse).toEqual([other, { matcher: "*", hooks: [handler] }]);
    expect(hasGateHook(next)).toBe(true);
    expect(removeGateHook(next)).toEqual(settings);
  });

  it("is idempotent, and replaces a handler that points at an older entry", () => {
    const once = addGateHook({ hooks: { PreToolUse: [other] } }, handler);
    expect(addGateHook(once, handler)).toBe(once);
    const moved = gateHookHandler("/opt/node/bin/node", "/new/place/gate-hook.js");
    expect(addGateHook(once, moved)).toEqual({
      hooks: { PreToolUse: [other, { matcher: "*", hooks: [moved] }] },
    });
  });

  it("removes only its own handler, also from a group it shares", () => {
    const shared = {
      hooks: { PreToolUse: [{ matcher: "*", hooks: [other.hooks[0], handler] }] },
      model: "x",
    };
    expect(removeGateHook(shared)).toEqual({
      hooks: { PreToolUse: [{ matcher: "*", hooks: [other.hooks[0]] }] },
      model: "x",
    });
    expect(removeGateHook(addGateHook({ model: "x" }, handler))).toEqual({ model: "x" });
    expect(removeGateHook(addGateHook({}, handler))).toEqual({});
    const untouched = { hooks: { PreToolUse: [other] } };
    expect(removeGateHook(untouched)).toBe(untouched);
  });

  it.each<[string, unknown]>([
    ["the settings file is not a JSON object", []],
    ["the settings file is not a JSON object", "text"],
    ['"hooks" is not an object', { hooks: [] }],
    ['"hooks.PreToolUse" is not a list', { hooks: { PreToolUse: {} } }],
  ])("refuses settings of another shape: %s", (message, settings) => {
    expect(() => addGateHook(settings, handler)).toThrow(message);
    expect(() => removeGateHook(settings)).toThrow(message);
  });
});

describe("verdict from the policy engine", () => {
  let store: SocietyStore;
  const { policy } = describePolicy(DEFAULT_FLEET_POLICY);
  const sample = (cls: string, kind: string, effect: "read" | "write"): GateClassification =>
    ({ class: cls, kind, effect, summary: "x" }) as GateClassification;

  beforeEach(async () => {
    store = await openSocietyStore();
  });

  afterEach(async () => {
    await store.close();
  });

  it("asks a person for pushes to main, cloud writes and outward actions; allows reads and GitHub writes", async () => {
    const expected: Record<string, string> = {};
    const samples: GateClassification[] = [];
    for (const [cls, kinds] of Object.entries(GATE_KINDS)) {
      for (const kind of kinds) {
        for (const effect of cls === "cloud-prod"
          ? (["read", "write"] as const)
          : (["write"] as const)) {
          samples.push(sample(cls, kind, effect));
          const open =
            `${cls}/${kind}` === "push-merge-main/git-push-force" ||
            kind === "github-write" ||
            effect === "read";
          expected[`${cls}/${kind}/${effect}`] = open ? "allow" : "require_approval";
        }
      }
    }
    const verdicts = await evaluateGate(store, policy, "session:claude-code:s", "Bash", samples);
    expect(
      Object.fromEntries(
        samples.map((c, i) => [`${c.class}/${c.kind}/${c.effect}`, verdicts[i].verdict])
      )
    ).toEqual(expected);
  });

  it("reports the engine's rule and the policy's reason, and whom it would ask", async () => {
    const found = classifyToolCall({
      harness: "claude-code",
      tool: "Bash",
      input: { command: "git push origin main && gh pr create --fill" },
      cwd: "/w",
    });
    const [push, pr] = await evaluateGate(store, policy, "session:claude-code:s", "Bash", found);
    expect(push).toEqual({
      verdict: "require_approval",
      rule: "capability_approval",
      reason: "Push to the main branch",
      approver: "user:owner",
    });
    expect(pr.verdict).toBe("allow");
    expect(pr.rule).toBe("capability_approval");
  });

  it("creates no approval request, even when the policy file says enforced", async () => {
    const enforced = { ...policy, mode: "enforced" as const };
    const [verdict] = await evaluateGate(store, enforced, "session:claude-code:s", "Bash", [
      sample("cloud-prod", "aws", "write"),
    ]);
    expect(verdict.verdict).toBe("require_approval");
    expect(await store.approvals.list()).toEqual([]);
  });

  it("follows the policy it is given", async () => {
    const strict = {
      ...policy,
      approvals: { ...policy.approvals, requireApprovalForCapabilities: ["gate:cloud-prod"] },
    };
    const [read] = await evaluateGate(store, strict, "session:claude-code:s", "Bash", [
      sample("cloud-prod", "aws", "read"),
    ]);
    expect(read.verdict).toBe("require_approval");
    expect(describePolicy(strict).ref.hash).not.toBe(describePolicy(policy).ref.hash);
    expect(describePolicy(policy).ref).toMatchObject({ id: "policy:fleet-shadow", version: "1.0" });
  });
});

describe("tally of calls that are not recorded", () => {
  const at = (day: string): Date => new Date(`${day}T12:00:00`);

  beforeEach(async () => {
    await mkdir(gatePaths(dir).tallyDir, { recursive: true });
  });

  it("counts one line per call and folds past days into one file", async () => {
    expect(tally(dir, "Read", at("2026-03-01"))).toBe(true);
    expect(tally(dir, "Read", at("2026-03-01"))).toBe(false);
    tally(dir, "Bash", at("2026-03-01"));
    tally(dir, "Read", at("2026-03-02"));
    tally(dir, "mcp__x__y z\nnext", at("2026-03-02"));
    expect(await readTally(dir)).toEqual({
      "2026-03-01": { Read: 2, Bash: 1 },
      "2026-03-02": { Read: 1, mcp__x__y_z_next: 1 },
    });

    await foldTally(dir, at("2026-03-02"));
    expect(await readdir(gatePaths(dir).tallyDir)).toEqual(["2026-03-02.log"]);
    await foldTally(dir, at("2026-03-02"));
    expect((await readTally(dir))["2026-03-01"]).toEqual({ Read: 2, Bash: 1 });
    expect((await readTally(dir))["2026-03-02"]).toEqual({ Read: 1, mcp__x__y_z_next: 1 });
  });

  it("forgets days older than ninety days and caps the length of a name", async () => {
    tally(dir, "Read", at("2026-01-01"));
    tally(dir, "x".repeat(500), at("2026-06-01"));
    await foldTally(dir, at("2026-06-02"));
    const days = await readTally(dir);
    expect(Object.keys(days)).toEqual(["2026-06-01"]);
    expect(Object.keys(days["2026-06-01"])[0]).toHaveLength(100);
  });

  it("stops counting when a day's log is full, and never throws", async () => {
    await writeFile(tallyLogPath(dir, "2026-03-01"), "Read\n".repeat(900_000));
    tally(dir, "Bash", at("2026-03-01"));
    expect((await readTally(dir))["2026-03-01"]).toEqual({ Read: 900_000 });
    expect(() => tally(join(dir, "missing"), "Read")).not.toThrow();
  });

  it("logs errors redacted, counts them and rotates the log", async () => {
    const now = at("2026-03-01");
    logGateError(
      dir,
      "hook",
      new Error("failed for token=abcdef1234567890 at https://user:pw@host/x"),
      now
    );
    const log = await readFile(gatePaths(dir).errorLog, "utf-8");
    expect(log).toMatch(/^\S+ hook: failed for \[redacted\] at \[redacted\]host\/x\n$/);
    expect((await readTally(dir))[localDay(now)]).toEqual({ "!error": 1 });

    await writeFile(gatePaths(dir).errorLog, "x".repeat(300 * 1024));
    logGateError(dir, "hook", "again", now);
    expect((await readFile(gatePaths(dir).errorLog, "utf-8")).length).toBeLessThan(200);
    expect((await readFile(`${gatePaths(dir).errorLog}.1`, "utf-8")).length).toBe(300 * 1024);
    expect(() => logGateError(join(dir, "missing"), "hook", "x")).not.toThrow();
  });
});

describe("gitInfo", () => {
  it("reads branch and repository name from a checkout, a subdirectory and a linked worktree", async () => {
    const repo = join(dir, "acme-webapp");
    await mkdir(join(repo, ".git", "worktrees", "wt1"), { recursive: true });
    await mkdir(join(repo, "src", "deep"), { recursive: true });
    await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(gitInfo(repo)).toEqual({ repo: "acme-webapp", branch: "main" });
    expect(gitInfo(join(repo, "src", "deep"))).toEqual({ repo: "acme-webapp", branch: "main" });

    const worktree = join(dir, "elsewhere", "wt1");
    await mkdir(worktree, { recursive: true });
    await writeFile(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt1")}\n`);
    await writeFile(
      join(repo, ".git", "worktrees", "wt1", "HEAD"),
      "ref: refs/heads/feat/shadow-gate\n"
    );
    expect(gitInfo(worktree)).toEqual({ repo: "acme-webapp", branch: "feat/shadow-gate" });

    await writeFile(join(repo, ".git", "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
    expect(gitInfo(repo)).toEqual({ repo: "acme-webapp" });
    expect(gitInfo(join(dir, "elsewhere"))).toEqual({});
  });
});

describe("report", () => {
  const NOW = new Date("2026-03-10T12:00:00Z");
  let seq = 0;
  const observed = (at: string, payload: Record<string, unknown>): EventRecord => ({
    seq: ++seq,
    timestamp: at,
    type: GATE_EVENT,
    actorDid: "session:claude-code:x",
    payload: {
      class: "cloud-prod",
      kind: "aws",
      effect: "write",
      verdict: "require_approval",
      repo: "acme-webapp",
      sessionId: "s1",
      ...payload,
    },
    prevHash: "",
    eventHash: "",
  });

  it("parses the period", () => {
    expect(parseSince("7d", NOW).toISOString()).toBe("2026-03-03T12:00:00.000Z");
    expect(parseSince("36h", NOW).toISOString()).toBe("2026-03-09T00:00:00.000Z");
    expect(parseSince("90m", NOW).toISOString()).toBe("2026-03-10T10:30:00.000Z");
    expect(parseSince("2026-03-01", NOW).toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(() => parseSince("last week", NOW)).toThrow(/Cannot read --since/);
  });

  it("groups by class, kind, effect and project, and says how often the gate would have asked per day", () => {
    const events = [
      observed("2026-03-01T10:00:00Z", { target: "old" }),
      observed("2026-03-06T12:00:00Z", { target: "ecs update-service @prod" }),
      observed("2026-03-06T13:00:00Z", { target: "ecs update-service @prod", sessionId: "s2" }),
      observed("2026-03-07T09:00:00Z", { target: "s3 rm" }),
      observed("2026-03-08T09:00:00Z", { effect: "read", verdict: "allow", target: "s3 ls" }),
      observed("2026-03-09T09:00:00Z", {
        class: "push-merge-main",
        kind: "git-push-main",
        repo: undefined,
        projectDir: "/work/tools",
        target: "origin/main",
      }),
    ];
    const tallyDays = {
      "2026-03-01": { Read: 100 },
      "2026-03-08": { Read: 40, Bash: 10, "!dropped:cloud-prod/aws": 2, "!error": 1 },
      "2026-03-09": { Read: 5, "!dropped:push-merge-main/git-push-main": 1 },
    };
    const report = buildGateReport(events, tallyDays, parseSince("7d", NOW), NOW);

    // The period starts at the first observation in the window: 4 days before NOW
    expect(report).toMatchObject({
      days: 4,
      observations: 5,
      asks: 4,
      asksPerDay: 1,
      sessions: 2,
      dropped: 3,
      errors: 1,
    });
    expect(report.otherCalls).toEqual({ total: 55, byTool: { Read: 45, Bash: 10 } });
    expect(report.byDay.map((d) => [d.observations, d.asks])).toEqual([
      [2, 2],
      [1, 1],
      [1, 0],
      [1, 1],
    ]);
    expect(report.groups).toEqual([
      {
        class: "cloud-prod",
        kind: "aws",
        effect: "write",
        project: "acme-webapp",
        count: 3,
        verdicts: { require_approval: 3 },
        topTargets: [
          { target: "ecs update-service @prod", count: 2 },
          { target: "s3 rm", count: 1 },
        ],
        sessions: 2,
      },
      {
        class: "cloud-prod",
        kind: "aws",
        effect: "read",
        project: "acme-webapp",
        count: 1,
        verdicts: { allow: 1 },
        topTargets: [{ target: "s3 ls", count: 1 }],
        sessions: 1,
      },
      {
        class: "push-merge-main",
        kind: "git-push-main",
        effect: "write",
        project: "/work/tools",
        count: 1,
        verdicts: { require_approval: 1 },
        topTargets: [{ target: "origin/main", count: 1 }],
        sessions: 1,
      },
    ]);
  });

  it("reports an empty period as one day with nothing", () => {
    expect(buildGateReport([], {}, parseSince("7d", NOW), NOW)).toMatchObject({
      days: 1,
      observations: 0,
      asks: 0,
      asksPerDay: 0,
      groups: [],
    });
  });
});
