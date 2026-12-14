import { describe, it, expect, vi } from "vitest";
import {
  AnthropicProvider,
  OpenAICompatibleProvider,
  OpenAIProvider,
  ProviderHttpError,
  createOpenAICompatibleProvider,
} from "./providers.js";
import {
  calculateUsageCost,
  computeCacheHitRatio,
  getModelPricing,
  registerModelPricing,
} from "./pricing.js";
import { compileAgentPrompt, PrefixCacheTracker } from "./prompt-compiler.js";
import { WORKER_KERNEL_TOOLS } from "./worker-kernel.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("Model-keyed pricing table & exact USD calculation", () => {
  it("prices current Luna and Astra usage including cache writes", () => {
    expect(calculateUsageCost("gpt-6-luna", { inputTokens: 1000000, cachedInputTokens: 200000, cacheCreationTokens: 100000, outputTokens: 1000000 }).totalCostUsd).toBeCloseTo(0.5845);
    expect(calculateUsageCost("gpt-6.3-astra", { inputTokens: 1000000, outputTokens: 1000000 }).totalCostUsd).toBe(48);
  });

  it("computes exact separate input, cachedInput, cacheWrite, and output USD spend", () => {
    // OpenAI gpt-4o-mini: input=0.15, cachedInput=0.075, output=0.60 per 1M
    const oa = calculateUsageCost("gpt-4o-mini", {
      inputTokens: 1_000_000,
      cachedInputTokens: 900_000,
      outputTokens: 100_000,
    });
    // 100k uncached * 0.15 + 900k cached * 0.075 + 100k output * 0.60
    expect(oa.uncachedInputTokens).toBe(100_000);
    expect(oa.inputCostUsd).toBeCloseTo(0.015, 6);
    expect(oa.cachedInputCostUsd).toBeCloseTo(0.0675, 6);
    expect(oa.outputCostUsd).toBeCloseTo(0.06, 6);
    expect(oa.totalCostUsd).toBeCloseTo(0.1425, 6);

    // 50% Batch API discount
    const oaBatch = calculateUsageCost(
      "gpt-4o-mini",
      { inputTokens: 1_000_000, cachedInputTokens: 900_000, outputTokens: 100_000 },
      { batch: true }
    );
    expect(oaBatch.totalCostUsd).toBeCloseTo(0.07125, 6);
    expect(oaBatch.batchDiscountApplied).toBe(0.5);

    // Anthropic claude-3-5-haiku-latest: input=0.80, cachedInput=0.08, cacheWrite=1.00, output=4.00
    const ant = calculateUsageCost("claude-3-5-haiku-latest", {
      inputTokens: 1_000_000,
      cachedInputTokens: 800_000,
      cacheCreationTokens: 100_000,
      outputTokens: 50_000,
    });
    expect(ant.uncachedInputTokens).toBe(100_000);
    expect(ant.inputCostUsd).toBeCloseTo(0.08, 6);
    expect(ant.cachedInputCostUsd).toBeCloseTo(0.064, 6);
    expect(ant.cacheWriteCostUsd).toBeCloseTo(0.1, 6);
    expect(ant.outputCostUsd).toBeCloseTo(0.2, 6);
    expect(ant.totalCostUsd).toBeCloseTo(0.444, 6);
  });

  it("resolves provider-prefixed models, dated snapshots, and custom registrations", () => {
    expect(getModelPricing("openai/gpt-4o-mini").input).toBe(0.15);
    expect(getModelPricing("gpt-4o-mini-2024-07-18").input).toBe(0.15);

    registerModelPricing("custom/qwen-fleet-3b", {
      input: 0.02,
      cachedInput: 0.005,
      output: 0.05,
      batchDiscount: 0.5,
      provider: "vllm",
      tier: "cheap",
    });
    expect(getModelPricing("custom/qwen-fleet-3b").input).toBe(0.02);
  });
});

describe("Provider adapter contract tests with mocked HTTP", () => {
  it.each(["gpt-6-luna", "gpt-6.3-astra", "gpt-5.1"])("uses supported completion parameters for %s", async (model) => {
    let body: Record<string, unknown> = {};
    const provider = new OpenAIProvider({
      apiKey: "test-key",
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body));
        return jsonResponse({
          model,
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        });
      },
    });
    await provider.complete({ model, staticPrefix: "", messages: [{ role: "user", content: "Hello" }], maxTokens: 256, temperature: 0 });
    expect(body.max_completion_tokens).toBe(256);
    expect(body).not.toHaveProperty("max_tokens");
    expect(body.reasoning_effort).toBe(model.includes("astra") ? "low" : "none");
    if (model.includes("astra")) expect(body).not.toHaveProperty("temperature");
    else expect(body.temperature).toBe(0);
  });

  it("OpenAIProvider sends frozen staticPrefix, prompt_cache_key, strict schema, and computes exact USD", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return jsonResponse({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1700000000,
        model: "gpt-4o-mini",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: {
                    name: "task_submit",
                    arguments: JSON.stringify({ summary: "verified", confidence: 0.65 }),
                  },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 2000,
          completion_tokens: 100,
          total_tokens: 2100,
          prompt_tokens_details: { cached_tokens: 1800 },
        },
      });
    });

    const provider = new OpenAIProvider({
      apiKey: "sk-test",
      fetch: mockFetch as unknown as typeof fetch,
    });

    const res = await provider.complete({
      model: "gpt-4o-mini",
      staticPrefix: "STATIC RULEBOOK PREFIX",
      dynamicContext: "DYNAMIC DELTA",
      messages: [{ role: "user", content: "Complete contract" }],
      tools: WORKER_KERNEL_TOOLS,
      cacheKey: "cell-a:abc123",
      seed: 42,
      responseFormat: {
        name: "test_schema",
        schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
        strict: true,
      },
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(capturedUrl).toContain("/chat/completions");
    expect(capturedBody.prompt_cache_key).toBe("cell-a:abc123");
    expect(capturedBody.seed).toBe(42);
    expect((capturedBody.messages as Array<{ role: string; content: string }>)[0]).toEqual({
      role: "system",
      content: "STATIC RULEBOOK PREFIX",
    });
    expect(capturedBody.response_format).toMatchObject({ type: "json_schema" });
    const sentTools = capturedBody.tools as Array<{function: {parameters: {properties: Record<string, unknown>; required: string[]}}}>;
    for (const tool of sentTools) {
      expect(tool.function.parameters.required).toEqual(Object.keys(tool.function.parameters.properties));
    }
    expect(sentTools[0].function.parameters.properties.channel).toMatchObject({anyOf: [{type: "string"}, {type: "null"}]});

    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].parsedArguments).toEqual({ summary: "verified", confidence: 0.65 });
    expect(res.usage.inputTokens).toBe(2000);
    expect(res.usage.cachedInputTokens).toBe(1800);
    expect(computeCacheHitRatio(res.usage)).toBeCloseTo(0.9, 6);
    // (200 * 0.15 + 1800 * 0.075 + 100 * 0.60) / 1e6 = (30 + 135 + 60) / 1e6 = 0.000225
    expect(res.costUsd).toBeCloseTo(0.000225, 9);
  });

  it("OpenAICompatibleProvider supports custom baseURL presets, headers, malformed tool JSON, and 429 Retry-After", async () => {
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.includes("openrouter.ai")) {
        expect(headers.get("authorization")).toBe("Bearer or-key");
        expect(headers.get("x-title")).toBe("AWP-Fleet");
        return jsonResponse({
          model: "qwen/qwen-2.5-7b-instruct",
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc_bad",
                    type: "function",
                    function: { name: "artifact_write", arguments: "{broken json" },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 50,
            prompt_tokens_details: { cached_tokens: 850 },
          },
        });
      }
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "3" },
      });
    });

    const openrouter = createOpenAICompatibleProvider("openrouter", {
      apiKey: "or-key",
      defaultHeaders: { "X-Title": "AWP-Fleet" },
      fetch: mockFetch as unknown as typeof fetch,
    });

    const res = await openrouter.complete({
      model: "qwen/qwen-2.5-7b-instruct",
      staticPrefix: "RULEBOOK",
      messages: [{ role: "user", content: "hi" }],
      tools: WORKER_KERNEL_TOOLS,
    });

    expect(res.provider).toBe("openrouter");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].parsedArguments).toBeUndefined();
    expect(res.toolCalls[0].parseError).toBeDefined();
    expect(res.usage.cachedInputTokens).toBe(850);

    const vllm = new OpenAICompatibleProvider({
      baseURL: "http://vllm.local:8000/v1",
      providerId: "vllm",
      fetch: mockFetch as unknown as typeof fetch,
    });

    await expect(
      vllm.complete({
        model: "local/open-weight",
        staticPrefix: "RULEBOOK",
        messages: [{ role: "user", content: "hi" }],
      })
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ProviderHttpError &&
        err.status === 429 &&
        err.retryAfterMs === 3000 &&
        err.provider === "vllm"
      );
    });
  });

  it("AnthropicProvider attaches ephemeral cache breakpoints on staticPrefix + tools and normalizes cached tokens", async () => {
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return jsonResponse({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-3-5-haiku-latest",
        content: [
          { type: "text", text: "Submitting task." },
          {
            type: "tool_use",
            id: "tu_1",
            name: "task_submit",
            input: { summary: "done", confidence: 0.6 },
          },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: {
          input_tokens: 150,
          cache_read_input_tokens: 1850,
          cache_creation_input_tokens: 0,
          output_tokens: 80,
        },
      });
    });

    const provider = new AnthropicProvider({
      apiKey: "ant-key",
      fetch: mockFetch as unknown as typeof fetch,
    });

    const res = await provider.complete({
      model: "claude-3-5-haiku-latest",
      staticPrefix: "FROZEN ANTHROPIC RULEBOOK",
      dynamicContext: "TURN VIEW",
      messages: [{ role: "user", content: "execute" }],
      tools: WORKER_KERNEL_TOOLS,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const sysBlocks = capturedBody.system as Array<{
      type: string;
      text: string;
      cache_control?: { type: string };
    }>;
    expect(sysBlocks[0]).toEqual({
      type: "text",
      text: "FROZEN ANTHROPIC RULEBOOK",
      cache_control: { type: "ephemeral" },
    });
    const sentTools = capturedBody.tools as Array<{ cache_control?: { type: string } }>;
    expect(sentTools[sentTools.length - 1].cache_control).toEqual({ type: "ephemeral" });

    // Total input = 150 uncached + 1850 cache_read = 2000 -> 92.5% cache hit ratio
    expect(res.usage.inputTokens).toBe(2000);
    expect(res.usage.cachedInputTokens).toBe(1850);
    expect(computeCacheHitRatio(res.usage)).toBeCloseTo(0.925, 6);
    // (150 * 0.80 + 1850 * 0.08 + 80 * 4.00) / 1e6 = (120 + 148 + 320) / 1e6 = 0.000588
    expect(res.costUsd).toBeCloseTo(0.000588, 9);
  });
});

describe("Homogeneous worker cell prefix caching (>= 85% target)", () => {
  it("freezes rulebook, roleSchema, and tool definitions byte-identically across workers in a cell", () => {
    const sharedRole = "You are a homogeneous contributor worker in Platform Cell A.".repeat(20);
    const tracker = new PrefixCacheTracker();

    const p1 = compileAgentPrompt({
      agentId: "worker-01",
      workspace: "/ws/worker-01",
      identityText: "Worker 01",
      roleSchema: sharedRole,
      seat: "contributor",
      tools: WORKER_KERNEL_TOOLS,
      task: { contractId: "contract:c-1", description: "Task 1", tools: WORKER_KERNEL_TOOLS, useWorkerKernel: true },
    });

    const p2 = compileAgentPrompt({
      agentId: "worker-02",
      workspace: "/ws/worker-02",
      identityText: "Worker 02",
      roleSchema: sharedRole,
      seat: "contributor",
      tools: WORKER_KERNEL_TOOLS,
      task: { contractId: "contract:c-2", description: "Task 2", tools: WORKER_KERNEL_TOOLS, useWorkerKernel: true },
    });

    expect(p1.staticPrefix).toBe(p2.staticPrefix);
    expect(p1.staticPrefixHash).toBe(p2.staticPrefixHash);
    expect(p1.promptHash).not.toBe(p2.promptHash);

    // First turn warms cache, next 19 turns hit staticPrefixTokens
    const dynTokens = 80;
    const totalIn = p1.staticPrefixTokens + dynTokens;
    tracker.record("cell:platform:contributor", p1.staticPrefixHash, {
      inputTokens: totalIn,
      cachedInputTokens: 0,
      outputTokens: 60,
    });
    for (let i = 0; i < 19; i++) {
      tracker.record("cell:platform:contributor", p2.staticPrefixHash, {
        inputTokens: totalIn,
        cachedInputTokens: p2.staticPrefixTokens,
        outputTokens: 60,
      });
    }

    const stats = tracker.getCell("cell:platform:contributor");
    expect(stats).toBeDefined();
    expect(stats!.cacheHitRatio).toBeGreaterThanOrEqual(0.85);
  });
});
