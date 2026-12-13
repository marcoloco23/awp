/**
 * Core types for the AWP agent runtime.
 *
 * Uses an adapter pattern to support multiple LLM backends while maintaining
 * consistent experiment orchestration.
 */

import type {
  ReputationProfileFrontmatter,
  ReputationDimension,
  DelegationContractFrontmatter,
  GovernancePolicy,
  ModelTier,
} from "@agent-workspace/core";
import type { AgentSeat, BlackboardView } from "@agent-workspace/store";
import type { ExperimentManifest } from "./manifest.js";

// ─────────────────────────────────────────────────────────────────────────────
// Tool Types (OpenAI function calling format with strict JSON-schema fields)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Property schema descriptor inside a tool's JSON Schema parameters.
 */
export interface ToolPropertySchema {
  type: string;
  description?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  items?: ToolPropertySchema;
  properties?: Record<string, ToolPropertySchema>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

/**
 * JSON Schema for tool parameters.
 * Uses index signature for OpenAI SDK compatibility.
 */
export interface ToolParameterSchema {
  type: "object";
  properties: Record<string, ToolPropertySchema>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

/**
 * Tool definition in OpenAI function calling format
 */
export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: ToolParameterSchema;
    strict?: boolean;
  };
}

/**
 * A tool call made by the LLM
 */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: string;
  error?: string;
  durationMs?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Prefix Cache Telemetry
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Prefix cache hit metrics tracked per homogeneous worker cell.
 */
export interface CellCacheMetrics {
  /** Cell identifier (e.g., `"cell:team-a:contributor"`) */
  cellId: string;
  /** SHA-256 hex digest of the frozen `staticPrefix` */
  staticPrefixHash: string;
  /** Number of LLM requests observed in this cell */
  requests: number;
  /** Total input tokens across requests (uncached + cached + cacheCreation) */
  inputTokens: number;
  /** Input tokens served from provider prefix cache */
  cachedInputTokens: number;
  /** Input tokens written into provider prefix cache */
  cacheCreationTokens: number;
  /** Aggregate cache hit ratio (`cachedInputTokens / inputTokens`) in `[0, 1]` */
  cacheHitRatio: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Agent Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A task assigned to an agent, typically from a delegation contract
 */
export interface AgentTask {
  /** Contract ID (e.g., "contract:review-artifact-001") */
  contractId: string;
  /** Human-readable task description */
  description: string;
  /** Tools available for this task */
  tools: ToolDefinition[];
  /** Maximum execution time in milliseconds */
  timeout?: number;
  /** Expected output format */
  outputFormat?: string;
  /** Expected output artifact slug */
  outputSlug?: string;
  /** OGP accountability seat for tiered model routing */
  seat?: AgentSeat;
  /** OGP organization ID (`org:<slug>`) */
  orgId?: string;
  /** Homogeneous worker cell identifier for prefix cache tracking */
  cellId?: string;
  /** True when this task represents an escalated dispute requiring frontier/verifier routing */
  escalated?: boolean;
  /** True when a deterministic verifier can evaluate this task without frontier LLM spend */
  hasDeterministicVerifier?: boolean;
  /** Deterministic RNG / replay seed */
  seed?: number;
  /** Pre-fetched bounded stigmergic blackboard view (`<= 2-4K` tokens) */
  blackboardView?: BlackboardView;
  /** Use the minimal 7-tool worker kernel instead of legacy `AWP_TOOLS` */
  useWorkerKernel?: boolean;
  /** Optional pluggable task suite identifier */
  suiteId?: string;
  /** Structured task payload exposed to the worker (ground truth excluded) */
  taskMetadata?: Record<string, unknown>;
}

/**
 * Result of executing a task
 */
export interface TaskResult {
  /** Whether the task completed successfully */
  success: boolean;
  /** True when the task passed deterministic or blind-arbiter verification */
  verified?: boolean;
  /** Objective verification score in [0, 1] */
  verificationScore?: number;
  /** Objective verifier rationale */
  verificationRationale?: string;
  /** Task output (e.g., artifact content, message) */
  output?: string;
  /** All tool calls made during execution */
  toolCalls: ToolCall[];
  /** Token usage (total input includes cachedInput & cacheCreation when reported) */
  tokens: {
    input: number;
    output: number;
    cachedInput?: number;
    cacheCreation?: number;
  };
  /** Exact USD spend computed from provider usage fields & model pricing table */
  costUsd?: number;
  /** Prefix cache hit ratio (`cachedInput / input`) in `[0, 1]` */
  cacheHitRatio?: number;
  /** Number of explicit `PARSE_FALLBACK` events triggered by malformed model output */
  parseFallbackCount?: number;
  /** Resolved model identifier used for execution */
  model?: string;
  /** Resolved provider identifier used for execution */
  provider?: string;
  /** Resolved routing tier (`cheap` | `mid` | `frontier`) */
  tier?: ModelTier;
  /** Homogeneous worker cell identifier */
  cellId?: string;
  /** SHA-256 hex digest of the frozen static prefix */
  staticPrefixHash?: string;
  /** True when response was served from exact `(promptHash, seed)` replay cache */
  fromReplayCache?: boolean;
  /** Execution time in milliseconds */
  durationMs: number;
  /** Error message if task failed */
  error?: string;
  /** Raw LLM response for debugging */
  rawResponse?: string;
  /** True when execution paused cleanly awaiting HitL approval */
  paused?: boolean;
  /** Pending HitL approval ID when `paused` is true */
  pendingApprovalId?: string;
  /** Deterministic policy reason when halted by PolicyEngine (e.g. budget or quarantine) */
  haltedReason?: string;
}

/**
 * Simplified reputation profile for agent queries
 */
export interface AgentReputation {
  agentDid: string;
  agentName: string;
  dimensions: Record<string, ReputationDimension>;
  overallScore: number;
}

/**
 * Agent adapter interface — implement this for different LLM backends
 */
export interface AgentAdapter {
  /** Unique agent identifier */
  readonly id: string;
  /** Path to agent's workspace directory */
  readonly workspace: string;
  /** Agent's DID (decentralized identifier) */
  readonly did: string;
  /** Optional OGP accountability seat for tiered model routing */
  readonly seat?: AgentSeat;
  /** Optional homogeneous worker cell ID for prefix cache tracking */
  readonly cellId?: string;
  /** Optional provider ID for per-provider token-bucket scheduling */
  readonly providerId?: string;

  /**
   * Execute a task and return the result.
   * The agent should use available tools to complete the task.
   */
  executeTask(task: AgentTask): Promise<TaskResult>;

  /**
   * Get the agent's current reputation profile
   */
  getReputation(): Promise<AgentReputation>;

  /**
   * Get the agent's identity information (from IDENTITY.md)
   */
  getIdentity(): Promise<{
    name: string;
    did: string;
    role?: string;
  }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Experiment Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Manifesto configuration (parsed from MANIFESTO.md frontmatter)
 */
export interface ManifestoConfig {
  id: string;
  name: string;
  version: string;
  /** Value weights (e.g., fidelity-to-reality: 0.30) */
  values: Record<string, number>;
  /** Fitness function weights */
  fitness: Record<string, number>;
  /** Purity dimension weights */
  purity: Record<string, number>;
  /** Resource constraints */
  constraints: {
    maxAgents: number;
    maxConcurrentTasks: number;
    maxContractsPerAgent: number;
    taskBudgetPerCycle: number;
    trustBudget: number;
  };
  /**
   * Governance rules.
   * @deprecated Unified into `policy` (`GovernancePolicy` parameterized over OGP).
   */
  governance: {
    humanApprovalRequired: string[];
    escalationThreshold: number;
    vetoPower: boolean;
  };
  /** Unified declarative Public Governance Graph / policy configuration */
  policy?: GovernancePolicy;
  /** Agent lifecycle rules */
  lifecycle: {
    birthRequires: string[];
    deathTriggers: Array<{
      condition: string;
      action: string;
    }>;
  };
  /** Anti-pattern detectors */
  antiPatterns: Array<{
    id: string;
    detector: string;
    penalty: number;
    /**
     * Detection threshold override. When omitted, the threshold is parsed from
     * the `detector` expression (e.g. "artifact-creation-rate > 10/day" → 10),
     * falling back to the detector's built-in default.
     */
    threshold?: number;
    /**
     * Measurement window override (e.g. "day", "week", "12h"). When omitted, the
     * window is parsed from the `detector` expression, falling back to the
     * detector's built-in default.
     */
    window?: string;
  }>;
  /** Success criteria for experiment evaluation */
  successCriteria: Array<{
    id: string;
    metric: string;
    threshold?: number;
    direction?: "increasing" | "decreasing";
  }>;
}

/**
 * Result of a single experiment cycle
 */
export interface CycleResult {
  /** Cycle number (0-indexed) */
  cycleNumber: number;
  /** ISO 8601 timestamp when cycle started */
  startedAt: string;
  /** ISO 8601 timestamp when cycle ended */
  endedAt: string;
  /** Contracts created this cycle */
  contractsCreated: string[];
  /** Tasks executed this cycle */
  tasksExecuted: Array<{
    contractId: string;
    agentId: string;
    result: TaskResult;
  }>;
  /** Reputation changes this cycle */
  reputationChanges: Array<{
    agentId: string;
    dimension: string;
    oldScore: number;
    newScore: number;
    delta: number;
  }>;
  /** Aggregate metrics for this cycle */
  metrics: CycleMetrics;
}

/**
 * Per-cycle institutional health telemetry tracked across AWP governance runs.
 */
export interface InstitutionalHealthMetrics {
  /** Wealth / task-value distribution Gini coefficient in [0, 1] */
  wealthGini: number;
  /** Reputation distribution Gini coefficient across society agents in [0, 1] */
  reputationGini: number;
  /** Mean pairwise Kendall's tau-b voting bloc correlation in [-1, 1] */
  kendallTauBlocCorrelation: number;
  /** Fraction of minority dissents preserved in immutable EventLog / proposal records in [0, 1] */
  dissentSurvivalRate: number;
  /** Ratio of explicit `PARSE_FALLBACK` events per attempted task */
  parseFallbackRate: number;
  /** Prefix cache hit ratio (`cachedInputTokens / inputTokens`) in [0, 1] */
  cacheHitRatio: number;
  /** Total USD spend divided by count of verified tasks (0 when no verified tasks) */
  usdPerVerifiedTask: number;
  /** Count of deterministically / blind-arbiter verified tasks */
  verifiedTasks: number;
  /** Count of HitL escalations / approvals requested in this cycle */
  humanInterventions: number;
}

/**
 * Metrics collected during a cycle
 */
export interface CycleMetrics {
  /** Total tasks attempted */
  tasksAttempted: number;
  /** Tasks completed successfully */
  tasksSucceeded: number;
  /** Tasks that failed */
  tasksFailed: number;
  /** Success rate (0.0 to 1.0) */
  successRate: number;
  /** Total tokens used (input + output) */
  totalTokens: number;
  /** Total input tokens used (including cachedInput & cacheCreation) */
  totalInputTokens?: number;
  /** Total input tokens served from prefix cache */
  totalCachedInputTokens?: number;
  /** Total output tokens used */
  totalOutputTokens?: number;
  /** Exact total USD spend for this cycle */
  totalCostUsd?: number;
  /** Aggregate prefix cache hit ratio (`totalCachedInputTokens / totalInputTokens`) */
  cacheHitRatio?: number;
  /** Per-cell prefix cache statistics */
  cellCacheMetrics?: Record<string, CellCacheMetrics>;
  /** Number of explicit `PARSE_FALLBACK` events in this cycle */
  parseFallbackCount?: number;
  /** Ratio of `PARSE_FALLBACK` events per attempted task */
  parseFallbackRate?: number;
  /** Institutional health telemetry for this cycle */
  institutionalHealth?: InstitutionalHealthMetrics;
  /** Total execution time in milliseconds */
  totalDurationMs: number;
  /** Average task duration */
  avgTaskDurationMs: number;
  /** Anti-patterns detected */
  antiPatternsDetected: Array<{
    patternId: string;
    agentId: string;
    penalty: number;
  }>;
}

/**
 * Complete experiment result
 */
export interface ExperimentResult {
  /** Experiment identifier */
  experimentId: string;
  /** Manifesto used */
  manifestoId: string;
  /** Society identifier */
  societyId: string;
  /** Immutable experiment manifest sealed with deterministic SHA-256 `manifestHash` */
  manifest?: ExperimentManifest;
  /** ISO 8601 timestamp when experiment started */
  startedAt: string;
  /** ISO 8601 timestamp when experiment ended */
  endedAt: string;
  /** Total cycles run */
  totalCycles: number;
  /** Results for each cycle */
  cycles: CycleResult[];
  /** Final reputation state for all agents */
  finalReputations: Record<string, AgentReputation>;
  /** Aggregate metrics across all cycles */
  aggregateMetrics: {
    totalTasks: number;
    totalSuccesses: number;
    totalFailures: number;
    overallSuccessRate: number;
    totalTokens: number;
    totalInputTokens?: number;
    totalCachedInputTokens?: number;
    totalOutputTokens?: number;
    totalCostUsd?: number;
    cacheHitRatio?: number;
    cellCacheMetrics?: Record<string, CellCacheMetrics>;
    parseFallbackCount?: number;
    parseFallbackRate?: number;
    institutionalHealth?: InstitutionalHealthMetrics;
    totalDurationMs: number;
    avgCycleDurationMs: number;
  };
  /** Success criteria evaluation */
  successCriteriaResults: Array<{
    criterionId: string;
    met: boolean;
    actualValue: number;
    threshold: number;
  }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Society Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Society container configuration
 */
export interface SocietyConfig {
  /** Society identifier (e.g., "purification-001") */
  id: string;
  /** Manifesto ID this society follows */
  manifestoId: string;
  /** Path to society directory */
  path: string;
  /** ISO 8601 timestamp when society was created */
  createdAt: string;
  /** Society status */
  status: "active" | "paused" | "archived";
  /** Agent workspace paths */
  agents: string[];
  /** Current cycle number */
  currentCycle: number;
  /** Random seed for reproducibility */
  seed?: number;
}

// Re-export core types that are commonly used
export type { ReputationProfileFrontmatter, DelegationContractFrontmatter };
