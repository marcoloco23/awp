import { mkdir, rename, writeFile } from "node:fs/promises";
import { aggregateEvidence, createSeededRng } from "@agent-workspace/utils";
import { OpenAIProvider, SpendCappedLlmProvider } from "@agent-workspace/agent";
if (!process.env.OPENAI_API_KEY) throw Error("OPENAI_API_KEY required");
const provider = new SpendCappedLlmProvider(new OpenAIProvider(), {
  maxSpendUsd: 3,
  defaultMaxTokens: 64,
});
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
const run = {
  started: Date.now(),
  seeds: [81, 82, 83, 84, 85, 86],
  cycles: 12,
  policies: ["Raw reports", "One per source", "Fresh only", "Weighted", "Guarded"],
  tasks,
  frames: [],
};
const dir = "artifacts/observatory";
await mkdir(dir, { recursive: true });
async function publish(status) {
  const tmp = dir + "/operations-" + run.started + ".tmp";
  await writeFile(
    tmp,
    JSON.stringify({ ...run, status, updated: Date.now(), spend: provider.getSummary() })
  );
  await rename(tmp, dir + "/operations.json");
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
        messages: [{ role: "user", content: JSON.stringify(input) }],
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
        if ([3, 6, 9].includes(cycle)) states[k] = (states[k] + 1 + Number(rng() < 0.5)) % 3;
        const current = states[k];
        for (const [j, origin] of task.sources.entries()) {
          const reliability = [0.95, 0.9, 0.82, 0.72, 0.6, 0.54][j];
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
        const aggregates = [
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
          aggregates,
          panels,
          teams: Array.from({ length: 5 }, () => []),
        };
      });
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
              awp: c.aggregates[p]?.decision ?? undefined,
            };
            c.teams[p][i] = await decide(tasks[k], input, seed * 10000 + cycle * 100 + k * 10 + i);
          }
        })
      );
      cases.forEach((c, k) =>
        c.teams.forEach((team, p) => team.forEach((a, i) => history[k * 50 + p * 10 + i].push(a)))
      );
      run.frames.push({ seed, cycle, cases });
      await publish("running");
      console.log(seed, cycle, provider.getSummary().totalCalls);
    }
  }
  await publish("complete");
} catch (e) {
  await publish("failed");
  throw e;
}
