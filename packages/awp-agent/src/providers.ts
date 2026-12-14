/**
 * Unified `LlmProvider` interface and provider adapters:
 * - `OpenAIProvider` (upgraded `openai` v7 SDK with prompt caching & strict JSON schema)
 * - `OpenAICompatibleProvider` (generic `baseURL` adapter for vLLM, SGLang, OpenRouter,
 *   Groq, Fireworks, Gemini, and local open-weight models)
 * - `AnthropicProvider` (upgraded `@anthropic-ai/sdk` v1 with ephemeral cache breakpoints)
 */

import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { ToolDefinition, ToolParameterSchema, ToolPropertySchema } from "./types.js";
import {
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  PROVIDERS,
} from "./constants.js";
import {
  calculateUsageCost,
  type ModelPricing,
  type TokenUsage,
} from "./pricing.js";

// ============================================================================
// Unified LlmProvider Contract
// ============================================================================

/**
 * Normalized chat message exchanged with any `LlmProvider`.
 */
export interface LlmMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  /** Tool call ID when `role === "tool"` */
  toolCallId?: string;
  /** Tool calls emitted by assistant when `role === "assistant"` */
  toolCalls?: Array<{
    id: string;
    name: string;
    argumentsJson: string;
  }>;
}

/**
 * Strict JSON-schema structured output specification.
 */
export interface LlmJsonSchemaFormat {
  name: string;
  description?: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}

/**
 * Normalized completion request sent to any `LlmProvider`.
 */
export interface LlmCompletionRequest {
  /** Target model identifier */
  model: string;
  /** Byte-stable cacheable system prefix (rulebook + role schema + frozen tool schema) */
  staticPrefix: string;
  /** Optional bounded per-turn dynamic context appended after `staticPrefix` */
  dynamicContext?: string;
  /** Conversation messages (`user`, `assistant`, `tool`) */
  messages: LlmMessage[];
  /** Optional tool definitions */
  tools?: ToolDefinition[];
  /** Optional strict JSON-schema structured output format */
  responseFormat?: LlmJsonSchemaFormat;
  /** Maximum output completion tokens */
  maxTokens?: number;
  /** Sampling temperature */
  temperature?: number;
  /** Optional deterministic RNG seed */
  seed?: number;
  /** Attach provider prefix cache breakpoints / routing keys (default: true) */
  enablePromptCache?: boolean;
  /** Optional cache routing key (e.g., homogeneous cell ID or `staticPrefixHash`) */
  cacheKey?: string;
  /** Request timeout in milliseconds */
  timeoutMs?: number;
  /** Custom pricing overrides for exact USD calculation */
  customPricing?: Record<string, ModelPricing>;
}

/**
 * Normalized tool call returned by an `LlmProvider`.
 * Never silently swallows malformed JSON — preserves `rawArguments` and `parseError`.
 */
export interface LlmToolCallRaw {
  id: string;
  name: string;
  rawArguments: string;
  parsedArguments?: Record<string, unknown>;
  parseError?: string;
}

/**
 * Normalized token usage reported by an `LlmProvider`.
 */
export interface LlmUsage extends TokenUsage {
  totalTokens: number;
}

/**
 * Normalized completion response returned by any `LlmProvider`.
 */
export interface LlmCompletionResponse {
  content: string;
  toolCalls: LlmToolCallRaw[];
  finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "other";
  usage: LlmUsage;
  /** Exact USD spend calculated from provider usage fields & model pricing table */
  costUsd: number;
  model: string;
  provider: string;
  latencyMs: number;
  /** True when served from exact `(promptHash, seed)` replay cache */
  fromReplayCache?: boolean;
  /** Optional raw provider response payload for debugging */
  raw?: unknown;
}

/**
 * Vendor-neutral LLM provider interface.
 */
export interface LlmProvider {
  /** Provider identifier used for rate limiting and telemetry */
  readonly id: string;
  /** Execute a single completion turn */
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

// ============================================================================
// Typed HTTP Error (429 / 5xx Retry Support)
// ============================================================================

/**
 * Structured HTTP error carrying status code and optional `Retry-After` delay
 * for scheduler exponential backoff.
 */
export class ProviderHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly provider: string,
    public readonly retryAfterMs?: number,
    public readonly responseBody?: string
  ) {
    super(message);
    this.name = "ProviderHttpError";
  }
}

/**
 * Parse an HTTP `Retry-After` header (seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return undefined;
}

/**
 * Safely parse raw JSON tool arguments without ever silently defaulting to `{}`.
 */
export function tryParseToolArguments(raw: string): {
  parsed?: Record<string, unknown>;
  error?: string;
} {
  try {
    const val: unknown = JSON.parse(raw);
    if (val === null || typeof val !== "object" || Array.isArray(val)) {
      return { error: `Expected JSON object for tool arguments, received ${Array.isArray(val) ? "array" : typeof val}` };
    }
    return { parsed: val as Record<string, unknown> };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// ============================================================================
// OpenAI Provider (SDK v7)
// ============================================================================

/**
 * Configuration options for `OpenAIProvider`.
 */
export interface OpenAIProviderOptions {
  apiKey?: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  providerId?: string;
  /** Custom `fetch` implementation for testing or proxying */
  fetch?: typeof globalThis.fetch;
  /** SDK internal retries (defaults to `0` so `FleetScheduler` controls backoff) */
  maxRetries?: number;
}

function buildOpenAIMessages(
  request: LlmCompletionRequest
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.ChatCompletionMessageParam[] = [];

  if (request.staticPrefix) {
    out.push({ role: "system", content: request.staticPrefix });
  }

  let dynamicInjected = false;
  for (const msg of request.messages) {
    if (msg.role === "user") {
      const content =
        !dynamicInjected && request.dynamicContext
          ? `${request.dynamicContext}\n\n${msg.content}`
          : msg.content;
      dynamicInjected = true;
      out.push({ role: "user", content });
    } else if (msg.role === "assistant") {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        out.push({
          role: "assistant",
          content: msg.content || null,
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: { name: tc.name, arguments: tc.argumentsJson },
          })),
        });
      } else {
        out.push({ role: "assistant", content: msg.content });
      }
    } else if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId ?? "",
        content: msg.content,
      });
    }
  }

  if (!dynamicInjected && request.dynamicContext) {
    out.push({ role: "user", content: request.dynamicContext });
  }

  return out;
}

function mapOpenAIFinishReason(
  reason: string | null | undefined
): LlmCompletionResponse["finishReason"] {
  switch (reason) {
    case "stop":
      return "stop";
    case "tool_calls":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "other";
  }
}

/**
 * OpenAI `LlmProvider` powered by the upgraded `openai` v7 SDK.
 * Supports prompt caching (`prompt_cache_key`), strict JSON-schema structured
 * outputs, deterministic `seed`, custom `baseURL`, and exact model-keyed USD accounting.
 */
/** Preserve optional AWP arguments using OpenAI's required-but-nullable convention. */
export function toOpenAIStrictSchema(schema: ToolParameterSchema | ToolPropertySchema): Record<string, unknown> {
  const result: Record<string, unknown> = { ...schema };
  if (schema.type === "object" && schema.properties) {
    const required = new Set(schema.required ?? []);
    result.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, property]) => {
      const converted = toOpenAIStrictSchema(property);
      return [name, required.has(name) ? converted : { anyOf: [converted, { type: "null" }] }];
    }));
    result.required = Object.keys(schema.properties);
    result.additionalProperties = false;
  }
  if (schema.type === "array" && "items" in schema && schema.items) {
    result.items = toOpenAIStrictSchema(schema.items as ToolPropertySchema);
  }
  return result;
}

/** Chat Completions compatibility for modern OpenAI models used by AWP. */
export function openAICompletionOptions(
  model: string,
  options: { maxTokens?: number; temperature?: number } = {}
): Partial<OpenAI.Chat.ChatCompletionCreateParamsNonStreaming> {
  const modern = /^gpt-(?:5\.[1-9]\d*|6)(?:[.-]|$)/.test(model);
  const reasoning = modern ? (model.includes("astra") ? "low" : "none") : undefined;
  return {
    ...(options.maxTokens !== undefined
      ? { max_completion_tokens: options.maxTokens }
      : {}),
    ...(reasoning ? { reasoning_effort: reasoning } : {}),
    ...(options.temperature !== undefined && reasoning !== "low"
      ? { temperature: options.temperature }
      : {}),
  };
}

export class OpenAIProvider implements LlmProvider {
  readonly id: string;
  private readonly client: OpenAI;

  constructor(options: OpenAIProviderOptions = {}) {
    this.id = options.providerId ?? PROVIDERS.OPENAI;
    this.client = new OpenAI({
      apiKey: options.apiKey ?? process.env.OPENAI_API_KEY ?? "not-required",
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      ...(options.defaultHeaders ? { defaultHeaders: options.defaultHeaders } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      maxRetries: options.maxRetries ?? 0,
    });
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const start = Date.now();
    const messages = buildOpenAIMessages(request);

    const params: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
      model: request.model,
      messages,
      ...openAICompletionOptions(request.model, request),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(request.enablePromptCache !== false && request.cacheKey
        ? { prompt_cache_key: request.cacheKey }
        : {}),
    };

    if (request.tools && request.tools.length > 0) {
      params.tools = request.tools.map((t) => ({
        type: "function" as const,
        function: {
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.strict ? toOpenAIStrictSchema(t.function.parameters) : t.function.parameters,
          ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
        },
      }));
      params.tool_choice = "auto";
    }

    if (request.responseFormat) {
      params.response_format = {
        type: "json_schema",
        json_schema: {
          name: request.responseFormat.name,
          ...(request.responseFormat.description
            ? { description: request.responseFormat.description }
            : {}),
          schema: request.responseFormat.schema,
          strict: request.responseFormat.strict ?? true,
        },
      };
    }

    const response = await this.client.chat.completions.create(
      params,
      request.timeoutMs ? { timeout: request.timeoutMs } : undefined
    );

    const choice = response.choices[0];
    if (!choice) {
      throw new Error(`${this.id} returned empty choices array`);
    }

    const toolCalls: LlmToolCallRaw[] = [];
    for (const tc of choice.message.tool_calls ?? []) {
      if (tc.type !== "function") continue;
      const rawArgs = tc.function.arguments ?? "";
      const { parsed, error } = tryParseToolArguments(rawArgs);
      toolCalls.push({
        id: tc.id,
        name: tc.function.name,
        rawArguments: rawArgs,
        ...(parsed ? { parsedArguments: parsed } : {}),
        ...(error ? { parseError: error } : {}),
      });
    }

    const inputTokens = response.usage?.prompt_tokens ?? 0;
    const cachedInputTokens = response.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const outputTokens = response.usage?.completion_tokens ?? 0;

    const usage: LlmUsage = {
      inputTokens,
      cachedInputTokens,
      cacheCreationTokens: response.usage?.prompt_tokens_details?.cache_write_tokens ?? 0,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };

    const cost = calculateUsageCost(request.model, usage, {
      customPricing: request.customPricing,
    });

    return {
      content: choice.message.content ?? "",
      toolCalls,
      finishReason: mapOpenAIFinishReason(choice.finish_reason),
      usage,
      costUsd: cost.totalCostUsd,
      model: response.model ?? request.model,
      provider: this.id,
      latencyMs: Date.now() - start,
      raw: response,
    };
  }
}

// ============================================================================
// Generic OpenAI-Compatible `baseURL` Adapter
// ============================================================================

/**
 * Built-in presets for OpenAI-compatible inference servers and model routers.
 */
export type OpenAICompatiblePreset =
  | "vllm"
  | "sglang"
  | "openrouter"
  | "groq"
  | "fireworks"
  | "gemini"
  | "local";

/**
 * Default OpenAI-compatible base URLs per preset.
 */
export const OPENAI_COMPATIBLE_BASE_URLS: Record<OpenAICompatiblePreset, string> = {
  vllm: "http://localhost:8000/v1",
  sglang: "http://localhost:30000/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  fireworks: "https://api.fireworks.ai/inference/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  local: "http://localhost:11434/v1",
};

/**
 * Configuration options for `OpenAICompatibleProvider`.
 */
export interface OpenAICompatibleProviderOptions {
  /** Base URL of the OpenAI-compatible endpoint (e.g., `"https://openrouter.ai/api/v1"`) */
  baseURL: string;
  /** Optional bearer API key (not required for local vLLM/SGLang servers) */
  apiKey?: string;
  /** Provider identifier for rate limiting & telemetry (default: `"openai-compatible"`) */
  providerId?: string;
  /** Extra HTTP headers sent on every request (e.g. OpenRouter `HTTP-Referer`, `X-Title`) */
  defaultHeaders?: Record<string, string>;
  /** Custom `fetch` implementation for mocked HTTP contract tests or custom transport */
  fetch?: typeof globalThis.fetch;
  /** Include `prompt_cache_key` in request body when `cacheKey` is provided (default: false for broad compat) */
  sendPromptCacheKey?: boolean;
}

interface RawOpenAICompatResponse {
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: string;
        function?: { name: string; arguments: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

/**
 * Generic OpenAI-compatible `baseURL` adapter supporting vLLM, SGLang,
 * OpenRouter, Groq, Fireworks, Gemini, and local open-weight models behind the
 * unified `LlmProvider` interface.
 */
export class OpenAICompatibleProvider implements LlmProvider {
  readonly id: string;
  readonly baseURL: string;
  private readonly apiKey?: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly sendPromptCacheKey: boolean;

  constructor(options: OpenAICompatibleProviderOptions) {
    this.id = options.providerId ?? PROVIDERS.OPENAI_COMPATIBLE;
    this.baseURL = options.baseURL.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.sendPromptCacheKey = options.sendPromptCacheKey ?? false;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const start = Date.now();
    const messages = buildOpenAIMessages(request);

    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
    };

    if (this.sendPromptCacheKey && request.enablePromptCache !== false && request.cacheKey) {
      body.prompt_cache_key = request.cacheKey;
    }

    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.strict ? toOpenAIStrictSchema(t.function.parameters) : t.function.parameters,
          ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
        },
      }));
      body.tool_choice = "auto";
    }

    if (request.responseFormat) {
      body.response_format = {
        type: "json_schema",
        json_schema: {
          name: request.responseFormat.name,
          ...(request.responseFormat.description
            ? { description: request.responseFormat.description }
            : {}),
          schema: request.responseFormat.schema,
          strict: request.responseFormat.strict ?? true,
        },
      };
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...this.defaultHeaders,
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    const controller = request.timeoutMs ? new AbortController() : undefined;
    const timer =
      controller && request.timeoutMs
        ? setTimeout(() => controller.abort(), request.timeoutMs)
        : undefined;

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseURL}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      throw new ProviderHttpError(
        `${this.id} HTTP ${res.status}: ${errBody || res.statusText}`,
        res.status,
        this.id,
        retryAfterMs,
        errBody
      );
    }

    const payload = (await res.json()) as RawOpenAICompatResponse;
    const choice = payload.choices?.[0];
    if (!choice?.message) {
      throw new Error(`${this.id} returned empty choices array`);
    }

    const toolCalls: LlmToolCallRaw[] = [];
    for (const tc of choice.message.tool_calls ?? []) {
      if (tc.type !== "function" || !tc.function) continue;
      const rawArgs = tc.function.arguments ?? "";
      const { parsed, error } = tryParseToolArguments(rawArgs);
      toolCalls.push({
        id: tc.id,
        name: tc.function.name,
        rawArguments: rawArgs,
        ...(parsed ? { parsedArguments: parsed } : {}),
        ...(error ? { parseError: error } : {}),
      });
    }

    const inputTokens = payload.usage?.prompt_tokens ?? 0;
    const cachedInputTokens = payload.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const outputTokens = payload.usage?.completion_tokens ?? 0;

    const usage: LlmUsage = {
      inputTokens,
      cachedInputTokens,
      cacheCreationTokens: 0,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };

    const cost = calculateUsageCost(request.model, usage, {
      customPricing: request.customPricing,
    });

    return {
      content: choice.message.content ?? "",
      toolCalls,
      finishReason: mapOpenAIFinishReason(choice.finish_reason),
      usage,
      costUsd: cost.totalCostUsd,
      model: payload.model ?? request.model,
      provider: this.id,
      latencyMs: Date.now() - start,
      raw: payload,
    };
  }
}

/**
 * Create an `OpenAICompatibleProvider` pre-configured for a known backend preset
 * (`vllm`, `sglang`, `openrouter`, `groq`, `fireworks`, `gemini`, `local`).
 */
export function createOpenAICompatibleProvider(
  preset: OpenAICompatiblePreset,
  options: Omit<OpenAICompatibleProviderOptions, "baseURL" | "providerId"> & {
    baseURL?: string;
    providerId?: string;
  } = {}
): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider({
    ...options,
    baseURL: options.baseURL ?? OPENAI_COMPATIBLE_BASE_URLS[preset],
    providerId: options.providerId ?? preset,
  });
}

// ============================================================================
// Anthropic Provider (SDK v1)
// ============================================================================

/**
 * Configuration options for `AnthropicProvider`.
 */
export interface AnthropicProviderOptions {
  apiKey?: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  providerId?: string;
  /** Custom `fetch` implementation for mocked HTTP contract tests */
  fetch?: typeof globalThis.fetch;
  /** SDK internal retries (defaults to `0` so `FleetScheduler` controls backoff) */
  maxRetries?: number;
}

function buildAnthropicMessages(request: LlmCompletionRequest): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  let dynamicInjected = false;

  for (const msg of request.messages) {
    if (msg.role === "user") {
      const text =
        !dynamicInjected && request.dynamicContext
          ? `${request.dynamicContext}\n\n${msg.content}`
          : msg.content;
      dynamicInjected = true;
      out.push({ role: "user", content: text });
    } else if (msg.role === "assistant") {
      const blocks: Array<Anthropic.TextBlockParam | Anthropic.ToolUseBlockParam> = [];
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
      for (const tc of msg.toolCalls ?? []) {
        const { parsed } = tryParseToolArguments(tc.argumentsJson);
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: parsed ?? {},
        });
      }
      out.push({
        role: "assistant",
        content: blocks.length > 0 ? blocks : [{ type: "text", text: "" }],
      });
    } else if (msg.role === "tool") {
      const resultBlock: Anthropic.ToolResultBlockParam = {
        type: "tool_result",
        tool_use_id: msg.toolCallId ?? "",
        content: msg.content,
      };
      // Coalesce consecutive tool results into one user turn per Anthropic API requirements
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as Anthropic.ToolResultBlockParam[]).push(resultBlock);
      } else {
        out.push({ role: "user", content: [resultBlock] });
      }
    }
  }

  if (!dynamicInjected && request.dynamicContext) {
    out.unshift({ role: "user", content: request.dynamicContext });
  }

  return out;
}

function mapAnthropicStopReason(
  reason: string | null | undefined
): LlmCompletionResponse["finishReason"] {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "length";
    default:
      return "other";
  }
}

/**
 * Anthropic `LlmProvider` powered by `@anthropic-ai/sdk` v1.
 * Attaches ephemeral `cache_control` breakpoints to the frozen `staticPrefix`
 * and tool schema block, normalizes `cache_read_input_tokens` and
 * `cache_creation_input_tokens`, and computes exact model-keyed USD spend.
 */
export class AnthropicProvider implements LlmProvider {
  readonly id: string;
  private readonly client: Anthropic;

  constructor(options: AnthropicProviderOptions = {}) {
    this.id = options.providerId ?? PROVIDERS.ANTHROPIC;
    this.client = new Anthropic({
      apiKey: options.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "not-required",
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      ...(options.defaultHeaders ? { defaultHeaders: options.defaultHeaders } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      maxRetries: options.maxRetries ?? 0,
    });
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const start = Date.now();
    const enableCache = request.enablePromptCache !== false;

    const systemBlocks: Anthropic.TextBlockParam[] = [];
    if (request.staticPrefix) {
      systemBlocks.push({
        type: "text",
        text: request.staticPrefix,
        ...(enableCache ? { cache_control: { type: "ephemeral" as const } } : {}),
      });
    }

    const anthropicTools: Anthropic.Tool[] | undefined =
      request.tools && request.tools.length > 0
        ? request.tools.map((t, idx) => ({
            name: t.function.name,
            description: t.function.description,
            input_schema: t.function.parameters as Anthropic.Tool.InputSchema,
            ...(enableCache && idx === request.tools!.length - 1
              ? { cache_control: { type: "ephemeral" as const } }
              : {}),
          }))
        : undefined;

    const messages = buildAnthropicMessages(request);

    const response = await this.client.messages.create(
      {
        model: request.model,
        max_tokens: request.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
        ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
        ...(anthropicTools ? { tools: anthropicTools } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        messages,
      },
      request.timeoutMs ? { timeout: request.timeoutMs } : undefined
    );

    let textContent = "";
    const toolCalls: LlmToolCallRaw[] = [];
    for (const block of response.content) {
      if (block.type === "text") {
        textContent += (textContent ? "\n" : "") + block.text;
      } else if (block.type === "tool_use") {
        const inputObj =
          block.input !== null && typeof block.input === "object" && !Array.isArray(block.input)
            ? (block.input as Record<string, unknown>)
            : undefined;
        toolCalls.push({
          id: block.id,
          name: block.name,
          rawArguments: JSON.stringify(block.input ?? {}),
          ...(inputObj
            ? { parsedArguments: inputObj }
            : { parseError: "Anthropic tool_use input was not a JSON object" }),
        });
      }
    }

    // Anthropic usage.input_tokens excludes cache_read and cache_creation tokens;
    // normalize to total inputTokens = uncached + cacheRead + cacheCreation.
    const uncachedInput = response.usage.input_tokens ?? 0;
    const cacheRead = response.usage.cache_read_input_tokens ?? 0;
    const cacheCreation = response.usage.cache_creation_input_tokens ?? 0;
    const totalInput = uncachedInput + cacheRead + cacheCreation;
    const outputTokens = response.usage.output_tokens ?? 0;

    const usage: LlmUsage = {
      inputTokens: totalInput,
      cachedInputTokens: cacheRead,
      cacheCreationTokens: cacheCreation,
      outputTokens,
      totalTokens: totalInput + outputTokens,
    };

    const cost = calculateUsageCost(request.model, usage, {
      customPricing: request.customPricing,
    });

    return {
      content: textContent,
      toolCalls,
      finishReason: mapAnthropicStopReason(response.stop_reason),
      usage,
      costUsd: cost.totalCostUsd,
      model: response.model ?? request.model,
      provider: this.id,
      latencyMs: Date.now() - start,
      raw: response,
    };
  }
}
