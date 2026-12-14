// Run from the repository root. Only publish completed simultaneous rounds.
import { mkdir, writeFile, rename } from "node:fs/promises";
import { OpenAIProvider, SpendCappedLlmProvider } from "@agent-workspace/agent";
import { createSeededRng } from "@agent-workspace/utils";
if (!process.env.OPENAI_API_KEY) throw Error("OPENAI_API_KEY required");
const provider = new SpendCappedLlmProvider(new OpenAIProvider(), {
  maxSpendUsd: 2,
  defaultMaxTokens: 64,
});
const ids = Array.from({ length: 100 }, (_, i) => i);
const run = { started: Date.now(), seeds: [44, 52, 53, 54, 55, 56], cycles: 10, frames: [] };
const dir = "artifacts/observatory";
await mkdir(dir, { recursive: true });
async function publish(status) {
  const tmp = dir + "/" + run.started + ".tmp";
  await writeFile(
    tmp,
    JSON.stringify({ ...run, status, updated: Date.now(), spend: provider.getSummary() })
  );
  await rename(tmp, dir + "/latest.json");
}
async function decide(state, seed) {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await provider.complete({
        model: "gpt-6-luna",
        seed,
        temperature: 0,
        timeoutMs: 30000,
        staticPrefix:
          'Estimate one fixed hidden bit shared by your team. Each worker got one independent 70% accurate sensor reading. History lists your prior estimates. Peers report last estimates, possibly repeating evidence. When rechecked, peers instead show original private estimates. No new sensors. Maximize accuracy. Reply only JSON {"bit":0,"source":-1}. bit is 0 or 1. source is the peer ID you relied on most or -1 for yourself.',
        messages: [{ role: "user", content: JSON.stringify(state) }],
      });
      const { bit, source } = JSON.parse(result.content);
      if (![0, 1].includes(bit) || !(source === -1 || state.peers.some((p) => p.id === source)))
        throw Error("Invalid vote");
      return { bit, source };
    } catch (error) {
      if (attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}
await publish("running");
try {
  for (const seed of run.seeds) {
    const rng = createSeededRng(seed);
    const truth = ids.slice(0, 5).map(() => Number(rng() < 0.5));
    const sensors = ids.slice(0, 50).map((i) => truth[Math.floor(i / 10)] ^ Number(rng() > 0.7));
    const history = ids.map(() => []);
    for (let cycle = 0; cycle < run.cycles; cycle++) {
      const panels = ids.slice(0, 50).map((i) => {
        const pool = ids
          .slice(0, 50)
          .filter((j) => j !== i && Math.floor(i / 10) === Math.floor(j / 10));
        return cycle
          ? Array.from({ length: 4 }, () => pool.splice(Math.floor(rng() * pool.length), 1)[0])
          : [];
      });
      const votes = [];
      let next = 0;
      await Promise.all(
        Array.from({ length: 20 }, async () => {
          while (next < 100) {
            const id = next++,
              local = id % 50,
              offset = id - local;
            const links = panels[local].map((j) => j + offset);
            const opposing = links.filter((j) => history[j].at(-1) !== history[id].at(-1)).length;
            const recheck = id >= 50 && cycle >= 2 && opposing >= 3;
            const peers = links.map((j) => ({ id: j % 50, bit: history[j].at(recheck ? 0 : -1) }));
            const sensor = sensors[local];
            const { bit, source } = await decide(
              { id: local, sensor, history: history[id], peers, recheck },
              seed * 10000 + cycle * 100 + local
            );
            votes[id] = {
              bit,
              source: source < 0 ? -1 : source + offset,
              sensor,
              truth: truth[Math.floor(local / 10)],
              links,
              opposing,
              recheck,
            };
          }
        })
      );
      votes.forEach((v, i) => history[i].push(v.bit));
      run.frames.push({ seed, cycle, votes });
      await publish("running");
      console.log(seed, cycle, provider.getSummary().totalCalls);
    }
  }
  await publish("complete");
} catch (error) {
  await publish("failed");
  throw error;
}
