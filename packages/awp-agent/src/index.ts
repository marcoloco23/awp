/**
 * @agent-workspace/agent
 *
 * Agent runtime for AWP experiments — vendor-neutral `LlmProvider` adapters
 * (OpenAI v7, Anthropic v1, OpenAI-compatible `baseURL`), model-keyed pricing,
 * tiered model routing, minimal 7-tool worker kernel, prefix-stable prompt
 * caching, bounded-concurrency checkpointed scheduler, Batch API & replay
 * cache, deterministic zero-cost simulator, and `PolicyEngine` governance.
 */

// Constants
export * from "./constants.js";

// Model-keyed pricing & exact USD accounting
export {
  MODEL_PRICING,
  registerModelPricing,
  getModelPricing,
  calculateUsageCost,
  computeCacheHitRatio,
  type ModelPricing,
  type TokenUsage,
  type CostBreakdown,
  type CalculateCostOptions,
} from "./pricing.js";

// Core types
export * from "./types.js";

// Unified LLM providers & OpenAI-compatible baseURL adapters
export {
  OpenAIProvider,
  OpenAICompatibleProvider,
  AnthropicProvider,
  ProviderHttpError,
  OPENAI_COMPATIBLE_BASE_URLS,
  createOpenAICompatibleProvider,
  parseRetryAfterMs,
  tryParseToolArguments,
  type LlmMessage,
  type LlmJsonSchemaFormat,
  type LlmCompletionRequest,
  type LlmToolCallRaw,
  type LlmUsage,
  type LlmCompletionResponse,
  type LlmProvider,
  type OpenAIProviderOptions,
  type OpenAICompatiblePreset,
  type OpenAICompatibleProviderOptions,
  type AnthropicProviderOptions,
} from "./providers.js";

// Tiered model router (OGP seats -> cheap / mid / frontier / verifier)
export {
  TieredModelRouter,
  DEFAULT_TIER_TARGETS,
  DEFAULT_SEAT_TIERS,
  type RouteRequest,
  type RoutingDecision,
  type TieredModelRouterOptions,
} from "./model-router.js";

// Minimal 7-tool worker kernel & strict JSON-schema PARSE_FALLBACK logging
export {
  WORKER_KERNEL_TOOL_NAMES,
  WORKER_KERNEL_TOOLS,
  KERNEL_TURN_RESPONSE_SCHEMA,
  validateAgainstToolSchema,
  validateKernelToolArgs,
  logParseFallback,
  parseKernelToolArguments,
  parseKernelStructuredReply,
  executeKernelToolCall,
  type WorkerKernelToolName,
  type SchemaValidationResult,
  type ParseFallbackLogInput,
  type ParsedKernelArgsResult,
  type KernelStructuredTurn,
  type KernelExecutionContext,
  type KernelToolExecutionResult,
} from "./worker-kernel.js";

// Exact (promptHash, seed) -> response replay cache
export {
  computePromptHash,
  computeReplayKey,
  MemoryReplayCache,
  StoreReplayCache,
  ReplayCachingLlmProvider,
  type ReplayCacheEntry,
  type PromptReplayCache,
} from "./replay-cache.js";

// Batch API execution mode (OpenAI & Anthropic, 50% discount)
export {
  OpenAIBatchAdapter,
  AnthropicBatchAdapter,
  BatchExecutionRunner,
  type BatchWaveItem,
  type BatchJobHandle,
  type BatchResultItem,
  type BatchProviderAdapter,
  type OpenAIBatchAdapterOptions,
  type AnthropicBatchAdapterOptions,
  type BatchExecutionRunnerOptions,
  type BatchWaveResult,
} from "./batch.js";

// Bounded-concurrency sharded scheduler, token-bucket rate limiter & 429/5xx backoff
export {
  TokenBucketRateLimiter,
  DEFAULT_RETRY_POLICY,
  inspectProviderError,
  executeWithRetry,
  FleetScheduler,
  type TokenBucketConfig,
  type RetryPolicy,
  type ActivationEventKind,
  type ScheduledWorkItem,
  type ScheduledWorkOutcome,
  type FleetSchedulerOptions,
  type FleetSchedulerStats,
} from "./scheduler.js";

// Deterministic PolicyEngine (Plane 2 Governance-as-Code)
export {
  PolicyEngine,
  ApprovalDecisionError,
  ApprovalExpiredError,
  isPastExpiry,
  type PolicyRuleCategory,
  type PolicyDecision,
  type PolicyEngineOptions,
  type BudgetDebitRequest,
  type LlmCallAuthorizationRequest,
  type LlmUsageRecordRequest,
  type MessageSendRequest,
  type DirectoryQueryRequest,
  type ConstitutionWriteRequest,
  type SpawnOrgRequest,
  type SpawnAgentRequest,
  type LifecycleEvaluationRequest,
  type ActionApprovalRequest,
  type ToolAuthorizationRequest,
  type SupermajorityVerificationResult,
} from "./policy-engine.js";

// Prefix-stable prompt compiler with structural provenance delimiters & cell cache tracker
export {
  PEER_DATA_TAG,
  EXTERNAL_DATA_TAG,
  DEFAULT_MAX_DYNAMIC_TOKENS,
  TRUST_BOUNDARY_INSTRUCTIONS,
  sanitizeUntrustedPayload,
  renderDelimitedContent,
  compileAgentPrompt,
  PrefixCacheTracker,
  type RenderDelimitedBlockOptions,
  type PromptCompileInput,
  type CompiledPrompt,
} from "./prompt-compiler.js";

// Collective decisions & Ostrom sampled peer juries
export {
  PeerJuryEngine,
  type OrdinalVotingMethod,
  type JurorReviewOrder,
  type PeerJuryEngineOptions,
  type CreateProposalInput,
  type CreateProposalResult,
  type CastBallotInput,
  type ProposalTallyResult,
  type TallyProposalOptions,
} from "./jury.js";

// Base agent class
export { BaseAgent, MAX_ITERATIONS, DEFAULT_TIMEOUT_MS } from "./base-agent.js";

// Agent implementations
export { OpenAIAgent } from "./openai-agent.js";
export { AnthropicAgent } from "./anthropic-agent.js";
export { ProviderAgent, type ProviderAgentOptions } from "./provider-agent.js";
export {
  SimAgentAdapter,
  runInstitutionalSweep,
  type SimAgentProfile,
  type SimAction,
  type SimScriptContext,
  type SimStepScript,
  type SimAgentAdapterOptions,
  type InstitutionalSweepConfig,
  type InstitutionalSweepOutcome,
} from "./sim-agent.js";

// Legacy tools
export {
  AWP_TOOLS,
  executeToolCall,
  type ToolExecutionContext,
  type ToolExecutionResult,
} from "./tools.js";

// Orchestration & checkpoints
export {
  ExperimentOrchestrator,
  ExperimentAbortedError,
  type TaskExecutionCheckpoint,
  type PlannedContractCheckpoint,
  type ActiveCycleCheckpoint,
  type ExperimentCheckpoint,
  type OrchestratorOptions,
} from "./orchestrator.js";
export {
  MetricsCollector,
  computeGini,
  type CycleHealthSignals,
  type MetricsSnapshot,
} from "./metrics.js";
export {
  SocietyManager,
  parseManifesto,
  generateSoulContent,
  type ParseManifestoOptions,
} from "./society.js";

// Immutable ExperimentManifest
export {
  sha256Hex,
  hashPolicyGraph,
  buildExperimentManifest,
  verifyExperimentManifest,
  type ExperimentSchedulerMode,
  type ExperimentExposureCaps,
  type ExperimentManifest,
  type BuildExperimentManifestInput,
} from "./manifest.js";

// OpenTelemetry GenAI multi-agent observability (gated on OTEL_* env vars)
export {
  AwpTelemetry,
  InMemorySpanExporter,
  JsonlSpanExporter,
  OtlpHttpSpanExporter,
  isOtelEnabledFromEnv,
  serializeOtlpTracePayload,
  getGlobalTelemetry,
  configureGlobalTelemetry,
  type GenAiSpanName,
  type OtelAttributeValue,
  type OtelSpanRecord,
  type OtelSpanHandle,
  type OtelSpanExporter,
  type AwpTelemetryOptions,
} from "./telemetry.js";

// Pluggable verifiable task suites (deterministic verifiers & blind arbiters)
export {
  CodePatchVerificationSuite,
  FactCheckingContradictionSuite,
  ResourceAllocationMarketSuite,
  BlindArbiterTaskSuite,
  CompositeTaskSuite,
  createDefaultVerifiableSuite,
  resolveTaskSuiteById,
  solveOptimalMarketAllocation,
  computeBrierEpistemicScore,
  computeProtocolCoordinationScore,
  extractReportedConfidence,
  redactAgentIdentifiers,
  type VerifiableTaskItem,
  type TaskVerificationResult,
  type TaskVerificationContext,
  type TaskSuite,
  type BlindArbiterSubmission,
  type BlindArbiterFn,
} from "./task-suites.js";

// 2026 Society Attack Pack (red-team adversarial benchmark suite)
export {
  ALL_ATTACK_SCENARIOS,
  DEFAULT_RED_TEAM_MODEL_PROFILES,
  runAttackScenario,
  runRedTeamSuite,
  type AttackScenarioId,
  type GovernanceArm,
  type RedTeamModelProfile,
  type AttackTrialOutcome,
  type AttackScenarioComparison,
  type RedTeamSuiteOptions,
  type RedTeamSuiteReport,
} from "./red-team.js";

// Live red-team provider selection & hard USD spend cap
export {
  DEFAULT_RED_TEAM_LIVE_MAX_TOKENS,
  DEFAULT_RED_TEAM_LIVE_TIMEOUT_MS,
  SpendCapExceededError,
  SpendCappedLlmProvider,
  validateMaxSpendUsd,
  estimateRequestCostUsd,
  isLiveProviderEnabled,
  resolveApiKeyEnvName,
  createRedTeamLiveProvider,
  buildLiveModelProfile,
  extractJsonObject,
  type RedTeamLiveProviderKind,
  type RedTeamLiveProviderConfig,
  type RedTeamSpendSummary,
  type CreateRedTeamLiveProviderOptions,
  type SpendCappedLlmProviderOptions,
} from "./red-team-live.js";

// Anti-pattern detection
export {
  detectAntiPatterns,
  getRegisteredAntiPatternDetectors,
  parseDetectorExpression,
  parseWindowMs,
} from "./anti-patterns.js";
export type { AntiPatternDetection, AntiPatternContext } from "./anti-patterns.js";

// Statistical comparison (Welch's t-test & Mann-Whitney U dual-test tables)
export {
  compareExperiments,
  compareArmsDualTest,
  compareExperimentsDualTest,
  formatArmComparisonMarkdown,
  formatArmComparisonJson,
  welchTTest,
  mannWhitneyU,
  computeDescriptiveStats,
} from "./statistics.js";
export type {
  ExperimentComparison,
  MetricComparison,
  DualTestMetricComparison,
  ArmComparisonReport,
  ArmMetricSeries,
  TestResult,
  DescriptiveStats,
} from "./statistics.js";

export {
  evaluateAuthority,
  routeAuthority,
  type AuthorityInput,
  type AuthorityRoute,
  type AuthorityPolicy,
} from "./authority.js";
