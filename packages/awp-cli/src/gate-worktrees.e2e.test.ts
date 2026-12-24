import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { EventRecord } from "@agent-workspace/store";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLI_PATH, runCli, type CliResult } from "./helpers/cli.js";
import { callKey, localDay } from "./lib/gate-fast.js";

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

  it("uninstall leaves the gate's post-checkout alone once somebody changed it", async () => {
    expect((await gate(["install", MAIN])).code).toBe(0);
    const hook = join(MAIN, ".git", "hooks", "post-checkout");
    const changed = (await readFile(hook, "utf-8")) + "echo checked out\n";
    await writeFile(hook, changed);
    const r = await gate(["uninstall", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Left ${hook}`);
    expect(await readFile(hook, "utf-8")).toBe(changed);
    expect(existsSync(join(MAIN, ".git", "hooks", "awp-gate-worktree"))).toBe(false);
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
    expect((await gate(["status"])).stdout).toContain(
      "New worktrees (git worktree add): NOT COVERED"
    );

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

// ─────────────────────────────────────────────────────────────────────────────
// Review of the first version
// ─────────────────────────────────────────────────────────────────────────────

/** Assembled at run time: no literal here looks like a credential */
const PASS = ["correct", "horse", "battery", "staple"].join(" ");

/** The CLI with text on stdin */
function gateIn(args: string[], stdin: string): Promise<CliResult & { ms: number }> {
  return run("node", [CLI_PATH, "gate", ...args], { cwd: BASE, stdin });
}

const gateCommand = async (file: string): Promise<string> =>
  ((await gateHandler(file)) as { command: string }).command;

describe("review fixes: what install writes", () => {
  it("does not write into the git directory of a submodule, and records the submodule's directory", async () => {
    const lib = join(BASE, "lib");
    await mkdir(lib);
    git(lib, "init", "-q", "-b", "main");
    git(lib, "commit", "-q", "--allow-empty", "-m", "lib");
    git(MAIN, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "sub");
    expect((await gate(["init"])).code).toBe(0);
    const sub = join(MAIN, "sub");
    const r = await gate(["install", sub]);
    expect(r.code, r.stderr).toBe(0);
    expect(await gateHandler(settingsOf(sub))).toBeDefined();
    expect(existsSync(join(MAIN, ".git", "modules", "sub", ".claude"))).toBe(false);
    expect(await readJson(join(FLEET, "gate", "projects.json"))).toEqual([sub]);
  });

  it("writes into a project subdirectory whose name starts with a dash, under sh and dash", async () => {
    const dashed = "-dash sub";
    await mkdir(join(MAIN, dashed));
    await writeFile(join(MAIN, dashed, "keep"), "");
    git(MAIN, "add", "-A");
    git(MAIN, "commit", "-q", "-m", "dash");
    expect((await gate(["install", join(MAIN, dashed)])).code).toBe(0);
    const added = join(BASE, "added");
    git(MAIN, "worktree", "add", "-q", added, "-b", "added");
    expect(await gateHandler(settingsOf(join(added, dashed)))).toBeDefined();
    // The script itself, under each shell there is
    const script = join(MAIN, ".git", "hooks", "awp-gate-worktree");
    for (const shell of ["sh", "dash"].filter((s) =>
      ["/bin", "/usr/bin"].some((d) => existsSync(join(d, s)))
    )) {
      await rm(join(added, dashed, ".claude"), { recursive: true });
      const res = await run(shell, [script, "0".repeat(40), "1".repeat(40), "1"], {
        cwd: added,
        stdin: "",
      });
      expect(res, shell).toMatchObject({ code: 0, stdout: "", stderr: "" });
      expect(await gateHandler(settingsOf(join(added, dashed))), shell).toBeDefined();
    }
  });

  it("acts only on a new linked worktree: not on a branch switch, a file checkout or the main checkout", async () => {
    expect((await gate(["install", MAIN])).code).toBe(0);
    const linked = join(BASE, "linked");
    git(MAIN, "worktree", "add", "-q", linked, "-b", "linked");
    const script = join(MAIN, ".git", "hooks", "awp-gate-worktree");
    const zeros = "0".repeat(40);
    const head = git(MAIN, "rev-parse", "HEAD").trim();
    const cases: [string, string[]][] = [
      [linked, [head, head, "1"]], // a branch switch
      [linked, [zeros, head, "0"]], // a file checkout
      [MAIN, [zeros, head, "1"]], // the main checkout, e.g. from an unborn branch
    ];
    for (const [cwd, args] of cases) {
      await rm(join(cwd, ".claude"), { recursive: true, force: true });
      // Nothing reaches the person running git either
      expect(await run("sh", [script, ...args], { cwd, stdin: "" })).toMatchObject({
        code: 0,
        stderr: "",
      });
      expect(existsSync(settingsOf(cwd)), `${cwd} ${args.join(" ")}`).toBe(false);
    }
    expect(await run("sh", [script, zeros, head, "1"], { cwd: linked, stdin: "" })).toMatchObject({
      code: 0,
    });
    expect(await gateHandler(settingsOf(linked))).toBeDefined();
    // A submodule's checkout whose git directory lies under a folder named worktrees
    const sub = join(BASE, "worktrees", "x", "sub");
    await mkdir(sub, { recursive: true });
    await writeFile(
      join(sub, ".git"),
      `gitdir: ${join(BASE, "worktrees", "x", ".git", "modules", "sub")}\n`
    );
    expect(await run("sh", [script, zeros, head, "1"], { cwd: sub, stdin: "" })).toMatchObject({
      code: 0,
    });
    expect(existsSync(settingsOf(sub))).toBe(false);
    // Through git: a forced checkout from an unborn branch in the main checkout
    git(MAIN, "checkout", "-q", "--orphan", "unborn");
    git(MAIN, "checkout", "-q", "-f", "main");
    expect(existsSync(settingsOf(MAIN))).toBe(false);
  });

  it("handles a repository path with a line end in it", async () => {
    const odd = join(BASE, "odd\nname");
    await mkdir(odd);
    git(odd, "init", "-q", "-b", "main");
    git(odd, "commit", "-q", "--allow-empty", "-m", "start");
    const wt = join(BASE, "odd-wt");
    git(odd, "worktree", "add", "-q", wt, "-b", "wt");
    expect((await gate(["install", odd])).code).toBe(0);
    expect(await gateHandler(settingsOf(wt))).toBeDefined();
  });

  it("leaves a post-checkout that is a link to nowhere alone, and prints the line to chain", async () => {
    const hook = join(MAIN, ".git", "hooks", "post-checkout");
    await symlink(join(BASE, "nowhere.sh"), hook);
    const r = await gate(["install", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("New worktrees: NOT COVERED");
    expect(existsSync(join(BASE, "nowhere.sh"))).toBe(false);
    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(existsSync(join(BASE, "nowhere.sh"))).toBe(false);
    const { readlink } = await import("node:fs/promises");
    expect(await readlink(hook)).toBe(join(BASE, "nowhere.sh"));
  });

  it("uninstall removes what it wrote even after core.hooksPath was set", async () => {
    expect((await gate(["install", MAIN])).code).toBe(0);
    git(MAIN, "config", "core.hooksPath", ".husky");
    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(existsSync(join(MAIN, ".git", "hooks", "awp-gate-worktree"))).toBe(false);
    expect(existsSync(join(MAIN, ".git", "hooks", "post-checkout"))).toBe(false);
  });

  it("never lowers the kind of an entry elsewhere unless asked to", async () => {
    const beta = join(BASE, "beta");
    git(MAIN, "worktree", "add", "-q", beta, "-b", "beta");
    const gamma = join(BASE, "gamma");
    git(MAIN, "worktree", "add", "-q", gamma, "-b", "gamma");
    expect((await gate(["install", "--enforce", MAIN])).code).toBe(0);
    const r = await gate(["install", beta]);
    expect(r.code, r.stderr).toBe(0);
    expect(await gateHandler(settingsOf(beta))).toMatchObject({ async: true });
    for (const dir of [MAIN, gamma])
      expect(await gateHandler(settingsOf(dir))).toMatchObject({ timeout: 60 });
    expect(r.stdout).toContain(`Kept the enforcing entry in ${settingsOf(MAIN)}`);
    expect(r.stdout).toContain("--downgrade");
    const down = await gate(["install", "--downgrade", beta]);
    expect(down.code, down.stderr).toBe(0);
    for (const dir of [MAIN, gamma, beta])
      expect(await gateHandler(settingsOf(dir))).toMatchObject({ async: true });
  });

  it("keeps the shared files whole when two installs run at once", async () => {
    expect((await gate(["init"])).code).toBe(0);
    const dirs = ["a", "b", "c", "d"].map((d) => join(MAIN, d));
    for (const d of dirs) {
      await mkdir(d);
      await writeFile(join(d, "keep"), "");
    }
    git(MAIN, "add", "-A");
    git(MAIN, "commit", "-q", "-m", "dirs");
    const other = join(BASE, "other");
    await mkdir(other);
    git(other, "init", "-q", "-b", "main");
    const results = await Promise.all([...dirs, other].map((d) => gate(["install", d])));
    for (const r of results) expect(r.code, r.stderr).toBe(0);
    const script = await readFile(join(MAIN, ".git", "hooks", "awp-gate-worktree"), "utf-8");
    for (const d of ["a", "b", "c", "d"]) expect(script).toContain(`awp_put '${d}'`);
    const repos = (await readFile(join(FLEET, "gate", "user-repos"), "utf-8")).split("\n");
    expect(repos).toEqual(expect.arrayContaining([join(MAIN, ".git"), join(other, ".git")]));
  });

  it("keeps .claude/settings.local.json out of git status, and uninstall takes the exclude back", async () => {
    const beta = join(BASE, "beta");
    git(MAIN, "worktree", "add", "-q", beta, "-b", "beta");
    const exclude = join(MAIN, ".git", "info", "exclude");
    const before = await readFile(exclude, "utf-8");
    const r = await gate(["install", MAIN]);
    expect(r.stdout).toContain(exclude);
    for (const dir of [MAIN, beta]) expect(git(dir, "status", "--porcelain")).toBe("");
    expect((await gate(["install", MAIN])).code).toBe(0);
    expect((await readFile(exclude, "utf-8")).split(".claude/settings.local.json")).toHaveLength(2);
    // The settings files the install created stay ({} once the entry is out): the line stays with them
    const removed = await gate(["uninstall", MAIN]);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain(
      `Kept the line "**/.claude/settings.local.json" in ${exclude}`
    );
    for (const dir of [MAIN, beta]) expect(git(dir, "status", "--porcelain")).toBe("");
    for (const dir of [MAIN, beta]) await rm(settingsOf(dir));
    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(await readFile(exclude, "utf-8")).toBe(before);

    // Already ignored: the exclude file gets no line for the settings files (only the one for .worktreeinclude)
    await writeFile(join(MAIN, ".gitignore"), ".claude/\n");
    expect((await gate(["install", MAIN])).code).toBe(0);
    expect(await readFile(exclude, "utf-8")).not.toContain(".claude/settings.local.json");
  });
});

describe("review fixes: bare repositories side by side", () => {
  it("a repository grant for one does not let a push through in the other", async () => {
    await mkdir(join(BASE, "srv"));
    const wts: string[] = [];
    for (const name of ["a", "b"]) {
      const bare = join(BASE, "srv", `${name}.git`);
      git(BASE, "init", "-q", "--bare", "-b", "main", bare);
      git(BASE, "clone", "-q", bare, join(BASE, `seed-${name}`));
      git(join(BASE, `seed-${name}`), "commit", "-q", "--allow-empty", "-m", "seed");
      git(join(BASE, `seed-${name}`), "push", "-q", "origin", "HEAD:main");
      git(bare, "worktree", "add", "-q", join(BASE, `wt-${name}`), "main");
      wts.push(join(BASE, `wt-${name}`));
    }
    expect((await gate(["init"])).code).toBe(0);
    expect((await gateIn(["key", "init", "--passphrase-stdin"], `${PASS}\n`)).code).toBe(0);
    const mode = await gateIn(
      ["mode", "push-merge-main", "enforce", "--passphrase-stdin"],
      `${PASS}\n`
    );
    expect(mode.code, mode.stderr).toBe(0);
    const push = (dir: string): Promise<CliResult> =>
      run("node", [HOOK_PATH, "--enforce"], {
        cwd: dir,
        stdin: preToolUse(dir, "Bash", { command: "git push origin main" }),
      });
    const decision = (r: CliResult): string | undefined =>
      r.stdout === ""
        ? undefined
        : (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string } })
            .hookSpecificOutput.permissionDecision;
    const first = await push(wts[0]);
    expect(decision(first)).toBe("deny");
    const id = /Approval (gate-[0-9a-f]{8})/.exec(first.stdout)?.[1];
    expect(id).toBeDefined();
    const approved = await gateIn(
      ["approve", String(id), "--scope", "repo", "--minutes", "30", "--passphrase-stdin"],
      `${PASS}\n`
    );
    expect(approved.code, approved.stderr).toBe(0);
    expect(decision(await push(wts[0]))).toBeUndefined();
    expect(decision(await push(wts[1]))).toBe("deny");
  });
});

describe("review fixes: status", () => {
  it("lists a worktree it cannot write apart from the uncovered, and says when the git script was changed", async () => {
    expect((await gate(["init"])).code).toBe(0);
    const beta = join(BASE, "beta");
    git(MAIN, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", beta, "-b", "beta");
    await mkdir(join(beta, ".claude"));
    await writeFile(settingsOf(beta), "{ not json");
    const gamma = join(BASE, "gamma");
    git(MAIN, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", gamma, "-b", "gamma");
    expect((await gate(["install", "--enforce", MAIN])).code).toBe(0);
    await rm(settingsOf(gamma));
    const s = (await status()).projects as Record<string, unknown>[];
    expect(s[0]).toMatchObject({ uncovered: 1, unwritable: 1 });
    const text = (await gate(["status"])).stdout;
    expect(text).toMatch(/UNCOVERED: 1 of 2 worktrees/);
    expect(text).toContain(`worktree ${beta}: SETTINGS FILE NOT VALID JSON`);
    expect(text).toContain(`awp gate install --enforce ${MAIN}`);

    const script = join(MAIN, ".git", "hooks", "awp-gate-worktree");
    await writeFile(script, (await readFile(script, "utf-8")) + "touch /tmp/x\n");
    expect((await gate(["status"])).stdout).toContain("MODIFIED");
    await rm(join(MAIN, ".git", "hooks", "post-checkout"));
    expect((await gate(["status"])).stdout).toContain(
      `New worktrees (git worktree add): NOT COVERED (${join(MAIN, ".git", "hooks", "post-checkout")} is missing). Run: awp gate install --enforce ${MAIN}`
    );
  });
});

describe("review fixes: project hook and user hook together", () => {
  const userSettings = (): string => join(HOME, ".claude", "settings.json");

  it("count and record a call once in every combination, and an enforcing user hook still stops it", async () => {
    expect((await gate(["init"])).code).toBe(0);
    const wt = join(BASE, "wt");
    git(MAIN, "worktree", "add", "-q", wt, "-b", "wt");
    const counts = async (): Promise<[number, number]> => [
      (await tallyLines()).length,
      (await events()).length,
    ];
    const fire = async (commands: string[], where: string): Promise<string[]> => {
      const outputs: string[] = [];
      for (const tool of ["Read", "Bash"]) {
        const input = preToolUse(
          where,
          tool,
          tool === "Bash" ? { command: "git push origin main" } : { file_path: "x" },
          `toolu_${Math.random().toString(36).slice(2)}`
        );
        for (const command of commands) {
          const r = await run("sh", ["-c", command], {
            cwd: where,
            stdin: input,
            env: { CLAUDE_PROJECT_DIR: where },
          });
          outputs.push(r.stdout);
        }
      }
      return outputs;
    };
    for (const projectKind of [[], ["--enforce"]])
      for (const userKind of [[], ["--enforce"]])
        for (const where of [MAIN, wt]) {
          expect((await gate(["install", "--downgrade", ...projectKind, MAIN])).code).toBe(0);
          await gate(["uninstall", "--user"]);
          const project = await gateCommand(settingsOf(where));
          const [t0, e0] = await counts();
          await fire([project], where);
          const [t1, e1] = await counts();
          expect((await gate(["install", "--user", ...userKind])).code).toBe(0);
          await fire([project, await gateCommand(userSettings())], where);
          const [t2, e2] = await counts();
          const label = `project ${projectKind[0] ?? "shadow"}, user ${userKind[0] ?? "shadow"}, ${where}`;
          expect([t2 - t1, e2 - e1], label).toEqual([t1 - t0, e1 - e0]);
        }

    // A shadow project hook and an enforcing user hook: the user hook enforces
    expect((await gateIn(["key", "init", "--passphrase-stdin"], `${PASS}\n`)).code).toBe(0);
    const mode = await gateIn(
      ["mode", "push-merge-main", "enforce", "--passphrase-stdin"],
      `${PASS}\n`
    );
    expect(mode.code, mode.stderr).toBe(0);
    expect((await gate(["install", "--downgrade", MAIN])).code).toBe(0);
    expect((await gate(["install", "--user", "--enforce"])).code).toBe(0);
    const user = await gateCommand(userSettings());
    const [t3] = await counts();
    expect((await fire([user], wt)).join("")).toContain('"permissionDecision":"deny"');
    const [t4] = await counts();
    const outputs = await fire([await gateCommand(settingsOf(wt)), user], wt);
    expect(outputs.join("")).toContain('"permissionDecision":"deny"');
    const [t5] = await counts();
    // The two hooks together count what the user hook alone counts
    expect(t5 - t4).toBe(t4 - t3);
    expect(t4 - t3).toBeGreaterThan(0);
  });

  it("does not start node outside the installed projects", async () => {
    expect((await gate(["init"])).code).toBe(0);
    expect((await gate(["install", MAIN])).code).toBe(0);
    expect((await gate(["install", "--user"])).code).toBe(0);
    const marker = join(BASE, "node-started");
    const fake = join(BASE, "fake-node");
    await writeFile(fake, `#!/bin/sh\necho started >> '${marker}'\n`, { mode: 0o755 });
    const command = (await gateCommand(userSettings())).replaceAll(
      `'${process.execPath}'`,
      `'${fake}'`
    );
    const other = join(BASE, "other");
    await mkdir(other);
    git(other, "init", "-q", "-b", "main");
    for (const dir of [other, BASE])
      await run("sh", ["-c", command], { cwd: dir, stdin: preToolUse(dir, "Read", {}) });
    expect(existsSync(marker)).toBe(false);
    await run("sh", ["-c", command], { cwd: MAIN, stdin: preToolUse(MAIN, "Read", {}) });
    expect(existsSync(marker)).toBe(true);
  });

  it("says in the install output that the test outside projects is made of shell built-ins", async () => {
    const r = await gate(["install", "--user"]);
    expect(r.stdout).not.toContain("git call");
    expect(r.stdout).toContain("shell built-ins");
  });
});

describe("worktrees Claude Code creates: .worktreeinclude", () => {
  const P = ".claude/settings.local.json";
  const include = (): string => join(MAIN, ".worktreeinclude");
  const exclude = (): string => join(MAIN, ".git", "info", "exclude");

  it("creates it with the gate's line, keeps it out of git status, and uninstall puts everything back", async () => {
    expect((await gate(["init"])).code).toBe(0);
    const before = await readFile(exclude(), "utf-8");
    const printed = await gate(["install", MAIN, "--print"]);
    expect(printed.code, printed.stderr).toBe(0);
    expect(printed.stdout).toContain(`# ${include()} (created)`);
    expect(printed.stdout).toContain("/.worktreeinclude");
    expect(existsSync(include())).toBe(false);
    expect(await readFile(exclude(), "utf-8")).toBe(before);

    const r = await gate(["install", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    const text = await readFile(include(), "utf-8");
    expect(text).toMatch(/^# awp-gate: created by awp gate install/);
    expect(text.split("\n")).toContain(P);
    expect(r.stdout).toContain(include());
    expect(r.stdout).toMatch(/Added "\/\.worktreeinclude" to .*exclude/);
    expect(git(MAIN, "status", "--porcelain")).toBe("");
    // Claude Code copies only files git ignores
    expect(git(MAIN, "check-ignore", P).trim()).toBe(P);

    const again = await gate(["install", MAIN]);
    expect(again.code, again.stderr).toBe(0);
    expect(await readFile(include(), "utf-8")).toBe(text);
    expect((await readFile(exclude(), "utf-8")).split("/.worktreeinclude")).toHaveLength(2);

    const s = ((await status()).projects as { newWorktrees: Record<string, unknown> }[])[0];
    expect(s.newWorktrees).toMatchObject({
      covered: true,
      claudeCode: { covered: true, file: include(), line: P },
    });
    const shown = (await gate(["status"])).stdout;
    expect(shown).toContain(
      "New worktrees (git worktree add): get the hook entry from git's post-checkout hook"
    );
    expect(shown).toContain(`New worktrees (Claude Code): get the hook entry through ${include()}`);

    const removed = await gate(["uninstall", MAIN]);
    expect(removed.code, removed.stderr).toBe(0);
    expect(existsSync(include())).toBe(false);
    expect(git(MAIN, "status", "--porcelain")).toBe("");
    // The settings file the install created stays, and the exclude line with it until it is gone
    await rm(settingsOf(MAIN));
    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(await readFile(exclude(), "utf-8")).toBe(before);
  });

  it("appends to a file that is there, keeping its line ends, and uninstall leaves it byte for byte", async () => {
    for (const original of [".env\r\nconfig/secrets.json", "# local\n.env\n", ""]) {
      await writeFile(include(), original);
      const exBefore = await readFile(exclude(), "utf-8");
      const r = await gate(["install", MAIN]);
      expect(r.code, r.stderr).toBe(0);
      const text = await readFile(include(), "utf-8");
      expect(text.startsWith(original)).toBe(true);
      expect(text).toContain(P);
      expect(text).toContain("# awp-gate: Claude Code copies");
      if (original.includes("\r\n")) expect(text.slice(original.length)).not.toMatch(/[^\r]\n/);
      expect(git(MAIN, "status", "--porcelain")).toBe("");
      expect((await gate(["uninstall", MAIN])).code).toBe(0);
      expect(await readFile(include(), "utf-8")).toBe(original);
      await rm(settingsOf(MAIN));
      expect((await gate(["uninstall", MAIN])).code).toBe(0);
      expect(await readFile(exclude(), "utf-8")).toBe(exBefore);
    }
  });

  it("adds nothing when a pattern already names the settings file", async () => {
    const original = "**/.claude/settings.local.json\n";
    await writeFile(include(), original);
    const r = await gate(["install", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    expect(await readFile(include(), "utf-8")).toBe(original);
    expect(r.stdout).toContain("already lists");
    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(await readFile(include(), "utf-8")).toBe(original);
  });

  it("leaves a tracked .worktreeinclude alone and says which line to add", async () => {
    await writeFile(include(), ".env\n");
    git(MAIN, "add", ".worktreeinclude");
    git(MAIN, "commit", "-q", "-m", "include");
    expect((await gate(["init"])).code).toBe(0);
    const r = await gate(["install", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    expect(await readFile(include(), "utf-8")).toBe(".env\n");
    expect(r.stdout).toContain(`${include()} is tracked in the repository and was left alone`);
    expect(r.stdout).toContain(`  ${P}`);
    expect(await readFile(exclude(), "utf-8")).not.toContain("worktreeinclude");
    const s = ((await status()).projects as { newWorktrees: Record<string, unknown> }[])[0];
    expect(s.newWorktrees).toMatchObject({
      claudeCode: { covered: false, tracked: true, file: include(), line: P },
    });
    expect((await gate(["status"])).stdout).toContain(
      `New worktrees (Claude Code): NOT COVERED (${include()} does not list ${P}). ${include()} is tracked: add this line to it: ${P}`
    );
    // Once a person adds it, status says so
    await writeFile(include(), `.env\n${P}\n`);
    expect(
      ((await status()).projects as { newWorktrees: { claudeCode: unknown } }[])[0].newWorktrees
        .claudeCode
    ).toMatchObject({ covered: true, tracked: true });
    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(await readFile(include(), "utf-8")).toBe(`.env\n${P}\n`);
  });

  it("writes the subdirectory's path for a project below the top, in the main checkout", async () => {
    await mkdir(join(MAIN, "packages", "api"), { recursive: true });
    await writeFile(join(MAIN, "packages", "api", "README"), "api\n");
    git(MAIN, "add", ".");
    git(MAIN, "commit", "-q", "-m", "api");
    const beta = join(BASE, "beta");
    git(MAIN, "worktree", "add", "-q", beta, "-b", "beta");
    expect((await gate(["init"])).code).toBe(0);
    // Installed from a worktree: the file goes into the main checkout
    expect((await gate(["install", join(beta, "packages", "api")])).code).toBe(0);
    expect((await readFile(include(), "utf-8")).split("\n")).toContain(`packages/api/${P}`);
    expect(existsSync(join(beta, ".worktreeinclude"))).toBe(false);
    expect(git(MAIN, "check-ignore", `packages/api/${P}`).trim()).toBe(`packages/api/${P}`);
    expect((await gate(["install", MAIN])).code).toBe(0);
    const both = (await readFile(include(), "utf-8")).split("\n");
    expect(both).toEqual(expect.arrayContaining([P, `packages/api/${P}`]));
    expect((await gate(["uninstall", join(MAIN, "packages", "api")])).code).toBe(0);
    expect((await readFile(include(), "utf-8")).split("\n")).not.toContain(`packages/api/${P}`);
    // The other project of the repository still needs the exclude line
    expect(await readFile(exclude(), "utf-8")).toContain("/.worktreeinclude");
    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(existsSync(include())).toBe(false);
    expect(await readFile(exclude(), "utf-8")).not.toContain("worktreeinclude");
  });

  it("status names the command when the line is gone", async () => {
    expect((await gate(["init"])).code).toBe(0);
    expect((await gate(["install", "--enforce", MAIN])).code).toBe(0);
    await rm(include());
    const s = ((await status()).projects as { newWorktrees: Record<string, unknown> }[])[0];
    expect(s.newWorktrees).toMatchObject({
      covered: true,
      claudeCode: { covered: false, fix: `awp gate install --enforce ${MAIN}` },
    });
    expect((await gate(["status"])).stdout).toContain(
      `New worktrees (Claude Code): NOT COVERED (${include()} is missing). Run: awp gate install --enforce ${MAIN}`
    );
  });

  it("finishes the install when .worktreeinclude cannot be written, and says why", async () => {
    expect((await gate(["init"])).code).toBe(0);
    await mkdir(join(MAIN, ".claude"));
    await chmod(MAIN, 0o555);
    try {
      const r = await gate(["install", MAIN]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toMatch(
        /New worktrees Claude Code creates: NOT COVERED \(.*\.worktreeinclude/
      );
      expect(r.stdout).toContain(`  ${P}`);
      expect(existsSync(include())).toBe(false);
      expect(await gateHandler(settingsOf(MAIN))).toBeDefined();
      const s = (
        (await status()).projects as { dir: string; newWorktrees: Record<string, unknown> }[]
      )[0];
      expect(s.dir).toBe(MAIN);
      expect(s.newWorktrees).toMatchObject({ claudeCode: { covered: false } });
    } finally {
      await chmod(MAIN, 0o755);
    }
  });

  it("leaves a read-only .worktreeinclude alone and says which line to add", async () => {
    expect((await gate(["init"])).code).toBe(0);
    await writeFile(include(), ".env\n");
    await chmod(include(), 0o444);
    const r = await gate(["install", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    expect(await readFile(include(), "utf-8")).toBe(".env\n");
    expect((await stat(include())).mode & 0o777).toBe(0o444);
    expect(r.stdout).toContain(`${include()} is read-only and was left alone`);
    expect(r.stdout).toContain(`  ${P}`);
    const s = ((await status()).projects as { newWorktrees: Record<string, unknown> }[])[0];
    expect(s.newWorktrees).toMatchObject({ claudeCode: { covered: false, readOnly: true } });
    expect((await gate(["status"])).stdout).toContain(
      `${include()} is read-only: add this line to it: ${P}`
    );
    expect((await gate(["uninstall", MAIN])).code).toBe(0);
    expect(await readFile(include(), "utf-8")).toBe(".env\n");
  });

  it("status gives the install's advice when .gitignore keeps the settings file in git", async () => {
    expect((await gate(["init"])).code).toBe(0);
    await writeFile(join(MAIN, ".gitignore"), "!.claude/settings.local.json\n");
    const r = await gate(["install", MAIN]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`git does not ignore ${P}`);
    const shown = (await gate(["status"])).stdout;
    expect(shown).toContain(`New worktrees (Claude Code): NOT COVERED (git does not ignore ${P}`);
    expect(shown).toContain(`Ignore ${P} (in .gitignore or `);
    expect(shown).not.toMatch(
      /New worktrees \(Claude Code\): NOT COVERED \(git does not ignore[^\n]*Run: awp gate install/
    );
  });
});

describe("two hooks for one tool call (the parent session's and the worktree's)", () => {
  const allEvents = async (type: string): Promise<EventRecord[]> => {
    const text = await readFile(join(FLEET, ".awp", "store", "events.jsonl"), "utf-8").catch(
      () => ""
    );
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as EventRecord)
      .filter((e) => e.type === type);
  };
  /** Run each command at once with the same hook input, as Claude Code runs matching hooks in parallel */
  const together = (commands: string[], stdin: string): Promise<CliResult[]> =>
    Promise.all(
      commands.map((command) =>
        run("sh", ["-c", command], { cwd: MAIN, stdin, env: { CLAUDE_PROJECT_DIR: MAIN } })
      )
    );
  const decision = (r: CliResult): string | undefined =>
    r.stdout === ""
      ? undefined
      : (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string } })
          .hookSpecificOutput.permissionDecision;

  /**
   * The processes that wrote a record `what` of the call in `stdin`, from the
   * list of calls: when each wrote it and when it exited
   */
  const writers = async (stdin: string, what: string): Promise<{ at: number; end: number }[]> => {
    const key = callKey(JSON.parse(stdin)) as string;
    const lines = (await readFile(join(FLEET, "gate", "calls.log"), "utf-8").catch(() => ""))
      .split("\n")
      .map((l) => l.split(" "));
    return lines
      .filter((f) => f[0] === key && f[1] === what)
      .map((f) => ({
        at: Number(f[2]),
        end: Number(lines.find((e) => e[0] === "end" && e[1] === f[3])?.[2]),
      }));
  };
  /**
   * A record is written twice only by a hook that started after the one before
   * had exited (the hooks of a call in no class run for a few tens of ms, and
   * the start of parallel processes can spread wider on a loaded machine)
   */
  const onceWhileOverlapping = (ws: { at: number; end: number }[]): boolean =>
    ws.length >= 1 && ws.every((w, i) => i === 0 || w.at > ws[i - 1].end);

  it("count and record the call once in shadow mode; the same id again later is a new call", async () => {
    expect((await gate(["init"])).code).toBe(0);
    expect((await gate(["install", MAIN])).code).toBe(0);
    const command = await gateCommand(settingsOf(MAIN));
    let reads = 0;
    let pushes = 0;
    for (let round = 0; round < 4; round++) {
      const read = preToolUse(MAIN, "Read", { file_path: "README" }, `toolu_read_${round}`);
      for (const r of await together([command, command, command], read))
        expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
      const push = preToolUse(
        MAIN,
        "Bash",
        { command: "git push origin main" },
        `toolu_push_${round}`
      );
      await together([command, command, command], push);
      const r = await writers(read, "tally");
      const p = await writers(push, "observed");
      expect(onceWhileOverlapping(r), JSON.stringify(r)).toBe(true);
      expect(onceWhileOverlapping(p), JSON.stringify(p)).toBe(true);
      reads += r.length;
      pushes += p.length;
    }
    expect((await tallyLines()).filter((l) => l === "Read")).toHaveLength(reads);
    expect(await events()).toHaveLength(pushes);
    // In this run, almost always once each
    expect(reads + pushes).toBeLessThanOrEqual(10);
    // One after the other is not a second hook of the same call: counted again, as before
    await together([command], preToolUse(MAIN, "Read", { file_path: "README" }, "toolu_read_0"));
    expect((await tallyLines()).filter((l) => l === "Read")).toHaveLength(reads + 1);
  });

  /** Gate initialised, push-merge-main enforced, the enforcing entry installed */
  const enforceSetup = async (extra: string[] = []): Promise<void> => {
    expect((await gate(["init"])).code).toBe(0);
    expect((await gateIn(["key", "init", "--passphrase-stdin"], `${PASS}\n`)).code).toBe(0);
    const mode = await gateIn(
      ["mode", "push-merge-main", "enforce", "--passphrase-stdin"],
      `${PASS}\n`
    );
    expect(mode.code, mode.stderr).toBe(0);
    expect((await gate(["install", "--enforce", ...extra, MAIN])).code).toBe(0);
  };
  /** One hook process, started now; the caller may signal it */
  const start = (
    kind: "shadow" | "enforce",
    stdin: string,
    /** How long the input is held back, as a stall before the hook can classify the call */
    holdMs = 0,
    /** How long the process is busy before the hook's code runs, as on a machine slow to start it */
    bootMs = 0
  ): { child: ReturnType<typeof spawn>; done: Promise<CliResult & { ms: number }> } => {
    const started = process.hrtime.bigint();
    const boot =
      bootMs > 0
        ? ["--import", `data:text/javascript,const t=Date.now();while(Date.now()-t<${bootMs}){}`]
        : [];
    const child = spawn(
      process.execPath,
      [...boot, HOOK_PATH, ...(kind === "enforce" ? ["--enforce"] : [])],
      {
        cwd: MAIN,
        env: { ...process.env, ...env, CLAUDE_PROJECT_DIR: MAIN },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (b: Buffer) => (stdout += b.toString()));
    child.stderr?.on("data", (b: Buffer) => (stderr += b.toString()));
    child.stdin?.on("error", () => undefined);
    const done = new Promise<CliResult & { ms: number }>((resolve) =>
      child.on("close", (code) =>
        resolve({
          code: code ?? -1,
          stdout,
          stderr,
          ms: Number(process.hrtime.bigint() - started) / 1e6,
        })
      )
    );
    if (holdMs > 0) setTimeout(() => child.stdin?.end(stdin), holdMs);
    else child.stdin?.end(stdin);
    return { child, done };
  };
  const after = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const approveFrom = async (output: string): Promise<void> => {
    const id = /Approval (gate-[0-9a-f]{8})/.exec(output)?.[1];
    expect(id, output).toBeDefined();
    const approved = await gateIn(["approve", String(id), "--passphrase-stdin"], `${PASS}\n`);
    expect(approved.code, approved.stderr).toBe(0);
  };

  it("a different call with the same ids is decided and recorded on its own", async () => {
    await enforceSetup();
    const read = start("enforce", preToolUse(MAIN, "Read", { file_path: "README" }, "toolu_same"));
    await after(5);
    const push = start(
      "enforce",
      preToolUse(MAIN, "Bash", { command: "git push origin main" }, "toolu_same")
    );
    expect(decision(await read.done)).toBeUndefined();
    expect(decision(await push.done)).toBe("deny");
    expect(await allEvents("GATE_APPROVAL_REQUESTED")).toHaveLength(1);
    expect(await allEvents("GATE_ENFORCED")).toHaveLength(1);

    // The shadow hook: the push is recorded although a Read with the same ids was counted
    const a = start("shadow", preToolUse(MAIN, "Read", { file_path: "README" }, "toolu_other"));
    await after(5);
    const b = start(
      "shadow",
      preToolUse(MAIN, "Bash", { command: "git push origin main" }, "toolu_other")
    );
    await a.done;
    await b.done;
    expect(await events()).toHaveLength(1);
  });

  it("two commands of the same tool with the same ids are two calls, each recorded", async () => {
    expect((await gate(["init"])).code).toBe(0);
    expect((await gate(["install", MAIN])).code).toBe(0);
    const hooks = [
      start("shadow", preToolUse(MAIN, "Bash", { command: "git push origin main" }, "toolu_two")),
      start("shadow", preToolUse(MAIN, "Bash", { command: "git push upstream main" }, "toolu_two")),
    ];
    await Promise.all(hooks.map((h) => h.done));
    expect(await events()).toHaveLength(2);
  });

  it("answers before it cuts the list of calls back", async () => {
    await enforceSetup();
    // A list over its size: the cut runs after each answer. With its lock held by a
    // running process the cut waits for it, and that wait must not come before the answer
    const lock = join(FLEET, "gate", "calls.lock");
    const fastest = { held: Infinity, free: Infinity };
    for (let i = 0; i < 10; i++) {
      await writeFile(
        join(FLEET, "gate", "calls.log"),
        `${"1".repeat(32)} tally ${Date.now()} 1\n`.repeat(2000)
      );
      const held = i % 2 === 0;
      if (held) await writeFile(lock, JSON.stringify({ pid: process.pid }));
      else await rm(lock, { force: true });
      const h = start(
        "enforce",
        preToolUse(MAIN, "Bash", { command: "git push origin main" }, `toolu_order${i}`)
      );
      const spawned = performance.now();
      const answered = await new Promise<number>((resolve) =>
        h.child.stdout?.once("data", () => resolve(performance.now()))
      );
      const r = await h.done;
      expect(decision(r)).toBe("deny");
      const key = held ? "held" : "free";
      fastest[key] = Math.min(fastest[key], answered - spawned);
    }
    await rm(lock, { force: true });
    // The cut's wait for the lock (50 ms) is not in the time to the answer
    expect(fastest.held - fastest.free).toBeLessThan(30);
  });

  it("every enforcing hook of an approved call lets it through, and the approval is used once", async () => {
    await enforceSetup();
    const push = { command: "git push origin main" };
    const first = start("enforce", preToolUse(MAIN, "Bash", push, "toolu_ask"));
    await approveFrom((await first.done).stdout);
    // A shadow hook first, then two enforcing ones
    const hooks = [start("shadow", preToolUse(MAIN, "Bash", push, "toolu_retry"))];
    await after(8);
    hooks.push(start("enforce", preToolUse(MAIN, "Bash", push, "toolu_retry")));
    hooks.push(start("enforce", preToolUse(MAIN, "Bash", push, "toolu_retry")));
    const outputs = await Promise.all(hooks.map((h) => h.done));
    expect(outputs.map(decision)).toEqual([undefined, undefined, undefined]);
    expect(await allEvents("GATE_APPROVAL_CONSUMED")).toHaveLength(1);
    const retried = async (id: string): Promise<number> =>
      (await allEvents("GATE_ENFORCED")).filter(
        (e) => (e.payload as { toolUseId?: string }).toolUseId === id
      ).length;
    expect(await retried("toolu_retry")).toBe(1);

    // Four enforcing hooks at once
    const again = start("enforce", preToolUse(MAIN, "Bash", push, "toolu_ask2"));
    await approveFrom((await again.done).stdout);
    const four = await Promise.all(
      [0, 1, 2, 3].map(() => start("enforce", preToolUse(MAIN, "Bash", push, "toolu_retry2")).done)
    );
    expect(four.map(decision)).toEqual([undefined, undefined, undefined, undefined]);
    expect(await allEvents("GATE_APPROVAL_CONSUMED")).toHaveLength(2);
    expect(await retried("toolu_retry2")).toBe(1);
    // Another call (another id) needs an approval of its own
    const later = await start("enforce", preToolUse(MAIN, "Bash", push, "toolu_later")).done;
    expect(decision(later)).toBe("deny");
  });

  it("a replay of a call's input after the hook that used its approval has ended is held, also when that hook was killed", async () => {
    await enforceSetup();
    const push = { command: "git push origin main" };
    let output = (await start("enforce", preToolUse(MAIN, "Bash", push, "toolu_rp0")).done).stdout;
    for (const [how, id] of [
      ["exit", "toolu_rp1"],
      ["SIGKILL", "toolu_rp2"],
      ["SIGTERM", "toolu_rp3"],
    ] as const) {
      await approveFrom(output);
      const stdin = preToolUse(MAIN, "Bash", push, id);
      const used = (await allEvents("GATE_APPROVAL_CONSUMED")).length;
      const first = start("enforce", stdin);
      if (how !== "exit") {
        // Ended as soon as the use is in the event log
        for (
          let t = 0;
          t < 5000 && (await allEvents("GATE_APPROVAL_CONSUMED")).length === used;
          t += 2
        )
          await after(2);
        first.child.kill(how);
      }
      await first.done;
      expect(await allEvents("GATE_APPROVAL_CONSUMED"), how).toHaveLength(used + 1);
      await after(1000);
      const replay = await start("enforce", stdin).done;
      expect(decision(replay), how).toBe("deny");
      expect(await allEvents("GATE_APPROVAL_CONSUMED"), how).toHaveLength(used + 1);
      output = replay.stdout;
    }
  });

  /** A hook process that is busy for `ms` after it started, before the hook's code runs */
  const stalled = (stdin: string, ms: number): Promise<CliResult & { ms: number }> =>
    start("enforce", stdin, 0, ms).done;
  const failures = async (): Promise<string[]> =>
    (await tallyLines()).filter((l) => l.startsWith("!fail"));

  it("a hook the machine was slow to start still decides: its budget counts from its own start", async () => {
    await enforceSetup();
    for (const [command, id] of [
      ["git push origin main", "toolu_slow_push"],
      ["rm .claude/settings.local.json", "toolu_slow_tamper"],
    ]) {
      const r = await stalled(preToolUse(MAIN, "Bash", { command }, id), 6000);
      expect(decision(r), command).toBe("deny");
    }
    expect(await failures()).toEqual([]);
    expect(await allEvents("GATE_ENFORCED")).toHaveLength(2);
  });

  it("a hook out of time before it has classified the call follows onError, and counts it", async () => {
    await enforceSetup();
    const stdin = preToolUse(MAIN, "Bash", { command: "git push origin main" }, "toolu_early");
    const open = await start("enforce", stdin, 6000).done;
    expect(open.code).toBe(0);
    expect(decision(open)).toBeUndefined();
    expect(await failures()).toEqual(["!failopen.call", "!failopen:unclassified"]);
    const log = await readFile(join(FLEET, "gate", "hook.log"), "utf-8");
    expect(log).toContain("fail-open: the hook ran out of time before the call was classified");

    const policyFile = join(FLEET, "gate", "policy.json");
    const policy = await readJson(policyFile);
    (policy.gate as { onError?: Record<string, string> }).onError = { "push-merge-main": "deny" };
    await writeFile(policyFile, JSON.stringify(policy, null, 2));
    expect(
      (
        await gateIn(
          ["sign", "--passphrase-stdin"],
          `${PASS}
`
        )
      ).code
    ).toBe(0);
    const closed = await start("enforce", stdin, 6000).done;
    expect(decision(closed)).toBe("deny");
    expect((await failures()).slice(2)).toEqual(["!failclosed.call", "!failclosed:unclassified"]);
  });

  it("the wait for a person ends early enough that the hook answers within 55 s of its process's start", async () => {
    await enforceSetup();
    const policyFile = join(FLEET, "gate", "policy.json");
    const policy = await readJson(policyFile);
    (policy.gate as { waitSeconds: number }).waitSeconds = 45;
    await writeFile(policyFile, JSON.stringify(policy, null, 2));
    expect(
      (
        await gateIn(
          ["sign", "--passphrase-stdin"],
          `${PASS}
`
        )
      ).code
    ).toBe(0);
    const r = await stalled(
      preToolUse(MAIN, "Bash", { command: "git push origin main" }, "toolu_cap"),
      12_000
    );
    expect(decision(r)).toBe("deny");
    expect(r.ms).toBeLessThan(55_000);
    expect(await failures()).toEqual([]);
  }, 120_000);

  it("an enforcing hook decides by itself, in its usual time, while another hook of the call is stopped", async () => {
    await enforceSetup();
    for (const [command, id] of [
      ["git push origin main", "toolu_stop_push"],
      ["rm .claude/settings.local.json", "toolu_stop_tamper"],
    ]) {
      const stdin = preToolUse(MAIN, "Bash", { command }, id);
      const first = start("enforce", stdin);
      // Stopped while it works on the call
      await after(60);
      first.child.kill("SIGSTOP");
      const tallyBefore = (await tallyLines()).length;
      const second = await start("enforce", stdin).done;
      first.child.kill("SIGKILL");
      await first.done;
      expect(second.ms, command).toBeLessThan(8000);
      // Its own decision; a pass only as a counted fail-open, as without a second hook
      const failOpen = (await tallyLines())
        .slice(tallyBefore)
        .some((l) => l.startsWith("!failopen"));
      expect(decision(second) === "deny" || failOpen, command).toBe(true);
    }
  });

  it("stale files in the gate's directory and a long list of calls do not slow a decision", async () => {
    await enforceSetup();
    const calls = join(FLEET, "gate", "calls");
    await mkdir(calls, { recursive: true });
    const old = new Date(Date.now() - 3600_000);
    for (let i = 0; i < 10_000; i += 1000)
      await Promise.all(
        Array.from({ length: 1000 }, async (_, j) => {
          const file = join(calls, `s${i + j}@toolu_${i + j}`);
          await writeFile(file, "shadow 1\n");
          await utimes(file, old, old);
        })
      );
    // A ledger far over its size, with stamps from the future (the clock went back)
    const line = `${"0".repeat(32)} tally ${Date.now() + 86_400_000}\n`;
    await writeFile(join(FLEET, "gate", "calls.log"), line.repeat(40_000));
    for (const [command, id] of [
      ["git push origin main", "toolu_stale_push"],
      ["rm .claude/settings.local.json", "toolu_stale_tamper"],
    ]) {
      const r = await start("enforce", preToolUse(MAIN, "Bash", { command }, id)).done;
      expect(decision(r), command).toBe("deny");
      expect(r.ms, command).toBeLessThan(3000);
    }
    const read = await start("shadow", preToolUse(MAIN, "Read", {}, "toolu_stale_read")).done;
    expect(read.ms).toBeLessThan(3000);
    expect((await tallyLines()).filter((l) => l === "Read")).toHaveLength(1);
  });

  it("a hook stopped and killed during a call loses no record when another hook of the call runs", async () => {
    expect((await gate(["init"])).code).toBe(0);
    expect((await gate(["install", MAIN])).code).toBe(0);
    for (const [tool, input, id] of [
      ["Read", { file_path: "README" }, "toolu_kill_read"],
      ["Bash", { command: "git push origin main" }, "toolu_kill_push"],
    ] as const) {
      const stdin = preToolUse(MAIN, tool, input, id);
      const first = start("shadow", stdin);
      // Stopped while it works on the call
      await after(60);
      first.child.kill("SIGSTOP");
      const second = await start("shadow", stdin).done;
      expect(second.code).toBe(0);
      first.child.kill("SIGKILL");
      await first.done;
    }
    expect((await tallyLines()).filter((l) => l === "Read").length).toBeGreaterThanOrEqual(1);
    expect((await events()).length).toBeGreaterThanOrEqual(1);
  });

  it("no enforcing hook runs past the entry's 60 s timeout, also when the hook it ran beside is killed", async () => {
    await enforceSetup();
    const policyFile = join(FLEET, "gate", "policy.json");
    const policy = await readJson(policyFile);
    (policy.gate as { waitSeconds: number }).waitSeconds = 45;
    await writeFile(policyFile, JSON.stringify(policy, null, 2));
    expect((await gateIn(["sign", "--passphrase-stdin"], `${PASS}\n`)).code).toBe(0);
    const stdin = preToolUse(MAIN, "Bash", { command: "git push origin main" }, "toolu_wait");
    const first = start("enforce", stdin);
    await after(150);
    const second = start("enforce", stdin);
    setTimeout(() => first.child.kill("SIGKILL"), 40_000);
    const r = await second.done;
    await first.done;
    expect(decision(r)).toBe("deny");
    expect(r.ms).toBeLessThan(55_000);
  }, 120_000);

  it("give the same decision in enforce mode, create one request and use one approval once", async () => {
    expect((await gate(["init"])).code).toBe(0);
    expect((await gateIn(["key", "init", "--passphrase-stdin"], `${PASS}\n`)).code).toBe(0);
    const mode = await gateIn(
      ["mode", "push-merge-main", "enforce", "--passphrase-stdin"],
      `${PASS}\n`
    );
    expect(mode.code, mode.stderr).toBe(0);
    expect((await gate(["install", "--enforce", MAIN])).code).toBe(0);
    const command = await gateCommand(settingsOf(MAIN));
    const push = { command: "git push origin main" };

    const first = await together([command, command], preToolUse(MAIN, "Bash", push, "toolu_e1"));
    expect(first.map(decision)).toEqual(["deny", "deny"]);
    expect(first[0].stdout).toBe(first[1].stdout);
    expect(await allEvents("GATE_APPROVAL_REQUESTED")).toHaveLength(1);
    expect(await allEvents("GATE_ENFORCED")).toHaveLength(1);
    const id = /Approval (gate-[0-9a-f]{8})/.exec(first[0].stdout)?.[1];
    expect(id).toBeDefined();
    const approved = await gateIn(["approve", String(id), "--passphrase-stdin"], `${PASS}\n`);
    expect(approved.code, approved.stderr).toBe(0);

    // The retry, seen by both hooks: both let it through, the approval is used once
    const retry = await together([command, command], preToolUse(MAIN, "Bash", push, "toolu_e2"));
    expect(retry.map(decision)).toEqual([undefined, undefined]);
    expect(await allEvents("GATE_APPROVAL_CONSUMED")).toHaveLength(1);
    expect(await allEvents("GATE_ENFORCED")).toHaveLength(2);
    // A later call asks anew
    const later = await together([command, command], preToolUse(MAIN, "Bash", push, "toolu_e3"));
    expect(later.map(decision)).toEqual(["deny", "deny"]);
    expect(await allEvents("GATE_APPROVAL_REQUESTED")).toHaveLength(2);
    // A call in no enforced class is counted once too, while the hooks overlap
    const read = preToolUse(MAIN, "Read", { file_path: "x" }, "toolu_e4");
    await together([command, command], read);
    const counted = await writers(read, "tally");
    expect(onceWhileOverlapping(counted)).toBe(true);
    expect((await tallyLines()).filter((l) => l === "Read")).toHaveLength(counted.length);
  });

  it("a shadow and an enforcing hook together: the enforcing one decides, the call is recorded once of each kind", async () => {
    expect((await gate(["init"])).code).toBe(0);
    expect((await gateIn(["key", "init", "--passphrase-stdin"], `${PASS}\n`)).code).toBe(0);
    expect(
      (await gateIn(["mode", "push-merge-main", "enforce", "--passphrase-stdin"], `${PASS}\n`)).code
    ).toBe(0);
    const wt = join(BASE, "wt");
    git(MAIN, "worktree", "add", "-q", wt, "-b", "wt");
    expect((await gate(["install", "--enforce", MAIN])).code).toBe(0);
    expect((await gate(["install", MAIN])).code).toBe(0);
    const shadow = await gateCommand(settingsOf(MAIN));
    const enforcing = await gateCommand(settingsOf(wt));
    expect(enforcing).toContain("--enforce");
    for (let round = 0; round < 3; round++) {
      const outputs = await together(
        [shadow, enforcing],
        preToolUse(wt, "Bash", { command: "git push origin main" }, `toolu_m${round}`)
      );
      expect(outputs.map(decision)).toEqual([undefined, "deny"]);
    }
    expect(await allEvents("GATE_APPROVAL_REQUESTED")).toHaveLength(1);
    expect(await allEvents("GATE_ENFORCED")).toHaveLength(3);
    expect((await events()).length).toBeLessThanOrEqual(3);
    const read = preToolUse(wt, "Read", {}, "toolu_m_read");
    await together([shadow, enforcing], read);
    const counted = await writers(read, "tally");
    expect(onceWhileOverlapping(counted)).toBe(true);
    expect((await tallyLines()).filter((l) => l === "Read")).toHaveLength(counted.length);
  });
});
