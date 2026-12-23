/**
 * A small shell command reader for the gate classifier.
 *
 * It does not run or expand anything. It splits a command line the way a POSIX
 * shell would into the simple commands that would be started, so that a rule
 * can look at the program and its arguments and never at text inside a quoted
 * string or a heredoc. Commands inside `$(...)`, backticks, subshells,
 * `bash -c '...'` and `eval` are read too, because the shell runs them.
 */

/** One simple command after wrappers such as `sudo`, `env` and `npx` are removed */
export interface ShellCommand {
  /** Basename of the program, or of the script an interpreter runs */
  program: string;
  /** The program and its arguments, quotes removed */
  argv: string[];
  /** `NAME=value` assignments in front of the command, and those given to `env` */
  env: Record<string, string>;
  /** Interpreter that runs the script (`node`, `python`, `bash`, ...), if any */
  interpreter?: string;
  /** Code given inline to an interpreter (`node -e`, `python -c`, a heredoc on stdin) */
  inline?: string;
}

interface RawCommand {
  words: string[];
  heredocs: string[];
}

const MAX_DEPTH = 6;

/** Index of the `)` that closes the `(` at `open`, or the end of the text */
function closingParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") {
      i++;
    } else if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      i = end === -1 ? src.length : end;
    } else if (ch === '"') {
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === "\\") i++;
      }
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return src.length;
}

/** Index of the backtick that closes the one at `open`, or the end of the text */
function closingBacktick(src: string, open: number): number {
  for (let i = open + 1; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "`") return i;
  }
  return src.length;
}

/**
 * Split `src` into raw simple commands. Nested command text is pushed to
 * `nested` and read by the caller.
 */
function lex(src: string, nested: string[]): RawCommand[] {
  const out: RawCommand[] = [];
  let cmd: RawCommand = { words: [], heredocs: [] };
  let cur: string | null = null;
  let skipNextWord = false;
  const pending: { delimiter: string; stripTabs: boolean; owner: RawCommand }[] = [];

  const endWord = (): void => {
    if (cur === null) return;
    if (skipNextWord) skipNextWord = false;
    else cmd.words.push(cur);
    cur = null;
  };
  const endCommand = (): void => {
    endWord();
    skipNextWord = false;
    if (cmd.words.length > 0 || cmd.heredocs.length > 0 || pending.some((p) => p.owner === cmd)) {
      out.push(cmd);
    }
    cmd = { words: [], heredocs: [] };
  };
  const add = (text: string): void => {
    cur = (cur ?? "") + text;
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === "\\") {
      if (next === "\n") {
        i += 2;
      } else {
        add(next ?? "");
        i += 2;
      }
    } else if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      add(src.slice(i + 1, end === -1 ? src.length : end));
      i = end === -1 ? src.length : end + 1;
    } else if (ch === "$" && next === "'") {
      let j = i + 2;
      let text = "";
      for (; j < src.length && src[j] !== "'"; j++) {
        if (src[j] === "\\") j++;
        text += src[j] ?? "";
      }
      add(text);
      i = j + 1;
    } else if (ch === '"') {
      let j = i + 1;
      add("");
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\" && j + 1 < src.length) {
          if (src[j + 1] !== "\n")
            add('"$`\\'.includes(src[j + 1]) ? src[j + 1] : `\\${src[j + 1]}`);
          j += 2;
        } else if (src[j] === "$" && src[j + 1] === "(") {
          const end = closingParen(src, j + 1);
          nested.push(src.slice(j + 2, end));
          add(src.slice(j, end + 1));
          j = end + 1;
        } else if (src[j] === "`") {
          const end = closingBacktick(src, j);
          nested.push(src.slice(j + 1, end));
          add(src.slice(j, end + 1));
          j = end + 1;
        } else {
          add(src[j]);
          j++;
        }
      }
      i = j + 1;
    } else if (ch === "$" && next === "(") {
      const end = closingParen(src, i + 1);
      nested.push(src.slice(i + 2, end));
      add(src.slice(i, end + 1));
      i = end + 1;
    } else if (ch === "`") {
      const end = closingBacktick(src, i);
      nested.push(src.slice(i + 1, end));
      add(src.slice(i, end + 1));
      i = end + 1;
    } else if (ch === "#" && cur === null) {
      const end = src.indexOf("\n", i);
      i = end === -1 ? src.length : end;
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
      i++;
    } else if (ch === "\n") {
      endCommand();
      i++;
      for (const doc of pending.splice(0)) {
        const lines: string[] = [];
        while (i < src.length) {
          const eol = src.indexOf("\n", i);
          const line = src.slice(i, eol === -1 ? src.length : eol);
          i = eol === -1 ? src.length : eol + 1;
          if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
          lines.push(line);
        }
        doc.owner.heredocs.push(lines.join("\n"));
      }
    } else if (ch === "<" && next === "<" && src[i + 2] !== "<") {
      // Heredoc: read the delimiter now, the body after the end of this line
      endWord();
      let j = i + 2;
      const stripTabs = src[j] === "-";
      if (stripTabs) j++;
      while (src[j] === " " || src[j] === "\t") j++;
      let delimiter = "";
      for (; j < src.length && !" \t\n;&|<>()".includes(src[j]); j++) {
        if (src[j] === "'" || src[j] === '"') {
          const end = src.indexOf(src[j], j + 1);
          delimiter += src.slice(j + 1, end === -1 ? src.length : end);
          j = end === -1 ? src.length : end;
        } else if (src[j] === "\\") {
          j++;
          delimiter += src[j] ?? "";
        } else {
          delimiter += src[j];
        }
      }
      pending.push({ delimiter, stripTabs, owner: cmd });
      i = j;
    } else if ((ch === "<" || ch === ">") && next === "(") {
      // Process substitution
      endWord();
      const end = closingParen(src, i + 1);
      nested.push(src.slice(i + 2, end));
      i = end + 1;
    } else if (ch === "<" || ch === ">" || (ch === "&" && next === ">")) {
      // Redirection: drop a file descriptor number in front and the target after
      if (cur !== null && /^\d+$/.test(cur)) cur = null;
      endWord();
      let j = i;
      while (j < src.length && "<>&|".includes(src[j])) j++;
      if (/[<>]&$/.test(src.slice(i, j)) && /[\d-]/.test(src[j] ?? "")) {
        while (/[\d-]/.test(src[j] ?? "")) j++;
      } else {
        skipNextWord = true;
      }
      i = j;
    } else if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") {
      endCommand();
      i++;
    } else {
      add(ch);
      i++;
    }
  }
  endCommand();
  return out;
}

/** Wrapper programs that start another command given in their arguments */
interface Wrapper {
  /** Second word that must follow the program name (`pnpm exec`, `doppler run`) */
  sub?: string;
  /** Flags that take a value in the next word */
  valueFlags?: string[];
  /** Positional words to drop before the inner command (`timeout 30 cmd`) */
  skip?: number;
  /** The inner command comes only after `--` */
  afterDashes?: boolean;
  /** The skipped positional names a cloud profile (`aws-vault exec <profile>`) */
  profile?: boolean;
  /** The inner command is a package name that may carry a version (`npx vercel@latest`) */
  pkg?: boolean;
}

/**
 * Wrappers the reader looks through. Add a program here when sessions start
 * risky commands behind it.
 */
export const SHELL_WRAPPERS: Record<string, Wrapper[]> = {
  sudo: [{ valueFlags: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U"] }],
  doas: [{ valueFlags: ["-u", "-C"] }],
  env: [{ valueFlags: ["-u", "-C", "-S"] }],
  command: [{}],
  builtin: [{}],
  exec: [{ valueFlags: ["-a"] }],
  nohup: [{}],
  time: [{ valueFlags: ["-f", "-o"] }],
  nice: [{ valueFlags: ["-n"] }],
  ionice: [{ valueFlags: ["-c", "-n", "-p"] }],
  stdbuf: [{ valueFlags: ["-i", "-o", "-e"] }],
  caffeinate: [{ valueFlags: ["-t", "-w"] }],
  timeout: [{ valueFlags: ["-s", "-k", "--signal", "--kill-after"], skip: 1 }],
  gtimeout: [{ valueFlags: ["-s", "-k", "--signal", "--kill-after"], skip: 1 }],
  xargs: [{ valueFlags: ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "-J", "-R"] }],
  watch: [{ valueFlags: ["-n", "--interval"] }],
  npx: [{ valueFlags: ["-p", "--package"], pkg: true }],
  pnpx: [{ valueFlags: ["-p", "--package"], pkg: true }],
  bunx: [{ valueFlags: ["-p", "--package"], pkg: true }],
  uvx: [{ valueFlags: ["--from", "--with", "--python"], pkg: true }],
  pnpm: [{ sub: "exec" }, { sub: "dlx", pkg: true }],
  yarn: [{ sub: "exec" }, { sub: "dlx", pkg: true }],
  npm: [{ sub: "exec", valueFlags: ["-p", "--package", "-w", "--workspace"], pkg: true }],
  bun: [{ sub: "x", pkg: true }],
  uv: [{ sub: "run", valueFlags: ["--with", "--python", "--project", "--env-file"] }],
  poetry: [{ sub: "run" }],
  pipenv: [{ sub: "run" }],
  bundle: [{ sub: "exec" }],
  mise: [
    { sub: "exec", afterDashes: true },
    { sub: "x", afterDashes: true },
  ],
  direnv: [{ sub: "exec", skip: 1 }],
  doppler: [{ sub: "run", afterDashes: true }],
  op: [{ sub: "run", afterDashes: true }],
  dotenv: [{ valueFlags: ["-e", "-f", "-c"], afterDashes: true }],
  dotenvx: [{ sub: "run", valueFlags: ["-f", "--env-file"], afterDashes: true }],
  infisical: [{ sub: "run", afterDashes: true }],
  "aws-vault": [
    { sub: "exec", valueFlags: ["-d", "--duration", "-r", "--region"], skip: 1, profile: true },
  ],
};

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);

/** Interpreters, with the flags that take inline code and those that take another value */
const INTERPRETERS: Record<string, { code: string[]; valueFlags: string[]; sub?: string[] }> = {
  node: {
    code: ["-e", "--eval", "-p", "--print"],
    valueFlags: ["-r", "--require", "--import", "--loader", "--env-file", "--conditions", "-C"],
  },
  nodejs: {
    code: ["-e", "--eval", "-p", "--print"],
    valueFlags: ["-r", "--require", "--import", "--loader", "--env-file"],
  },
  tsx: {
    code: ["-e", "--eval"],
    valueFlags: ["--tsconfig", "--env-file", "--import", "-r", "--require"],
  },
  "ts-node": { code: ["-e", "--eval"], valueFlags: ["-P", "--project", "-r", "--require"] },
  deno: { code: [], valueFlags: ["--config", "-c", "--import-map"], sub: ["run"] },
  python: { code: ["-c"], valueFlags: ["-W", "-X"] },
  python3: { code: ["-c"], valueFlags: ["-W", "-X"] },
  ruby: { code: ["-e"], valueFlags: ["-I", "-r"] },
  perl: { code: ["-e", "-E"], valueFlags: ["-I"] },
  php: { code: ["-r"], valueFlags: ["-c", "-d"] },
};

const KEYWORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{", "time"]);

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Last path segment of a program or script path */
export function programName(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base || path;
}

function skipFlags(words: string[], from: number, valueFlags: readonly string[] = []): number {
  let i = from;
  while (i < words.length && words[i].startsWith("-") && words[i] !== "--") {
    i += valueFlags.includes(words[i]) ? 2 : 1;
  }
  return i;
}

function resolve(
  raw: RawCommand,
  env: Record<string, string>,
  depth: number,
  out: ShellCommand[]
): void {
  let words = raw.words;
  env = { ...env };

  for (let guard = 0; guard < 20; guard++) {
    while (words.length > 0 && KEYWORDS.has(words[0])) words = words.slice(1);
    for (let m = ASSIGNMENT.exec(words[0] ?? ""); m; m = ASSIGNMENT.exec(words[0] ?? "")) {
      env[m[1]] = m[2];
      words = words.slice(1);
    }
    if (words.length === 0) return;
    const name = programName(words[0]);

    const wrapper = (SHELL_WRAPPERS[name] ?? []).find(
      (w) => w.sub === undefined || w.sub === words[1]
    );
    if (wrapper) {
      let i = skipFlags(words, wrapper.sub === undefined ? 1 : 2, wrapper.valueFlags);
      for (let n = wrapper.skip ?? 0; n > 0 && i < words.length && words[i] !== "--"; n--) {
        if (wrapper.profile && env.AWS_PROFILE === undefined) env.AWS_PROFILE = words[i];
        i++;
      }
      if (wrapper.afterDashes) {
        const dashes = words.indexOf("--", i);
        if (dashes === -1) return;
        i = dashes;
      }
      if (words[i] === "--") i++;
      words = words.slice(i);
      if (wrapper.pkg && words.length > 0)
        words[0] = words[0].replace(/^(@?[^@/]+(?:\/[^@/]+)?)@[^/]+$/, "$1");
      continue;
    }

    if (name === "eval") {
      parseInto(words.slice(1).join(" "), env, depth + 1, out);
      return;
    }

    if (SHELLS.has(name)) {
      const flag = words.findIndex((w, idx) => idx > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
      if (flag !== -1) {
        if (words[flag + 1] !== undefined) parseInto(words[flag + 1], env, depth + 1, out);
        return;
      }
      const script = skipFlags(words, 1, ["-o", "-O"]);
      if (script < words.length) {
        out.push({
          program: programName(words[script]),
          argv: words.slice(script),
          env,
          interpreter: name,
        });
        return;
      }
      for (const body of raw.heredocs) parseInto(body, env, depth + 1, out);
      return;
    }

    const interp = INTERPRETERS[name];
    if (interp) {
      let i = 1;
      if (interp.sub?.includes(words[i])) i++;
      let inline: string | undefined;
      for (
        ;
        i < words.length && words[i].startsWith("-") && words[i] !== "-" && words[i] !== "--";
        i++
      ) {
        if (interp.code.includes(words[i])) {
          inline = words[i + 1] ?? "";
          break;
        }
        if (name.startsWith("python") && words[i] === "-m") {
          // `python -m module args`: the module is the program
          words = words.slice(i + 1);
          i = -1;
          break;
        }
        if (interp.valueFlags.includes(words[i])) i++;
      }
      if (i === -1) continue;
      if (inline !== undefined) {
        out.push({ program: name, argv: words, env, interpreter: name, inline });
        return;
      }
      if (words[i] === "--") i++;
      if (i < words.length && words[i] !== "-") {
        out.push({ program: programName(words[i]), argv: words.slice(i), env, interpreter: name });
        return;
      }
      out.push({
        program: name,
        argv: words,
        env,
        interpreter: name,
        ...(raw.heredocs.length > 0 ? { inline: raw.heredocs.join("\n") } : {}),
      });
      return;
    }

    out.push({ program: name, argv: words, env });
    return;
  }
}

function parseInto(
  src: string,
  env: Record<string, string>,
  depth: number,
  out: ShellCommand[]
): void {
  if (depth > MAX_DEPTH) return;
  const nested: string[] = [];
  const raws = lex(src, nested);
  // What a substitution runs comes first: the shell runs it before the command that uses it
  for (const inner of nested) parseInto(inner, env, depth + 1, out);
  for (const raw of raws) resolve(raw, env, depth, out);
}

/**
 * Read a shell command line into the simple commands it would start, in order.
 * Never throws: text it cannot read yields fewer commands.
 */
export function parseShellCommands(source: string): ShellCommand[] {
  const out: ShellCommand[] = [];
  try {
    parseInto(source, {}, 0, out);
  } catch {
    // An unreadable command line classifies as nothing
  }
  return out;
}

/** Parsed arguments of one command */
export interface ParsedArgs {
  /** Words that are not flags and not the value of a value-taking flag */
  positionals: string[];
  /** Flag name to its value, or `true` when it has none */
  flags: Map<string, string | true>;
  /**
   * Per positional: false when it directly follows a flag that is not known to
   * take no value, so it may be that flag's value and must not be stored.
   */
  certain: boolean[];
}

/**
 * Split arguments into positionals and flags. `valueFlags` names the flags
 * whose value is the next word, `booleanFlags` those known to take none;
 * `--name=value` is always split.
 */
export function parseArgs(
  args: readonly string[],
  valueFlags: readonly string[] = [],
  booleanFlags: readonly string[] = []
): ParsedArgs {
  const positionals: string[] = [];
  const certain: boolean[] = [];
  const flags = new Map<string, string | true>();
  let afterFlag = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === "--") {
      for (const rest of args.slice(i + 1)) {
        positionals.push(rest);
        certain.push(true);
      }
      break;
    }
    if (word.startsWith("-") && word.length > 1) {
      const eq = word.startsWith("--") ? word.indexOf("=") : -1;
      afterFlag = false;
      if (eq !== -1) {
        flags.set(word.slice(0, eq), word.slice(eq + 1));
      } else if (valueFlags.includes(word) && i + 1 < args.length) {
        flags.set(word, args[++i]);
      } else {
        flags.set(word, true);
        afterFlag = !booleanFlags.includes(word);
      }
    } else {
      positionals.push(word);
      certain.push(!afterFlag);
      afterFlag = false;
    }
  }
  return { positionals, flags, certain };
}
