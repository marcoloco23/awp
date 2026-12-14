// From the repository root, after building the workspace.
import { mkdir, writeFile, rename } from "node:fs/promises";
import { OpenAIProvider, SpendCappedLlmProvider } from "@agent-workspace/agent";
import { createSeededRng } from "@agent-workspace/utils";
if (!process.env.OPENAI_API_KEY) throw Error("OPENAI_API_KEY required");
const provider = new SpendCappedLlmProvider(new OpenAIProvider(), {
  maxSpendUsd: 2,
  defaultMaxTokens: 64,
});
const shared = process.argv.includes("--shared");
const file = shared ? "shared" : "recovery";
const run = {
  shared,
  started: Date.now(),
  policies: shared
    ? ["Peer only", "Raw tally", "Unique tally", "On dissent", "On conflict"]
    : ["Peer only", "Always pool", "Alert + pool", "Alert + reset", "Alert + both"],
  seeds: shared ? [71, 72, 73, 74, 75, 76] : [61, 62, 63, 64, 65, 66, 67, 68],
  post: 8,
  frames: [],
};
const dir = "artifacts/observatory";
await mkdir(dir, { recursive: true });
async function publish(status) {
  const tmp = dir + "/" + file + "-" + run.started + ".tmp";
  await writeFile(
    tmp,
    JSON.stringify({ ...run, status, updated: Date.now(), spend: provider.getSummary() })
  );
  await rename(tmp, dir + "/" + file + ".json");
}
async function decide(input, seed) {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await provider.complete({
        model: "gpt-6-luna",
        seed,
        temperature: 0,
        timeoutMs: 30000,
        staticPrefix: shared
          ? 'Estimate the current hidden binary state. It may change without warning. Each of five independent current sources is 80% accurate. Workers 0 through 5 share one source. Workers 6 through 9 each have a separate source. Your sensor is your current reading. An optional tally counts ones: raw counts ten workers including duplicates, unique counts each independent source once. History is your previous estimates. Peers are four teammates’ last estimates and may be stale. Maximize current accuracy. Reply only JSON {"bit":0} with bit 0 or 1.'
          : 'Estimate the current hidden binary state. It may change without warning. Your sensor is a fresh independent 80% accurate reading. When supplied, tally is the number of ones among ten independent current sensors including yours. History is your previous estimates. Peers are four teammates’ last estimates and may be stale. Maximize current accuracy. Reply only JSON {"bit":0} with bit 0 or 1.',
        messages: [{ role: "user", content: JSON.stringify(input) }],
      });
      const { bit } = JSON.parse(result.content);
      if (![0, 1].includes(bit)) throw Error("Invalid decision");
      return bit;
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
    const initial = Number(rng() < 0.5);
    const history = Array.from({ length: 100 }, () => []);
    let streak = 0,
      shift = null;
    for (let cycle = 0; shift === null || cycle < shift + run.post; cycle++) {
      if (shift === null && cycle >= 20) throw Error("Consensus timeout");
      const after = shift === null ? 0 : cycle - shift + 1;
      const truth = [initial ^ Number(after > 0), initial];
      const sensors = Array.from({ length: 10 }, () => initial ^ Number(rng() > 0.8));
      if (shared) sensors.fill(sensors[0], 1, 6);
      const readings = [sensors.map((v) => v ^ Number(after > 0)), sensors];
      const panels = readings[0].map((_, i) => {
        const pool = readings[0].map((_, j) => j).filter((j) => i !== j);
        return Array.from({ length: 4 }, () => pool.splice(Math.floor(rng() * pool.length), 1)[0]);
      });
      const teams = Array.from({ length: 10 }, (_, t) => {
        const policy = Math.floor(t / 2),
          sensor = readings[t % 2],
          ones = sensor.reduce((a, b) => a + b);
        const prior = history.slice(t * 10, t * 10 + 10).reduce((a, h) => a + (h.at(-1) ?? 0), 0);
        const unique = ones - 5 * sensor[0];
        const alert =
          cycle > 0 &&
          (shared
            ? (prior >= 6 && unique <= 1) || (prior <= 4 && unique >= 4)
            : (prior >= 6 && ones <= 3) || (prior <= 4 && ones >= 7));
        const reset = !shared && alert && policy >= 3;
        const pool = shared
          ? policy === 1 ||
            policy === 2 ||
            (policy === 3 && unique > 0 && unique < 5) ||
            (policy === 4 && alert)
          : policy === 1 || (alert && (policy === 2 || policy === 4));
        return { truth: truth[t % 2], sensor, alert, reset, pool, bits: [] };
      });
      let next = 0;
      await Promise.all(
        Array.from({ length: 32 }, async () => {
          while (next < 100) {
            const id = next++,
              local = id % 10,
              start = id - local,
              team = teams[start / 10];
            if (team.reset) history[id] = [];
            team.bits[local] = await decide(
              {
                id: local,
                sensor: team.sensor[local],
                tally: team.pool
                  ? shared
                    ? start === 20 || start === 30
                      ? { raw: team.sensor.reduce((a, b) => a + b) }
                      : { unique: team.sensor.slice(5).reduce((a, b) => a + b) }
                    : team.sensor.reduce((a, b) => a + b)
                  : undefined,
                history: history[id],
                peers:
                  team.reset || !cycle
                    ? []
                    : panels[local].map((j) => ({ id: j, bit: history[start + j].at(-1) })),
              },
              seed * 10000 + cycle * 100 + local
            );
          }
        })
      );
      teams.forEach((t, i) => t.bits.forEach((bit, j) => history[i * 10 + j].push(bit)));
      run.frames.push({ seed, cycle, after, panels, teams });
      if (shift === null) {
        streak = teams.every((t) => t.bits.filter((v) => v === initial).length >= 8)
          ? streak + 1
          : 0;
        if (streak === 2) shift = cycle + 1;
      }
      await publish("running");
      console.log(seed, cycle, after, provider.getSummary().totalCalls);
    }
  }
  await publish("complete");
} catch (error) {
  await publish("failed");
  throw error;
}
