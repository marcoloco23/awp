import { it, expect } from "vitest";
import { aggregateEvidence, learnSourceWeights } from "./evidence.js";
const a = { origin: "a", observed: 2, arrived: 3, value: "ok" };
const b = { ...a, origin: "b", value: "slow" };
const options = { now: 3, maxAge: 2, weights: { a: 2, b: 1 } };
it("counts each origin once and ignores superseded, stale and future reports", () => {
  const reports = [
    a,
    a,
    b,
    { ...a, observed: 1, value: "slow" },
    { ...b, origin: "c", observed: 0 },
    { ...b, origin: "d", arrived: 4 },
  ];
  const result = aggregateEvidence(reports, options);
  expect(result).toEqual(aggregateEvidence(reports.reverse(), options));
  expect(result).toMatchObject({
    decision: "ok",
    reason: "winner",
    scores: [
      { value: "ok", weight: 2 },
      { value: "slow", weight: 1 },
    ],
    origins: ["a", "b"],
  });
});
it("quarantines conflicting latest observations independent of arrival order", () => {
  const reports = [a, { ...a, value: "slow", arrived: 2 }, b];
  expect(aggregateEvidence(reports, options)).toMatchObject({ decision: "slow", conflicts: ["a"] });
});
it("abstains for ties, thin evidence and weak margins", () => {
  expect(aggregateEvidence([a, b], { now: 3, maxAge: 1 }).reason).toBe("tie");
  expect(aggregateEvidence([a], { ...options, minOrigins: 2 }).reason).toBe("quorum");
  expect(aggregateEvidence([a, b], { ...options, minMargin: 2 }).reason).toBe("margin");
  expect(aggregateEvidence([], options).decision).toBeNull();
});
it("handles arbitrary origin IDs, does not re-count copies and includes exact age boundaries", () => {
  const report = { ...a, origin: "constructor", value: "__proto__" };
  expect(aggregateEvidence([report, report], { now: 3, maxAge: 1 })).toMatchObject({
    decision: "__proto__",
    margin: 1,
    expired: 0,
  });
  expect(aggregateEvidence([report], { now: 3, maxAge: 0 })).toMatchObject({
    decision: null,
    expired: 1,
  });
});
it("rejects clock inversions, invalid weights and unsafe sums", () => {
  expect(() => aggregateEvidence([{ ...a, observed: 4 }], options)).toThrow();
  expect(() => aggregateEvidence([a], { ...options, weights: { a: 0 } })).toThrow();
  expect(() =>
    aggregateEvidence([a, { ...b, value: "ok" }], {
      ...options,
      weights: { a: Number.MAX_SAFE_INTEGER },
    })
  ).toThrow();
  expect(() => aggregateEvidence([], { ...options, minOrigins: 0 })).toThrow();
});

it("waits for reports and delayed verification and ignores relay multiplicity", () => {
  const priors = { a: 2, b: 5 };
  const labels = [{ observed: 2, arrived: 4, value: "ok" }];
  expect(learnSourceWeights(priors, [a, b], labels, 3)).toEqual(priors);
  const updated = learnSourceWeights(priors, [a, b], labels, 4);
  expect(updated.a).toBeGreaterThan(2);
  expect(updated.b).toBeLessThan(5);
  expect(learnSourceWeights(priors, [b, a, a, b], labels.concat(labels), 4)).toEqual(updated);
  expect(learnSourceWeights(priors, [{ ...a, arrived: 5 }], labels, 4)).toEqual(priors);
  expect(learnSourceWeights(priors, [a, b], labels, 100)).toEqual(priors);
});
it("penalizes contradictions, rejects inconsistent labels and excludes current outcomes", () => {
  const labels = [{ observed: 2, arrived: 2, value: "ok" }];
  const priors = { a: 5 };
  const miss = { ...a, value: "other" };
  expect(learnSourceWeights(priors, [a, miss], labels, 3)).toEqual(
    learnSourceWeights(priors, [miss], labels, 3)
  );
  expect(learnSourceWeights(priors, [{ ...miss, arrived: 2 }], labels, 2)).toEqual(priors);
  expect(() => learnSourceWeights(priors, [a], [...labels, miss], 3)).toThrow(/Conflicting/);
  expect(() => learnSourceWeights({ a: 6 }, [], [], 3)).toThrow(/prior/);
});
