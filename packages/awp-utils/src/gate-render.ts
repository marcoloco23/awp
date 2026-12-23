/**
 * A whole tool call as text for the person who has to approve it.
 *
 * The classifier's summary names only the part it recognised; an approval lets
 * the whole call run, so the whole call is shown: every command word, flag
 * name, target, redirection and operator. What is a value is treated as a
 * summary treats it (the tables of `gate.ts`): kept when its flag is one whose
 * value is safe to keep or when it reads as a plain name, number, path or
 * host, and replaced by a placeholder with its length otherwise. Heredoc
 * bodies, text piped in from `echo` and `printf`, and quoted text with blanks
 * in a value position are never shown.
 */

import { programName } from "./gate-shell.js";
import {
  BOOLEAN_FLAGS,
  COMMON_VALUE_FLAGS,
  GIT_PUSH_BOOLEAN_FLAGS,
  HTTP_HOST_RULES,
  SAFE_VALUE_FLAGS,
  SECRET_NAME_WORDS,
  VALUE_FLAGS,
  redactText,
  safeWord,
} from "./gate.js";

const MAX_DEPTH = 6;
const ALL = Number.MAX_SAFE_INTEGER;

/** A run of letters and digits in both cases: the shape of a generated secret */
const GENERATED =
  /(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{20,}/g;
const EMAIL_IN_TEXT = /[^@\s/:'"=,;<>()[\]]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}/g;

/** A flag or variable name that says its value is a credential */
const SECRET_NAME = new RegExp(
  `${SECRET_NAME_WORDS}|otp|passphrase|cookie|signature|(?:^|[-_])(?:key|pin)$`,
  "i"
);

/** A flag or key name that says its value is text somebody wrote */
const TEXT_NAME = /(?:^|[-_])(?:message|msg|body|text|title|subject|comment|notes?|description)$/i;

/** Hosts whose URL path is itself the credential (incoming webhooks, bot tokens) */
const WEBHOOK_HOSTS = HTTP_HOST_RULES.filter((r) => r.kind === "slack-send").map((r) => r.host);

/** Programs whose `-c` value is a command line the shell runs */
const SHELLS = ["bash", "sh", "zsh", "dash", "ksh"];
/** Programs whose arguments are text for the next program when they stand before a pipe */
const TEXT_EMITTERS = ["echo", "printf"];
/** Database clients that take a password glued to `-p` */
const GLUED_PASSWORD = ["mysql", "mysqldump", "mysqladmin", "mariadb", "mariadb-dump"];

type Token =
  | {
      t: "word";
      /** The word without its quotes; substitutions inside it are already rendered */
      value: string;
      /** The word without quotes, substitutions and variable references */
      literal: string;
      quoted: boolean;
      expands: boolean;
    }
  | { t: "op"; text: string }
  | { t: "redir"; text: string; target: boolean }
  | { t: "heredoc"; text: string };

const placeholder = (length: number): string => `[${length} character${length === 1 ? "" : "s"}]`;

/** Index of the `)` that closes the `(` at `open`, or the end of the text */
function closingParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") i++;
    else if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      i = end === -1 ? src.length : end;
    } else if (ch === '"') {
      for (i++; i < src.length && src[i] !== '"'; i++) if (src[i] === "\\") i++;
    } else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return src.length;
}

function closingBacktick(src: string, open: number): number {
  for (let i = open + 1; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "`") return i;
  }
  return src.length;
}

/** Length of the variable reference that starts at the `$` at `i`, or 0 */
function variableAt(src: string, i: number): number {
  if (src[i + 1] === "{") {
    const end = src.indexOf("}", i + 2);
    return end === -1 ? 0 : end - i + 1;
  }
  const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(src.slice(i, i + 80));
  return m ? m[0].length : 0;
}

/** Split a command line into words, operators, redirections and heredocs, in order */
function lex(src: string, depth: number): Token[] {
  const out: Token[] = [];
  let cur: { value: string; literal: string; quoted: boolean; expands: boolean } | null = null;
  const pending: { delimiter: string; stripTabs: boolean; token: { text: string } }[] = [];
  const word = (): NonNullable<typeof cur> =>
    (cur ??= { value: "", literal: "", quoted: false, expands: false });
  const current = (): typeof cur => cur;
  const text = (s: string): void => {
    const w = word();
    w.value += s;
    w.literal += s;
  };
  const expansion = (s: string): void => {
    const w = word();
    w.value += s;
    w.expands = true;
  };
  const end = (): void => {
    if (cur !== null) out.push({ t: "word", ...cur });
    cur = null;
  };
  const nested = (inner: string): string => renderShell(inner, depth + 1);

  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "\\") {
      if (next !== "\n") text(next ?? "");
      i += 2;
    } else if (ch === "'") {
      const close = src.indexOf("'", i + 1);
      word().quoted = true;
      text(src.slice(i + 1, close === -1 ? src.length : close));
      i = close === -1 ? src.length : close + 1;
    } else if (ch === "$" && next === "'") {
      let j = i + 2;
      word().quoted = true;
      for (; j < src.length && src[j] !== "'"; j++) {
        if (src[j] === "\\") j++;
        text(src[j] ?? "");
      }
      i = j + 1;
    } else if (ch === '"') {
      let j = i + 1;
      word().quoted = true;
      while (j < src.length && src[j] !== '"') {
        const length = src[j] === "$" ? variableAt(src, j) : 0;
        if (src[j] === "\\" && j + 1 < src.length) {
          if (src[j + 1] !== "\n")
            text('"$`\\'.includes(src[j + 1]) ? src[j + 1] : `\\${src[j + 1]}`);
          j += 2;
        } else if (src[j] === "$" && src[j + 1] === "(") {
          const close = closingParen(src, j + 1);
          expansion(`$(${nested(src.slice(j + 2, close))})`);
          j = close + 1;
        } else if (src[j] === "`") {
          const close = closingBacktick(src, j);
          expansion(`$(${nested(src.slice(j + 1, close))})`);
          j = close + 1;
        } else if (length > 0) {
          expansion(src.slice(j, j + length));
          j += length;
        } else {
          text(src[j]);
          j++;
        }
      }
      i = j + 1;
    } else if (ch === "$" && next === "(") {
      const close = closingParen(src, i + 1);
      expansion(`$(${nested(src.slice(i + 2, close))})`);
      i = close + 1;
    } else if (ch === "`") {
      const close = closingBacktick(src, i);
      expansion(`$(${nested(src.slice(i + 1, close))})`);
      i = close + 1;
    } else if (ch === "$" && variableAt(src, i) > 0) {
      const length = variableAt(src, i);
      expansion(src.slice(i, i + length));
      i += length;
    } else if (ch === "#" && cur === null) {
      const eol = src.indexOf("\n", i);
      i = eol === -1 ? src.length : eol;
    } else if (ch === " " || ch === "\t") {
      end();
      i++;
    } else if (ch === "\n") {
      end();
      i++;
      for (const doc of pending.splice(0)) {
        let length = 0;
        let lines = 0;
        while (i < src.length) {
          const eol = src.indexOf("\n", i);
          const line = src.slice(i, eol === -1 ? src.length : eol);
          i = eol === -1 ? src.length : eol + 1;
          if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
          length += line.length + (lines++ > 0 ? 1 : 0);
        }
        doc.token.text = `[heredoc: ${length} character${length === 1 ? "" : "s"}]`;
      }
      const last = out[out.length - 1];
      if (last !== undefined && !(last.t === "op" && last.text !== ")"))
        out.push({ t: "op", text: ";" });
    } else if (ch === "<" && next === "<" && src[i + 2] !== "<") {
      end();
      let j = i + 2;
      const stripTabs = src[j] === "-";
      if (stripTabs) j++;
      while (src[j] === " " || src[j] === "\t") j++;
      let delimiter = "";
      for (; j < src.length && !" \t\n;&|<>()".includes(src[j]); j++) {
        if (src[j] === "'" || src[j] === '"') {
          const close = src.indexOf(src[j], j + 1);
          delimiter += src.slice(j + 1, close === -1 ? src.length : close);
          j = close === -1 ? src.length : close;
        } else if (src[j] === "\\") {
          j++;
          delimiter += src[j] ?? "";
        } else delimiter += src[j];
      }
      const token = { t: "heredoc" as const, text: "[heredoc: not closed]" };
      out.push(token);
      pending.push({ delimiter, stripTabs, token });
      i = j;
    } else if ((ch === "<" || ch === ">") && next === "(") {
      end();
      const close = closingParen(src, i + 1);
      out.push({
        t: "word",
        value: `${ch}(${nested(src.slice(i + 2, close))})`,
        literal: "",
        quoted: false,
        expands: true,
      });
      i = close + 1;
    } else if (ch === "<" || ch === ">" || (ch === "&" && next === ">")) {
      // A file descriptor number in front belongs to the redirection
      let fd = "";
      const open = current();
      if (open !== null && !open.quoted && /^\d+$/.test(open.value)) {
        fd = open.value;
        cur = null;
      }
      end();
      let j = i;
      while (j < src.length && "<>&|".includes(src[j])) j++;
      let target = true;
      if (/[<>]&$/.test(src.slice(i, j)) && /[\d-]/.test(src[j] ?? "")) {
        while (/[\d-]/.test(src[j] ?? "")) j++;
        target = false;
      }
      out.push({ t: "redir", text: fd + src.slice(i, j), target });
      i = j;
    } else if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") {
      end();
      let j = i + 1;
      if (
        (ch === "&" || ch === "|" || ch === ";") &&
        (src[j] === ch || (ch === "|" && src[j] === "&"))
      )
        j++;
      out.push({ t: "op", text: src.slice(i, j) });
      i = j;
    } else {
      text(ch);
      i++;
    }
  }
  end();
  const trailing = (): boolean => {
    const last = out[out.length - 1];
    return last !== undefined && last.t === "op" && last.text === ";";
  };
  while (trailing()) out.pop();
  return out;
}

/** Text that may be shown, with everything that has the shape of a credential replaced */
function shownText(text: string): string {
  let out = text;
  const url = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#@\s]*@)?([^/?#\s]+)(\/\S*)?$/i.exec(text);
  if (url && WEBHOOK_HOSTS.includes(url[2].toLowerCase().replace(/:\d+$/, "")) && url[3])
    out = `${url[1]}${url[2]}/${placeholder(url[3].length - 1)}`;
  out = out.replace(EMAIL_IN_TEXT, "[email]");
  return redactText(out, ALL).replace(GENERATED, "[redacted]");
}

/** A word the way it is printed: in quotes when a shell would split or expand it otherwise */
function printed(text: string, w: { quoted: boolean; expands: boolean }): string {
  if (text === "") return w.quoted ? "''" : "";
  if (!w.quoted || !/[\s|&;<>()*?[\]{}~#!"'\\]/.test(text)) return text;
  return w.expands ? `"${text.replace(/"/g, '\\"')}"` : `'${text.replace(/'/g, "'\\''")}'`;
}

/**
 * True when a value reads as a name, number, path or host and not as a
 * credential: plain characters (`safeWord`), no `user:password` shape, and no
 * stretch of eight or more characters that mixes two or more digits with two
 * or more letters.
 */
export function readsAsName(text: string): boolean {
  if (safeWord(text) === undefined) return false;
  if (text.includes(":") && !text.includes("/")) return false;
  return !text.split(/[/.:@,+~#]/).some((part) => {
    if (part.length < 8) return false;
    return (part.match(/\d/g)?.length ?? 0) >= 2 && (part.match(/[A-Za-z]/g)?.length ?? 0) >= 2;
  });
}

type WordToken = Extract<Token, { t: "word" }>;

/** The value of a flag or variable `name`: shown when it is safe to, else its length */
function shownValue(name: string, w: WordToken, safeFlag: boolean): string {
  if (w.literal === "") return printed(w.value, w);
  if (SECRET_NAME.test(name) || TEXT_NAME.test(name)) return placeholder(w.value.length);
  // Quoted, and not the value of a flag known to name a place: text
  const ok = safeFlag ? safeWord(w.literal) !== undefined : !w.quoted && readsAsName(w.literal);
  return ok ? printed(shownText(w.value), w) : placeholder(w.value.length);
}

const part = (w: WordToken, value: string, literal = value): WordToken => ({
  ...w,
  value,
  literal,
});

/** One simple command: its words, with redirections and heredocs where they stood */
function renderCommand(tokens: Token[], piped: boolean, depth: number): string {
  // The command's own words: the word after a redirection is its target
  const words = tokens.filter(
    (t, i): t is WordToken =>
      t.t === "word" &&
      !(tokens[i - 1]?.t === "redir" && (tokens[i - 1] as { target: boolean }).target)
  );
  const assignment = (w: WordToken): RegExpExecArray | null =>
    /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(w.value);
  const first = words.findIndex((w) => !assignment(w));
  const names = words.slice(Math.max(first, 0)).map((w) => programName(w.literal));
  const known = names.find((n) => n in VALUE_FLAGS || n in BOOLEAN_FLAGS || n === "git");
  const program = known ?? names[0] ?? "";
  const valueFlags = [...(VALUE_FLAGS[program] ?? []), ...COMMON_VALUE_FLAGS];
  const booleanFlags = [
    ...(BOOLEAN_FLAGS[program] ?? []),
    ...(program === "git" ? GIT_PUSH_BOOLEAN_FLAGS : []),
  ];
  const emits = piped && TEXT_EMITTERS.includes(names[0] ?? "");

  const out: string[] = [];
  /** The flag whose value the next word is, or may be */
  let flag: { name: string; sure: boolean } | undefined;
  let position = -1;
  let afterDashes = false;
  let redirected = false;
  let hidden = 0;
  for (const token of tokens) {
    if (token.t === "heredoc") {
      out.push(`<< ${token.text}`);
      continue;
    }
    if (token.t === "redir") {
      out.push(token.text);
      redirected = token.target;
      continue;
    }
    if (token.t === "op") continue;
    const w = token;
    if (redirected) {
      redirected = false;
      // `<<<` gives the word to the command as text
      const before = out[out.length - 1];
      out.push(before === "<<<" ? placeholder(w.value.length) : printed(shownText(w.value), w));
      continue;
    }
    position++;
    const assigned = assignment(w);
    if (position < first || (first === -1 && assigned)) {
      const name = (assigned as RegExpExecArray)[1];
      out.push(
        `${name}=${shownValue(name, part(w, w.value.slice(name.length + 1), w.literal.slice(Math.min(w.literal.length, name.length + 1))), false)}`
      );
      continue;
    }
    if (position === first) {
      out.push(printed(shownText(w.value), w));
      continue;
    }
    if (emits) {
      hidden += w.value.length + (hidden > 0 ? 1 : 0);
      continue;
    }
    if (flag?.sure || (flag && !w.value.startsWith("-"))) {
      const name = flag.name;
      flag = undefined;
      if (name === "-c" && SHELLS.includes(program) && depth < MAX_DEPTH) {
        out.push(`'${renderShell(w.value, depth + 1)}'`);
        continue;
      }
      out.push(shownValue(name, w, SAFE_VALUE_FLAGS.includes(name)));
      continue;
    }
    flag = undefined;
    const v = w.value;
    if (!afterDashes && v.startsWith("-") && v.length > 1 && !(w.quoted && /\s/.test(v))) {
      if (v === "--") {
        afterDashes = true;
        out.push(v);
        continue;
      }
      const eq = v.indexOf("=");
      const name = eq === -1 ? v : v.slice(0, eq);
      if (!/^(?:--[A-Za-z][A-Za-z0-9-]*|-[A-Za-z][A-Za-z-]*|-\d+)$/.test(name)) {
        // Not the shape of a flag name: a value glued to a short flag, or something else
        out.push(
          /^-[A-Za-z]/.test(v)
            ? `${v.slice(0, 2)}${placeholder(v.length - 2)}`
            : placeholder(v.length)
        );
        continue;
      }
      if (eq !== -1) {
        const value = part(w, v.slice(eq + 1), w.literal.slice(Math.min(w.literal.length, eq + 1)));
        out.push(`${name}=${shownValue(name, value, SAFE_VALUE_FLAGS.includes(name))}`);
        continue;
      }
      if (GLUED_PASSWORD.includes(program) && /^-p./.test(name)) {
        out.push(`-p${placeholder(name.length - 2)}`);
        continue;
      }
      out.push(name);
      if (valueFlags.includes(name)) flag = { name, sure: true };
      else if (!booleanFlags.includes(name) && !name.startsWith("--no-") && !/^-\d+$/.test(name))
        flag = { name, sure: false };
      continue;
    }
    if (assigned) {
      const name = assigned[1];
      out.push(
        `${name}=${shownValue(name, part(w, v.slice(name.length + 1), w.literal.slice(Math.min(w.literal.length, name.length + 1))), false)}`
      );
      continue;
    }
    if (names[0] === "eval" && depth < MAX_DEPTH) {
      out.push(`'${renderShell(v, depth + 1)}'`);
      continue;
    }
    out.push(printed(shownText(v), w));
  }
  if (emits && hidden > 0) out.push(placeholder(hidden));
  return out.join(" ");
}

/** A command line with every command, operator and redirection, and values treated as above */
function renderShell(source: string, depth: number): string {
  if (depth > MAX_DEPTH) return placeholder(source.length);
  const tokens = lex(source, depth);
  const out: string[] = [];
  let command: Token[] = [];
  const flush = (piped: boolean): void => {
    if (command.length > 0) out.push(renderCommand(command, piped, depth));
    command = [];
  };
  for (const token of tokens) {
    if (token.t === "op") {
      flush(token.text === "|" || token.text === "|&");
      out.push(token.text);
    } else command.push(token);
  }
  flush(false);
  return out.filter((s) => s !== "").join(" ");
}

/** The input of a tool that is not a shell: its keys, and of its values what reads as a name */
function renderValue(value: unknown, key: string, depth: number): unknown {
  if (typeof value === "string") {
    if (value === "") return "";
    return !SECRET_NAME.test(key) && !TEXT_NAME.test(key) && readsAsName(value)
      ? value
      : placeholder(value.length);
  }
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_DEPTH) return "[…]";
  if (Array.isArray(value)) return value.map((v) => renderValue(v, key, depth + 1));
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [
        safeWord(k) ?? placeholder(k.length),
        renderValue((value as Record<string, unknown>)[k], k, depth + 1),
      ])
  );
}

/** A command line as the person who approves it reads it; never throws */
export function renderCommandLine(command: string): string {
  try {
    return renderShell(command, 0);
  } catch {
    return `[unreadable command: ${command.length} characters]`;
  }
}

/** The input of a tool other than the shell as the person who approves it reads it */
export function renderToolInput(tool: string, input: unknown): string {
  try {
    return `${redactText(tool, 200)} ${JSON.stringify(renderValue(input, "", 0)) ?? ""}`.trim();
  } catch {
    return `${redactText(tool, 200)} [unreadable input]`;
  }
}
