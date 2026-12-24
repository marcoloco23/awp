import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  callKey,
  callRecorded,
  localDay,
  noteRecorded,
  repoIdentity,
  tallyCall,
  trimCallLedger,
  userScopeAllows,
} from "./gate-fast.js";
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
      // A backslash is part of a POSIX name, not a separator
      ...(process.platform === "win32" ? [] : [["a\\b", `a\\\\b/${P}`]]),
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
  const input = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    session_id: "s1",
    tool_use_id: "toolu_1",
    tool_name: "Bash",
    tool_input: { command: "git push origin main" },
    cwd: "/repo",
    ...over,
  });
  const gateDir = async (): Promise<string> => {
    const fleet = join(base, "fleet");
    await mkdir(join(fleet, "gate", "tally"), { recursive: true });
    return fleet;
  };
  const tallied = async (fleet: string): Promise<string[]> =>
    (
      await readFile(join(fleet, "gate", "tally", `${localDay(new Date())}.log`), "utf-8").catch(
        () => ""
      )
    )
      .split("\n")
      .filter(Boolean);

  it("names a call by its raw ids, tool, input and directory", () => {
    const key = callKey(input());
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(callKey(input())).toBe(key);
    // Ids that a cleaned name would make equal stay apart
    const ids = ["a/b", "a@b", "a b", "a_b"];
    expect(new Set(ids.map((id) => callKey(input({ tool_use_id: id })))).size).toBe(4);
    expect(new Set(ids.map((id) => callKey(input({ session_id: id })))).size).toBe(4);
    // Another call with the same ids is another call
    for (const over of [
      { tool_name: "Read" },
      { tool_input: { command: "git push origin feature" } },
      { cwd: "/repo/wt" },
    ])
      expect(callKey(input(over))).not.toBe(key);
    expect(callKey(input({ tool_use_id: undefined }))).toBeUndefined();
    expect(callKey(input({ tool_use_id: "" }))).toBeUndefined();
  });

  it("counts a call once for the hooks that started before it was counted, and every call without a key", async () => {
    const fleet = await gateDir();
    const key = callKey(input()) as string;
    // Two hooks of one call, both started before either counted it
    const started = Date.now() - 1;
    expect(tallyCall(fleet, "Read", key, started)).toBe(true);
    expect(tallyCall(fleet, "Read", key, started)).toBe(false);
    tallyCall(fleet, "Read", callKey(input({ tool_use_id: "toolu_2" })), started);
    tallyCall(fleet, "Read", undefined);
    tallyCall(fleet, "Read", undefined);
    expect(await tallied(fleet)).toEqual(["Read", "Read", "Read", "Read"]);
    // A hook that starts after the process that counted it exited counts it again, as before
    const ledger = join(fleet, "gate", "calls.log");
    await writeFile(ledger, `${await readFile(ledger, "utf-8")}end ${process.pid} ${Date.now()}\n`);
    await new Promise((r) => setTimeout(r, 5));
    tallyCall(fleet, "Read", key, Date.now());
    expect(await tallied(fleet)).toHaveLength(5);
    // While that process runs, a hook started after the count still finds it
    expect(tallyCall(fleet, "Read", key, Date.now())).toBe(false);
    expect(await tallied(fleet)).toHaveLength(5);
    // What was recorded is kept apart by kind
    expect(callRecorded(fleet, key, "tally", started)).toBe(true);
    expect(callRecorded(fleet, key, "observed", started)).toBe(false);
    noteRecorded(fleet, key, "observed");
    expect(callRecorded(fleet, key, "observed", started)).toBe(true);
  });

  it("matches no record from before the hook started or from a clock far ahead, and counts when the list cannot be locked", async () => {
    const fleet = await gateDir();
    const key = callKey(input()) as string;
    const ledger = join(fleet, "gate", "calls.log");
    const started = Date.now() - 1;
    // Written by a process that exited before this hook started, by one that would have run
    // past its timeout, or a day ahead by a clock that went back
    await writeFile(
      ledger,
      `${key} tally ${started - 50} 1\nend 1 ${started - 10}\n` +
        `${key} tally ${started - 120_000} 2\n` +
        `${key} observed ${started + 86_400_000} 3\n`
    );
    expect(callRecorded(fleet, key, "tally", started)).toBe(false);
    expect(callRecorded(fleet, key, "observed", started)).toBe(false);
    // A lock held by a process that is gone is broken
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(join(fleet, "gate", "calls.lock"), JSON.stringify({ pid: dead }));
    expect(tallyCall(fleet, "Read", key, started)).toBe(true);
    expect(tallyCall(fleet, "Read", key, started)).toBe(false);
    // A lock held by a running process: after a short wait the call is counted anyway
    await writeFile(join(fleet, "gate", "calls.lock"), JSON.stringify({ pid: process.ppid }));
    const before = Date.now();
    tallyCall(fleet, "Read", key, started);
    expect(Date.now() - before).toBeLessThan(1000);
    expect(await tallied(fleet)).toEqual(["Read", "Read"]);
    expect(callRecorded(fleet, key, "tally", started)).toBe(false);
    await rm(join(fleet, "gate", "calls.lock"));
    // A workspace that cannot be written: counted as before
    const file = join(base, "not-a-dir");
    await writeFile(file, "");
    expect(callRecorded(file, key, "tally", started)).toBe(false);
  });

  it("breaks a lock it cannot read once it is old, and gives up at once on a directory, noting it once", async () => {
    const fleet = await gateDir();
    const key = callKey(input()) as string;
    const lock = join(fleet, "gate", "calls.lock");
    const started = Date.now() - 1;
    for (const content of ["garbage", "", "null", "{}"]) {
      await writeFile(lock, content);
      const old = new Date(Date.now() - 10_000);
      await utimes(lock, old, old);
      const k = `${key.slice(0, 30)}${content.length}x`;
      tallyCall(fleet, "Read", k, started);
      // Counted under the lock: the list holds it
      expect(callRecorded(fleet, k, "tally", started), content).toBe(true);
    }
    // Fresh and unreadable: not broken yet; the call is counted after the short wait
    await writeFile(lock, "garbage");
    const before = Date.now();
    tallyCall(fleet, "Read", key, started);
    expect(Date.now() - before).toBeLessThan(1000);
    expect(callRecorded(fleet, key, "tally", started)).toBe(false);
    await rm(lock);
    // A directory: no wait at all, and one line in the log
    await mkdir(lock);
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) tallyCall(fleet, "Read", key, started);
    expect(performance.now() - t0).toBeLessThan(200);
    const log = await readFile(join(fleet, "gate", "hook.log"), "utf-8");
    expect(log.match(/calls\.lock is a directory/g)).toHaveLength(1);
  });

  it("writes a process's end line when it exits, also when it is ended with SIGTERM", async () => {
    const fleet = await gateDir();
    const dist = join(dirname(fileURLToPath(import.meta.url)), "../../dist/lib/gate-fast.js");
    const key = callKey(input()) as string;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(dist)}); m.tallyCall(${JSON.stringify(fleet)}, "Read", ${JSON.stringify(key)}); console.log("counted"); setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    await new Promise<void>((resolve) => child.stdout?.once("data", () => resolve()));
    child.kill("SIGTERM");
    await new Promise((resolve) => child.on("close", resolve));
    const lines = (await readFile(join(fleet, "gate", "calls.log"), "utf-8")).split("\n");
    expect(lines[0]).toMatch(new RegExp(`^${key} tally \\d+ ${child.pid}$`));
    expect(lines[1]).toMatch(new RegExp(`^end ${child.pid} \\d+$`));
  });

  it("cuts the list back after its size, reading a bounded part, and keeps the recent calls", async () => {
    const fleet = await gateDir();
    const ledger = join(fleet, "gate", "calls.log");
    const key = callKey(input()) as string;
    const started = Date.now() - 1;
    const old = `${"1".repeat(32)} tally ${Date.now() - 3600_000}\n`;
    const ahead = `${"2".repeat(32)} tally ${Date.now() + 86_400_000}\n`;
    await writeFile(ledger, old.repeat(50_000) + ahead.repeat(1000));
    noteRecorded(fleet, key, "tally");
    // Too large to be read before an answer: not found, so recorded again
    expect(callRecorded(fleet, key, "tally", started)).toBe(false);
    trimCallLedger(fleet);
    const left = (await readFile(ledger, "utf-8")).split("\n").filter(Boolean);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(new RegExp(`^${key} tally \\d+ ${process.pid}$`));
    expect(callRecorded(fleet, key, "tally", started)).toBe(true);
    // Under its size: left alone
    trimCallLedger(fleet);
    expect((await readFile(ledger, "utf-8")).split("\n").filter(Boolean)).toHaveLength(1);
  });
});
