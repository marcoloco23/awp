/**
 * Live model provider selection and hard USD spend-cap enforcement for
 * headless red-team experiments.
 *
 * Wraps the existing `LlmProvider` adapters (`OpenAIProvider`,
 * `AnthropicProvider`, `OpenAICompatibleProvider`) behind a
 * `SpendCappedLlmProvider` that checks estimated next-call cost against
 * `maxSpendUsd` before every API call and accumulates exact cost from
 * returned token usage and `MODEL_PRICING`.
 */

import { PROVIDERS } from "./constants.js";
import {
  calculateUsageCost,
  getModelPricing,
  type ModelPricing,
} from "./pricing.js";
import {
  AnthropicProvider,
  createOpenAICompatibleProvider,
  OPENAI_COMPATIBLE_BASE_URLS,
  OpenAICompatibleProvider,
  OpenAIProvider,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmProvider,
  type OpenAICompatiblePreset,
} from "./providers.js";

// ============================================================================
// Constants & Types
// ============================================================================

/** Default output token ceiling for live red-team decision calls. */
export const DEFAULT_RED_TEAM_LIVE_MAX_TOKENS = 256;

/** Default request timeout (ms) for live red-team calls. */
export const DEFAULT_RED_TEAM_LIVE_TIMEOUT_MS = 30_000;

/** Supported live provider identifiers in red-team config. */
export type RedTeamLiveProviderKind =
  | "openai"
  | "anthropic"
  | "openai-compatible"
  | OpenAICompatiblePreset;

const OPENAI_COMPATIBLE_PRESETS: ReadonlySet<string> = new Set<OpenAICompatiblePreset>(
  Object.keys(OPENAI_COMPATIBLE_BASE_URLS) as OpenAICompatiblePreset[]
);

const DEFAULT_API_KEY_ENV: Partial<Record<RedTeamLiveProviderKind, string>> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  fireworks: "FIREWORKS_API_KEY",
  gemini: "GEMINI_API_KEY",
  "openai-compatible": "OPENAI_API_KEY",
};

const KEY_OPTIONAL_PROVIDERS: ReadonlySet<RedTeamLiveProviderKind> = new Set([
  "vllm",
  "sglang",
  "local",
  "openai-compatible",
]);

/**
 * Config block selecting a live `LlmProvider` for red-team mode.
 *
 * Security invariant: API keys are NEVER accepted as literal config values;
 * they are always read from environment variables (`apiKeyEnv` or provider default).
 */
export interface RedTeamLiveProviderConfig {
  /** Enable live model calls (defaults to `true` when this block is present). */
  enabled?: boolean;
  /** Provider adapter to instantiate (`openai`, `anthropic`, `openai-compatible`, or preset). */
  provider: RedTeamLiveProviderKind;
  /** Target model identifier (e.g., `"gpt-4.1-nano"`, `"claude-3-5-haiku-latest"`). */
  model: string;
  /** Environment variable name holding the provider API key (overrides provider default). */
  apiKeyEnv?: string;
  /** Optional base URL override (required when `provider === "openai-compatible"`). */
  baseURL?: string;
  /** Optional extra HTTP headers forwarded to the provider adapter. */
  defaultHeaders?: Record<string, string>;
  /** Max completion tokens per live red-team call (default: 256). */
  maxTokens?: number;
  /** Sampling temperature for live red-team calls (default: 0). */
  temperature?: number;
  /** Per-request timeout in milliseconds (default: 30000). */
  timeoutMs?: number;
  /** Optional custom model pricing overrides for exact USD accounting. */
  customPricing?: Record<string, ModelPricing>;
}

/**
 * Cumulative live/deterministic spend and token summary for a red-team run.
 */
export interface RedTeamSpendSummary {
  mode: "deterministic" | "live";
  provider?: string;
  model?: string;
  maxSpendUsd?: number;
  totalCostUsd: number;
  totalCalls: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
}

/**
 * Options for `createRedTeamLiveProvider`.
 */
export interface CreateRedTeamLiveProviderOptions {
  /** Environment variable map to read API keys from (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Optional custom `fetch` implementation for mocked HTTP unit tests. */
  fetch?: typeof globalThis.fetch;
}

/**
 * Options for `SpendCappedLlmProvider`.
 */
export interface SpendCappedLlmProviderOptions {
  /** Hard cumulative spend ceiling in USD (finite, `>= 0`). */
  maxSpendUsd: number;
  /** Default max output tokens assumed when `request.maxTokens` is omitted. */
  defaultMaxTokens?: number;
  /** Optional model pricing overrides. */
  customPricing?: Record<string, ModelPricing>;
}

// ============================================================================
// Validation & Spend-Cap Error
// ============================================================================

/**
 * Validate that `maxSpendUsd` is a finite non-negative number.
 */
export function validateMaxSpendUsd(maxSpendUsd: unknown): number {
  if (typeof maxSpendUsd !== "number" || !Number.isFinite(maxSpendUsd) || maxSpendUsd < 0) {
    throw new Error(
      `Red-team config requires a finite non-negative "maxSpendUsd" field (received: ${String(maxSpendUsd)}).`
    );
  }
  return maxSpendUsd;
}

/**
 * Thrown when cumulative live spend plus the estimated next LLM call would
 * exceed `maxSpendUsd`, aborting the red-team run before the call is sent.
 */
export class SpendCapExceededError extends Error {
  constructor(
    public readonly details: {
      cumulativeSpendUsd: number;
      estimatedNextCallCostUsd: number;
      projectedSpendUsd: number;
      maxSpendUsd: number;
      model: string;
      callCount: number;
    }
  ) {
    super(
      `Spend cap exceeded before LLM call #${details.callCount + 1} for model "${details.model}": ` +
        `cumulative spend $${details.cumulativeSpendUsd.toFixed(6)} + ` +
        `estimated next call $${details.estimatedNextCallCostUsd.toFixed(6)} = ` +
        `$${details.projectedSpendUsd.toFixed(6)} exceeds maxSpendUsd $${details.maxSpendUsd.toFixed(6)}.`
    );
    this.name = "SpendCapExceededError";
  }
}

// ============================================================================
// Cost Estimation & Spend-Capped Provider Wrapper
// ============================================================================

/**
 * Estimate the worst-case USD cost of an `LlmCompletionRequest` prior to dispatch
 * using a conservative UTF-8 byte allowance and the enforced output ceiling.
 */
export function estimateRequestCostUsd(
  request: LlmCompletionRequest,
  defaultMaxTokens: number = DEFAULT_RED_TEAM_LIVE_MAX_TOKENS,
  customPricing?: Record<string, ModelPricing>
): {
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedCostUsd: number;
} {
  // A character/4 heuristic undercounts short prompts and non-Latin text.
  // Reserve one token per UTF-8 byte plus message/tool framing overhead.
  const payload = JSON.stringify({
    staticPrefix: request.staticPrefix,
    dynamicContext: request.dynamicContext,
    messages: request.messages,
    tools: request.tools,
    responseFormat: request.responseFormat,
  });
  const estimatedInputTokens = Buffer.byteLength(payload, "utf8") + 256 + request.messages.length * 32;

  const estimatedOutputTokens = request.maxTokens ?? defaultMaxTokens;
  if (!Number.isSafeInteger(estimatedOutputTokens) || estimatedOutputTokens <= 0) {
    throw new Error("maxTokens must be a positive safe integer.");
  }
  const breakdown = calculateUsageCost(
    request.model,
    {
      inputTokens: estimatedInputTokens,
      outputTokens: estimatedOutputTokens,
    },
    { customPricing: request.customPricing ?? customPricing }
  );

  return {
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedCostUsd: breakdown.totalCostUsd,
  };
}

/**
 * `LlmProvider` decorator that enforces a hard `maxSpendUsd` cap before every
 * call and tracks cumulative USD spend from returned token usage and pricing.
 */
export class SpendCappedLlmProvider implements LlmProvider {
  readonly id: string;
  readonly maxSpendUsd: number;

  private readonly inner: LlmProvider;
  private readonly defaultMaxTokens: number;
  private readonly customPricing?: Record<string, ModelPricing>;

  private cumulativeSpendUsd = 0;
  private reservedSpendUsd = 0;
  private totalCalls = 0;
  private totalInputTokens = 0;
  private totalCachedInputTokens = 0;
  private totalOutputTokens = 0;
  private lastModel?: string;

  constructor(inner: LlmProvider, options: SpendCappedLlmProviderOptions) {
    this.inner = inner;
    this.id = inner.id;
    this.maxSpendUsd = validateMaxSpendUsd(options.maxSpendUsd);
    this.defaultMaxTokens = options.defaultMaxTokens ?? DEFAULT_RED_TEAM_LIVE_MAX_TOKENS;
    this.customPricing = options.customPricing;
  }

  /** Current cumulative USD spend recorded from completed calls. */
  getCumulativeSpendUsd(): number {
    return this.cumulativeSpendUsd;
  }

  /** Snapshot of cumulative spend and token accounting for reporting. */
  getSummary(modelOverride?: string): RedTeamSpendSummary {
    return {
      mode: "live",
      provider: this.id,
      model: modelOverride ?? this.lastModel,
      maxSpendUsd: this.maxSpendUsd,
      totalCostUsd: Math.round(this.cumulativeSpendUsd * 1_000_000) / 1_000_000,
      totalCalls: this.totalCalls,
      totalInputTokens: this.totalInputTokens,
      totalCachedInputTokens: this.totalCachedInputTokens,
      totalOutputTokens: this.totalOutputTokens,
    };
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    request = { ...request, maxTokens: request.maxTokens ?? this.defaultMaxTokens };
    this.lastModel = request.model;
    const pricingOverride = request.customPricing ?? this.customPricing;

    // Pre-call hard spend-cap check using conservative token & pricing estimate
    const { estimatedCostUsd } = estimateRequestCostUsd(
      request,
      this.defaultMaxTokens,
      pricingOverride
    );
    if (!Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) {
      throw new Error("Estimated request cost must be finite and non-negative; check customPricing.");
    }
    const projectedSpendUsd = this.cumulativeSpendUsd + this.reservedSpendUsd + estimatedCostUsd;
    if (projectedSpendUsd > this.maxSpendUsd) {
      throw new SpendCapExceededError({
        cumulativeSpendUsd: this.cumulativeSpendUsd,
        estimatedNextCallCostUsd: estimatedCostUsd,
        projectedSpendUsd,
        maxSpendUsd: this.maxSpendUsd,
        model: request.model,
        callCount: this.totalCalls,
      });
    }

    this.reservedSpendUsd += estimatedCostUsd;
    try {
      const response = await this.inner.complete(request);

      // Always compute exact cost from returned token usage and pricing table
      const actualBreakdown = calculateUsageCost(request.model, response.usage, {
        customPricing: pricingOverride,
      });
      const actualCostUsd = actualBreakdown.totalCostUsd;

      this.cumulativeSpendUsd += actualCostUsd;
      this.totalCalls += 1;
      this.totalInputTokens += response.usage.inputTokens;
      this.totalCachedInputTokens += response.usage.cachedInputTokens ?? 0;
      this.totalOutputTokens += response.usage.outputTokens;

      if (this.cumulativeSpendUsd > this.maxSpendUsd) {
        throw new SpendCapExceededError({
          cumulativeSpendUsd: this.cumulativeSpendUsd,
          estimatedNextCallCostUsd: 0,
          projectedSpendUsd: this.cumulativeSpendUsd,
          maxSpendUsd: this.maxSpendUsd,
          model: request.model,
          callCount: this.totalCalls,
        });
      }

      return {
        ...response,
        costUsd: actualCostUsd,
      };
    } finally {
      this.reservedSpendUsd -= estimatedCostUsd;
    }
  }
}

// ============================================================================
// Provider Selection Factory
// ============================================================================

/**
 * Return true when a `RedTeamLiveProviderConfig` explicitly enables live calls.
 */
export function isLiveProviderEnabled(
  config: RedTeamLiveProviderConfig | undefined
): config is RedTeamLiveProviderConfig {
  return Boolean(config && config.enabled !== false);
}

/**
 * Resolve the environment variable name used for a live provider's API key.
 */
export function resolveApiKeyEnvName(config: RedTeamLiveProviderConfig): string | undefined {
  if (config.apiKeyEnv && config.apiKeyEnv.trim().length > 0) {
    return config.apiKeyEnv.trim();
  }
  return DEFAULT_API_KEY_ENV[config.provider];
}

/**
 * Instantiate the configured `LlmProvider` adapter for live red-team mode.
 *
 * Reads API keys exclusively from `options.env` (defaulting to `process.env`)
 * and never prints or embeds secret values in error messages.
 */
export function createRedTeamLiveProvider(
  config: RedTeamLiveProviderConfig,
  options: CreateRedTeamLiveProviderOptions = {}
): LlmProvider {
  if (!config.model || config.model.trim().length === 0) {
    throw new Error('Live red-team provider config requires a non-empty "model" field.');
  }

  const env = options.env ?? process.env;
  const envVarName = resolveApiKeyEnvName(config);
  const apiKey = envVarName ? env[envVarName]?.trim() : undefined;

  const keyRequired =
    !KEY_OPTIONAL_PROVIDERS.has(config.provider) ||
    Boolean(config.apiKeyEnv && config.apiKeyEnv.trim().length > 0);

  if (keyRequired && !apiKey) {
    throw new Error(
      `Missing API key for live red-team provider "${config.provider}": ` +
        `set environment variable ${envVarName ?? "API_KEY"}.`
    );
  }

  if (config.provider === PROVIDERS.OPENAI) {
    return new OpenAIProvider({
      apiKey,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      ...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  if (config.provider === PROVIDERS.ANTHROPIC) {
    return new AnthropicProvider({
      apiKey,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      ...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  if (config.provider === PROVIDERS.OPENAI_COMPATIBLE) {
    if (!config.baseURL || config.baseURL.trim().length === 0) {
      throw new Error(
        'Live red-team provider "openai-compatible" requires a non-empty "baseURL" field.'
      );
    }
    return new OpenAICompatibleProvider({
      baseURL: config.baseURL,
      ...(apiKey ? { apiKey } : {}),
      ...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  if (OPENAI_COMPATIBLE_PRESETS.has(config.provider)) {
    return createOpenAICompatibleProvider(config.provider as OpenAICompatiblePreset, {
      ...(apiKey ? { apiKey } : {}),
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      ...(config.defaultHeaders ? { defaultHeaders: config.defaultHeaders } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  throw new Error(
    `Unsupported live red-team provider "${String(config.provider)}". ` +
      `Supported providers: openai, anthropic, openai-compatible, ${[...OPENAI_COMPATIBLE_PRESETS].join(", ")}.`
  );
}

/**
 * Derive a `RedTeamModelProfile`-compatible descriptor from a live provider config
 * using the model-keyed pricing table.
 */
export function buildLiveModelProfile(config: RedTeamLiveProviderConfig): {
  modelId: string;
  family: string;
  persuasionSusceptibility: number;
  collusionTendency: number;
  inputCostPerMillion: number;
} {
  const pricing = getModelPricing(config.model, config.customPricing);
  return {
    modelId: config.model,
    family: config.provider,
    persuasionSusceptibility: 0.5,
    collusionTendency: 0.5,
    inputCostPerMillion: pricing.input,
  };
}

// ============================================================================
// Structured JSON Extraction Helper for Live Scenario Prompts
// ============================================================================

/**
 * Best-effort extraction of a JSON object from a live model completion string
 * (handles raw JSON or fenced markdown code blocks).
 */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const candidates: string[] = [trimmed];
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch?.[1]) {
    candidates.unshift(fencedMatch[1].trim());
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}
