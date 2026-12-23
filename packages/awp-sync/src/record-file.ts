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
  if (!hasFrontmatter(raw)) throw new Error("no frontmatter: not an AWP record");
  return { ...doc, raw };
}

/** The reason a record could not be read, in one line. */
export function unreadableReason(err: unknown): string {
  // First line only: a YAML error continues with a code excerpt after "...:"
  const text = err instanceof Error ? err.message : String(err);
  return text.split("\n")[0].replace(/:$/, "");
}

/**
 * The error for reputation profiles a signal sync could not read. Signal sync stops
 * as a whole: reading on past them would advance the sync watermark beyond their
 * signals, and they would never be synced once the files are fixed.
 */
export function unreadableProfilesError(
  workspace: string,
  unreadable: { path: string; reason: string }[]
): Error {
  const list = unreadable.map((file) => `${file.path} (${file.reason})`).join(", ");
  return new Error(
    `Refusing to sync signals: ${list} in ${workspace} could not be read. Fix or move the file, then try again.`
  );
}
