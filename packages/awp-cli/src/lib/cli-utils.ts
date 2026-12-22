/**
 * CLI utility functions.
 *
 * Shared helpers for command implementations.
 */

import {
  withWorkspaceStore,
  type SnapshotSection,
  type SocietyStore,
} from "@agent-workspace/store";
import { findWorkspaceRoot } from "./workspace.js";

/**
 * Require that we're in an AWP workspace.
 * Exits with error code 1 if not found.
 *
 * @returns The workspace root path
 */
export async function requireWorkspaceRoot(): Promise<string> {
  const root = await findWorkspaceRoot();
  if (!root) {
    console.error("Error: Not in an AWP workspace. Run 'awp init' to create one.");
    process.exit(1);
  }
  return root;
}

/** Ends a command from inside `mutateWorkspace`: nothing is written, `message` goes to stderr. */
class CommandFailure extends Error {}

/** Ends a `mutateWorkspace` callback without writing and hands `value` back to the command. */
class Unwritten {
  constructor(readonly value: unknown) {}
}

/**
 * Fail the command from inside a `mutateWorkspace` callback. Use this in place of
 * `process.exit(1)` there: exiting inside the callback would leave the workspace lock behind.
 */
export function fail(message: string): never {
  throw new CommandFailure(message);
}

/** Leave a `mutateWorkspace` callback without writing anything; the call returns `value`. */
export function skipWrite<T>(value: T): never {
  throw new Unwritten(value);
}

/**
 * Change stored state: `fn` loads what it needs from `store`, checks it, changes it and saves it.
 *
 * Every command that writes goes through here, so that reading and writing happen in ONE store
 * session, under the workspace lock. Loading in one session and saving in another lets a
 * concurrent `awp` process write in between, and the save then silently undoes that write.
 */
export async function mutateWorkspace<T>(
  workspaceRoot: string,
  sections: SnapshotSection[],
  fn: (store: SocietyStore) => Promise<T>
): Promise<T> {
  try {
    return await withWorkspaceStore(workspaceRoot, fn, { mutate: true, sections });
  } catch (err) {
    if (err instanceof Unwritten) return err.value as T;
    if (err instanceof CommandFailure) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}
