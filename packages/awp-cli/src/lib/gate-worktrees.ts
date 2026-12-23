/**
 * The worktrees of a project's repository, for `awp gate install`, `uninstall`
 * and `status`. A Claude Code session whose working directory is a linked
 * worktree reads the `.claude/settings.local.json` of that worktree, which git
 * does not copy because the file is not tracked, so the gate's hook entry is
 * written into every worktree, and a git `post-checkout` hook writes it into
 * the worktrees that `git worktree add` creates later.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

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

/**
 * The repository of `dir` and its worktrees. Undefined when git is not there,
 * `dir` is not inside a work tree, or git cannot list the worktrees: the
 * caller then handles `dir` alone, as before worktrees were looked at.
 */
export function repoLayout(dir: string): RepoLayout | undefined {
  const paths = git(dir, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
    "--show-toplevel",
    "--git-path",
    "hooks",
  ])?.split("\n");
  if (!paths || paths.length < 3 || paths.slice(0, 3).some((p) => !isAbsolute(p))) return undefined;
  const [commonDir, top, hooksDir] = paths;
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

/** Paths of the worktree hook in a repository */
export function worktreeHookPaths(layout: RepoLayout): {
  script: string;
  stub: string;
  /** False when `core.hooksPath` points git elsewhere: the gate then writes no hook */
  writable: boolean;
} {
  return {
    script: join(layout.hooksDir, WORKTREE_SCRIPT),
    stub: join(layout.hooksDir, "post-checkout"),
    writable: layout.hooksDir === join(layout.commonDir, "hooks"),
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
 * checkout that `git worktree add` makes (the previous HEAD is all zeros), and
 * writes the settings of each project directory into the new worktree when
 * that worktree has none there yet. It prints nothing and exits 0.
 */
export function worktreeScript(entries: Map<string, string>): string {
  const lines = [...entries]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, content]) => `awp_put ${shellQuote(rel)} ${shellQuote(content)}`);
  return [
    "#!/bin/sh",
    `${WORKTREE_HOOK_MARK}: writes the AWP gate's Claude Code hook entry into a worktree that`,
    "# `git worktree add` creates. Written by `awp gate install`, removed by `awp gate uninstall`.",
    '[ "$3" = 1 ] || exit 0',
    'case "$1" in *[!0]*) exit 0 ;; esac',
    "awp_put() {",
    '  [ -d "$1" ] || return 0',
    '  [ -e "$1/.claude/settings.local.json" ] || [ -L "$1/.claude/settings.local.json" ] && return 0',
    '  mkdir -p "$1/.claude" && printf \'%s\' "$2" > "$1/.claude/settings.local.json"',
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
    `[ ! -f ${shellQuote(script)} ] || sh ${shellQuote(script)} "$@" || :`,
    "",
  ].join("\n");
}

/** The line that runs the gate's script from a `post-checkout` hook somebody else wrote */
export const worktreeChainLine = (script: string): string =>
  `[ ! -f ${shellQuote(script)} ] || sh ${shellQuote(script)} "$@" || :`;

/** Whether new worktrees get the hook entry of the project directory `rel` */
export function worktreeHookState(layout: RepoLayout): {
  covered: boolean;
  /** Why not, and what to do */
  reason?: string;
  script: string;
  stub: string;
} {
  const { script, stub, writable } = worktreeHookPaths(layout);
  const read = (file: string): string | undefined => {
    try {
      return readFileSync(file, "utf-8");
    } catch {
      return undefined;
    }
  };
  if (!writable)
    return {
      covered: false,
      reason: `core.hooksPath sends git's hooks to ${layout.hooksDir}; the gate writes no hook there`,
      script,
      stub,
    };
  const entries = readWorktreeScript(read(script));
  if (!entries.has(layout.rel === "" ? "." : layout.rel))
    return { covered: false, reason: "no post-checkout hook of the gate", script, stub };
  const hook = read(stub);
  if (hook === undefined) return { covered: false, reason: `${stub} is missing`, script, stub };
  if (!hook.includes(WORKTREE_HOOK_MARK) && !hook.includes(script))
    return {
      covered: false,
      reason: `${stub} is not the gate's and does not run ${script}`,
      script,
      stub,
    };
  return { covered: true, script, stub };
}
