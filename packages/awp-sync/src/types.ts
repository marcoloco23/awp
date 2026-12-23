/**
 * Core types for workspace-to-workspace sync.
 */

import type { ReputationSignal } from "@agent-workspace/core";

// ============================================================================
// Remote Registry
// ============================================================================

/** A configured remote workspace */
export interface SyncRemote {
  /** Transport-specific address (filesystem path, git URL, or HTTP URL) */
  url: string;
  /** Which transport adapter to use */
  transport: "local-fs" | "git-remote" | "http";
  /** Remote workspace name (from its workspace.json) */
  workspaceName?: string;
  /** Remote agent DID (optional) */
  agentDid?: string;
  /** Git branch (for git-remote transport) */
  branch?: string;
  /** ISO 8601 timestamp when remote was added */
  added: string;
  /** ISO 8601 timestamp of last successful sync (null if never synced) */
  lastSync: string | null;
}

/** The remotes.json file format */
export interface RemoteRegistry {
  version: number;
  remotes: Record<string, SyncRemote>;
}

// ============================================================================
// Sync State
// ============================================================================

/** Per-artifact sync watermark */
export interface ArtifactSyncWatermark {
  /** Local version at time of last sync */
  localVersionAtSync: number;
  /** Remote version at time of last sync */
  remoteVersionAtSync: number;
  /** ISO 8601 timestamp of last sync for this artifact */
  lastSyncedAt: string;
}

/**
 * Reputation signal sync watermarks. Pulls and pushes each have their own: a signal
 * logged before a pull must still be pushed after it.
 */
export interface SignalSyncWatermark {
  /** ISO 8601: signals of the remote up to this time are pulled */
  pulledThrough?: string;
  /** ISO 8601: local signals up to this time are pushed */
  pushedThrough?: string;
  /**
   * The single watermark of 0.11 and earlier. Read as the start of both directions when
   * they are not set yet; written as the earlier of the two for older versions.
   */
  lastSyncedTimestamp: string;
  /** Total signals synced to date */
  signalCount: number;
}

/** Per-remote sync state file format */
export interface SyncState {
  version: number;
  remote: string;
  lastSync: string;
  artifacts: Record<string, ArtifactSyncWatermark>;
  signals: SignalSyncWatermark;
}

// ============================================================================
// Transport
// ============================================================================

/** Basic info about a remote workspace */
export interface RemoteWorkspaceInfo {
  workspaceName: string;
  agentDid?: string;
  awpVersion: string;
}

/** Artifact manifest (frontmatter-only, no body) */
export interface RemoteArtifactManifest {
  slug: string;
  version: number;
  lastModified: string;
  confidence?: number;
  tags?: string[];
  authors: string[];
  /** Set when the remote file exists but could not be read: why. Such a file is never written. */
  unreadable?: string;
}

/** Filter for listing artifacts */
export interface ArtifactFilter {
  /** Glob pattern for slug matching (e.g., "llm-*") */
  slugPattern?: string;
  /** Filter by tags */
  tags?: string[];
  /** Only artifacts modified after this ISO 8601 timestamp */
  since?: string;
}

/**
 * Transport interface for reading/writing to a remote workspace.
 * Implementations: LocalFsTransport, GitRemoteTransport
 */
export interface SyncTransport {
  /** Validate and connect to the remote workspace */
  connect(remote: SyncRemote): Promise<RemoteWorkspaceInfo>;
  /** List artifacts on the remote, optionally filtered */
  listArtifacts(filter?: ArtifactFilter): Promise<RemoteArtifactManifest[]>;
  /** Read a full artifact file (frontmatter + body) from remote */
  readArtifact(slug: string): Promise<{ frontmatter: Record<string, unknown>; content: string; raw: string }>;
  /** Write a full artifact file to remote */
  writeArtifact(slug: string, content: string): Promise<void>;
  /** Read reputation signals from remote since a timestamp */
  readSignalsSince(since: string): Promise<ExportedSignalBatch>;
  /** Write reputation signals to remote */
  writeSignals(batch: ExportedSignalBatch): Promise<void>;
  /** Disconnect and cleanup (e.g., remove temp clone) */
  disconnect(): Promise<void>;
}

// ============================================================================
// Sync Operations
// ============================================================================

export type SyncDirection = "pull" | "push";

/** Result of comparing one artifact between local and remote */
export interface SyncDiffEntry {
  slug: string;
  action: "import" | "fast-forward" | "merge" | "conflict" | "skip" | "push";
  localVersion: number | null;
  remoteVersion: number;
  reason: string;
  /** True for a skip that protects a file which could not be read or differs only by case */
  refused?: boolean;
}

/** Result of a sync operation */
export interface SyncResult {
  remote: string;
  direction: SyncDirection;
  timestamp: string;
  imported: string[];
  updated: string[];
  conflicts: string[];
  skipped: string[];
  /**
   * Artifacts left alone, with the reason: the file it would write exists but could not
   * be read, or its name differs only by case from a file on the other side
   */
  refused?: { slug: string; reason: string }[];
  signalsSynced: number;
}

/** Options for pull/push operations */
export interface SyncOptions {
  /** Filter by slug pattern */
  slugPattern?: string;
  /** Filter by tag */
  tag?: string;
  /** Merge strategy for conflicts */
  strategy?: "additive" | "authority";
  /** If true, show what would change without applying */
  dryRun?: boolean;
  /** If true, never auto-merge — always create conflict files */
  noAutoMerge?: boolean;
}

// ============================================================================
// Reputation Signal Export
// ============================================================================

/** A single signal with subject identification for cross-workspace sharing */
export interface ExportedSignal {
  /** The subject agent DID (who the signal is about) */
  subjectDid: string;
  /** The subject agent name */
  subjectName: string;
  /** The original reputation signal */
  signal: ReputationSignal;
}

/** Batch of exported signals for sync */
export interface ExportedSignalBatch {
  /** Source workspace name */
  sourceWorkspace: string;
  /** Source agent DID */
  sourceAgentDid: string;
  /** ISO 8601 export timestamp */
  exportedAt: string;
  /** The signals */
  signals: ExportedSignal[];
  /**
   * Reputation files that could not be read, with the reason. Their signals are not in
   * the batch; a sync that sees any keeps its watermark, so they follow once fixed.
   */
  unreadable?: UnreadableSignalFile[];
  /** Files in the reputation folder skipped as not AWP records (no frontmatter) */
  notRecords?: string[];
}

/** A reputation file signal sync could not read */
export interface UnreadableSignalFile {
  /** Path relative to its workspace */
  path: string;
  /** Why it could not be read, in one line */
  reason: string;
}

/** What a signal pull or push did */
export interface SignalSyncResult {
  /** Signals added to the receiving workspace */
  imported: number;
  /**
   * Reputation files that could not be read, on either side. The watermark stays
   * where it was, so their signals are synced once the files are fixed.
   */
  unreadable: UnreadableSignalFile[];
  /**
   * Subjects whose signals were held back: no readable profile of theirs was found
   * and one could not be created without risking a second profile or replacing a file
   */
  heldBack: { subjectDid: string; reason: string }[];
  /** Files in the reputation folders skipped as not AWP records (no frontmatter) */
  notRecords: string[];
}

// ============================================================================
// Conflict Resolution
// ============================================================================

/** Descriptor for a pending sync conflict */
export interface ConflictDescriptor {
  /** Artifact slug */
  artifact: string;
  /** Remote name */
  remote: string;
  /** Local version number */
  localVersion: number;
  /** Remote version number */
  remoteVersion: number;
  /** ISO 8601 when conflict was detected */
  detectedAt: string;
  /** Merge strategy that was attempted */
  strategy: string;
  /** Why the conflict occurred */
  reason: string;
  /** Path to local artifact */
  localPath: string;
  /** Path to stashed remote copy */
  remoteCopyPath: string;
}
