import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { aggregateEvidence } from "@agent-workspace/utils";
const run = JSON.parse(
  await readFile(process.argv[2] || new URL("./operations.json", import.meta.url), "utf8")
);
assert.equal(run.status, "complete");
assert.equal(run.frames.length, run.seeds.length * 12);
const rows = run.policies.map((policy) => ({
  policy,
  correct: 0,
  onChange: 0,
  issued: 0,
  right: 0,
  changeRight: 0,
  agreed: 0,
  wrongUnanimous: 0,
}));
let delayed = 0,
  mirrors = 0,
  changes = 0;
for (const [n, f] of run.frames.entries()) {
  assert.equal(f.seed, run.seeds[Math.floor(n / 12)]);
  assert.equal(f.cycle, n % 12);
  assert.equal(f.cases.length, 2);
  for (const [k, c] of f.cases.entries()) {
    const task = run.tasks[k];
    const change = f.cycle > 0 && f.cycle % 3 === 0;
    if (f.cycle) assert.equal(c.truth !== run.frames[n - 1].cases[k].truth, change);
    if (change) changes++;
    const weights = Object.fromEntries(task.sources.map((s, i) => [s, [5, 4, 3, 2, 1, 1][i]]));
    assert(
      c.reports.every(
        (r) => r.arrived <= f.cycle && r.observed <= r.arrived && f.cycle - r.arrived <= 2
      )
    );
    const display = c.display.map((d) => {
      const r = c.reports.find((r) => r.origin === d.origin && r.observed === f.cycle - d.age);
      assert(r);
      assert.equal(d.signal, task.signals[task.actions.indexOf(r.value)]);
      if (d.via) mirrors++;
      else if (r.arrived > r.observed) delayed++;
      return r;
    });
    for (const [p, row] of rows.entries()) {
      const votes = c.teams[p];
      assert.equal(votes.length, 10);
      assert(votes.every((v) => task.actions.includes(v)));
      const correct = votes.filter((v) => v === c.truth).length;
      row.correct += correct;
      if (change) row.onChange += correct;
      if (!correct && new Set(votes).size === 1) row.wrongUnanimous++;
      if (!p) continue;
      const options = {
        now: f.cycle,
        maxAge: p === 1 ? 12 : 1,
        weights: p >= 3 ? weights : undefined,
        minOrigins: p === 4 ? 3 : 1,
        minMargin: p === 4 ? 3 : 0,
      };
      const a = aggregateEvidence([...c.reports].reverse(), options);
      assert.deepEqual(a, c.aggregates[p]);
      assert.deepEqual(aggregateEvidence(display, options).scores, a.scores);
      if (a.decision !== null) {
        row.issued++;
        row.agreed += votes.filter((v) => v === a.decision).length;
        if (a.decision === c.truth) {
          row.right++;
          if (change) row.changeRight++;
        }
      }
    }
  }
}
console.log({ changes, delayed, mirrors, calls: run.spend.totalCalls });
console.table(rows);
// Sensitivity analysis only. The models did not receive these current-only decisions.
const current = { correct: 0, issued: 0, changeRight: 0 };
for (const f of run.frames)
  for (const [k, c] of f.cases.entries()) {
    const weights = Object.fromEntries(
      run.tasks[k].sources.map((s, i) => [s, [5, 4, 3, 2, 1, 1][i]])
    );
    const { decision } = aggregateEvidence(c.reports, { now: f.cycle, maxAge: 0, weights });
    if (decision) current.issued++;
    if (decision === c.truth) {
      current.correct++;
      if (f.cycle > 0 && f.cycle % 3 === 0) current.changeRight++;
    }
  }
console.log("Current-only weighted replay", current);
