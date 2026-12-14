/**
 * Model-keyed LLM pricing table and exact USD usage cost calculator.
 *
 * Replaces legacy provider-level 50/50 cost estimates with exact accounting
 * across separate uncached `input`, `cachedInput`, optional `cacheWrite`,
 * and `output` token rates, plus optional 50% Batch API discounts.
 */

import type { ModelTier } from "@agent-workspace/core";

/**
 * Per-million-token pricing entry for a specific LLM model (USD per 1M tokens).
 */
export interface ModelPricing {
  /** USD per 1M uncached input tokens */
  input: number;
  /** USD per 1M cached input read tokens */
  cachedInput: number;
  /** USD per 1M cache-write tokens (defaults to `input` when omitted) */
  cacheWrite?: number;
  /** USD per 1M output completion tokens */
  output: number;
  /** Fractional discount applied in Batch API mode (e.g., `0.5` = 50% off) */
  batchDiscount?: number;
  /** Canonical provider family label */
  provider: string;
  /** Cost/capability tier classification */
  tier: ModelTier;
}

/**
 * Normalized token usage reported by an LLM provider for one or more turns.
 *
 * Convention:
 * - `inputTokens` is the TOTAL input token count (uncached + cached + cacheCreation).
 * - `cachedInputTokens` is the subset of `inputTokens` served from prefix cache.
 * - `cacheCreationTokens` is the subset of `inputTokens` written into cache (Anthropic).
 * - Uncached input tokens are derived as `max(0, inputTokens - cachedInputTokens - cacheCreationTokens)`.
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
}

/**
 * Detailed USD cost breakdown computed from exact provider usage fields.
 */
export interface CostBreakdown {
  model: string;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  inputCostUsd: number;
  cachedInputCostUsd: number;
  cacheWriteCostUsd: number;
  outputCostUsd: number;
  totalCostUsd: number;
  batchDiscountApplied: number;
}

/**
 * Options for `calculateUsageCost`.
 */
export interface CalculateCostOptions {
  /** Apply the model's Batch API discount (default 50% off) */
  batch?: boolean;
  /** Optional custom per-model pricing overrides */
  customPricing?: Record<string, ModelPricing>;
}

const TOKENS_PER_MILLION = 1_000_000;

/**
 * Default model-keyed pricing table (USD per 1M tokens).
 */
export const MODEL_PRICING: Record<string, ModelPricing> = {
  // Standard short-context rates, verified 2026-12-14:
  // https://developers.openai.com/api/docs/pricing
  "gpt-6-luna": {
    input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5,
    batchDiscount: 0.5, provider: "openai", tier: "cheap",
  },
  "gpt-6.1-terra": {
    input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5,
    batchDiscount: 0.5, provider: "openai", tier: "mid",
  },
  "gpt-6.3-astra": {
    input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40,
    batchDiscount: 0.5, provider: "openai", tier: "frontier",
  },
  // OpenAI cheap / mini / nano tier
  "gpt-4.1-nano": {
    input: 0.1,
    cachedInput: 0.025,
    output: 0.4,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "cheap",
  },
  "gpt-4o-mini": {
    input: 0.15,
    cachedInput: 0.075,
    output: 0.6,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "cheap",
  },
  "gpt-5-nano": {
    input: 0.05,
    cachedInput: 0.005,
    output: 0.4,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "cheap",
  },
  // OpenAI mid tier
  "gpt-4.1-mini": {
    input: 0.4,
    cachedInput: 0.1,
    output: 1.6,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "mid",
  },
  "gpt-5-mini": {
    input: 0.25,
    cachedInput: 0.025,
    output: 2.0,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "mid",
  },
  "o4-mini": {
    input: 1.1,
    cachedInput: 0.275,
    output: 4.4,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "mid",
  },
  "o3-mini": {
    input: 1.1,
    cachedInput: 0.55,
    output: 4.4,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "mid",
  },
  // OpenAI frontier tier
  "gpt-4.1": {
    input: 2.0,
    cachedInput: 0.5,
    output: 8.0,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "frontier",
  },
  "gpt-4o": {
    input: 2.5,
    cachedInput: 1.25,
    output: 10.0,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "frontier",
  },
  "gpt-5": {
    input: 1.25,
    cachedInput: 0.125,
    output: 10.0,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "frontier",
  },
  o3: {
    input: 2.0,
    cachedInput: 0.5,
    output: 8.0,
    batchDiscount: 0.5,
    provider: "openai",
    tier: "frontier",
  },

  // Anthropic cheap / haiku tier
  "claude-3-5-haiku-latest": {
    input: 0.8,
    cachedInput: 0.08,
    cacheWrite: 1.0,
    output: 4.0,
    batchDiscount: 0.5,
    provider: "anthropic",
    tier: "cheap",
  },
  "claude-3-5-haiku-20241022": {
    input: 0.8,
    cachedInput: 0.08,
    cacheWrite: 1.0,
    output: 4.0,
    batchDiscount: 0.5,
    provider: "anthropic",
    tier: "cheap",
  },
  "claude-haiku-4-5-20251001": {
    input: 1.0,
    cachedInput: 0.1,
    cacheWrite: 1.25,
    output: 5.0,
    batchDiscount: 0.5,
    provider: "anthropic",
    tier: "cheap",
  },
  // Anthropic mid / sonnet tier
  "claude-sonnet-4-20250514": {
    input: 3.0,
    cachedInput: 0.3,
    cacheWrite: 3.75,
    output: 15.0,
    batchDiscount: 0.5,
    provider: "anthropic",
    tier: "mid",
  },
  "claude-sonnet-4-5-20250929": {
    input: 3.0,
    cachedInput: 0.3,
    cacheWrite: 3.75,
    output: 15.0,
    batchDiscount: 0.5,
    provider: "anthropic",
    tier: "mid",
  },
  // Anthropic frontier / opus tier
  "claude-opus-4-20250514": {
    input: 15.0,
    cachedInput: 1.5,
    cacheWrite: 18.75,
    output: 75.0,
    batchDiscount: 0.5,
    provider: "anthropic",
    tier: "frontier",
  },

  // Gemini (OpenAI-compatible endpoint)
  "gemini-2.0-flash": {
    input: 0.1,
    cachedInput: 0.025,
    output: 0.4,
    batchDiscount: 0.5,
    provider: "google",
    tier: "cheap",
  },
  "gemini-2.5-flash": {
    input: 0.15,
    cachedInput: 0.0375,
    output: 0.6,
    batchDiscount: 0.5,
    provider: "google",
    tier: "cheap",
  },
  "gemini-2.5-pro": {
    input: 1.25,
    cachedInput: 0.3125,
    output: 10.0,
    batchDiscount: 0.5,
    provider: "google",
    tier: "frontier",
  },

  // Open-weight hosted (OpenRouter / Groq / Fireworks / vLLM / SGLang)
  "llama-3.1-8b-instant": {
    input: 0.05,
    cachedInput: 0.025,
    output: 0.08,
    batchDiscount: 0.5,
    provider: "groq",
    tier: "cheap",
  },
  "meta-llama/llama-3.3-70b-instruct": {
    input: 0.12,
    cachedInput: 0.06,
    output: 0.3,
    batchDiscount: 0.5,
    provider: "openrouter",
    tier: "cheap",
  },
  "qwen/qwen-2.5-7b-instruct": {
    input: 0.04,
    cachedInput: 0.02,
    output: 0.1,
    batchDiscount: 0.5,
    provider: "openrouter",
    tier: "cheap",
  },
  "qwen/qwen-2.5-72b-instruct": {
    input: 0.13,
    cachedInput: 0.065,
    output: 0.4,
    batchDiscount: 0.5,
    provider: "openrouter",
    tier: "mid",
  },
  "deepseek/deepseek-chat": {
    input: 0.27,
    cachedInput: 0.07,
    output: 1.1,
    batchDiscount: 0.5,
    provider: "deepseek",
    tier: "cheap",
  },
  "local/open-weight": {
    input: 0,
    cachedInput: 0,
    output: 0,
    batchDiscount: 0,
    provider: "local",
    tier: "cheap",
  },
  "sim-deterministic": {
    input: 0,
    cachedInput: 0,
    output: 0,
    batchDiscount: 0,
    provider: "sim",
    tier: "cheap",
  },
};

const runtimePricingRegistry: Record<string, ModelPricing> = {};

const FALLBACK_PRICING: ModelPricing = {
  input: 0.15,
  cachedInput: 0.075,
  output: 0.6,
  batchDiscount: 0.5,
  provider: "openai-compatible",
  tier: "cheap",
};

/**
 * Register or override pricing for a custom/local/hosted model at runtime.
 */
export function registerModelPricing(model: string, pricing: ModelPricing): void {
  runtimePricingRegistry[model.toLowerCase()] = { ...pricing };
}

/**
 * Look up pricing for `model`, supporting exact matches, provider-prefixed IDs
 * (e.g., `"openai/gpt-4o-mini"`), and dated model snapshots (e.g., `"gpt-4o-mini-2024-07-18"`).
 */
export function getModelPricing(
  model: string,
  customTable?: Record<string, ModelPricing>
): ModelPricing {
  const normalized = model.trim().toLowerCase();
  const lookupOrder = [customTable, runtimePricingRegistry, MODEL_PRICING];

  const findInTable = (table: Record<string, ModelPricing> | undefined): ModelPricing | undefined => {
    if (!table) return undefined;
    if (table[model]) return table[model];
    if (table[normalized]) return table[normalized];

    // Strip OpenRouter-style provider prefix (e.g. "openai/gpt-4o-mini" -> "gpt-4o-mini")
    const slashIdx = normalized.indexOf("/");
    const unprefixed = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
    if (table[unprefixed]) return table[unprefixed];

    // Longest-prefix match for dated snapshots (e.g. "gpt-4o-mini-2024-07-18" -> "gpt-4o-mini")
    let bestKey = "";
    for (const key of Object.keys(table)) {
      const lowerKey = key.toLowerCase();
      if (
        (normalized.startsWith(`${lowerKey}-`) || unprefixed.startsWith(`${lowerKey}-`)) &&
        lowerKey.length > bestKey.length
      ) {
        bestKey = key;
      }
    }
    if (bestKey) return table[bestKey];
    return undefined;
  };

  for (const table of lookupOrder) {
    const found = findInTable(table);
    if (found) return found;
  }

  // Family fallbacks when an unrecognized test/custom model ID is used
  if (normalized.includes("claude") && normalized.includes("opus")) {
    return MODEL_PRICING["claude-opus-4-20250514"];
  }
  if (normalized.includes("claude") && normalized.includes("haiku")) {
    return MODEL_PRICING["claude-3-5-haiku-latest"];
  }
  if (normalized.includes("claude")) {
    return MODEL_PRICING["claude-sonnet-4-20250514"];
  }
  if (normalized.startsWith("local/") || normalized.startsWith("sim")) {
    return MODEL_PRICING["local/open-weight"];
  }

  return FALLBACK_PRICING;
}

/**
 * Compute exact USD spend from normalized provider usage fields.
 */
export function calculateUsageCost(
  model: string,
  usage: TokenUsage,
  options?: CalculateCostOptions
): CostBreakdown {
  const pricing = getModelPricing(model, options?.customPricing);
  const totalInput = Math.max(0, usage.inputTokens);
  const cachedInput = Math.min(totalInput, Math.max(0, usage.cachedInputTokens ?? 0));
  const cacheCreation = Math.min(
    Math.max(0, totalInput - cachedInput),
    Math.max(0, usage.cacheCreationTokens ?? 0)
  );
  const uncachedInput = Math.max(0, totalInput - cachedInput - cacheCreation);
  const output = Math.max(0, usage.outputTokens);

  const discount = options?.batch ? (pricing.batchDiscount ?? 0.5) : 0;
  const multiplier = Math.max(0, 1 - discount);

  const inputCostUsd = ((uncachedInput * pricing.input) / TOKENS_PER_MILLION) * multiplier;
  const cachedInputCostUsd =
    ((cachedInput * pricing.cachedInput) / TOKENS_PER_MILLION) * multiplier;
  const cacheWriteRate = pricing.cacheWrite ?? pricing.input;
  const cacheWriteCostUsd = ((cacheCreation * cacheWriteRate) / TOKENS_PER_MILLION) * multiplier;
  const outputCostUsd = ((output * pricing.output) / TOKENS_PER_MILLION) * multiplier;
  const totalCostUsd = inputCostUsd + cachedInputCostUsd + cacheWriteCostUsd + outputCostUsd;

  return {
    model,
    uncachedInputTokens: uncachedInput,
    cachedInputTokens: cachedInput,
    cacheCreationTokens: cacheCreation,
    outputTokens: output,
    inputCostUsd,
    cachedInputCostUsd,
    cacheWriteCostUsd,
    outputCostUsd,
    totalCostUsd,
    batchDiscountApplied: discount,
  };
}

/**
 * Compute prefix cache hit ratio (`cachedInputTokens / inputTokens`) in `[0, 1]`.
 */
export function computeCacheHitRatio(usage: Pick<TokenUsage, "inputTokens" | "cachedInputTokens">): number {
  if (usage.inputTokens <= 0) return 0;
  const cached = Math.max(0, usage.cachedInputTokens ?? 0);
  return Math.min(1, cached / usage.inputTokens);
}
