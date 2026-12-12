/**
 * @agent-workspace/utils
 *
 * Shared utilities for AWP packages including validation,
 * reputation calculations, frontmatter parsing, and workspace helpers.
 */

// Validation utilities
export {
  validateSlug,
  sanitizeSlug,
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

// Reputation utilities
export {
  computeConfidence,
  computeDecayedScore,
  updateDimension,
  computeWeightedScore,
} from "./reputation.js";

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
  buildGraph,
  topologicalSort,
  detectCycles,
  findCriticalPath,
  getBlockedTasks,
  analyzeGraph,
  getTaskSlug,
  getProjectSlug,
} from "./graph.js";

// Safe I/O utilities
export {
  atomicWriteFile,
  withFileLock,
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
