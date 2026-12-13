/**
 * @agent-workspace/agent
 *
 * Agent runtime for AWP experiments — framework-agnostic adapter pattern
 * with OpenAI and Anthropic implementations and deterministic PolicyEngine
 * governance enforcement.
 */

// Constants
export * from "./constants.js";

// Core types
export * from "./types.js";

// Deterministic PolicyEngine (Plane 2 Governance-as-Code)
export {
  PolicyEngine,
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

// Prefix-stable prompt compiler with structural provenance delimiters
export {
  PEER_DATA_TAG,
  EXTERNAL_DATA_TAG,
  TRUST_BOUNDARY_INSTRUCTIONS,
  sanitizeUntrustedPayload,
  renderDelimitedContent,
  compileAgentPrompt,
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

// Tools
export {
  AWP_TOOLS,
  executeToolCall,
  type ToolExecutionContext,
  type ToolExecutionResult,
} from "./tools.js";

// Orchestration
export { ExperimentOrchestrator } from "./orchestrator.js";
export { MetricsCollector } from "./metrics.js";
export {
  SocietyManager,
  parseManifesto,
  generateSoulContent,
  type ParseManifestoOptions,
} from "./society.js";

// Anti-pattern detection
export {
  detectAntiPatterns,
  getRegisteredAntiPatternDetectors,
  parseDetectorExpression,
  parseWindowMs,
} from "./anti-patterns.js";
export type { AntiPatternDetection, AntiPatternContext } from "./anti-patterns.js";

// Statistical comparison
export {
  compareExperiments,
  welchTTest,
  mannWhitneyU,
  computeDescriptiveStats,
} from "./statistics.js";
export type {
  ExperimentComparison,
  MetricComparison,
  TestResult,
  DescriptiveStats,
} from "./statistics.js";
