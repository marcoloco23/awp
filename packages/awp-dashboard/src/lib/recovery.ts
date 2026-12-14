import type { Run } from "./fleet";
export type Team = {
  truth: number;
  sensor: number[];
  bits: number[];
  alert: boolean;
  pool: boolean;
  reset: boolean;
};
export type Round = {
  seed: number;
  cycle: number;
  after: number;
  panels: number[][];
  teams: Team[];
};
export type RecoveryRun = Omit<Run, "frames" | "cycles"> & {
  policies: string[];
  post: number;
  frames: Round[];
};
export const correct = (team: Team) => team.bits.filter((b) => b === team.truth).length;
export function confirmation(rounds: Round[], team: number) {
  return rounds.find(
    (r, i) =>
      r.after >= 2 &&
      rounds[i - 1]?.after === r.after - 1 &&
      correct(r.teams[team]) >= 8 &&
      correct(rounds[i - 1].teams[team]) >= 8
  )?.after;
}
export function rank(run: RecoveryRun, seeds: number[]) {
  const completed = seeds
    .map((seed) => run.frames.filter((f) => f.seed === seed && f.after > 0))
    .filter((a) => a.length === run.post);
  if (!completed.length) return [];
  const all = completed.flat();
  return run.policies
    .map((name, i) => {
      const times = completed.map((a) => confirmation(a, i * 2));
      const accuracy = (index: number) =>
        (all.reduce((sum, r) => sum + correct(r.teams[index]), 0) * 10) / all.length;
      return {
        name,
        i,
        n: completed.length,
        failed: times.filter((t) => !t).length,
        relapses: completed.filter((rounds, j) =>
          rounds.some((r) => r.after > (times[j] ?? run.post) && correct(r.teams[i * 2]) < 8)
        ).length,
        speed: times.reduce<number>((s, t) => s + (t ?? run.post + 1), 0) / completed.length,
        changed: accuracy(i * 2),
        stable: accuracy(i * 2 + 1),
        actions: all.reduce(
          (sum, r) => sum + r.teams.slice(i * 2, i * 2 + 2).filter((t) => t.pool || t.reset).length,
          0
        ),
      };
    })
    .sort(
      (a, b) =>
        a.speed - b.speed || b.changed - a.changed || b.stable - a.stable || a.actions - b.actions
    );
}

// Offline control. Hold the previous majority on ties, starting at zero.
export function majorityBenchmark(run: RecoveryRun, seeds: number[], shared: boolean) {
  let score = 0,
    total = 0,
    changed = 0,
    stable = 0;
  for (const seed of seeds) {
    const frames = run.frames.filter((f) => f.seed === seed);
    if (frames.at(-1)?.after !== run.post) continue;
    let previousCorrect = false,
      confirmed = run.post + 1;
    const prediction = [0, 0];
    for (const f of frames) {
      for (const i of [0, 1]) {
        const team = f.teams[i];
        const evidence = shared ? team.sensor.slice(5) : team.sensor;
        const margin = 2 * evidence.filter(Boolean).length - evidence.length;
        if (margin !== 0) prediction[i] = Number(margin > 0);
        if (f.after && prediction[i] === team.truth) {
          if (i) stable++;
          else changed++;
        }
      }
      if (f.after) {
        total++;
        const hit = prediction[0] === f.teams[0].truth;
        if (hit && previousCorrect) confirmed = Math.min(confirmed, f.after);
        previousCorrect = hit;
      }
    }
    score += confirmed;
  }
  return { total, changed, stable, speed: total ? score / (total / run.post) : 0 };
}
