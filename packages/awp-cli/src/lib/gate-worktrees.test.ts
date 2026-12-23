import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoIdentity, userScopeAllows } from "./gate-fast.js";
import { parseGateSettings, projectGateFor } from "./gate-enforce-fast.js";
import { parseWorktreeList, repoLayout } from "./gate-worktrees.js";

let base: string;
let main: string;
const gitEnv = {
  ...process.env,
  HOME: tmpdir(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    env: gitEnv,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "awp-gate-wt-unit-")));
  main = join(base, "repo");
  await mkdir(main);
  git(main, "init", "-q", "-b", "main");
  git(main, "commit", "-q", "--allow-empty", "-m", "start");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("a worktree belongs to its project", () => {
  it.each([
    ["without an origin", undefined],
    ["with an origin", "git@github.com:acme/webapp.git"],
  ])("for the project's own modes, also outside the project directory, %s", (_, origin) => {
    if (origin) git(main, "remote", "add", "origin", origin);
    const outside = join(base, "repo-feature");
    git(main, "worktree", "add", "-q", outside, "-b", "feature");
    const settings = parseGateSettings({
      gate: {
        projects: {
          [main]: { repoId: repoIdentity(main), modes: { "push-merge-main": "enforce" } },
        },
      },
    });
    expect(projectGateFor(settings, join(main, ".claude", "worktrees", "x"))?.modes).toEqual({
      "push-merge-main": "enforce",
    });
    expect(projectGateFor(settings, outside)?.modes).toEqual({ "push-merge-main": "enforce" });
    // Another repository without an origin is not the project
    const other = join(base, "other");
    execFileSync("mkdir", [other]);
    git(other, "init", "-q", "-b", "main");
    expect(projectGateFor(settings, other)).toBeUndefined();
  });
});

describe("repositories without an origin side by side", () => {
  /** A bare repository in `dir` with one commit on main, and a worktree of it at `wt` */
  function bareWithWorktree(dir: string, wt: string): void {
    git(base, "init", "-q", "--bare", "-b", "main", dir);
    const seed = `${dir}-seed`;
    git(base, "clone", "-q", dir, seed);
    git(seed, "commit", "-q", "--allow-empty", "-m", "seed");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(dir, "worktree", "add", "-q", wt, "main");
  }

  it("are two repositories: a project mode and a repository's identity do not reach the other", async () => {
    await mkdir(join(base, "srv"));
    const [a, b] = [join(base, "wt-a"), join(base, "wt-b")];
    bareWithWorktree(join(base, "srv", "a.git"), a);
    bareWithWorktree(join(base, "srv", "b.git"), b);
    expect(repoIdentity(a)).not.toBe(repoIdentity(b));
    const settings = parseGateSettings({
      gate: {
        projects: { [a]: { repoId: repoIdentity(a), modes: { "push-merge-main": "enforce" } } },
      },
    });
    expect(projectGateFor(settings, a)?.modes).toEqual({ "push-merge-main": "enforce" });
    expect(projectGateFor(settings, b)).toBeUndefined();
    // An entry written before, with the folder of the bare repositories as its identity
    const old = parseGateSettings({
      gate: {
        projects: {
          [a]: { repoId: `path:${join(base, "srv")}`, modes: { "push-merge-main": "enforce" } },
        },
      },
    });
    expect(projectGateFor(old, a)?.modes).toEqual({ "push-merge-main": "enforce" });
    expect(projectGateFor(old, b)).toBeUndefined();
  });

  it("keep the identity of an ordinary checkout: its main checkout's path", () => {
    const wt = join(base, "repo-wt");
    git(main, "worktree", "add", "-q", wt, "-b", "wt");
    expect(repoIdentity(wt)).toBe(`path:${main}`);
    expect(repoIdentity(main)).toBe(`path:${main}`);
  });
});

describe("repoLayout", () => {
  it("lists the main checkout first, marks a missing worktree, and gives the subdirectory", async () => {
    const gone = join(base, "gone");
    git(main, "worktree", "add", "-q", gone, "-b", "gone");
    await rm(gone, { recursive: true });
    await mkdir(join(main, "sub"));
    const layout = repoLayout(join(main, "sub"));
    expect(layout).toMatchObject({ top: main, rel: "sub", commonDir: join(main, ".git") });
    expect(layout?.worktrees).toEqual([
      { path: main, main: true, bare: false, prunable: false },
      { path: gone, main: false, bare: false, prunable: true },
    ]);
    expect(repoLayout(base)).toBeUndefined();
  });

  it("parses a bare repository's list", () => {
    expect(parseWorktreeList("worktree /r.git\0bare\0\0worktree /w\0HEAD 0\0detached\0\0")).toEqual(
      [
        { path: "/r.git", main: true, bare: true, prunable: false },
        { path: "/w", main: false, bare: false, prunable: false },
      ]
    );
  });
});

describe("userScopeAllows", () => {
  it("is true only in a listed repository, and stays out where the session's own settings run the project hook", async () => {
    const fleet = join(base, "fleet");
    await mkdir(join(fleet, "gate"), { recursive: true });
    const wt = join(base, "repo-wt");
    git(main, "worktree", "add", "-q", wt, "-b", "wt");
    const other = join(base, "other");
    await mkdir(other);
    git(other, "init", "-q", "-b", "main");
    await writeFile(join(fleet, "gate", "user-repos"), `${join(main, ".git")}\n`);
    const none = { CLAUDE_PROJECT_DIR: "" };
    expect(userScopeAllows(fleet, wt, none)).toBe(true);
    expect(userScopeAllows(fleet, main, none)).toBe(true);
    expect(userScopeAllows(fleet, other, none)).toBe(false);
    expect(userScopeAllows(fleet, base, none)).toBe(false);

    await mkdir(join(main, ".claude"));
    const shadowEntry = `'/n' '/e' >/dev/null 2>&1 || : # awp-shadow-gate`;
    await writeFile(
      join(main, ".claude", "settings.local.json"),
      JSON.stringify({ x: shadowEntry })
    );
    const started = { CLAUDE_PROJECT_DIR: join(main, "sub") };
    expect(userScopeAllows(fleet, wt, started)).toBe(false);
    // A shadow entry in the session's settings does not stand in for an enforcing user hook
    expect(userScopeAllows(fleet, wt, started, true)).toBe(true);
    const enforceEntry = `'/n' '/e' --enforce 2>/dev/null # awp-shadow-gate`;
    await writeFile(
      join(main, ".claude", "settings.local.json"),
      JSON.stringify({ x: enforceEntry })
    );
    expect(userScopeAllows(fleet, wt, started, true)).toBe(false);
  });
});
