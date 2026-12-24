/**
 * The worktrees of a project's repository, for `awp gate install`, `uninstall`
 * and `status`. A Claude Code session whose working directory is a linked
 * worktree reads the `.claude/settings.local.json` of that worktree, which git
 * does not copy because the file is not tracked, so the gate's hook entry is
 * written into every worktree, and a git `post-checkout` hook writes it into
 * the worktrees that `git worktree add` creates later.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";

/** One entry of `git worktree list` */
export interface GitWorktree {
  path: string;
  /** The first entry: the main checkout, or the repository itself when it is bare */
  main: boolean;
  bare: boolean;
  /** Git says the directory is gone; `git worktree prune` removes the entry */
  prunable: boolean;
}

/** Where a directory sits in its repository */
export interface RepoLayout {
  /** The git directory every worktree of the repository shares, as git prints it (resolved) */
  commonDir: string;
  /** The directory git runs hooks from: `<commonDir>/hooks` unless `core.hooksPath` says otherwise */
  hooksDir: string;
  /** Top of the checkout that contains the directory */
  top: string;
  /** The directory relative to `top`; "" for the top itself */
  rel: string;
  /** Main checkout first */
  worktrees: GitWorktree[];
}

/** Output of a git command; undefined when git is missing or fails */
function git(dir: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    });
  } catch {
    return undefined;
  }
}

/** `git worktree list --porcelain -z`, parsed */
export function parseWorktreeList(text: string): GitWorktree[] {
  const list: GitWorktree[] = [];
  let current: GitWorktree | undefined;
  for (const field of text.split("\0")) {
    if (field.startsWith("worktree ")) {
      current = { path: field.slice(9), main: list.length === 0, bare: false, prunable: false };
      list.push(current);
    } else if (current && field === "bare") current.bare = true;
    else if (current && (field === "prunable" || field.startsWith("prunable ")))
      current.prunable = true;
  }
  return list;
}

/** Whether git ignores `path` in `dir`; undefined when git cannot say */
export function gitIgnores(dir: string, path: string): boolean | undefined {
  const r = spawnSync("git", ["-C", dir, "check-ignore", "-q", "--", path], {
    stdio: "ignore",
    timeout: 15_000,
  });
  return r.status === 0 ? true : r.status === 1 ? false : undefined;
}

/** One path git prints, without the line end it adds; a path may itself hold line ends */
function gitPath(dir: string, args: string[]): string | undefined {
  const out = git(dir, ["rev-parse", "--path-format=absolute", ...args]);
  if (out === undefined || !out.endsWith("\n")) return undefined;
  const path = out.slice(0, -1);
  return isAbsolute(path) ? path : undefined;
}

/**
 * The repository of `dir` and its worktrees. Undefined when git is not there,
 * `dir` is not inside a work tree, or git cannot list the worktrees: the
 * caller then handles `dir` alone, as before worktrees were looked at.
 */
export function repoLayout(dir: string): RepoLayout | undefined {
  // One path per call: a path with a line end in it cannot be told apart in a list
  const commonDir = gitPath(dir, ["--git-common-dir"]);
  const top = commonDir && gitPath(dir, ["--show-toplevel"]);
  const hooksDir = top && gitPath(dir, ["--git-path", "hooks"]);
  if (!commonDir || !top || !hooksDir) return undefined;
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return undefined;
  }
  const rel = relative(top, real);
  if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
  const listed = git(dir, ["worktree", "list", "--porcelain", "-z"]);
  if (listed === undefined) return undefined;
  const worktrees = parseWorktreeList(listed);
  if (worktrees.length === 0) return undefined;
  // A submodule's git directory is listed as its main worktree: it is not a checkout
  for (const w of worktrees)
    if (w.path === commonDir || w.path.startsWith(`${commonDir}/`)) w.bare = true;
  return { commonDir, hooksDir, top, rel, worktrees };
}

/** The directory in a worktree that corresponds to the project directory */
export const inWorktree = (layout: RepoLayout, worktree: GitWorktree): string =>
  layout.rel === "" ? worktree.path : join(worktree.path, layout.rel);

/** The other worktrees of the repository, by path, each with the directory that corresponds to the project */
export function otherWorktrees(
  layout: RepoLayout
): { worktree: GitWorktree; dir: string; missing: boolean }[] {
  return layout.worktrees
    .filter((w) => !w.bare && w.path !== layout.top)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((worktree) => {
      const dir = inWorktree(layout, worktree);
      return { worktree, dir, missing: worktree.prunable || !existsSync(dir) };
    });
}

/** The main checkout's counterpart of the project directory; undefined for a bare repository */
export function mainCheckoutDir(layout: RepoLayout): string | undefined {
  const main = layout.worktrees[0];
  return main.bare ? undefined : inWorktree(layout, main);
}

// ─────────────────────────────────────────────────────────────────────────────
// git post-checkout hook for worktrees created later
// ─────────────────────────────────────────────────────────────────────────────

/** Marks the files of the worktree hook, so that install and uninstall find exactly them */
export const WORKTREE_HOOK_MARK = "# awp-gate-worktrees";
/** The script that writes the settings into a new worktree, next to git's hooks */
export const WORKTREE_SCRIPT = "awp-gate-worktree";

const shellQuote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;
const shellUnquote = (word: string): string => word.replace(/'\\''/g, "'");

/** Paths of the worktree hook in a repository: always in `<git dir>/hooks` */
export function worktreeHookPaths(layout: RepoLayout): {
  script: string;
  stub: string;
  /** False when `core.hooksPath` points git elsewhere: the gate then writes no hook */
  writable: boolean;
} {
  const dir = join(layout.commonDir, "hooks");
  return {
    script: join(dir, WORKTREE_SCRIPT),
    stub: join(dir, "post-checkout"),
    writable: layout.hooksDir === dir,
  };
}

/** The settings text per project directory (relative to the top, "." for the top) in a worktree script */
export function readWorktreeScript(text: string | undefined): Map<string, string> {
  const entries = new Map<string, string>();
  if (text === undefined || !text.includes(WORKTREE_HOOK_MARK)) return entries;
  for (const m of text.matchAll(/^awp_put '((?:[^']|'\\'')*)' '((?:[^']|'\\'')*)'$/gm))
    entries.set(shellUnquote(m[1]), shellUnquote(m[2]));
  return entries;
}

/**
 * The script that git's `post-checkout` hook runs. It acts only on the
 * checkout that `git worktree add` makes: the previous HEAD is all zeros, and
 * the checkout is a linked worktree, whose `.git` is a file pointing into
 * `<git dir>/worktrees/` (git runs the hook at the top of the worktree). It
 * writes the settings of each project directory into the new worktree when
 * that worktree has none there yet. It starts no git, prints nothing and exits 0.
 */
export function worktreeScript(entries: Map<string, string>): string {
  const lines = [...entries]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([rel, content]) => `awp_put ${shellQuote(rel)} ${shellQuote(content)}`);
  return [
    "#!/bin/sh",
    `${WORKTREE_HOOK_MARK}: writes the AWP gate's Claude Code hook entry into a worktree that`,
    "# `git worktree add` creates. Written by `awp gate install`, removed by `awp gate uninstall`.",
    '[ "$3" = 1 ] || exit 0',
    'case "$1" in *[!0]*) exit 0 ;; esac',
    "[ -f ./.git ] || exit 0",
    'awp_g=; read -r awp_g < ./.git || [ -n "$awp_g" ] || exit 0',
    "awp_p=${awp_g%/*}",
    "case $awp_p in */worktrees) ;; *) exit 0 ;; esac",
    "awp_put() {",
    "  awp_d=./$1",
    '  [ -d "$awp_d" ] || return 0',
    '  [ -e "$awp_d/.claude/settings.local.json" ] || [ -L "$awp_d/.claude/settings.local.json" ] && return 0',
    '  mkdir -p -- "$awp_d/.claude" && printf \'%s\' "$2" > "$awp_d/.claude/settings.local.json"',
    "}",
    ...lines,
    "exit 0",
    "",
  ].join("\n");
}

/** The `post-checkout` hook the gate writes when the repository has none */
export function worktreeStub(script: string): string {
  return [
    "#!/bin/sh",
    `${WORKTREE_HOOK_MARK}: written by \`awp gate install\`, removed by \`awp gate uninstall\``,
    worktreeChainLine(script),
    "",
  ].join("\n");
}

/** The line that runs the gate's script from a `post-checkout` hook somebody else wrote */
export const worktreeChainLine = (script: string): string =>
  `[ ! -f ${shellQuote(script)} ] || sh ${shellQuote(script)} "$@" || :`;

/** Text of a file; undefined when there is none or it cannot be read */
export function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return undefined;
  }
}

/** True when anything is at `path`, a link that points nowhere included */
export const occupied = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * Whether new worktrees get the hook entry of the project directory: the
 * script holds an entry for it and `post-checkout` runs the script. `entry` is
 * the settings text the script writes for it, to be compared with the project's.
 */
export function worktreeHookState(layout: RepoLayout): {
  covered: boolean;
  /** Why not, and what to do */
  reason?: string;
  /** The script or the gate's own `post-checkout` is not what the gate writes */
  modified?: string;
  entry?: string;
  script: string;
  stub: string;
} {
  const { script, stub, writable } = worktreeHookPaths(layout);
  if (!writable)
    return {
      covered: false,
      reason: `core.hooksPath sends git's hooks to ${layout.hooksDir}; the gate writes no hook there`,
      script,
      stub,
    };
  const text = readText(script);
  const entries = readWorktreeScript(text);
  const entry = entries.get(layout.rel === "" ? "." : layout.rel);
  if (entry === undefined)
    return {
      covered: false,
      reason:
        text === undefined || entries.size === 0
          ? `no gate entry in ${script}`
          : `${script} has no entry for this directory`,
      ...(text !== undefined && text !== worktreeScript(entries)
        ? { modified: `${script} is not what the gate wrote` }
        : {}),
      script,
      stub,
    };
  const hook = readText(stub);
  const modified =
    text !== worktreeScript(entries)
      ? `${script} is not what the gate wrote`
      : hook !== undefined && hook.includes(WORKTREE_HOOK_MARK) && hook !== worktreeStub(script)
        ? `${stub} is not what the gate wrote`
        : undefined;
  const base = { entry, script, stub, ...(modified ? { modified } : {}) };
  if (hook === undefined)
    return {
      covered: false,
      reason: occupied(stub) ? `${stub} cannot be read` : `${stub} is missing`,
      ...base,
    };
  if (!hook.includes(WORKTREE_HOOK_MARK) && !hook.includes(script))
    return {
      covered: false,
      reason: `${stub} is not the gate's and does not run ${script}`,
      ...base,
    };
  return { covered: modified === undefined, ...(modified ? { reason: modified } : {}), ...base };
}

// ─────────────────────────────────────────────────────────────────────────────
// .worktreeinclude for the worktrees Claude Code creates
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The file in the main checkout's root that lists the git-ignored files Claude
 * Code copies into each worktree it creates (`--worktree`, subagent worktrees).
 * Claude Code creates those without a checkout, so git's `post-checkout` does
 * not run for them.
 */
export const WORKTREE_INCLUDE = ".worktreeinclude";
/** The comment above the gate's line, when the file was there before */
export const INCLUDE_NOTE =
  "# awp-gate: Claude Code copies the gate's hook entry into the worktrees it creates; awp gate uninstall removes this line and the next";
/** The comment above the gate's line, when the file held nothing else */
export const INCLUDE_NOTE_CREATED =
  "# awp-gate: created by awp gate install so that Claude Code copies the gate's hook entry into the worktrees it creates; awp gate uninstall removes this line and the next, and the file once nothing else is in it";

/** The project's settings file, relative to the top of the checkout, with `/` (a backslash separates only on Windows) */
export const includePath = (layout: RepoLayout): string =>
  layout.rel === ""
    ? ".claude/settings.local.json"
    : `${process.platform === "win32" ? layout.rel.split("\\").join("/") : layout.rel}/.claude/settings.local.json`;

/** The settings path as a `.gitignore` pattern; undefined for a path no pattern can name */
export function includePattern(layout: RepoLayout): string | undefined {
  const path = includePath(layout);
  if (/[\r\n]/.test(path)) return undefined;
  return path.replace(/[\\*?[]/g, "\\$&").replace(/^[#!]/, "\\$&");
}

/** The main checkout, where Claude Code reads `.worktreeinclude`; undefined for a bare repository */
export function includeFile(layout: RepoLayout): string | undefined {
  const main = layout.worktrees[0];
  return main.bare ? undefined : join(main.path, WORKTREE_INCLUDE);
}

/** The line end of a text: CRLF when it has one, else LF */
const lineEnd = (text: string): string => (text.includes("\r\n") ? "\r\n" : "\n");

/** The text split into lines, each with its own line end ("" for a last line without one) */
function linesOf(text: string): { line: string; end: string }[] {
  const out: { line: string; end: string }[] = [];
  for (const m of text.matchAll(/([^\n]*?)(\r?\n|$)/g)) {
    if (m[0] === "" && m.index === text.length) break;
    out.push({ line: m[1], end: m[2] });
  }
  return out;
}

/**
 * The text with the gate's two lines appended: its note and `pattern`. The
 * file's line end is kept, and so is a missing line end at its end: the
 * gate's line then has none either, so that removing it gives the text back.
 * `undefined` is a file that does not exist yet.
 */
export function addIncludeLines(text: string | undefined, pattern: string): string {
  if (text === undefined) return `${INCLUDE_NOTE_CREATED}\n${pattern}\n`;
  if (text === "") return `${INCLUDE_NOTE}\n${pattern}\n`;
  const eol = lineEnd(text);
  // Only the gate's lines so far, one of them in a file it created: this file is the gate's too
  const ours = gateIncludeBlocks(text);
  const note =
    ours.length > 0 && ours.some((b) => b.created) && ours.length * 2 === linesOf(text).length
      ? INCLUDE_NOTE_CREATED
      : INCLUDE_NOTE;
  const ended = text.endsWith("\n");
  return `${text}${ended ? "" : eol}${note}${eol}${pattern}${ended ? eol : ""}`;
}

/** The gate's blocks in a `.worktreeinclude`: the note line, the pattern after it, and which note */
function gateIncludeBlocks(text: string): { index: number; pattern: string; created: boolean }[] {
  const lines = linesOf(text);
  const blocks: { index: number; pattern: string; created: boolean }[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    const created = lines[i].line === INCLUDE_NOTE_CREATED;
    if (created || lines[i].line === INCLUDE_NOTE)
      blocks.push({ index: i, pattern: lines[i + 1].line, created });
  }
  return blocks;
}

/**
 * The text without the gate's two lines for `pattern`. `removed` is false when
 * they are not there; `text` is undefined when the file is to be deleted: the
 * gate created it and nothing else is left in it.
 */
export function removeIncludeLines(
  text: string,
  pattern: string
): { removed: boolean; text: string | undefined } {
  const block = gateIncludeBlocks(text).find((b) => b.pattern === pattern);
  if (!block) return { removed: false, text };
  const lines = linesOf(text);
  const last = lines[block.index + 1];
  // The gate's line was the last one and had no line end: the line before it gave its up
  if (last.end === "" && block.index > 0) lines[block.index - 1].end = "";
  lines.splice(block.index, 2);
  const rest = lines.map((l) => l.line + l.end).join("");
  return { removed: true, text: rest === "" && block.created ? undefined : rest };
}

/**
 * Whether the patterns of a `.worktreeinclude` text name `path` (relative to
 * the checkout's top), as git reads `.gitignore` patterns: asked of git in an
 * empty repository of its own, so that no other ignore file counts.
 * Undefined when git cannot say.
 */
export function includeCovers(text: string, path: string): boolean | undefined {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "awp-gate-include-"));
    if (git(dir, ["init", "-q"]) === undefined) return undefined;
    writeFileSync(join(dir, ".gitignore"), text);
    const r = spawnSync(
      "git",
      ["-C", dir, "-c", "core.excludesFile=", "check-ignore", "-q", "--no-index", "--", path],
      { stdio: "ignore", timeout: 15_000 }
    );
    return r.status === 0 ? true : r.status === 1 ? false : undefined;
  } catch {
    return undefined;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether this process may write a file that is there */
export function writable(file: string): boolean {
  try {
    accessSync(file, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * A settings file of a worktree of the repository that git ignores through
 * `pattern` in `info/exclude` and nothing else: it shows in `git status` once
 * that line is gone. Undefined when there is none, or git cannot tell.
 */
export function settingsHeldByExclude(layout: RepoLayout, pattern: string): string | undefined {
  for (const wt of layout.worktrees) {
    if (wt.bare || !existsSync(wt.path)) continue;
    const listed = spawnSync(
      "git",
      [
        "-C",
        wt.path,
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--",
        ":(glob)**/.claude/settings.local.json",
      ],
      { encoding: "utf-8", timeout: 15_000 }
    );
    if (listed.status !== 0) continue;
    for (const rel of listed.stdout.split("\0").filter(Boolean)) {
      const why = spawnSync("git", ["-C", wt.path, "check-ignore", "-v", "-z", "--stdin"], {
        input: `${rel}\0`,
        encoding: "utf-8",
        timeout: 15_000,
      });
      // `<source> NUL <line number> NUL <pattern> NUL <path> NUL`
      const [source, , matched] = why.stdout?.split("\0") ?? [];
      if (why.status === 0 && matched === pattern && /info[/\\]exclude$/.test(source))
        return join(wt.path, rel);
    }
  }
  return undefined;
}

/** Whether git tracks `path` in the checkout `dir`; undefined when git cannot say */
export function gitTracks(dir: string, path: string): boolean | undefined {
  const r = spawnSync("git", ["-C", dir, "ls-files", "--error-unmatch", "--", path], {
    stdio: "ignore",
    timeout: 15_000,
  });
  return r.status === 0 ? true : r.status === 1 ? false : undefined;
}

/** Whether the worktrees Claude Code creates get the project's settings file */
export interface IncludeState {
  covered: boolean;
  /** `<main checkout>/.worktreeinclude`; undefined for a bare repository */
  file?: string;
  /** The line the file needs */
  line?: string;
  /** The file is tracked: the gate does not change it, a person adds the line */
  tracked?: boolean;
  /** The file is read-only: the gate does not change it, a person adds the line */
  readOnly?: boolean;
  /** Git does not ignore the settings file: a person has to ignore it, then install again */
  notIgnored?: boolean;
  /** Why not */
  reason?: string;
}

/**
 * Whether `.worktreeinclude` of the main checkout lists the project's settings
 * file, and git ignores that file there (Claude Code copies only ignored files).
 */
export function worktreeIncludeState(layout: RepoLayout): IncludeState {
  const file = includeFile(layout);
  if (file === undefined)
    return {
      covered: false,
      reason: "a bare repository has no main checkout to hold a .worktreeinclude",
    };
  const line = includePattern(layout);
  if (line === undefined)
    return { covered: false, file, reason: "the project's path cannot be written as a pattern" };
  const main = dirname(file);
  const tracked = gitTracks(main, WORKTREE_INCLUDE) === true ? { tracked: true } : {};
  const text = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readText(file) : undefined;
  if (text === undefined || includeCovers(text, includePath(layout)) !== true)
    return {
      covered: false,
      file,
      line,
      ...tracked,
      ...(text !== undefined && !writable(file) ? { readOnly: true } : {}),
      reason:
        text === undefined
          ? occupied(file)
            ? `${file} is not a file the gate can read`
            : `${file} is missing`
          : `${file} does not list ${line}`,
    };
  if (gitIgnores(main, includePath(layout)) !== true)
    return {
      covered: false,
      file,
      line,
      ...tracked,
      notIgnored: true,
      reason: `git does not ignore ${includePath(layout)}, and Claude Code copies only ignored files`,
    };
  return { covered: true, file, line, ...tracked };
}
