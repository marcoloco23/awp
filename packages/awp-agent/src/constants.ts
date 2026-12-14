/**
 * Agent package constants.
 *
 * Centralized configuration values for the agent runtime.
 */

import {
  MODEL_PRICING,
  calculateUsageCost,
  getModelPricing,
  type TokenUsage,
} from "./pricing.js";

// ─────────────────────────────────────────────────────────────────────────────
// Directory Names
// ─────────────────────────────────────────────────────────────────────────────

/** Default directory for society containers */
export const SOCIETIES_DIR = "societies";

// ─────────────────────────────────────────────────────────────────────────────
// Default Models
// ─────────────────────────────────────────────────────────────────────────────

/** Default OpenAI model for cheap worker agent tasks */
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";

/** Default Anthropic model for cheap worker agent tasks */
export const DEFAULT_ANTHROPIC_MODEL = "claude-3-5-haiku-latest";

/** Default mid-tier OpenAI model for accountable leads */
export const DEFAULT_OPENAI_MID_MODEL = "gpt-6.1-terra";

/** Default mid-tier Anthropic model for accountable leads */
export const DEFAULT_ANTHROPIC_MID_MODEL = "claude-sonnet-4-20250514";

/** Default frontier OpenAI model for escalated disputes & arbiters */
export const DEFAULT_OPENAI_FRONTIER_MODEL = "gpt-6.3-astra";

/** Default frontier Anthropic model for escalated disputes & arbiters */
export const DEFAULT_ANTHROPIC_FRONTIER_MODEL = "claude-opus-4-20250514";

/** Default max tokens for Anthropic responses */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

// ─────────────────────────────────────────────────────────────────────────────
// Provider Names
// ─────────────────────────────────────────────────────────────────────────────

/** Supported LLM providers */
export const PROVIDERS = {
  OPENAI: "openai",
  ANTHROPIC: "anthropic",
  OPENAI_COMPATIBLE: "openai-compatible",
  SIM: "sim",
} as const;

export type Provider = (typeof PROVIDERS)[keyof typeof PROVIDERS];

// ─────────────────────────────────────────────────────────────────────────────
// Model-Keyed Pricing Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Re-export model-keyed pricing table (replaces legacy provider-level PRICING) */
export { MODEL_PRICING };

/**
 * Compute exact USD cost for a model from provider token usage fields.
 *
 * Also supports passing a legacy `(provider, totalTokens)` pair for callers
 * without split usage, applying a realistic 85/15 agentic input/output ratio
 * against that provider's default model.
 */
export function estimateCost(
  modelOrProvider: string,
  usageOrTotalTokens: TokenUsage | number,
  options?: { batch?: boolean }
): number {
  const resolvedModel =
    modelOrProvider === PROVIDERS.OPENAI
      ? DEFAULT_OPENAI_MODEL
      : modelOrProvider === PROVIDERS.ANTHROPIC
        ? DEFAULT_ANTHROPIC_MODEL
        : modelOrProvider === PROVIDERS.SIM
          ? "sim-deterministic"
          : modelOrProvider;

  if (typeof usageOrTotalTokens === "number") {
    const total = Math.max(0, usageOrTotalTokens);
    // Agentic tool loops are ~85% input / ~15% output when split counts are absent
    const pricing = getModelPricing(resolvedModel);
    const inputTokens = total * 0.85;
    const outputTokens = total * 0.15;
    const discount = options?.batch ? (pricing.batchDiscount ?? 0.5) : 0;
    return (
      ((inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000) *
      Math.max(0, 1 - discount)
    );
  }

  return calculateUsageCost(resolvedModel, usageOrTotalTokens, options).totalCostUsd;
}
