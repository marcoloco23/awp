import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PolicyEngine } from "@agent-workspace/agent";
import {
  appendWorkspaceEvents,
  verifyEventChain,
  withWorkspaceStore,
  type EventRecord,
} from "@agent-workspace/store";
import { withStoreLock } from "@agent-workspace/utils";
import { afterEach, beforeAll, expect, it } from "vitest";
import { CLI_PATH, runCli } from "./helpers/cli.js";

/**
 * Approval decisions on the fleet workspace while gate hooks record observations
 * in separate processes. A decision appends to the event log, which it never
 * rewrites, and holds the store lock briefly however long the log is, so no
 * observation waits past the hook's lock budget (`GATE_LOCK_BUDGET_MS`, 800 ms)
 * because of it. Both are measured directly; counting dropped observations alone
 * depends on how busy the machine is.
 */

const HOOK_PATH = join(dirname(CLI_PATH), "gate-hook.js");
/** Events in the log before the test starts: long enough that loading it takes longer than the hook waits */
const LOG_EVENTS = Number(process.env.AWP_GATE_TEST_LOG_EVENTS ?? 20_000);
const OBSERVATIONS = Number(process.env.AWP_GATE_TEST_OBSERVATIONS ?? 36);
const AT_ONCE = 6;
const DECISIONS = Number(process.env.AWP_GATE_TEST_DECISIONS ?? 5);
/** Longest a decision may hold the store lock: well under the hook's 800 ms wait */
const MAX_HOLD_MS = 250;

let base: string | undefined;

beforeAll(() => {
  if (!existsSync(HOOK_PATH)) {
    throw new Error(
      `CLI not built at ${HOOK_PATH}. Run \`npm run build --workspace=@agent-workspace/cli\` first.`
    );
  }
});

afterEach(async () => {
  if (base) await rm(base, { recursive: true, force: true });
  base = undefined;
});

function runHook(input: string, env: Record<string, string>): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn("node", [HOOK_PATH], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin.on("error", () => undefined);
    child.on("close", () => resolve());
    child.stdin.end(input);
  });
}

it(`records each of ${OBSERVATIONS} observations once while ${DECISIONS} decisions are made on a log of ${LOG_EVENTS} events`, async () => {
  base = await mkdtemp(join(await realpath(tmpdir()), "awp-gate-decisions-"));
  const fleet = join(base, "fleet");
  const project = join(base, "project");
  const env = {
    AWP_FLEET_DIR: fleet,
    HOME: join(base, "home"),
    TMPDIR: join(base, "tmp"),
  };
  for (const dir of [join(project, ".git"), env.HOME, env.TMPDIR])
    await mkdir(dir, { recursive: true });
  await writeFile(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  const init = await runCli(["gate", "init"], base, env);
  expect(init.code, init.stderr).toBe(0);

  const ids = Array.from({ length: DECISIONS }, (_, i) => `approval:waiting-${i}`);
  await withWorkspaceStore(
    fleet,
    async (store) => {
      for (const id of ids) {
        await store.approvals.create({
          id,
          status: "pending",
          actorDid: "did:awp:worker",
          capability: "deploy",
          toolName: "deploy",
          toolArgs: {},
          irreversible: false,
          approver: "user:owner",
          escalationPath: ["user:owner"],
          createdAt: new Date().toISOString(),
        });
      }
    },
    { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
  );
  const payload = {
    tool: "Bash",
    class: "push-merge-main",
    summary: "git push origin main".padEnd(200, "."),
  };
  for (let done = 0; done < LOG_EVENTS; done += 5000) {
    const n = Math.min(5000, LOG_EVENTS - done);
    await appendWorkspaceEvents(
      fleet,
      Array.from({ length: n }, () => ({
        type: "EARLIER_EVENT",
        actorDid: "did:awp:earlier",
        payload,
      }))
    );
  }

  const input = (i: number): string =>
    JSON.stringify({
      session_id: `session-${i % AT_ONCE}`,
      cwd: project,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push origin main" },
      tool_use_id: `toolu_${i}`,
    });
  const logPath = join(fleet, ".awp", "store", "events.jsonl");
  const logBefore = await readFile(logPath);
  const { ino } = await stat(logPath);

  let next = 0;
  const hooks = Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      while (next < OBSERVATIONS) await runHook(input(next++), env);
    })
  );
  // Decided the way the dashboard decides: a store session on the fleet workspace.
  // The session re-enters the lock taken here, so the time inside is the time it holds it.
  const held: number[] = [];
  const decisions = (async () => {
    for (const id of ids) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await withStoreLock(fleet, async () => {
        const started = performance.now();
        await withWorkspaceStore(
          fleet,
          (store) =>
            new PolicyEngine({ store }).decideApproval(id, {
              status: "approved",
              decisionBy: "user:owner",
              decidedVia: "dashboard",
            }),
          { mutate: true, sections: ["approvals", "events"], ignoreEnvStore: true }
        );
        held.push(performance.now() - started);
      });
    }
  })();
  await Promise.all([hooks, decisions]);

  // The log was appended to, never written again
  expect((await stat(logPath)).ino).toBe(ino);
  expect((await readFile(logPath)).subarray(0, logBefore.length).equals(logBefore)).toBe(true);
  expect(held).toHaveLength(DECISIONS);
  expect(
    Math.max(...held),
    `lock held for ${held.map((ms) => Math.round(ms)).join(", ")} ms`
  ).toBeLessThan(MAX_HOLD_MS);

  const tallyDir = join(fleet, "gate", "tally");
  const tallied: string[] = [];
  for (const name of await readdir(tallyDir)) {
    tallied.push(...(await readFile(join(tallyDir, name), "utf-8")).split("\n").filter(Boolean));
  }
  const hookLog = await readFile(join(fleet, "gate", "hook.log"), "utf-8").catch(() => "");
  expect(
    tallied.filter((line) => line.startsWith("!")),
    hookLog
  ).toEqual([]);

  const events = (await readFile(join(fleet, ".awp", "store", "events.jsonl"), "utf-8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EventRecord);
  expect(verifyEventChain(events).valid).toBe(true);
  const observed = events
    .filter((e) => e.type === "GATE_SHADOW_OBSERVED")
    .map((e) => e.payload.toolUseId as string)
    .sort();
  expect(observed).toEqual(Array.from({ length: OBSERVATIONS }, (_, i) => `toolu_${i}`).sort());
  expect(events.filter((e) => e.type === "APPROVAL_DECIDED")).toHaveLength(DECISIONS);
  expect(events.filter((e) => e.type === "EARLIER_EVENT")).toHaveLength(LOG_EVENTS);
}, 120_000);
