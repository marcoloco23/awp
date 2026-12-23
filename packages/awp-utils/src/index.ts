/**
 * @agent-workspace/utils
 *
 * Shared utilities for AWP packages including validation,
 * reputation calculations, frontmatter parsing, and workspace helpers.
 */

// Validation utilities
export {
  validateSlug,
  MAX_SLUG_LENGTH,
  sanitizeSlug,
  assertSlug,
  assertPathSegment,
  assertRelativeKey,
  UnsafeNameError,
  validatePath,
  isValidDate,
  isValidTimestamp,
  // Agent-friendly normalization
  VALID_TASK_STATUSES,
  VALID_PROJECT_STATUSES,
  VALID_PROVENANCE_ACTIONS,
  VALID_PRIORITIES,
  normalizeTaskStatus,
  normalizeProvenanceAction,
  suggestValidValue,
} from "./validation.js";

// Reputation utilities (Track A EWMA + Track B EscRepVote/CARP)
export {
  computeConfidence,
  computeDecayedScore,
  updateDimension,
  computeWeightedScore,
  createInitialReporterIntegrity,
  recordAccurateReport,
  recordFalseReport,
  updateReporterIntegrity,
  computeDualTrackWeight,
  type ReporterIntegrityOptions,
  type ReporterEvaluationResult,
} from "./reputation.js";

// Cryptographic provenance & Ed25519 key utilities
export {
  encodeBase58,
  decodeBase58,
  publicKeyToDidKey,
  generateAgentKeyPair,
  keyPairFromPrivatePem,
  didKeyToPublicKey,
  multibaseToPublicKey,
  loadOrCreateWorkspaceKeyPair,
  AgentKeyRegistry,
  minTrustTier,
  computeContentHash,
  canonicalProvenancePayload,
  signProvenanceEnvelope,
  extendProvenanceEnvelope,
  verifyProvenanceEnvelope,
  assertValidProvenanceEnvelope,
  ProvenanceVerificationError,
  type AgentKeyPair,
  type PublicKeyResolver,
  type SignEnvelopeInput,
  type RelayEnvelopeInput,
  type ProvenanceVerificationCode,
  type ProvenanceVerificationResult,
} from "./provenance.js";

// Sybil resistance, principal independence & voting bloc detection
export {
  checkIndependence,
  computeKendallTau,
  computeHHI,
  detectVotingBlocs,
  type AttributedObservation,
  type IndependenceOptions,
  type WeightedObservation,
  type SybilCluster,
  type IndependenceCheckResult,
  type HHIResult,
  type VotingHistoryEntry,
  type VotingBloc,
  type BlocDetectionOptions,
  type BlocDetectionResult,
} from "./sybil.js";

// Sampled peer juries, randomized review order & ordinal social choice
export {
  createSeededRng,
  randomizeReviewOrder,
  samplePeerJury,
  computeCopelandRanking,
  computeMinimaxRanking,
  type JuryCandidate,
  type JurySampleOptions,
  type JurySampleResult,
  type WeightedRankingBallot,
  type OrdinalRankingResult,
} from "./voting.js";

// Frontmatter utilities
export {
  type ParsedDocument,
  parseDocument,
  stringifyDocument,
  parseWorkspaceFile,
  serializeWorkspaceFile,
  writeWorkspaceFile,
  getFrontmatterType,
  stripUndefined,
  hasFrontmatter,
  decodeWorkspaceText,
  readWorkspaceText,
} from "./frontmatter.js";

// Workspace utilities
export {
  findWorkspaceRoot,
  loadManifest,
  fileExists,
  getAgentDid,
  safeReadFile,
  getWorkspaceRoot,
  getSocietiesRoot,
} from "./workspace.js";

// Graph utilities (dependency analysis)
export {
  type TaskNode,
  type DependencyGraph,
  type GraphAnalysis,
  type UnresolvedDependency,
  buildGraph,
  topologicalSort,
  detectCycles,
  findCriticalPath,
  getBlockedTasks,
  analyzeGraph,
  resolveDependencies,
  getTaskSlug,
  getProjectSlug,
} from "./graph.js";

// Safe I/O utilities
export {
  atomicWriteFile,
  withFileLock,
  withStoreLock,
  safeWriteJson,
  loadJsonFile,
  type AtomicWriteOptions,
  type FileLockOptions,
} from "./safe-io.js";

// Swarm utilities (recruitment)
export {
  type RecruitmentCandidate,
  type RecruitmentResult,
  findCandidatesForRole,
  autoRecruitSwarm,
  isSwarmFullyStaffed,
  getSwarmStaffingSummary,
} from "./swarm.js";

// Organization utilities (OGP — recursive org charts)
export {
  type OrgTree,
  type BudgetRollup,
  type CapabilityResolution,
  type EscalationStep,
  type SpawnCheck,
  type OrgValidationIssue,
  type OrgSummary,
  buildOrgTree,
  getAncestors,
  getDescendants,
  getOrgDepth,
  detectOrgCycles,
  resolveCapabilities,
  isCapabilityAllowed,
  rollupBudget,
  checkBudget,
  resolveEscalationPath,
  resolveApprover,
  canSpawnChild,
  canRecruitMember,
  validateOrgStructure,
  checkMemberGates,
  getOrgSummary,
} from "./organization.js";

// Unified Governance Policy utilities
export {
  DEFAULT_IMMUTABLE_CONSTITUTION_FILES,
  DEFAULT_GOVERNANCE_POLICY,
  createGovernancePolicy,
  migrateSwarmGovernanceToOrgEscalation,
  migrateSoulGovernanceToCapabilities,
  normalizeLegacyGovernance,
  isConstitutionPath,
  parseDeathTriggerCondition,
  type LegacyManifestoInput,
  type GovernanceNormalizationSources,
  type NormalizedGovernanceResult,
  type ParsedDeathTriggerCondition,
} from "./policy.js";

export {
  learnSourceWeights,
  aggregateEvidence,
  type EvidenceReport,
  type EvidenceOptions,
} from "./evidence.js";

// Gate classifier (risky tool call classes, redaction, policy action)
export {
  classifyToolCall,
  gatePolicyAction,
  redactText,
  looksSecret,
  GATE_KINDS,
  DEFAULT_FLEET_POLICY,
  type GateClass,
  type GateKind,
  type GateEffect,
  type GateToolCall,
  type GateClassification,
  type GateClassifyOptions,
  type GatePolicyAction,
} from "./gate.js";
