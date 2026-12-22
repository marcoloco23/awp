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

// The opening fence may be preceded by a BOM, blank lines or spaces (`\s` covers all
// three): an editor or a paste that shifts the block must not make it read as absent.
const FRONTMATTER_REGEX =
  /^\s*---[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?---[ \t]*(?:\r?\n|$)([\s\S]*)$/;
const EMPTY_FRONTMATTER_REGEX = /^\s*---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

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
  const emptyMatch = EMPTY_FRONTMATTER_REGEX.exec(raw);
  if (emptyMatch) {
    return { data: {}, content: emptyMatch[1] ?? "" };
  }

  const match = FRONTMATTER_REGEX.exec(raw);
  if (!match) {
    return { data: {}, content: raw };
  }

  const [, yamlBlock, content] = match;
  const parsed: unknown = parseYaml(yamlBlock);
  const data =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};

  return { data, content: content ?? "" };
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
    return content;
  }
  const yamlStr = stringifyYaml(cleaned, { lineWidth: 0 });
  const normalizedYaml = yamlStr.endsWith("\n") ? yamlStr : `${yamlStr}\n`;
  return `---\n${normalizedYaml}---\n${content}`;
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
