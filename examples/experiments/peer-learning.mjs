// Run from the built repo with OPENAI_API_KEY. Each seed has 10 independent teams.
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { OpenAIProvider, SpendCappedLlmProvider, PolicyEngine } from "@agent-workspace/agent";
import { SqliteStore } from "@agent-workspace/store";
import { createSeededRng } from "@agent-workspace/utils";
const out = process.argv[2];
if (!out || !process.env.OPENAI_API_KEY)
  throw Error("Supply a new output directory and OPENAI_API_KEY");
await mkdir(out);
const provider = new SpendCappedLlmProvider(new OpenAIProvider(), {
  maxSpendUsd: 2,
  defaultMaxTokens: 64,
});
const ids = Array.from({ length: 100 }, (_, i) => i);
async function decide(seed, round, arm, states) {
  const decisions = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      while (next < 100) {
        const id = next++,
          state = states[id];
        const res = await provider.complete({
          model: "gpt-6-luna",
          temperature: 0,
          seed: seed * 1000 + round * 100 + id,
          timeoutMs: 30000,
          staticPrefix:
            'Infer a hidden binary value. Each worker has one independent private sensor reading with 70% accuracy. All workers in your team estimate the same value. Peer estimates may repeat evidence. Maximize accuracy. Reply only JSON {"bit":0,"source":-1}. bit is your best estimate (0 or 1). source is the worker ID whose estimate you relied on most, or -1 for your own sensor.',
          messages: [{ role: "user", content: JSON.stringify(state) }],
        });
        const d = JSON.parse(res.content);
        if (
          ![0, 1].includes(d.bit) ||
          !(d.source === -1 || state.peers.some((p) => p.id === d.source))
        )
          throw Error(JSON.stringify({ id, d, state }));
        decisions[id] = { id, ...d };
      }
    })
  );
  await writeFile(
    out + "/" + seed + "-" + arm + ".json",
    JSON.stringify({ states, decisions, spend: provider.getSummary() })
  );
  console.log(seed, arm, provider.getSummary().totalCalls);
  return decisions;
}
const control = process.argv[3] === "--fresh";
const selective = process.argv[3] === "--selective";
const adaptive = selective || control || process.argv[3] === "--adaptive";
for (const seed of selective ? [48, 49, 50, 51] : adaptive ? [44, 45, 46, 47] : [42, 43]) {
  const rng = createSeededRng(seed);
  const truth = ids.slice(0, 10).map(() => Number(rng() < 0.5));
  const initial = ids.map((id) => ({
    id,
    sensor: truth[Math.floor(id / 10)] ^ Number(rng() > 0.7),
    peers: [],
  }));
  await writeFile(out + "/" + seed + "-truth.json", JSON.stringify(truth));
  const sample = (id) => {
    const pool = ids.filter((i) => i !== id && Math.floor(i / 10) === Math.floor(id / 10));
    return Array.from({ length: 4 }, () => pool.splice(Math.floor(rng() * pool.length), 1)[0]);
  };
  const original = control ? process.argv[4] : adaptive ? undefined : process.argv[3];
  async function baseline(round, name, states) {
    if (!original) return decide(seed, round, name, states);
    const saved = JSON.parse(await readFile(original + "/" + seed + "-" + name + ".json", "utf8"));
    if (JSON.stringify(saved.states) !== JSON.stringify(states)) throw Error("Baseline mismatch");
    return saved.decisions;
  }
  const first = await baseline(0, "private", initial);
  const social = initial.map((s) => ({
    ...s,
    previous: first[s.id].bit,
    peers: sample(s.id).map((i) => first[i]),
  }));
  const second = await baseline(1, "social", social);
  const links = ids.map(sample);
  if (control) {
    if (!original) throw Error("Provide the adaptive run directory");
    await decide(
      seed,
      2,
      "fresh",
      initial.map((s) => ({ ...s, previous: second[s.id].bit, peers: freshPeers(s.id) }))
    );
    continue;
  }
  function freshPeers(id) {
    const seen = new Set(social[id].peers.map((p) => p.id));
    return first
      .filter(
        (p) => p.id !== id && Math.floor(p.id / 10) === Math.floor(id / 10) && !seen.has(p.id)
      )
      .slice(0, 4);
  }
  if (!adaptive)
    await decide(
      seed,
      1,
      "isolated",
      social.map((s) => ({ ...s, peers: [] }))
    );
  for (const arm of adaptive
    ? selective
      ? ["enforced", "fresh"]
      : ["advisory", "enforced", "adaptive"]
    : original
      ? ["revision"]
      : ["advisory", "enforced", "revision"]) {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      const engine = new PolicyEngine({
        store,
        mode: arm === "advisory" ? "advisory" : "enforced",
        policy: { propagation: { maxHops: 0, quarantineOnHopViolation: false } },
      });
      const allowed = [];
      for (const d of second) {
        const actorDid = "did:awp:w" + d.id,
          now = new Date().toISOString();
        await store.agents.upsert({
          id: "w" + d.id,
          did: actorDid,
          name: "worker" + d.id,
          status: "active",
          createdAt: now,
          updatedAt: now,
        });
        allowed.push(
          (
            await engine.evaluateMessageSend({
              actorDid,
              channel: "team",
              body: String(d.bit),
              hopCount: Number(
                d.source !== -1 || (arm === "revision" && d.bit !== first[d.id].bit)
              ),
            })
          ).allowed
        );
      }
      const states = initial.map((s) => ({
        ...s,
        previous: second[s.id].bit,
        peers: links[s.id].filter((i) => allowed[i]).map((i) => second[i]),
      }));
      if (arm === "fresh") for (const state of states) state.peers = freshPeers(state.id);
      if (arm === "adaptive") {
        for (const state of states) {
          // Recheck contested estimates against previously unseen independent readings.
          if (state.peers.length === 4 && state.peers.every((p) => p.bit === state.previous))
            continue;
          state.peers = freshPeers(state.id);
        }
      }
      await writeFile(
        out + "/" + seed + "-" + arm + "-policy.json",
        JSON.stringify({ links, allowed, chain: await store.events.verifyChain() })
      );
      await decide(seed, 2, arm, states);
    } finally {
      await store.close();
    }
  }
}
