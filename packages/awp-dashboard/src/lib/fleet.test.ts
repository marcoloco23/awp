import { describe, it, expect } from "vitest";
import { metrics, reviewSummary, status, type Frame, type Run } from "./fleet";
const frame = (cycle: number, bits: number[]): Frame => ({
  cycle,
  seed: 42,
  votes: bits.map((bit, i) => ({
    truth: 1,
    bit,
    sensor: 1,
    source: -1,
    recheck: i === 1 && cycle >= 2,
    opposing: 0,
    links: [0],
  })),
});
describe("fleet observations", () => {
  it("counts gains and losses separately and respects worker offsets", () => {
    const before = frame(0, [0, 0, 1]),
      after = frame(1, [1, 1, 0]);
    expect(metrics(after, before, 1, 2)).toEqual({
      accuracy: 50,
      repairs: 1,
      losses: 1,
      checks: 0,
    });
    expect(metrics(after, { ...before, seed: 41 }, 1, 2).repairs).toBe(0);
  });
  it("counts a repeat independently from new evidence and decision changes", () => {
    expect(
      reviewSummary([frame(0, [1, 0]), frame(1, [1, 0]), frame(2, [0, 1]), frame(3, [0, 1])])
    ).toEqual({ checks: 2, repeat: 1, changed: 1, flips: 1 });
  });
  it("distinguishes a stalled writer from terminal states", () => {
    const run: Run = {
      started: 0,
      updated: 1,
      status: "running",
      frames: [],
      seeds: [42],
      cycles: 10,
      spend: { totalCalls: 0, totalCostUsd: 0 },
    };
    expect(status(run, 100)).toBe("Live");
    expect(status(run, 100000)).toBe("Delayed");
    expect(status({ ...run, status: "complete" }, 100000)).toBe("Complete");
    expect(status({ ...run, status: "failed" }, 100000)).toBe("Failed");
  });
});
