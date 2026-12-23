/**
 * Reading workspace records for sync.
 */

import { hasFrontmatter, parseDocument, readWorkspaceText, type ParsedDocument } from "@agent-workspace/utils";

/**
 * Read a record file, on either side of a sync. Throws when the file is there but is
 * not a readable record: not valid UTF-8, a NUL byte, frontmatter that does not parse,
 * no frontmatter at all, or a symlink whose target is gone. Sync never writes over
 * such a file and never takes it for a missing one.
 */
export async function readRecordFile(path: string): Promise<ParsedDocument & { raw: string }> {
  const raw = await readWorkspaceText(path);
  const doc = parseDocument(raw);
  if (!hasFrontmatter(raw)) throw new NotARecordError("no frontmatter: not an AWP record");
  return { ...doc, raw };
}

/** A readable text file without frontmatter: plain notes, not an AWP record. */
export class NotARecordError extends Error {}

/** The reason a record could not be read, in one line. */
export function unreadableReason(err: unknown): string {
  // First line only: a YAML error continues with a code excerpt after "...:"
  const text = err instanceof Error ? err.message : String(err);
  return text.split("\n")[0].replace(/:$/, "");
}
