import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { EventRecord } from "@agent-workspace/store";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLI_PATH, runCli, type CliResult } from "./helpers/cli.js";
import { localDay } from "./lib/gate-fast.js";

/**
 * `awp gate install`, `uninstall` and `status` on a repository with linked
 * worktrees, and the hook run from a worktree. Every test makes its own git
 * repository under a temporary directory and its own home directory.
 */

const HOOK_PATH = join(dirname(CLI_PATH), "gate-hook.js");

let BASE: string;
let FLEET: string;
let HOME: string;
let MAIN: string;
let env: Record<string, string>;

const settingsOf = (dir: string): string => join(dir, ".claude", "settings.local.json");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function gate(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return runCli(["gate", ...args], BASE, { ...env, ...extraEnv });
}

async function status(): Promise<Record<string, unknown>> {
  const r = await gate(["status", "--json"]);
  expect(r.code, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file, "utf-8")) as Record<string, unknown>;
}

/** The gate's PreToolUse handler in a settings file */
async function gateHandler(file: string): Promise<Record<string, unknown> | undefined> {
  const settings = (await readJson(file).catch(() => ({}))) as {
    hooks?: { PreToolUse?: { hooks: Record<string, unknown>[] }[] };
  };
  for (const group of settings.hooks?.PreToolUse ?? [])
    for (const h of group.hooks) if (String(h.command).includes("# awp-shadow-gate")) return h;
  return undefined;
}

function run(
  program: string,
  args: string[],
  options: { cwd: string; stdin: string; env?: Record<string, string> }
): Promise<CliResult & { ms: number }> {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const child = spawn(program, args, {
      cwd: options.cwd,
      env: { ...process.env, ...env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    child.stdin.on("error", () => undefined);
    child.on("close", (code) =>
      resolve({
        code: code ?? -1,
        stdout,
        stderr,
        ms: Number(process.hrtime.bigint() - started) / 1e6,
      })
    );
    child.stdin.end(options.stdin);
  });
}

function preToolUse(cwd: string, tool: string, toolInput: unknown, id = "toolu_01WT"): string {
  return JSON.stringify({
    session_id: "wt-session",
    transcript_path: "/home/user/.claude/projects/acme/wt.jsonl",
    cwd,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: toolInput,
    tool_use_id: id,
  });
}

async function tallyLines(): Promise<string[]> {
  const text = await readFile(
    join(FLEET, "gate", "tally", `${localDay(new Date())}.log`),
    "utf-8"
  ).catch(() => "");
  return text.split("\n").filter(Boolean);
}

async function events(): Promise<EventRecord[]> {
  const text = await readFile(join(FLEET, ".awp", "store", "events.jsonl"), "utf-8").catch(
    () => ""
  );
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EventRecord)
    .filter((e) => e.type === "GATE_SHADOW_OBSERVED");
}

beforeAll(() => {
  if (!existsSync(HOOK_PATH))
    throw new Error(`CLI not built at ${HOOK_PATH}. Run \`npm run build\` first.`);
});

beforeEach(async () => {
  BASE = join(
    await realpath(tmpdir()),
    `awp-gate-wt-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  FLEET = join(BASE, "fleet");
  HOME = join(BASE, "home");
  MAIN = join(BASE, "acme-webapp");
  await mkdir(HOME, { recursive: true });
  await mkdir(join(BASE, "tmp"), { recursive: true });
  env = {
    HOME,
    TMPDIR: join(BASE, "tmp"),
    AWP_FLEET_DIR: FLEET,
    AWP_MACHINE_ID_FILE: join(BASE, "machine-id"),
    AWP_GATE_TRUST_FILE: join(BASE, "no-trust.json"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    // The session's start directory of an outer Claude Code session must not leak in
    CLAUDE_PROJECT_DIR: "",
  };
  await mkdir(MAIN, { recursive: true });
  git(MAIN, "init", "-q", "-b", "main");
  git(MAIN, "commit", "-q", "--allow-empty", "-m", "start");
});

afterEach(async () => {
  await rm(BASE, { recursive: true, force: true });
});

describe("install and uninstall cover the worktrees of the repository", () => {
  // Four spaces and no line end at the end: kept as they are (see "awp gate install" in docs/GATE.md)
  const original = JSON.stringify({ permissions: { allow: ["Bash(make:*)"] } }, null, 4);

  it("writes every worktree, skips a missing one, and uninstall leaves every file as it was", async () => {
    const alpha = join(MAIN, ".claude", "worktrees", "alpha");
    const beta = join(BASE, "acme-webapp-beta");
    const gone = join(BASE, "acme-webapp-gone");
    git(MAIN, "worktree", "add", "-q", alpha, "-b", "alpha");
    git(MAIN, "worktree", "add", "-q", beta, "-b", "beta");
    git(MAIN, "worktree", "add", "-q", gone, "-b", "gone");
    await rm(gone, { recursive: true, force: true });
    await mkdir(join(beta, ".claude"), { recursive: true });
    await writeFile(settingsOf(beta), original);

    const printed = await gate(["install", MAIN, "--print"]);
    expect(printed.code, printed.stderr).toBe(0);
    for (const dir of [MAIN, alpha, beta]) expect(printed.stdout).toContain(`# ${settingsOf(dir)}`);
    expect(existsSync(settingsOf(MAIN))).toBe(false);
    expect(existsSync(settingsOf(alpha))).toBe(false);
    expect(await readFile(settingsOf(beta), "utf-8")).toBe(original);

    const r = await gate(["install", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    for (const dir of [MAIN, alpha, beta]) {
      expect(r.stdout).toContain(settingsOf(dir));
      expect(await gateHandler(settingsOf(dir))).toMatchObject({ async: true });
    }
    expect(r.stdout).toMatch(new RegExp(`Skipped .*${gone}.*missing`));
    expect(existsSync(gone)).toBe(false);
    expect((await readJson(settingsOf(beta))).permissions).toEqual({ allow: ["Bash(make:*)"] });
    expect(await readFile(settingsOf(beta), "utf-8")).toMatch(/^\{\n {4}"permissions"/);

    const texts = await Promise.all(
      [MAIN, alpha, beta].map((d) => readFile(settingsOf(d), "utf-8"))
    );
    const again = await gate(["install", MAIN]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain("already installed");
    expect(
      await Promise.all([MAIN, alpha, beta].map((d) => readFile(settingsOf(d), "utf-8")))
    ).toEqual(texts);

    const strict = await gate(["install", MAIN, "--enforce", "--strict"]);
    expect(strict.code, strict.stderr).toBe(0);
    for (const dir of [MAIN, alpha, beta])
      expect(await gateHandler(settingsOf(dir))).toMatchObject({ onFailure: "block" });

    const removed = await gate(["uninstall", MAIN]);
    expect(removed.code, removed.stderr).toBe(0);
    expect(await readFile(settingsOf(beta), "utf-8")).toBe(original);
    for (const dir of [MAIN, alpha]) expect(await gateHandler(settingsOf(dir))).toBeUndefined();
  });

  it("installed from a worktree, covers the main checkout too and records the main checkout", async () => {
    expect((await gate(["init"])).code).toBe(0);
    const beta = join(BASE, "acme-webapp-beta");
    git(MAIN, "worktree", "add", "-q", beta, "-b", "beta");
    const r = await gate(["install", beta]);
    expect(r.code, r.stderr).toBe(0);
    expect(await gateHandler(settingsOf(MAIN))).toBeDefined();
    expect(await gateHandler(settingsOf(beta))).toBeDefined();
    expect(await readJson(join(FLEET, "gate", "projects.json"))).toEqual([MAIN]);
  });

  it("handles a subdirectory of the repository in each worktree", async () => {
    await mkdir(join(MAIN, "packages", "api"), { recursive: true });
    await writeFile(join(MAIN, "packages", "api", "README"), "api\n");
    git(MAIN, "add", ".");
    git(MAIN, "commit", "-q", "-m", "api");
    const beta = join(BASE, "acme-webapp-beta");
    git(MAIN, "worktree", "add", "-q", beta, "-b", "beta");
    expect((await gate(["install", join(MAIN, "packages", "api")])).code).toBe(0);
    expect(await gateHandler(settingsOf(join(beta, "packages", "api")))).toBeDefined();
    expect(existsSync(settingsOf(beta))).toBe(false);
  });

  it("without git on the PATH, writes the directory it was given and nothing else, as before", async () => {
    const beta = join(BASE, "acme-webapp-beta");
    git(MAIN, "worktree", "add", "-q", beta, "-b", "beta");
    const bin = join(BASE, "bin");
    await mkdir(bin);
    await symlink(process.execPath, join(bin, "node"));
    const r = await gate(["install", MAIN], { PATH: bin });
    expect(r.code, r.stderr).toBe(0);
    expect(await gateHandler(settingsOf(MAIN))).toBeDefined();
    expect(existsSync(settingsOf(beta))).toBe(false);
    expect(existsSync(join(MAIN, ".git", "hooks", "post-checkout"))).toBe(false);
  });
});

describe("worktrees created after the install", () => {
  it("get the hook entry from a git post-checkout hook, which uninstall removes", async () => {
    expect((await gate(["install", MAIN, "--enforce"])).code).toBe(0);
    const gamma = join(BASE, "acme-webapp-gamma");
    git(MAIN, "worktree", "add", "-q", gamma, "-b", "gamma");
    // The same text as an install into a directory without settings writes
    const ref = join(BASE, "not-a-repo");
    await mkdir(ref);
    expect((await gate(["install", ref, "--enforce"])).code).toBe(0);
    expect(await readFile(settingsOf(gamma), "utf-8")).toBe(
      await readFile(settingsOf(ref), "utf-8")
    );
    expect(await gateHandler(settingsOf(gamma))).toMatchObject({ timeout: 60 });
    // An ordinary checkout of a branch is left alone
    git(MAIN, "checkout", "-q", "-b", "other");
    expect(git(MAIN, "status", "--porcelain")).not.toContain("settings");

    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(existsSync(join(MAIN, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(existsSync(join(MAIN, ".git", "hooks", "awp-gate-worktree"))).toBe(false);
    const delta = join(BASE, "acme-webapp-delta");
    git(MAIN, "worktree", "add", "-q", delta, "-b", "delta");
    expect(existsSync(settingsOf(delta))).toBe(false);
  });

  it("does not clobber a post-checkout hook of the repository, and says how to chain it", async () => {
    const hook = join(MAIN, ".git", "hooks", "post-checkout");
    const theirs = '#!/bin/sh\necho theirs >> "$GIT_DIR/../theirs.log" || :\n';
    await writeFile(hook, theirs, { mode: 0o755 });
    const r = await gate(["install", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    expect(await readFile(hook, "utf-8")).toBe(theirs);
    expect(r.stdout).toContain(join(MAIN, ".git", "hooks", "awp-gate-worktree"));
    expect((await gate(["init"])).code).toBe(0);
    expect((await gate(["install", MAIN])).code).toBe(0);
    expect(
      ((await status()).projects as { newWorktrees: unknown }[])[0].newWorktrees
    ).toMatchObject({ covered: false });
    expect((await gate(["status"])).stdout).toContain("New worktrees: NOT COVERED");

    const plain = join(BASE, "plain");
    git(MAIN, "worktree", "add", "-q", plain, "-b", "plain");
    expect(existsSync(settingsOf(plain))).toBe(false);

    // With the line the install printed, the next worktree gets the entry
    const line =
      r.stdout
        .split("\n")
        .find((l) => l.includes("awp-gate-worktree") && l.includes('"$@"'))
        ?.trim() ?? "";
    expect(line).toContain("sh '");
    await writeFile(hook, theirs + line + "\n", { mode: 0o755 });
    const chained = join(BASE, "chained");
    git(MAIN, "worktree", "add", "-q", chained, "-b", "chained");
    expect(await gateHandler(settingsOf(chained))).toBeDefined();

    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(await readFile(hook, "utf-8")).toBe(theirs + line + "\n");
    // Their hook still exits 0 with the script gone
    const after = join(BASE, "after");
    git(MAIN, "worktree", "add", "-q", after, "-b", "after");
    expect(existsSync(settingsOf(after))).toBe(false);
  });

  it("writes no git hook when core.hooksPath sends hooks elsewhere, and says so", async () => {
    git(MAIN, "config", "core.hooksPath", ".husky");
    const r = await gate(["install", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("core.hooksPath");
    expect(existsSync(join(MAIN, ".husky"))).toBe(false);
  });
});

describe("status shows the worktrees of each project", () => {
  it("lists each worktree with the kind of its hook entry and one line for the uncovered", async () => {
    expect((await gate(["init"])).code).toBe(0);
    const alpha = join(MAIN, ".claude", "worktrees", "alpha");
    git(MAIN, "worktree", "add", "-q", alpha, "-b", "alpha");
    expect((await gate(["install", MAIN, "--enforce", "--strict"])).code).toBe(0);
    // Created without running git's hooks: no entry
    const bare = join(BASE, "acme-webapp-nohooks");
    git(MAIN, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", bare, "-b", "nohooks");
    const shadow = join(BASE, "acme-webapp-shadow");
    git(MAIN, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", shadow, "-b", "shadow");
    await mkdir(join(shadow, ".claude"), { recursive: true });
    await writeFile(
      settingsOf(shadow),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [{ type: "command", command: "x # awp-shadow-gate", async: true }],
            },
          ],
        },
      })
    );

    const s = await status();
    expect(s.projects).toEqual([
      expect.objectContaining({
        dir: MAIN,
        hook: "installed",
        kind: "enforce",
        worktrees: [
          { dir: bare, hook: "none" },
          { dir: shadow, hook: "shadow" },
          { dir: alpha, hook: "strict" },
        ],
        newWorktrees: expect.objectContaining({ covered: true }),
        uncovered: 2,
      }),
    ]);
    const text = await gate(["status"]);
    expect(text.stdout).toContain(`worktree ${alpha}: strict`);
    expect(text.stdout).toContain(`worktree ${bare}: NO GATE HOOK`);
    expect(text.stdout).toMatch(/UNCOVERED: 2 of 3 worktrees/);
    expect(text.stdout).toContain(`awp gate install --enforce --strict ${MAIN}`);

    expect((await gate(["install", MAIN, "--enforce", "--strict"])).code).toBe(0);
    expect(((await status()).projects as { uncovered: number }[])[0].uncovered).toBe(0);
  });
});

describe("the hook run from a worktree", () => {
  it("counts and records the call for the project's repository", async () => {
    expect((await gate(["init"])).code).toBe(0);
    const alpha = join(MAIN, ".claude", "worktrees", "alpha");
    const beta = join(BASE, "acme-webapp-beta");
    git(MAIN, "worktree", "add", "-q", alpha, "-b", "alpha");
    git(MAIN, "worktree", "add", "-q", beta, "-b", "beta");
    expect((await gate(["install", MAIN])).code).toBe(0);

    for (const [i, dir] of [alpha, beta].entries()) {
      const { command } = (await gateHandler(settingsOf(dir))) as { command: string };
      for (const [tool, input] of [
        ["Read", { file_path: join(dir, "README") }],
        ["Bash", { command: "git push origin main" }],
      ] as const) {
        const r = await run("sh", ["-c", command], {
          cwd: dir,
          stdin: preToolUse(dir, tool, input, `toolu_${i}_${tool}`),
        });
        expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
      }
    }
    expect((await tallyLines()).filter((l) => l === "Read")).toHaveLength(2);
    const log = await events();
    expect(log.map((e) => [e.payload.projectDir, e.payload.repo, e.payload.class])).toEqual([
      [alpha, "acme-webapp", "push-merge-main"],
      [beta, "acme-webapp", "push-merge-main"],
    ]);
    const report = JSON.parse((await gate(["report", "--json"])).stdout) as {
      groups: { project: string; count: number }[];
    };
    expect(report.groups).toEqual([expect.objectContaining({ project: "acme-webapp", count: 2 })]);
  });
});

describe("install --user", () => {
  const userSettings = (): string => join(HOME, ".claude", "settings.json");

  it("adds a hook to the user settings that acts only in installed projects, and removes it again", async () => {
    expect((await gate(["init"])).code).toBe(0);
    const original = '{\n  "theme": "dark"\n}\n';
    await mkdir(dirname(userSettings()), { recursive: true });
    await writeFile(userSettings(), original);
    expect((await gate(["install", "--user", "--strict"])).code).toBe(1);

    const beta = join(BASE, "acme-webapp-beta");
    git(MAIN, "worktree", "add", "-q", beta, "-b", "beta");
    expect((await gate(["install", MAIN])).code).toBe(0);
    // The worktree loses its entry: only the user hook can see it now
    await rm(settingsOf(beta));

    const r = await gate(["install", "--user"]);
    expect(r.code, r.stderr).toBe(0);
    expect((await readJson(userSettings())).theme).toBe("dark");
    const { command } = (await gateHandler(userSettings())) as { command: string };

    const other = join(BASE, "other-repo");
    await mkdir(other);
    git(other, "init", "-q", "-b", "main");
    const before = (await tallyLines()).length;
    const timings: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await run("sh", ["-c", command], {
        cwd: other,
        stdin: preToolUse(other, "Read", { file_path: "x" }),
      });
      expect(res).toMatchObject({ code: 0, stdout: "", stderr: "" });
      timings.push(res.ms);
    }
    expect(await tallyLines()).toHaveLength(before);
    // Written down for the pull request; the bound only catches a hook that starts node
    console.log(`user hook outside a project: ${timings.map((t) => t.toFixed(1)).join(", ")} ms`);

    // A worktree of the project without its own entry: the user hook counts the call
    const res = await run("sh", ["-c", command], {
      cwd: beta,
      stdin: preToolUse(beta, "Read", { file_path: "x" }),
      env: { CLAUDE_PROJECT_DIR: beta },
    });
    expect(res).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(await tallyLines()).toHaveLength(before + 1);
    // Where the session's own settings already run the project hook, the user hook stays out
    await run("sh", ["-c", command], {
      cwd: MAIN,
      stdin: preToolUse(MAIN, "Read", { file_path: "x" }),
      env: { CLAUDE_PROJECT_DIR: MAIN },
    });
    expect(await tallyLines()).toHaveLength(before + 1);

    const text = await gate(["status"]);
    expect(text.stdout).toContain(`User-level hook: shadow in ${userSettings()}`);

    expect((await gate(["uninstall", "--user"])).code).toBe(0);
    expect(await readFile(userSettings(), "utf-8")).toBe(original);
  });
});
