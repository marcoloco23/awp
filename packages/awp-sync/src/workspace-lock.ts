/**
 * Locking for sync writes into a workspace.
 */

import { withFileLock, withStoreLock } from "@agent-workspace/utils";

/**
 * Run `fn` while holding the workspace's store lock and the lock of one of its files.
 *
 * The store lock is what CLI and MCP writes hold for a whole session, so a sync write
 * never lands in the middle of one, and no session starts in the middle of ours. It
 * is always taken first and the file lock second, so the two cannot deadlock.
 */
export function withWorkspaceFileLock<T>(
  workspace: string,
  filePath: string,
  fn: () => Promise<T>
): Promise<T> {
  return withStoreLock(workspace, () => withFileLock(filePath, fn));
}
