import type { aggregateEvidence, EvidenceReport } from "@agent-workspace/utils";
import type { Run } from "./fleet";
export type Observation = {
  routes?: {
    route: "agent" | "human" | "evidence";
    reason: string;
    action: string | null;
    approvalId?: string;
  }[][];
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
export function validOperations(r: OperationsRun, authority = false) {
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
            (!authority ||
              (c.routes?.length === 5 &&
                c.routes.every(
                  (team) =>
                    team.length === 10 &&
                    team.every(
                      (d) =>
                        typeof d.reason === "string" &&
                        (d.route === "human"
                          ? d.action === null && !!d.approvalId
                          : (d.route === "agent" || d.route === "evidence") &&
                            d.action !== null &&
                            r.tasks[k].actions.includes(d.action))
                    )
                ))) &&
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
  if (c.routes) return c.routes[p].filter((d) => d.action === c.truth).length;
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

export function outcome(c: Observation, p: number, i: number) {
  return c.routes ? (c.routes[p][i].action ?? "pending review") : c.teams[p][i];
}
export function authorityTotals(run: OperationsRun, split: number, reviewCost: number) {
  const frames = run.frames.filter(
    (f) => !split || (split === 1 ? run.seeds.indexOf(f.seed) < 4 : run.seeds.indexOf(f.seed) >= 4)
  );
  return run.policies
    .map((name, p) => {
      let agent = 0,
        evidence = 0,
        human = 0,
        correct = 0,
        wrong = 0;
      for (const f of frames)
        for (const c of f.cases)
          for (const d of c.routes?.[p] ?? []) {
            if (d.route === "human") {
              human++;
              continue;
            }
            if (d.route === "agent") agent++;
            else evidence++;
            if (d.action === c.truth) correct++;
            else wrong++;
          }
      return { name, p, agent, evidence, human, correct, wrong, loss: wrong + human * reviewCost };
    })
    .sort((a, b) => a.loss - b.loss || a.human - b.human);
}
