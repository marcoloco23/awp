import type {
  ArtifactFrontmatter,
  BlackboardChannelKind,
  DelegationContractFrontmatter,
  IdentityFrontmatter,
  OrgBudgetLine,
  OrganizationFrontmatter,
  OrgKind,
  ProjectFrontmatter,
  ProvenanceEnvelope,
  ReporterIntegrityState,
  ReputationProfileFrontmatter,
  ReputationSignal,
  SoulFrontmatter,
  SwarmFrontmatter,
  TaskFrontmatter,
  TrustTier,
  WorkspaceManifest,
} from "@agent-workspace/core";

export type {
  BlackboardChannelKind,
  ProvenanceEnvelope,
  ReporterIntegrityState,
  TrustTier,
};

// ============================================================================
// Workspace Documents
// ============================================================================

/**
 * A workspace-level Markdown document (e.g., IDENTITY.md, SOUL.md, USER.md,
 * AGENTS.md, TOOLS.md, HEARTBEAT.md, MEMORY.md, or memory/YYYY-MM-DD.md).
 */
export interface WorkspaceDocRecord {
  /** Workspace-relative canonical key, e.g. "IDENTITY.md" or "memory/2026-01-30.md" */
  key: string;
  /** Frontmatter type identifier (e.g. "identity", "soul", "memory-daily") */
  docType: string;
  /** Parsed YAML frontmatter fields */
  frontmatter: Record<string, unknown>;
  /** Markdown body content */
  body: string;
  /** ISO 8601 timestamp of last update */
  updatedAt: string;
}

// ============================================================================
// Organizations (OGP)
// ============================================================================

/**
 * Persisted OGP organization unit record.
 */
export interface OrgRecord {
  /** Unique slug (matches `frontmatter.id` without the `org:` prefix) */
  slug: string;
  /** Canonical OGP organization frontmatter */
  frontmatter: OrganizationFrontmatter;
  /** Markdown body content */
  body: string;
  /** Optional governance policy overrides for Phase 2 PolicyEngine */
  policy?: Record<string, unknown>;
  /** ISO 8601 timestamp of last update */
  updatedAt: string;
}

/**
 * Filter parameters for listing organizations.
 */
export interface OrgFilter {
  status?: OrganizationFrontmatter["status"];
  kind?: OrgKind;
  parent?: string | null;
}

/**
 * Options for atomic budget debiting on an organization unit.
 */
export interface BudgetDebitOptions {
  /**
   * When true, checks projected subtree consumption against the target unit
   * and every OGP ancestor before mutating. If any allocation would be
   * exceeded, no mutation is committed and `allowed` is returned as false.
   */
  enforce?: boolean;
}

/**
 * Result of an atomic OGP budget debit attempt.
 */
export interface BudgetDebitResult {
  /** True when the debit was committed; false when blocked under `enforce: true` */
  allowed: boolean;
  /** Target org slug */
  slug: string;
  /** Updated (or unchanged if blocked) own consumption for the target unit */
  consumption: OrgBudgetLine;
  /** Any org units in the ancestor chain that exceeded their allocation */
  exceededOrgs: Array<{
    orgId: string;
    exceededLines: Array<"tokens" | "toolCalls" | "spend">;
  }>;
}

// ============================================================================
// Agents
// ============================================================================

/**
 * Runtime lifecycle status of an agent in a society.
 */
export type AgentStatus = "active" | "quarantined" | "suspended" | "retired";

/**
 * Accountability seat assigned to an agent within an OGP unit.
 */
export type AgentSeat = "accountable" | "contributor" | "tool" | "arbiter";

/**
 * Persisted agent identity, constitution, and lifecycle record.
 */
export interface AgentRecord {
  /** Unique agent identifier (e.g., "agent-01") */
  id: string;
  /** Decentralized identifier (e.g., "did:awp:experiment:agent-01") */
  did: string;
  /** Human-readable agent name */
  name: string;
  /** Owning society ID, if enrolled in an experiment society */
  societyId?: string;
  /** Owning OGP organization ID (`org:<slug>`), if assigned */
  orgId?: string;
  /** Role label within the society or org unit */
  role?: string;
  /** Accountability seat type */
  seat?: AgentSeat;
  /** Accountable human principal ID (for OGP escalation & Sybil independence checks) */
  humanOwner?: string;
  /** Organizational cell identifier (for Sybil independence weighting) */
  orgCell?: string;
  /** Current lifecycle status */
  status: AgentStatus;
  /** Reason for quarantine or suspension, when applicable */
  quarantineReason?: string;
  /** ISO 8601 expiry of temporary quarantine, when applicable */
  quarantinedUntil?: string;
  /** Parsed IDENTITY.md frontmatter */
  identity?: IdentityFrontmatter;
  /** Parsed IDENTITY.md body */
  identityBody?: string;
  /** Parsed SOUL.md frontmatter */
  soul?: SoulFrontmatter;
  /** Parsed SOUL.md body */
  soulBody?: string;
  /** When true, worker agents cannot mutate IDENTITY/SOUL/constitution */
  immutableConstitution?: boolean;
  /** Optional legacy filesystem workspace path */
  workspacePath?: string;
  /** Extensible metadata bag */
  metadata?: Record<string, unknown>;
  /** ISO 8601 creation timestamp */
  createdAt: string;
  /** ISO 8601 last-update timestamp */
  updatedAt: string;
}

/**
 * Filter parameters for listing agents.
 */
export interface AgentFilter {
  societyId?: string;
  orgId?: string;
  status?: AgentStatus;
  humanOwner?: string;
}

// ============================================================================
// Provenance & Blackboard Artifacts (SMP + Phase 3 Provenance Blackboard)
// ============================================================================

/**
 * Persisted SMP knowledge artifact / blackboard item.
 */
export interface ArtifactRecord {
  /** Unique slug (matches `frontmatter.id` without the `artifact:` prefix) */
  slug: string;
  /** Canonical SMP artifact frontmatter */
  frontmatter: ArtifactFrontmatter;
  /** Markdown body content */
  body: string;
  /** Optional OGP blackboard scope (e.g., "shared", "org:platform-team") */
  scope?: string;
  /** Optional blackboard channel name */
  channel?: string;
  /** Optional ISO 8601 expiry timestamp for TTL compaction */
  ttlExpiresAt?: string;
  /** True when retracted by a peer jury or owner */
  retracted?: boolean;
  /** Reason for retraction, if retracted */
  retractedReason?: string;
  /** Optional cryptographic provenance envelope */
  envelope?: ProvenanceEnvelope;
  /** ISO 8601 timestamp of last update */
  updatedAt: string;
}

/**
 * Filter parameters for listing artifacts.
 */
export interface ArtifactFilter {
  tag?: string;
  scope?: string;
  channel?: string;
  /** When false/omitted, retracted artifacts are excluded by default unless explicitly requested */
  includeRetracted?: boolean;
  /** Optional maximum number of artifacts to return */
  limit?: number;
}

// ============================================================================
// Inter-Agent Messages
// ============================================================================

/**
 * Content classification for inter-agent channel messages.
 */
export type MessageContentType = "text" | "json" | "proposal" | "escalation";

/**
 * Persisted inter-agent message with hop and provenance metadata.
 */
export interface MessageRecord {
  /** Unique message identifier */
  id: string;
  /** Channel name (e.g., "team:platform", "escalation:acme", "dm:agent-01") */
  channel: string;
  /** Optional OGP scope or society identifier */
  scope?: string;
  /** Immediate sender DID */
  senderDid: string;
  /** Optional direct recipient DID */
  recipientDid?: string;
  /** Message payload body */
  body: string;
  /** Payload content type */
  contentType?: MessageContentType;
  /** Relay hop count (0 = original emission) */
  hopCount: number;
  /** Optional maximum permitted hops */
  maxHops?: number;
  /** Original author DID (preserved across relays) */
  originatorDid: string;
  /** Accountable human principal of the originator, when known */
  humanOwner?: string;
  /** Ordered delegation/relay DID chain */
  delegationChain: string[];
  /** Structural trust tier */
  trustTier: TrustTier;
  /** Optional SHA-256 content digest */
  contentHash?: string;
  /** Optional cryptographic signature */
  signature?: string;
  /** Full signed provenance envelope (synchronized with top-level provenance fields) */
  envelope?: ProvenanceEnvelope;
  /** Optional ISO 8601 expiry timestamp */
  ttlExpiresAt?: string;
  /** Extensible metadata bag */
  metadata?: Record<string, unknown>;
  /** ISO 8601 creation timestamp */
  createdAt: string;
}

/**
 * Filter parameters for querying messages.
 */
export interface MessageFilter {
  channel?: string;
  scope?: string;
  senderDid?: string;
  recipientDid?: string;
  since?: string;
  limit?: number;
}

// ============================================================================
// Delegation Contracts (RDP)
// ============================================================================

/**
 * Extended contract status supporting active experiment lifecycle states.
 */
export type ContractStatus =
  | DelegationContractFrontmatter["status"]
  | "in-progress"
  | "cancelled";

/**
 * Extended contract frontmatter preserving runtime acceptance/completion fields.
 */
export interface ContractFrontmatterRecord
  extends Omit<DelegationContractFrontmatter, "status"> {
  status: ContractStatus;
  acceptedAt?: string;
  completedAt?: string;
  outputSlug?: string;
  completionMessage?: string;
}

/**
 * Persisted RDP delegation contract.
 */
export interface ContractRecord {
  /** Unique slug (matches `frontmatter.id` without the `contract:` prefix) */
  slug: string;
  /** Contract frontmatter metadata */
  frontmatter: ContractFrontmatterRecord;
  /** Markdown body content */
  body: string;
  /** Optional society ID */
  societyId?: string;
  /** ISO 8601 timestamp of last update */
  updatedAt: string;
}

/**
 * Filter parameters for listing contracts.
 */
export interface ContractFilter {
  status?: ContractStatus;
  delegate?: string;
  delegator?: string;
  delegateSlug?: string;
  societyId?: string;
}

// ============================================================================
// Reputation Profiles & Dual-Track Integrity (RDP + Phase 3 EscRepVote/CARP)
// ============================================================================

/**
 * Persisted RDP reputation profile with dual-track Track B reporter integrity.
 */
export interface ReputationRecord {
  /** Unique profile slug (matches `frontmatter.id` without the `reputation:` prefix) */
  slug: string;
  /** Canonical RDP reputation profile frontmatter */
  frontmatter: ReputationProfileFrontmatter;
  /** Markdown body content */
  body: string;
  /** Track B reporter integrity posterior (Phase 3 EscRepVote/CARP; alias for `reporterIntegrity`) */
  integrity?: ReporterIntegrityState;
  /** Canonical Track B reporter integrity posterior persisted alongside reputation records */
  reporterIntegrity?: ReporterIntegrityState;
  /** ISO 8601 timestamp of last update */
  updatedAt: string;
}

/**
 * Options for atomically appending a reputation signal to a profile.
 */
export interface AddReputationSignalOptions {
  /** Required when creating a brand-new profile on first signal */
  agentDid?: string;
  /** Required when creating a brand-new profile on first signal */
  agentName?: string;
  /** Reference timestamp for EWMA update (defaults to `new Date()`) */
  now?: Date;
  /** Explicit Track B reporter integrity state to persist on this reputation record */
  reporterIntegrity?: ReporterIntegrityState;
  /**
   * Optional ground-truth evaluation hook updating Track B `reporterIntegrity` via
   * EscRepVote + CARP deadband (`|signal.score - referenceScore| <= deadband`).
   */
  reportEvaluation?: {
    referenceScore: number;
    deadband?: number;
    penaltyScale?: number;
    accurateReward?: number;
  };
}

// ============================================================================
// Proposals & Ballots (Phase 3 Collective Decisions / Peer Juries)
// ============================================================================

/**
 * Classification of collective decision proposals.
 */
export type ProposalKind =
  | "artifact_retraction"
  | "agent_sanction"
  | "rule_patch"
  | "multi_option"
  | "custom";

/**
 * Lifecycle status of a proposal.
 */
export type ProposalStatus = "open" | "passed" | "rejected" | "expired" | "vetoed";

/**
 * Recorded minority dissent preserved alongside a collective decision.
 */
export interface DissentEntry {
  jurorDid: string;
  rationale: string;
  timestamp: string;
}

/**
 * Persisted collective decision / peer jury proposal.
 */
export interface ProposalRecord {
  /** Unique proposal ID (e.g., "proposal:retract-art-01") */
  id: string;
  /** Proposal classification */
  kind: ProposalKind;
  /** Human-readable title */
  title: string;
  /** Detailed description of the proposed action */
  description: string;
  /** DID of the proposing agent or human */
  proposerDid: string;
  /** Optional OGP org unit scope */
  scopeOrgId?: string;
  /** Optional target entity ID (artifact, agent, or rule) */
  targetRef?: string;
  /** Evidence pointers backing the proposal */
  evidenceRefs: string[];
  /** Candidate options for multi-option Copeland/Minimax ranking */
  options?: string[];
  /** DIDs of sampled peer jury members */
  juryDids: string[];
  /** Minimum ballots required for quorum */
  quorum: number;
  /** Approval threshold (absolute count or fraction per proposal kind) */
  threshold: number;
  /** Current proposal status */
  status: ProposalStatus;
  /** Structured tally/outcome metadata once resolved */
  outcome?: Record<string, unknown>;
  /** Mandatory preserved minority dissent entries */
  dissentLogs?: DissentEntry[];
  /** ISO 8601 creation timestamp */
  createdAt: string;
  /** ISO 8601 expiry timestamp */
  expiresAt: string;
  /** ISO 8601 resolution timestamp, if resolved */
  resolvedAt?: string;
}

/**
 * Filter parameters for listing proposals.
 */
export interface ProposalFilter {
  status?: ProposalStatus;
  proposerDid?: string;
  kind?: ProposalKind;
  scopeOrgId?: string;
}

/**
 * Persisted jury or collective-decision ballot.
 */
export interface BallotRecord {
  /** Unique ballot ID */
  id: string;
  /** Target proposal ID */
  proposalId: string;
  /** Voting agent DID */
  voterDid: string;
  /** Accountable human principal ID (for Sybil independence checks) */
  humanOwner?: string;
  /** Organizational cell ID (for independence weighting) */
  orgCell?: string;
  /** Selected choice ("approve", "reject", "abstain", or option ID) */
  choice: string;
  /** Optional complete ordinal ranking over proposal options */
  ranking?: string[];
  /** Voter confidence score (0.0-1.0) */
  confidence?: number;
  /** Rationale accompanying the vote */
  rationale?: string;
  /** True when explicitly marked as minority dissent */
  dissent?: boolean;
  /** ISO 8601 timestamp when ballot was cast */
  castAt: string;
}

// ============================================================================
// Approvals (Phase 2 Action-Level HitL Queue)
// ============================================================================

/**
 * Lifecycle status of an action-level HitL approval request.
 */
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "consumed";

/**
 * Persisted HitL approval queue entry capturing parsed tool arguments.
 */
export interface ApprovalRecord {
  /** Unique approval request ID */
  id: string;
  /** Current queue status */
  status: ApprovalStatus;
  /** DID of the requesting agent */
  actorDid: string;
  /** OGP organization ID context, if applicable */
  orgId?: string;
  /** Capability name being invoked */
  capability: string;
  /** Tool name intercepted by PolicyEngine */
  toolName: string;
  /** Parsed tool call arguments (never agent-written summaries) */
  toolArgs: Record<string, unknown>;
  /** True when the capability is irreversible */
  irreversible: boolean;
  /** Resolved approver user ID or DID */
  approver: string;
  /** Ordered OGP escalation path */
  escalationPath: string[];
  /** Optional policy reason for requiring approval */
  reason?: string;
  /** Principal who approved or denied the request */
  decisionBy?: string;
  /** Optional human review note */
  decisionNote?: string;
  /** ISO 8601 creation timestamp */
  createdAt: string;
  /** Optional ISO 8601 expiry timestamp */
  expiresAt?: string;
  /** ISO 8601 decision timestamp */
  decidedAt?: string;
  /** Channel the decision arrived through (e.g. `"dashboard"`), when the caller states one */
  decidedVia?: string;
  /** DID of the agent whose execution used up the approval */
  consumedBy?: string;
  /** ISO 8601 timestamp of the single authorized execution */
  consumedAt?: string;
  /** What names that execution, when the consumer states it (e.g. the gate's call key) */
  consumedCall?: string;
}

/**
 * Filter parameters for querying approvals.
 */
export interface ApprovalFilter {
  status?: ApprovalStatus;
  approver?: string;
  actorDid?: string;
  orgId?: string;
}

/**
 * Decision payload to resolve a pending HitL approval.
 */
export interface ApprovalDecision {
  status: "approved" | "denied" | "expired";
  decisionBy: string;
  decisionNote?: string;
  decidedAt?: string;
  /** Channel the decision arrived through (e.g. `"dashboard"`) */
  decidedVia?: string;
}

/**
 * Thrown by `approvals.decide` when the request is no longer pending, e.g.
 * because another decision or a consumption won the race.
 */
export class ApprovalAlreadyDecidedError extends Error {
  constructor(id: string, status: string) {
    super(`Approval "${id}" is already ${status}`);
    this.name = "ApprovalAlreadyDecidedError";
  }
}

/**
 * Single-use consumption of an approved HitL approval.
 */
export interface ApprovalConsumption {
  consumedBy: string;
  consumedAt?: string;
  /** What names the execution that uses the approval up; stored with the record */
  consumedCall?: string;
}

// ============================================================================
// Projects, Tasks, Swarms, Societies, Experiments (Backward Compatibility)
// ============================================================================

/**
 * Persisted CDP project record.
 */
export interface ProjectRecord {
  slug: string;
  frontmatter: ProjectFrontmatter;
  body: string;
  updatedAt: string;
}

/**
 * Persisted CDP task record scoped to a project.
 */
export interface TaskRecord {
  projectSlug: string;
  taskSlug: string;
  frontmatter: TaskFrontmatter;
  body: string;
  updatedAt: string;
}

/**
 * Filter parameters for listing tasks within a project.
 */
export interface TaskFilter {
  status?: TaskFrontmatter["status"];
  assigneeSlug?: string;
}

/**
 * Persisted CDP swarm record.
 */
export interface SwarmRecord {
  slug: string;
  frontmatter: SwarmFrontmatter;
  body: string;
  updatedAt: string;
}

/**
 * Persisted experiment society configuration record.
 */
export interface SocietyRecord {
  id: string;
  manifestoId: string;
  path?: string;
  createdAt: string;
  status: "active" | "paused" | "archived";
  agents: string[];
  currentCycle: number;
  seed?: number;
  config?: Record<string, unknown>;
}

/**
 * Persisted experiment result record.
 */
export interface ExperimentRecord {
  experimentId: string;
  societyId: string;
  manifestoId: string;
  startedAt: string;
  endedAt: string;
  totalCycles: number;
  /** Complete serialized ExperimentResult payload */
  data: Record<string, unknown>;
}

// ============================================================================
// Hash-Chained Append-Only EventLog
// ============================================================================

/**
 * Immutable event entry stored in the SHA-256 hash-chained EventLog.
 */
export interface EventRecord {
  /** Monotonically increasing 1-based sequence number */
  seq: number;
  /** ISO 8601 timestamp */
  timestamp: string;
  /** Event type identifier (e.g., "ARTIFACT_WRITTEN", "BUDGET_EXCEEDED") */
  type: string;
  /** DID or system identifier of the actor */
  actorDid: string;
  /** Structured event payload */
  payload: Record<string, unknown>;
  /** SHA-256 hex digest of previous event (64 zeros for seq 1) */
  prevHash: string;
  /** SHA-256 hex digest of canonical event fields including `prevHash` */
  eventHash: string;
}

/**
 * Input required to append a new event to the hash-chained EventLog.
 */
export interface EventInput {
  type: string;
  actorDid: string;
  payload: Record<string, unknown>;
  timestamp?: string;
}

/**
 * Filter parameters for reading the EventLog.
 */
export interface EventFilter {
  type?: string;
  actorDid?: string;
  fromSeq?: number;
  toSeq?: number;
  limit?: number;
}

/**
 * Result of verifying SHA-256 hash-chain integrity across the EventLog.
 */
export interface ChainVerificationResult {
  /** True when every event hash and prevHash link matches without gaps */
  valid: boolean;
  /** Total events inspected */
  checkedCount: number;
  /** Highest sequence number inspected (0 if empty) */
  lastSeq: number;
  /** Hash of the final verified event (or GENESIS_HASH if empty) */
  lastHash: string;
  /** First sequence number where tampering or a gap was detected */
  firstBrokenSeq?: number;
  /** Human-readable explanation of the failure, if invalid */
  reason?: string;
}

// ============================================================================
// Unified SocietyStore Interface
// ============================================================================

/**
 * Unified, strongly typed storage interface backing all AWP runtime state:
 * organizations (OGP), agents, blackboard artifacts, inter-agent messages,
 * delegation contracts, reputation profiles, collective proposals/ballots,
 * HitL approvals, projects/tasks/swarms/societies/experiments, workspace
 * documents, and an append-only SHA-256 hash-chained EventLog.
 */
export interface SocietyStore {
  /** Run idempotent schema migrations and initialize the backend */
  initialize(): Promise<void>;

  /** Close underlying connections/file handles cleanly */
  close(): Promise<void>;

  /**
   * Execute `fn` inside an atomic database transaction. Rolls back on throw.
   */
  withTransaction<T>(fn: (tx: SocietyStore) => Promise<T>): Promise<T>;

  /**
   * Like `withTransaction`, but holds the store's write lock from the first statement
   * on, so a read-modify-write inside `fn` never interleaves with another writer's,
   * in this process or any other. Optional: `withWorkspaceStore` falls back to
   * `withTransaction` for a store that does not implement it.
   */
  withWriteTransaction?<T>(fn: (tx: SocietyStore) => Promise<T>): Promise<T>;

  /** Read the workspace manifest (`.awp/workspace.json`), if present */
  getManifest(): Promise<WorkspaceManifest | null>;

  /** Persist the workspace manifest */
  setManifest(manifest: WorkspaceManifest): Promise<void>;

  /** Workspace-level Markdown documents (IDENTITY.md, SOUL.md, memory/*, etc.) */
  readonly documents: {
    get(key: string): Promise<WorkspaceDocRecord | null>;
    list(prefix?: string): Promise<WorkspaceDocRecord[]>;
    upsert(record: WorkspaceDocRecord): Promise<void>;
    delete(key: string): Promise<boolean>;
  };

  /** OGP organization hierarchy units, budgets, capabilities, and escalation configs */
  readonly orgs: {
    get(slug: string): Promise<OrgRecord | null>;
    getById(id: string): Promise<OrgRecord | null>;
    list(filter?: OrgFilter): Promise<OrgRecord[]>;
    upsert(record: OrgRecord): Promise<void>;
    delete(slug: string): Promise<boolean>;
    /**
     * Atomically debit `delta` against `slug`'s own consumption while checking
     * subtree rollup limits up the entire OGP ancestor chain.
     */
    debitBudget(
      slug: string,
      delta: OrgBudgetLine,
      options?: BudgetDebitOptions
    ): Promise<BudgetDebitResult>;
  };

  /** Agent identities, constitutions, seats, and lifecycle states */
  readonly agents: {
    get(id: string): Promise<AgentRecord | null>;
    getByDid(did: string): Promise<AgentRecord | null>;
    list(filter?: AgentFilter): Promise<AgentRecord[]>;
    upsert(record: AgentRecord): Promise<void>;
    updateStatus(
      id: string,
      status: AgentStatus,
      reason?: string,
      quarantinedUntil?: string
    ): Promise<AgentRecord | null>;
    delete(id: string): Promise<boolean>;
  };

  /** Typed, versioned SMP knowledge artifacts & provenance blackboard items */
  readonly artifacts: {
    get(slug: string): Promise<ArtifactRecord | null>;
    list(filter?: ArtifactFilter): Promise<ArtifactRecord[]>;
    search(query: string): Promise<ArtifactRecord[]>;
    upsert(record: ArtifactRecord): Promise<void>;
    delete(slug: string): Promise<boolean>;
    pruneExpired(nowIso?: string): Promise<number>;
  };

  /** Inter-agent messages/channels with hop and provenance metadata */
  readonly messages: {
    append(record: MessageRecord): Promise<void>;
    get(id: string): Promise<MessageRecord | null>;
    list(filter?: MessageFilter): Promise<MessageRecord[]>;
    countRecentBySender(senderDid: string, sinceIso: string): Promise<number>;
    delete(id: string): Promise<boolean>;
    pruneExpired(nowIso?: string): Promise<number>;
  };

  /** RDP delegation contracts */
  readonly contracts: {
    get(slug: string): Promise<ContractRecord | null>;
    list(filter?: ContractFilter): Promise<ContractRecord[]>;
    upsert(record: ContractRecord): Promise<void>;
    delete(slug: string): Promise<boolean>;
  };

  /** RDP reputation profiles and signals (extensible for Phase 3 integrity track) */
  readonly reputation: {
    get(slug: string): Promise<ReputationRecord | null>;
    getByDid(agentDid: string): Promise<ReputationRecord | null>;
    list(): Promise<ReputationRecord[]>;
    upsert(record: ReputationRecord): Promise<void>;
    addSignal(
      slug: string,
      signal: ReputationSignal,
      options?: AddReputationSignalOptions
    ): Promise<ReputationRecord>;
    delete(slug: string): Promise<boolean>;
  };

  /** Collective decision & peer jury proposals */
  readonly proposals: {
    get(id: string): Promise<ProposalRecord | null>;
    list(filter?: ProposalFilter): Promise<ProposalRecord[]>;
    upsert(record: ProposalRecord): Promise<void>;
    delete(id: string): Promise<boolean>;
  };

  /** Collective decision & peer jury ballots */
  readonly ballots: {
    cast(record: BallotRecord): Promise<void>;
    listByProposal(proposalId: string): Promise<BallotRecord[]>;
    listByVoter(voterDid: string): Promise<BallotRecord[]>;
  };

  /** Action-level HitL approval queue */
  readonly approvals: {
    create(record: ApprovalRecord): Promise<void>;
    get(id: string): Promise<ApprovalRecord | null>;
    list(filter?: ApprovalFilter): Promise<ApprovalRecord[]>;
    decide(id: string, decision: ApprovalDecision): Promise<ApprovalRecord | null>;
    /**
     * Atomically mark an `approved` record `consumed`. Returns the consumed
     * record, or `null` when it is missing or not (or no longer) `approved`.
     */
    consume(id: string, consumption: ApprovalConsumption): Promise<ApprovalRecord | null>;
  };

  /** CDP coordination projects */
  readonly projects: {
    get(slug: string): Promise<ProjectRecord | null>;
    list(filter?: { status?: ProjectFrontmatter["status"] }): Promise<ProjectRecord[]>;
    upsert(record: ProjectRecord): Promise<void>;
    delete(slug: string): Promise<boolean>;
  };

  /** CDP tasks scoped to projects */
  readonly tasks: {
    get(projectSlug: string, taskSlug: string): Promise<TaskRecord | null>;
    list(projectSlug?: string, filter?: TaskFilter): Promise<TaskRecord[]>;
    upsert(record: TaskRecord): Promise<void>;
    delete(projectSlug: string, taskSlug: string): Promise<boolean>;
  };

  /** CDP multi-agent swarms */
  readonly swarms: {
    get(slug: string): Promise<SwarmRecord | null>;
    list(filter?: { status?: SwarmFrontmatter["status"] }): Promise<SwarmRecord[]>;
    upsert(record: SwarmRecord): Promise<void>;
    delete(slug: string): Promise<boolean>;
  };

  /** Experiment societies */
  readonly societies: {
    get(id: string): Promise<SocietyRecord | null>;
    list(filter?: { status?: SocietyRecord["status"] }): Promise<SocietyRecord[]>;
    upsert(record: SocietyRecord): Promise<void>;
    delete(id: string): Promise<boolean>;
  };

  /** Experiment results */
  readonly experiments: {
    get(societyId: string, experimentId: string): Promise<ExperimentRecord | null>;
    list(societyId?: string): Promise<ExperimentRecord[]>;
    upsert(record: ExperimentRecord): Promise<void>;
    delete(societyId: string, experimentId: string): Promise<boolean>;
  };

  /** Append-only SHA-256 hash-chained EventLog */
  readonly events: {
    append(input: EventInput): Promise<EventRecord>;
    appendBatch(inputs: EventInput[]): Promise<EventRecord[]>;
    list(filter?: EventFilter): Promise<EventRecord[]>;
    latest(): Promise<EventRecord | null>;
    verifyChain(): Promise<ChainVerificationResult>;
  };
}
