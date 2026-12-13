import { describe, it, expect, vi } from "vitest";
import { SqliteStore } from "@agent-workspace/store";
import {
  AnthropicBatchAdapter,
  BatchExecutionRunner,
  OpenAIBatchAdapter,
} from "./batch.js";
import type { LlmCompletionRequest, LlmCompletionResponse, LlmProvider } from "./providers.js";
import {
  MemoryReplayCache,
  ReplayCachingLlmProvider,
  StoreReplayCache,
} from "./replay-cache.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Batch API execution mode (OpenAI & Anthropic, 50% discount)", () => {
  it("OpenAIBatchAdapter uploads JSONL, polls to completion, and applies 50% batch discount", async () => {
    let pollCount = 0;
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/files") && init?.method === "POST") {
        return jsonResponse({ id: "file-in-1" });
      }
      if (url.endsWith("/batches") && init?.method === "POST") {
        return jsonResponse({ id: "batch-oa-1", status: "in_progress" });
      }
      if (url.endsWith("/batches/batch-oa-1") && init?.method === "GET") {
        pollCount += 1;
        return jsonResponse({
          id: "batch-oa-1",
          status: pollCount >= 1 ? "completed" : "in_progress",
          output_file_id: "file-out-1",
          request_counts: { total: 1 },
        });
      }
      if (url.endsWith("/files/file-out-1/content")) {
        const line = JSON.stringify({
          custom_id: "task-1",
          response: {
            status_code: 200,
            body: {
              model: "gpt-4o-mini",
              choices: [
                { finish_reason: "stop", message: { content: "batch answer 1" } },
              ],
              usage: {
                prompt_tokens: 1_000_000,
                completion_tokens: 100_000,
                prompt_tokens_details: { cached_tokens: 0 },
              },
            },
          },
        });
        return new Response(`${line}\n`, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const adapter = new OpenAIBatchAdapter({
      apiKey: "sk-test",
      fetch: mockFetch as unknown as typeof fetch,
    });
    const replayCache = new MemoryReplayCache();
    const runner = new BatchExecutionRunner({
      adapters: { openai: adapter },
      replayCache,
      pollIntervalMs: 1,
      sleep: async () => {},
    });

    const req: LlmCompletionRequest = {
      model: "gpt-4o-mini",
      staticPrefix: "STATIC",
      messages: [{ role: "user", content: "Solve task 1" }],
      seed: 7,
    };

    const wave1 = await runner.executeWave([
      { customId: "task-1", provider: "openai", request: req, seed: 7 },
    ]);

    expect(wave1.remoteSubmitted).toBe(1);
    expect(wave1.replayCacheHits).toBe(0);
    const res1 = wave1.results.get("task-1")!;
    expect(res1.success).toBe(true);
    expect(res1.response?.content).toBe("batch answer 1");
    // Standard gpt-4o-mini: (1M * 0.15 + 0.1M * 0.60) = $0.21; Batch 50% discount = $0.105
    expect(res1.response?.costUsd).toBeCloseTo(0.105, 6);

    // Second wave with same (promptHash, seed) replays bit-for-bit with ZERO remote HTTP calls
    mockFetch.mockClear();
    const wave2 = await runner.executeWave([
      { customId: "task-1", provider: "openai", request: req, seed: 7 },
    ]);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(wave2.replayCacheHits).toBe(1);
    expect(wave2.remoteSubmitted).toBe(0);
    expect(wave2.results.get("task-1")?.response?.content).toBe("batch answer 1");
    expect(wave2.results.get("task-1")?.response?.fromReplayCache).toBe(true);
  });

  it("AnthropicBatchAdapter preserves ephemeral cache breakpoints and 50% batch discount", async () => {
    let submittedPayload: Record<string, unknown> = {};
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/messages/batches") && init?.method === "POST") {
        submittedPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({ id: "msgbatch_1", processing_status: "in_progress" });
      }
      if (url.endsWith("/v1/messages/batches/msgbatch_1")) {
        return jsonResponse({
          id: "msgbatch_1",
          processing_status: "ended",
          results_url: "https://api.anthropic.com/v1/messages/batches/msgbatch_1/results",
        });
      }
      if (url.endsWith("/results")) {
        const line = JSON.stringify({
          custom_id: "ant-1",
          result: {
            type: "succeeded",
            message: {
              model: "claude-3-5-haiku-latest",
              stop_reason: "end_turn",
              content: [{ type: "text", text: "anthropic batch reply" }],
              usage: {
                input_tokens: 200_000,
                cache_read_input_tokens: 800_000,
                cache_creation_input_tokens: 0,
                output_tokens: 100_000,
              },
            },
          },
        });
        return new Response(`${line}\n`, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const adapter = new AnthropicBatchAdapter({
      apiKey: "ant-test",
      fetch: mockFetch as unknown as typeof fetch,
    });
    const runner = new BatchExecutionRunner({
      adapters: { anthropic: adapter },
      sleep: async () => {},
    });

    const wave = await runner.executeWave([
      {
        customId: "ant-1",
        provider: "anthropic",
        request: {
          model: "claude-3-5-haiku-latest",
          staticPrefix: "STATIC RULEBOOK",
          messages: [{ role: "user", content: "Evaluate" }],
        },
      },
    ]);

    const sentReqs = submittedPayload.requests as Array<{
      params: { system: Array<{ cache_control?: { type: string } }> };
    }>;
    expect(sentReqs[0].params.system[0].cache_control).toEqual({ type: "ephemeral" });

    const item = wave.results.get("ant-1")!;
    expect(item.success).toBe(true);
    expect(item.response?.usage.inputTokens).toBe(1_000_000);
    expect(item.response?.usage.cachedInputTokens).toBe(800_000);
    // Standard: (200k*0.80 + 800k*0.08 + 100k*4.00)/1e6 = (0.16 + 0.064 + 0.40) = 0.624; Batch 50% = 0.312
    expect(item.response?.costUsd).toBeCloseTo(0.312, 6);
  });
});

describe("Exact (promptHash, seed) -> response replay cache", () => {
  it("replays bit-for-bit identical trajectories from StoreReplayCache with zero provider calls", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      let counter = 0;
      const liveProvider: LlmProvider = {
        id: "mock-live",
        async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
          counter += 1;
          return {
            content: `response-${counter}-seed-${req.seed}`,
            toolCalls: [],
            finishReason: "stop",
            usage: { inputTokens: 500, cachedInputTokens: 450, outputTokens: 50, totalTokens: 550 },
            costUsd: 0.0001,
            model: req.model,
            provider: "mock-live",
            latencyMs: 12,
          };
        },
      };

      const cache = new StoreReplayCache(store);
      const cachedProvider = new ReplayCachingLlmProvider(liveProvider, cache);

      const reqA: LlmCompletionRequest = {
        model: "gpt-4o-mini",
        staticPrefix: "CONSTITUTION",
        messages: [{ role: "user", content: "step 1" }],
        seed: 101,
      };
      const reqB: LlmCompletionRequest = {
        model: "gpt-4o-mini",
        staticPrefix: "CONSTITUTION",
        messages: [{ role: "user", content: "step 2" }],
        seed: 101,
      };

      // Trajectory 1 (live)
      const traj1 = [await cachedProvider.complete(reqA), await cachedProvider.complete(reqB)];
      expect(counter).toBe(2);

      // Trajectory 2 (fresh wrapper over same durable StoreReplayCache)
      const replayOnlyProvider = new ReplayCachingLlmProvider(
        {
          id: "mock-live",
          async complete() {
            throw new Error("Should not hit network on replay!");
          },
        },
        cache
      );
      const traj2 = [
        await replayOnlyProvider.complete(reqA),
        await replayOnlyProvider.complete(reqB),
      ];

      expect(traj2.map((r) => r.content)).toEqual(traj1.map((r) => r.content));
      expect(traj2.every((r) => r.fromReplayCache === true)).toBe(true);

      // Different seed produces a cache miss and distinct trajectory
      const diffSeed = await cachedProvider.complete({ ...reqA, seed: 202 });
      expect(diffSeed.fromReplayCache).toBe(false);
      expect(diffSeed.content).toContain("seed-202");
      expect(counter).toBe(3);
    } finally {
      await store.close();
    }
  });
});
