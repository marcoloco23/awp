import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callsDir, claimCall, repoIdentity, userScopeAllows } from "./gate-fast.js";
import { parseGateSettings, projectGateFor } from "./gate-enforce-fast.js";
import {
  addIncludeLines,
  includeCovers,
  includePattern,
  INCLUDE_NOTE,
  INCLUDE_NOTE_CREATED,
  parseWorktreeList,
  removeIncludeLines,
  repoLayout,
  worktreeIncludeState,
} from "./gate-worktrees.js";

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

describe(".worktreeinclude", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    // The library's own git calls: no configuration of this machine
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      TMPDIR: base,
      HOME: base,
    });
  });
  afterEach(() => {
    for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "TMPDIR", "HOME"])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  });

  const P = ".claude/settings.local.json";

  it.each<[string, string | undefined]>([
    ["no file", undefined],
    ["an empty file", ""],
    ["a file with a line end", ".env\n"],
    ["a file without a final line end", ".env"],
    ["a file with CRLF line ends", ".env\r\nsecrets.json\r\n"],
    ["a file with CRLF and no final line end", ".env\r\nsecrets.json"],
    ["a file with comments and blank lines", "# local files\n\n.env\n"],
  ])("adds the gate's two lines to %s and takes exactly them out again", (_name, before) => {
    const after = addIncludeLines(before, P);
    expect(after.split(/\r?\n/)).toContain(P);
    if (before !== undefined && before !== "") expect(after.startsWith(before)).toBe(true);
    if (before?.includes("\r\n")) expect(after.slice(before.length)).not.toMatch(/[^\r]\n/);
    expect(after.endsWith("\n")).toBe(
      before === undefined || before === "" || before.endsWith("\n")
    );
    expect(removeIncludeLines(after, P)).toEqual({ removed: true, text: before });
  });

  it("marks a file it created, and deletes it only when nothing else is left in it", () => {
    const created = addIncludeLines(undefined, P);
    expect(created).toBe(`${INCLUDE_NOTE_CREATED}\n${P}\n`);
    const two = addIncludeLines(created, "api/.claude/settings.local.json");
    // A second project in a file that holds only the gate's lines: still the gate's file
    expect(two).toBe(`${created}${INCLUDE_NOTE_CREATED}\napi/.claude/settings.local.json\n`);
    expect(removeIncludeLines(two, P).text).toBe(
      `${INCLUDE_NOTE_CREATED}\napi/.claude/settings.local.json\n`
    );
    expect(
      removeIncludeLines(
        removeIncludeLines(two, P).text as string,
        "api/.claude/settings.local.json"
      )
    ).toEqual({ removed: true, text: undefined });
    // Somebody added a line: the file stays, holding what they wrote
    expect(removeIncludeLines(`${created}.env\n`, P)).toEqual({ removed: true, text: ".env\n" });
    // An empty file that was there before is not the gate's
    expect(addIncludeLines("", P)).toBe(`${INCLUDE_NOTE}\n${P}\n`);
    expect(removeIncludeLines(addIncludeLines("", P), P).text).toBe("");
    // Lines that only look alike are left alone
    expect(removeIncludeLines(`${P}\n`, P)).toEqual({ removed: false, text: `${P}\n` });
    expect(removeIncludeLines(`${INCLUDE_NOTE}\nother\n`, P).removed).toBe(false);
  });

  it("asks git whether a pattern already names the path", () => {
    expect(includeCovers(".env\n", P)).toBe(false);
    expect(includeCovers(`${P}\n`, P)).toBe(true);
    expect(includeCovers(`/${P}\n`, P)).toBe(true);
    expect(includeCovers("**/.claude/settings.local.json\n", `api/${P}`)).toBe(true);
    expect(includeCovers(".claude/\n", P)).toBe(true);
    expect(includeCovers(".claude/*.json\r\n", P)).toBe(true);
    expect(includeCovers(`${P}\n!${P}\n`, P)).toBe(false);
    // Anchored: the root's line does not name a subdirectory's file
    expect(includeCovers(`${P}\n`, `api/${P}`)).toBe(false);
  });

  it("writes a subdirectory with gitignore's special characters escaped", async () => {
    for (const [dir, pattern] of [
      ["api", `api/${P}`],
      ["#notes", `\\#notes/${P}`],
      ["a[1]*?", `a\\[1]\\*\\?/${P}`],
    ]) {
      await mkdir(join(main, dir), { recursive: true });
      const layout = repoLayout(join(main, dir));
      if (!layout) throw new Error(`no layout for ${dir}`);
      const line = includePattern(layout);
      expect(line).toBe(pattern);
      expect(includeCovers(`${line}\n`, `${dir}/${P}`)).toBe(true);
    }
  });

  it("says whether the worktrees Claude Code creates get the settings file", async () => {
    const layout = repoLayout(main);
    if (!layout) throw new Error("no layout");
    const file = join(main, ".worktreeinclude");
    expect(worktreeIncludeState(layout)).toMatchObject({ covered: false, file, line: P });
    await writeFile(file, ".env\n");
    expect(worktreeIncludeState(layout).reason).toContain("does not list");
    await writeFile(file, `${P}\n`);
    expect(worktreeIncludeState(layout).reason).toContain("git does not ignore");
    await writeFile(join(main, ".gitignore"), ".claude/\n");
    expect(worktreeIncludeState(layout)).toEqual({ covered: true, file, line: P });
    git(main, "add", ".worktreeinclude");
    expect(worktreeIncludeState(layout)).toEqual({ covered: true, file, line: P, tracked: true });
  });
});

describe("one tool call, several hook processes", () => {
  it("lets the first process take a call, and a later call with the same ids take it over", async () => {
    const fleet = join(base, "fleet");
    const now = Date.now();
    const first = claimCall(fleet, "s1", "toolu_1", "enforce", { startedAt: now });
    expect(first).toMatchObject({ own: true });
    if (!first?.own) throw new Error("not taken");
    first.finish("the answer");
    // A second hook that started before the first had finished gets its answer
    expect(claimCall(fleet, "s1", "toolu_1", "shadow", { startedAt: now - 1 })).toMatchObject({
      own: false,
      kind: "enforce",
      pid: process.pid,
      finished: { output: "the answer" },
    });
    // Started after the first had finished: another call with the same ids
    expect(
      claimCall(fleet, "s1", "toolu_1", "shadow", { startedAt: Date.now() + 1000 })
    ).toMatchObject({ own: true });
    // Another session, or another call, is another claim
    expect(claimCall(fleet, "s2", "toolu_1", "shadow")).toMatchObject({ own: true });
    expect(claimCall(fleet, "s1", "toolu_2", "shadow")).toMatchObject({ own: true });
  });

  it("takes over the call of a process that died without finishing, never one that is running", async () => {
    const fleet = join(base, "fleet");
    await mkdir(callsDir(fleet), { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(join(callsDir(fleet), "s1@toolu_dead"), `enforce ${dead}\n`);
    expect(claimCall(fleet, "s1", "toolu_dead", "enforce")).toMatchObject({ own: true });
    await writeFile(join(callsDir(fleet), "s1@toolu_live"), `enforce ${process.ppid}\n`);
    expect(claimCall(fleet, "s1", "toolu_live", "shadow")).toMatchObject({
      own: false,
      pid: process.ppid,
    });
  });

  it("says it cannot tell when the workspace cannot be written", async () => {
    const file = join(base, "not-a-dir");
    await writeFile(file, "");
    expect(claimCall(file, "s1", "toolu_1", "shadow")).toBeUndefined();
  });
});
