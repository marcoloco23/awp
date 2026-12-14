import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createSeededRng } from "@agent-workspace/utils";
const sum = (a) => a.reduce((x, y) => x + y, 0);
const correct = (t) => t.bits.filter((v) => v === t.truth).length;
const root = process.argv[2] || new URL(".", import.meta.url).pathname;
for (const file of ["recovery", "shared"]) {
  const run = JSON.parse(await readFile(root + "/" + file + ".json", "utf8"));
  const shared = file === "shared";
  const results = [];
  assert.equal(run.frames.length * 100, run.spend.totalCalls);
  for (const seed of run.seeds) {
    const frames = run.frames.filter((f) => f.seed === seed);
    if (!frames.length) {
      assert.notEqual(run.status, "complete");
      continue;
    }
    const rng = createSeededRng(seed);
    const truth = Number(rng() < 0.5);
    let streak = 0,
      after = 0;
    for (const [cycle, f] of frames.entries()) {
      assert.equal(f.cycle, cycle);
      assert.equal(f.after, after);
      const sensors = Array.from({ length: 10 }, () => truth ^ Number(rng() > 0.8));
      if (shared) sensors.fill(sensors[0], 1, 6);
      const panels = sensors.map((_, i) => {
        const other = sensors.map((_, j) => j).filter((j) => j !== i);
        return Array.from(
          { length: 4 },
          () => other.splice(Math.floor(rng() * other.length), 1)[0]
        );
      });
      assert.deepEqual(f.panels, panels);
      assert.equal(f.teams.length, 10);
      for (const [i, t] of f.teams.entries()) {
        const flip = Number(after > 0 && i % 2 === 0);
        assert.equal(t.truth, truth ^ flip);
        assert.deepEqual(
          t.sensor,
          sensors.map((b) => b ^ flip)
        );
        assert.equal(t.bits.length, 10);
        assert(t.bits.every((b) => [0, 1].includes(b)));
        const votes = shared ? t.sensor.slice(5) : t.sensor;
        const previous = cycle ? sum(frames[cycle - 1].teams[i].bits) : 5;
        const opposition = votes.filter((v) => v !== Number(previous > 5)).length;
        const alert = previous !== 5 && opposition >= (shared ? 4 : 7);
        assert.equal(t.alert, alert);
        assert.equal(t.reset, !shared && i >= 6 && alert);
        const expected = shared
          ? [false, true, true, new Set(votes).size > 1, alert]
          : [false, true, alert, false, alert];
        assert.equal(t.pool, expected[Math.floor(i / 2)]);
      }
      streak = f.teams.every((t) => correct(t) >= 8) ? streak + 1 : 0;
      if (after || streak === 2) after++;
    }
    const post = frames.filter((f) => f.after);
    if (run.status === "complete") assert.equal(post.length, 8);
    if (post.length !== 8) continue;
    const predictions = [0, 0];
    const hits = [[], []];
    for (const f of frames) {
      for (const i of [0, 1]) {
        const team = f.teams[i];
        const votes = team.sensor.slice(shared ? 5 : 0);
        if (sum(votes) * 2 !== votes.length) predictions[i] = Number(sum(votes) > votes.length / 2);
        if (f.after) hits[i].push(predictions[i] === team.truth ? 1 : 0);
      }
    }
    const confirmation = hits[0].findIndex((v, i) => v && hits[0][i - 1]);
    results.push({
      seed,
      name: "Offline majority",
      speed: confirmation === -1 ? 9 : confirmation + 1,
      changed: sum(hits[0]),
      stable: sum(hits[1]),
      actions: 0,
      first: hits[0][0],
      relapses: Number(confirmation >= 0 && hits[0].slice(confirmation + 1).includes(0)),
    });
    for (const [i, name] of run.policies.entries()) {
      const scores = post.map((f) => correct(f.teams[i * 2]));
      const speed = scores.findIndex((v, j) => v >= 8 && scores[j - 1] >= 8);
      const actions = sum(
        post.map((f) => f.teams.slice(i * 2, i * 2 + 2).filter((t) => t.pool || t.reset).length)
      );
      results.push({
        seed,
        name,
        speed: speed < 0 ? 9 : speed + 1,
        changed: sum(scores),
        stable: sum(post.map((f) => correct(f.teams[i * 2 + 1]))),
        actions,
        first: scores[0],
        relapses: Number(speed >= 0 && scores.slice(speed + 1).some((v) => v < 8)),
      });
    }
  }
  console.log(file, run.status, run.spend.totalCalls, run.spend.totalCostUsd);
  for (const seeds of [
    run.seeds,
    run.seeds.slice(0, run.seeds.length / 2),
    run.seeds.slice(run.seeds.length / 2),
  ]) {
    console.log(seeds.join(","));
    for (const name of [...run.policies, "Offline majority"]) {
      const group = results.filter((r) => r.name === name && seeds.includes(r.seed));
      if (!group.length) continue;
      const total = (k) => sum(group.map((r) => r[k]));
      console.log(
        name,
        group.map((r) => r.speed).join("/"),
        "mean",
        total("speed") / group.length,
        "correct",
        total("changed"),
        "stable",
        total("stable"),
        "actions",
        total("actions"),
        "first",
        total("first"),
        "relapses",
        total("relapses")
      );
    }
  }
}
