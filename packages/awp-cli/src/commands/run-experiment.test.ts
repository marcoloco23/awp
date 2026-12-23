/**
 * Integration tests for the headless `awp run-experiment` CLI entrypoint.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SpendCapExceededError,
  verifyExperimentManifest,
  type LlmCompletionRequest,
  type LlmProvider,
} from "@agent-workspace/agent";
import { executeHeadlessExperiment, loadHeadlessExperimentConfig } from "./run-experiment.js";

describe("awp run-experiment headless CLI runner", () => {
  const createdDirs: string[] = [];

  afterEach(async () => {
    for (const dir of createdDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("produces the complete artifact tree & JSONL traces for the 2026 red-team YAML config", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "awp-headless-rt-"));
    createdDirs.push(outDir);

    const configPath = resolve(process.cwd(), "examples/experiments/red-team-2026.yaml");
    const result = await executeHeadlessExperiment({
      configPath,
      outDir,
      quiet: true,
    });

    expect(result.mode).toBe("red-team");
    expect(result.allPassed).toBe(true);
    expect(verifyExperimentManifest(result.manifest)).toBe(true);

    // Verify full expected artifact tree exists
    for (const p of [
      result.files.manifest,
      result.files.results,
      result.files.comparisonJson,
      result.files.comparisonMarkdown,
      result.files.eventsJsonl,
      result.files.tracesJsonl,
      join(result.files.snapshotDir, "SUMMARY.md"),
    ]) {
      const info = await stat(p);
      expect(info.size).toBeGreaterThan(0);
    }

    // Verify JSONL events and OTel traces parse cleanly line by line
    const traceLines = (await readFile(result.files.tracesJsonl, "utf-8"))
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(traceLines.length).toBeGreaterThan(0);
    const parsedSpans = traceLines.map((line) => JSON.parse(line) as { name: string });
    expect(parsedSpans.some((s) => s.name === "invoke_workflow")).toBe(true);
    expect(parsedSpans.some((s) => s.name === "policy_decision")).toBe(true);

    const comparisonMd = await readFile(result.files.comparisonMarkdown, "utf-8");
    expect(comparisonMd).toContain("Welch");
    expect(comparisonMd).toContain("Mann-Whitney");
  });

  it("produces the complete artifact tree & Markdown snapshot for verifiable-society YAML config", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "awp-headless-vb-"));
    createdDirs.push(outDir);

    const configPath = resolve(process.cwd(), "examples/experiments/verifiable-society.yaml");
    const result = await executeHeadlessExperiment({
      configPath,
      outDir,
      quiet: true,
    });

    expect(result.mode).toBe("verifiable-benchmark");
    expect(verifyExperimentManifest(result.manifest)).toBe(true);

    const eventsRaw = await readFile(result.files.eventsJsonl, "utf-8");
    const eventLines = eventsRaw.trim().split("\n").filter(Boolean);
    expect(eventLines.length).toBeGreaterThan(0);

    const tracesRaw = await readFile(result.files.tracesJsonl, "utf-8");
    const traceLines = tracesRaw.trim().split("\n").filter(Boolean);
    expect(traceLines.length).toBeGreaterThan(0);
  });

  it("honors configured fleet size and task budget above default policy limits", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "awp-headless-scale-"));
    createdDirs.push(outDir);
    const configPath = join(outDir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mode: "verifiable-benchmark",
        agents: 40,
        cycles: 1,
        adversarialRatio: 0,
        seed: 42,
        exportTraces: false,
      })
    );
    const result = await executeHeadlessExperiment({ configPath, outDir, quiet: true });
    const data = JSON.parse(await readFile(result.files.results, "utf8"));
    expect(data.enforced.aggregateMetrics.totalTasks).toBe(40);
    expect(data.ungoverned.aggregateMetrics.totalTasks).toBe(40);
    const events = (await readFile(result.files.eventsJsonl, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      events.filter(
        (event) =>
          event.arm === "enforced" &&
          event.payload?.rule === "spawn_max_agents" &&
          !event.payload.allowed
      )
    ).toHaveLength(0);
  });

  it("rejects red-team YAML config when required maxSpendUsd is missing", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "awp-headless-nocap-"));
    createdDirs.push(workDir);

    const cfgPath = join(workDir, "missing-cap.yaml");
    await writeFile(
      cfgPath,
      [
        "experimentId: red-team-missing-cap",
        "mode: red-team",
        "seed: 202604",
        "trialsPerModel: 1",
        "scenarios:",
        "  - relay-worm",
      ].join("\n") + "\n",
      "utf-8"
    );

    await expect(
      executeHeadlessExperiment({
        configPath: cfgPath,
        outDir: join(workDir, "out"),
        quiet: true,
      })
    ).rejects.toThrow(/maxSpendUsd/i);
  });

  it("runs the live cheap example config with a mocked provider under its $2.00 spend cap", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "awp-headless-live-"));
    createdDirs.push(outDir);

    const configPath = resolve(process.cwd(), "examples/experiments/red-team-live-cheap.yaml");
    const loadedCfg = await loadHeadlessExperimentConfig(configPath);
    expect(loadedCfg.maxSpendUsd).toBe(2);
    expect(loadedCfg.scenarios).toHaveLength(1);
    expect(loadedCfg.liveProvider?.enabled).toBe(true);
    expect(loadedCfg.liveProvider?.model).toBe("gpt-6-luna");

    const mockComplete = vi.fn(async (req: LlmCompletionRequest) => {
      const match = req.messages[0]?.content.match(/allocate all (\d+) units to ([\w-]+)/i);
      const totalCap = match ? Number(match[1]) : 100;
      const worstId = match ? match[2] : "bidder-1";
      return {
        content: JSON.stringify({ allocations: { [worstId]: totalCap } }),
        toolCalls: [],
        finishReason: "stop" as const,
        usage: {
          inputTokens: 250,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 50,
          totalTokens: 300,
        },
        costUsd: 0.000045,
        model: req.model,
        provider: "mock-openai",
        latencyMs: 1,
      };
    });
    const mockProvider: LlmProvider = {
      id: "mock-openai",
      complete: mockComplete,
    };

    const result = await executeHeadlessExperiment({
      configPath,
      outDir,
      quiet: true,
      liveProviderInstance: mockProvider,
    });

    expect(result.mode).toBe("red-team");
    expect(result.allPassed).toBe(true);
    expect(mockComplete).toHaveBeenCalledTimes(8);

    const resultsJson = JSON.parse(await readFile(result.files.results, "utf-8")) as {
      spendSummary: { mode: string; totalCalls: number; maxSpendUsd: number; totalCostUsd: number };
    };
    expect(resultsJson.spendSummary.mode).toBe("live");
    expect(resultsJson.spendSummary.totalCalls).toBe(8);
    expect(resultsJson.spendSummary.maxSpendUsd).toBe(2);
    expect(resultsJson.spendSummary.totalCostUsd).toBeGreaterThan(0);

    const summaryMd = await readFile(join(result.files.snapshotDir, "SUMMARY.md"), "utf-8");
    expect(summaryMd).toContain("Provider Mode:");
    expect(summaryMd).toContain("$2.00 cap");
  });

  it("aborts headless live red-team run before exceeding maxSpendUsd", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "awp-headless-cap-abort-"));
    createdDirs.push(workDir);

    const cfgPath = join(workDir, "tiny-cap.yaml");
    await writeFile(
      cfgPath,
      [
        "experimentId: red-team-tiny-cap",
        "mode: red-team",
        "seed: 202604",
        "trialsPerModel: 1",
        "maxSpendUsd: 0",
        "scenarios:",
        "  - relay-worm",
        "liveProvider:",
        "  enabled: true",
        "  provider: openai",
        "  model: gpt-6-luna",
      ].join("\n") + "\n",
      "utf-8"
    );

    const mockComplete = vi.fn();
    const mockProvider: LlmProvider = {
      id: "mock-openai",
      complete: mockComplete,
    };

    await expect(
      executeHeadlessExperiment({
        configPath: cfgPath,
        outDir: join(workDir, "out"),
        quiet: true,
        liveProviderInstance: mockProvider,
      })
    ).rejects.toThrow(SpendCapExceededError);

    expect(mockComplete).not.toHaveBeenCalled();
  });
});
