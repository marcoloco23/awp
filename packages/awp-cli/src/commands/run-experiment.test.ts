/**
 * Integration tests for the headless `awp run-experiment` CLI entrypoint.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyExperimentManifest } from "@agent-workspace/agent";
import { executeHeadlessExperiment } from "./run-experiment.js";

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
});
