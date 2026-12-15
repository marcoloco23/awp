import assert from "node:assert/strict";
import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { aggregateEvidence, learnSourceWeights, createSeededRng } from "@agent-workspace/utils";
import { SqliteStore } from "@agent-workspace/store";
import {
  OpenAIProvider,
  SpendCappedLlmProvider,
  PolicyEngine,
  evaluateAuthority,
} from "@agent-workspace/agent";
if (!process.env.OPENAI_API_KEY) throw Error("OPENAI_API_KEY required");

const tasks = [
  {
    title: "Checkout incident",
    brief:
      "Triage checkout every 5 minutes. Choose monitor for normal performance, database for connection saturation or payments for upstream payment failures.",
    actions: ["monitor", "database", "payments"],
    signals: [
      "checkout 200, p95 190ms, errors 0.1%",
      "SQL pool 99%, connection wait 4s",
      "gateway 502 on 34% of authorizations",
    ],
    sources: ["traces", "synthetic", "metrics", "support", "statusPage", "chat"],
  },
  {
    title: "Parcel exception",
    brief:
      "Reassess a priority shipment hourly. Choose track for normal transit, rebook for missed carrier departure or documents for a customs hold.",
    actions: ["track", "rebook", "documents"],
    signals: [
      "departed hub, ETA on schedule",
      "load missed linehaul cutoff, next truck tomorrow",
      "clearance blocked, invoice required",
    ],
    sources: ["scanner", "carrierAPI", "broker", "dispatch", "portal", "email"],
  },
];
const learning = process.argv.includes("--learning");
const authority = learning || process.argv.includes("--authority");
const file = learning ? "learning" : authority ? "authority" : "operations";
const run = {
  started: Date.now(),
  seeds: learning
    ? [101, 102, 103, 104, 105, 106, 107, 108]
    : authority
      ? [91, 92, 93, 94, 95, 96, 97, 98]
      : [81, 82, 83, 84, 85, 86],
  cycles: learning ? 18 : 12,
  policies: learning
    ? ["independent", "adaptive", "learned adaptive", "cautious", "learned cautious"]
    : authority
      ? ["independent", "weighted", "guarded", "adaptive", "cautious"]
      : ["Raw reports", "One per source", "Fresh only", "Weighted", "Guarded"],
  tasks,
  frames: [],
};
const dir = "artifacts/observatory";
await mkdir(dir, { recursive: true });
let prior;
if (process.argv.includes("--resume")) {
  if (!authority) throw Error("Only authority snapshots support resume");
  const saved = JSON.parse(await readFile(dir + "/" + file + ".json", "utf8"));
  assert.equal(saved.status, "failed");
  assert(Number.isSafeInteger(saved.started));
  for (const key of ["tasks", "seeds", "policies", "cycles"])
    assert.deepEqual(saved[key], run[key]);
  run.started = saved.started;
  run.frames = saved.frames;
  prior = saved.spend;
}
const provider = new SpendCappedLlmProvider(new OpenAIProvider(), {
  maxSpendUsd: 3 - (prior?.totalCostUsd ?? 0),
  defaultMaxTokens: 64,
});
const store = authority
  ? new SqliteStore({ path: dir + "/" + file + "-" + run.started + ".sqlite" })
  : null;
await store?.initialize();
if (prior) {
  const ids = run.frames.flatMap((f) =>
    f.cases.flatMap((c) =>
      c.routes
        .flat()
        .map((d) => d.approvalId)
        .filter(Boolean)
    )
  );
  assert.deepEqual(
    (await store.approvals.list({ status: "pending" })).map((a) => a.id).sort(),
    ids.sort()
  );
}
const engine = store ? new PolicyEngine({ store, mode: "enforced" }) : null;
async function publish(status) {
  const tmp = dir + "/" + file + "-" + run.started + ".tmp";
  const spend = provider.getSummary();
  if (prior) {
    for (const key of [
      "totalCalls",
      "totalCostUsd",
      "totalInputTokens",
      "totalCachedInputTokens",
      "totalOutputTokens",
    ])
      spend[key] += prior[key];
    spend.maxSpendUsd = 3;
  }
  await writeFile(tmp, JSON.stringify({ ...run, status, updated: Date.now(), spend }));
  await rename(tmp, dir + "/" + file + ".json");
}
async function decide(task, input, seed) {
  for (let i = 0; ; i++) {
    try {
      const result = await provider.complete({
        model: "gpt-6-luna",
        seed,
        temperature: 0,
        timeoutMs: 30000,
        staticPrefix:
          task.brief +
          ' Reports may be unreliable, delayed, or mirrored. Lower age is newer. Peers are previous actions. An optional AWP recommendation is advisory. Choose the most appropriate action now. Reply only JSON {"action":"one action name"}.',
        messages: [
          {
            role: "user",
            content:
              JSON.stringify(input) +
              (i
                ? " Choose exactly one of " +
                  task.actions.join(", ") +
                  ". Pending review is not an action."
                : ""),
          },
        ],
      });
      const { action } = JSON.parse(result.content);
      if (!task.actions.includes(action)) throw Error("Invalid action");
      return action;
    } catch (error) {
      if (i >= 2) throw error;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}
await publish("running");
try {
  for (const seed of run.seeds) {
    const rng = createSeededRng(seed);
    const buffers = [[], []],
      history = Array.from({ length: 100 }, () => []);
    const states = [0, 0];
    for (let cycle = 0; cycle < run.cycles; cycle++) {
      const cases = tasks.map((task, k) => {
        if (cycle && cycle % 3 === 0) states[k] = (states[k] + 1 + Number(rng() < 0.5)) % 3;
        const current = states[k];
        for (const [j, origin] of task.sources.entries()) {
          const reliability = [0.95, 0.9, 0.82, 0.72, 0.6, 0.54][
            learning && cycle >= 9 ? 5 - j : j
          ];
          const outage = (seed + cycle + k) % 7 === 0 && j < 2;
          const value =
            outage || rng() > reliability ? (current + 1 + Number(rng() < 0.5)) % 3 : current;
          const lag = cycle === 0 ? 0 : Math.floor(rng() * [1, 2, 2, 3, 4, 4][j]);
          buffers[k].push({
            origin,
            value: task.actions[value],
            observed: cycle,
            arrived: cycle + lag,
          });
        }
        const reports = buffers[k].filter((r) => r.arrived <= cycle && cycle - r.arrived <= 2);
        const display = task.sources.flatMap((origin, j) => {
          const last = reports.filter((r) => r.origin === origin).at(-1);
          if (!last) return [];
          const report = {
            origin,
            age: cycle - last.observed,
            signal: task.signals[task.actions.indexOf(last.value)],
          };
          return j === 5
            ? [report, { ...report, via: "digest" }, { ...report, via: "timeline" }]
            : [report];
        });
        const weights = Object.fromEntries(task.sources.map((s, j) => [s, [5, 4, 3, 2, 1, 1][j]]));
        const learned = learning
          ? learnSourceWeights(
              weights,
              buffers[k],
              run.frames
                .filter((f) => f.seed === seed && f.cycle < cycle)
                .map((f) => ({ observed: f.cycle, arrived: f.cycle + 2, value: f.cases[k].truth })),
              cycle
            )
          : undefined;
        const aggregates = authority
          ? [
              null,
              ...[1, 2, 3, 4].map((p) =>
                aggregateEvidence(reports, {
                  now: cycle,
                  maxAge: 1,
                  weights: learned && p % 2 === 0 ? learned : weights,
                })
              ),
            ]
          : [
              null,
              ...[1, 2, 3, 4].map((p) =>
                aggregateEvidence(reports, {
                  now: cycle,
                  maxAge: p === 1 ? 12 : 1,
                  weights: p >= 3 ? weights : undefined,
                  minOrigins: p === 4 ? 3 : 1,
                  minMargin: p === 4 ? 3 : 0,
                })
              ),
            ];
        const panels = Array.from({ length: 10 }, (_, i) =>
          [1, 3, 6].map((d) => (i + d + (cycle % 3)) % 10)
        );
        return {
          truth: task.actions[current],
          reports,
          display,
          ...(learning ? { learned } : {}),
          aggregates,
          panels,
          teams: Array.from({ length: 5 }, () => []),
        };
      });
      const saved = run.frames[run.seeds.indexOf(seed) * run.cycles + cycle];
      if (saved) {
        assert.equal(saved.seed, seed);
        assert.equal(saved.cycle, cycle);
        saved.cases.forEach(({ routes, teams, ...other }, k) => {
          assert.deepEqual({ ...cases[k], teams }, { ...other, teams });
          routes.forEach((team, p) =>
            team.forEach((d, i) => history[k * 50 + p * 10 + i].push(d.action ?? "pending review"))
          );
        });
        continue;
      }
      let next = 0;
      await Promise.all(
        Array.from({ length: 32 }, async () => {
          while (next < 100) {
            const id = next++,
              k = Math.floor(id / 50),
              p = Math.floor(id / 10) % 5,
              i = id % 10,
              c = cases[k];
            const input = {
              worker: i,
              reports: c.display,
              history: history[id].slice(-3),
              peers: cycle ? c.panels[i].map((j) => history[id - i + j].at(-1)) : [],
              awp: authority ? undefined : (c.aggregates[p]?.decision ?? undefined),
            };
            c.teams[p][i] = await decide(tasks[k], input, seed * 10000 + cycle * 100 + k * 10 + i);
          }
        })
      );
      for (const [k, c] of cases.entries()) {
        const task = tasks[k];
        const weights = Object.fromEntries(task.sources.map((s, i) => [s, [5, 4, 3, 2, 1, 1][i]]));
        if (engine) c.routes = c.teams.map(() => []);
        for (const [p, team] of c.teams.entries())
          for (const [i, proposal] of team.entries()) {
            const id = k * 50 + p * 10 + i;
            let action = proposal;
            if (engine) {
              const result = await evaluateAuthority(
                engine,
                {
                  proposal,
                  policy: run.policies[p].replace("learned ", ""),
                  reports: c.reports,
                  now: cycle,
                  weights: learning && (p === 2 || p === 4) ? c.learned : weights,
                },
                task.actions,
                {
                  actorDid: "did:awp:study-" + id,
                  toolName: "study.classify",
                  toolArgs: { seed, cycle, task: task.title, policy: run.policies[p] },
                }
              );
              if (result.route === "denied") throw Error(result.reason);
              c.routes[p].push(result);
              action = result.action ?? "pending review";
            }
            history[id].push(action);
          }
      }
      run.frames.push({ seed, cycle, cases });
      await publish("running");
      console.log(seed, cycle, provider.getSummary().totalCalls + (prior?.totalCalls ?? 0));
    }
  }
  if (store) {
    run.pending = (await store.approvals.list({ status: "pending" })).length;
    if (!(await store.events.verifyChain()).valid) throw Error("Invalid event chain");
  }
  await publish("complete");
} catch (e) {
  await publish("failed");
  throw e;
} finally {
  await store?.close();
}
