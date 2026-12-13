import type { OrgBudgetLine, OrgKind } from "./organization.js";
import type { BaseFrontmatter } from "./workspace.js";

/**
 * Runtime enforcement mode for the PolicyEngine.
 * - `"enforced"`: hard blocks violations, debits atomically, quarantines anomalies, pauses HitL actions.
 * - `"advisory"`: logs full policy decisions and domain events without blocking execution.
 */
export type PolicyEnforcementMode = "advisory" | "enforced";

/**
 * Categorized outcome returned by a PolicyEngine evaluation.
 */
export type PolicyDecisionOutcome =
  | "allow"
  | "deny"
  | "require_approval"
  | "quarantine"
  | "suspend"
  | "retire";

/**
 * Principal classes allowed to mutate immutable constitution files.
 */
export type ConstitutionMutator = "human_owner" | "rule_patch_supermajority";

/**
 * Immutable constitution and self-modification lock configuration.
 * Protects agent identity, values, schedules, and governance manifests from
 * unauthorized worker self-modification.
 */
export interface ConstitutionPolicy {
  /** Workspace-relative file paths or patterns that worker agents cannot mutate */
  immutableFiles: string[];
  /** Principals authorized to mutate protected constitution files */
  allowedMutators: ConstitutionMutator[];
  /** Minimum quorum for rule_patch proposals (default: 7, aligned with 5-of-7 supermajority) */
  rulePatchQuorum?: number;
  /** Minimum approval fraction required for rule_patch proposals (default: 5/7) */
  supermajorityFraction?: number;
}

/**
 * Propagation and worm circuit-breaker policy (defends against relay worms,
 * fan-out storms, and directory-harvesting sweeps).
 */
export interface PropagationPolicy {
  /** Maximum relay hops permitted for any message (default: 3) */
  maxHops: number;
  /** Maximum outbound messages per agent within `windowMs` (default: 10) */
  maxFanOutPerWindow: number;
  /** Sliding rate-limit and anomaly window in milliseconds (default: 60_000) */
  windowMs: number;
  /** Maximum directory/discovery queries per agent within `windowMs` (default: 20) */
  maxDirectoryQueriesPerWindow: number;
  /** Violation/failure count within `windowMs` that triggers automatic quarantine (default: 5) */
  anomalyFailureThreshold: number;
  /** Optional temporary quarantine duration in milliseconds (absent = until owner release) */
  quarantineDurationMs?: number;
  /** Whether exceeding `maxHops` automatically quarantines the relaying agent (default: true) */
  quarantineOnHopViolation?: boolean;
}

/**
 * Spawn authority, population, concurrency, and delegation budget limits.
 * Unifies OGP spawn authority with legacy ManifestoConfig constraints.
 */
export interface SpawnPolicy {
  /** Maximum non-retired agents permitted in the society */
  maxAgents: number;
  /** Maximum concurrently executing tasks across the society */
  maxConcurrentTasks: number;
  /** Maximum contracts assignable to one agent per cycle */
  maxContractsPerAgent?: number;
  /** Maximum contracts/tasks budgeted per experiment cycle */
  taskBudgetPerCycle?: number;
  /** Maximum aggregate trust/delegation weight allocated across active delegations */
  trustBudget?: number;
  /** Default child org kinds allowed when an org unit omits spawnAuthority */
  defaultCanSpawnKinds?: OrgKind[];
  /** Default cap on direct child org units */
  defaultMaxChildren?: number;
  /** Default maximum tree depth (root = 0) */
  defaultMaxDepth?: number;
}

/**
 * Supported deterministic metrics for agent lifecycle death triggers.
 */
export type DeathTriggerMetric =
  | "reputation"
  | "reliability"
  | "epistemic-hygiene"
  | "coordination"
  | "violations"
  | "consecutive_low_reliability"
  | "inactivity_days";

/**
 * Comparison operators supported by structured death triggers.
 */
export type ComparisonOperator = "<" | "<=" | ">" | ">=";

/**
 * Actions taken when a lifecycle death trigger fires.
 */
export type DeathTriggerAction =
  | "suspend"
  | "retire"
  | "quarantine"
  | "suspend-delegation"
  | "archive"
  | "terminate"
  | "replace"
  | "merge-candidate";

/**
 * Agent lifecycle rule triggering automatic suspension, quarantine, or retirement
 * when reputation, reliability, inactivity, or policy violation bounds are breached.
 */
export interface DeathTriggerRule {
  /** Optional unique identifier for traceability */
  id?: string;
  /** Declarative condition expression (e.g. "reliability < 0.3 for 3 consecutive contracts") */
  condition: string;
  /** Lifecycle action to execute when the condition holds */
  action: DeathTriggerAction;
  /** Optional structured metric override (skips string parsing when provided) */
  metric?: DeathTriggerMetric;
  /** Optional structured comparison operator */
  operator?: ComparisonOperator;
  /** Optional structured numeric threshold */
  threshold?: number;
  /** Optional consecutive failure/contract count requirement */
  consecutiveCount?: number;
}

/**
 * Agent lifecycle birth and death policies.
 */
export interface LifecyclePolicy {
  /** Preconditions required before instantiating a new agent */
  birthRequires: string[];
  /** Rules that suspend, quarantine, or retire agents when bounds are breached */
  deathTriggers: DeathTriggerRule[];
}

/**
 * Argument-level rule that flags a tool invocation as high blast radius based on
 * parsed tool call arguments (never agent-written summaries).
 */
export interface HighBlastRadiusArgRule {
  /** Tool name or "*" wildcard */
  toolName: string;
  /** Dot-separated path into the parsed tool arguments (e.g. "target.env" or "amount") */
  argPath: string;
  /** Exact primitive value match that triggers HitL approval */
  match?: string | number | boolean;
  /** Numeric lower bound (`>=`) that triggers HitL approval */
  minValue?: number;
  /** Array length lower bound (`>=`) that triggers HitL approval (e.g. bulk recipients) */
  minArrayLength?: number;
  /** Optional human-readable explanation surfaced in the approval queue */
  reason?: string;
}

/**
 * Action-level Human-in-the-Loop (HitL) approval and escalation policy.
 * Unifies `OrgEscalation`, deprecated `SwarmGovernance`, deprecated `SoulGovernance`,
 * and deprecated `ManifestoConfig.governance`.
 */
export interface ApprovalPolicy {
  /** Capability names that always require human approval before execution */
  requireApprovalForCapabilities: string[];
  /** Whether any irreversible OGP capability automatically requires approval (default: true) */
  autoEscalateIrreversible: boolean;
  /** Tool names that always require action-level HitL approval */
  highBlastRadiusTools: string[];
  /** Parsed-argument rules triggering HitL approval on high-impact parameters */
  highBlastRadiusArgRules?: HighBlastRadiusArgRule[];
  /** Auto-escalate when reported confidence falls below this threshold (0.0-1.0) */
  escalationThreshold: number;
  /** Whether human owners retain veto power over unit/society actions */
  vetoPower: boolean;
  /** Optional TTL in milliseconds for pending approval records */
  approvalTtlMs?: number;
}

/**
 * Anti-pattern detector rule wired into the PolicyEngine.
 */
export interface AntiPatternRule {
  /** Pattern identifier (e.g., "epistemic-corruption", "free-riding", "resource-hoarding") */
  id: string;
  /** Detector expression (e.g., "claims-without-uncertainty > 5/day") */
  detector: string;
  /** Reputation penalty applied on detection */
  penalty: number;
  /** Optional numeric threshold override */
  threshold?: number;
  /** Optional time window override (e.g., "day", "week", "12h") */
  window?: string;
  /** Whether detections also count as policy violations toward anomaly/death triggers (default: true) */
  escalateToPolicyViolation?: boolean;
}

/**
 * Collective decision and sampled peer-jury governance parameters
 * (consumed by Phase 3 provenance blackboard & Ostrom peer juries).
 */
export interface JuryPolicy {
  /** Jury size for artifact retractions (default: 5) */
  retractionQuorum?: number;
  /** Approval votes required for artifact retractions (default: 3, i.e., 3-of-5) */
  retractionThreshold?: number;
  /** Jury size for agent sanctions (default: 5) */
  sanctionQuorum?: number;
  /** Approval votes required for agent sanctions (default: 3, i.e., 3-of-5) */
  sanctionThreshold?: number;
  /** Jury size for operational rule patches (default: 7) */
  rulePatchQuorum?: number;
  /** Approval votes required for operational rule patches (default: 5, i.e., 5-of-7) */
  rulePatchThreshold?: number;
  /** Maximum concurrently open proposals permitted per agent (default: 3) */
  maxActiveProposalsPerAgent?: number;
}

/**
 * Cost/capability tier used by the tiered model router.
 */
export type ModelTier = "cheap" | "mid" | "frontier";

/**
 * Target LLM endpoint configuration for one routing tier.
 */
export interface ModelTierTarget {
  /** Provider identifier (e.g., `"openai"`, `"anthropic"`, `"openai-compatible"`, `"openrouter"`, `"vllm"`) */
  provider: string;
  /** Model identifier registered in the pricing table or compatible endpoint */
  model: string;
  /** Optional OpenAI-compatible base URL override */
  baseURL?: string;
}

/**
 * Policy-driven tiered model routing configuration mapping OGP seats
 * (`contributor`, `tool`, `accountable`, `arbiter`) and escalated disputes to
 * cost/capability tiers.
 */
export interface ModelRoutingPolicy {
  /** Per-tier model/provider targets */
  tiers?: Partial<Record<ModelTier, ModelTierTarget>>;
  /** Explicit seat-to-tier mapping overrides */
  seatTiers?: Partial<Record<"contributor" | "accountable" | "arbiter" | "tool", ModelTier>>;
  /** Route escalated disputes to frontier (default: `"frontier"`) */
  escalationTier?: ModelTier;
  /** Prefer deterministic verifiers over frontier LLMs when available (default: true) */
  preferDeterministicVerifier?: boolean;
  /** Optional per-org unit tier or model overrides keyed by `org:<slug>` or `<slug>` */
  orgOverrides?: Record<string, ModelTier | ModelTierTarget>;
}

/**
 * Declarative Public Governance Graph / unified runtime policy document.
 * Parameterizes an OGP organization hierarchy (`org -> division -> team -> agent`)
 * and supersedes fragmented `SwarmGovernance`, `SoulGovernance`, and
 * `ManifestoConfig.governance` schemas.
 */
export interface GovernancePolicy {
  /** Governance policy schema version (e.g., "1.0") */
  policyVersion: string;
  /** Unique policy identifier (e.g., "policy:default") */
  id: string;
  /** Human-readable policy name */
  name?: string;
  /** Runtime enforcement mode ("enforced" by default) */
  mode: PolicyEnforcementMode;
  /** Root OGP organization ID (`org:<slug>`) governed by this policy */
  rootOrgId?: string;
  /** Society-wide fallback budget caps when an org unit omits explicit allocations */
  budgets?: OrgBudgetLine;
  /** Immutable constitution and self-modification lock settings */
  constitution: ConstitutionPolicy;
  /** Worm, hop, fan-out, and directory-query propagation circuit breakers */
  propagation: PropagationPolicy;
  /** Spawn authority, population, concurrency, and trust-budget constraints */
  spawn: SpawnPolicy;
  /** Agent birth requirements and automated lifecycle death triggers */
  lifecycle: LifecyclePolicy;
  /** Action-level HitL approval and OGP escalation settings */
  approvals: ApprovalPolicy;
  /** Anti-pattern detector rules enforced by the engine */
  antiPatterns: AntiPatternRule[];
  /** Peer-jury and collective-decision governance parameters (Phase 3 hook) */
  jury?: JuryPolicy;
  /** Tiered model routing policy mapping OGP seats to cheap/mid/frontier models (Phase 4) */
  routing?: ModelRoutingPolicy;
  /** Non-fatal deprecation warnings collected when normalizing legacy schemas */
  deprecationWarnings?: string[];
}

/**
 * Deep-partial input accepted when constructing or overriding a `GovernancePolicy`.
 */
export interface PartialGovernancePolicy {
  policyVersion?: string;
  id?: string;
  name?: string;
  mode?: PolicyEnforcementMode;
  rootOrgId?: string;
  budgets?: OrgBudgetLine;
  constitution?: Partial<ConstitutionPolicy>;
  propagation?: Partial<PropagationPolicy>;
  spawn?: Partial<SpawnPolicy>;
  lifecycle?: Partial<LifecyclePolicy>;
  approvals?: Partial<ApprovalPolicy>;
  antiPatterns?: AntiPatternRule[];
  jury?: Partial<JuryPolicy>;
  routing?: ModelRoutingPolicy;
  deprecationWarnings?: string[];
}

/**
 * Standalone POLICY.md frontmatter for declarative Public Governance Graph files.
 */
export interface PolicyFrontmatter extends BaseFrontmatter {
  type: "governance-policy";
  /** Unique policy identifier (`policy:<slug>`) */
  id: string;
  /** Human-readable policy name */
  name: string;
  /** Embedded unified governance policy configuration */
  policy: GovernancePolicy;
}
