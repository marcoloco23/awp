#!/usr/bin/env node
/**
 * How long the gate hook takes, measured as Claude Code would feel it: one
 * process start per tool call, wall time from spawn to exit.
 *
 *   npm run build && node examples/gate/latency.mjs [runs]
 *
 * Works in a temporary directory only (`AWP_FLEET_DIR`, `AWP_MACHINE_ID_FILE`).
 * With `AWP_GATE_BASELINE_HOOK=<path to another build's gate-hook.js>` the
 * shadow rows are measured for that build too, run for run in turn, so both
 * see the same machine load.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RUNS = Number(process.argv[2] ?? 40);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = join(root, "packages", "awp-cli", "dist");
const HOOK = join(dist, "gate-hook.js");
const base = realpathSync(mkdtempSync(join(tmpdir(), "awp-gate-latency-")));
const fleet = join(base, "fleet");
const project = join(base, "acme-webapp");
const env = {
  ...process.env,
  AWP_FLEET_DIR: fleet,
  AWP_MACHINE_ID_FILE: join(base, "machine-id"),
  AWP_GATE_TRUST_FILE: join(base, "no-system-trust.json"),
  NODE_NO_WARNINGS: "1",
};
Object.assign(process.env, env);
const passphrase = ["latency", "run", String(process.pid)].join("-");

// A real repository: for a push that needs approval the hook asks git where it goes
mkdirSync(project, { recursive: true });
for (const args of [
  ["init", "-q", "-b", "main"],
  ["remote", "add", "origin", "https://github.com/acme/webapp.git"],
])
  spawnSync("git", ["-C", project, ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });

const cli = (args, stdin = "") => {
  const r = spawnSync("node", [join(dist, "index.js"), "gate", ...args], {
    env,
    input: stdin,
    encoding: "utf-8",
  });
  if (r.status !== 0) throw new Error(`awp gate ${args.join(" ")}: ${r.stderr}`);
};
let n = 0;
const input = (command, session = "bench") =>
  JSON.stringify({
    session_id: session,
    cwd: project,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: `toolu_${++n}`,
  });

function hook(stdin, flags = [], entry = HOOK) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const child = spawn("node", [entry, ...flags], { env, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.on("close", () => resolve({ ms: Number(process.hrtime.bigint() - started) / 1e6, out }));
    child.stdin.end(stdin);
  });
}

const pct = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))];
const rows = [];
function report(name, times, note = "") {
  const s = [...times].sort((a, b) => a - b);
  rows.push(
    `| ${name} | ${Math.round(pct(s, 50))} | ${Math.round(pct(s, 95))} | ${Math.round(s[s.length - 1])} | ${times.length} | ${note} |`
  );
}

/** Time `RUNS` sequential hook runs; `prepare(i)` runs before each and is not timed */
async function measure(name, flags, command, expect, prepare) {
  const times = [];
  let wrong = 0;
  for (let i = 0; i < RUNS; i++) {
    const stdin = prepare ? await prepare(i) : input(command(i));
    const r = await hook(stdin, flags);
    times.push(r.ms);
    const got = r.out === "" ? "pass" : JSON.parse(r.out).hookSpecificOutput.permissionDecision;
    if (got !== expect) wrong++;
  }
  report(name, times, wrong ? `${wrong} runs did not ${expect}` : "");
}

try {
  const enforce = await import(pathToFileURL(join(dist, "lib", "gate-enforce.js")).href);
  cli(["init"]);
  // Warm the file cache and the day's tally
  await hook(input("ls"));

  const BASELINE = process.env.AWP_GATE_BASELINE_HOOK;
  for (const [name, command] of [
    ["call in no class", "ls -la"],
    ["risky call (recorded)", "git push origin main"],
  ]) {
    const ours = [];
    const theirs = [];
    for (let i = 0; i < RUNS; i++) {
      if (BASELINE) theirs.push((await hook(input(command), [], BASELINE)).ms);
      ours.push((await hook(input(command))).ms);
    }
    if (BASELINE) report(`baseline build: shadow hook, ${name}`, theirs);
    report(`shadow hook, ${name}`, ours);
  }
  await measure(
    "enforcing hook, nothing enforced, call in no class",
    ["--enforce"],
    () => "ls -la",
    "pass"
  );
  await measure(
    "enforcing hook, nothing enforced, risky call (recorded)",
    ["--enforce"],
    () => "git push origin main",
    "pass"
  );

  cli(["key", "init", "--passphrase-stdin"], `${passphrase}\n`);
  cli(["mode", "push-merge-main", "enforce", "--passphrase-stdin"], `${passphrase}\n`);
  cli(["mode", "cloud-prod", "enforce", "--passphrase-stdin"], `${passphrase}\n`);
  const key = (
    await import(
      pathToFileURL(join(root, "packages", "awp-utils", "dist", "gate-approval.js")).href
    )
  ).unlockApproverKey(fleet, passphrase);

  await measure("enforce on, call in no class", ["--enforce"], () => "ls -la", "pass");
  await measure(
    "enforce on, class in shadow (recorded)",
    ["--enforce"],
    () => "npm publish",
    "pass"
  );
  await measure("enforce: allowed by policy", ["--enforce"], () => "aws s3 ls", "pass");
  await measure(
    "enforce: tamper attempt denied",
    ["--enforce"],
    () => "awp gate approve gate-00000000",
    "deny"
  );
  await measure(
    "enforce: blocked, approval request created",
    ["--enforce"],
    (i) => `git push origin main --push-option=run${i}`,
    "deny"
  );
  await measure(
    "enforce: blocked, request already pending",
    ["--enforce"],
    () => "git push origin main --push-option=run0",
    "deny"
  );
  await measure(
    "enforce: approved call passes and uses the approval up",
    ["--enforce"],
    null,
    "pass",
    async (i) => {
      const command = `git push origin main --push-option=use${i}`;
      const blocked = await hook(input(command), ["--enforce"]);
      const id = /Approval (gate-[0-9a-f]{8})/.exec(blocked.out)[1];
      await enforce.decideGateApproval(fleet, id, { status: "approved", key, decidedVia: "bench" });
      return input(command);
    }
  );
  {
    const blocked = await hook(input("git push origin main", "granted"), ["--enforce"]);
    const id = /Approval (gate-[0-9a-f]{8})/.exec(blocked.out)[1];
    await enforce.decideGateApproval(fleet, id, {
      status: "approved",
      scope: "session",
      minutes: 60,
      key,
      decidedVia: "bench",
    });
    const times = [];
    for (let i = 0; i < RUNS; i++)
      times.push((await hook(input("git push origin main", "granted"), ["--enforce"])).ms);
    report("enforce: passes on a session grant", times);
  }
  {
    // 25 sessions at once, 20 calls each: one risky and enforced in four
    const started = Date.now();
    const sessions = await Promise.all(
      Array.from({ length: 25 }, async (_, s) => {
        const times = [];
        for (let c = 0; c < 20; c++) {
          const command =
            c % 4 === 0
              ? `git push origin main --push-option=s${s}`
              : c % 4 === 2
                ? "aws s3 ls"
                : "ls -la";
          times.push((await hook(input(command, `burst-${s}`), ["--enforce"])).ms);
        }
        return times;
      })
    );
    report(
      "enforce: burst of 25 sessions x 20 calls",
      sessions.flat(),
      `${Date.now() - started} ms in all`
    );
  }
  const status = spawnSync("node", [join(dist, "index.js"), "gate", "status", "--json"], {
    env,
    encoding: "utf-8",
  });
  const s = JSON.parse(status.stdout);
  console.log(
    `node ${process.version}, ${RUNS} sequential runs per row; ms of wall time per hook process`
  );
  console.log("");
  console.log("| Path | p50 | p95 | max | runs | |");
  console.log("|---|---|---|---|---|---|");
  for (const row of rows) console.log(row);
  console.log("");
  console.log(
    `After the run: ${s.pendingApprovals.length} requests pending, fail-open ${s.enforcement.failOpen.total}, dropped ${s.dropped}, lost ${s.lost.total}, hook errors ${s.errors}.`
  );
  if (s.enforcement.failOpen.total > 0) console.log(`Last error: ${s.lastError}`);
} finally {
  rmSync(base, { recursive: true, force: true });
}
