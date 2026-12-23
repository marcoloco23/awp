import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { mkdir, rm, realpath, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { parseDocument, withFileLock } from "@agent-workspace/utils";
import { runCli, CLI_PATH, type CliResult } from "./helpers/cli.js";

/**
 * Many agent sessions write to one workspace at once. Each test starts real `awp` processes
 * together against one workspace and checks the files they leave: a write that exited 0 must be
 * there, and a write that could not be made must have failed loudly.
 */

/** Processes started together in one test */
const N = 12;
const TIMEOUT = 60_000;
const DID = "did:awp:concurrent";

let WS: string;

beforeAll(() => {
  if (!existsSync(CLI_PATH)) {
    throw new Error(
      `CLI not built at ${CLI_PATH}. Run \`npm run build --workspace=@agent-workspace/cli\` first.`
    );
  }
});

beforeEach(async () => {
  const base = await realpath(tmpdir());
  WS = join(base, `awp-concurrency-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(WS, { recursive: true });
  await ok(["init", "."]);
});

afterEach(async () => {
  await rm(WS, { recursive: true, force: true });
});

/** Run one command that has to succeed (test setup). */
async function ok(args: string[]): Promise<CliResult> {
  const r = await runCli(args, WS);
  if (r.code !== 0) throw new Error(`awp ${args.join(" ")} failed: ${r.stderr}${r.stdout}`);
  return r;
}

/** Start all commands at once; a command that did not exit 0 has to say why. */
async function race(commands: string[][]): Promise<CliResult[]> {
  const results = await Promise.all(commands.map((args) => runCli(args, WS)));
  for (const r of results) {
    if (r.code !== 0) expect(r.stderr.trim()).not.toBe("");
  }
  return results;
}

/** Indexes of the commands that exited 0. */
function succeeded(results: CliResult[]): number[] {
  return results.flatMap((r, i) => (r.code === 0 ? [i] : []));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function frontmatter(relPath: string): Promise<Record<string, any>> {
  return parseDocument(await readFile(join(WS, relPath), "utf-8")).data;
}

const indexes = Array.from({ length: N }, (_, i) => i);

describe("CLI across processes — updates to one file", () => {
  it(
    "artifact commit keeps every commit that exited 0",
    async () => {
      await ok(["artifact", "create", "notes"]);
      const results = await race(
        indexes.map((i) => ["artifact", "commit", "notes", "-m", `msg-${i}`])
      );

      const done = succeeded(results);
      const fm = await frontmatter("artifacts/notes.md");
      const messages = fm.provenance.map((p: { message?: string }) => p.message);
      expect(done.length).toBeGreaterThan(0);
      for (const i of done) expect(messages).toContain(`msg-${i}`);
      expect(fm.provenance).toHaveLength(1 + done.length);
      expect(fm.version).toBe(1 + done.length);
    },
    TIMEOUT
  );

  it(
    "org member add keeps every member whose command exited 0",
    async () => {
      await ok(["org", "create", "crew"]);
      const results = await race(
        indexes.map((i) => ["org", "member", "add", "crew", `did:awp:m-${i}`])
      );

      const done = succeeded(results);
      const fm = await frontmatter("organizations/crew.md");
      const dids = fm.members.map((m: { did: string }) => m.did);
      expect(done.length).toBeGreaterThan(0);
      expect([...dids].sort()).toEqual(done.map((i) => `did:awp:m-${i}`).sort());
    },
    TIMEOUT
  );

  it(
    "swarm role add keeps every role whose command exited 0",
    async () => {
      await ok(["swarm", "create", "hive", "-g", "goal"]);
      const results = await race(indexes.map((i) => ["swarm", "role", "add", "hive", `role-${i}`]));

      const done = succeeded(results);
      const fm = await frontmatter("swarms/hive.md");
      const roles = fm.roles.map((r: { name: string }) => r.name);
      expect(done.length).toBeGreaterThan(0);
      expect([...roles].sort()).toEqual(done.map((i) => `role-${i}`).sort());
    },
    TIMEOUT
  );

  it(
    "org create lists every child it created under the parent",
    async () => {
      await ok(["org", "create", "top", "--kind", "org"]);
      const results = await race(
        indexes.map((i) => ["org", "create", `team-${i}`, "--parent", "top"])
      );

      const done = succeeded(results);
      expect(done.length).toBeGreaterThan(0);
      expect([...(await frontmatter("organizations/top.md")).children].sort()).toEqual(
        done.map((i) => `org:team-${i}`).sort()
      );
    },
    TIMEOUT
  );

  it(
    "task update keeps both fields of a task and the project's counts",
    async () => {
      const tasks = Array.from({ length: N / 2 }, (_, i) => `t-${i}`);
      await ok(["project", "create", "p"]);
      for (const t of tasks) await ok(["task", "create", "p", t]);

      const commands = tasks.flatMap((t) => [
        ["task", "update", "p", t, "--status", "completed"],
        ["task", "update", "p", t, "--assignee", `${DID}-${t}`],
      ]);
      const results = await race(commands);

      let completed = 0;
      for (const [k, t] of tasks.entries()) {
        const fm = await frontmatter(`projects/p/tasks/${t}.md`);
        if (results[2 * k].code === 0) expect(fm.status).toBe("completed");
        if (results[2 * k + 1].code === 0) expect(fm.assignee).toBe(`${DID}-${t}`);
        if (fm.status === "completed") completed++;
      }
      expect(succeeded(results).length).toBeGreaterThan(0);
      const project = await frontmatter("projects/p.md");
      expect(project.taskCount).toBe(tasks.length);
      expect(project.completedCount).toBe(completed);
    },
    TIMEOUT
  );

  it(
    "task create counts every task it created in the project",
    async () => {
      await ok(["project", "create", "p"]);
      const results = await race(indexes.map((i) => ["task", "create", "p", `t-${i}`]));

      const done = succeeded(results);
      const files = (await readdir(join(WS, "projects", "p", "tasks"))).sort();
      expect(done.length).toBeGreaterThan(0);
      expect(files).toEqual(done.map((i) => `t-${i}.md`).sort());
      expect((await frontmatter("projects/p.md")).taskCount).toBe(done.length);
    },
    TIMEOUT
  );
});

describe("CLI across processes — one winner", () => {
  it(
    "contract evaluate evaluates a contract once and signals once",
    async () => {
      await ok([
        "reputation",
        "signal",
        "bot",
        "--dimension",
        "reliability",
        "--score",
        "0.5",
        "--agent-did",
        DID,
        "--agent-name",
        "Bot",
      ]);
      await ok([
        "contract",
        "create",
        "job",
        "--delegate",
        DID,
        "--delegate-slug",
        "bot",
        "--description",
        "x",
      ]);
      const results = await race(
        indexes.map(() => [
          "contract",
          "evaluate",
          "job",
          "--completeness",
          "1",
          "--accuracy",
          "1",
          "--clarity",
          "1",
          "--timeliness",
          "1",
        ])
      );

      expect(succeeded(results)).toHaveLength(1);
      expect((await frontmatter("contracts/job.md")).status).toBe("evaluated");
      const profile = await frontmatter("reputation/bot.md");
      expect(profile.signals).toHaveLength(2);
      expect(profile.dimensions.reliability.sampleSize).toBe(2);
    },
    TIMEOUT
  );

  it(
    "swarm recruit --auto fills a seat once",
    async () => {
      await ok([
        "reputation",
        "signal",
        "bot",
        "--dimension",
        "reliability",
        "--score",
        "0.9",
        "--agent-did",
        DID,
        "--agent-name",
        "Bot",
      ]);
      await ok(["swarm", "create", "hive", "-g", "goal"]);
      await ok(["swarm", "role", "add", "hive", "dev"]);
      const results = await race(indexes.map(() => ["swarm", "recruit", "hive", "--auto"]));

      expect(results.filter((r) => r.stdout.includes("Assigned to dev"))).toHaveLength(1);
      const fm = await frontmatter("swarms/hive.md");
      expect(fm.roles[0].assigned).toEqual([DID]);
      expect(fm.status).toBe("active");
    },
    TIMEOUT
  );

  it(
    "swarm recruit --auto judges candidates by the profiles it finds once it holds the lock",
    async () => {
      await ok([
        "reputation",
        "signal",
        "bot",
        "--dimension",
        "reliability",
        "--score",
        "0.9",
        "--agent-did",
        DID,
        "--agent-name",
        "Bot",
      ]);
      await ok(["swarm", "create", "hive", "-g", "goal"]);
      await ok(["swarm", "role", "add", "hive", "dev", "--min-reputation", "reliability:0.8"]);

      // Hold the workspace lock as another writer would, start the recruit so that it waits,
      // and let the candidate's score drop below the role's minimum before the lock is free.
      let recruit!: Promise<CliResult>;
      await withFileLock(join(WS, ".awp", "store.sync"), async () => {
        recruit = runCli(["swarm", "recruit", "hive", "--auto"], WS);
        await new Promise((r) => setTimeout(r, 4000));
        const profilePath = join(WS, "reputation", "bot.md");
        const raw = await readFile(profilePath, "utf-8");
        expect(raw).toContain("score: 0.9");
        await writeFile(profilePath, raw.replaceAll("score: 0.9", "score: 0.1"));
      });

      const r = await recruit;
      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain("Assigned to dev");
      expect((await frontmatter("swarms/hive.md")).roles[0].assigned).toEqual([]);
    },
    TIMEOUT
  );

  it(
    "contract create creates one slug once",
    async () => {
      const results = await race(
        indexes.map((i) => [
          "contract",
          "create",
          "same",
          "--delegate",
          DID,
          "--delegate-slug",
          "bot",
          "--description",
          `text-${i}`,
        ])
      );

      const done = succeeded(results);
      expect(done).toHaveLength(1);
      expect((await frontmatter("contracts/same.md")).task.description).toBe(`text-${done[0]}`);
    },
    TIMEOUT
  );

  it(
    "task create creates one slug once",
    async () => {
      await ok(["project", "create", "p"]);
      const results = await race(
        indexes.map((i) => ["task", "create", "p", "same", "--title", `title-${i}`])
      );

      const done = succeeded(results);
      expect(done).toHaveLength(1);
      expect((await frontmatter("projects/p/tasks/same.md")).title).toBe(`title-${done[0]}`);
      expect((await frontmatter("projects/p.md")).taskCount).toBe(1);
    },
    TIMEOUT
  );

  it(
    "project create creates one slug once",
    async () => {
      const results = await race(
        indexes.map((i) => ["project", "create", "same", "--title", `title-${i}`])
      );

      const done = succeeded(results);
      expect(done).toHaveLength(1);
      expect((await frontmatter("projects/same.md")).title).toBe(`title-${done[0]}`);
    },
    TIMEOUT
  );

  it(
    "artifact create creates one slug once",
    async () => {
      const results = await race(
        indexes.map((i) => ["artifact", "create", "same", "--title", `title-${i}`])
      );

      const done = succeeded(results);
      expect(done).toHaveLength(1);
      expect((await frontmatter("artifacts/same.md")).title).toBe(`title-${done[0]}`);
    },
    TIMEOUT
  );
});
