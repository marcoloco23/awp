import { readFile } from "node:fs/promises";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { BaseFrontmatter, WorkspaceFile } from "@agent-workspace/core";
import { atomicWriteFile } from "./safe-io.js";

/**
 * Result of parsing a Markdown document with optional YAML frontmatter.
 */
export interface ParsedDocument {
  /** Parsed YAML frontmatter object (empty object when no frontmatter is present) */
  data: Record<string, unknown>;
  /** Markdown body content following the frontmatter block */
  content: string;
}

// The opening fence may be preceded by a BOM and blank lines: an editor or a paste that
// shifts the block down must not make it read as absent. The fence itself starts at
// column 0, so an indented "---" (a code block, a nested list) never opens frontmatter.
// The closing fence is a line of its own at column 0 too: "a ---" or an indented "---"
// inside the YAML (a block scalar) does not end the block.
const FRONTMATTER_REGEX =
  /^\uFEFF?(?:[ \t]*\r?\n)*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;
// The rule before 0.12, which also closed at an indented "---" or one at the end of a
// line ("title: t---"). Used only when the strict rule finds no mapping, so files that
// were records before stay records.
const LENIENT_FRONTMATTER_REGEX =
  /^\uFEFF?(?:[ \t]*\r?\n)*---[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?---[ \t]*(?:\r?\n|$)([\s\S]*)$/;
const EMPTY_FRONTMATTER_REGEX =
  /^\uFEFF?(?:[ \t]*\r?\n)*---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

/**
 * Parse a Markdown document with optional YAML frontmatter.
 *
 * Completely stateless and cache-free: every call parses fresh objects so
 * read-modify-write callers can safely mutate `data` without poisoning
 * subsequent parses of identical content.
 *
 * @param raw - Raw Markdown file content
 * @returns Fresh `{ data, content }` object
 */
export function parseDocument(raw: string): ParsedDocument {
  return splitFrontmatter(raw) ?? { data: {}, content: raw };
}

/**
 * Whether a document opens with a frontmatter block (possibly an empty one), as
 * opposed to being all body. False for a block that is not valid YAML.
 */
export function hasFrontmatter(raw: string): boolean {
  try {
    return splitFrontmatter(raw) !== null;
  } catch {
    return false;
  }
}

/**
 * Split off the frontmatter block, or return null when the document has none. A
 * fenced block whose YAML is not a mapping (prose between two horizontal rules, a
 * list, a scalar) is body text, not frontmatter: dropping it would lose content.
 */
function splitFrontmatter(raw: string): ParsedDocument | null {
  const emptyMatch = EMPTY_FRONTMATTER_REGEX.exec(raw);
  if (emptyMatch) {
    return { data: {}, content: emptyMatch[1] ?? "" };
  }

  let strictError: unknown;
  try {
    const strict = mappingBlock(FRONTMATTER_REGEX.exec(raw));
    if (strict) return strict;
  } catch (err) {
    strictError = err;
  }
  const lenientMatch = LENIENT_FRONTMATTER_REGEX.exec(raw);
  if (lenientMatch) {
    try {
      // A mapping, or null: a block that is not a mapping was body text before 0.12 too
      return mappingBlock(lenientMatch);
    } catch {
      // Not YAML under the old rule either: the strict rule's result stands
    }
  }
  if (strictError !== undefined) throw strictError;
  return null;
}

/** The frontmatter of a fence match, or null when there is no match or its YAML is not a mapping. */
function mappingBlock(match: RegExpExecArray | null): ParsedDocument | null {
  if (!match) return null;

  const [, yamlBlock, content] = match;
  if (yamlBlock.trim() === "") {
    return { data: {}, content: content ?? "" };
  }
  const parsed: unknown = parseYaml(yamlBlock);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return { data: parsed as Record<string, unknown>, content: content ?? "" };
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Decode a workspace text file without losing anything: invalid UTF-8 and NUL bytes
 * throw instead of being replaced or truncating the text later. A BOM is dropped.
 */
export function decodeWorkspaceText(bytes: Uint8Array): string {
  let text: string;
  try {
    text = STRICT_UTF8.decode(bytes);
  } catch {
    throw new Error("the file is not valid UTF-8 text");
  }
  if (text.includes("\0")) {
    throw new Error("the file contains NUL bytes and is not a text file");
  }
  return text;
}

/**
 * Read a workspace text file with `decodeWorkspaceText`.
 */
export async function readWorkspaceText(filePath: string): Promise<string> {
  return decodeWorkspaceText(await readFile(filePath));
}

/**
 * Serialize Markdown content and YAML frontmatter into a single document string.
 *
 * Recursively strips `undefined` values from `data` before YAML serialization.
 *
 * @param content - Markdown body content
 * @param data - Frontmatter metadata object
 * @returns Serialized Markdown document with YAML frontmatter
 */
export function stringifyDocument(content: string, data: Record<string, unknown>): string {
  const cleaned = stripUndefined(data) as Record<string, unknown>;
  if (!cleaned || Object.keys(cleaned).length === 0) {
    // A body that itself opens with a frontmatter-shaped block keeps an explicit empty
    // block in front, so the next read does not take the body's block for frontmatter.
    return bodyOpensWithFence(content) ? `---\n---\n${content}` : content;
  }
  const yamlStr = stringifyYaml(cleaned, { lineWidth: 0 });
  const normalizedYaml = yamlStr.endsWith("\n") ? yamlStr : `${yamlStr}\n`;
  return `---\n${normalizedYaml}---\n${content}`;
}

function bodyOpensWithFence(content: string): boolean {
  try {
    return splitFrontmatter(content) !== null;
  } catch {
    // A fenced block with unparseable YAML: a reader would trip over it
    return true;
  }
}

/**
 * Parse an AWP workspace file (Markdown with YAML frontmatter).
 *
 * @template T - The frontmatter type
 * @param filePath - Path to the file
 * @returns Parsed workspace file
 */
export async function parseWorkspaceFile<T extends BaseFrontmatter>(
  filePath: string
): Promise<WorkspaceFile<T>> {
  const raw = await readFile(filePath, "utf-8");
  const { data, content } = parseDocument(raw);
  return {
    frontmatter: data as T,
    body: content,
    filePath,
  };
}

/**
 * Serialize a workspace file back to Markdown with YAML frontmatter.
 *
 * @param file - The workspace file to serialize
 * @returns Serialized content string
 */
export function serializeWorkspaceFile<T extends BaseFrontmatter>(file: WorkspaceFile<T>): string {
  return stringifyDocument(file.body, file.frontmatter as unknown as Record<string, unknown>);
}

/**
 * Recursively strip `undefined` values from an object/array, so it can be
 * safely YAML-dumped.
 */
export function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUndefined);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out;
  }
  return value;
}

/**
 * Write a workspace file to disk.
 *
 * @param file - The workspace file to write
 */
export async function writeWorkspaceFile<T extends BaseFrontmatter>(
  file: WorkspaceFile<T>
): Promise<void> {
  const content = serializeWorkspaceFile(file);
  await atomicWriteFile(file.filePath, content);
}

/**
 * Extract the type from frontmatter data.
 *
 * @param data - The frontmatter data
 * @returns The type string or undefined
 */
export function getFrontmatterType(data: Record<string, unknown>): string | undefined {
  return typeof data.type === "string" ? data.type : undefined;
}
