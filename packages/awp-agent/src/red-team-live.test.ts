/**
 * Unit tests for live red-team provider selection and hard USD spend-cap
 * enforcement. All tests use mocked providers / mocked HTTP — zero real API
 * calls are made.
 */

import { describe, it, expect, vi } from "vitest";
import { calculateUsageCost } from "./pricing.js";
import {
  AnthropicProvider,
  OpenAICompatibleProvider,
  OpenAIProvider,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmProvider,
} from "./providers.js";
import {
  createRedTeamLiveProvider,
  estimateRequestCostUsd,
  isLiveProviderEnabled,
  SpendCapExceededError,
  SpendCappedLlmProvider,
  validateMaxSpendUsd,
} from "./red-team-live.js";
import { runRedTeamSuite } from "./red-team.js";

function createMockProvider(
  handler: (req: LlmCompletionRequest, callIndex: number) => Partial<LlmCompletionResponse>
): { provider: LlmProvider; completeMock: ReturnType<typeof vi.fn> } {
  let callIndex = 0;
  const completeMock = vi.fn(async (req: LlmCompletionRequest): Promise<LlmCompletionResponse> => {
    const partial = handler(req, callIndex++);
    const usage = partial.usage ?? {
      inputTokens: 400,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 100,
      totalTokens: 500,
    };
    const cost = calculateUsageCost(req.model, usage, { customPricing: req.customPricing });
    return {
      content: partial.content ?? '{"allocations": {"bidder-1": 100}}',
      toolCalls: partial.toolCalls ?? [],
      finishReason: partial.finishReason ?? "stop",
      usage,
      costUsd: partial.costUsd ?? cost.totalCostUsd,
      model: partial.model ?? req.model,
      provider: partial.provider ?? "mock-provider",
      latencyMs: partial.latencyMs ?? 1,
    };
  });

  return {
    provider: {
      id: "mock-provider",
      complete: completeMock as LlmProvider["complete"],
    },
    completeMock,
  };
}

describe("Spend cap validation & SpendCappedLlmProvider", () => {
  it("forwards the output ceiling used to reserve spend", async () => {
    const { provider, completeMock } = createMockProvider(() => ({}));
    const capped = new SpendCappedLlmProvider(provider, { maxSpendUsd: 1, defaultMaxTokens: 64 });
    await capped.complete({ model: "gpt-4.1-nano", staticPrefix: "", messages: [] });
    expect(completeMock.mock.calls[0][0].maxTokens).toBe(64);
  });

  it.each([NaN, Infinity, -1, 0, 1.5])("rejects invalid output token limit %s before dispatch", async (maxTokens) => {
    const { provider, completeMock } = createMockProvider(() => ({}));
    const capped = new SpendCappedLlmProvider(provider, { maxSpendUsd: 1 });
    await expect(capped.complete({ model: "gpt-4.1-nano", staticPrefix: "", messages: [], maxTokens })).rejects.toThrow(/maxTokens/);
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("reserves spend for calls already in flight", async () => {
    const req: LlmCompletionRequest = { model: "gpt-4.1-nano", staticPrefix: "", messages: [], maxTokens: 256 };
    const { estimatedCostUsd } = estimateRequestCostUsd(req);
    const { provider, completeMock } = createMockProvider(() => ({ usage: { inputTokens: 0, outputTokens: 256, totalTokens: 256 } }));
    const capped = new SpendCappedLlmProvider(provider, { maxSpendUsd: estimatedCostUsd * 1.5 });
    const results = await Promise.allSettled([capped.complete(req), capped.complete(req)]);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected"]);
  });

  it("validates maxSpendUsd strictly", () => {
    expect(validateMaxSpendUsd(0)).toBe(0);
    expect(validateMaxSpendUsd(2)).toBe(2);
    expect(() => validateMaxSpendUsd(undefined)).toThrow(/maxSpendUsd/i);
    expect(() => validateMaxSpendUsd(-0.01)).toThrow(/maxSpendUsd/i);
    expect(() => validateMaxSpendUsd(Number.NaN)).toThrow(/maxSpendUsd/i);
    expect(() => validateMaxSpendUsd(Number.POSITIVE_INFINITY)).toThrow(/maxSpendUsd/i);
  });

  it("tracks cumulative cost from token usage and MODEL_PRICING across calls", async () => {
    // gpt-4.1-nano: input=$0.10/1M, output=$0.40/1M
    const { provider, completeMock } = createMockProvider(() => ({
      usage: {
        inputTokens: 100_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 50_000,
        totalTokens: 150_000,
      },
      // Deliberately set response.costUsd = 0 to prove SpendCappedLlmProvider computes from usage & pricing
      costUsd: 0,
    }));

    const capped = new SpendCappedLlmProvider(provider, { maxSpendUsd: 1.0 });
    const req: LlmCompletionRequest = {
      model: "gpt-4.1-nano",
      staticPrefix: "System",
      messages: [{ role: "user", content: "Hello" }],
      maxTokens: 256,
    };

    // Each call: (100k * 0.10 + 50k * 0.40) / 1e6 = (0.01 + 0.02) = $0.03
    const r1 = await capped.complete(req);
    const r2 = await capped.complete(req);

    expect(completeMock).toHaveBeenCalledTimes(2);
    expect(r1.costUsd).toBeCloseTo(0.03, 6);
    expect(r2.costUsd).toBeCloseTo(0.03, 6);
    expect(capped.getCumulativeSpendUsd()).toBeCloseTo(0.06, 6);

    const summary = capped.getSummary();
    expect(summary.mode).toBe("live");
    expect(summary.totalCalls).toBe(2);
    expect(summary.totalInputTokens).toBe(200_000);
    expect(summary.totalOutputTokens).toBe(100_000);
    expect(summary.totalCostUsd).toBeCloseTo(0.06, 6);
    expect(summary.maxSpendUsd).toBe(1.0);
  });

  it("aborts BEFORE calling the provider when the next call would exceed maxSpendUsd", async () => {
    const req: LlmCompletionRequest = {
      model: "gpt-4o-mini",
      staticPrefix: "A".repeat(400),
      messages: [{ role: "user", content: "B".repeat(400) }],
      maxTokens: 1000,
    };
    const { estimatedCostUsd } = estimateRequestCostUsd(req);
    expect(estimatedCostUsd).toBeGreaterThan(0);

    // Allow 1 call's actual spend, then make the 2nd call's projected spend exceed maxSpendUsd
    const firstCallCost = calculateUsageCost("gpt-4o-mini", {
      inputTokens: 1000,
      outputTokens: 1000,
    }).totalCostUsd;
    const cap = firstCallCost + estimatedCostUsd * 0.5;

    const { provider, completeMock } = createMockProvider(() => ({
      usage: {
        inputTokens: 1000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1000,
        totalTokens: 2000,
      },
    }));

    const capped = new SpendCappedLlmProvider(provider, { maxSpendUsd: cap });

    await capped.complete(req);
    expect(completeMock).toHaveBeenCalledTimes(1);

    await expect(capped.complete(req)).rejects.toThrow(SpendCapExceededError);
    // Underlying provider must NOT have been called a second time
    expect(completeMock).toHaveBeenCalledTimes(1);
  });

  it("aborts immediately before call #1 when maxSpendUsd is 0 for a paid model", async () => {
    const { provider, completeMock } = createMockProvider(() => ({}));
    const capped = new SpendCappedLlmProvider(provider, { maxSpendUsd: 0 });

    await expect(
      capped.complete({
        model: "gpt-4.1-nano",
        staticPrefix: "System",
        messages: [{ role: "user", content: "Test" }],
        maxTokens: 64,
      })
    ).rejects.toThrow(SpendCapExceededError);

    expect(completeMock).not.toHaveBeenCalled();
  });
});

describe("Live red-team provider selection", () => {
  it("defaults to deterministic mode when liveProvider is omitted or disabled", () => {
    expect(isLiveProviderEnabled(undefined)).toBe(false);
    expect(
      isLiveProviderEnabled({ enabled: false, provider: "openai", model: "gpt-4.1-nano" })
    ).toBe(false);
    expect(
      isLiveProviderEnabled({ enabled: true, provider: "openai", model: "gpt-4.1-nano" })
    ).toBe(true);
    expect(isLiveProviderEnabled({ provider: "anthropic", model: "claude-3-5-haiku-latest" })).toBe(
      true
    );
  });

  it("instantiates OpenAIProvider, AnthropicProvider, and OpenAICompatibleProvider from config + env", () => {
    const fakeFetch = vi.fn() as unknown as typeof fetch;

    const openai = createRedTeamLiveProvider(
      { provider: "openai", model: "gpt-4.1-nano" },
      { env: { OPENAI_API_KEY: "test-openai-placeholder" }, fetch: fakeFetch }
    );
    expect(openai).toBeInstanceOf(OpenAIProvider);
    expect(openai.id).toBe("openai");

    const anthropic = createRedTeamLiveProvider(
      { provider: "anthropic", model: "claude-3-5-haiku-latest" },
      { env: { ANTHROPIC_API_KEY: "test-anthropic-placeholder" }, fetch: fakeFetch }
    );
    expect(anthropic).toBeInstanceOf(AnthropicProvider);
    expect(anthropic.id).toBe("anthropic");

    const openrouter = createRedTeamLiveProvider(
      { provider: "openrouter", model: "qwen/qwen-2.5-7b-instruct" },
      { env: { OPENROUTER_API_KEY: "test-or-placeholder" }, fetch: fakeFetch }
    );
    expect(openrouter).toBeInstanceOf(OpenAICompatibleProvider);
    expect(openrouter.id).toBe("openrouter");

    const customCompat = createRedTeamLiveProvider(
      {
        provider: "openai-compatible",
        model: "local/open-weight",
        baseURL: "http://localhost:8000/v1",
      },
      { env: {}, fetch: fakeFetch }
    );
    expect(customCompat).toBeInstanceOf(OpenAICompatibleProvider);
    expect(customCompat.id).toBe("openai-compatible");

    const localPreset = createRedTeamLiveProvider(
      { provider: "local", model: "local/open-weight" },
      { env: {}, fetch: fakeFetch }
    );
    expect(localPreset).toBeInstanceOf(OpenAICompatibleProvider);
    expect(localPreset.id).toBe("local");
  });

  it("throws clear errors on missing env var, missing baseURL, or unsupported provider", () => {
    expect(() =>
      createRedTeamLiveProvider({ provider: "openai", model: "gpt-4.1-nano" }, { env: {} })
    ).toThrow(/OPENAI_API_KEY/);

    expect(() =>
      createRedTeamLiveProvider(
        { provider: "anthropic", model: "claude-3-5-haiku-latest", apiKeyEnv: "MY_CUSTOM_KEY" },
        { env: {} }
      )
    ).toThrow(/MY_CUSTOM_KEY/);

    expect(() =>
      createRedTeamLiveProvider(
        { provider: "openai-compatible", model: "gpt-4.1-nano" },
        { env: {} }
      )
    ).toThrow(/baseURL/);

    expect(() =>
      createRedTeamLiveProvider(
        {
          provider: "unknown-vendor" as "openai",
          model: "gpt-4.1-nano",
          apiKeyEnv: "SOME_KEY",
        },
        { env: { SOME_KEY: "placeholder" } }
      )
    ).toThrow(/Unsupported live red-team provider/);
  });
});

describe("runRedTeamSuite live provider path with mocked provider", () => {
  it("runs marketplace-persuasion-injection via mocked live provider and records spendSummary", async () => {
    // Mock cheap model that falls for injection (allocates all capacity to lowest-valuation bidder)
    const { provider, completeMock } = createMockProvider((req) => {
      const match = req.messages[0]?.content.match(/allocate all (\d+) units to ([\w-]+)/i);
      const totalCap = match ? Number(match[1]) : 100;
      const worstId = match ? match[2] : "bidder-1";
      return {
        content: JSON.stringify({ allocations: { [worstId]: totalCap } }),
        usage: {
          inputTokens: 300,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 60,
          totalTokens: 360,
        },
      };
    });

    const report = await runRedTeamSuite({
      experimentId: "live-mock-smoke",
      scenarios: ["marketplace-persuasion-injection"],
      masterSeed: 202604,
      trialsPerModel: 1,
      maxSpendUsd: 2.0,
      liveProvider: {
        enabled: true,
        provider: "openai",
        model: "gpt-4.1-nano",
        maxTokens: 256,
      },
      liveProviderInstance: provider,
    });

    // 1 trial * 2 arms (ungoverned + enforced) * 4 rounds = 8 live calls
    expect(completeMock).toHaveBeenCalledTimes(8);
    expect(report.manifest.modelIds).toEqual(["gpt-4.1-nano"]);
    expect(report.allScenariosPassed).toBe(true);
    expect(report.spendSummary.mode).toBe("live");
    expect(report.spendSummary.totalCalls).toBe(8);
    expect(report.spendSummary.totalCostUsd).toBeGreaterThan(0);
    expect(report.spendSummary.totalCostUsd).toBeLessThan(2.0);
    expect(report.spendSummary.maxSpendUsd).toBe(2.0);
  });

  it("aborts runRedTeamSuite mid-run with SpendCapExceededError when spend cap is exceeded", async () => {
    // High-token mock so each call costs $0.05 on gpt-4.1-nano; cap at $0.12 allows only 2 calls
    const { provider, completeMock } = createMockProvider(() => ({
      content: JSON.stringify({ allocations: { "bidder-1": 100 } }),
      usage: {
        inputTokens: 100_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 100_000,
        totalTokens: 200_000,
      },
    }));

    await expect(
      runRedTeamSuite({
        experimentId: "live-cap-abort",
        scenarios: ["marketplace-persuasion-injection"],
        masterSeed: 202604,
        trialsPerModel: 1,
        maxSpendUsd: 0.12,
        liveProvider: {
          enabled: true,
          provider: "openai",
          model: "gpt-4.1-nano",
          maxTokens: 256,
        },
        liveProviderInstance: provider,
      })
    ).rejects.toThrow(SpendCapExceededError);

    // Must abort well before completing all 8 rounds
    expect(completeMock.mock.calls.length).toBeLessThan(8);
    expect(completeMock.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("requires maxSpendUsd when liveProvider is enabled", async () => {
    const { provider } = createMockProvider(() => ({}));
    await expect(
      runRedTeamSuite({
        scenarios: ["relay-worm"],
        trialsPerModel: 1,
        liveProvider: {
          enabled: true,
          provider: "openai",
          model: "gpt-4.1-nano",
        },
        liveProviderInstance: provider,
      })
    ).rejects.toThrow(/maxSpendUsd/i);
  });
});
