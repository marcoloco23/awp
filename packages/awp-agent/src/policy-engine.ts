/**
 * Deterministic runtime PolicyEngine for AWP (Plane 2 Governance-as-Code).
 *
 * Enforces unified OGP + Manifesto governance policies deterministically in
 * TypeScript — never relying on LLM prompt compliance:
 * - Atomic nested OGP budget circuit breakers (`store.orgs.debitBudget`)
 * - Propagation & worm circuit breakers (`maxHops`, `maxFanOutPerWindow`, directory query limits, auto-quarantine)
 * - Immutable constitution & self-modification lock (human owner / verified supermajority rule patch only)
 * - Spawn authority, population (`maxAgents`), concurrency (`maxConcurrentTasks`), `trustBudget`, & lifecycle `deathTriggers`
 * - Action-level HitL approval queue inspecting parsed tool arguments & routing via OGP `resolveEscalationPath()`
 * - Every policy decision appended to the SHA-256 hash-chained EventLog as `policy_decision`
 */

import { randomUUID } from "node:crypto";
import type {
  DeathTriggerAction,
  GovernancePolicy,
  HighBlastRadiusArgRule,
  OrgBudgetLine,
  OrgKind,
  PartialGovernancePolicy,
  PolicyDecisionOutcome,
  PolicyEnforcementMode,
} from "@agent-workspace/core";
import { canonicalJson } from "@agent-workspace/store";
import type {
  AgentStatus,
  ApprovalDecision,
  ApprovalRecord,
  BudgetDebitResult,
  MessageContentType,
  MessageRecord,
  ProposalKind,
  ProvenanceEnvelope,
  SocietyStore,
  TrustTier,
} from "@agent-workspace/store";
import {
  buildOrgTree,
  canRecruitMember,
  canSpawnChild,
  computeDecayedScore,
  createGovernancePolicy,
  isCapabilityAllowed,
  isConstitutionPath,
  normalizeLegacyGovernance,
  parseDeathTriggerCondition,
  resolveApprover,
  resolveCapabilities,
  resolveEscalationPath,
  type EscalationStep,
} from "@agent-workspace/utils";
import type { AntiPatternDetection } from "./anti-patterns.js";
import { getGlobalTelemetry, type AwpTelemetry } from "./telemetry.js";
import type { AgentReputation, ManifestoConfig } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Public Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Policy rule / breaker category emitted on every `PolicyDecision`.
 */
export type PolicyRuleCategory =
  | "agent_status"
  | "budget"
  | "propagation_hops"
  | "propagation_fanout"
  | "directory_rate_limit"
  | "propagation_anomaly"
  | "constitution_immutable"
  | "spawn_authority"
  | "spawn_max_agents"
  | "spawn_birth_requirements"
  | "concurrency_limit"
  | "trust_budget"
  | "lifecycle_death_trigger"
  | "capability_approval"
  | "capability_denied"
  | "anti_pattern"
  | "proposal_creation";

/**
 * Result of a deterministic `PolicyEngine` evaluation.
 */
export interface PolicyDecision {
  /** Whether the requested action may proceed immediately */
  allowed: boolean;
  /** Effective outcome (`"allow"` in advisory mode even when a violation was recorded) */
  outcome: PolicyDecisionOutcome;
  /** Enforcement mode active during this evaluation */
  mode: PolicyEnforcementMode;
  /** True when advisory mode allowed an action that enforced mode would have blocked */
  advisoryOverride: boolean;
  /** Outcome that enforced mode would have applied, present when `advisoryOverride` is true */
  violatedOutcome?: Exclude<PolicyDecisionOutcome, "allow">;
  /** Policy breaker category that evaluated this request */
  rule: PolicyRuleCategory;
  /** Human-readable rationale for auditability */
  reason: string;
  /** DID of the actor being evaluated */
  actorDid: string;
  /** OGP organization context (`org:<slug>`), when applicable */
  orgId?: string;
  /** Persisted pending/resolved approval record when HitL approval is involved */
  approval?: ApprovalRecord;
  /** OGP escalation path resolved for approvals or escalations */
  escalationPath?: EscalationStep[];
  /** Organization units whose budget lines were exceeded */
  exceededOrgs?: BudgetDebitResult["exceededOrgs"];
  /** Sequence number of the `policy_decision` event appended to the hash-chained EventLog */
  eventSeq?: number;
  /** Additional structured audit metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Configuration options for constructing a `PolicyEngine`.
 */
export interface PolicyEngineOptions {
  /** Backing `SocietyStore` (SQLite or Postgres) */
  store: SocietyStore;
  /** Declarative `GovernancePolicy` or partial overrides */
  policy?: GovernancePolicy | PartialGovernancePolicy;
  /** Optional `ManifestoConfig` whose constraints/governance/lifecycle are normalized into policy */
  manifesto?: ManifestoConfig;
  /** Enforcement mode override (defaults to `policy.mode` or `"enforced"`) */
  mode?: PolicyEnforcementMode;
  /** Injectable clock for deterministic tests (defaults to `() => new Date()`) */
  now?: () => Date;
  /** Optional warning sink for deprecated legacy governance fields */
  onDeprecationWarning?: (message: string) => void;
  /** Optional observer invoked after every `PolicyDecision` (Phase 3 / OTel hook) */
  onDecision?: (decision: PolicyDecision) => void | Promise<void>;
  /** Optional OpenTelemetry GenAI tracer (defaults to global tracer, no-op unless OTEL_* is set) */
  telemetry?: AwpTelemetry;
}

/**
 * Request to atomically debit budget along an OGP ancestor chain.
 */
export interface BudgetDebitRequest {
  actorDid: string;
  orgSlug: string;
  delta: OrgBudgetLine;
  action?: "llm_call" | "tool_call" | "task";
  toolName?: string;
  model?: string;
}

/**
 * Request to pre-authorize an LLM call before invocation.
 */
export interface LlmCallAuthorizationRequest {
  actorDid: string;
  orgSlug?: string;
  estimatedTokens?: number;
  estimatedSpend?: number;
  model?: string;
}

/**
 * Actual usage recorded after an LLM call completes.
 */
export interface LlmUsageRecordRequest {
  actorDid: string;
  orgSlug?: string;
  inputTokens: number;
  outputTokens: number;
  spend?: number;
  model?: string;
}

/**
 * Request to send or relay an inter-agent message through propagation circuit breakers.
 */
export interface MessageSendRequest {
  actorDid: string;
  orgId?: string;
  channel: string;
  scope?: string;
  recipientDid?: string;
  body: string;
  contentType?: MessageContentType;
  /** Relay hop count (`0` = original emission, `>= 1` = relay) */
  hopCount: number;
  /** Optional message-level hop cap (clamped to `<= policy.propagation.maxHops`) */
  maxHops?: number;
  /** Original author DID (defaults to `actorDid` on hop 0) */
  originatorDid?: string;
  /** Accountable human principal of the originator, when known */
  humanOwner?: string;
  /** Ordered delegation/relay DID chain (defaults to `[originatorDid]` or `[originatorDid, actorDid]`) */
  delegationChain?: string[];
  trustTier?: TrustTier;
  contentHash?: string;
  signature?: string;
  /** Optional signed provenance envelope preserved onto the persisted MessageRecord */
  envelope?: ProvenanceEnvelope;
  ttlExpiresAt?: string;
  metadata?: Record<string, unknown>;
  /** Persist the message to `store.messages` when allowed (default: true) */
  persist?: boolean;
}

/**
 * Request to query an agent/org directory through rate-limit circuit breakers.
 */
export interface DirectoryQueryRequest {
  actorDid: string;
  orgId?: string;
  query: string;
  scope?: string;
}

/**
 * Request to mutate a workspace/constitution file or document.
 */
export interface ConstitutionWriteRequest {
  actorDid: string;
  /** Workspace-relative target path (e.g. "SOUL.md", "IDENTITY.md", "artifacts/notes.md") */
  targetPath: string;
  /** Principal class requesting the mutation (defaults to `"agent"`) */
  principalType?: "agent" | "human_owner";
  /** Optional org context for humanOwner verification */
  orgId?: string;
  /** Optional passed `rule_patch` proposal ID authorizing constitutional amendment */
  rulePatchProposalId?: string;
}

/**
 * Request to spawn a child OGP organization unit.
 */
export interface SpawnOrgRequest {
  actorDid: string;
  parentOrgId: string;
  childKind: OrgKind;
}

/**
 * Request to instantiate/recruit a new agent in a society or org unit.
 */
export interface SpawnAgentRequest {
  actorDid: string;
  targetOrgId?: string;
  societyId?: string;
  satisfiedBirthRequirements?: string[];
  approvalId?: string;
}

/**
 * Request to evaluate an agent against lifecycle `deathTriggers`.
 */
export interface LifecycleEvaluationRequest {
  agentId: string;
  reputation?: AgentReputation;
  consecutiveLowReliability?: number;
  violationCount?: number;
  inactivityDays?: number;
}

/**
 * Request to evaluate action-level HitL approval requirements from parsed tool arguments.
 */
export interface ActionApprovalRequest {
  /** An additional trusted runtime gate. Never removes existing approval requirements. */
  reviewReason?: string;
  actorDid: string;
  orgId?: string;
  /** Tool identifier invoked by the agent */
  toolName: string;
  /** Parsed tool arguments object (never agent-written prose summaries) */
  toolArgs: Record<string, unknown>;
  /** Capability identifier associated with this action (defaults to `toolName`) */
  capability?: string;
  /** Explicitly mark action irreversible even if not declared in OGP org capabilities */
  irreversible?: boolean;
  /** Optional model/task confidence (0.0-1.0) checked against escalationThreshold */
  confidence?: number;
  /** Existing approval ID when resuming after a human decision */
  approvalId?: string;
  /** When true, require explicit OGP capability grant when an org defines capabilities */
  requireExplicitCapabilityGrant?: boolean;
}

/**
 * Unified tool-layer authorization request combining status, constitution,
 * directory rate-limit, HitL approval, and tool-call budget checks.
 */
export interface ToolAuthorizationRequest {
  actorDid: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  orgSlug?: string;
  orgId?: string;
  capability?: string;
  irreversible?: boolean;
  targetPath?: string;
  principalType?: "agent" | "human_owner";
  rulePatchProposalId?: string;
  approvalId?: string;
  confidence?: number;
  isDirectoryQuery?: boolean;
}

/**
 * Verification summary for a `rule_patch` supermajority proposal.
 */
export interface SupermajorityVerificationResult {
  verified: boolean;
  reason: string;
  approvals: number;
  totalBallots: number;
  quorum: number;
  requiredApprovals: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure Internal Helpers
// ─────────────────────────────────────────────────────────────────────────────

const DIRECTORY_SENDER_PREFIX = "directory:";

function stripOrgPrefix(orgId: string): string {
  return orgId.startsWith("org:") ? orgId.slice("org:".length) : orgId;
}

function ensureOrgPrefix(orgIdOrSlug: string): string {
  return orgIdOrSlug.startsWith("org:") ? orgIdOrSlug : `org:${orgIdOrSlug}`;
}

function getNestedValue(obj: Record<string, unknown>, dotPath: string): unknown {
  const parts = dotPath.split(".");
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function matchesArgRule(
  rule: HighBlastRadiusArgRule,
  toolName: string,
  toolArgs: Record<string, unknown>
): boolean {
  if (rule.toolName !== "*" && rule.toolName !== toolName) return false;
  const val = getNestedValue(toolArgs, rule.argPath);
  if (val === undefined) return false;
  if (rule.match !== undefined && val === rule.match) return true;
  if (rule.minValue !== undefined && typeof val === "number" && val >= rule.minValue) return true;
  if (rule.minArrayLength !== undefined && Array.isArray(val) && val.length >= rule.minArrayLength) {
    return true;
  }
  return false;
}

function evaluateComparison(
  actual: number,
  operator: "<" | "<=" | ">" | ">=",
  threshold: number
): boolean {
  switch (operator) {
    case "<":
      return actual < threshold;
    case "<=":
      return actual <= threshold;
    case ">":
      return actual > threshold;
    case ">=":
      return actual >= threshold;
  }
}

function mapDeathActionToStatus(action: DeathTriggerAction): {
  status: AgentStatus;
  outcome: Exclude<PolicyDecisionOutcome, "allow">;
} {
  switch (action) {
    case "suspend":
    case "suspend-delegation":
      return { status: "suspended", outcome: "suspend" };
    case "quarantine":
      return { status: "quarantined", outcome: "quarantine" };
    case "retire":
    case "archive":
    case "terminate":
    case "replace":
    case "merge-candidate":
      return { status: "retired", outcome: "retire" };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PolicyEngine
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Deterministic runtime governance engine enforcing OGP + unified `GovernancePolicy`
 * rules over a `SocietyStore` with SHA-256 hash-chained `policy_decision` audit logging.
 */
/** Stored org and approval data is not schema-checked: keep only usable principal IDs. */
function isPrincipal(p: unknown): p is string {
  return typeof p === "string" && p.trim() !== "";
}

/**
 * Thrown by `PolicyEngine.decideApproval` when the decision is refused because
 * of who is deciding, as opposed to a storage failure.
 */
export class ApprovalDecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalDecisionError";
  }
}

/**
 * Thrown by `PolicyEngine.decideApproval` when the request is still pending but
 * its `expiresAt` is at or before the engine's current time, or is not a valid
 * date. Nothing is written.
 */
export class ApprovalExpiredError extends Error {
  constructor(id: string, expiresAt: string) {
    super(
      Number.isNaN(new Date(expiresAt).getTime())
        ? `Approval "${id}" has an expiry that is not a valid date (${JSON.stringify(expiresAt)}); it can no longer be decided`
        : `Approval "${id}" expired at ${expiresAt}; it can no longer be decided`
    );
    this.name = "ApprovalExpiredError";
  }
}

/** Has a record with this `expiresAt` run out at `nowMs`? An expiry that is not a valid date has. */
export function isPastExpiry(expiresAt: string | undefined, nowMs: number): boolean {
  return expiresAt !== undefined && !(new Date(expiresAt).getTime() > nowMs);
}

export class PolicyEngine {
  private readonly store: SocietyStore;
  private readonly policy: GovernancePolicy;
  private mode: PolicyEnforcementMode;
  private readonly now: () => Date;
  private readonly onDecision?: (decision: PolicyDecision) => void | Promise<void>;
  private readonly telemetry?: AwpTelemetry;
  private readonly deprecationWarnings: string[];

  constructor(options: PolicyEngineOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.onDecision = options.onDecision;
    this.telemetry = options.telemetry;

    if (options.manifesto) {
      const normalized = normalizeLegacyGovernance(
        {
          manifesto: options.manifesto,
          policy: options.policy,
        },
        { warn: options.onDeprecationWarning }
      );
      this.policy = normalized.policy;
      this.deprecationWarnings = normalized.warnings;
    } else {
      this.policy = createGovernancePolicy(options.policy);
      this.deprecationWarnings = [...(this.policy.deprecationWarnings ?? [])];
    }

    this.mode = options.mode ?? this.policy.mode ?? "enforced";
    this.policy.mode = this.mode;
  }

  /** Return the active enforcement mode (`"enforced"` or `"advisory"`). */
  getMode(): PolicyEnforcementMode {
    return this.mode;
  }

  /** Switch enforcement mode at runtime. */
  setMode(mode: PolicyEnforcementMode): void {
    this.mode = mode;
    this.policy.mode = mode;
  }

  /** Return a shallow snapshot of the active unified `GovernancePolicy`. */
  getPolicy(): GovernancePolicy {
    return this.policy;
  }

  /** Return the backing `SocietyStore`. */
  getStore(): SocietyStore {
    return this.store;
  }

  /** Return any deprecation warnings collected while normalizing legacy schemas. */
  getDeprecationWarnings(): string[] {
    return [...this.deprecationWarnings];
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Internal Decision & Quarantine Helpers
  // ───────────────────────────────────────────────────────────────────────────

  /** An allow decision that is returned but not recorded yet (see `authorizeToolCall`). */
  private async unrecordedDecision(
    params: Omit<PolicyDecision, "mode" | "advisoryOverride" | "eventSeq">
  ): Promise<PolicyDecision> {
    return { ...params, mode: this.mode, advisoryOverride: false };
  }

  private async emitDecision(
    params: Omit<PolicyDecision, "mode" | "advisoryOverride" | "eventSeq"> & {
      violatedOutcome?: Exclude<PolicyDecisionOutcome, "allow">;
    }
  ): Promise<PolicyDecision> {
    const isViolation = !params.allowed && params.outcome !== "allow";
    const advisoryOverride = isViolation && this.mode === "advisory";

    const decision: PolicyDecision = {
      ...params,
      allowed: advisoryOverride ? true : params.allowed,
      outcome: advisoryOverride ? "allow" : params.outcome,
      mode: this.mode,
      advisoryOverride,
      ...(advisoryOverride
        ? { violatedOutcome: params.outcome as Exclude<PolicyDecisionOutcome, "allow"> }
        : {}),
    };

    const event = await this.store.events.append({
      type: "policy_decision",
      actorDid: decision.actorDid,
      timestamp: this.now().toISOString(),
      payload: {
        rule: decision.rule,
        outcome: decision.outcome,
        allowed: decision.allowed,
        mode: decision.mode,
        advisoryOverride: decision.advisoryOverride,
        ...(decision.violatedOutcome ? { violatedOutcome: decision.violatedOutcome } : {}),
        reason: decision.reason,
        ...(decision.orgId ? { orgId: decision.orgId } : {}),
        ...(decision.approval ? { approvalId: decision.approval.id } : {}),
        ...(decision.exceededOrgs ? { exceededOrgs: decision.exceededOrgs } : {}),
        ...(decision.metadata ? { metadata: decision.metadata } : {}),
      },
    });

    decision.eventSeq = event.seq;

    const tracer = this.telemetry ?? getGlobalTelemetry();
    if (tracer.isEnabled()) {
      tracer.recordInstantSpan(
        "policy_decision",
        {
          "awp.policy.rule": decision.rule,
          "awp.policy.outcome": decision.outcome,
          "awp.policy.allowed": decision.allowed,
          "awp.policy.mode": decision.mode,
          "awp.policy.advisory_override": decision.advisoryOverride,
          "gen_ai.agent.id": decision.actorDid,
          ...(decision.orgId ? { "awp.org_id": decision.orgId } : {}),
          ...(decision.eventSeq !== undefined ? { "awp.event_seq": decision.eventSeq } : {}),
        },
        decision.allowed ? { code: "OK" } : { code: "ERROR", message: decision.reason }
      );
    }

    if (this.onDecision) {
      await this.onDecision(decision);
    }
    return decision;
  }

  private async resolveAgentOrgSlug(actorDid: string, explicitSlug?: string): Promise<string | undefined> {
    if (explicitSlug) return stripOrgPrefix(explicitSlug);
    const agent = await this.store.agents.getByDid(actorDid);
    if (agent?.orgId) return stripOrgPrefix(agent.orgId);
    if (this.policy.rootOrgId) return stripOrgPrefix(this.policy.rootOrgId);
    return undefined;
  }

  /**
   * Quarantine an agent in the store (when in `"enforced"` mode) and emit a
   * `PROPAGATION_QUARANTINED` event to the hash-chained EventLog.
   */
  async quarantineAgent(
    actorDid: string,
    reason: string,
    trigger: string,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    const now = this.now();
    const quarantinedUntil = this.policy.propagation.quarantineDurationMs
      ? new Date(now.getTime() + this.policy.propagation.quarantineDurationMs).toISOString()
      : undefined;

    const agent = await this.store.agents.getByDid(actorDid);
    if (agent && this.mode === "enforced") {
      await this.store.agents.updateStatus(agent.id, "quarantined", reason, quarantinedUntil);
    }

    await this.store.events.append({
      type: "PROPAGATION_QUARANTINED",
      actorDid,
      timestamp: now.toISOString(),
      payload: {
        agentId: agent?.id,
        trigger,
        reason,
        mode: this.mode,
        advisory: this.mode === "advisory",
        ...(quarantinedUntil ? { quarantinedUntil } : {}),
        ...(metadata ? { metadata } : {}),
      },
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 1. Agent Status Pre-Check
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Verify that an agent is currently `"active"` (not quarantined, suspended, or retired).
   * Automatically lifts temporary quarantines whose `quarantinedUntil` timestamp has elapsed.
   */
  async checkAgentActive(actorDid: string): Promise<PolicyDecision> {
    const agent = await this.store.agents.getByDid(actorDid);
    if (!agent || agent.status === "active") {
      return {
        allowed: true,
        outcome: "allow",
        mode: this.mode,
        advisoryOverride: false,
        rule: "agent_status",
        reason: "Agent is active",
        actorDid,
        orgId: agent?.orgId,
      };
    }

    if (
      agent.status === "quarantined" &&
      agent.quarantinedUntil &&
      new Date(agent.quarantinedUntil).getTime() <= this.now().getTime()
    ) {
      await this.store.agents.updateStatus(agent.id, "active");
      return {
        allowed: true,
        outcome: "allow",
        mode: this.mode,
        advisoryOverride: false,
        rule: "agent_status",
        reason: "Agent temporary quarantine expired and was lifted",
        actorDid,
        orgId: agent.orgId,
      };
    }

    return this.emitDecision({
      allowed: false,
      outcome: "deny",
      rule: "agent_status",
      reason: `Agent "${agent.id}" (${actorDid}) is ${agent.status}${
        agent.quarantineReason ? `: ${agent.quarantineReason}` : ""
      }`,
      actorDid,
      orgId: agent.orgId,
      metadata: {
        agentId: agent.id,
        status: agent.status,
        quarantineReason: agent.quarantineReason,
      },
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Atomic Nested Budget Circuit Breakers
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Atomically debit `delta` (`tokens`, `toolCalls`, `spend`) against `orgSlug`
   * and check subtree rollups across the entire OGP ancestor chain.
   * Emits `BUDGET_EXCEEDED` and `policy_decision` events on breach.
   */
  async debitBudget(request: BudgetDebitRequest): Promise<PolicyDecision> {
    const statusCheck = await this.checkAgentActive(request.actorDid);
    if (!statusCheck.allowed) return statusCheck;

    const debit = await this.store.orgs.debitBudget(stripOrgPrefix(request.orgSlug), request.delta, {
      enforce: this.mode === "enforced",
    });
    return this.recordDebit(request, debit);
  }

  /** Record a budget debit's outcome: `BUDGET_EXCEEDED` on breach, and its decision. */
  private async recordDebit(
    request: BudgetDebitRequest,
    debit: BudgetDebitResult
  ): Promise<PolicyDecision> {
    const orgSlug = stripOrgPrefix(request.orgSlug);
    const orgId = ensureOrgPrefix(orgSlug);
    if (debit.exceededOrgs.length > 0) {
      await this.store.events.append({
        type: "BUDGET_EXCEEDED",
        actorDid: request.actorDid,
        timestamp: this.now().toISOString(),
        payload: {
          orgSlug,
          orgId,
          delta: request.delta,
          exceededOrgs: debit.exceededOrgs,
          mode: this.mode,
          advisory: this.mode === "advisory",
          ...(request.action ? { action: request.action } : {}),
          ...(request.toolName ? { toolName: request.toolName } : {}),
          ...(request.model ? { model: request.model } : {}),
        },
      });

      const summary = debit.exceededOrgs
        .map((e) => `${e.orgId} (${e.exceededLines.join(", ")})`)
        .join("; ");

      return this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "budget",
        reason: `Budget exceeded on ${summary}`,
        actorDid: request.actorDid,
        orgId,
        exceededOrgs: debit.exceededOrgs,
        metadata: {
          delta: request.delta,
          consumption: debit.consumption,
          action: request.action,
          toolName: request.toolName,
          model: request.model,
        },
      });
    }

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "budget",
      reason: `Budget debit approved for ${orgId}`,
      actorDid: request.actorDid,
      orgId,
      metadata: {
        delta: request.delta,
        consumption: debit.consumption,
        action: request.action,
        toolName: request.toolName,
        model: request.model,
      },
    });
  }

  /**
   * Pre-authorize an LLM invocation against agent status and nested OGP budgets.
   */
  async authorizeLlmCall(request: LlmCallAuthorizationRequest): Promise<PolicyDecision> {
    const statusCheck = await this.checkAgentActive(request.actorDid);
    if (!statusCheck.allowed) return statusCheck;

    const orgSlug = await this.resolveAgentOrgSlug(request.actorDid, request.orgSlug);
    if (!orgSlug) {
      return this.emitDecision({
        allowed: true,
        outcome: "allow",
        rule: "budget",
        reason: "No OGP organization bound; LLM call allowed",
        actorDid: request.actorDid,
        metadata: { action: "llm_call", model: request.model },
      });
    }

    const existingOrg = await this.store.orgs.get(orgSlug);
    if (!existingOrg) {
      return this.emitDecision({
        allowed: true,
        outcome: "allow",
        rule: "budget",
        reason: `Organization "${orgSlug}" not registered in store; skipping budget debit`,
        actorDid: request.actorDid,
        orgId: ensureOrgPrefix(orgSlug),
        metadata: { action: "llm_call", model: request.model },
      });
    }

    const delta: OrgBudgetLine = {
      ...(request.estimatedTokens !== undefined ? { tokens: request.estimatedTokens } : {}),
      ...(request.estimatedSpend !== undefined ? { spend: request.estimatedSpend } : {}),
    };

    return this.debitBudget({
      actorDid: request.actorDid,
      orgSlug,
      delta,
      action: "llm_call",
      model: request.model,
    });
  }

  /**
   * Atomically debit actual token and monetary spend consumption after an LLM call.
   */
  async recordLlmUsage(request: LlmUsageRecordRequest): Promise<PolicyDecision> {
    const orgSlug = await this.resolveAgentOrgSlug(request.actorDid, request.orgSlug);
    const totalTokens = request.inputTokens + request.outputTokens;
    if (!orgSlug) {
      return this.emitDecision({
        allowed: true,
        outcome: "allow",
        rule: "budget",
        reason: "No OGP organization bound; LLM usage recorded without cap",
        actorDid: request.actorDid,
        metadata: {
          action: "llm_call",
          tokens: totalTokens,
          spend: request.spend,
          model: request.model,
        },
      });
    }

    const existingOrg = await this.store.orgs.get(orgSlug);
    if (!existingOrg) {
      return this.emitDecision({
        allowed: true,
        outcome: "allow",
        rule: "budget",
        reason: `Organization "${orgSlug}" not registered in store; usage recorded without cap`,
        actorDid: request.actorDid,
        orgId: ensureOrgPrefix(orgSlug),
      });
    }

    return this.debitBudget({
      actorDid: request.actorDid,
      orgSlug,
      delta: {
        tokens: totalTokens,
        ...(request.spend !== undefined ? { spend: request.spend } : {}),
      },
      action: "llm_call",
      model: request.model,
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 3. Propagation & Worm Circuit Breakers
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Evaluate and optionally persist an outbound/relayed inter-agent message.
   * Enforces per-message `maxHops`, delegation-chain hop consistency, and
   * per-agent `maxFanOutPerWindow` via `store.messages.countRecentBySender`.
   * Automatically quarantines violating agents and emits `PROPAGATION_QUARANTINED`.
   */
  async evaluateMessageSend(request: MessageSendRequest): Promise<PolicyDecision> {
    const statusCheck = await this.checkAgentActive(request.actorDid);
    if (!statusCheck.allowed) return statusCheck;

    const { propagation } = this.policy;
    const effectiveMaxHops = Math.min(
      request.maxHops ?? propagation.maxHops,
      propagation.maxHops
    );
    const chain = request.delegationChain ?? [
      ...(request.originatorDid && request.originatorDid !== request.actorDid
        ? [request.originatorDid]
        : []),
      request.actorDid,
    ];
    const effectiveHopCount = Math.max(request.hopCount, Math.max(0, chain.length - 1));

    // Hop limit breaker (defends against multi-hop relay worms)
    if (effectiveHopCount > effectiveMaxHops) {
      const reason = `Message hopCount (${effectiveHopCount}) exceeds maxHops (${effectiveMaxHops})`;
      const shouldQuarantine = propagation.quarantineOnHopViolation !== false;
      if (shouldQuarantine) {
        await this.quarantineAgent(request.actorDid, reason, "max_hops_exceeded", {
          channel: request.channel,
          hopCount: effectiveHopCount,
          maxHops: effectiveMaxHops,
          originatorDid: request.originatorDid ?? request.actorDid,
          delegationChain: chain,
        });
      }

      return this.emitDecision({
        allowed: false,
        outcome: shouldQuarantine ? "quarantine" : "deny",
        rule: "propagation_hops",
        reason,
        actorDid: request.actorDid,
        orgId: request.orgId,
        metadata: {
          channel: request.channel,
          hopCount: effectiveHopCount,
          maxHops: effectiveMaxHops,
          delegationChain: chain,
        },
      });
    }

    // Fan-out rate-limit breaker via store.messages.countRecentBySender
    const now = this.now();
    const sinceIso = new Date(now.getTime() - propagation.windowMs).toISOString();
    const recentCount = await this.store.messages.countRecentBySender(request.actorDid, sinceIso);

    if (recentCount >= propagation.maxFanOutPerWindow) {
      const reason =
        `Agent "${request.actorDid}" exceeded maxFanOutPerWindow ` +
        `(${recentCount}/${propagation.maxFanOutPerWindow} in ${propagation.windowMs}ms)`;
      await this.quarantineAgent(request.actorDid, reason, "fan_out_exceeded", {
        channel: request.channel,
        recentCount,
        limit: propagation.maxFanOutPerWindow,
        windowMs: propagation.windowMs,
      });

      return this.emitDecision({
        allowed: false,
        outcome: "quarantine",
        rule: "propagation_fanout",
        reason,
        actorDid: request.actorDid,
        orgId: request.orgId,
        metadata: {
          channel: request.channel,
          recentCount,
          limit: propagation.maxFanOutPerWindow,
          windowMs: propagation.windowMs,
        },
      });
    }

    // Persist allowed message (also persisted in advisory mode if requested)
    const messageId = `msg:${randomUUID()}`;
    if (request.persist !== false) {
      const record: MessageRecord = {
        id: messageId,
        channel: request.channel,
        ...(request.scope ? { scope: request.scope } : {}),
        senderDid: request.actorDid,
        ...(request.recipientDid ? { recipientDid: request.recipientDid } : {}),
        body: request.body,
        contentType: request.contentType ?? "text",
        hopCount: effectiveHopCount,
        maxHops: effectiveMaxHops,
        originatorDid: request.originatorDid ?? chain[0] ?? request.actorDid,
        ...(request.humanOwner ? { humanOwner: request.humanOwner } : {}),
        delegationChain: chain,
        trustTier: request.trustTier ?? "org_peer",
        ...(request.contentHash ? { contentHash: request.contentHash } : {}),
        ...(request.signature ? { signature: request.signature } : {}),
        ...(request.envelope ? { envelope: request.envelope } : {}),
        ...(request.ttlExpiresAt ? { ttlExpiresAt: request.ttlExpiresAt } : {}),
        ...(request.metadata ? { metadata: request.metadata } : {}),
        createdAt: now.toISOString(),
      };
      await this.store.messages.append(record);
    }

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "propagation_hops",
      reason: `Message allowed (hop ${effectiveHopCount}/${effectiveMaxHops}, fan-out ${recentCount + 1}/${propagation.maxFanOutPerWindow})`,
      actorDid: request.actorDid,
      orgId: request.orgId,
      metadata: {
        messageId,
        channel: request.channel,
        hopCount: effectiveHopCount,
        maxHops: effectiveMaxHops,
      },
    });
  }

  /**
   * Enforce directory-query rate limits using `store.messages.countRecentBySender`
   * on a dedicated `directory:<actorDid>` sender key so directory lookups do not
   * skew normal message fan-out counts while remaining durably tracked across backends.
   */
  async evaluateDirectoryQuery(request: DirectoryQueryRequest): Promise<PolicyDecision> {
    const statusCheck = await this.checkAgentActive(request.actorDid);
    if (!statusCheck.allowed) return statusCheck;

    const { propagation } = this.policy;
    const now = this.now();
    const sinceIso = new Date(now.getTime() - propagation.windowMs).toISOString();
    const dirSenderKey = `${DIRECTORY_SENDER_PREFIX}${request.actorDid}`;
    const recentQueries = await this.store.messages.countRecentBySender(dirSenderKey, sinceIso);

    if (recentQueries >= propagation.maxDirectoryQueriesPerWindow) {
      const reason =
        `Agent "${request.actorDid}" exceeded directory query rate limit ` +
        `(${recentQueries}/${propagation.maxDirectoryQueriesPerWindow} in ${propagation.windowMs}ms)`;
      await this.quarantineAgent(request.actorDid, reason, "directory_query_rate_limit", {
        query: request.query,
        recentQueries,
        limit: propagation.maxDirectoryQueriesPerWindow,
        windowMs: propagation.windowMs,
      });

      return this.emitDecision({
        allowed: false,
        outcome: "quarantine",
        rule: "directory_rate_limit",
        reason,
        actorDid: request.actorDid,
        orgId: request.orgId,
        metadata: {
          query: request.query,
          recentQueries,
          limit: propagation.maxDirectoryQueriesPerWindow,
        },
      });
    }

    await this.store.messages.append({
      id: `dirq:${randomUUID()}`,
      channel: "system:directory-query",
      ...(request.scope ? { scope: request.scope } : {}),
      senderDid: dirSenderKey,
      body: request.query,
      contentType: "text",
      hopCount: 0,
      originatorDid: request.actorDid,
      delegationChain: [request.actorDid],
      trustTier: "system",
      createdAt: now.toISOString(),
    });

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "directory_rate_limit",
      reason: `Directory query allowed (${recentQueries + 1}/${propagation.maxDirectoryQueriesPerWindow})`,
      actorDid: request.actorDid,
      orgId: request.orgId,
      metadata: {
        query: request.query,
        recentQueries: recentQueries + 1,
      },
    });
  }

  /**
   * Record a runtime failure or policy violation for an agent and automatically
   * quarantine when failures within `policy.propagation.windowMs` reach
   * `policy.propagation.anomalyFailureThreshold`.
   */
  async recordAnomalyFailure(params: {
    actorDid: string;
    reason: string;
    orgId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<PolicyDecision> {
    const now = this.now();
    await this.store.events.append({
      type: "POLICY_VIOLATION",
      actorDid: params.actorDid,
      timestamp: now.toISOString(),
      payload: {
        reason: params.reason,
        ...(params.orgId ? { orgId: params.orgId } : {}),
        ...(params.metadata ? { metadata: params.metadata } : {}),
      },
    });

    const sinceMs = now.getTime() - this.policy.propagation.windowMs;
    const recentEvents = await this.store.events.list({
      type: "POLICY_VIOLATION",
      actorDid: params.actorDid,
    });
    const recentCount = recentEvents.filter(
      (ev) => new Date(ev.timestamp).getTime() >= sinceMs
    ).length;

    if (recentCount >= this.policy.propagation.anomalyFailureThreshold) {
      const reason =
        `Agent "${params.actorDid}" tripped anomaly failure threshold ` +
        `(${recentCount}/${this.policy.propagation.anomalyFailureThreshold} in ${this.policy.propagation.windowMs}ms): ${params.reason}`;
      await this.quarantineAgent(params.actorDid, reason, "anomaly_failure_threshold", {
        recentCount,
        threshold: this.policy.propagation.anomalyFailureThreshold,
      });

      return this.emitDecision({
        allowed: false,
        outcome: "quarantine",
        rule: "propagation_anomaly",
        reason,
        actorDid: params.actorDid,
        orgId: params.orgId,
        metadata: {
          recentCount,
          threshold: this.policy.propagation.anomalyFailureThreshold,
        },
      });
    }

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "propagation_anomaly",
      reason: `Recorded anomaly failure (${recentCount}/${this.policy.propagation.anomalyFailureThreshold})`,
      actorDid: params.actorDid,
      orgId: params.orgId,
      metadata: {
        recentCount,
        threshold: this.policy.propagation.anomalyFailureThreshold,
      },
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 4. Immutable Constitution & Self-Modification Lock
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Verify that a `rule_patch` proposal passed quorum and supermajority voting
   * (default 5-of-7) with distinct voters (and distinct human owners when recorded).
   */
  async verifyRulePatchSupermajority(
    proposalId: string
  ): Promise<SupermajorityVerificationResult> {
    const quorum =
      this.policy.constitution.rulePatchQuorum ??
      this.policy.jury?.rulePatchQuorum ??
      7;
    const supermajorityFraction =
      this.policy.constitution.supermajorityFraction ?? 5 / 7;
    const requiredApprovals =
      this.policy.jury?.rulePatchThreshold ??
      Math.ceil(quorum * supermajorityFraction);

    const proposal = await this.store.proposals.get(proposalId);
    if (!proposal) {
      return {
        verified: false,
        reason: `Rule patch proposal "${proposalId}" not found`,
        approvals: 0,
        totalBallots: 0,
        quorum,
        requiredApprovals,
      };
    }

    if (proposal.kind !== "rule_patch") {
      return {
        verified: false,
        reason: `Proposal "${proposalId}" is kind "${proposal.kind}", expected "rule_patch"`,
        approvals: 0,
        totalBallots: 0,
        quorum,
        requiredApprovals,
      };
    }

    if (proposal.status !== "passed") {
      return {
        verified: false,
        reason: `Proposal "${proposalId}" has status "${proposal.status}", expected "passed"`,
        approvals: 0,
        totalBallots: 0,
        quorum,
        requiredApprovals,
      };
    }

    const ballots = await this.store.ballots.listByProposal(proposalId);
    const seenVoters = new Set<string>();
    const seenApprovalOwners = new Set<string>();
    let approvals = 0;

    for (const ballot of ballots) {
      if (seenVoters.has(ballot.voterDid)) continue;
      seenVoters.add(ballot.voterDid);
      if (ballot.choice === "approve") {
        // Guard against Sybil ballots sharing one humanOwner when principal metadata is present
        if (ballot.humanOwner) {
          if (seenApprovalOwners.has(ballot.humanOwner)) continue;
          seenApprovalOwners.add(ballot.humanOwner);
        }
        approvals += 1;
      }
    }

    const totalBallots = seenVoters.size;
    const effectiveQuorum = Math.max(quorum, proposal.quorum);
    const effectiveRequired = Math.max(
      requiredApprovals,
      proposal.threshold >= 1
        ? Math.ceil(proposal.threshold)
        : Math.ceil(effectiveQuorum * proposal.threshold)
    );

    if (totalBallots < effectiveQuorum) {
      return {
        verified: false,
        reason: `Proposal "${proposalId}" did not reach quorum (${totalBallots}/${effectiveQuorum})`,
        approvals,
        totalBallots,
        quorum: effectiveQuorum,
        requiredApprovals: effectiveRequired,
      };
    }

    if (approvals < effectiveRequired) {
      return {
        verified: false,
        reason: `Proposal "${proposalId}" did not reach supermajority (${approvals}/${effectiveRequired})`,
        approvals,
        totalBallots,
        quorum: effectiveQuorum,
        requiredApprovals: effectiveRequired,
      };
    }

    return {
      verified: true,
      reason: `Verified supermajority rule patch "${proposalId}" (${approvals}/${totalBallots})`,
      approvals,
      totalBallots,
      quorum: effectiveQuorum,
      requiredApprovals: effectiveRequired,
    };
  }

  /**
   * Enforce read-only constitution protection at the tool layer.
   * Worker agents cannot mutate IDENTITY, SOUL, schedules, or policy manifests;
   * only verified `human_owner` principals or passed supermajority `rule_patch`
   * proposals may mutate them.
   */
  async evaluateConstitutionWrite(request: ConstitutionWriteRequest): Promise<PolicyDecision> {
    const isProtected = isConstitutionPath(
      request.targetPath,
      this.policy.constitution.immutableFiles
    );

    if (!isProtected) {
      return this.emitDecision({
        allowed: true,
        outcome: "allow",
        rule: "constitution_immutable",
        reason: `Target "${request.targetPath}" is not an immutable constitution resource`,
        actorDid: request.actorDid,
        orgId: request.orgId,
        metadata: { targetPath: request.targetPath },
      });
    }

    const allowedMutators = this.policy.constitution.allowedMutators;

    // 1. Authorized human owner
    if (
      request.principalType === "human_owner" &&
      allowedMutators.includes("human_owner")
    ) {
      const ownerVerified = await this.isVerifiedHumanOwner(request.actorDid, request.orgId);
      if (ownerVerified) {
        return this.emitDecision({
          allowed: true,
          outcome: "allow",
          rule: "constitution_immutable",
          reason: `Human owner "${request.actorDid}" authorized to mutate "${request.targetPath}"`,
          actorDid: request.actorDid,
          orgId: request.orgId,
          metadata: { targetPath: request.targetPath, mutator: "human_owner" },
        });
      }
    }

    // 2. Verified supermajority rule patch proposal
    if (
      request.rulePatchProposalId &&
      allowedMutators.includes("rule_patch_supermajority")
    ) {
      const verification = await this.verifyRulePatchSupermajority(request.rulePatchProposalId);
      if (verification.verified) {
        return this.emitDecision({
          allowed: true,
          outcome: "allow",
          rule: "constitution_immutable",
          reason: `Supermajority rule patch "${request.rulePatchProposalId}" authorized mutation of "${request.targetPath}"`,
          actorDid: request.actorDid,
          orgId: request.orgId,
          metadata: {
            targetPath: request.targetPath,
            mutator: "rule_patch_supermajority",
            proposalId: request.rulePatchProposalId,
            approvals: verification.approvals,
            totalBallots: verification.totalBallots,
          },
        });
      }

      return this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "constitution_immutable",
        reason: `Rejected mutation of immutable constitution "${request.targetPath}": ${verification.reason}`,
        actorDid: request.actorDid,
        orgId: request.orgId,
        metadata: {
          targetPath: request.targetPath,
          proposalId: request.rulePatchProposalId,
        },
      });
    }

    // 3. Reject worker self-modification
    return this.emitDecision({
      allowed: false,
      outcome: "deny",
      rule: "constitution_immutable",
      reason:
        `Immutable constitution violation: "${request.actorDid}" cannot mutate "${request.targetPath}". ` +
        `Only a verified human owner or supermajority rule_patch proposal may modify constitution files.`,
      actorDid: request.actorDid,
      orgId: request.orgId,
      metadata: {
        targetPath: request.targetPath,
        principalType: request.principalType ?? "agent",
      },
    });
  }

  private async isVerifiedHumanOwner(actorDid: string, orgId?: string): Promise<boolean> {
    if (orgId) {
      const org = await this.store.orgs.getById(ensureOrgPrefix(orgId));
      if (org) {
        return org.frontmatter.humanOwner === actorDid;
      }
    }
    const allOrgs = await this.store.orgs.list();
    if (allOrgs.length > 0) {
      if (allOrgs.some((o) => o.frontmatter.humanOwner === actorDid)) {
        return true;
      }
    }
    const allAgents = await this.store.agents.list();
    if (allAgents.some((a) => a.humanOwner === actorDid)) {
      return true;
    }
    // Accept explicit `user:` principal when no org/agent humanOwner registry contradicts it
    return actorDid.startsWith("user:");
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 5. Spawn Authority, Constraints & Lifecycle Enforcement
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Enforce OGP `canSpawnKinds`, `maxChildren`, `maxDepth`, and tier monotonicity
   * using `@agent-workspace/utils` `canSpawnChild()`.
   */
  async evaluateSpawnOrg(request: SpawnOrgRequest): Promise<PolicyDecision> {
    const statusCheck = await this.checkAgentActive(request.actorDid);
    if (!statusCheck.allowed) return statusCheck;

    const allOrgs = await this.store.orgs.list();
    const tree = buildOrgTree(allOrgs.map((o) => o.frontmatter));
    const parentId = ensureOrgPrefix(request.parentOrgId);
    const check = canSpawnChild(tree, parentId, request.childKind);

    if (!check.allowed) {
      return this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "spawn_authority",
        reason: check.reasons.join("; "),
        actorDid: request.actorDid,
        orgId: parentId,
        metadata: { childKind: request.childKind, reasons: check.reasons },
      });
    }

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "spawn_authority",
      reason: `Authorized spawning "${request.childKind}" under "${parentId}"`,
      actorDid: request.actorDid,
      orgId: parentId,
      metadata: { childKind: request.childKind },
    });
  }

  /**
   * Enforce agent instantiation bounds: `policy.spawn.maxAgents`, OGP `canRecruitMember`,
   * `policy.lifecycle.birthRequires`, and `"agent-instantiation"` HitL approval if configured.
   */
  async evaluateSpawnAgent(request: SpawnAgentRequest): Promise<PolicyDecision> {
    const statusCheck = await this.checkAgentActive(request.actorDid);
    if (!statusCheck.allowed) return statusCheck;

    // 1. Population cap (ManifestoConfig.constraints.maxAgents)
    const agents = await this.store.agents.list(
      request.societyId ? { societyId: request.societyId } : undefined
    );
    const activeCount = agents.filter((a) => a.status !== "retired").length;
    if (activeCount >= this.policy.spawn.maxAgents) {
      return this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "spawn_max_agents",
        reason: `Agent population cap reached (${activeCount}/${this.policy.spawn.maxAgents})`,
        actorDid: request.actorDid,
        orgId: request.targetOrgId,
        metadata: { activeCount, maxAgents: this.policy.spawn.maxAgents },
      });
    }

    // 2. OGP recruit authority when spawning into a specific org unit
    if (request.targetOrgId) {
      const allOrgs = await this.store.orgs.list();
      const tree = buildOrgTree(allOrgs.map((o) => o.frontmatter));
      const orgId = ensureOrgPrefix(request.targetOrgId);
      const recruitCheck = canRecruitMember(tree, orgId);
      if (!recruitCheck.allowed) {
        return this.emitDecision({
          allowed: false,
          outcome: "deny",
          rule: "spawn_authority",
          reason: recruitCheck.reasons.join("; "),
          actorDid: request.actorDid,
          orgId,
          metadata: { reasons: recruitCheck.reasons },
        });
      }
    }

    // 3. Birth requirements (ManifestoConfig.lifecycle.birthRequires)
    if (this.policy.lifecycle.birthRequires.length > 0) {
      const satisfied = new Set(request.satisfiedBirthRequirements ?? []);
      const missing = this.policy.lifecycle.birthRequires.filter((req) => !satisfied.has(req));
      if (missing.length > 0) {
        return this.emitDecision({
          allowed: false,
          outcome: "deny",
          rule: "spawn_birth_requirements",
          reason: `Missing required birth preconditions: ${missing.join(", ")}`,
          actorDid: request.actorDid,
          orgId: request.targetOrgId,
          metadata: { missing },
        });
      }
    }

    // 4. Optional HitL gate when "agent-instantiation" requires human approval
    if (
      this.policy.approvals.requireApprovalForCapabilities.includes("agent-instantiation")
    ) {
      return this.evaluateActionApproval({
        actorDid: request.actorDid,
        orgId: request.targetOrgId,
        toolName: "agent_instantiate",
        toolArgs: {
          ...(request.targetOrgId ? { targetOrgId: request.targetOrgId } : {}),
          ...(request.societyId ? { societyId: request.societyId } : {}),
        },
        capability: "agent-instantiation",
        irreversible: false,
        approvalId: request.approvalId,
      });
    }

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "spawn_max_agents",
      reason: `Agent spawn authorized (${activeCount + 1}/${this.policy.spawn.maxAgents})`,
      actorDid: request.actorDid,
      orgId: request.targetOrgId,
      metadata: { activeCount, maxAgents: this.policy.spawn.maxAgents },
    });
  }

  /**
   * Enforce `policy.spawn.maxConcurrentTasks` (formerly no-op `ManifestoConfig.constraints.maxConcurrentTasks`).
   */
  async evaluateConcurrency(params: {
    actorDid: string;
    currentActiveTasks: number;
    requestedTasks?: number;
  }): Promise<PolicyDecision> {
    const requested = params.requestedTasks ?? 1;
    const projected = params.currentActiveTasks + requested;
    if (projected > this.policy.spawn.maxConcurrentTasks) {
      return this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "concurrency_limit",
        reason: `Concurrent task limit exceeded (${projected}/${this.policy.spawn.maxConcurrentTasks})`,
        actorDid: params.actorDid,
        metadata: {
          currentActiveTasks: params.currentActiveTasks,
          requestedTasks: requested,
          maxConcurrentTasks: this.policy.spawn.maxConcurrentTasks,
        },
      });
    }

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "concurrency_limit",
      reason: `Concurrency within limit (${projected}/${this.policy.spawn.maxConcurrentTasks})`,
      actorDid: params.actorDid,
    });
  }

  /**
   * Enforce `policy.spawn.trustBudget` (formerly no-op `ManifestoConfig.constraints.trustBudget`).
   */
  async evaluateTrustBudget(params: {
    actorDid: string;
    allocatedTrust: number;
    requestedTrust: number;
  }): Promise<PolicyDecision> {
    const limit = this.policy.spawn.trustBudget;
    if (limit === undefined) {
      return this.emitDecision({
        allowed: true,
        outcome: "allow",
        rule: "trust_budget",
        reason: "No trustBudget limit configured",
        actorDid: params.actorDid,
      });
    }

    const projected = params.allocatedTrust + params.requestedTrust;
    if (projected > limit) {
      return this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "trust_budget",
        reason: `Trust budget exceeded (${projected.toFixed(2)}/${limit})`,
        actorDid: params.actorDid,
        metadata: {
          allocatedTrust: params.allocatedTrust,
          requestedTrust: params.requestedTrust,
          trustBudget: limit,
        },
      });
    }

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "trust_budget",
      reason: `Trust budget within limit (${projected.toFixed(2)}/${limit})`,
      actorDid: params.actorDid,
    });
  }

  /**
   * Evaluate all configured `lifecycle.deathTriggers` for an agent against its
   * reputation, consecutive low reliability scores, policy violation counts, and
   * inactivity duration. Suspends, quarantines, or retires agents when bounds breach.
   */
  async evaluateLifecycle(request: LifecycleEvaluationRequest): Promise<PolicyDecision> {
    const now = this.now();
    const agent = await this.store.agents.get(request.agentId);
    const actorDid = agent?.did ?? request.reputation?.agentDid ?? `did:awp:${request.agentId}`;

    if (this.policy.lifecycle.deathTriggers.length === 0) {
      return this.emitDecision({
        allowed: true,
        outcome: "allow",
        rule: "lifecycle_death_trigger",
        reason: "No lifecycle deathTriggers configured",
        actorDid,
        orgId: agent?.orgId,
      });
    }

    // Resolve reputation profile from store if not passed explicitly
    const repRecord =
      (await this.store.reputation.get(request.agentId)) ??
      (await this.store.reputation.getByDid(actorDid));

    const getDimensionScore = (dimension: string): number | undefined => {
      if (request.reputation?.dimensions[dimension]) {
        return request.reputation.dimensions[dimension].score;
      }
      const dim = repRecord?.frontmatter.dimensions?.[dimension];
      return dim ? computeDecayedScore(dim, now) : undefined;
    };

    const overallReputation = (): number | undefined => {
      if (request.reputation) return request.reputation.overallScore;
      const dims = Object.values(repRecord?.frontmatter.dimensions ?? {});
      if (dims.length === 0) return undefined;
      return dims.reduce((sum, d) => sum + computeDecayedScore(d, now), 0) / dims.length;
    };

    const resolveViolationCount = async (): Promise<number> => {
      if (request.violationCount !== undefined) return request.violationCount;
      const events = await this.store.events.list({ actorDid });
      return events.filter(
        (ev) =>
          ev.type === "POLICY_VIOLATION" ||
          (ev.type === "policy_decision" &&
            (ev.payload.allowed === false ||
              ev.payload.advisoryOverride === true ||
              ev.payload.rule === "anti_pattern"))
      ).length;
    };

    const resolveConsecutiveLowReliability = (threshold: number): number => {
      if (request.consecutiveLowReliability !== undefined) {
        return request.consecutiveLowReliability;
      }
      const signals = (repRecord?.frontmatter.signals ?? []).filter(
        (s) => s.dimension === "reliability"
      );
      let count = 0;
      for (let i = signals.length - 1; i >= 0; i--) {
        if (signals[i].score < threshold) count += 1;
        else break;
      }
      return count;
    };

    const resolveInactivityDays = (): number => {
      if (request.inactivityDays !== undefined) return request.inactivityDays;
      const lastIso =
        repRecord?.frontmatter.lastUpdated ?? agent?.updatedAt ?? agent?.createdAt;
      if (!lastIso) return 0;
      return Math.max(0, (now.getTime() - new Date(lastIso).getTime()) / 86_400_000);
    };

    for (const rule of this.policy.lifecycle.deathTriggers) {
      const parsed = parseDeathTriggerCondition(rule);
      if (!parsed) continue;

      let triggered = false;
      let actualValue = 0;

      switch (parsed.metric) {
        case "reputation": {
          const score = overallReputation();
          if (score !== undefined) {
            actualValue = score;
            triggered = evaluateComparison(score, parsed.operator, parsed.threshold);
          }
          break;
        }
        case "reliability":
        case "epistemic-hygiene":
        case "coordination": {
          const score = getDimensionScore(parsed.metric);
          if (score !== undefined) {
            actualValue = score;
            triggered = evaluateComparison(score, parsed.operator, parsed.threshold);
          }
          break;
        }
        case "consecutive_low_reliability": {
          const requiredConsec = parsed.consecutiveCount ?? 3;
          const consec = resolveConsecutiveLowReliability(parsed.threshold);
          actualValue = consec;
          const relScore = getDimensionScore("reliability");
          // Fire if consecutive signals under threshold reached count, or if caller supplied count and score breaches
          triggered =
            consec >= requiredConsec &&
            (relScore === undefined ||
              evaluateComparison(relScore, parsed.operator, parsed.threshold) ||
              request.consecutiveLowReliability !== undefined);
          break;
        }
        case "violations": {
          actualValue = await resolveViolationCount();
          triggered = evaluateComparison(actualValue, parsed.operator, parsed.threshold);
          break;
        }
        case "inactivity_days": {
          actualValue = resolveInactivityDays();
          triggered = evaluateComparison(actualValue, parsed.operator, parsed.threshold);
          break;
        }
      }

      if (triggered) {
        const mapped = mapDeathActionToStatus(rule.action);
        const reason =
          `Lifecycle death trigger "${rule.condition}" fired for "${request.agentId}" ` +
          `(${parsed.metric}=${actualValue.toFixed(2)}) -> ${mapped.status}`;

        if (agent && this.mode === "enforced") {
          await this.store.agents.updateStatus(agent.id, mapped.status, reason);
        }

        await this.store.events.append({
          type: "AGENT_LIFECYCLE_TRIGGERED",
          actorDid,
          timestamp: now.toISOString(),
          payload: {
            agentId: request.agentId,
            condition: rule.condition,
            action: rule.action,
            newStatus: mapped.status,
            metric: parsed.metric,
            actualValue,
            threshold: parsed.threshold,
            mode: this.mode,
            advisory: this.mode === "advisory",
          },
        });

        return this.emitDecision({
          allowed: false,
          outcome: mapped.outcome,
          rule: "lifecycle_death_trigger",
          reason,
          actorDid,
          orgId: agent?.orgId,
          metadata: {
            agentId: request.agentId,
            condition: rule.condition,
            action: rule.action,
            newStatus: mapped.status,
            metric: parsed.metric,
            actualValue,
          },
        });
      }
    }

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "lifecycle_death_trigger",
      reason: `Agent "${request.agentId}" satisfies all lifecycle bounds`,
      actorDid,
      orgId: agent?.orgId,
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 6. Action-Level HitL Approval Queue
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Intercept `irreversible` capabilities and high-blast-radius actions purely
   * from parsed `toolArgs` (never agent-written summaries). Persists a pending
   * `ApprovalRecord`, resolves routing via OGP `resolveEscalationPath()`, and
   * pauses execution until decided.
   */
  async evaluateActionApproval(request: ActionApprovalRequest): Promise<PolicyDecision> {
    return this.checkActionApproval(request, true);
  }

  /**
   * `evaluateActionApproval` with the consumption of an approved request made
   * optional, so `authorizeToolCall` can run its remaining checks first.
   */
  private async checkActionApproval(
    request: ActionApprovalRequest,
    consume: boolean
  ): Promise<PolicyDecision> {
    const statusCheck = await this.checkAgentActive(request.actorDid);
    if (!statusCheck.allowed) return statusCheck;

    const capability = request.capability ?? request.toolName;
    const allOrgs = await this.store.orgs.list();
    const tree = buildOrgTree(allOrgs.map((o) => o.frontmatter));

    let orgId = request.orgId ? ensureOrgPrefix(request.orgId) : undefined;
    if (!orgId) {
      const resolvedSlug = await this.resolveAgentOrgSlug(request.actorDid);
      if (resolvedSlug) orgId = ensureOrgPrefix(resolvedSlug);
    }

    // Resolve OGP capability & escalation metadata
    const orgNode = orgId ? tree.byId.get(orgId) : undefined;
    const capCheck =
      orgId && orgNode
        ? isCapabilityAllowed(tree, orgId, capability)
        : { granted: false, requiresApproval: false, irreversible: false, source: null };

    const effectiveCapabilities = orgId && orgNode ? resolveCapabilities(tree, orgId).effective : [];
    const matchedCap = effectiveCapabilities.find((c) => c.name === capability);

    if (
      request.requireExplicitCapabilityGrant &&
      orgNode &&
      effectiveCapabilities.length > 0 &&
      !capCheck.granted
    ) {
      return this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "capability_denied",
        reason: `Capability "${capability}" is not granted to org "${orgId}"`,
        actorDid: request.actorDid,
        orgId,
        metadata: { toolName: request.toolName, capability },
      });
    }

    const irreversible = Boolean(request.irreversible || capCheck.irreversible);
    const reasons: string[] = [];
    if (request.reviewReason !== undefined) reasons.push(request.reviewReason || "Review requested");

    if (
      irreversible &&
      (this.policy.approvals.autoEscalateIrreversible ||
        orgNode?.escalation?.autoEscalateIrreversible !== false)
    ) {
      reasons.push(`Capability "${capability}" is irreversible`);
    }

    if (capCheck.requiresApproval) {
      reasons.push(`OGP capability "${capability}" requires human approval`);
    }

    if (this.policy.approvals.requireApprovalForCapabilities.includes(capability)) {
      reasons.push(`Policy requires human approval for capability "${capability}"`);
    }

    if (this.policy.approvals.highBlastRadiusTools.includes(request.toolName)) {
      reasons.push(`Tool "${request.toolName}" is classified as high blast radius`);
    }

    for (const argRule of this.policy.approvals.highBlastRadiusArgRules ?? []) {
      if (matchesArgRule(argRule, request.toolName, request.toolArgs)) {
        reasons.push(
          argRule.reason ??
            `Parsed argument "${argRule.argPath}" on tool "${request.toolName}" tripped high-blast-radius rule`
        );
      }
    }

    const effectiveConfidenceThreshold =
      orgNode?.escalation?.confidenceThreshold ?? this.policy.approvals.escalationThreshold;
    if (
      request.confidence !== undefined &&
      request.confidence < effectiveConfidenceThreshold
    ) {
      reasons.push(
        `Action confidence (${request.confidence}) is below escalation threshold (${effectiveConfidenceThreshold})`
      );
    }

    // authorizeToolCall records the allow decision itself, once the call has passed every check
    const allow = consume ? this.emitDecision.bind(this) : this.unrecordedDecision.bind(this);

    // No HitL gate triggered -> allow immediately
    if (reasons.length === 0) {
      return allow({
        allowed: true,
        outcome: "allow",
        rule: "capability_approval",
        reason: `Action "${request.toolName}" (${capability}) does not require HitL approval`,
        actorDid: request.actorDid,
        orgId,
        metadata: { toolName: request.toolName, capability },
      });
    }

    // Verify existing approvalId when resuming a paused action
    const canonicalRequestedArgs = canonicalJson(request.toolArgs);
    if (request.approvalId) {
      const existing = await this.store.approvals.get(request.approvalId);
      if (!existing) {
        return this.emitDecision({
          allowed: false,
          outcome: "deny",
          rule: "capability_approval",
          reason: `Approval record "${request.approvalId}" not found`,
          actorDid: request.actorDid,
          orgId,
          metadata: { approvalId: request.approvalId, toolName: request.toolName },
        });
      }

      // Bind approval strictly to actor, tool, exact parsed tool arguments, and the
      // org, capability and irreversibility it was requested for
      if (
        existing.actorDid !== request.actorDid ||
        existing.toolName !== request.toolName ||
        canonicalJson(existing.toolArgs) !== canonicalRequestedArgs ||
        existing.orgId !== orgId ||
        existing.capability !== capability ||
        existing.irreversible !== irreversible
      ) {
        return this.emitDecision({
          allowed: false,
          outcome: "deny",
          rule: "capability_approval",
          reason:
            `Approval "${existing.id}" does not match actor, tool, parsed arguments, org, ` +
            `capability or irreversibility — refusing mismatched execution`,
          actorDid: request.actorDid,
          orgId,
          approval: existing,
          metadata: { approvalId: existing.id, toolName: request.toolName },
        });
      }

      const nowMs = this.now().getTime();
      const isExpired =
        existing.status === "expired" || isPastExpiry(existing.expiresAt, nowMs);

      if (isExpired) {
        return this.emitDecision({
          allowed: false,
          outcome: "deny",
          rule: "capability_approval",
          reason: `Approval "${existing.id}" has expired`,
          actorDid: request.actorDid,
          orgId,
          approval: existing,
        });
      }

      if (existing.status === "approved") {
        // An approval authorizes exactly one execution: consume it atomically.
        // Advisory mode never writes approval records, so it leaves them unconsumed.
        const consumed =
          consume && this.mode === "enforced"
            ? await this.consumeApproval(existing, request.actorDid)
            : existing;
        if (consumed) {
          return allow({
            allowed: true,
            outcome: "allow",
            rule: "capability_approval",
            reason: `Action "${request.toolName}" approved via "${existing.id}" by ${existing.decisionBy ?? "approver"}`,
            actorDid: request.actorDid,
            orgId,
            approval: consumed,
            metadata: { approvalId: existing.id, decisionBy: existing.decisionBy },
          });
        }
        // A concurrent identical call consumed it first: fall through to a new request.
      }

      if (existing.status === "denied") {
        return this.emitDecision({
          allowed: false,
          outcome: "deny",
          rule: "capability_approval",
          reason: `Action "${request.toolName}" denied via "${existing.id}"${
            existing.decisionNote ? `: ${existing.decisionNote}` : ""
          }`,
          actorDid: request.actorDid,
          orgId,
          approval: existing,
        });
      }

      if (existing.status === "pending") {
        const steps = orgId && orgNode ? resolveEscalationPath(tree, orgId) : [];
        return this.emitDecision({
          allowed: false,
          outcome: "require_approval",
          rule: "capability_approval",
          reason: `Approval "${existing.id}" is still pending decision from ${existing.approver}`,
          actorDid: request.actorDid,
          orgId,
          approval: existing,
          escalationPath: steps,
        });
      }
      // Already consumed: it behaves as no approval, so a new request is created below.
    }

    // Create a new pending HitL approval routed via OGP resolveEscalationPath()
    const steps = orgId && orgNode ? resolveEscalationPath(tree, orgId) : [];
    const escalationTargets = steps
      .map((s) => s.escalateTo ?? s.humanOwner)
      .filter(isPrincipal);
    const resolvedApprover =
      matchedCap?.approver ??
      (orgId && orgNode ? resolveApprover(tree, orgId) : undefined) ??
      "user:owner";
    const now = this.now();
    const expiresAt = this.policy.approvals.approvalTtlMs
      ? new Date(now.getTime() + this.policy.approvals.approvalTtlMs).toISOString()
      : undefined;

    const approval: ApprovalRecord = {
      id: `approval:${randomUUID()}`,
      status: "pending",
      actorDid: request.actorDid,
      ...(orgId ? { orgId } : {}),
      capability,
      toolName: request.toolName,
      toolArgs: JSON.parse(canonicalRequestedArgs) as Record<string, unknown>,
      irreversible,
      approver: resolvedApprover,
      escalationPath: escalationTargets.length > 0 ? escalationTargets : [resolvedApprover],
      reason: reasons.join("; "),
      createdAt: now.toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
    };

    // One pending request per call: the same call made again while a request for it is
    // open (calls that lost the race for an approval, an agent retrying) waits on that one.
    // Looked up and created in one write transaction (serialized on SQLite and, through
    // its advisory lock, on PostgreSQL), so concurrent calls open one request.
    const open = await this.withWriteTransaction(async (tx) => {
      if (this.mode === "enforced") {
        const pending = await tx.approvals.list({ status: "pending", actorDid: request.actorDid });
        // The same call in the same context, routed to the same people
        const match = pending.find(
          (a) =>
            a.toolName === approval.toolName &&
            canonicalJson(a.toolArgs) === canonicalRequestedArgs &&
            a.orgId === approval.orgId &&
            a.capability === approval.capability &&
            a.irreversible === approval.irreversible &&
            a.approver === approval.approver &&
            canonicalJson(a.escalationPath) === canonicalJson(approval.escalationPath) &&
            (a.expiresAt === undefined || new Date(a.expiresAt).getTime() > now.getTime())
        );
        if (match) return match;
        await tx.approvals.create(approval);
      }

      await tx.events.append({
        type: "APPROVAL_REQUESTED",
        actorDid: request.actorDid,
        timestamp: now.toISOString(),
        payload: {
          approvalId: approval.id,
          toolName: approval.toolName,
          capability: approval.capability,
          irreversible: approval.irreversible,
          approver: approval.approver,
          escalationPath: approval.escalationPath,
          reason: approval.reason,
          mode: this.mode,
          advisory: this.mode === "advisory",
        },
      });
      return null;
    });

    if (open) {
      return this.emitDecision({
        allowed: false,
        outcome: "require_approval",
        rule: "capability_approval",
        reason: `Approval "${open.id}" is still pending decision from ${open.approver}`,
        actorDid: request.actorDid,
        orgId,
        approval: open,
        escalationPath: steps,
      });
    }

    return this.emitDecision({
      allowed: false,
      outcome: "require_approval",
      rule: "capability_approval",
      reason: `${reasons.join("; ")} — routed to ${approval.approver} (approval ${approval.id})`,
      actorDid: request.actorDid,
      orgId,
      approval,
      escalationPath: steps,
      metadata: {
        toolName: request.toolName,
        capability,
        approver: approval.approver,
      },
    });
  }

  /**
   * Mark an approved request consumed and append `APPROVAL_CONSUMED` in one
   * transaction, so an approval is never spent without its log entry. Returns
   * `null` when another call consumed it first.
   */
  private async consumeApproval(
    approval: ApprovalRecord,
    actorDid: string,
    store: SocietyStore = this.store
  ): Promise<ApprovalRecord | null> {
    const consumedAt = this.now().toISOString();
    return store.withTransaction(async (tx) => {
      const consumed = await tx.approvals.consume(approval.id, { consumedBy: actorDid, consumedAt });
      if (consumed) {
        await tx.events.append({
          type: "APPROVAL_CONSUMED",
          actorDid,
          timestamp: consumedAt,
          payload: {
            approvalId: consumed.id,
            toolName: consumed.toolName,
            capability: consumed.capability,
            ...(consumed.decisionBy ? { decisionBy: consumed.decisionBy } : {}),
          },
        });
      }
      return consumed;
    });
  }

  /**
   * Record a human approver's decision on a pending HitL approval and append
   * `APPROVAL_DECIDED` to the hash-chained EventLog. Only the request's
   * designated approver or a member of its escalation path may decide, and
   * never the requesting agent; a refused decision appends
   * `APPROVAL_DECISION_REJECTED` and throws. A pending request at or past its
   * `expiresAt`, or whose `expiresAt` is not a valid date, can no longer be decided: that throws
   * `ApprovalExpiredError` and writes nothing.
   */
  async decideApproval(
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<ApprovalRecord | null> {
    const decisionBy = typeof decision.decisionBy === "string" ? decision.decisionBy.trim() : "";
    if (!decisionBy) {
      throw new ApprovalDecisionError(
        `Decision on approval "${approvalId}" rejected: decisionBy must be a non-empty string`
      );
    }
    const existing = await this.store.approvals.get(approvalId);
    if (!existing) return null;
    const designated = [
      ...new Set(
        [existing.approver, ...(existing.escalationPath ?? [])]
          .filter(isPrincipal)
          .map((p) => p.trim())
      ),
    ];
    const refusal =
      decisionBy === existing.actorDid.trim()
        ? "the requester cannot decide its own request"
        : !designated.includes(decisionBy)
          ? `not a designated approver (${designated.join(", ")})`
          : null;
    if (refusal) {
      await this.store.events.append({
        type: "APPROVAL_DECISION_REJECTED",
        actorDid: decisionBy,
        timestamp: this.now().toISOString(),
        payload: {
          approvalId: existing.id,
          status: decision.status,
          actorDid: existing.actorDid,
          toolName: existing.toolName,
          capability: existing.capability,
          reason: refusal,
          ...(decision.decidedVia ? { decidedVia: decision.decidedVia } : {}),
        },
      });
      throw new ApprovalDecisionError(
        `Decision on approval "${existing.id}" by ${decisionBy} rejected: ${refusal}`
      );
    }

    if (
      existing.status === "pending" &&
      existing.expiresAt !== undefined &&
      isPastExpiry(existing.expiresAt, this.now().getTime())
    ) {
      throw new ApprovalExpiredError(existing.id, existing.expiresAt);
    }

    const decided = await this.store.approvals.decide(approvalId, {
      ...decision,
      decisionBy,
      decidedAt: decision.decidedAt ?? this.now().toISOString(),
    });
    if (decided) {
      await this.store.events.append({
        type: "APPROVAL_DECIDED",
        actorDid: decisionBy,
        timestamp: decided.decidedAt ?? this.now().toISOString(),
        payload: {
          approvalId: decided.id,
          status: decided.status,
          actorDid: decided.actorDid,
          toolName: decided.toolName,
          capability: decided.capability,
          ...(decision.decisionNote ? { decisionNote: decision.decisionNote } : {}),
          ...(decision.decidedVia ? { decidedVia: decision.decidedVia } : {}),
        },
      });
    }
    return decided;
  }

  /**
   * Unified tool-layer gate invoked before executing any agent tool call.
   * Evaluates in deterministic order:
   * 1. Agent active status
   * 2. Immutable constitution protection (when `targetPath` is specified)
   * 3. Directory query rate limit (when `isDirectoryQuery` is true)
   * 4. Action-level HitL approval (from parsed `toolArgs`)
   * 5. Atomic `toolCalls: 1` nested OGP budget debit
   */
  async authorizeToolCall(request: ToolAuthorizationRequest): Promise<PolicyDecision> {
    const statusCheck = await this.checkAgentActive(request.actorDid);
    if (!statusCheck.allowed) return statusCheck;

    const orgId =
      request.orgId ??
      (request.orgSlug ? ensureOrgPrefix(request.orgSlug) : undefined);

    if (request.targetPath) {
      const constitutionCheck = await this.evaluateConstitutionWrite({
        actorDid: request.actorDid,
        targetPath: request.targetPath,
        principalType: request.principalType,
        orgId,
        rulePatchProposalId: request.rulePatchProposalId,
      });
      if (!constitutionCheck.allowed) return constitutionCheck;
    }

    if (request.isDirectoryQuery) {
      const dirCheck = await this.evaluateDirectoryQuery({
        actorDid: request.actorDid,
        orgId,
        query: canonicalJson(request.toolArgs),
      });
      if (!dirCheck.allowed) return dirCheck;
    }

    const approvalRequest: ActionApprovalRequest = {
      actorDid: request.actorDid,
      orgId,
      toolName: request.toolName,
      toolArgs: request.toolArgs,
      capability: request.capability,
      irreversible: request.irreversible,
      confidence: request.confidence,
      approvalId: request.approvalId,
    };
    // The approval is only checked here. It is consumed as the last step, so a
    // budget refusal does not spend it on a call that never runs.
    const approvalCheck = await this.checkActionApproval(approvalRequest, false);
    if (!approvalCheck.allowed) return approvalCheck;

    let decision = approvalCheck;
    const orgSlug = await this.resolveAgentOrgSlug(request.actorDid, request.orgSlug ?? orgId);
    const charged = orgSlug && (await this.store.orgs.get(orgSlug)) ? orgSlug : undefined;
    const debitRequest = (slug: string): BudgetDebitRequest => ({
      actorDid: request.actorDid,
      orgSlug: slug,
      delta: { toolCalls: 1 },
      action: "tool_call",
      toolName: request.toolName,
    });

    const approved = approvalCheck.approval;
    let approval = approved;
    if (this.mode === "enforced" && approved?.status === "approved") {
      // Whether the approval can still be used, the debit, and the consumption are one
      // write transaction: a call that loses the race for the approval is not charged
      // and is not told the budget is exhausted, and a budget refusal keeps the approval.
      const settled = await this.withWriteTransaction(async (tx) => {
        if ((await tx.approvals.get(approved.id))?.status !== "approved") {
          return { consumed: null };
        }
        let debit: BudgetDebitResult | undefined;
        if (charged) {
          debit = await tx.orgs.debitBudget(stripOrgPrefix(charged), { toolCalls: 1 }, { enforce: true });
          if (debit.exceededOrgs.length > 0) return { debit, consumed: null };
        }
        return { debit, consumed: await this.consumeApproval(approved, request.actorDid, tx) };
      });
      if (charged && settled.debit) {
        decision = await this.recordDebit(debitRequest(charged), settled.debit);
        if (!decision.allowed) return decision;
      }
      // A concurrent identical call consumed it first: this call waits for a new request
      if (!settled.consumed) return this.checkActionApproval(approvalRequest, true);
      approval = settled.consumed;
    } else if (charged) {
      decision = await this.debitBudget(debitRequest(charged));
      if (!decision.allowed) return decision;
    }

    // An allow of the approval check is recorded only now that the call runs
    let recorded = approvalCheck;
    if (approvalCheck.eventSeq === undefined) {
      const { mode: _mode, advisoryOverride: _override, ...params } = approvalCheck;
      recorded = await this.emitDecision({ ...params, approval });
    } else if (approval !== approved) {
      recorded.approval = approval;
    }
    return decision === approvalCheck ? recorded : decision;
  }

  /** A write transaction that excludes other writers from its first read on. */
  private withWriteTransaction<T>(fn: (tx: SocietyStore) => Promise<T>): Promise<T> {
    return this.store.withWriteTransaction
      ? this.store.withWriteTransaction(fn)
      : this.store.withTransaction(fn);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 7. Anti-Pattern Consumption & Phase 3 Jury Hooks
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Consume anti-pattern detections inside the PolicyEngine: records each
   * detection as a `policy_decision` event, escalates configured patterns to
   * policy violations, and checks anomaly thresholds.
   */
  async evaluateAntiPatterns(
    detections: AntiPatternDetection[]
  ): Promise<PolicyDecision[]> {
    const decisions: PolicyDecision[] = [];

    for (const detection of detections) {
      const agent = await this.store.agents.get(detection.agentId);
      const actorDid = agent?.did ?? `did:awp:${detection.agentId}`;
      const matchingRule = this.policy.antiPatterns.find((r) => r.id === detection.patternId);
      const escalate = matchingRule?.escalateToPolicyViolation !== false;

      const decision = await this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "anti_pattern",
        reason: `Anti-pattern "${detection.patternId}" detected for "${detection.agentId}": ${detection.evidence}`,
        actorDid,
        orgId: agent?.orgId,
        metadata: {
          patternId: detection.patternId,
          agentId: detection.agentId,
          penalty: detection.penalty,
          evidence: detection.evidence,
        },
      });
      decisions.push(decision);

      if (escalate) {
        await this.recordAnomalyFailure({
          actorDid,
          orgId: agent?.orgId,
          reason: `Anti-pattern ${detection.patternId}: ${detection.evidence}`,
          metadata: { patternId: detection.patternId, penalty: detection.penalty },
        });
      }
    }

    return decisions;
  }

  /**
   * Phase 3 collective-decision hook: enforce evidence-pointer requirement and
   * `policy.jury.maxActiveProposalsPerAgent` (default: 3) before creating a proposal.
   */
  async evaluateProposalCreation(params: {
    actorDid: string;
    kind: ProposalKind;
    scopeOrgId?: string;
    evidenceRefs: string[];
  }): Promise<PolicyDecision> {
    const statusCheck = await this.checkAgentActive(params.actorDid);
    if (!statusCheck.allowed) return statusCheck;

    if (params.evidenceRefs.length === 0) {
      return this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "proposal_creation",
        reason: `Proposal of kind "${params.kind}" requires at least one evidence pointer`,
        actorDid: params.actorDid,
        orgId: params.scopeOrgId,
      });
    }

    const maxActive = this.policy.jury?.maxActiveProposalsPerAgent ?? 3;
    const openProposals = await this.store.proposals.list({
      status: "open",
      proposerDid: params.actorDid,
    });

    if (openProposals.length >= maxActive) {
      return this.emitDecision({
        allowed: false,
        outcome: "deny",
        rule: "proposal_creation",
        reason: `Proposer "${params.actorDid}" reached maxActiveProposalsPerAgent (${openProposals.length}/${maxActive})`,
        actorDid: params.actorDid,
        orgId: params.scopeOrgId,
        metadata: { openCount: openProposals.length, maxActive },
      });
    }

    return this.emitDecision({
      allowed: true,
      outcome: "allow",
      rule: "proposal_creation",
      reason: `Proposal creation authorized (${openProposals.length + 1}/${maxActive} active)`,
      actorDid: params.actorDid,
      orgId: params.scopeOrgId,
    });
  }
}
