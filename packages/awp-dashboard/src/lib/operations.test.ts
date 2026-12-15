// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  outcome,
  authorityTotals,
  summary,
  validOperations,
  type OperationsRun,
} from "./operations";

const run: OperationsRun = JSON.parse(
  readFileSync(new URL("../../../../examples/experiments/operations.json", import.meta.url), "utf8")
);
it("accepts partial runs and rejects invalid peer indices", () => {
  expect(validOperations(run)).toBe(true);
  const partial = {
    ...run,
    status: "running" as const,
    frames: structuredClone(run.frames.slice(0, 2)),
  };
  expect(validOperations(partial)).toBe(true);
  partial.frames[1].cases[0].panels[0][0] = 10;
  expect(validOperations(partial)).toBe(false);
});
it("separates advice coverage from worker accuracy and drift", () => {
  expect(summary(run, 0, 3)).toEqual({
    accuracy: "54.9%",
    change: "55.6%",
    issued: 70,
    correct: 61,
  });
  expect(summary({ ...run, frames: run.frames.slice(0, 3) }, 1, 0)).toMatchObject({
    change: "—",
    issued: 0,
  });
});

it("counts held requests separately and follows executed actions into peer history", () => {
  const sample = structuredClone(run);
  sample.frames = sample.frames.slice(0, 1);
  for (const c of sample.frames[0].cases) {
    c.routes = c.teams.map((team) =>
      team.map((_, i) =>
        i === 0
          ? { route: "human", action: null, reason: "weak", approvalId: "pending" }
          : { route: "evidence", action: c.truth, reason: "binding" }
      )
    );
  }
  expect(validOperations(sample, true)).toBe(true);
  expect(outcome(sample.frames[0].cases[0], 0, 0)).toBe("pending review");
  expect(authorityTotals(sample, 1, 0.25)[0]).toMatchObject({
    agent: 0,
    evidence: 18,
    human: 2,
    correct: 18,
    wrong: 0,
    loss: 0.5,
  });
  expect(authorityTotals(sample, 2, 0.25)[0].correct).toBe(0);
  expect(validOperations(run, true)).toBe(false);
});

it("validates the full learning trace and separates group counts from human decisions", () => {
  const study: OperationsRun = JSON.parse(
    readFileSync(new URL("../../../../examples/experiments/learning.json", import.meta.url), "utf8")
  );
  expect(validOperations(study, true, true)).toBe(true);
  const first = { ...study, frames: study.frames.slice(0, 1) };
  const rows = authorityTotals(first, 0, 0.5);
  expect(rows.reduce((sum, r) => sum + r.groups, 0)).toBe(4);
  expect(rows.reduce((sum, r) => sum + r.human, 0)).toBe(40);
  first.frames[0].cases[0].learned = { traces: 6 };
  expect(validOperations(first, true, true)).toBe(false);
});
