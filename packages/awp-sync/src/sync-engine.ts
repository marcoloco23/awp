/**
 * Sync engine — orchestrates transport, state, and operations.
 *
 * Provides high-level pull/push/diff APIs that coordinate:
 * - Remote registry lookup
 * - Transport connection
 * - Artifact diff computation
 * - Artifact sync operations
 * - Sync state updates
 */

import { getRemote, touchRemoteSync } from "./remote-registry.js";
import { loadSyncState, saveSyncState, computeArtifactDiff } from "./sync-state.js";
import { createTransport } from "./transport/index.js";
import { scanLocalArtifacts, pullArtifacts, pushArtifacts, buildFilter } from "./operations/artifact-sync.js";
import { exportSignals, importSignals } from "./operations/signal-sync.js";
import type {
  ExportedSignalBatch,
  SignalSyncResult,
  SyncResult,
  SyncDiffEntry,
  SyncState,
  SyncOptions,
} from "./types.js";

/** Diff entries skipped to protect a file that could not be read or differs only by case. */
function refusedEntries(diffEntries: SyncDiffEntry[]): { slug: string; reason: string }[] {
  return diffEntries.filter((e) => e.refused).map((e) => ({ slug: e.slug, reason: e.reason }));
}

export class SyncEngine {
  constructor(private readonly workspace: string) {}

  /**
   * Compute diff between local and remote artifacts.
   */
  async diff(
    remoteName: string,
    direction: "pull" | "push",
    options?: SyncOptions
  ): Promise<SyncDiffEntry[]> {
    const remote = await getRemote(this.workspace, remoteName);
    if (!remote) throw new Error(`Remote "${remoteName}" not found`);

    const transport = createTransport(remote);
    try {
      await transport.connect(remote);

      const filter = buildFilter(options);
      // A push sees every remote name, as push() does
      const [localArtifacts, remoteArtifacts] = await Promise.all([
        scanLocalArtifacts(this.workspace),
        transport.listArtifacts(direction === "push" ? undefined : filter),
      ]);

      // Apply slug filter to local artifacts too
      const slugPattern = filter?.slugPattern;
      const filteredLocal = slugPattern
        ? localArtifacts.filter((a) => {
            const pattern = slugPattern.replace(/\*/g, ".*");
            return new RegExp(`^${pattern}$`).test(a.slug);
          })
        : localArtifacts;

      const syncState = await loadSyncState(this.workspace, remoteName);
      return computeArtifactDiff(filteredLocal, remoteArtifacts, syncState, direction);
    } finally {
      await transport.disconnect();
    }
  }

  /**
   * Pull artifacts from a remote workspace.
   */
  async pull(remoteName: string, options?: SyncOptions): Promise<SyncResult> {
    const remote = await getRemote(this.workspace, remoteName);
    if (!remote) throw new Error(`Remote "${remoteName}" not found`);

    const transport = createTransport(remote);
    let result: SyncResult;

    try {
      await transport.connect(remote);

      const filter = buildFilter(options);
      const [localArtifacts, remoteArtifacts] = await Promise.all([
        scanLocalArtifacts(this.workspace),
        transport.listArtifacts(filter),
      ]);

      const syncState = await loadSyncState(this.workspace, remoteName);
      const diffEntries = computeArtifactDiff(localArtifacts, remoteArtifacts, syncState, "pull");

      if (options?.dryRun) {
        return {
          remote: remoteName,
          direction: "pull",
          timestamp: new Date().toISOString(),
          imported: diffEntries.filter((e) => e.action === "import").map((e) => e.slug),
          updated: diffEntries.filter((e) => e.action === "fast-forward" || e.action === "merge").map((e) => e.slug),
          conflicts: diffEntries.filter((e) => e.action === "conflict").map((e) => e.slug),
          skipped: diffEntries.filter((e) => e.action === "skip").map((e) => e.slug),
          refused: refusedEntries(diffEntries),
          signalsSynced: 0,
        };
      }

      const { imported, updated, conflicts } = await pullArtifacts(
        this.workspace,
        remoteName,
        transport,
        diffEntries,
        options
      );

      // Update sync state watermarks for successfully synced artifacts
      await this.updateSyncStateAfterPull(remoteName, syncState, diffEntries, localArtifacts, remoteArtifacts, imported, updated);

      // Update remote lastSync timestamp
      await touchRemoteSync(this.workspace, remoteName);

      result = {
        remote: remoteName,
        direction: "pull",
        timestamp: new Date().toISOString(),
        imported,
        updated,
        conflicts,
        skipped: diffEntries.filter((e) => e.action === "skip").map((e) => e.slug),
        refused: refusedEntries(diffEntries),
        signalsSynced: 0,
      };
    } finally {
      await transport.disconnect();
    }

    return result;
  }

  /**
   * Push artifacts to a remote workspace.
   */
  async push(remoteName: string, options?: SyncOptions): Promise<SyncResult> {
    const remote = await getRemote(this.workspace, remoteName);
    if (!remote) throw new Error(`Remote "${remoteName}" not found`);

    const transport = createTransport(remote);
    let result: SyncResult;

    try {
      await transport.connect(remote);

      const filter = buildFilter(options);
      // Every remote name: one the filter leaves out can still be the file a push writes
      const [localArtifacts, remoteArtifacts] = await Promise.all([
        scanLocalArtifacts(this.workspace),
        transport.listArtifacts(),
      ]);

      const slugPattern = filter?.slugPattern;
      const filteredLocal = slugPattern
        ? localArtifacts.filter((a) => {
            const pattern = slugPattern.replace(/\*/g, ".*");
            return new RegExp(`^${pattern}$`).test(a.slug);
          })
        : localArtifacts;

      const syncState = await loadSyncState(this.workspace, remoteName);
      const diffEntries = computeArtifactDiff(filteredLocal, remoteArtifacts, syncState, "push");

      if (options?.dryRun) {
        return {
          remote: remoteName,
          direction: "push",
          timestamp: new Date().toISOString(),
          imported: [],
          updated: diffEntries.filter((e) => e.action === "push").map((e) => e.slug),
          conflicts: diffEntries.filter((e) => e.action === "conflict").map((e) => e.slug),
          skipped: diffEntries.filter((e) => e.action === "skip").map((e) => e.slug),
          refused: refusedEntries(diffEntries),
          signalsSynced: 0,
        };
      }

      const { pushed, conflicts } = await pushArtifacts(this.workspace, transport, diffEntries);

      // Update sync state for pushed artifacts
      await this.updateSyncStateAfterPush(remoteName, syncState, localArtifacts, remoteArtifacts, pushed);

      await touchRemoteSync(this.workspace, remoteName);

      result = {
        remote: remoteName,
        direction: "push",
        timestamp: new Date().toISOString(),
        imported: [],
        updated: pushed,
        conflicts,
        skipped: diffEntries.filter((e) => e.action === "skip").map((e) => e.slug),
        refused: refusedEntries(diffEntries),
        signalsSynced: 0,
      };
    } finally {
      await transport.disconnect();
    }

    return result;
  }

  /**
   * Pull reputation signals from a remote workspace. Signals of readable profiles are
   * imported; reputation files that cannot be read, on either side, are reported, and
   * the watermark then stays where it was so their signals follow once fixed (an
   * import skips signals it already has).
   */
  async pullSignals(remoteName: string, since?: string): Promise<SignalSyncResult> {
    const remote = await getRemote(this.workspace, remoteName);
    if (!remote) throw new Error(`Remote "${remoteName}" not found`);

    const transport = createTransport(remote);
    try {
      await transport.connect(remote);

      const syncState = await loadSyncState(this.workspace, remoteName);
      const sinceTimestamp = since || watermark(syncState, "pulledThrough");

      const batch = await transport.readSignalsSince(sinceTimestamp);
      const result = signalResult(batch, await importSignals(this.workspace, batch), "remote");

      // Update signal sync state
      advanceWatermark(syncState, "pulledThrough", isComplete(result) ? batch.exportedAt : undefined);
      syncState.signals.signalCount += result.imported;
      syncState.lastSync = new Date().toISOString();
      await saveSyncState(this.workspace, remoteName, syncState);

      await touchRemoteSync(this.workspace, remoteName);

      return result;
    } finally {
      await transport.disconnect();
    }
  }

  /**
   * Push reputation signals to a remote workspace.
   * Exports local signals and writes them into the remote workspace. Unreadable
   * reputation files are handled as in `pullSignals`.
   */
  async pushSignals(remoteName: string): Promise<SignalSyncResult> {
    const remote = await getRemote(this.workspace, remoteName);
    if (!remote) throw new Error(`Remote "${remoteName}" not found`);

    if (remote.transport !== "local-fs") {
      throw new Error("Signal push is currently only supported for local-fs transport");
    }

    // Same check artifact push does: the target must be an existing AWP workspace,
    // otherwise importSignals would create reputation files at an arbitrary path.
    const transport = createTransport(remote);
    try {
      await transport.connect(remote);
    } finally {
      await transport.disconnect();
    }

    const syncState = await loadSyncState(this.workspace, remoteName);
    const batch = await exportSignals(this.workspace, watermark(syncState, "pushedThrough"));

    if (batch.signals.length === 0) return signalResult(batch, undefined, "local");

    // Import signals directly into the remote workspace
    const result = signalResult(batch, await importSignals(remote.url, batch), "local");

    // Update signal sync state
    advanceWatermark(syncState, "pushedThrough", isComplete(result) ? batch.exportedAt : undefined);
    syncState.signals.signalCount += result.imported;
    syncState.lastSync = new Date().toISOString();
    await saveSyncState(this.workspace, remoteName, syncState);

    await touchRemoteSync(this.workspace, remoteName);

    return result;
  }

  /** Update sync state watermarks after a pull operation */
  private async updateSyncStateAfterPull(
    remoteName: string,
    syncState: ReturnType<typeof loadSyncState> extends Promise<infer T> ? T : never,
    diffEntries: SyncDiffEntry[],
    _localArtifacts: { slug: string; version: number }[],
    remoteArtifacts: { slug: string; version: number }[],
    imported: string[],
    updated: string[]
  ): Promise<void> {
    const remoteMap = new Map(remoteArtifacts.map((a) => [a.slug, a]));
    const synced = new Set([...imported, ...updated]);

    for (const entry of diffEntries) {
      if (!synced.has(entry.slug)) continue;

      const remoteArtifact = remoteMap.get(entry.slug);
      if (!remoteArtifact) continue;

      // After pull: local version = remote version (for import/fast-forward)
      // For merge: local version was incremented by the merge
      syncState.artifacts[entry.slug] = {
        localVersionAtSync: remoteArtifact.version + (entry.action === "merge" ? 1 : 0),
        remoteVersionAtSync: remoteArtifact.version,
        lastSyncedAt: new Date().toISOString(),
      };
    }

    syncState.lastSync = new Date().toISOString();
    await saveSyncState(this.workspace, remoteName, syncState);
  }

  /** Update sync state watermarks after a push operation */
  private async updateSyncStateAfterPush(
    remoteName: string,
    syncState: ReturnType<typeof loadSyncState> extends Promise<infer T> ? T : never,
    localArtifacts: { slug: string; version: number }[],
    _remoteArtifacts: { slug: string; version: number }[],
    pushed: string[]
  ): Promise<void> {
    const localMap = new Map(localArtifacts.map((a) => [a.slug, a]));
    const pushedSet = new Set(pushed);

    for (const slug of pushedSet) {
      const localArtifact = localMap.get(slug);
      if (!localArtifact) continue;

      syncState.artifacts[slug] = {
        localVersionAtSync: localArtifact.version,
        remoteVersionAtSync: localArtifact.version, // After push, remote has our version
        lastSyncedAt: new Date().toISOString(),
      };
    }

    syncState.lastSync = new Date().toISOString();
    await saveSyncState(this.workspace, remoteName, syncState);
  }
}

/**
 * One result from the sending side's batch and the receiving side's import. Paths are
 * prefixed with the side they are on when it is not the side the command runs in.
 */
function signalResult(
  batch: ExportedSignalBatch,
  received: SignalSyncResult | undefined,
  batchSide: "local" | "remote"
): SignalSyncResult {
  const sent = (path: string) => (batchSide === "remote" ? `remote:${path}` : path);
  const got = (path: string) => (batchSide === "local" ? `remote:${path}` : path);
  return {
    imported: received?.imported ?? 0,
    unreadable: [
      ...(batch.unreadable ?? []).map((f) => ({ ...f, path: sent(f.path) })),
      ...(received?.unreadable ?? []).map((f) => ({ ...f, path: got(f.path) })),
    ],
    heldBack: received?.heldBack ?? [],
    notRecords: [...(batch.notRecords ?? []).map(sent), ...(received?.notRecords ?? []).map(got)],
  };
}

/**
 * Whether the watermark may move past this batch: every reputation file on either side
 * was read, and every subject's signals were placed on the receiving side
 */
function isComplete(result: SignalSyncResult): boolean {
  return result.unreadable.length === 0 && result.heldBack.length === 0;
}

type SignalDirection = "pulledThrough" | "pushedThrough";

/** Where a direction's sync starts: its own watermark, else the single one of 0.11 */
function watermark(state: SyncState, direction: SignalDirection): string {
  return state.signals[direction] ?? state.signals.lastSyncedTimestamp;
}

/**
 * Move a direction's watermark to `to` (left where it is when undefined), set both
 * directions, and keep the 0.11 field at the earlier of them for older versions.
 */
function advanceWatermark(state: SyncState, direction: SignalDirection, to: string | undefined): void {
  const pulled = direction === "pulledThrough" && to ? to : watermark(state, "pulledThrough");
  const pushed = direction === "pushedThrough" && to ? to : watermark(state, "pushedThrough");
  state.signals.pulledThrough = pulled;
  state.signals.pushedThrough = pushed;
  state.signals.lastSyncedTimestamp = new Date(pulled) < new Date(pushed) ? pulled : pushed;
}
