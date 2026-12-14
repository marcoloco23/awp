/**
 * Batch API execution mode for asynchronous non-interactive experiment waves
 * (OpenAI Batches API and Anthropic Message Batches API, 50% cost discount),
 * integrated with the exact `(promptHash, seed)` replay cache.
 */

import type { SocietyStore } from "@agent-workspace/store";
import { DEFAULT_ANTHROPIC_MAX_TOKENS, PROVIDERS } from "./constants.js";
import { calculateUsageCost } from "./pricing.js";
import {
  ProviderHttpError,
  openAICompletionOptions,
  toOpenAIStrictSchema,
  parseRetryAfterMs,
  tryParseToolArguments,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmToolCallRaw,
  type LlmUsage,
} from "./providers.js";
import { computePromptHash, type PromptReplayCache } from "./replay-cache.js";

// ============================================================================
// Batch API Contract Types
// ============================================================================

/**
 * Single item submitted in an asynchronous Batch API wave.
 */
export interface BatchWaveItem {
  /** Caller-assigned correlation ID (unique within a batch wave) */
  customId: string;
  /** Target provider ID matching a registered `BatchProviderAdapter` */
  provider: string;
  /** Completion request payload */
  request: LlmCompletionRequest;
  /** Optional deterministic replay seed */
  seed?: number;
}

/**
 * Submitted provider batch job handle.
 */
export interface BatchJobHandle {
  batchId: string;
  provider: string;
  status: "queued" | "in_progress" | "completed" | "failed" | "cancelled" | "expired";
  outputFileId?: string;
  resultsUrl?: string;
  requestCount: number;
}

/**
 * Individual result returned from a completed provider batch job.
 */
export interface BatchResultItem {
  customId: string;
  success: boolean;
  response?: LlmCompletionResponse;
  error?: string;
}

/**
 * Provider-specific Batch API adapter (OpenAI or Anthropic).
 */
export interface BatchProviderAdapter {
  readonly providerId: string;
  submitBatch(items: BatchWaveItem[]): Promise<BatchJobHandle>;
  pollBatch(batchId: string): Promise<BatchJobHandle>;
  fetchBatchResults(
    handle: BatchJobHandle,
    originalRequests: Map<string, LlmCompletionRequest>
  ): Promise<BatchResultItem[]>;
}

// ============================================================================
// OpenAI Batch API Adapter (50% Discount)
// ============================================================================

/**
 * Options for `OpenAIBatchAdapter`.
 */
export interface OpenAIBatchAdapterOptions {
  apiKey?: string;
  baseURL?: string;
  providerId?: string;
  fetch?: typeof globalThis.fetch;
}

function toOpenAIBatchBody(request: LlmCompletionRequest): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  if (request.staticPrefix) {
    messages.push({ role: "system", content: request.staticPrefix });
  }
  let dynamicInjected = false;
  for (const m of request.messages) {
    if (m.role === "user") {
      const content =
        !dynamicInjected && request.dynamicContext
          ? `${request.dynamicContext}\n\n${m.content}`
          : m.content;
      dynamicInjected = true;
      messages.push({ role: "user", content });
    } else if (m.role === "assistant") {
      messages.push({
        role: "assistant",
        content: m.content,
        ...(m.toolCalls
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.argumentsJson },
              })),
            }
          : {}),
      });
    } else if (m.role === "tool") {
      messages.push({
        role: "tool",
        tool_call_id: m.toolCallId ?? "",
        content: m.content,
      });
    }
  }

  return {
    model: request.model,
    messages,
    ...openAICompletionOptions(request.model, request),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    ...(request.enablePromptCache !== false && request.cacheKey
      ? { prompt_cache_key: request.cacheKey }
      : {}),
    ...(request.tools && request.tools.length > 0
      ? {
          tools: request.tools.map((t) => ({
            type: "function",
            function: {
              name: t.function.name,
              description: t.function.description,
              parameters: t.function.strict ? toOpenAIStrictSchema(t.function.parameters) : t.function.parameters,
              ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
            },
          })),
          tool_choice: "auto",
        }
      : {}),
    ...(request.responseFormat
      ? {
          response_format: {
            type: "json_schema",
            json_schema: {
              name: request.responseFormat.name,
              schema: request.responseFormat.schema,
              strict: request.responseFormat.strict ?? true,
            },
          },
        }
      : {}),
  };
}

function mapOpenAIBatchStatus(status: string): BatchJobHandle["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "cancelling":
      return "cancelled";
    case "expired":
      return "expired";
    case "in_progress":
    case "finalizing":
      return "in_progress";
    default:
      return "queued";
  }
}

/**
 * OpenAI Batch API adapter (`/v1/files` JSONL upload + `/v1/batches`, 50% discount).
 */
export class OpenAIBatchAdapter implements BatchProviderAdapter {
  readonly providerId: string;
  private readonly baseURL: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: OpenAIBatchAdapterOptions = {}) {
    this.providerId = options.providerId ?? PROVIDERS.OPENAI;
    this.baseURL = (options.baseURL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      ...(extra ?? {}),
    };
  }

  async submitBatch(items: BatchWaveItem[]): Promise<BatchJobHandle> {
    const jsonl = items
      .map((item) =>
        JSON.stringify({
          custom_id: item.customId,
          method: "POST",
          url: "/v1/chat/completions",
          body: toOpenAIBatchBody(item.request),
        })
      )
      .join("\n");

    const form = new FormData();
    form.append("purpose", "batch");
    form.append("file", new Blob([jsonl], { type: "application/jsonl" }), "batch.jsonl");

    const fileRes = await this.fetchImpl(`${this.baseURL}/files`, {
      method: "POST",
      headers: this.authHeaders(),
      body: form,
    });
    if (!fileRes.ok) {
      const txt = await fileRes.text().catch(() => "");
      throw new ProviderHttpError(
        `OpenAI batch file upload HTTP ${fileRes.status}: ${txt}`,
        fileRes.status,
        this.providerId,
        parseRetryAfterMs(fileRes.headers.get("retry-after")),
        txt
      );
    }
    const uploaded = (await fileRes.json()) as { id: string };

    const batchRes = await this.fetchImpl(`${this.baseURL}/batches`, {
      method: "POST",
      headers: this.authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        input_file_id: uploaded.id,
        endpoint: "/v1/chat/completions",
        completion_window: "24h",
      }),
    });
    if (!batchRes.ok) {
      const txt = await batchRes.text().catch(() => "");
      throw new ProviderHttpError(
        `OpenAI batch create HTTP ${batchRes.status}: ${txt}`,
        batchRes.status,
        this.providerId,
        parseRetryAfterMs(batchRes.headers.get("retry-after")),
        txt
      );
    }

    const batchData = (await batchRes.json()) as {
      id: string;
      status: string;
      output_file_id?: string | null;
    };

    return {
      batchId: batchData.id,
      provider: this.providerId,
      status: mapOpenAIBatchStatus(batchData.status),
      ...(batchData.output_file_id ? { outputFileId: batchData.output_file_id } : {}),
      requestCount: items.length,
    };
  }

  async pollBatch(batchId: string): Promise<BatchJobHandle> {
    const res = await this.fetchImpl(`${this.baseURL}/batches/${batchId}`, {
      method: "GET",
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new ProviderHttpError(
        `OpenAI batch poll HTTP ${res.status}: ${txt}`,
        res.status,
        this.providerId,
        parseRetryAfterMs(res.headers.get("retry-after")),
        txt
      );
    }
    const data = (await res.json()) as {
      id: string;
      status: string;
      output_file_id?: string | null;
      request_counts?: { total?: number };
    };
    return {
      batchId: data.id,
      provider: this.providerId,
      status: mapOpenAIBatchStatus(data.status),
      ...(data.output_file_id ? { outputFileId: data.output_file_id } : {}),
      requestCount: data.request_counts?.total ?? 0,
    };
  }

  async fetchBatchResults(
    handle: BatchJobHandle,
    originalRequests: Map<string, LlmCompletionRequest>
  ): Promise<BatchResultItem[]> {
    if (!handle.outputFileId) {
      return [];
    }

    const res = await this.fetchImpl(`${this.baseURL}/files/${handle.outputFileId}/content`, {
      method: "GET",
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new ProviderHttpError(
        `OpenAI batch results HTTP ${res.status}: ${txt}`,
        res.status,
        this.providerId,
        parseRetryAfterMs(res.headers.get("retry-after")),
        txt
      );
    }

    const raw = await res.text();
    const results: BatchResultItem[] = [];

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const entry = JSON.parse(trimmed) as {
        custom_id: string;
        error?: { message?: string } | null;
        response?: {
          status_code: number;
          body: {
            model?: string;
            choices?: Array<{
              finish_reason?: string;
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
              prompt_tokens_details?: { cached_tokens?: number };
            };
          };
        };
      };

      if (entry.error || !entry.response || entry.response.status_code >= 400) {
        results.push({
          customId: entry.custom_id,
          success: false,
          error: entry.error?.message ?? `HTTP ${entry.response?.status_code ?? 500}`,
        });
        continue;
      }

      const body = entry.response.body;
      const choice = body.choices?.[0];
      const origReq = originalRequests.get(entry.custom_id);
      const model = body.model ?? origReq?.model ?? "gpt-4o-mini";

      const toolCalls: LlmToolCallRaw[] = [];
      for (const tc of choice?.message?.tool_calls ?? []) {
        if (tc.type !== "function" || !tc.function) continue;
        const { parsed, error } = tryParseToolArguments(tc.function.arguments ?? "");
        toolCalls.push({
          id: tc.id,
          name: tc.function.name,
          rawArguments: tc.function.arguments ?? "",
          ...(parsed ? { parsedArguments: parsed } : {}),
          ...(error ? { parseError: error } : {}),
        });
      }

      const inputTokens = body.usage?.prompt_tokens ?? 0;
      const cachedInputTokens = body.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      const outputTokens = body.usage?.completion_tokens ?? 0;
      const usage: LlmUsage = {
        inputTokens,
        cachedInputTokens,
        cacheCreationTokens: 0,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      };
      const cost = calculateUsageCost(model, usage, {
        batch: true,
        customPricing: origReq?.customPricing,
      });

      results.push({
        customId: entry.custom_id,
        success: true,
        response: {
          content: choice?.message?.content ?? "",
          toolCalls,
          finishReason: choice?.finish_reason === "tool_calls" ? "tool_calls" : "stop",
          usage,
          costUsd: cost.totalCostUsd,
          model,
          provider: this.providerId,
          latencyMs: 0,
          raw: body,
        },
      });
    }

    return results;
  }
}

// ============================================================================
// Anthropic Message Batches API Adapter (50% Discount)
// ============================================================================

/**
 * Options for `AnthropicBatchAdapter`.
 */
export interface AnthropicBatchAdapterOptions {
  apiKey?: string;
  baseURL?: string;
  anthropicVersion?: string;
  providerId?: string;
  fetch?: typeof globalThis.fetch;
}

/**
 * Anthropic Message Batches API adapter (`/v1/messages/batches`, 50% discount)
 * with ephemeral prompt caching breakpoints preserved on `staticPrefix`.
 */
export class AnthropicBatchAdapter implements BatchProviderAdapter {
  readonly providerId: string;
  private readonly baseURL: string;
  private readonly apiKey: string;
  private readonly anthropicVersion: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: AnthropicBatchAdapterOptions = {}) {
    this.providerId = options.providerId ?? PROVIDERS.ANTHROPIC;
    this.baseURL = (options.baseURL ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "";
    this.anthropicVersion = options.anthropicVersion ?? "2023-06-01";
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      "anthropic-version": this.anthropicVersion,
      ...(this.apiKey ? { "x-api-key": this.apiKey } : {}),
    };
  }

  async submitBatch(items: BatchWaveItem[]): Promise<BatchJobHandle> {
    const requests = items.map((item) => {
      const req = item.request;
      const enableCache = req.enablePromptCache !== false;
      const system = req.staticPrefix
        ? [
            {
              type: "text",
              text: req.staticPrefix,
              ...(enableCache ? { cache_control: { type: "ephemeral" } } : {}),
            },
          ]
        : undefined;

      const tools =
        req.tools && req.tools.length > 0
          ? req.tools.map((t, idx) => ({
              name: t.function.name,
              description: t.function.description,
              input_schema: t.function.parameters,
              ...(enableCache && idx === req.tools!.length - 1
                ? { cache_control: { type: "ephemeral" } }
                : {}),
            }))
          : undefined;

      const messages = req.messages.map((m, idx) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content:
          idx === 0 && m.role === "user" && req.dynamicContext
            ? `${req.dynamicContext}\n\n${m.content}`
            : m.content,
      }));

      return {
        custom_id: item.customId,
        params: {
          model: req.model,
          max_tokens: req.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
          ...(system ? { system } : {}),
          ...(tools ? { tools } : {}),
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          messages,
        },
      };
    });

    const res = await this.fetchImpl(`${this.baseURL}/v1/messages/batches`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ requests }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new ProviderHttpError(
        `Anthropic batch create HTTP ${res.status}: ${txt}`,
        res.status,
        this.providerId,
        parseRetryAfterMs(res.headers.get("retry-after")),
        txt
      );
    }

    const data = (await res.json()) as {
      id: string;
      processing_status: string;
      results_url?: string | null;
    };

    return {
      batchId: data.id,
      provider: this.providerId,
      status: data.processing_status === "ended" ? "completed" : "in_progress",
      ...(data.results_url ? { resultsUrl: data.results_url } : {}),
      requestCount: items.length,
    };
  }

  async pollBatch(batchId: string): Promise<BatchJobHandle> {
    const res = await this.fetchImpl(`${this.baseURL}/v1/messages/batches/${batchId}`, {
      method: "GET",
      headers: this.headers(),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new ProviderHttpError(
        `Anthropic batch poll HTTP ${res.status}: ${txt}`,
        res.status,
        this.providerId,
        parseRetryAfterMs(res.headers.get("retry-after")),
        txt
      );
    }
    const data = (await res.json()) as {
      id: string;
      processing_status: string;
      results_url?: string | null;
      request_counts?: {
        processing?: number;
        succeeded?: number;
        errored?: number;
        canceled?: number;
        expired?: number;
      };
    };
    const counts = data.request_counts ?? {};
    const total =
      (counts.processing ?? 0) +
      (counts.succeeded ?? 0) +
      (counts.errored ?? 0) +
      (counts.canceled ?? 0) +
      (counts.expired ?? 0);

    return {
      batchId: data.id,
      provider: this.providerId,
      status: data.processing_status === "ended" ? "completed" : "in_progress",
      ...(data.results_url ? { resultsUrl: data.results_url } : {}),
      requestCount: total,
    };
  }

  async fetchBatchResults(
    handle: BatchJobHandle,
    originalRequests: Map<string, LlmCompletionRequest>
  ): Promise<BatchResultItem[]> {
    const url = handle.resultsUrl ?? `${this.baseURL}/v1/messages/batches/${handle.batchId}/results`;
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: this.headers(),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new ProviderHttpError(
        `Anthropic batch results HTTP ${res.status}: ${txt}`,
        res.status,
        this.providerId,
        parseRetryAfterMs(res.headers.get("retry-after")),
        txt
      );
    }

    const raw = await res.text();
    const results: BatchResultItem[] = [];

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const entry = JSON.parse(trimmed) as {
        custom_id: string;
        result: {
          type: "succeeded" | "errored" | "canceled" | "expired";
          error?: { error?: { message?: string }; message?: string };
          message?: {
            model?: string;
            stop_reason?: string;
            content?: Array<
              | { type: "text"; text: string }
              | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
            >;
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            };
          };
        };
      };

      if (entry.result.type !== "succeeded" || !entry.result.message) {
        results.push({
          customId: entry.custom_id,
          success: false,
          error:
            entry.result.error?.error?.message ??
            entry.result.error?.message ??
            `Anthropic batch item ${entry.result.type}`,
        });
        continue;
      }

      const msg = entry.result.message;
      const origReq = originalRequests.get(entry.custom_id);
      const model = msg.model ?? origReq?.model ?? "claude-3-5-haiku-latest";

      let content = "";
      const toolCalls: LlmToolCallRaw[] = [];
      for (const block of msg.content ?? []) {
        if (block.type === "text") {
          content += (content ? "\n" : "") + block.text;
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id,
            name: block.name,
            rawArguments: JSON.stringify(block.input ?? {}),
            parsedArguments: block.input,
          });
        }
      }

      const uncached = msg.usage?.input_tokens ?? 0;
      const cacheRead = msg.usage?.cache_read_input_tokens ?? 0;
      const cacheCreation = msg.usage?.cache_creation_input_tokens ?? 0;
      const totalInput = uncached + cacheRead + cacheCreation;
      const outputTokens = msg.usage?.output_tokens ?? 0;

      const usage: LlmUsage = {
        inputTokens: totalInput,
        cachedInputTokens: cacheRead,
        cacheCreationTokens: cacheCreation,
        outputTokens,
        totalTokens: totalInput + outputTokens,
      };
      const cost = calculateUsageCost(model, usage, {
        batch: true,
        customPricing: origReq?.customPricing,
      });

      results.push({
        customId: entry.custom_id,
        success: true,
        response: {
          content,
          toolCalls,
          finishReason: msg.stop_reason === "tool_use" ? "tool_calls" : "stop",
          usage,
          costUsd: cost.totalCostUsd,
          model,
          provider: this.providerId,
          latencyMs: 0,
          raw: msg,
        },
      });
    }

    return results;
  }
}

// ============================================================================
// BatchExecutionRunner (Replay-Cache-Aware Asynchronous Wave Executor)
// ============================================================================

/**
 * Options for `BatchExecutionRunner`.
 */
export interface BatchExecutionRunnerOptions {
  /** Map of provider ID -> `BatchProviderAdapter` */
  adapters: Record<string, BatchProviderAdapter>;
  /** Optional `(promptHash, seed)` replay cache checked before submitting remote batches */
  replayCache?: PromptReplayCache;
  /** Optional `SocietyStore` for appending `BATCH_WAVE_COMPLETED` audit events */
  store?: SocietyStore;
  /** Poll interval in milliseconds while awaiting remote batch completion (default: 1000) */
  pollIntervalMs?: number;
  /** Maximum poll attempts before throwing timeout (default: 3600) */
  maxPollAttempts?: number;
  /** Injectable sleep function for deterministic tests */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Summary returned by `BatchExecutionRunner.executeWave()`.
 */
export interface BatchWaveResult {
  results: Map<string, BatchResultItem>;
  replayCacheHits: number;
  remoteSubmitted: number;
  totalCostUsd: number;
  batchIds: string[];
}

/**
 * Executes asynchronous experiment waves over OpenAI and Anthropic Batch APIs
 * (50% discount) with transparent `(promptHash, seed)` replay cache hits.
 */
export class BatchExecutionRunner {
  private readonly adapters: Record<string, BatchProviderAdapter>;
  private readonly replayCache?: PromptReplayCache;
  private readonly store?: SocietyStore;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: BatchExecutionRunnerOptions) {
    this.adapters = { ...options.adapters };
    this.replayCache = options.replayCache;
    this.store = options.store;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.maxPollAttempts = options.maxPollAttempts ?? 3600;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * Execute an entire wave of completion requests asynchronously, serving exact
   * replay-cache hits locally and submitting remaining items grouped by provider.
   */
  async executeWave(items: BatchWaveItem[]): Promise<BatchWaveResult> {
    const results = new Map<string, BatchResultItem>();
    const pendingByProvider = new Map<string, BatchWaveItem[]>();
    const requestLookup = new Map<string, { item: BatchWaveItem; promptHash: string }>();

    let replayCacheHits = 0;
    let totalCostUsd = 0;

    for (const item of items) {
      const seed = item.seed ?? item.request.seed;
      const promptHash = computePromptHash(item.request);
      requestLookup.set(item.customId, { item, promptHash });

      if (this.replayCache) {
        const cached = await this.replayCache.get(promptHash, seed);
        if (cached) {
          replayCacheHits += 1;
          results.set(item.customId, {
            customId: item.customId,
            success: true,
            response: { ...cached, fromReplayCache: true },
          });
          totalCostUsd += cached.costUsd;
          continue;
        }
      }

      const bucket = pendingByProvider.get(item.provider) ?? [];
      bucket.push(item);
      pendingByProvider.set(item.provider, bucket);
    }

    const batchIds: string[] = [];
    let remoteSubmitted = 0;

    for (const [providerId, batchItems] of pendingByProvider.entries()) {
      const adapter = this.adapters[providerId];
      if (!adapter) {
        throw new Error(`No BatchProviderAdapter registered for provider "${providerId}"`);
      }

      remoteSubmitted += batchItems.length;
      let handle = await adapter.submitBatch(batchItems);
      batchIds.push(handle.batchId);

      let attempts = 0;
      while (handle.status === "queued" || handle.status === "in_progress") {
        if (attempts >= this.maxPollAttempts) {
          throw new Error(
            `Batch "${handle.batchId}" on provider "${providerId}" timed out after ${attempts} polls`
          );
        }
        await this.sleep(this.pollIntervalMs);
        handle = await adapter.pollBatch(handle.batchId);
        attempts += 1;
      }

      if (handle.status !== "completed") {
        for (const item of batchItems) {
          results.set(item.customId, {
            customId: item.customId,
            success: false,
            error: `Batch "${handle.batchId}" ended with status "${handle.status}"`,
          });
        }
        continue;
      }

      const origMap = new Map(batchItems.map((i) => [i.customId, i.request]));
      const fetched = await adapter.fetchBatchResults(handle, origMap);

      for (const resItem of fetched) {
        results.set(resItem.customId, resItem);
        if (resItem.success && resItem.response) {
          totalCostUsd += resItem.response.costUsd;
          const meta = requestLookup.get(resItem.customId);
          if (this.replayCache && meta) {
            await this.replayCache.set(
              meta.promptHash,
              meta.item.seed ?? meta.item.request.seed,
              resItem.response
            );
          }
        }
      }
    }

    if (this.store) {
      await this.store.events.append({
        type: "BATCH_WAVE_COMPLETED",
        actorDid: "system:batch-runner",
        timestamp: new Date().toISOString(),
        payload: {
          totalItems: items.length,
          replayCacheHits,
          remoteSubmitted,
          batchIds,
          totalCostUsd,
        },
      });
    }

    return {
      results,
      replayCacheHits,
      remoteSubmitted,
      totalCostUsd,
      batchIds,
    };
  }
}
