import type { aggregateEvidence, EvidenceReport } from "@agent-workspace/utils";
import type { Run } from "./fleet";
export type Observation = {
  truth: string;
  reports: EvidenceReport[];
  display: { origin: string; age: number; signal: string; via?: string }[];
  aggregates: (ReturnType<typeof aggregateEvidence> | null)[];
  panels: number[][];
  teams: string[][];
};
export type OperationsRun = Omit<Run, "frames"> & {
  policies: string[];
  tasks: { title: string; brief: string; actions: string[]; sources: string[] }[];
  frames: { seed: number; cycle: number; cases: Observation[] }[];
};
export function validOperations(r: OperationsRun) {
  return (
    r.cycles === 12 &&
    r.policies.length === 5 &&
    r.tasks.length === 2 &&
    Number.isFinite(r.updated) &&
    Number.isFinite(r.spend.totalCalls) &&
    ["running", "failed", "complete"].includes(r.status) &&
    Array.isArray(r.seeds) &&
    r.frames.every(
      (f, i) =>
        f.seed === r.seeds[Math.floor(i / 12)] &&
        f.cycle === i % 12 &&
        f.cases.length === 2 &&
        f.cases.every(
          (c, k) =>
            r.tasks[k].actions.includes(c.truth) &&
            c.teams.length === 5 &&
            c.aggregates.length === 5 &&
            c.aggregates.every((a, p) =>
              p === 0
                ? a === null
                : a &&
                  Array.isArray(a.origins) &&
                  Array.isArray(a.scores) &&
                  (a.decision === null || r.tasks[k].actions.includes(a.decision))
            ) &&
            Array.isArray(c.display) &&
            c.display.every(
              (d) =>
                r.tasks[k].sources.includes(d.origin) &&
                typeof d.signal === "string" &&
                Number.isInteger(d.age) &&
                d.age >= 0
            ) &&
            c.panels.length === 10 &&
            c.panels.every(
              (a) => a.length === 3 && a.every((n) => Number.isInteger(n) && n >= 0 && n < 10)
            ) &&
            c.teams.every((a) => a.length === 10 && a.every((v) => r.tasks[k].actions.includes(v)))
        )
    )
  );
}
export function score(c: Observation, p: number) {
  return c.teams[p].filter((a) => a === c.truth).length;
}
export function summary(run: OperationsRun, k: number, p: number) {
  const cases = run.frames.map((f) => f.cases[k]);
  const advice = cases.filter((c) => c.aggregates[p]?.decision);
  const changes = cases.filter((_, i) => run.frames[i].cycle > 0 && run.frames[i].cycle % 3 === 0);
  const accuracy = (a: Observation[]) =>
    a.length
      ? ((10 * a.reduce((sum, c) => sum + score(c, p), 0)) / a.length).toFixed(1) + "%"
      : "—";
  return {
    accuracy: accuracy(cases),
    change: accuracy(changes),
    issued: advice.length,
    correct: advice.filter((c) => c.aggregates[p]?.decision === c.truth).length,
  };
}
