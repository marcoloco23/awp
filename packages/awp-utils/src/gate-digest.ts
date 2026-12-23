/**
 * What identifies one tool call for the enforcing gate: a canonical form of
 * its input and a digest over it. An approval is given for a digest, so the
 * form has to be the same for two spellings of the same call and different for
 * any call that does something else.
 */

import { createHash } from "node:crypto";
import { parseShellCommands } from "./gate-shell.js";
import { redactText } from "./gate.js";

/** Characters that mean something to a shell when they are not quoted */
const SHELL_SPECIAL = new Set([..." \t\n|&;()<>$`\\\"'*?[]{}~#!="]);

/** Marks an expansion inside double quotes, which a shell does not split into words */
const QUOTED_EXPANSION = "\u0001";

/** Index after the `)` that closes the `(` at `open`, or the end of the text */
function afterParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") i++;
    else if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      i = end === -1 ? src.length : end;
    } else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i + 1;
  }
  return src.length;
}

/**
 * A command line in one spelling: runs of blanks become one space, comments go,
 * and every quoted or escaped character is written the same way whichever
 * quotes were used, so `git push "origin" main` and `git push origin 'main'`
 * are the same text. Nothing is expanded. A quoted character that is special to
 * a shell stays told apart from the unquoted one (`'*'` is not `*`), and an
 * expansion inside double quotes from one outside. Spacing around operators is
 * kept: `a&&b` and `a && b` differ. A command line with a heredoc is returned
 * as it is, because blanks in a heredoc body are data.
 */
export function canonicalCommand(source: string): string {
  if (source.includes("<<")) return source;
  const tokens: string[] = [];
  let cur: string | null = null;
  const add = (text: string): void => {
    cur = (cur ?? "") + text;
  };
  const literal = (ch: string): void => add(SHELL_SPECIAL.has(ch) ? `\\${ch}` : ch);
  const end = (): void => {
    if (cur !== null) tokens.push(cur);
    cur = null;
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "\\") {
      if (next === "\n") i += 2;
      else {
        if (next !== undefined) literal(next);
        i += 2;
      }
    } else if (ch === "'") {
      const close = source.indexOf("'", i + 1);
      const stop = close === -1 ? source.length : close;
      add("");
      for (const c of source.slice(i + 1, stop)) literal(c);
      i = stop + 1;
    } else if (ch === '"') {
      add("");
      let j = i + 1;
      while (j < source.length && source[j] !== '"') {
        const c = source[j];
        if (c === "\\" && j + 1 < source.length) {
          if ('"$`\\'.includes(source[j + 1])) literal(source[j + 1]);
          else if (source[j + 1] !== "\n") {
            literal("\\");
            literal(source[j + 1]);
          }
          j += 2;
        } else if (c === "$" && source[j + 1] === "(") {
          const stop = afterParen(source, j + 1);
          add(QUOTED_EXPANSION + source.slice(j, stop));
          j = stop;
        } else if (c === "$" || c === "`") {
          add(QUOTED_EXPANSION + c);
          j++;
        } else {
          literal(c);
          j++;
        }
      }
      i = j + 1;
    } else if (ch === "$" && next === "(") {
      const stop = afterParen(source, i + 1);
      add(source.slice(i, stop));
      i = stop;
    } else if (ch === "`") {
      const close = source.indexOf("`", i + 1);
      const stop = close === -1 ? source.length : close + 1;
      add(source.slice(i, stop));
      i = stop;
    } else if (ch === "#" && cur === null) {
      const eol = source.indexOf("\n", i);
      i = eol === -1 ? source.length : eol;
    } else if (ch === " " || ch === "\t") {
      // A carriage return is not a blank to a shell: it stays part of its word
      end();
      i++;
    } else if (ch === "\n") {
      end();
      if (tokens.length > 0 && tokens[tokens.length - 1] !== "\n") tokens.push("\n");
      i++;
    } else {
      add(ch);
      i++;
    }
  }
  end();
  while (tokens[tokens.length - 1] === "\n") tokens.pop();
  return tokens.join(" ");
}

/** JSON with sorted keys, so two objects with the same content give the same text */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

/** One risky part as it enters the digest */
export interface DigestPart {
  class: string;
  kind: string;
  effect: string;
  target?: string;
  /** Where a push goes: the remote's push URL and, if set, its push refspecs */
  dest?: string;
}

/** What a call digest is computed over */
export interface DigestInput {
  harness: string;
  /** Identity of the repository: its origin URL, or its path when it has none */
  repoId: string;
  /** Directory the call runs in */
  cwd: string;
  tool: string;
  /** The tool's input object */
  input: unknown;
  /** The risky parts of the call, in the order they were found */
  parts: readonly DigestPart[];
}

/**
 * The canonical form of a tool's input: of a `Bash` call only its command line
 * (`canonicalCommand`), because the description and the timeout a model adds
 * change between two tries of the same command; of every other tool the whole
 * input with sorted keys.
 */
export function canonicalCall(tool: string, input: unknown): string {
  const command = (input as { command?: unknown } | null)?.command;
  if (tool === "Bash" && typeof command === "string") return canonicalCommand(command);
  return stableJson(input);
}

/**
 * Digest of one tool call: SHA-256 over harness, repository, directory, tool,
 * the class, kind, effect and target of each risky part, and the canonical
 * input. 64 hex characters.
 */
export function callDigest(call: DigestInput): string {
  const body = stableJson({
    v: 1,
    harness: call.harness,
    repo: call.repoId,
    cwd: call.cwd,
    tool: call.tool,
    parts: call.parts.map((p) => ({
      class: p.class,
      kind: p.kind,
      effect: p.effect,
      target: p.target ?? null,
      ...(p.dest !== undefined ? { dest: p.dest } : {}),
    })),
    call: canonicalCall(call.tool, call.input),
  });
  return createHash("sha256").update(body).digest("hex");
}

/** Longest rendering of a call that is stored with an approval request */
export const CALL_RENDER_MAX = 2000;

/** A run of letters and digits in both cases: the shape of a generated secret */
const GENERATED =
  /(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{20,}/g;

/** A call as a person who has to approve it reads it */
export interface RenderedCall {
  /** The whole call, redacted, at most `max` characters */
  text: string;
  /** Commands on the line as the gate's parser reads it; 1 for a tool that is not a shell */
  commands: number;
  /** Characters left out at the end */
  cut: number;
}

/**
 * The whole of a tool call for the person who decides on it: of a `Bash` call
 * the command line, of another tool its input as JSON. Everything that looks
 * like a credential is replaced (the rules of `redactText`, the user part of
 * a URL, and long words with digits and both cases), line breaks become
 * blanks, and the text is cut at `max` characters.
 *
 * An approval is given for the whole call, so the whole call has to be shown:
 * the classifier's summary names only the part it recognised.
 */
export function renderCall(tool: string, input: unknown, max = CALL_RENDER_MAX): RenderedCall {
  const command = (input as { command?: unknown } | null)?.command;
  const shell = tool === "Bash" && typeof command === "string";
  const raw = shell ? command : `${tool} ${stableJson(input)}`;
  let commands = 1;
  if (shell) {
    try {
      commands = Math.max(1, parseShellCommands(command).length);
    } catch {
      // A line the parser cannot read is one command to the reader
    }
  }
  const redacted = redactText(raw, Number.MAX_SAFE_INTEGER).replace(GENERATED, "[redacted]");
  return redacted.length > max
    ? { text: redacted.slice(0, max), commands, cut: redacted.length - max }
    : { text: redacted, commands, cut: 0 };
}
