import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const run = JSON.parse(
  await readFile(process.argv[2] || new URL("./fleet.json", import.meta.url), "utf8")
);
const count = (rows, p) => rows.filter(p).length;
const results = [],
  totals = [];
let checks = 0,
  repeat = 0,
  changedPanel = 0,
  corrected = 0,
  harmed = 0,
  flips = 0,
  self = 0;
const groups = ["Wrong majority", "Tie", "Correct majority"].map((start) => ({
  start,
  teams: 0,
  private: 0,
  peer: 0,
  adaptive: 0,
}));
const pairs = [0, 0, 0];
const exposure = Array.from({ length: 5 }, () => [0, 0]);
for (const seed of run.seeds) {
  const frames = run.frames.filter((f) => f.seed === seed);
  if (!frames.length) continue;
  const seen = new Set();
  const record = { seed };
  for (const [cycle, f] of frames.entries()) {
    assert.equal(f.cycle, cycle);
    assert.equal(f.votes.length, 100);
    const previous = frames[cycle - 1]?.votes;
    const row = (totals[cycle] ??= { cycle: cycle + 1, peer: 0, adaptive: 0, checks: 0, flips: 0 });
    for (const [i, v] of f.votes.entries()) {
      const twin = f.votes[(i + 50) % 100];
      assert.equal(v.sensor, twin.sensor);
      assert.equal(v.truth, twin.truth);
      assert.deepEqual(
        v.links.map((n) => n % 50),
        twin.links.map((n) => n % 50)
      );
      assert.equal(new Set(v.links).size, cycle ? 4 : 0);
      assert(v.links.every((n) => n !== i && Math.floor(n / 10) === Math.floor(i / 10)));
      assert(v.source === -1 || v.links.includes(v.source));
      assert([0, 1].includes(v.bit));
      assert.equal(
        v.opposing,
        count(v.links, (n) => previous[n].bit !== previous[i].bit)
      );
      assert.equal(v.recheck, cycle >= 2 && i >= 50 && v.opposing >= 3);
      if (v.bit === v.truth) row[i < 50 ? "peer" : "adaptive"]++;
      if (!previous) continue;
      const flip = previous[i].bit !== v.bit;
      if (i < 50) {
        exposure[v.opposing][0]++;
        exposure[v.opposing][1] += Number(flip);
      }
      if (flip) {
        flips++;
        row.flips++;
        if (v.source === -1) self++;
      }
      if (v.recheck) {
        row.checks++;
        checks++;
        if (seen.has(i)) repeat++;
        seen.add(i);
        if (v.links.some((n) => previous[n].bit !== frames[0].votes[n].bit)) changedPanel++;
        if (flip) {
          if (v.bit === v.truth) corrected++;
          else harmed++;
        }
      }
    }
    const score = (start, len) =>
      count(f.votes.slice(start, start + len), (v) => v.truth === v.bit);
    if ([0, 1, run.cycles - 1].includes(cycle))
      record["cycle" + (cycle + 1)] = [score(0, 50), score(50, 50)].join("/");
    if (cycle === run.cycles - 1)
      for (let i = 0; i < 50; i += 10) {
        const initial = count(frames[0].votes.slice(i, i + 10), (v) => v.bit === v.truth);
        const group = groups[1 + Math.sign(initial - 5)];
        group.teams++;
        group.private += initial;
        group.peer += score(i, 10);
        group.adaptive += score(i + 50, 10);
        pairs[1 + Math.sign(score(i + 50, 10) - score(i, 10))]++;
      }
  }
  results.push(record);
}
console.table(results);
console.table(totals);
console.table(groups);
console.log({
  checks,
  repeat,
  changedPanel,
  corrected,
  harmed,
  flips,
  self,
  pairs,
  exposure,
  spend: run.spend,
});
if (run.status === "complete") assert.equal(run.frames.length, run.seeds.length * run.cycles);
