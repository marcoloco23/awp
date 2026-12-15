// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { summary, validOperations, type OperationsRun } from "./operations";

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
