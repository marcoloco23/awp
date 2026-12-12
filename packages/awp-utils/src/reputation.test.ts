import { describe, it, expect } from "vitest";
import {
  computeConfidence,
  computeDecayedScore,
  updateDimension,
  computeWeightedScore,
  createInitialReporterIntegrity,
  updateReporterIntegrity,
  recordAccurateReport,
  recordFalseReport,
  computeDualTrackWeight,
} from "./reputation.js";

describe("computeConfidence", () => {
  it("returns 0 for zero samples", () => {
    expect(computeConfidence(0)).toBe(0);
  });
  it("grows monotonically with sample size", () => {
    const c1 = computeConfidence(1);
    const c10 = computeConfidence(10);
    const c100 = computeConfidence(100);
    expect(c1).toBeLessThan(c10);
    expect(c10).toBeLessThan(c100);
    expect(c100).toBeLessThan(1);
  });
  it("matches the formula 1 - 1/(1 + n*0.1)", () => {
    expect(computeConfidence(10)).toBe(0.5);
  });
});

describe("computeDecayedScore", () => {
  it("returns original score when no time has elapsed", () => {
    const now = new Date("2026-05-12T00:00:00Z");
    const dim = { score: 0.8, confidence: 0.5, sampleSize: 5, lastSignal: now.toISOString() };
    expect(computeDecayedScore(dim, now)).toBe(0.8);
  });
  it("decays toward 0.5 baseline over time", () => {
    const lastSignal = new Date("2025-01-01T00:00:00Z");
    const now = new Date("2026-05-12T00:00:00Z"); // many months later
    const high = { score: 0.95, confidence: 0.9, sampleSize: 20, lastSignal: lastSignal.toISOString() };
    const low = { score: 0.05, confidence: 0.9, sampleSize: 20, lastSignal: lastSignal.toISOString() };
    const hd = computeDecayedScore(high, now);
    const ld = computeDecayedScore(low, now);
    expect(hd).toBeLessThan(0.95);
    expect(hd).toBeGreaterThan(0.5);
    expect(ld).toBeGreaterThan(0.05);
    expect(ld).toBeLessThan(0.5);
  });
  it("does not decay past the baseline", () => {
    const lastSignal = new Date("2000-01-01T00:00:00Z");
    const now = new Date("2026-05-12T00:00:00Z");
    const dim = { score: 0.9, confidence: 0.9, sampleSize: 20, lastSignal: lastSignal.toISOString() };
    const out = computeDecayedScore(dim, now);
    expect(out).toBeCloseTo(0.5, 1);
  });
});

describe("updateDimension", () => {
  const now = new Date("2026-05-12T00:00:00Z");
  it("creates a fresh dimension on first signal", () => {
    const dim = updateDimension(undefined, 0.8, now);
    expect(dim.score).toBe(0.8);
    expect(dim.sampleSize).toBe(1);
    expect(dim.lastSignal).toBe(now.toISOString());
  });
  it("applies EWMA on existing dimensions", () => {
    const existing = { score: 0.7, confidence: 0.5, sampleSize: 5, lastSignal: now.toISOString() };
    const updated = updateDimension(existing, 0.9, now); // alpha=0.15
    // 0.15*0.9 + 0.85*0.7 = 0.73
    expect(updated.score).toBe(0.73);
    expect(updated.sampleSize).toBe(6);
  });
  it("respects custom alpha", () => {
    const existing = { score: 0.5, confidence: 0.5, sampleSize: 5, lastSignal: now.toISOString() };
    const updated = updateDimension(existing, 1.0, now, 0.5);
    // 0.5*1 + 0.5*0.5 = 0.75
    expect(updated.score).toBe(0.75);
  });
});

describe("computeWeightedScore", () => {
  it("returns baseline (0.5) when total weight is 0", () => {
    expect(computeWeightedScore([])).toBe(0.5);
  });
  it("computes correct weighted average", () => {
    // 0.8*0.5 + 0.6*0.5 = 0.7
    expect(computeWeightedScore([[0.8, 0.5], [0.6, 0.5]])).toBe(0.7);
  });
  it("weights heavier samples more", () => {
    // 0.9*0.9 + 0.1*0.1 = 0.81+0.01 = 0.82; /1.0 = 0.82
    expect(computeWeightedScore([[0.9, 0.9], [0.1, 0.1]])).toBe(0.82);
  });
});

describe("Track B reporter integrity (EscRepVote + CARP deadband)", () => {
  const now = new Date("2026-06-01T00:00:00.000Z");

  it("initializes Beta-Binomial prior at 0.5", () => {
    const state = createInitialReporterIntegrity(now);
    expect(state.alpha).toBe(2);
    expect(state.beta).toBe(2);
    expect(state.score).toBe(0.5);
    expect(state.falseReportCount).toBe(0);
    expect(state.totalReports).toBe(0);
  });

  it("treats noisy observations within CARP deadband as accurate", () => {
    let state = createInitialReporterIntegrity(now);
    // |0.72 - 0.80| = 0.08 <= 0.15 deadband
    const r1 = updateReporterIntegrity(state, 0.72, 0.8, now);
    expect(r1.classification).toBe("accurate");
    expect(r1.penaltyApplied).toBe(0);
    expect(r1.state.falseReportCount).toBe(0);
    expect(r1.state.alpha).toBe(3);
    expect(r1.state.score).toBe(0.6);

    // Boundary check: exactly 0.15 stays within deadband
    state = r1.state;
    const r2 = updateReporterIntegrity(state, 0.65, 0.8, now);
    expect(r2.classification).toBe("accurate");
    expect(r2.state.falseReportCount).toBe(0);

    // Outside deadband: |0.40 - 0.80| = 0.40 > 0.15
    const r3 = updateReporterIntegrity(r2.state, 0.4, 0.8, now);
    expect(r3.classification).toBe("false");
    expect(r3.penaltyApplied).toBe(2); // k * j = 2 * 1
    expect(r3.state.falseReportCount).toBe(1);
    expect(r3.state.beta).toBe(4);
  });

  it("applies quadratically escalating EscRepVote penalties (k * j on j-th false report)", () => {
    let state = createInitialReporterIntegrity(now);
    const penalties: number[] = [];
    for (let j = 1; j <= 4; j++) {
      const res = recordFalseReport(state, now, { penaltyScale: 2 });
      penalties.push(res.penaltyApplied);
      state = res.state;
    }
    expect(penalties).toEqual([2, 4, 6, 8]);
    // Cumulative beta = prior 2 + 2*(1+2+3+4) = 22
    expect(state.beta).toBe(22);
    expect(state.falseReportCount).toBe(4);
    expect(state.score).toBeLessThan(0.1);
  });

  it("prevents mixed false-reporting agents from laundering reputation above threshold", () => {
    // Test multiple honest:false mixing ratios (3:1, 5:1, 9:1) over repeated rounds
    const threshold = 0.5;
    for (const honestPerFalse of [3, 5, 9]) {
      let state = createInitialReporterIntegrity(now);
      for (let round = 0; round < 15; round++) {
        for (let h = 0; h < honestPerFalse; h++) {
          state = recordAccurateReport(state, now);
        }
        state = recordFalseReport(state, now).state;
      }
      // Because alpha grows O(m) while beta grows O(m^2), mixed reporters inevitably collapse below threshold
      expect(state.score).toBeLessThan(threshold);
      expect(computeDualTrackWeight(0.95, state, threshold)).toBe(0);
    }

    // By contrast, a consistently honest reporter rises well above threshold
    let honest = createInitialReporterIntegrity(now);
    for (let i = 0; i < 15; i++) {
      honest = updateReporterIntegrity(honest, 0.78, 0.8, now).state;
    }
    expect(honest.score).toBeGreaterThan(0.85);
    expect(computeDualTrackWeight(0.9, honest, 0.5)).toBeGreaterThan(0.75);
  });
});
