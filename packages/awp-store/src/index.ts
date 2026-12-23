/**
 * @agent-workspace/store
 *
 * Unified SocietyStore persistence layer for AWP:
 * - Strongly typed `SocietyStore` interface across all governance & workspace entities
 * - `SqliteStore` (local / Tier-1 runtime via Node 22 `node:sqlite`, WAL mode, atomic transactions)
 * - `PostgresStore` (cloud / Tier-2 & Tier-3 runtime via `pg` with schema migrations & bulk event flush)
 * - SHA-256 hash-chained `EventLog` with `verifyChain()` tamper detection
 * - `MarkdownSnapshotIO` for lossless canonical AWP Markdown+YAML import/export
 */

export { ApprovalAlreadyDecidedError } from "./types.js";
export type {
  WorkspaceDocRecord,
  OrgRecord,
  OrgFilter,
  BudgetDebitOptions,
  BudgetDebitResult,
  AgentStatus,
  AgentSeat,
  AgentRecord,
  AgentFilter,
  BlackboardChannelKind,
  TrustTier,
  ProvenanceEnvelope,
  ArtifactRecord,
  ArtifactFilter,
  MessageContentType,
  MessageRecord,
  MessageFilter,
  ContractStatus,
  ContractFrontmatterRecord,
  ContractRecord,
  ContractFilter,
  ReporterIntegrityState,
  ReputationRecord,
  AddReputationSignalOptions,
  ProposalKind,
  ProposalStatus,
  DissentEntry,
  ProposalRecord,
  ProposalFilter,
  BallotRecord,
  ApprovalStatus,
  ApprovalRecord,
  ApprovalFilter,
  ApprovalDecision,
  ApprovalConsumption,
  ProjectRecord,
  TaskRecord,
  TaskFilter,
  SwarmRecord,
  SocietyRecord,
  ExperimentRecord,
  EventRecord,
  EventInput,
  EventFilter,
  ChainVerificationResult,
  SocietyStore,
} from "./types.js";

export {
  GENESIS_HASH,
  canonicalJson,
  computeEventHash,
  verifyEventChain,
} from "./event-hash.js";

export { computeBudgetDebit, applyReputationSignal } from "./budget-helpers.js";

export { SqliteStore, type SqliteStoreOptions } from "./sqlite-store.js";

export {
  PostgresStore,
  type PostgresStoreOptions,
  type PgPoolLike,
  type PgClientLike,
  type PgQueryResult,
} from "./postgres-store.js";

export {
  MarkdownSnapshotIO,
  exportMarkdown,
  openMarkdownSession,
  interruptedCommitPending,
  MarkdownConflictError,
  importMarkdown,
  type SnapshotSection,
  type MarkdownSnapshotOptions,
  type MarkdownSession,
  type SnapshotSummary,
  type SkippedFile,
  UnreadableFileError,
  listUnloadableFiles,
  describeUnloadableFiles,
  type AppendEventsOptions,
} from "./markdown-snapshot.js";

export {
  openSocietyStore,
  withWorkspaceStore,
  appendWorkspaceEvents,
  type OpenSocietyStoreOptions,
  type WorkspaceStoreSessionOptions,
} from "./workspace-session.js";

export {
  StigmergicBlackboard,
  DEFAULT_BLACKBOARD_CHANNEL_POLICIES,
  estimateTokens,
  type BlackboardChannelPolicy,
  type StigmergicBlackboardOptions,
  type PublishBlackboardArtifactInput,
  type PostBlackboardMessageInput,
  type RelayBlackboardMessageInput,
  type BlackboardViewItem,
  type BlackboardViewOptions,
  type BlackboardView,
  type BlackboardCompactionResult,
} from "./blackboard.js";
