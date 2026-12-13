/**
 * Bounded-concurrency sharded async scheduler with per-provider token-bucket
 * rate limiting, 429/5xx exponential backoff with jitter, and event-driven
 * agent activation (never polling idle agents).
 */

import { createSeededRng } from "@agent-workspace/utils";
import { ProviderHttpError, parseRetryAfterMs } from "./providers.js";

// ============================================================================
// Per-Provider Token-Bucket Rate Limiter
// ============================================================================

/**
 * Configuration for a single provider's token-bucket rate limiter.
 */
export interface TokenBucketConfig {
  /** Sustained request refill rate per second */
  requestsPerSecond: number;
  /** Maximum burst capacity in requests (defaults to `max(1, ceil(requestsPerSecond))`) */
  burstCapacity?: number;
  /** Optional token-per-minute budget (estimated tokens deducted on acquire) */
  tokensPerMinute?: number;
}

/**
 * Token-bucket rate limiter enforcing per-provider RPS and optional TPM bounds.
 */
export class TokenBucketRateLimiter {
  private requestTokens: number;
  private readonly burstCapacity: number;
  private readonly requestsPerSecond: number;
  private readonly tokensPerMinute?: number;
  private llmTokenBudget: number;
  private lastRefillMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    config: TokenBucketConfig,
    deps?: { now?: () => number; sleep?: (ms: number) => Promise<void> }
  ) {
    this.requestsPerSecond = Math.max(0.01, config.requestsPerSecond);
    this.burstCapacity = Math.max(1, config.burstCapacity ?? Math.ceil(this.requestsPerSecond));
    this.tokensPerMinute = config.tokensPerMinute;
    this.requestTokens = this.burstCapacity;
    this.llmTokenBudget = config.tokensPerMinute ?? Number.POSITIVE_INFINITY;
    this.now = deps?.now ?? (() => Date.now());
    this.sleep = deps?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.lastRefillMs = this.now();
  }

  private refill(): void {
    const current = this.now();
    const elapsedSec = Math.max(0, (current - this.lastRefillMs) / 1000);
    if (elapsedSec <= 0) return;
    this.lastRefillMs = current;

    this.requestTokens = Math.min(
      this.burstCapacity,
      this.requestTokens + elapsedSec * this.requestsPerSecond
    );

    if (this.tokensPerMinute !== undefined) {
      this.llmTokenBudget = Math.min(
        this.tokensPerMinute,
        this.llmTokenBudget + (elapsedSec / 60) * this.tokensPerMinute
      );
    }
  }

  /**
   * Wait until 1 request token (and optional `estimatedTokens`) is available.
   */
  async acquire(estimatedTokens = 0, signal?: AbortSignal): Promise<void> {
    const step = async (): Promise<void> => {
      while (true) {
        if (signal?.aborted) {
          throw new Error("Scheduler aborted while awaiting rate-limit token");
        }
        this.refill();

        const reqReady = this.requestTokens >= 1;
        const tokReady =
          this.tokensPerMinute === undefined ||
          estimatedTokens <= 0 ||
          this.llmTokenBudget >= Math.min(estimatedTokens, this.tokensPerMinute);

        if (reqReady && tokReady) {
          this.requestTokens -= 1;
          if (this.tokensPerMinute !== undefined && estimatedTokens > 0) {
            this.llmTokenBudget = Math.max(0, this.llmTokenBudget - estimatedTokens);
          }
          return;
        }

        let waitMs = 10;
        if (!reqReady) {
          const needed = 1 - this.requestTokens;
          waitMs = Math.max(waitMs, Math.ceil((needed / this.requestsPerSecond) * 1000));
        }
        if (!tokReady && this.tokensPerMinute !== undefined) {
          const target = Math.min(estimatedTokens, this.tokensPerMinute);
          const needed = target - this.llmTokenBudget;
          waitMs = Math.max(waitMs, Math.ceil((needed / this.tokensPerMinute) * 60_000));
        }

        await this.sleep(waitMs);
      }
    };

    const next = this.queue.then(step, step);
    this.queue = next.catch(() => {});
    return next;
  }
}

// ============================================================================
// 429 & 5xx Exponential Backoff with Jitter
// ============================================================================

/**
 * Retry and exponential backoff configuration for transient provider failures.
 */
export interface RetryPolicy {
  /** Maximum retry attempts after initial failure (default: 4) */
  maxRetries: number;
  /** Initial backoff delay in milliseconds (default: 250) */
  baseDelayMs: number;
  /** Maximum backoff delay ceiling in milliseconds (default: 16_000) */
  maxDelayMs: number;
  /** Optional deterministic RNG seed for jitter */
  jitterSeed?: number;
}

/**
 * Default retry policy for 429 & 5xx provider responses.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 4,
  baseDelayMs: 250,
  maxDelayMs: 16_000,
};

/**
 * Extract HTTP status code and optional `Retry-After` delay from any provider error.
 */
export function inspectProviderError(error: unknown): {
  retryable: boolean;
  status?: number;
  retryAfterMs?: number;
} {
  if (error instanceof ProviderHttpError) {
    const retryable = error.status === 429 || (error.status >= 500 && error.status < 600);
    return { retryable, status: error.status, retryAfterMs: error.retryAfterMs };
  }

  if (error && typeof error === "object") {
    const errObj = error as {
      status?: number;
      statusCode?: number;
      code?: string;
      headers?: { get?: (name: string) => string | null } | Record<string, string>;
    };
    const status = errObj.status ?? errObj.statusCode;
    if (typeof status === "number") {
      const retryable = status === 429 || (status >= 500 && status < 600);
      let retryAfterHeader: string | null | undefined;
      if (errObj.headers) {
        if (typeof (errObj.headers as { get?: unknown }).get === "function") {
          retryAfterHeader = (errObj.headers as { get: (n: string) => string | null }).get(
            "retry-after"
          );
        } else {
          const rec = errObj.headers as Record<string, string>;
          retryAfterHeader = rec["retry-after"] ?? rec["Retry-After"];
        }
      }
      return {
        retryable,
        status,
        retryAfterMs: parseRetryAfterMs(retryAfterHeader),
      };
    }

    const transientCodes = new Set(["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"]);
    if (errObj.code && transientCodes.has(errObj.code)) {
      return { retryable: true };
    }
  }

  return { retryable: false };
}

/**
 * Execute `fn` with 429 & 5xx exponential backoff + jitter.
 */
export async function executeWithRetry<T>(
  fn: () => Promise<T>,
  policy: Partial<RetryPolicy> = {},
  deps?: {
    sleep?: (ms: number) => Promise<void>;
    rng?: () => number;
    signal?: AbortSignal;
    onRetry?: (info: { attempt: number; delayMs: number; status?: number; error: unknown }) => void;
  }
): Promise<{ value: T; retries: number }> {
  const maxRetries = policy.maxRetries ?? DEFAULT_RETRY_POLICY.maxRetries;
  const baseDelayMs = policy.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs;
  const maxDelayMs = policy.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs;
  const sleep = deps?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const rng =
    deps?.rng ?? (policy.jitterSeed !== undefined ? createSeededRng(policy.jitterSeed) : Math.random);

  let attempt = 0;
  while (true) {
    if (deps?.signal?.aborted) {
      throw new Error("Execution aborted");
    }
    try {
      const value = await fn();
      return { value, retries: attempt };
    } catch (error) {
      const info = inspectProviderError(error);
      if (!info.retryable || attempt >= maxRetries) {
        throw error;
      }

      const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
      const jittered = Math.round(expDelay * (0.5 + rng() * 0.5));
      const delayMs =
        info.retryAfterMs !== undefined
          ? Math.min(maxDelayMs, Math.max(info.retryAfterMs, jittered))
          : jittered;

      attempt += 1;
      deps?.onRetry?.({ attempt, delayMs, status: info.status, error });
      await sleep(delayMs);
    }
  }
}

// ============================================================================
// Event-Driven Sharded FleetScheduler
// ============================================================================

/**
 * Activation event types that wake a specific agent without polling idle agents.
 */
export type ActivationEventKind =
  | "contract_assigned"
  | "blackboard_update"
  | "message_received"
  | "jury_summons"
  | "escalation";

/**
 * Event-driven unit of work enqueued into `FleetScheduler`.
 */
export interface ScheduledWorkItem<T = unknown> {
  /** Unique work item ID (e.g., contract ID) */
  id: string;
  /** Target agent ID awakened by this event */
  agentId: string;
  /** Activation trigger kind */
  kind: ActivationEventKind;
  /** Provider ID used to select the matching token-bucket rate limiter */
  providerId?: string;
  /** Optional estimated token weight for TPM rate limiting */
  estimatedTokens?: number;
  /** Async task execution function */
  run: () => Promise<T>;
}

/**
 * Outcome recorded for one executed `ScheduledWorkItem`.
 */
export interface ScheduledWorkOutcome<T = unknown> {
  id: string;
  agentId: string;
  kind: ActivationEventKind;
  success: boolean;
  value?: T;
  error?: unknown;
  retries: number;
  durationMs: number;
}

/**
 * Configuration options for `FleetScheduler`.
 */
export interface FleetSchedulerOptions {
  /** Hard global upper bound on concurrently executing tasks */
  maxConcurrentTasks: number;
  /** Number of worker shards (defaults to `min(maxConcurrentTasks, 8)`) */
  shardCount?: number;
  /** Per-provider token-bucket rate-limit configurations */
  rateLimits?: Record<string, TokenBucketConfig>;
  /** Retry & exponential backoff policy for 429 / 5xx failures */
  retryPolicy?: Partial<RetryPolicy>;
  /** Injectable clock for deterministic tests */
  now?: () => number;
  /** Injectable sleep function for deterministic tests */
  sleep?: (ms: number) => Promise<void>;
  /** Optional abort signal for mid-cycle preemption */
  signal?: AbortSignal;
  /** Optional callback fired on every retry */
  onRetry?: (info: {
    workId: string;
    agentId: string;
    attempt: number;
    delayMs: number;
    status?: number;
  }) => void;
}

/**
 * Runtime telemetry snapshot from `FleetScheduler`.
 */
export interface FleetSchedulerStats {
  maxConcurrentTasks: number;
  shardCount: number;
  peakConcurrency: number;
  currentConcurrency: number;
  totalExecuted: number;
  totalSucceeded: number;
  totalFailed: number;
  totalRetries: number;
  activatedAgentIds: string[];
}

function hashAgentToShard(agentId: string, shardCount: number): number {
  let hash = 2166136261;
  for (let i = 0; i < agentId.length; i++) {
    hash ^= agentId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % shardCount;
}

/**
 * Event-driven, sharded bounded-concurrency worker pool honoring
 * `maxConcurrentTasks`, per-provider token buckets, and 429/5xx exponential
 * backoff with jitter. Idle agents are never polled.
 */
export class FleetScheduler {
  private readonly maxConcurrentTasks: number;
  private readonly shardCount: number;
  private readonly shards: Array<Array<ScheduledWorkItem<unknown>>>;
  private readonly limiters = new Map<string, TokenBucketRateLimiter>();
  private readonly retryPolicy: Partial<RetryPolicy>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly signal?: AbortSignal;
  private readonly onRetry?: FleetSchedulerOptions["onRetry"];
  private readonly rng: () => number;

  private activeGlobal = 0;
  private peakConcurrency = 0;
  private totalExecuted = 0;
  private totalSucceeded = 0;
  private totalFailed = 0;
  private totalRetries = 0;
  private readonly activatedAgents = new Set<string>();
  private readonly globalWaiters: Array<() => void> = [];

  constructor(options: FleetSchedulerOptions) {
    this.maxConcurrentTasks = Math.max(1, options.maxConcurrentTasks);
    this.shardCount = Math.max(1, options.shardCount ?? Math.min(this.maxConcurrentTasks, 8));
    this.shards = Array.from({ length: this.shardCount }, () => []);
    this.retryPolicy = options.retryPolicy ?? {};
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.signal = options.signal;
    this.onRetry = options.onRetry;
    this.rng =
      this.retryPolicy.jitterSeed !== undefined
        ? createSeededRng(this.retryPolicy.jitterSeed)
        : Math.random;

    for (const [providerId, cfg] of Object.entries(options.rateLimits ?? {})) {
      this.limiters.set(
        providerId,
        new TokenBucketRateLimiter(cfg, { now: this.now, sleep: this.sleep })
      );
    }
  }

  /**
   * Enqueue an event-driven activation item into the shard assigned to `item.agentId`.
   */
  enqueue<T>(item: ScheduledWorkItem<T>): void {
    const shardIdx = hashAgentToShard(item.agentId, this.shardCount);
    this.shards[shardIdx].push(item as ScheduledWorkItem<unknown>);
  }

  /**
   * Enqueue a batch of activation items across shards.
   */
  enqueueAll<T>(items: Array<ScheduledWorkItem<T>>): void {
    for (const item of items) {
      this.enqueue(item);
    }
  }

  private async acquireGlobalSlot(): Promise<void> {
    if (this.activeGlobal < this.maxConcurrentTasks) {
      this.activeGlobal += 1;
      if (this.activeGlobal > this.peakConcurrency) {
        this.peakConcurrency = this.activeGlobal;
      }
      return;
    }

    await new Promise<void>((resolve) => {
      this.globalWaiters.push(() => {
        this.activeGlobal += 1;
        if (this.activeGlobal > this.peakConcurrency) {
          this.peakConcurrency = this.activeGlobal;
        }
        resolve();
      });
    });
  }

  private releaseGlobalSlot(): void {
    this.activeGlobal -= 1;
    const next = this.globalWaiters.shift();
    if (next) next();
  }

  /**
   * Drain all currently enqueued activations across shards in parallel while
   * strictly honoring `maxConcurrentTasks` and per-provider token buckets.
   */
  async drain<T = unknown>(
    onOutcome?: (outcome: ScheduledWorkOutcome<T>) => void | Promise<void>
  ): Promise<Array<ScheduledWorkOutcome<T>>> {
    const outcomes: Array<ScheduledWorkOutcome<T>> = [];

    const runShardWorker = async (shardIdx: number): Promise<void> => {
      const queue = this.shards[shardIdx];
      while (queue.length > 0) {
        if (this.signal?.aborted) {
          break;
        }
        const item = queue.shift();
        if (!item) break;

        await this.acquireGlobalSlot();
        if (this.signal?.aborted) {
          this.releaseGlobalSlot();
          break;
        }
        const start = this.now();
        let outcome: ScheduledWorkOutcome<T>;
        try {
          this.activatedAgents.add(item.agentId);

          const limiter = item.providerId ? this.limiters.get(item.providerId) : undefined;
          const { value, retries } = await executeWithRetry(
            async () => {
              if (limiter) {
                await limiter.acquire(item.estimatedTokens ?? 0, this.signal);
              }
              return item.run() as Promise<T>;
            },
            this.retryPolicy,
            {
              sleep: this.sleep,
              rng: this.rng,
              signal: this.signal,
              onRetry: (info) => {
                this.totalRetries += 1;
                this.onRetry?.({
                  workId: item.id,
                  agentId: item.agentId,
                  attempt: info.attempt,
                  delayMs: info.delayMs,
                  status: info.status,
                });
              },
            }
          );

          this.totalExecuted += 1;
          this.totalSucceeded += 1;
          outcome = {
            id: item.id,
            agentId: item.agentId,
            kind: item.kind,
            success: true,
            value,
            retries,
            durationMs: Math.max(0, this.now() - start),
          };
        } catch (error) {
          this.totalExecuted += 1;
          this.totalFailed += 1;
          outcome = {
            id: item.id,
            agentId: item.agentId,
            kind: item.kind,
            success: false,
            error,
            retries: 0,
            durationMs: Math.max(0, this.now() - start),
          };
        }

        try {
          outcomes.push(outcome);
          if (onOutcome) {
            await onOutcome(outcome);
          }
        } finally {
          this.releaseGlobalSlot();
        }
      }
    };

    // Launch worker coroutines per non-empty shard (up to maxConcurrentTasks per shard)
    const workers: Array<Promise<void>> = [];
    for (let s = 0; s < this.shardCount; s++) {
      const queueLen = this.shards[s].length;
      if (queueLen === 0) continue;
      const shardWorkers = Math.min(queueLen, this.maxConcurrentTasks);
      for (let w = 0; w < shardWorkers; w++) {
        workers.push(runShardWorker(s));
      }
    }

    await Promise.all(workers);
    return outcomes;
  }

  /**
   * Return runtime concurrency, retry, and activation telemetry.
   */
  getStats(): FleetSchedulerStats {
    return {
      maxConcurrentTasks: this.maxConcurrentTasks,
      shardCount: this.shardCount,
      peakConcurrency: this.peakConcurrency,
      currentConcurrency: this.activeGlobal,
      totalExecuted: this.totalExecuted,
      totalSucceeded: this.totalSucceeded,
      totalFailed: this.totalFailed,
      totalRetries: this.totalRetries,
      activatedAgentIds: [...this.activatedAgents],
    };
  }
}
