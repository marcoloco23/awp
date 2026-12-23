import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { verifyEventChain, withWorkspaceStore, type EventRecord } from "@agent-workspace/store";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLI_PATH, runCli, type CliResult } from "./helpers/cli.js";
import { gateHookHandler } from "./lib/gate.js";
import { localDay } from "./lib/gate-fast.js";

/**
 * The shadow gate through the built CLI: `awp gate ...` and the hook entry
 * `dist/gate-hook.js`, fed the JSON Claude Code sends to a `PreToolUse` hook.
 */

const HOOK_PATH = join(dirname(CLI_PATH), "gate-hook.js");
/** The hook gives up after 1.5 s; allow for the start of a process on a busy machine */
const MUST_EXIT_WITHIN_MS = 4000;
/** Sessions that fire at once in the concurrency test, and calls per session */
const SESSIONS = Number(process.env.AWP_GATE_TEST_SESSIONS ?? 25);
const CALLS = 20;

let BASE: string;
let FLEET: string;
let PROJECT: string;
let env: Record<string, string>;

interface HookResult extends CliResult {
  ms: number;
}

/** Run the hook with `stdin` (null: stdin is left open), through the fast entry or `awp gate hook` */
function runHook(
  stdin: string | null,
  entry: string[] = [HOOK_PATH],
  extraEnv: Record<string, string> = {}
): Promise<HookResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("node", entry, {
      env: { ...process.env, ...env, ...extraEnv },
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
    if (stdin !== null) child.stdin.end(stdin);
  });
}

/** Hook input in the shape of the Claude Code hooks reference */
function preToolUse(tool: string, toolInput: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: "abc123",
    prompt_id: "550e8400-e29b-41d4-a716-446655440000",
    transcript_path: "/home/user/.claude/projects/acme-webapp/abc123.jsonl",
    cwd: PROJECT,
    scratchpad_dir: "/tmp/claude-1000/acme-webapp/abc123/scratchpad",
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: toolInput,
    tool_use_id: "toolu_01ABC123",
    ...extra,
  });
}

const bash = (command: string, extra: Record<string, unknown> = {}): string =>
  preToolUse(
    "Bash",
    { command, description: "Run it", timeout: 120000, run_in_background: false },
    extra
  );

async function gate(args: string[], cwd: string = BASE): Promise<CliResult> {
  return runCli(["gate", ...args], cwd, env);
}

async function events(): Promise<EventRecord[]> {
  const text = await readFile(join(FLEET, ".awp", "store", "events.jsonl"), "utf-8").catch(
    () => ""
  );
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EventRecord);
}

const today = (): string => localDay(new Date());

async function status(): Promise<Record<string, unknown>> {
  const r = await gate(["status", "--json"]);
  expect(r.code, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

function expectSilent(r: HookResult): void {
  expect(r.code).toBe(0);
  expect(r.stdout).toBe("");
  expect(r.stderr).toBe("");
  expect(r.ms).toBeLessThan(MUST_EXIT_WITHIN_MS);
}

beforeAll(() => {
  if (!existsSync(HOOK_PATH)) {
    throw new Error(
      `CLI not built at ${HOOK_PATH}. Run \`npm run build --workspace=@agent-workspace/cli\` first.`
    );
  }
});

beforeEach(async () => {
  BASE = join(
    await realpath(tmpdir()),
    `awp-gate-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  FLEET = join(BASE, "fleet");
  PROJECT = join(BASE, "acme-webapp");
  env = { AWP_FLEET_DIR: FLEET };
  await mkdir(join(PROJECT, ".git"), { recursive: true });
  await writeFile(join(PROJECT, ".git", "HEAD"), "ref: refs/heads/main\n");
});

afterEach(async () => {
  await chmod(FLEET, 0o755).catch(() => undefined);
  await chmod(join(FLEET, "gate"), 0o755).catch(() => undefined);
  await chmod(join(FLEET, "gate", "tally"), 0o755).catch(() => undefined);
  await chmod(join(FLEET, ".awp"), 0o755).catch(() => undefined);
  await rm(BASE, { recursive: true, force: true });
});

describe("awp gate init", () => {
  it("creates the fleet workspace with the default policy, and keeps everything on a second run", async () => {
    const first = await gate(["init"]);
    expect(first.code, first.stderr).toBe(0);
    expect(existsSync(join(FLEET, ".awp", "workspace.json"))).toBe(true);
    const policyPath = join(FLEET, "gate", "policy.json");
    const template = await readFile(
      join(dirname(CLI_PATH), "..", "..", "..", "templates", "gate", "fleet-policy.json"),
      "utf-8"
    );
    expect(await readFile(policyPath, "utf-8")).toBe(template);
    expect((JSON.parse(template) as { mode: string }).mode).toBe("advisory");

    await writeFile(policyPath, '{ "id": "policy:mine" }\n');
    const manifest = await readFile(join(FLEET, ".awp", "workspace.json"), "utf-8");
    const second = await gate(["init"]);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toContain("Kept gate/policy.json");
    expect(await readFile(policyPath, "utf-8")).toBe('{ "id": "policy:mine" }\n');
    expect(await readFile(join(FLEET, ".awp", "workspace.json"), "utf-8")).toBe(manifest);
  });
});

describe("awp gate install and uninstall", () => {
  const settingsFile = (): string => join(PROJECT, ".claude", "settings.local.json");
  const existing = {
    permissions: { allow: ["Bash(npm test:*)"] },
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: "/usr/local/bin/lint-commands.sh" }],
        },
      ],
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
    },
  };

  it("creates the settings file, pointing at the hook entry of the CLI that ran", async () => {
    const r = await gate(["install", PROJECT]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      'does not exist yet: the hook does nothing until you run "awp gate init"'
    );
    const settings = JSON.parse(await readFile(settingsFile(), "utf-8")) as {
      hooks: { PreToolUse: { matcher: string; hooks: Record<string, unknown>[] }[] };
    };
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PreToolUse[0].matcher).toBe("*");
    expect(settings.hooks.PreToolUse[0].hooks[0]).toEqual({
      type: "command",
      command: `[ -x '${process.execPath}' ] && [ -f '${HOOK_PATH}' ] && '${process.execPath}' '${HOOK_PATH}' >/dev/null 2>&1 || : # awp-shadow-gate`,
      timeout: 5,
      async: true,
    });
  });

  it("merges into existing settings without touching them, is idempotent, and uninstall restores the file", async () => {
    await gate(["init"]);
    await mkdir(dirname(settingsFile()), { recursive: true });
    const original = JSON.stringify(existing, null, 2) + "\n";
    await writeFile(settingsFile(), original);

    const printed = await gate(["install", PROJECT, "--print"]);
    expect(printed.code, printed.stderr).toBe(0);
    expect(printed.stdout).toContain("awp-shadow-gate");
    expect(await readFile(settingsFile(), "utf-8")).toBe(original);

    expect((await gate(["install", PROJECT])).code).toBe(0);
    const installed = await readFile(settingsFile(), "utf-8");
    const settings = JSON.parse(installed) as typeof existing;
    expect(settings.permissions).toEqual(existing.permissions);
    expect(settings.hooks.Stop).toEqual(existing.hooks.Stop);
    expect(settings.hooks.PreToolUse[0]).toEqual(existing.hooks.PreToolUse[0]);
    expect(settings.hooks.PreToolUse).toHaveLength(2);

    const again = await gate(["install", PROJECT]);
    expect(again.stdout).toContain("already installed");
    expect(await readFile(settingsFile(), "utf-8")).toBe(installed);
    expect((await status()).projects).toEqual([{ dir: PROJECT, hook: "installed" }]);

    const sync = await gate(["install", PROJECT, "--sync", "--print"]);
    expect(sync.stdout).not.toContain('"async"');

    const removed = await gate(["uninstall", PROJECT]);
    expect(removed.code, removed.stderr).toBe(0);
    expect(await readFile(settingsFile(), "utf-8")).toBe(original);
    expect((await gate(["uninstall", PROJECT])).stdout).toContain("not installed");
    expect((await status()).projects).toEqual([]);
  });

  it.each<[string, string]>([
    ["not valid JSON", '{ "hooks": { "PreToolUse": [ }'],
    ['"hooks.PreToolUse" is not a list', '{ "hooks": { "PreToolUse": {} } }'],
  ])("refuses a settings file that is %s, and leaves it alone", async (message, content) => {
    await mkdir(dirname(settingsFile()), { recursive: true });
    await writeFile(settingsFile(), content);
    for (const command of ["install", "uninstall"]) {
      const r = await gate([command, PROJECT]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(message);
      expect(await readFile(settingsFile(), "utf-8")).toBe(content);
    }
  });

  it("refuses a project directory that does not exist", async () => {
    const r = await gate(["install", join(BASE, "nowhere")]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("is not a directory");
  });

  it("keeps the indentation, the missing line end and the mode of the settings file", async () => {
    await mkdir(dirname(settingsFile()), { recursive: true });
    const original = JSON.stringify(existing, null, 4);
    await writeFile(settingsFile(), original);
    await chmod(settingsFile(), 0o600);

    expect((await gate(["install", PROJECT])).code).toBe(0);
    const installed = await readFile(settingsFile(), "utf-8");
    expect(installed).toContain('\n    "permissions": {\n        "allow"');
    expect(installed.endsWith("}")).toBe(true);
    expect((await stat(settingsFile())).mode & 0o777).toBe(0o600);

    expect((await gate(["uninstall", PROJECT])).code).toBe(0);
    expect(await readFile(settingsFile(), "utf-8")).toBe(original);
    expect((await stat(settingsFile())).mode & 0o777).toBe(0o600);
  });

  it("writes through a symlinked settings file and leaves the link in place", async () => {
    const shared = join(BASE, "dotfiles", "claude-settings.json");
    await mkdir(dirname(shared), { recursive: true });
    await mkdir(dirname(settingsFile()), { recursive: true });
    const original = JSON.stringify(existing, null, 2) + "\n";
    await writeFile(shared, original);
    await symlink(shared, settingsFile());

    const installed = await gate(["install", PROJECT]);
    expect(installed.code, installed.stderr).toBe(0);
    expect((await lstat(settingsFile())).isSymbolicLink()).toBe(true);
    expect(await readFile(shared, "utf-8")).toContain("awp-shadow-gate");

    expect((await gate(["uninstall", PROJECT])).code).toBe(0);
    expect((await lstat(settingsFile())).isSymbolicLink()).toBe(true);
    expect(await readFile(shared, "utf-8")).toBe(original);
  });

  it("refuses a settings file that is read-only, and leaves it alone", async () => {
    await mkdir(dirname(settingsFile()), { recursive: true });
    const original = JSON.stringify(existing, null, 2) + "\n";
    await writeFile(settingsFile(), original);
    await chmod(settingsFile(), 0o444);
    const install = await gate(["install", PROJECT]);
    expect(install.code).toBe(1);
    expect(install.stderr).toContain("is read-only");
    expect(await readFile(settingsFile(), "utf-8")).toBe(original);
    expect((await stat(settingsFile())).mode & 0o777).toBe(0o444);

    // The same for a file that has the hook
    await chmod(settingsFile(), 0o644);
    expect((await gate(["install", PROJECT])).code).toBe(0);
    const installed = await readFile(settingsFile(), "utf-8");
    await chmod(settingsFile(), 0o444);
    const uninstall = await gate(["uninstall", PROJECT]);
    expect(uninstall.code).toBe(1);
    expect(uninstall.stderr).toContain("is read-only");
    expect(await readFile(settingsFile(), "utf-8")).toBe(installed);
  });

  it("refuses a settings file with a number it could not write back exactly", async () => {
    await mkdir(dirname(settingsFile()), { recursive: true });
    const content = '{ "quota": 12345678901234567890 }\n';
    await writeFile(settingsFile(), content);
    const r = await gate(["install", PROJECT]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("12345678901234567890");
    expect(await readFile(settingsFile(), "utf-8")).toBe(content);
  });

  it("says in status when the installed entry points at a file that is gone", async () => {
    await gate(["init"]);
    expect((await gate(["install", PROJECT])).code).toBe(0);
    const installed = await readFile(settingsFile(), "utf-8");
    await writeFile(
      settingsFile(),
      installed.replaceAll(HOOK_PATH, join(BASE, "gone", "gate-hook.js"))
    );

    const s = await status();
    expect(s.projects).toEqual([
      {
        dir: PROJECT,
        hook: "installed but not running",
        problem: `${join(BASE, "gone", "gate-hook.js")} does not exist`,
      },
    ]);
    const text = await gate(["status"]);
    expect(text.stdout).toContain("installed but not running");
    expect(text.stdout).toContain(`awp gate install ${PROJECT}`);
  });
});

describe("the installed command", () => {
  const shells = ["sh", "bash", "zsh"].filter((sh) =>
    ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"].some((d) => existsSync(join(d, sh)))
  );

  it.each(shells)(
    "runs under %s with odd characters in its paths, and is silent with exit 0 when the entry or node is gone",
    async (shell) => {
      const odd = join(BASE, `it's a "dir" with $HOME & more`);
      await mkdir(odd, { recursive: true });
      const node = join(odd, "node");
      const entry = join(odd, "gate-hook.js");
      const marker = join(odd, "ran.txt");
      await symlink(process.execPath, node);
      await writeFile(
        entry,
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, require("node:fs").readFileSync(0, "utf-8")); console.log("out"); console.error("err"); process.exit(3);`
      );
      const { command } = gateHookHandler(node, entry) as { command: string };
      const run = (): Promise<CliResult> =>
        new Promise((resolve) => {
          const child = spawn(shell, ["-c", command], { stdio: ["pipe", "pipe", "pipe"] });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
          child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
          child.stdin.on("error", () => undefined);
          child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
          child.stdin.end("the hook input");
        });

      // The entry runs and gets stdin; what it prints and its exit code do not reach the session
      expect(await run()).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(await readFile(marker, "utf-8")).toBe("the hook input");

      await rm(marker);
      await rm(entry);
      expect(await run()).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(existsSync(marker)).toBe(false);

      await writeFile(entry, "");
      await rm(node);
      expect(await run()).toEqual({ code: 0, stdout: "", stderr: "" });
    }
  );
});

describe("the hook records in shadow", () => {
  beforeEach(async () => {
    expect((await gate(["init"])).code).toBe(0);
  });

  it("records a risky call once, with verdict, context and a redacted summary", async () => {
    const secret = ["sk", "ant", "api03", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("-");
    const r = await runHook(
      bash(
        `AWS_PROFILE=acme-prod aws ecs update-service --cluster web --service api --tags key=${secret} && echo hunter2hunter2`
      )
    );
    expectSilent(r);

    const log = await events();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      seq: 1,
      type: "GATE_SHADOW_OBSERVED",
      actorDid: "session:claude-code:abc123",
    });
    expect(log[0].payload).toEqual({
      harness: "claude-code",
      sessionId: "abc123",
      projectDir: PROJECT,
      repo: "acme-webapp",
      gitBranch: "main",
      tool: "Bash",
      toolUseId: "toolu_01ABC123",
      class: "cloud-prod",
      kind: "aws",
      effect: "write",
      target: "ecs update-service @acme-prod",
      summary: "AWS_PROFILE=acme-prod aws ecs update-service --cluster --service --tags",
      verdict: "require_approval",
      rule: "capability_approval",
      reason: "Write to cloud or production",
      approver: "user:owner",
      policy: {
        id: "policy:fleet-shadow",
        version: "1.0",
        hash: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown,
      },
    });
    expect(Math.abs(Date.parse(log[0].timestamp) - Date.now())).toBeLessThan(60_000);

    // Nothing in the workspace holds the command, and no approval waits for anybody
    for (const file of await readdir(FLEET, { recursive: true })) {
      const text = await readFile(join(FLEET, file), "utf-8").catch(() => "");
      expect(text, file).not.toContain(secret);
      expect(text, file).not.toContain("hunter2hunter2");
    }
    expect(existsSync(join(FLEET, ".awp", "store", "approvals.json"))).toBe(false);
  });

  it("uses the branch the session is on, records every risky part, and works through `awp gate hook` too", async () => {
    // Through the full CLI, node's own start-up warnings can reach stderr; stdout stays empty
    const viaCli = await runHook(bash("git push && gh pr create --fill && npm test"), [
      CLI_PATH,
      "gate",
      "hook",
    ]);
    expect([viaCli.code, viaCli.stdout]).toEqual([0, ""]);
    await writeFile(join(PROJECT, ".git", "HEAD"), "ref: refs/heads/feat/x\n");
    expectSilent(await runHook(bash("git push")));

    const log = await events();
    expect(
      log.map((e) => [e.payload.class, e.payload.kind, e.payload.verdict, e.payload.target])
    ).toEqual([
      ["push-merge-main", "git-push-main", "require_approval", "main"],
      ["spend-outward", "github-write", "allow", "gh pr create"],
    ]);
    expect(verifyEventChain(log).valid).toBe(true);
  });

  it("records a message send without its text, and only counts drafts and other calls", async () => {
    const send = { channel_id: "C0123ABCD", message: "The password is hunter2hunter2" };
    expectSilent(await runHook(preToolUse("mcp__plugin_slack_slack__slack_send_message", send)));
    expectSilent(
      await runHook(preToolUse("mcp__plugin_slack_slack__slack_send_message_draft", send))
    );
    expectSilent(await runHook(preToolUse("Read", { file_path: "/work/secret-plans.md" })));
    expectSilent(await runHook(bash("git status")));
    expectSilent(await runHook(bash("git status")));

    const log = await events();
    expect(log).toHaveLength(1);
    expect(log[0].payload).toMatchObject({
      tool: "mcp__plugin_slack_slack__slack_send_message",
      kind: "slack-send",
      target: "C0123ABCD",
      summary: "mcp__plugin_slack_slack__slack_send_message channel=C0123ABCD length=30",
      verdict: "require_approval",
    });

    const report = JSON.parse((await gate(["report", "--json"])).stdout) as {
      observations: number;
      askCalls: number;
      asksPerDay: number | null;
      otherCalls: { total: number; byTool: Record<string, number> };
    };
    // Seconds of data: counts, and no rate per day
    expect(report).toMatchObject({
      observations: 1,
      calls: 1,
      askCalls: 1,
      askParts: 1,
      fullDay: false,
      asksPerDay: null,
    });
    expect(report.otherCalls).toEqual({
      total: 4,
      byTool: { Bash: 2, Read: 1, mcp__plugin_slack_slack__slack_send_message_draft: 1 },
    });
    const text = (await gate(["report", "--since", "1d"])).stdout;
    expect(text).toContain("Less than one full day of data");
    expect(text).toContain(
      "Would have asked you 1 times so far (1 of 1 risky tool calls; 1 of 1 risky parts; 1 sessions)."
    );
    expect(text).not.toContain("per day (");
    expect((await gate(["report", "--since", "1w"])).code).toBe(0);
    expect(text).toContain(
      "spend-outward/slack-send/write  acme-webapp  1x  [require_approval 1]  1 session"
    );
  });

  it("ignores other hook events", async () => {
    expectSilent(
      await runHook(
        bash("git push", { hook_event_name: "PostToolUse", tool_response: { stdout: "" } })
      )
    );
    expectSilent(
      await runHook(
        JSON.stringify({ hook_event_name: "SessionStart", session_id: "abc123", cwd: PROJECT })
      )
    );
    expect(await events()).toEqual([]);
    expect(await readdir(join(FLEET, "gate", "tally"))).toEqual([]);
  });

  it("check classifies and gives the verdict without recording", async () => {
    const r = await gate(
      ["check", "--tool", "Bash", "--command", "terraform apply && terraform plan", "--json"],
      PROJECT
    );
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as {
      gitBranch: string;
      classifications: Record<string, unknown>[];
    };
    expect(out.gitBranch).toBe("main");
    expect(out.classifications.map((c) => [c.kind, c.effect, c.verdict])).toEqual([
      ["terraform", "write", "require_approval"],
      ["terraform", "read", "allow"],
    ]);
    const mail = await gate([
      "check",
      "--tool",
      "mcp__claude_ai_Gmail__send_message",
      "--input",
      '{"to":["a@example.com"],"body":"hi"}',
    ]);
    expect(mail.stdout).toContain("spend-outward/email-send/write  1 recipient");
    expect(mail.stdout).toContain("verdict: require_approval (Email sent to other people)");
    expect((await gate(["check", "--tool", "Bash", "--command", "ls"])).stdout).toContain(
      "Not in a risky class"
    );
    expect(await events()).toEqual([]);
  });
});

describe("the hook fails open", () => {
  const risky = (): string => bash("git push origin main");

  it("does nothing at all when the fleet workspace does not exist", async () => {
    expectSilent(await runHook(risky()));
    expectSilent(await runHook(preToolUse("Read", {})));
    expect(existsSync(FLEET)).toBe(false);
  });

  it.each<[string, string]>([
    ["empty", ""],
    [
      "cut off",
      '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push origin ma',
    ],
    ["not JSON", "aws s3 rm s3://bucket --recursive # token=hunter2hunter2"],
    ["JSON of another shape", "[1, 2, 3]"],
    ["null", "null"],
    ["without a tool name", '{"hook_event_name":"PreToolUse"}'],
    [
      "with a tool input of the wrong type",
      '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":"git push origin main"}',
    ],
    ["binary", "\u0000\u0001\u0002\uffff"],
  ])("with stdin that is %s", async (_name, stdin) => {
    await gate(["init"]);
    expectSilent(await runHook(stdin));
    expect(await events()).toEqual([]);
    const log = await readFile(join(FLEET, "gate", "hook.log"), "utf-8").catch(() => "");
    expect(log).not.toContain("hunter2hunter2");
    expect(log).not.toContain("s3://bucket");
  });

  it("when stdin never closes", async () => {
    await gate(["init"]);
    const r = await runHook(null);
    expectSilent(r);
    expect(r.ms).toBeGreaterThan(1000);
  });

  it("when the workspace cannot be written", async () => {
    await gate(["init"]);
    for (const dir of [
      join(FLEET, "gate", "tally"),
      join(FLEET, "gate"),
      join(FLEET, ".awp"),
      FLEET,
    ])
      await chmod(dir, 0o555);
    expectSilent(await runHook(risky()));
    expectSilent(await runHook(preToolUse("Read", {})));
    expect(await events()).toEqual([]);
  });

  it("when another process holds the workspace lock for ten seconds: the observation is dropped and counted", async () => {
    await gate(["init"]);
    // A lock file of a live process on this machine is never stale; this test keeps it for the whole run
    const lock = join(FLEET, ".awp", "store.sync.lock");
    await writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        token: "held-for-ten-seconds",
        createdAt: new Date().toISOString(),
      })
    );
    const r = await runHook(risky());
    expectSilent(r);
    expect(r.ms).toBeGreaterThan(700);
    expect(await events()).toEqual([]);
    await rm(lock);

    const s = await status();
    expect(s).toMatchObject({ dropped: 1, errors: 0, observations: { total: 0 } });
  });

  it("when the policy engine throws", async () => {
    await gate(["init"]);
    await writeFile(
      join(FLEET, "gate", "policy.json"),
      JSON.stringify({ approvals: { requireApprovalForCapabilities: 5 } })
    );
    expectSilent(await runHook(risky()));
    expect(await events()).toEqual([]);
    const s = await status();
    expect(s).toMatchObject({
      errors: 1,
      dropped: 0,
      lost: { total: 1, byCause: { policy: 1 } },
    });
    expect(s.lastError).toMatch(/ hook: .*requireApprovalForCapabilities/);
    const text = await gate(["status"]);
    expect(text.stdout).toMatch(/Lost observations: 1 \(policy 1\)/);
    expect(text.stdout).toMatch(/Last error: .*requireApprovalForCapabilities/);
  });

  it("counts every risky part as lost when the policy is not an object, and says so in the report", async () => {
    await gate(["init"]);
    await writeFile(join(FLEET, "gate", "policy.json"), "[]");
    expectSilent(await runHook(bash("git push origin main && aws s3 rm s3://acme-artifacts/x")));
    expectSilent(await runHook(risky()));
    expect(await events()).toEqual([]);
    expect(await status()).toMatchObject({ lost: { total: 3, byCause: { policy: 3 } } });
    const report = await gate(["report"]);
    expect(report.code).toBe(0);
    expect(report.stdout).toMatch(/Lost observations: 3 \(policy 3\)/);
  });

  it("sets a cut-off last line of the log aside and records again; report and status read past it", async () => {
    await gate(["init"]);
    expectSilent(await runHook(risky()));
    const log = join(FLEET, ".awp", "store", "events.jsonl");
    await appendFile(log, '{"seq":2,"timestamp":"2026-01-01T00:00:00.000Z","ty');

    const torn = await status();
    expect(torn).toMatchObject({ observations: { total: 1 }, log: { tornLastLine: true } });
    const report = await gate(["report"]);
    expect(report.code, report.stderr).toBe(0);
    expect(report.stdout).toContain("last line of the event log is cut off");

    expectSilent(await runHook(risky()));
    const all = await events();
    expect(all).toHaveLength(2);
    expect(verifyEventChain(all).valid).toBe(true);
    expect((await readdir(dirname(log))).filter((n) => n.includes(".torn-"))).toHaveLength(1);
    expect(await status()).toMatchObject({
      observations: { total: 2 },
      log: { tornLastLine: false },
      logRepairs: 1,
      lost: { total: 0 },
    });
  });

  it("report and status exit 1 when the log has a damaged line that is not the last", async () => {
    await gate(["init"]);
    expectSilent(await runHook(risky()));
    const log = join(FLEET, ".awp", "store", "events.jsonl");
    await writeFile(log, `{"seq":0,"cut off\n${await readFile(log, "utf-8")}`);
    for (const command of ["report", "status"]) {
      const r = await gate([command]);
      expect(r.code, command).toBe(1);
      expect(r.stderr, command).toMatch(/events\.jsonl.*line 1/);
    }
  });

  it("records at most fifty risky parts of one call and notes how many more there were", async () => {
    await gate(["init"]);
    const parts = Array.from({ length: 60 }, (_, i) => `aws s3 rm s3://acme-artifacts/${i}`);
    expectSilent(await runHook(bash(parts.join(" && "))));
    const all = await events();
    expect(all).toHaveLength(50);
    expect(all[49].payload.moreParts).toBe(10);
    expect(all[0].payload.moreParts).toBeUndefined();
    expect(await status()).toMatchObject({ observations: { total: 50 }, overflowCalls: 1 });
  });

  it.each<[string, string]>([
    ["many commands", "echo aaaaaaaa; ".repeat(360_000)],
    ["one long word", "x".repeat(5_000_000)],
    ["nested substitutions", "$(".repeat(2_500_000)],
    ["quotes that never close", `"'\``.repeat(1_600_000)],
  ])(
    "reads only the start of a 5 MB command (%s), stops in time and leaves no lock",
    async (_n, filler) => {
      await gate(["init"]);
      const r = await runHook(bash(`git push origin main; ${filler}`));
      expectSilent(r);
      expect(existsSync(join(FLEET, ".awp", "store.sync.lock"))).toBe(false);
      expect(await readdir(join(FLEET, ".awp", "store.sync.lock.queue")).catch(() => [])).toEqual(
        []
      );
      const all = await events();
      expect(all.map((e) => e.payload.kind)).toEqual(["git-push-main"]);
      expect(verifyEventChain(all).valid).toBe(true);
    }
  );

  it("stops in time on a 5 MB command of risky parts, records the first fifty and leaves no lock", async () => {
    await gate(["init"]);
    const r = await runHook(bash("git push origin main; ".repeat(240_000)));
    expectSilent(r);
    expect(r.ms).toBeLessThan(2500);
    expect(existsSync(join(FLEET, ".awp", "store.sync.lock"))).toBe(false);
    const all = await events();
    expect(all).toHaveLength(50);
    // Only the first 256 KB are read: about 11,900 of the 240,000 parts
    expect(all[49].payload.moreParts).toBeGreaterThan(11_000);
    expect(all[49].payload.moreParts).toBeLessThan(12_000);
    expect(verifyEventChain(all).valid).toBe(true);
  });

  it("caps and cleans the tool name and the session id it stores", async () => {
    await gate(["init"]);
    const longTool = `mcp__slack__send_message ${"secret words ".repeat(40)}`;
    expectSilent(
      await runHook(preToolUse(longTool, {}, { session_id: `s\n${"é x".repeat(100)}` }))
    );
    expectSilent(await runHook(preToolUse(`Odd tool\n${"y".repeat(400)}`, {})));
    const [event] = await events();
    expect(String(event.payload.tool)).toMatch(/^[\w.:-]{1,120}$/);
    expect(String(event.payload.sessionId)).toMatch(/^[\w.:-]{1,64}$/);
    expect(event.actorDid.length).toBeLessThanOrEqual(64 + "session:claude-code:".length);
    expect(JSON.stringify(event)).not.toContain("secret words");
    const names = (await readFile(join(FLEET, "gate", "tally", `${today()}.log`), "utf-8"))
      .trim()
      .split("\n");
    for (const name of names) expect(name).toMatch(/^[\w.:!/-]{1,120}$/);
  });

  it("does not wait for a held tally lock longer than it may, and leaves no ticket behind", async () => {
    await gate(["init"]);
    const lock = join(FLEET, "gate", "tally.json.lock");
    await writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        token: "held-for-the-test",
        createdAt: new Date().toISOString(),
      })
    );
    // The first call of a day folds the tally of the days before
    const r = await runHook(preToolUse("Read", {}));
    expectSilent(r);
    expect(r.ms).toBeLessThan(1200);
    expect(await readdir(`${lock}.queue`).catch(() => [])).toEqual([]);
    await rm(lock);
    expect(await status()).toMatchObject({ otherCalls: 1 });
  });

  it.each<[string, () => Promise<void>, RegExp]>([
    [
      "the policy file is not JSON",
      () => writeFile(join(FLEET, "gate", "policy.json"), "{ nope"),
      /Cannot read the fleet policy .*not valid JSON/,
    ],
    [
      "the policy file is gone",
      () => rm(join(FLEET, "gate", "policy.json")),
      /Cannot read the fleet policy/,
    ],
    [
      "the last event of the log was edited",
      async () => {
        await mkdir(join(FLEET, ".awp", "store"), { recursive: true });
        await writeFile(
          join(FLEET, ".awp", "store", "events.jsonl"),
          '{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","type":"X","actorDid":"a","payload":{},"prevHash":"0","eventHash":"edited"}\n'
        );
      },
      /last line is not an intact event/,
    ],
  ])("when %s", async (_name, damage, error) => {
    await gate(["init"]);
    await damage();
    expectSilent(await runHook(risky()));
    expect(
      (await readFile(join(FLEET, "gate", "hook.log"), "utf-8")).trim().split("\n")
    ).toHaveLength(1);
    expect(await readFile(join(FLEET, "gate", "hook.log"), "utf-8")).toMatch(error);
  });
});

describe("many sessions at once", () => {
  it(`${SESSIONS} sessions x ${CALLS} calls: every risky call is recorded once or counted as dropped, and the chain verifies`, async () => {
    await gate(["init"]);
    const isRisky = (call: number): boolean => call % 4 !== 3;
    const session = async (s: number): Promise<HookResult[]> => {
      const results: HookResult[] = [];
      for (let call = 0; call < CALLS; call++) {
        const extra = { session_id: `session-${s}`, tool_use_id: `toolu_${s}_${call}` };
        results.push(
          await runHook(
            isRisky(call) ? bash("aws s3 rm s3://bucket/key", extra) : preToolUse("Read", {}, extra)
          )
        );
      }
      return results;
    };
    const results = (
      await Promise.all(Array.from({ length: SESSIONS }, (_, s) => session(s)))
    ).flat();
    for (const r of results) expectSilent(r);

    const riskyCalls = SESSIONS * CALLS * 0.75;
    const log = await events();
    const ids = log.map((e) => e.payload.toolUseId as string);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(isRisky(Number(id.split("_")[2]))).toBe(true);
    expect(verifyEventChain(log)).toMatchObject({ valid: true, checkedCount: log.length });
    const listed = await withWorkspaceStore(FLEET, (store) => store.events.list(), {
      sections: ["events"],
      ignoreEnvStore: true,
    });
    expect(listed).toHaveLength(log.length);

    const s = await status();
    expect(s.errors).toBe(0);
    expect(log.length + (s.dropped as number)).toBe(riskyCalls);
    expect(s.otherCalls).toBe(SESSIONS * CALLS - riskyCalls);
    // Dropping is the exception: with a free machine nearly all are recorded
    expect(log.length).toBeGreaterThan(riskyCalls / 2);
  }, 180_000);
});
