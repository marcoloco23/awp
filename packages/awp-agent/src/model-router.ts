/**
 * Policy-driven Tiered Model Router mapping OGP seats and escalations to
 * cheap, mid-tier, frontier, or deterministic-verifier execution paths.
 *
 * Default seat mapping:
 * - `contributor`, `tool` -> `cheap` (90%+ of fleet turns)
 * - `accountable` -> `mid` (team/division leads)
 * - `arbiter` or escalated disputes -> `frontier` (or deterministic verifier when available)
 */

import type {
  GovernancePolicy,
  ModelRoutingPolicy,
  ModelTier,
  ModelTierTarget,
} from "@agent-workspace/core";
import type { AgentSeat } from "@agent-workspace/store";
import {
  DEFAULT_OPENAI_FRONTIER_MODEL,
  DEFAULT_OPENAI_MID_MODEL,
  DEFAULT_OPENAI_MODEL,
  PROVIDERS,
} from "./constants.js";

/**
 * Default per-tier model targets when no overrides are configured.
 */
export const DEFAULT_TIER_TARGETS: Record<ModelTier, ModelTierTarget> = {
  cheap: {
    provider: PROVIDERS.OPENAI,
    model: DEFAULT_OPENAI_MODEL,
  },
  mid: {
    provider: PROVIDERS.OPENAI,
    model: DEFAULT_OPENAI_MID_MODEL,
  },
  frontier: {
    provider: PROVIDERS.OPENAI,
    model: DEFAULT_OPENAI_FRONTIER_MODEL,
  },
};

/**
 * Default OGP seat -> model tier assignment.
 */
export const DEFAULT_SEAT_TIERS: Record<AgentSeat, ModelTier> = {
  contributor: "cheap",
  tool: "cheap",
  accountable: "mid",
  arbiter: "frontier",
};

/**
 * Input context evaluated by `TieredModelRouter.route()`.
 */
export interface RouteRequest {
  /** OGP accountability seat (defaults to `"contributor"`) */
  seat?: AgentSeat;
  /** Optional OGP org ID (`org:<slug>`) or slug for unit-specific overrides */
  orgId?: string;
  /** True when routing an escalated dispute or peer-jury tiebreak */
  escalated?: boolean;
  /** True when an automated deterministic verifier is available for this evaluation */
  hasDeterministicVerifier?: boolean;
  /** Optional explicit tier override */
  forceTier?: ModelTier;
}

/**
 * Resolved routing decision returned by `TieredModelRouter.route()`.
 */
export interface RoutingDecision {
  /** Selected cost/capability tier */
  tier: ModelTier;
  /** Target provider identifier */
  provider: string;
  /** Target model identifier */
  model: string;
  /** Optional OpenAI-compatible endpoint base URL */
  baseURL?: string;
  /** True when execution should use a zero-token deterministic verifier instead of an LLM */
  useDeterministicVerifier: boolean;
  /** Evaluated OGP seat */
  seat: AgentSeat;
  /** True when escalation elevated the routing tier */
  escalated: boolean;
  /** Human-readable rationale for auditability & experiment manifests */
  reason: string;
}

/**
 * Constructor options for `TieredModelRouter`.
 */
export interface TieredModelRouterOptions {
  /** Unified `GovernancePolicy` whose `routing` block configures the router */
  policy?: GovernancePolicy;
  /** Explicit `ModelRoutingPolicy` overrides (takes precedence over `policy.routing`) */
  routing?: ModelRoutingPolicy;
}

/**
 * Policy-configurable tiered model router for heterogeneous AWP agent fleets.
 */
export class TieredModelRouter {
  private readonly tiers: Record<ModelTier, ModelTierTarget>;
  private readonly seatTiers: Record<AgentSeat, ModelTier>;
  private readonly escalationTier: ModelTier;
  private readonly preferDeterministicVerifier: boolean;
  private readonly orgOverrides: Record<string, ModelTier | ModelTierTarget>;

  constructor(options?: TieredModelRouterOptions) {
    const cfg: ModelRoutingPolicy = {
      ...(options?.policy?.routing ?? {}),
      ...(options?.routing ?? {}),
      tiers: {
        ...(options?.policy?.routing?.tiers ?? {}),
        ...(options?.routing?.tiers ?? {}),
      },
      seatTiers: {
        ...(options?.policy?.routing?.seatTiers ?? {}),
        ...(options?.routing?.seatTiers ?? {}),
      },
      orgOverrides: {
        ...(options?.policy?.routing?.orgOverrides ?? {}),
        ...(options?.routing?.orgOverrides ?? {}),
      },
    };

    this.tiers = {
      cheap: { ...DEFAULT_TIER_TARGETS.cheap, ...(cfg.tiers?.cheap ?? {}) },
      mid: { ...DEFAULT_TIER_TARGETS.mid, ...(cfg.tiers?.mid ?? {}) },
      frontier: { ...DEFAULT_TIER_TARGETS.frontier, ...(cfg.tiers?.frontier ?? {}) },
    };

    this.seatTiers = {
      ...DEFAULT_SEAT_TIERS,
      ...(cfg.seatTiers ?? {}),
    };

    this.escalationTier = cfg.escalationTier ?? "frontier";
    this.preferDeterministicVerifier = cfg.preferDeterministicVerifier !== false;
    this.orgOverrides = { ...(cfg.orgOverrides ?? {}) };
  }

  /**
   * Return the configured target for a given `ModelTier`.
   */
  getTierTarget(tier: ModelTier): ModelTierTarget {
    return { ...this.tiers[tier] };
  }

  /**
   * Resolve the model tier, provider, model ID, and verifier preference for a task.
   */
  route(request: RouteRequest = {}): RoutingDecision {
    const seat: AgentSeat = request.seat ?? "contributor";
    const escalated = Boolean(request.escalated);

    // 1. Deterministic verifier shortcut for arbiter evaluations & escalated disputes
    if (
      request.hasDeterministicVerifier &&
      this.preferDeterministicVerifier &&
      (seat === "arbiter" || escalated)
    ) {
      const target = this.tiers[this.escalationTier];
      return {
        tier: this.escalationTier,
        provider: "deterministic-verifier",
        model: "deterministic-verifier",
        ...(target.baseURL ? { baseURL: target.baseURL } : {}),
        useDeterministicVerifier: true,
        seat,
        escalated,
        reason: escalated
          ? "Escalated dispute routed to zero-cost deterministic verifier"
          : `Seat "${seat}" routed to zero-cost deterministic verifier`,
      };
    }

    // 2. Explicit forceTier override
    if (request.forceTier) {
      const target = this.tiers[request.forceTier];
      return {
        tier: request.forceTier,
        provider: target.provider,
        model: target.model,
        ...(target.baseURL ? { baseURL: target.baseURL } : {}),
        useDeterministicVerifier: false,
        seat,
        escalated,
        reason: `Explicit forceTier="${request.forceTier}" override`,
      };
    }

    // 3. Escalated disputes elevate to escalationTier (default: frontier)
    if (escalated) {
      const target = this.tiers[this.escalationTier];
      return {
        tier: this.escalationTier,
        provider: target.provider,
        model: target.model,
        ...(target.baseURL ? { baseURL: target.baseURL } : {}),
        useDeterministicVerifier: false,
        seat,
        escalated: true,
        reason: `Escalated dispute routed to "${this.escalationTier}" tier (${target.provider}/${target.model})`,
      };
    }

    // 4. Optional org-level override (matches `org:<slug>` or `<slug>`)
    if (request.orgId) {
      const stripped = request.orgId.startsWith("org:")
        ? request.orgId.slice("org:".length)
        : request.orgId;
      const orgOverride =
        this.orgOverrides[request.orgId] ??
        this.orgOverrides[`org:${stripped}`] ??
        this.orgOverrides[stripped];

      if (orgOverride) {
        if (typeof orgOverride === "string") {
          const target = this.tiers[orgOverride];
          return {
            tier: orgOverride,
            provider: target.provider,
            model: target.model,
            ...(target.baseURL ? { baseURL: target.baseURL } : {}),
            useDeterministicVerifier: false,
            seat,
            escalated: false,
            reason: `Org "${request.orgId}" override mapped to "${orgOverride}" tier`,
          };
        }

        const seatTier = this.seatTiers[seat];
        return {
          tier: seatTier,
          provider: orgOverride.provider,
          model: orgOverride.model,
          ...(orgOverride.baseURL ? { baseURL: orgOverride.baseURL } : {}),
          useDeterministicVerifier: false,
          seat,
          escalated: false,
          reason: `Org "${request.orgId}" override mapped to ${orgOverride.provider}/${orgOverride.model}`,
        };
      }
    }

    // 5. Default OGP seat -> tier mapping
    const tier = this.seatTiers[seat];
    const target = this.tiers[tier];
    return {
      tier,
      provider: target.provider,
      model: target.model,
      ...(target.baseURL ? { baseURL: target.baseURL } : {}),
      useDeterministicVerifier: false,
      seat,
      escalated: false,
      reason: `OGP seat "${seat}" mapped to "${tier}" tier (${target.provider}/${target.model})`,
    };
  }
}
