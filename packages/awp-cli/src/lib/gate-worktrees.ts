/**
 * The worktrees of a project's repository, for `awp gate install`, `uninstall`
 * and `status`. A Claude Code session whose working directory is a linked
 * worktree reads the `.claude/settings.local.json` of that worktree, which git
 * does not copy because the file is not tracked, so the gate's hook entry is
 * written into every worktree, and a git `post-checkout` hook writes it into
 * the worktrees that `git worktree add` creates later.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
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
