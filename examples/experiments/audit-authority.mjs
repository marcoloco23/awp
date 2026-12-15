import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { routeAuthority } from "@agent-workspace/agent";
import { aggregateEvidence } from "@agent-workspace/utils";
const run = JSON.parse(
  await readFile(process.argv[2] || new URL("./authority.json", import.meta.url), "utf8")
);
const pending = new Set();
const approvals = new Map();
const results = [];
const unused = run.spend.totalCalls - run.frames.length * 100;
assert(Number.isInteger(unused) && unused >= 0);
console.log("Recorded proposals", run.frames.length * 100, "extra calls", unused);
for (const [n, f] of run.frames.entries()) {
  assert.equal(f.cycle, n % 12);
  assert.equal(f.seed, run.seeds[Math.floor(n / 12)]);
  assert.equal(f.cases.length, 2);
  for (const [k, c] of f.cases.entries()) {
    const task = run.tasks[k];
    const weights = Object.fromEntries(task.sources.map((s, i) => [s, [5, 4, 3, 2, 1, 1][i]]));
    assert(c.reports.every((r) => r.arrived <= f.cycle));
    if (f.cycle) assert.equal(c.truth !== run.frames[n - 1].cases[k].truth, f.cycle % 3 === 0);
    for (const [p, policy] of run.policies.entries()) {
      if (p)
        assert.deepEqual(
          c.aggregates[p],
          aggregateEvidence(c.reports, { now: f.cycle, maxAge: 1, weights })
        );
      assert.equal(c.teams[p].length, 10);
      for (const [i, proposal] of c.teams[p].entries()) {
        assert(task.actions.includes(proposal));
        const { approvalId, ...recorded } = c.routes[p][i];
        const decision = routeAuthority({
          proposal,
          policy,
          weights,
          now: f.cycle,
          reports: c.reports,
        });
        assert.deepEqual(recorded, decision);
        if (decision.route === "human") {
          assert(approvalId && !pending.has(approvalId));
          pending.add(approvalId);
          approvals.set(approvalId, {
            actorDid: "did:awp:study-" + (k * 50 + p * 10 + i),
            toolArgs: { seed: f.seed, cycle: f.cycle, task: task.title, policy, action: proposal },
          });
        } else assert.equal(approvalId, undefined);
        results.push({
          ...decision,
          policy,
          seed: f.seed,
          cycle: f.cycle,
          task: k,
          truth: c.truth,
          proposal,
        });
      }
    }
  }
}
if (run.status === "complete") {
  assert.equal(run.frames.length, run.seeds.length * 12);
  assert.equal(pending.size, run.pending);
}
if (process.argv[3]) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(process.argv[3], { readOnly: true });
  try {
    const records = db.prepare("SELECT record_json FROM awp_approvals").all();
    assert.equal(records.length, pending.size);
    for (const row of records) {
      const { id, status, actorDid, toolArgs } = JSON.parse(row.record_json);
      assert.equal(status, "pending");
      assert.deepEqual({ actorDid, toolArgs }, approvals.get(id));
    }
    console.log("Matched pending approvals", records.length);
  } finally {
    db.close();
  }
}
console.log(run.status, run.spend.totalCalls, run.spend.totalCostUsd, pending.size);
const count = (rows, p) => rows.filter(p).length;
for (const [sample, filter] of Object.entries({
  all: () => true,
  explore: (d) => d.seed <= 94,
  holdout: (d) => d.seed >= 95,
  changes: (d) => d.cycle > 0 && d.cycle % 3 === 0,
})) {
  console.log(sample);
  for (const policy of run.policies) {
    const a = results.filter((d) => d.policy === policy && filter(d));
    const agent = count(a, (d) => d.route === "agent"),
      evidence = count(a, (d) => d.route === "evidence"),
      review = a.length - agent - evidence;
    const correct = count(a, (d) => d.action === d.truth),
      wrong = a.length - correct - review;
    const saved = count(a, (d) => d.action === d.truth && d.proposal !== d.truth),
      harmed = count(a, (d) => d.action && d.action !== d.truth && d.proposal === d.truth);
    console.log(policy, {
      agent,
      evidence,
      review,
      correct,
      wrong,
      saved,
      harmed,
      loss: wrong + review * 0.25,
    });
  }
}
