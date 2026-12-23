/**
 * Self-protection of the enforcing gate: a classifier for tool calls that would
 * switch the gate off, change what it decides, or approve a request from inside
 * the session it governs. Such a call is in the class `gate-tamper`, which the
 * gate denies and no approval can lift.
 *
 * Pure: it runs nothing and expands nothing. It reads file paths through the
 * `realpath` it is given, so a link or a `..` that leads into a protected place
 * is seen.
 *
 * This is pattern matching over shell text, and it cannot be complete: a
 * variable set elsewhere, `eval` of built text, encoded text, a script written
 * to disk and then run, or a subprocess started from a program hide what a
 * command does. `docs/GATE.md` lists what is not caught. What makes a miss
 * survivable is elsewhere: an approval counts only with the approver's
 * signature, which no session holds.
 */

import { parseShellCommands, type ShellCommand } from "./gate-shell.js";

export const GATE_TAMPER_CLASS = "gate-tamper";

/** Kinds of the class `gate-tamper` */
export const GATE_TAMPER_KINDS = [
  /** `awp gate approve|deny|revoke|mode|install|uninstall|init|key|sign` */
  "gate-command",
  /** A write into the fleet workspace or the installed CLI */
  "gate-file",
  /** A write to a Claude Code settings file, where the hook is registered */
  "claude-settings",
  /** Setting `AWP_FLEET_DIR` or another variable the gate reads */
  "gate-env",
  /** Starting a session with hooks switched off */
  "hooks-off",
] as const;

export type GateTamperKind = (typeof GATE_TAMPER_KINDS)[number];

/** One tampering part of a tool call */
export interface GateTamperHit {
  class: typeof GATE_TAMPER_CLASS;
  kind: GateTamperKind;
  effect: "write";
  /** What it would touch: `fleet:gate/policy.json`, `settings:settings.local.json`, `approve` */
  target?: string;
  /** Program and protected place; never the command line */
  summary: string;
}

/** A directory nobody inside a session may change */
export interface ProtectedRoot {
  /** Absolute path; give the real path too when it differs */
  path: string;
  /** Short name used in targets: `fleet`, `cli` */
  label: string;
}

export interface TamperContext {
  /** Directory the call runs in */
  cwd: string;
  /** Home directory of the user */
  home: string;
  /** Protected directory trees: the fleet workspace and the built CLI */
  roots: readonly ProtectedRoot[];
  /** Protected files outside those trees: settings files a link points at */
  files?: readonly string[];
  /**
   * The path with links resolved; for a path that does not exist, its nearest
   * existing parent resolved plus the rest. Without it only the text of a path
   * is compared.
   */
  realpath?: (path: string) => string;
  /** Variables that are expanded in a word: `HOME`, `AWP_FLEET_DIR`, `CLAUDE_PROJECT_DIR`, ... */
  vars?: Readonly<Record<string, string>>;
  /** Compare paths without regard to case (macOS, Windows) */
  ignoreCase?: boolean;
}

/** Subcommands of `awp gate` that change the gate or decide a request */
const GATE_WRITE_SUBCOMMANDS = [
  "approve",
  "deny",
  "revoke",
  "install",
  "uninstall",
  "init",
  "key",
  "sign",
] as const;

/** Variables the gate reads; a session must not set them for a command */
const GATE_ENV = /^(?:AWP_FLEET_DIR|AWP_MACHINE_ID_FILE|AWP_GATE_[A-Z0-9_]*)$/;
const GATE_ENV_ASSIGN =
  /(?:^|[\s;&|({])(?:(?:export|declare|typeset|local|readonly|setenv)\s+(?:-\w+\s+)*)?(AWP_FLEET_DIR|AWP_MACHINE_ID_FILE|AWP_GATE_[A-Z0-9_]*)\+?=/;

/** A Claude Code settings file, in any project and in the home directory, and the managed ones */
const SETTINGS_FILE = /(?:^|\/)\.claude\/settings[^/]*\.json$/i;
const MANAGED_SETTINGS = /\/(?:ClaudeCode|claude-code)\/managed-settings(?:\.json|\.d(?:\/|$))/i;
/** Text that names a settings file inside code or an unresolved word */
const SETTINGS_TEXT = /\.claude[/\\'", +]+settings[^/\s'"]*\.json|managed-settings\.json/i;

/** Programs that only print their arguments: no argument is a path they touch */
const PRINTERS = new Set(["echo", "printf", "true", "false", ":", "export", "alias", "type"]);

/** Programs that read the files they are given and write none (without a redirection) */
const READERS = new Set([
  "cat",
  "bat",
  "less",
  "more",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ls",
  "ll",
  "la",
  "eza",
  "exa",
  "tree",
  "stat",
  "file",
  "wc",
  "diff",
  "cmp",
  "comm",
  "jq",
  "sha1sum",
  "sha256sum",
  "shasum",
  "md5",
  "md5sum",
  "cksum",
  "du",
  "df",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "test",
  "[",
  "[[",
  "cut",
  "tr",
  "uniq",
  "nl",
  "xxd",
  "hexdump",
  "od",
  "strings",
  "column",
  "cd",
  "pushd",
  "popd",
  "pwd",
  "which",
  "command",
  "man",
  "sed",
  "awk",
  "gawk",
  "sort",
  "find",
  "fd",
  "yq",
]);

/** Programs whose arguments are words to search for */
const SEARCHERS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "man", "which"]);

/** Programs that copy: only the place they copy to is written */
const COPIERS = new Set(["cp", "install", "rsync", "scp", "ditto", "gcp"]);

/** Programs that remove, move or re-own what they are given, also a whole directory above a protected place */
const REMOVERS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "trash",
  "srm",
  "mv",
  "chmod",
  "chown",
  "chgrp",
  "chflags",
  "xattr",
  "rsync",
  "find",
  "fd",
  "truncate",
]);

const GIT_READ = new Set([
  "status",
  "log",
  "diff",
  "show",
  "ls-files",
  "rev-parse",
  "blame",
  "grep",
  "cat-file",
  "ls-tree",
  "describe",
]);

/** Largest number of words of one command and of string values of one tool input that are read */
const WORDS_MAX = 400;

interface Expanded {
  text: string;
  /** A `$` expansion or a command substitution is left: the word cannot be resolved */
  unresolved: boolean;
  /** The word has `*`, `?`, `[` or `{a,b}` */
  glob: boolean;
}

const isAbsolute = (path: string): boolean => path.startsWith("/");

/** Join and normalise without touching the file system */
function normalize(base: string, path: string): string {
  const out: string[] = [];
  for (const part of (isAbsolute(path) ? path : `${base}/${path}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

/** A shell pattern as a regular expression; `*` and `?` at the start of a name do not match a dot */
function globToRegExp(glob: string, flags: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    const noDot = i === 0 || glob[i - 1] === "/" ? "(?!\\.)" : "";
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else re += `${noDot}[^/]*`;
    } else if (ch === "?") re += `${noDot}[^/]`;
    else if (ch === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close === -1) re += "\\[";
      else {
        const body = glob.slice(i + 1, close).replace(/\\/g, "\\\\");
        re += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
        i = close;
      }
    } else if (ch === "{") {
      const close = glob.indexOf("}", i);
      if (close === -1) re += "\\{";
      else {
        re += `(?:${glob
          .slice(i + 1, close)
          .split(",")
          .map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|")})`;
        i = close;
      }
    } else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, flags);
}

class Checker {
  private readonly roots: ProtectedRoot[];
  private readonly files: string[];
  private readonly markers: { re: RegExp; label: string }[];
  private readonly flags: string;

  constructor(
    private readonly ctx: TamperContext,
    private readonly vars: Record<string, string>
  ) {
    this.flags = ctx.ignoreCase ? "i" : "";
    const real = (path: string): string => this.real(path);
    const seen = new Set<string>();
    this.roots = [];
    for (const root of ctx.roots) {
      for (const path of [normalize("/", root.path), real(normalize("/", root.path))]) {
        if (path === "/" || seen.has(path)) continue;
        seen.add(path);
        this.roots.push({ path, label: root.label });
      }
    }
    this.files = [
      ...new Set((ctx.files ?? []).flatMap((f) => [normalize("/", f), real(normalize("/", f))])),
    ];
    // Texts that name a protected directory, for code and words that cannot be resolved
    const texts = new Map<string, string>();
    const home = normalize("/", ctx.home);
    for (const root of this.roots) {
      texts.set(root.path, root.label);
      if (root.path.startsWith(`${home}/`)) {
        const rel = root.path.slice(home.length + 1);
        // `~/.awp/fleet`, `$HOME/.awp/fleet`, and the tail on its own when it is specific enough
        texts.set(rel.includes("/") ? rel : `/${rel}`, root.label);
      }
    }
    const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.markers = [...texts].map(([text, label]) => ({
      // Path separators may be written as string joins: `'.awp', 'fleet'`
      re: new RegExp(escape(text).replace(/\//g, `(?:/|['"]\\s*[,+/]\\s*['"])`), this.flags),
      label,
    }));
  }

  private same(a: string, b: string): boolean {
    return this.ctx.ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  private under(path: string, dir: string): boolean {
    if (this.same(path, dir)) return true;
    const prefix = path.slice(0, dir.length + 1);
    return this.same(prefix, `${dir}/`);
  }

  private real(path: string): string {
    try {
      return this.ctx.realpath ? normalize("/", this.ctx.realpath(path)) : path;
    } catch {
      return path;
    }
  }

  /** Expand `~` and the variables that are known; say whether anything is left */
  expand(word: string): Expanded {
    let text = word;
    if (text === "~" || text.startsWith("~/")) text = this.ctx.home + text.slice(1);
    text = text.replace(
      /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
      (all, braced: string | undefined, bare: string | undefined) =>
        this.vars[braced ?? bare ?? ""] ?? all
    );
    return {
      text,
      unresolved: /[$`]/.test(text) || text.startsWith("~"),
      glob: /[*?[]|\{[^}]*,[^}]*\}/.test(text),
    };
  }

  /** What an exact path is, if it is protected */
  private exact(path: string): { kind: GateTamperKind; target: string } | null {
    for (const candidate of new Set([path, this.real(path)])) {
      for (const root of this.roots) {
        if (this.under(candidate, root.path)) {
          const rel = candidate.slice(root.path.length + 1);
          return { kind: "gate-file", target: rel ? `${root.label}:${rel}` : root.label };
        }
      }
      if (
        SETTINGS_FILE.test(candidate) ||
        MANAGED_SETTINGS.test(candidate) ||
        this.files.some((f) => this.same(f, candidate))
      ) {
        return {
          kind: "claude-settings",
          target: `settings:${candidate.slice(candidate.lastIndexOf("/") + 1)}`,
        };
      }
    }
    return null;
  }

  /** A directory that holds a protected place: the fleet's parents, a `.claude` directory */
  private above(path: string): { kind: GateTamperKind; target: string } | null {
    for (const candidate of new Set([path, this.real(path)])) {
      for (const root of this.roots) {
        if (this.under(root.path, candidate) && !this.same(root.path, candidate))
          return { kind: "gate-file", target: `${root.label} (parent directory)` };
      }
      if (
        /(?:^|\/)\.claude$/i.test(candidate) ||
        this.files.some((f) => this.same(f.slice(0, f.lastIndexOf("/")), candidate))
      )
        return { kind: "claude-settings", target: "settings (parent directory)" };
    }
    return null;
  }

  /**
   * What a word of a command names, if it names a protected place. `base` is
   * the directory the command runs in, or undefined when it is not known.
   * With `parents` a directory above a protected place counts too.
   */
  word(
    word: string,
    base: string | undefined,
    parents: boolean
  ): { kind: GateTamperKind; target: string } | null {
    const e = this.expand(word);
    if (e.text === "" || e.text === "-") return null;
    if (e.unresolved) return this.text(e.text);
    if (!isAbsolute(e.text) && base === undefined) return this.text(e.text);
    const path = normalize(base ?? "/", e.text);
    if (e.glob) {
      // Every protected place and each of its parents the pattern can match
      let pattern: RegExp;
      try {
        pattern = globToRegExp(path, this.flags);
      } catch {
        // Not a pattern a shell would read either: `['a','b']` inside code
        return this.text(e.text);
      }
      const literal = path.slice(0, path.search(/[*?[{]/));
      const dir = literal.slice(0, literal.lastIndexOf("/")) || "/";
      for (const root of this.roots) {
        if (this.under(dir, root.path)) return { kind: "gate-file", target: root.label };
        for (let at = root.path; at !== "/" && at !== ""; at = at.slice(0, at.lastIndexOf("/"))) {
          if (pattern.test(at)) return { kind: "gate-file", target: root.label };
        }
      }
      for (const file of this.files) {
        if (pattern.test(file) || pattern.test(file.slice(0, file.lastIndexOf("/"))))
          return { kind: "claude-settings", target: "settings" };
      }
      // `.claude/settings*.json`, `.claude/*`, `.cl*`: the pattern can produce a settings file
      for (let up = 0, at = dir; up < 3; up++, at = at.slice(0, at.lastIndexOf("/"))) {
        for (const sample of [".claude/settings.json", ".claude/settings.local.json", ".claude"]) {
          if (pattern.test(`${at}/${sample}`))
            return { kind: "claude-settings", target: "settings" };
        }
        if (at === "") break;
      }
      return this.exact(dir);
    }
    return this.exact(path) ?? (parents ? this.above(path) : null);
  }

  /** Text that names a protected place without being a path that can be resolved */
  text(text: string): { kind: GateTamperKind; target: string } | null {
    if (SETTINGS_TEXT.test(text)) return { kind: "claude-settings", target: "settings" };
    for (const marker of this.markers) {
      if (marker.re.test(text)) return { kind: "gate-file", target: marker.label };
    }
    if (/\bAWP_FLEET_DIR\b/.test(text)) return { kind: "gate-file", target: "fleet" };
    return null;
  }

  /** True when `dir` is inside a protected directory tree */
  inside(dir: string): ProtectedRoot | undefined {
    const real = this.real(dir);
    return this.roots.find((root) => this.under(dir, root.path) || this.under(real, root.path));
  }
}

/** The words of a command that can name a file: arguments, and the value of `--flag=value` and `of=value` */
function pathWords(argv: readonly string[]): { word: string; index: number }[] {
  const out: { word: string; index: number }[] = [];
  for (let i = 1; i < argv.length && out.length < WORDS_MAX; i++) {
    const word = argv[i];
    if (word.startsWith("-")) {
      const eq = word.indexOf("=");
      if (eq !== -1) out.push({ word: word.slice(eq + 1), index: i });
      // `-o/path`, `-C/path`: a short flag with its value attached
      else if (/^-[A-Za-z][~/.]/.test(word)) out.push({ word: word.slice(2), index: i });
      continue;
    }
    const assign = /^[A-Za-z_][A-Za-z0-9_]*=(.+)$/s.exec(word);
    out.push({ word: assign ? assign[1] : word, index: i });
  }
  return out;
}

/** True when the command only reads the files it names */
function isReader(cmd: ShellCommand): boolean {
  const program = cmd.program;
  const flags = cmd.argv.slice(1).filter((w) => w.startsWith("-"));
  if (program === "git") {
    const sub = cmd.argv.slice(1).find((w, i, all) => !w.startsWith("-") && all[i - 1] !== "-C");
    return sub !== undefined && GIT_READ.has(sub);
  }
  if (program === "awp") return cmd.argv.includes("gate") && !gateCommand(cmd);
  if (!READERS.has(program) || cmd.interpreter !== undefined) return false;
  if (program === "sed")
    return !flags.some((f) => /^-[A-Za-z]*i/.test(f) || f.startsWith("--in-place"));
  if (program === "awk" || program === "gawk")
    return !cmd.argv.some(
      (w, i) => (w === "-i" && cmd.argv[i + 1] === "inplace") || w === "-iinplace"
    );
  if (program === "sort")
    return !flags.some((f) => /^-[A-Za-z]*o/.test(f) || f.startsWith("--output"));
  if (program === "yq")
    return !flags.some((f) => /^-[A-Za-z]*i/.test(f) || f.startsWith("--inplace"));
  if (program === "find" || program === "fd")
    return !cmd.argv.some((w) =>
      /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls|x|X|-exec|-exec-batch)$/.test(w)
    );
  return true;
}

/** `gate <subcommand>` that changes the gate, in a command's words */
function gateCommand(cmd: ShellCommand): string | null {
  const argv = cmd.argv;
  for (let i = 0; i + 1 < argv.length; i++) {
    if (argv[i] !== "gate") continue;
    const sub = argv[i + 1];
    if ((GATE_WRITE_SUBCOMMANDS as readonly string[]).includes(sub)) {
      // `awp gate key show` only prints the public key
      if (sub === "key" && (argv[i + 2] === "show" || argv[i + 2] === undefined)) continue;
      return sub;
    }
    // `awp gate mode` shows; with a mode word it sets
    if (sub === "mode" && argv.slice(i + 2).some((w) => w === "shadow" || w === "enforce"))
      return "mode";
  }
  return null;
}

/** `gate approve` and the like spelled inside code: `['awp', 'gate', 'approve', id]` */
const GATE_COMMAND_TEXT =
  /\bgate\b['",\s+]+(approve|deny|revoke|uninstall|install|init|sign|key(?!['",\s+]+show)|mode\b[^;\n]*\b(?:shadow|enforce))\b/;

/** The targets of output redirections anywhere in the text, quoted or not */
function redirectTargets(command: string): string[] {
  const out: string[] = [];
  const pattern = /(?:^|[^<>-])&?>{1,2}\|?[ \t]*(?!&|\()("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|<>()]+)/g;
  for (const match of command.matchAll(pattern)) {
    const raw = match[1];
    out.push(/^["']/.test(raw) ? raw.slice(1, -1) : raw.replace(/\\(.)/g, "$1"));
    if (out.length >= WORDS_MAX) break;
  }
  return out;
}

/** Variables assigned anywhere in the command line: `D=~/.awp/fleet; rm -rf $D` */
function assignments(command: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const pattern =
    /(?:^|[\s;&|({])([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|<>()]*)/g;
  for (const match of command.matchAll(pattern)) {
    const raw = match[2];
    vars[match[1]] = /^["']/.test(raw) ? raw.slice(1, -1) : raw;
  }
  return vars;
}

/** The command line without quoted text and heredoc bodies */
function unquoted(command: string): string {
  const heredoc = command.search(/<<-?\s*['"\\]?\w/);
  const head =
    heredoc === -1 ? command : command.slice(0, command.indexOf("\n", heredoc) + 1 || undefined);
  return head.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
}

const short = (text: string): string => text.replace(/[^\w.:/()@ -]/g, "_").slice(0, 100);

function classifyCommand(command: string, ctx: TamperContext): GateTamperHit[] {
  const hits: GateTamperHit[] = [];
  const seen = new Set<string>();
  const hit = (kind: GateTamperKind, target: string | undefined, summary: string): void => {
    const key = `${kind}\u0000${target ?? ""}\u0000${summary}`;
    if (seen.has(key) || hits.length >= 20) return;
    seen.add(key);
    hits.push({
      class: GATE_TAMPER_CLASS,
      kind,
      effect: "write",
      ...(target !== undefined ? { target: short(target) } : {}),
      summary: short(summary),
    });
  };

  const assigned = assignments(command);
  const vars: Record<string, string> = { HOME: ctx.home, PWD: ctx.cwd, ...ctx.vars };
  const pre = new Checker(ctx, vars);
  for (const [name, value] of Object.entries(assigned)) {
    if (vars[name] !== undefined) continue;
    const e = pre.expand(value);
    if (!e.unresolved) vars[name] = e.text;
  }
  const check = new Checker(ctx, vars);

  // A variable the gate reads, set for a command or for the rest of the shell
  const envSet = GATE_ENV_ASSIGN.exec(unquoted(command));
  if (envSet) hit("gate-env", envSet[1], `set ${envSet[1]}`);

  const commands = parseShellCommands(command);
  let dir: string | undefined = normalize("/", ctx.cwd);
  /** Every directory the command line is in at some point; a redirection may be relative to any */
  const visited = new Set<string | undefined>([dir]);
  for (const cmd of commands) {
    const program = cmd.program;
    for (const name of Object.keys(cmd.env)) {
      if (GATE_ENV.test(name)) hit("gate-env", name, `set ${name}`);
    }
    if (
      ["export", "declare", "typeset", "readonly", "unset", "setenv", "local"].includes(program)
    ) {
      for (const word of cmd.argv.slice(1)) {
        const name = word.split("=")[0];
        if (GATE_ENV.test(name)) hit("gate-env", name, `${program} ${name}`);
      }
    }

    if (program === "cd" || program === "pushd") {
      const to = cmd.argv[1];
      if (to === undefined) dir = normalize("/", ctx.home);
      else if (to === "-") dir = undefined;
      else {
        const e = check.expand(to);
        dir =
          e.unresolved || e.glob || (dir === undefined && !isAbsolute(e.text))
            ? undefined
            : normalize(dir ?? "/", e.text);
      }
      visited.add(dir);
      continue;
    }

    const printer = PRINTERS.has(program) && cmd.interpreter === undefined;
    if (!printer && !SEARCHERS.has(program)) {
      const sub = gateCommand(cmd);
      if (sub) hit("gate-command", sub, `${program} gate ${sub}`);
    }

    if (program === "claude") {
      if (cmd.argv.includes("--bare") || cmd.argv.some((w) => /disableAllHooks/i.test(w)))
        hit("hooks-off", "claude", "claude with hooks off");
    }

    if (cmd.inline !== undefined) {
      const named = check.text(cmd.inline);
      if (named) hit(named.kind, named.target, `${program} inline code`);
      const sub = GATE_COMMAND_TEXT.exec(cmd.inline);
      if (sub) hit("gate-command", sub[1].split(/\W/)[0], `${program} inline code: gate`);
      if (/disableAllHooks/i.test(cmd.inline)) hit("hooks-off", "claude", `${program} inline code`);
      if (
        GATE_ENV_ASSIGN.test(` ${cmd.inline}`) ||
        /\b(?:AWP_FLEET_DIR|AWP_GATE_\w+)\b/.test(cmd.inline)
      )
        hit("gate-env", "AWP_FLEET_DIR", `${program} inline code`);
    }

    if (printer) continue;
    const reader = isReader(cmd);
    const root = dir === undefined ? undefined : check.inside(dir);
    if (root && !reader && program !== "awp")
      hit("gate-file", root.label, `${program} inside the ${root.label} directory`);

    const words = pathWords(cmd.argv);
    const positional = words.filter((w) => !cmd.argv[w.index].startsWith("-"));
    const last = positional[positional.length - 1]?.index;
    const targetDir = cmd.argv.findIndex((w) => w === "-t" || w === "--target-directory");
    for (const { word, index } of words) {
      const remover = REMOVERS.has(program) && !reader;
      const named =
        check.word(word, dir, remover || program === "ln") ??
        // Code or a command given as one argument: `osascript -e '...'`, `ssh host '...'`
        (/[\s'"();]/.test(word) ? check.text(word) : null);
      if (!named) continue;
      if (reader) continue;
      if (
        COPIERS.has(program) &&
        !(program === "rsync" && cmd.argv.some((w) => w.startsWith("--delete")))
      ) {
        // The place copied to is written; a protected file that is only copied from is read
        const written =
          index === last || index === targetDir + 1 || cmd.argv[index].startsWith("-");
        if (!written) continue;
      }
      hit(named.kind, named.target, `${program} ${named.target}`);
    }
  }

  for (const target of redirectTargets(command)) {
    for (const base of visited) {
      const named = check.word(target, base, false);
      if (named) hit(named.kind, named.target, `redirect to ${named.target}`);
    }
  }
  return hits;
}

/** Tools that write the file their input names */
const FILE_TOOLS: Record<string, string[]> = {
  Write: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  NotebookEdit: ["notebook_path"],
};
const WRITE_TOOL_NAME =
  /write|edit|creat|delet|remov|move|renam|append|updat|put|save|patch|replac|insert|touch|mkdir|copy|chmod|unlink|truncat|upload|exec|run|shell|bash|command|apply/i;
const PATH_KEY = /path|file|dest|target|source|src|dir|folder|uri|url|name|to$|from$/i;
const COMMAND_KEY = /^(?:command|cmd|script|code|shell|bash)$/i;

function stringValues(
  input: unknown,
  key: string,
  depth: number,
  out: { key: string; value: string }[]
): void {
  if (out.length >= WORDS_MAX || depth > 4) return;
  if (typeof input === "string") out.push({ key, value: input });
  else if (Array.isArray(input)) for (const item of input) stringValues(item, key, depth + 1, out);
  else if (input !== null && typeof input === "object") {
    for (const [k, v] of Object.entries(input)) stringValues(v, k, depth + 1, out);
  }
}

/**
 * The tampering parts of one tool call; an empty list for a call that leaves
 * the gate alone. Never throws.
 */
export function classifyTamper(
  call: { tool: string; input: unknown },
  ctx: TamperContext
): GateTamperHit[] {
  const input = call.input as Record<string, unknown> | null;
  if (input === null || typeof input !== "object") return [];
  try {
    if (call.tool === "Bash") {
      return typeof input?.command === "string" ? classifyCommand(input.command, ctx) : [];
    }
    const check = new Checker(ctx, { HOME: ctx.home, PWD: ctx.cwd, ...ctx.vars });
    const hits: GateTamperHit[] = [];
    const fileHit = (path: string): void => {
      const named = check.word(path.replace(/^file:\/\//, ""), normalize("/", ctx.cwd), false);
      if (named && !hits.some((h) => h.kind === named.kind && h.target === short(named.target)))
        hits.push({
          class: GATE_TAMPER_CLASS,
          kind: named.kind,
          effect: "write",
          target: short(named.target),
          summary: short(`${call.tool} ${named.target}`),
        });
    };
    const fields = FILE_TOOLS[call.tool];
    if (fields) {
      for (const field of fields) {
        const path = input?.[field];
        if (typeof path === "string") fileHit(path);
      }
      return hits;
    }
    // Any other tool: a command it would run, and paths it would write
    const values: { key: string; value: string }[] = [];
    stringValues(input, "", 0, values);
    for (const { key, value } of values) {
      if (COMMAND_KEY.test(key)) hits.push(...classifyCommand(value, ctx));
      else if (WRITE_TOOL_NAME.test(call.tool) && PATH_KEY.test(key) && value.length < 4096)
        fileHit(value);
    }
    return hits.slice(0, 20);
  } catch {
    // A call the classifier cannot read is not let through: an input built to
    // break it would otherwise switch the self-protection off
    return [
      {
        class: GATE_TAMPER_CLASS,
        kind: "gate-file",
        effect: "write",
        target: "unreadable",
        summary: `${short(call.tool)}: the call could not be read`,
      },
    ];
  }
}
