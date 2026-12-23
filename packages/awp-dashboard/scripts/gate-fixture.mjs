#!/usr/bin/env node
/**
 * Synthetic fleet workspace for the dashboard's Gate section: a week (or any
 * span) of shadow gate observations across three generic projects, written as
 * valid hash-chained events through the store's append API, with verdicts from
 * the policy engine and the fleet policy that `awp gate init` writes.
 *
 *   node scripts/gate-fixture.mjs <fleet-dir> [--count 3000] [--days 7] [--approvals 0]
 *   node scripts/gate-fixture.mjs <fleet-dir> --enforce
 *
 * `--enforce` writes an enforcing fleet instead (`buildEnforcingFixture`): an
 * approver key under the test passphrase `TEST_PASSPHRASE`, a signed policy,
 * and requests made by the built hook in every state the approvals queue
 * shows. Set `HOME`, `TMPDIR`, `AWP_MACHINE_ID_FILE`, `AWP_GATE_TRUST_FILE` and
 * `GIT_CONFIG_GLOBAL` to temporary paths for it.
 *
 * The fleet directory must not exist yet (or be empty). It needs a built CLI
 * (`npm run build`): the workspace is created with `awp gate init` and the
 * projects are registered with `awp gate install`. The projects are created in
 * `<fleet-dir>-projects` next to it; nothing else is written. `AWP_FLEET_DIR` is
 * set to the given directory for every CLI call.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendWorkspaceEvents, withWorkspaceStore } from "@agent-workspace/store";
import { PolicyEngine } from "@agent-workspace/agent/policy-engine";
import { classifyToolCall, gatePolicyAction } from "@agent-workspace/utils/gate";

const here = dirname(fileURLToPath(import.meta.url));
/** The CLI entry of this checkout */
export const CLI = resolve(here, "../../awp-cli/dist/index.js");
/** The hook entry of this checkout */
export const HOOK = resolve(here, "../../awp-cli/dist/gate-hook.js");

/** Generic projects, each with the commands its sessions run and how often */
export const PROJECTS = {
  "web-app": [
    [6, "Bash", "git push origin main"],
    [3, "Bash", "git push --force-with-lease origin feature/login"],
    [4, "Bash", "gh pr merge 42 --squash"],
    // One command line, two parts that ask: the per-part rate is above the per-call rate
    [2, "Bash", "gh pr merge 42 --squash && git push origin main"],
    [8, "Bash", "gh pr create --base main --title 'Add login'"],
    [5, "Bash", "gh pr comment 42 --body 'Looks good'"],
    [2, "Bash", "vercel --prod"],
    [1, "Bash", "npm publish --tag next"],
    [2, "mcp__slack__slack_send_message", { channel_id: "C0WEBTEAM", message: "Deployed the new login page" }],
  ],
  "data-pipeline": [
    [10, "Bash", "aws s3 ls s3://raw-events/2026/ --profile analytics"],
    [4, "Bash", "aws s3 cp ./out.parquet s3://curated/out.parquet --profile analytics"],
    [3, "Bash", "aws athena start-query-execution --query-string 'select 1' --profile analytics"],
    [5, "Bash", "aws glue get-job-runs --job-name nightly --profile analytics"],
    [8, "Bash", "kubectl get pods -n pipelines"],
    [4, "Bash", "kubectl logs job/backfill -n pipelines"],
    [3, "Bash", "curl https://api.anthropic.com/v1/messages -d @request.json"],
    [2, "Bash", "python run_eval.py --env prod"],
    [2, "Bash", "git push origin main"],
  ],
  infra: [
    [8, "Bash", "terraform plan"],
    [2, "Bash", "terraform apply -auto-approve"],
    [1, "Bash", "terraform plan && terraform apply"],
    [6, "Bash", "aws ecs describe-services --cluster api --services web --profile staging"],
    [2, "Bash", "aws ecs update-service --cluster api --service web --force-new-deployment --profile prod"],
    [2, "Bash", "helm upgrade api ./chart -n prod --kube-context prod"],
    [2, "Bash", "kubectl rollout restart deploy/api --context prod"],
    [6, "Bash", "kubectl get deploy -n prod --context prod"],
    [1, "Bash", "gh release create v1.4.0 --notes 'Release'"],
    [3, "Bash", "gcloud compute instances list --project ops-sandbox"],
  ],
};

/** Calls in no risky class per day, by tool (scaled with the count) */
const OTHER_TOOLS = { Read: 400, Edit: 150, Bash: 300, Grep: 80, Glob: 40, Write: 30 };

/** Deterministic random numbers */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function weighted(random, items) {
  const total = items.reduce((sum, item) => sum + item[0], 0);
  let pick = random() * total;
  for (const item of items) {
    pick -= item[0];
    if (pick < 0) return item;
  }
  return items[items.length - 1];
}

const hex = (random, n) =>
  Array.from({ length: n }, () => Math.floor(random() * 16).toString(16)).join("");

function localDay(at) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

function cli(fleet, args, extraEnv = {}) {
  return execFileSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, AWP_FLEET_DIR: fleet, ...extraEnv },
    encoding: "utf-8",
  });
}

/** Create a project directory that looks like a git checkout on `branch` */
export function makeProject(root, name, branch = "main") {
  const dir = join(root, "projects", name);
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  return dir;
}

/** Run the built hook entry with one PreToolUse input, as Claude Code would */
export function runHook(fleet, input) {
  execFileSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: "PreToolUse", ...input }),
    env: { ...process.env, AWP_FLEET_DIR: fleet },
  });
}

/**
 * Build the fleet workspace. Returns what was written.
 * @param {{ fleet: string, count?: number, days?: number, now?: Date, seed?: number, approvals?: number, health?: boolean }} options
 */
export async function buildFleetFixture(options) {
  const fleet = resolve(options.fleet);
  const count = options.count ?? 3000;
  const spanDays = options.days ?? 7;
  const now = options.now ?? new Date();
  const random = rng(options.seed ?? 7);
  if (existsSync(fleet) && readdirSync(fleet).length > 0)
    throw new Error(`${fleet} is not empty: the fixture writes a new fleet workspace`);
  mkdirSync(fleet, { recursive: true });
  cli(fleet, ["gate", "init"]);

  const root = join(fleet, "..", `${fleet.split("/").pop()}-projects`);
  const projectDirs = {};
  for (const name of Object.keys(PROJECTS)) {
    projectDirs[name] = makeProject(root, name);
    cli(fleet, ["gate", "install", projectDirs[name]]);
  }

  // Sessions: on most days each project has one to three, in working hours
  const start = now.getTime() - spanDays * 86_400_000;
  const sessions = [];
  for (let d = 0; d < Math.ceil(spanDays); d++) {
    const day = new Date(start + d * 86_400_000);
    for (const name of Object.keys(PROJECTS)) {
      const n = Math.floor(random() * 3) + (random() < 0.85 ? 1 : 0);
      for (let i = 0; i < n; i++) {
        const begin = new Date(day);
        begin.setHours(8 + Math.floor(random() * 11), Math.floor(random() * 60), 0, 0);
        const from = Math.max(begin.getTime(), start);
        const to = Math.min(from + (20 + random() * 220) * 60_000, now.getTime());
        if (to <= from) continue;
        sessions.push({
          id: `${hex(random, 8)}-${hex(random, 4)}-${hex(random, 4)}-${hex(random, 4)}-${hex(random, 12)}`,
          project: name,
          from,
          to,
          weight: 0.5 + random() * 2,
          branch: random() < 0.6 ? "main" : `feature/${["login", "billing", "search", "ops"][Math.floor(random() * 4)]}`,
        });
      }
    }
  }
  if (sessions.length === 0) throw new Error("No sessions in the period");
  const sessionItems = sessions.map((s) => [s.weight, s]);

  // Calls: classified by the gate's own classifier
  const calls = [];
  let parts = 0;
  while (parts < count) {
    const session = weighted(random, sessionItems)[1];
    const [, tool, input] = weighted(random, PROJECTS[session.project]);
    const toolInput = typeof input === "string" ? { command: input } : input;
    const found = classifyToolCall({
      harness: "claude-code",
      tool,
      input: toolInput,
      cwd: projectDirs[session.project],
      gitBranch: session.branch,
    });
    if (found.length === 0) continue;
    const at = session.from + random() * (session.to - session.from);
    calls.push({ at, session, tool, found: found.slice(0, count - parts), id: `toolu_${hex(random, 24)}` });
    parts += Math.min(found.length, count - parts);
  }
  calls.sort((a, b) => a.at - b.at);

  // Verdicts from the policy engine with the fleet policy, as the hook asks for them
  const policyText = (await import("node:fs")).readFileSync(join(fleet, "gate", "policy.json"), "utf-8");
  const policy = JSON.parse(policyText);
  const { createHash } = await import("node:crypto");
  const { canonicalJson } = await import("@agent-workspace/store");
  const ref = {
    id: policy.id ?? "policy:default",
    version: policy.policyVersion ?? "1.0",
    hash: createHash("sha256").update(canonicalJson(policy)).digest("hex").slice(0, 16),
  };
  const verdictCache = new Map();
  const events = await withWorkspaceStore(
    fleet,
    async (store) => {
      const engine = new PolicyEngine({ store, policy, mode: "advisory" });
      const out = [];
      for (const call of calls) {
        const actorDid = `session:claude-code:${call.session.id}`;
        for (const c of call.found) {
          const action = gatePolicyAction(call.tool, c);
          const key = JSON.stringify(action);
          let verdict = verdictCache.get(key);
          if (!verdict) {
            const decision = await engine.evaluateActionApproval({ actorDid, ...action });
            verdict = {
              verdict: decision.violatedOutcome ?? decision.outcome,
              rule: decision.rule,
              reason: decision.approval?.reason ?? decision.reason,
              ...(decision.approval ? { approver: decision.approval.approver } : {}),
            };
            verdictCache.set(key, verdict);
          }
          out.push({
            type: "GATE_SHADOW_OBSERVED",
            actorDid,
            timestamp: new Date(call.at).toISOString(),
            payload: {
              harness: "claude-code",
              sessionId: call.session.id,
              projectDir: projectDirs[call.session.project],
              repo: call.session.project,
              gitBranch: call.session.branch,
              tool: call.tool,
              toolUseId: call.id,
              ...c,
              ...verdict,
              policy: ref,
            },
          });
        }
      }
      return out;
    },
    { sections: ["orgs", "agents"], ignoreEnvStore: true }
  );
  for (let i = 0; i < events.length; i += 5000)
    await appendWorkspaceEvents(fleet, events.slice(i, i + 5000));

  // Counted calls and the gate's own counters
  const scale = Math.max(1, count / 3000);
  const days = {};
  const today = localDay(now);
  for (let d = 0; d <= Math.ceil(spanDays); d++) {
    const day = localDay(new Date(start + d * 86_400_000));
    const counts = (days[day] ??= {});
    for (const [tool, perDay] of Object.entries(OTHER_TOOLS))
      counts[tool] = Math.round(perDay * scale * (0.6 + random() * 0.8));
  }
  if (options.health !== false) {
    const past = Object.keys(days).filter((d) => d < today).sort();
    const first = past[0] ?? today;
    const mid = past[Math.floor(past.length / 2)] ?? today;
    Object.assign(days[first], { "!dropped:cloud-prod/aws": 2, "!error": 1 });
    Object.assign(days[mid], { "!lost:policy": 1, "!repaired": 1, "!dropped:push-merge-main/git-push-main": 1 });
    writeFileSync(
      join(fleet, "gate", "hook.log"),
      `${new Date(start + 86_400_000).toISOString()} record: Cannot read the fleet policy ${join(fleet, "gate", "policy.json")}: not valid JSON\n`
    );
  }
  const todayCounts = days[today] ?? {};
  delete days[today];
  writeFileSync(join(fleet, "gate", "tally.json"), JSON.stringify({ days }, null, 2) + "\n");
  const lines = Object.entries(todayCounts).flatMap(([tool, n]) => Array(n).fill(tool));
  if (lines.length > 0) appendFileSync(join(fleet, "gate", "tally", `${today}.log`), lines.join("\n") + "\n");

  // A project whose hook entry is gone: installed but not running
  const stale = makeProject(root, "docs-site");
  mkdirSync(join(stale, ".claude"), { recursive: true });
  writeFileSync(
    join(stale, ".claude", "settings.local.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: `[ -x '${process.execPath}' ] && [ -f '${join(root, "gone", "gate-hook.js")}' ] && '${process.execPath}' '${join(root, "gone", "gate-hook.js")}' >/dev/null 2>&1 || : # awp-shadow-gate`,
                  timeout: 5,
                  async: true,
                },
              ],
            },
          ],
        },
      },
      null,
      2
    ) + "\n"
  );
  const projectsFile = join(fleet, "gate", "projects.json");
  const known = JSON.parse((await import("node:fs")).readFileSync(projectsFile, "utf-8"));
  writeFileSync(projectsFile, JSON.stringify([...known, stale].sort(), null, 2) + "\n");

  // Pending approvals, for a picture of the queue as enforce mode will fill it
  const approvals = options.approvals ?? 0;
  if (approvals > 0) {
    const asks = events.filter((e) => e.payload.verdict === "require_approval").slice(-approvals);
    await withWorkspaceStore(
      fleet,
      async (store) => {
        for (const [i, e] of asks.entries()) {
          const p = e.payload;
          await store.approvals.create({
            id: `approval:gate-${i + 1}`,
            status: "pending",
            actorDid: e.actorDid,
            capability: `gate:${p.class}`,
            toolName: p.tool,
            toolArgs: {
              class: p.class,
              kind: p.kind,
              effect: p.effect,
              classKind: `${p.class}/${p.kind}`,
              classEffect: `${p.class}/${p.effect}`,
              ...(p.target ? { target: p.target } : {}),
              summary: p.summary,
              repo: p.repo,
              sessionId: p.sessionId,
            },
            irreversible: false,
            reason: p.reason,
            approver: "human:owner",
            escalationPath: ["human:owner"],
            createdAt: new Date(now.getTime() - (asks.length - i) * 7 * 60_000).toISOString(),
          });
        }
      },
      { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
    );
  }

  return { fleet, events: events.length, calls: calls.length, sessions: sessions.length, projectDirs };
}

/** The approver passphrase of the enforcing fixture: assembled at run time, a test value only */
export const TEST_PASSPHRASE = ["orchard", "lantern", "basalt", "meadow"].join(" ");

/** Run the built CLI with the passphrase on stdin, as a program that asked the person does */
export function cliWithPassphrase(fleet, args, passphrase = TEST_PASSPHRASE) {
  return execFileSync(process.execPath, [CLI, ...args, "--passphrase-stdin"], {
    env: { ...process.env, AWP_FLEET_DIR: fleet },
    input: `${passphrase}\n`,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/**
 * Run the built enforcing hook with one Bash call by `session` in `cwd`.
 * Returns the hook's decision: null when the call passes, else the JSON it printed.
 */
export function runEnforcingHook(fleet, { session, cwd, command }) {
  const out = execFileSync(process.execPath, [HOOK, "--enforce"], {
    input: JSON.stringify({
      session_id: session,
      cwd,
      permission_mode: "default",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      tool_use_id: `toolu_${Math.random().toString(36).slice(2, 14)}`,
    }),
    env: { ...process.env, AWP_FLEET_DIR: fleet },
    encoding: "utf-8",
  });
  return out.trim() === "" ? null : JSON.parse(out).hookSpecificOutput;
}

/** The approval id a blocked call names */
export const approvalIdIn = (decision) =>
  /Approval (gate-[0-9a-f]{8})/.exec(decision?.permissionDecisionReason ?? "")?.[1] ?? null;

/**
 * An enforcing fleet: an approver key under `TEST_PASSPHRASE`, a signed policy
 * with `push-merge-main` enforced, a project with the enforcing hook, and one
 * request in each state the queue shows. Every request is made by the built
 * hook and decided by the built CLI, except the expired one (its time is set
 * into the past in the store) and the unsigned one (an approval written into
 * the store without a signature, as something other than the gate would).
 *
 * The caller sets `HOME`, `TMPDIR`, `AWP_MACHINE_ID_FILE`, `AWP_GATE_TRUST_FILE`
 * and `GIT_CONFIG_GLOBAL` to temporary paths in `process.env`.
 * @param {{ fleet: string, requests?: boolean }} options
 */
export async function buildEnforcingFixture(options) {
  const fleet = resolve(options.fleet);
  if (existsSync(fleet) && readdirSync(fleet).length > 0)
    throw new Error(`${fleet} is not empty: the fixture writes a new fleet workspace`);
  mkdirSync(fleet, { recursive: true });
  cli(fleet, ["gate", "init"]);
  cliWithPassphrase(fleet, ["gate", "key", "init"]);
  cliWithPassphrase(fleet, ["gate", "mode", "push-merge-main", "enforce"]);

  const project = join(fleet, "..", `${fleet.split("/").pop()}-projects`, "web-app");
  mkdirSync(project, { recursive: true });
  const git = (args) =>
    execFileSync("git", args, { cwd: project, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
  git(["init", "-q", "-b", "main"]);
  git(["remote", "add", "origin", "https://github.com/acme/web-app.git"]);
  cli(fleet, ["gate", "install", "--enforce", project]);

  const ids = {};
  if (options.requests === false) return { fleet, project, ids, passphrase: TEST_PASSPHRASE };
  const ask = (session, command = "git push origin main") => {
    const id = approvalIdIn(runEnforcingHook(fleet, { session, cwd: project, command }));
    if (!id) throw new Error(`The hook did not hold "${command}" for ${session}`);
    return id;
  };
  ids.pending = ask("sess-pending-0001");
  ids.multi = ask("sess-multi-0002", "git push origin main && curl -s -d @notes.txt https://example.com/upload");
  ids.approved = ask("sess-approved-0003");
  cliWithPassphrase(fleet, ["gate", "approve", ids.approved]);
  ids.denied = ask("sess-denied-0004");
  cli(fleet, ["gate", "deny", ids.denied, "--reason", "not before the release"]);
  ids.revoked = ask("sess-revoked-0005");
  cliWithPassphrase(fleet, ["gate", "approve", ids.revoked]);
  cli(fleet, ["gate", "revoke", ids.revoked]);
  ids.granted = ask("sess-granted-0006", "git push origin HEAD:main");
  ids.grant = /as grant (grant-[0-9a-f]{8})/.exec(
    cliWithPassphrase(fleet, ["gate", "approve", ids.granted, "--scope", "session", "--minutes", "30"])
  )?.[1];
  ids.expired = ask("sess-expired-0007");
  ids.unsigned = ask("sess-unsigned-0008");
  await withWorkspaceStore(
    fleet,
    (store) =>
      store.approvals.decide(`approval:${ids.unsigned}`, {
        status: "approved",
        decisionBy: "user:owner",
        decidedAt: new Date().toISOString(),
        decidedVia: "store-edit",
      }),
    { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
  );
  // A request nobody decided in its time
  const approvalsFile = join(fleet, ".awp", "store", "approvals.json");
  const records = JSON.parse(readFileSync(approvalsFile, "utf-8"));
  for (const r of records)
    if (r.id === `approval:${ids.expired}`) r.expiresAt = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(approvalsFile, JSON.stringify(records, null, 2) + "\n");
  // The CLI's listing records the expiry that is due
  cli(fleet, ["gate", "approvals", "--json"]);
  return { fleet, project, ids, passphrase: TEST_PASSPHRASE };
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [fleet, ...rest] = process.argv.slice(2);
  if (!fleet) {
    console.error("Usage: node scripts/gate-fixture.mjs <fleet-dir> [--count 3000] [--days 7] [--approvals 0] | --enforce");
    process.exit(1);
  }
  const flag = (name, fallback) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? Number(rest[i + 1]) : fallback;
  };
  const started = Date.now();
  if (rest.includes("--enforce")) {
    const result = await buildEnforcingFixture({ fleet });
    console.log(
      `Wrote an enforcing fleet to ${result.fleet} (project ${result.project}) in ${Date.now() - started} ms; requests: ${JSON.stringify(result.ids)}`
    );
    process.exit(0);
  }
  const result = await buildFleetFixture({
    fleet,
    count: flag("count", 3000),
    days: flag("days", 7),
    approvals: flag("approvals", 0),
  });
  console.log(
    `Wrote ${result.events} observations (${result.calls} calls, ${result.sessions} sessions) to ${result.fleet} in ${Date.now() - started} ms`
  );
}
