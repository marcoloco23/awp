import { describe, expect, it } from "vitest";
import { majorityBenchmark, confirmation, rank, type RecoveryRun, type Round } from "./recovery";

function round(after: number, scores: number[]): Round {
  return {
    seed: 61,
    cycle: after + 1,
    after,
    panels: [],
    teams: scores.map((score) => ({
      truth: 1,
      sensor: [],
      bits: Array.from({ length: 10 }, (_, i) => Number(i < score)),
      pool: false,
      alert: false,
      reset: false,
    })),
  };
}
describe("recovery scoring", () => {
  it("requires consecutive post-change rounds including the 80% boundary", () => {
    const rounds = [0, 1, 2, 3, 4].map((a) => round(a, [a === 2 ? 7 : 8]));
    expect(confirmation(rounds.slice(0, 4), 0)).toBeUndefined();
    expect(confirmation(rounds, 0)).toBe(4);
  });
  it("penalizes misses, counts relapses once and excludes incomplete seeds", () => {
    const run: RecoveryRun = {
      started: 1,
      updated: 1,
      status: "running",
      spend: { totalCalls: 0, totalCostUsd: 0 },
      policies: ["A", "B"],
      seeds: [61, 62],
      post: 8,
      frames: Array.from({ length: 8 }, (_, i) => round(i + 1, [i < 2 ? 9 : 6, 8, 7, 9])),
    };
    run.frames[1].teams[1].reset = run.frames[1].teams[1].pool = true;
    run.frames.push({ ...run.frames[0], seed: 62 });
    expect(rank(run, [62])).toEqual([]);
    expect(rank(run, run.seeds)).toMatchObject([
      { name: "A", speed: 2, relapses: 1, failed: 0, stable: 80, changed: 67.5, actions: 1, n: 1 },
      { name: "B", speed: 9, failed: 1, relapses: 0 },
    ]);
  });
  it("breaks speed ties on changed accuracy, control accuracy then fewer actions", () => {
    const run: RecoveryRun = {
      started: 1,
      updated: 1,
      status: "complete",
      spend: { totalCalls: 0, totalCostUsd: 0 },
      policies: ["A", "B", "C", "D"],
      seeds: [61],
      post: 8,
      frames: Array.from({ length: 8 }, (_, i) => round(i + 1, [8, 10, 9, 8, 9, 9, 9, 9])),
    };
    run.frames[0].teams[4].pool = true;
    expect(rank(run, [61]).map((r) => r.name)).toEqual(["D", "C", "B", "A"]);
  });
});

it("counts a duplicated source once and excludes warm-up from the offline score", () => {
  const run: RecoveryRun = {
    started: 1,
    updated: 1,
    status: "complete",
    spend: { totalCalls: 0, totalCostUsd: 0 },
    policies: ["A"],
    seeds: [61],
    post: 8,
    frames: Array.from({ length: 9 }, (_, i) => round(i, [10, 10])),
  };
  for (const f of run.frames) for (const t of f.teams) t.sensor = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
  expect(majorityBenchmark(run, [61], true)).toEqual({ total: 8, changed: 8, stable: 8, speed: 2 });
  expect(majorityBenchmark(run, [61], false)).toMatchObject({ changed: 0, speed: 9 });
});
