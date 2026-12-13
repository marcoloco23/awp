/**
 * Exact `(promptHash, seed) -> response` cache for bit-for-bit trajectory replay.
 *
 * Wraps any `LlmProvider` or `BatchExecutionRunner` so repeated experiment runs
 * with the same compiled prompt and RNG seed reproduce bit-identical responses
 * with zero network calls and zero token spend.
 */

import { createHash } from "node:crypto";
import { canonicalJson, type SocietyStore } from "@agent-workspace/store";
import type {
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmProvider,
} from "./providers.js";

/**
 * Stored replay cache entry keyed by `(promptHash, seed)`.
 */
export interface ReplayCacheEntry {
  replayKey: string;
  promptHash: string;
  seed?: number;
  cachedAt: string;
  response: LlmCompletionResponse;
}

/**
 * Storage interface for exact `(promptHash, seed) -> response` replay caches.
 */
export interface PromptReplayCache {
  get(promptHash: string, seed?: number): Promise<LlmCompletionResponse | null>;
  set(promptHash: string, seed: number | undefined, response: LlmCompletionResponse): Promise<void>;
  has(promptHash: string, seed?: number): Promise<boolean>;
  size(): Promise<number>;
}

/**
 * Compute a deterministic SHA-256 prompt hash over the canonical semantic fields
 * of an `LlmCompletionRequest` (ignoring transient fields like `timeoutMs`).
 */
export function computePromptHash(request: LlmCompletionRequest): string {
  const payload = canonicalJson({
    model: request.model,
    staticPrefix: request.staticPrefix,
    dynamicContext: request.dynamicContext ?? "",
    messages: request.messages,
    tools: request.tools ?? [],
    responseFormat: request.responseFormat ?? null,
    maxTokens: request.maxTokens ?? null,
    temperature: request.temperature ?? null,
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Compute the composite cache key combining `promptHash` and `seed`.
 */
export function computeReplayKey(promptHash: string, seed?: number): string {
  return createHash("sha256")
    .update(`${promptHash}:${seed === undefined ? "unseeded" : String(seed)}`, "utf8")
    .digest("hex");
}

function cloneResponse(response: LlmCompletionResponse): LlmCompletionResponse {
  return structuredClone(response);
}

/**
 * In-memory `(promptHash, seed) -> response` replay cache with JSON serialization.
 */
export class MemoryReplayCache implements PromptReplayCache {
  private readonly entries = new Map<string, ReplayCacheEntry>();

  async get(promptHash: string, seed?: number): Promise<LlmCompletionResponse | null> {
    const key = computeReplayKey(promptHash, seed);
    const entry = this.entries.get(key);
    return entry ? cloneResponse(entry.response) : null;
  }

  async set(
    promptHash: string,
    seed: number | undefined,
    response: LlmCompletionResponse
  ): Promise<void> {
    const replayKey = computeReplayKey(promptHash, seed);
    this.entries.set(replayKey, {
      replayKey,
      promptHash,
      seed,
      cachedAt: new Date().toISOString(),
      response: cloneResponse(response),
    });
  }

  async has(promptHash: string, seed?: number): Promise<boolean> {
    return this.entries.has(computeReplayKey(promptHash, seed));
  }

  async size(): Promise<number> {
    return this.entries.size;
  }

  /** Export all cached entries as a deterministic JSON string. */
  exportJson(): string {
    const ordered = [...this.entries.values()].sort((a, b) =>
      a.replayKey.localeCompare(b.replayKey)
    );
    return JSON.stringify(ordered, null, 2);
  }

  /** Import previously exported replay entries into this cache. */
  importJson(raw: string): number {
    const parsed = JSON.parse(raw) as ReplayCacheEntry[];
    for (const entry of parsed) {
      this.entries.set(entry.replayKey, {
        ...entry,
        response: cloneResponse(entry.response),
      });
    }
    return parsed.length;
  }
}

/**
 * Durable `SocietyStore`-backed `(promptHash, seed) -> response` replay cache.
 * Persists entries under `documents` with key prefix `replay-cache/`.
 */
export class StoreReplayCache implements PromptReplayCache {
  private readonly keyPrefix: string;

  constructor(
    private readonly store: SocietyStore,
    keyPrefix = "replay-cache/"
  ) {
    this.keyPrefix = keyPrefix;
  }

  private docKey(promptHash: string, seed?: number): string {
    return `${this.keyPrefix}${computeReplayKey(promptHash, seed)}.json`;
  }

  async get(promptHash: string, seed?: number): Promise<LlmCompletionResponse | null> {
    const doc = await this.store.documents.get(this.docKey(promptHash, seed));
    if (!doc) return null;
    const entry = JSON.parse(doc.body) as ReplayCacheEntry;
    return cloneResponse(entry.response);
  }

  async set(
    promptHash: string,
    seed: number | undefined,
    response: LlmCompletionResponse
  ): Promise<void> {
    const replayKey = computeReplayKey(promptHash, seed);
    const now = new Date().toISOString();
    const entry: ReplayCacheEntry = {
      replayKey,
      promptHash,
      seed,
      cachedAt: now,
      response: cloneResponse(response),
    };
    await this.store.documents.upsert({
      key: this.docKey(promptHash, seed),
      docType: "replay-cache-entry",
      frontmatter: {
        replayKey,
        promptHash,
        ...(seed !== undefined ? { seed } : {}),
        model: response.model,
        provider: response.provider,
      },
      body: JSON.stringify(entry),
      updatedAt: now,
    });
  }

  async has(promptHash: string, seed?: number): Promise<boolean> {
    const doc = await this.store.documents.get(this.docKey(promptHash, seed));
    return doc !== null;
  }

  async size(): Promise<number> {
    const docs = await this.store.documents.list(this.keyPrefix);
    return docs.length;
  }
}

/**
 * Transparent `LlmProvider` decorator that serves exact `(promptHash, seed)`
 * cache hits without touching the underlying provider.
 */
export class ReplayCachingLlmProvider implements LlmProvider {
  readonly id: string;
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly inner: LlmProvider,
    private readonly cache: PromptReplayCache,
    private readonly defaultSeed?: number
  ) {
    this.id = inner.id;
  }

  /** Return replay cache hit/miss counters. */
  getStats(): { hits: number; misses: number } {
    return { hits: this.hits, misses: this.misses };
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const seed = request.seed ?? this.defaultSeed;
    const promptHash = computePromptHash(request);
    const cached = await this.cache.get(promptHash, seed);

    if (cached) {
      this.hits += 1;
      return {
        ...cached,
        fromReplayCache: true,
        latencyMs: 0,
      };
    }

    this.misses += 1;
    const fresh = await this.inner.complete(request);
    await this.cache.set(promptHash, seed, fresh);
    return {
      ...fresh,
      fromReplayCache: false,
    };
  }
}
