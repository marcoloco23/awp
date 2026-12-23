import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { openSocietyStore, type EventRecord, type SocietyStore } from "@agent-workspace/store";
import {
  classifyToolCall,
  DEFAULT_FLEET_POLICY,
  GATE_KINDS,
  type GateClassification,
} from "@agent-workspace/utils/gate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  gatePaths,
  gitInfo,
  localDay,
  logGateError,
  releaseOwnLocksSync,
  tally,
  tallyLogPath,
} from "./gate-fast.js";
import {
  addGateHook,
  buildGateReport,
  describePolicy,
  evaluateGate,
  foldTally,
  GATE_EVENT,
  GATE_HOOK_MARK,
  gateHookHandler,
  gateHookTarget,
  hasGateHook,
  parseSince,
  readObservations,
  settingsText,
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
      command: `[ -x '/opt/node/bin/node' ] && [ -f '/opt/awp/dist/gate-hook.js' ] && '/opt/node/bin/node' '/opt/awp/dist/gate-hook.js' >/dev/null 2>&1 || : ${GATE_HOOK_MARK}`,
      timeout: 5,
      async: true,
    });
    expect(gateHookHandler("/n", "/e", { sync: true })).not.toHaveProperty("async");
    expect(gateHookHandler("/it's here/node", "/e").command).toContain(
      `[ -x '/it'\\''s here/node' ] && [ -f '/e' ] && '/it'\\''s here/node' '/e' `
    );
    expect(gateHookTarget({ hooks: { PreToolUse: [{ matcher: "*", hooks: [handler] }] } })).toEqual(
      { node: "/opt/node/bin/node", entry: "/opt/awp/dist/gate-hook.js" }
    );
    const odd = gateHookHandler("/it's here/node", '/a "b" $c/gate-hook.js');
    expect(gateHookTarget({ hooks: { PreToolUse: [{ hooks: [odd] }] } })).toEqual({
      node: "/it's here/node",
      entry: '/a "b" $c/gate-hook.js',
    });
    // The entry format of 0.12 before the guard
    const old = { type: "command", command: `'/n/node' '/e/gate-hook.js' ${GATE_HOOK_MARK}` };
    expect(gateHookTarget({ hooks: { PreToolUse: [{ hooks: [old] }] } })).toEqual({
      node: "/n/node",
      entry: "/e/gate-hook.js",
    });
    expect(gateHookTarget({})).toBeUndefined();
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

  it("gives up on the fold lock within the time it is given, and leaves no ticket in the queue", async () => {
    tally(dir, "Read", at("2026-03-01"));
    // A lock file of a live process on this machine (this one) is never stale
    const lock = `${gatePaths(dir).tally}.lock`;
    await writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        token: "held-elsewhere",
        createdAt: new Date().toISOString(),
      })
    );
    const started = Date.now();
    await expect(foldTally(dir, at("2026-03-02"), { timeout: 150 })).rejects.toThrow(
      /^File lock timeout/
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await readdir(`${lock}.queue`).catch(() => [])).toEqual([]);
    expect(await readdir(gatePaths(dir).tallyDir)).toEqual(["2026-03-01.log"]);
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
    expect(parseSince("1w", NOW).toISOString()).toBe("2026-03-03T12:00:00.000Z");
    expect(parseSince("2w", NOW).toISOString()).toBe("2026-02-24T12:00:00.000Z");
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
      fullDay: true,
      observations: 5,
      calls: 5,
      askParts: 4,
      askCalls: 4,
      asksPerDay: 1,
      askPartsPerDay: 1,
      sessions: 2,
      dropped: 3,
      errors: 1,
    });
    expect(report.otherCalls).toEqual({ total: 55, byTool: { Read: 45, Bash: 10 } });
    expect(report.byDay.map((d) => [d.observations, d.askParts])).toEqual([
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

  it("reports an empty period without a rate", () => {
    expect(buildGateReport([], {}, parseSince("7d", NOW), NOW)).toMatchObject({
      days: 0,
      fullDay: false,
      observations: 0,
      calls: 0,
      askCalls: 0,
      asksPerDay: null,
      askPartsPerDay: null,
      groups: [],
    });
  });

  it("counts a tool call with several risky parts once in the headline, and its parts next to it", () => {
    const events = [
      // One command line with three risky parts, two of which would ask
      observed("2026-03-06T12:00:00Z", { toolUseId: "t1", target: "a" }),
      observed("2026-03-06T12:00:00Z", { toolUseId: "t1", target: "b" }),
      observed("2026-03-06T12:00:00Z", { toolUseId: "t1", verdict: "allow", effect: "read" }),
      // A call whose parts are all allowed
      observed("2026-03-07T12:00:00Z", { toolUseId: "t2", verdict: "allow", effect: "read" }),
      // The same tool call id in another session is another call
      observed("2026-03-08T12:00:00Z", { toolUseId: "t1", sessionId: "s2" }),
      // Without an id every part is its own call
      observed("2026-03-08T13:00:00Z", {}),
      observed("2026-03-08T13:00:00Z", {}),
    ];
    const report = buildGateReport(events, {}, parseSince("7d", NOW), NOW);
    expect(report).toMatchObject({
      days: 4,
      observations: 7,
      calls: 5,
      askParts: 5,
      askCalls: 4,
      asksPerDay: 1,
      askPartsPerDay: 1.3,
    });
    expect(report.byDay).toEqual([
      { day: "2026-03-06", observations: 3, calls: 1, askParts: 2, askCalls: 1 },
      { day: "2026-03-07", observations: 1, calls: 1, askParts: 0, askCalls: 0 },
      { day: "2026-03-08", observations: 3, calls: 3, askParts: 3, askCalls: 3 },
    ]);
  });

  it("gives no rate per day for less than one full day of data", () => {
    const events = [
      observed("2026-03-10T06:00:00Z", { toolUseId: "t1" }),
      observed("2026-03-10T09:00:00Z", { toolUseId: "t2" }),
    ];
    const report = buildGateReport(events, {}, parseSince("7d", NOW), NOW);
    expect(report).toMatchObject({
      days: 0.25,
      fullDay: false,
      askCalls: 2,
      asksPerDay: null,
      askPartsPerDay: null,
    });
  });

  it("counts lost observations by cause, calls with too many parts and repairs of the log", () => {
    const report = buildGateReport(
      [],
      {
        "2026-03-09": { "!lost:policy": 3, "!lost:log": 1, "!error": 4, "!overflow": 2 },
        "2026-03-10": { "!lost:policy": 1, "!repaired": 1, Read: 2 },
      },
      parseSince("7d", NOW),
      NOW
    );
    expect(report.lost).toEqual({ total: 5, byCause: { policy: 4, log: 1 } });
    expect(report).toMatchObject({ errors: 4, overflowCalls: 2, logRepairs: 1 });
    expect(report.otherCalls).toEqual({ total: 2, byTool: { Read: 2 } });
  });
});

describe("locks of a hook that has to exit", () => {
  it("removes the lock and the queue tickets of this process, and nobody else's", async () => {
    const holder = (pid: number): string =>
      JSON.stringify({ pid, host: hostname(), token: "t", createdAt: new Date().toISOString() });
    const store = join(dir, ".awp", "store.sync.lock");
    const fold = `${gatePaths(dir).tally}.lock`;
    await mkdir(`${store}.queue`, { recursive: true });
    await mkdir(`${fold}.queue`, { recursive: true });
    await writeFile(store, holder(process.pid));
    const other = holder(1);
    await writeFile(fold, other);
    const mine = `1.2.${process.pid}.m.a`;
    const theirs = "1.2.1.m.b";
    await writeFile(join(`${store}.queue`, mine), "");
    await writeFile(join(`${fold}.queue`, mine), "");
    await writeFile(join(`${fold}.queue`, theirs), "");

    releaseOwnLocksSync(dir);
    expect(await readdir(join(dir, ".awp"))).toEqual([]);
    expect(await readFile(fold, "utf-8")).toBe(other);
    expect(await readdir(`${fold}.queue`)).toEqual([theirs]);
    // Nothing there: nothing happens
    releaseOwnLocksSync(join(dir, "nowhere"));
  });
});

describe("reading the ledger", () => {
  const line = (seq: number, type = GATE_EVENT): string =>
    JSON.stringify({ seq, timestamp: "2026-03-10T10:00:00.000Z", type, payload: { n: seq } });
  const write = async (text: string): Promise<void> => {
    await mkdir(join(dir, ".awp", "store"), { recursive: true });
    await writeFile(join(dir, ".awp", "store", "events.jsonl"), text);
  };

  it("returns the observations and nothing else, and an empty list without a log", async () => {
    expect(await readObservations(dir)).toEqual({ events: [], tornLastLine: false });
    await write(`${line(1)}\n${line(2, "OTHER")}\n${line(3)}\n`);
    const { events, tornLastLine } = await readObservations(dir);
    expect(events.map((e) => e.seq)).toEqual([1, 3]);
    expect(tornLastLine).toBe(false);
  });

  it("skips a cut-off last line and says so", async () => {
    await write(`${line(1)}\n${line(2)}\n{"seq":3,"timest`);
    const { events, tornLastLine } = await readObservations(dir);
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    expect(tornLastLine).toBe(true);
  });

  it("refuses a log with a damaged line that is not the last", async () => {
    await write(`${line(1)}\n{"seq":2,"timest\n${line(3)}\n`);
    await expect(readObservations(dir)).rejects.toThrow(/events\.jsonl.*line 2/);
  });
});

describe("text of a settings file", () => {
  it("keeps the indentation and the end of the file it replaces", () => {
    const value = { a: { b: 1 } };
    expect(settingsText(value, undefined)).toBe('{\n  "a": {\n    "b": 1\n  }\n}\n');
    expect(settingsText(value, '{\n    "x": 1\n}')).toBe('{\n    "a": {\n        "b": 1\n    }\n}');
    expect(settingsText(value, '{\n\t"x": 1\n}\n')).toBe('{\n\t"a": {\n\t\t"b": 1\n\t}\n}\n');
    expect(settingsText(value, '{"x":1}\n')).toBe('{\n  "a": {\n    "b": 1\n  }\n}\n');
  });

  it("refuses a file with a whole number too large to be kept exactly", () => {
    expect(() => settingsText({}, '{ "id": 12345678901234567890 }')).toThrow(
      /12345678901234567890/
    );
    expect(() => settingsText({}, '{ "id": -9007199254740993 }')).toThrow(/too large/);
    // Digits in a string, and numbers that survive, are fine
    expect(
      settingsText({}, '{ "id": "12345678901234567890", "n": 9007199254740991, "f": 1.5 }')
    ).toBe("{}");
  });
});
