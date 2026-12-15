"use client";
import { useState } from "react";
type Vote = {
  bit: number;
  truth: number;
  peers: number[];
  votes: number[];
  source: number;
  fresh: boolean;
};
const labels: Record<string, string> = {
  private: "Private reading",
  social: "Peer exchange",
  advisory: "Advisory",
  enforced: "Block cited relays",
  adaptive: "Adaptive recheck",
  revision: "Block revisions",
  fresh: "Always fresh",
  selective: "Selective replay",
  broad: "Broad replay",
};
const score = (a: Vote[]) => a.filter((v) => v.bit === v.truth).length;
const box = "rounded-xl bg-[var(--surface-1)] border border-[var(--border)] p-4";
const muted = "text-[var(--text-secondary)]";
const field = "rounded-md bg-[var(--surface-2)] p-2 text-sm";
export default function Observatory({
  arms,
  seed,
}: {
  arms: Record<string, Vote[]>;
  seed: number;
}) {
  const policies = Object.keys(arms).filter((k) => !["private", "social", "isolated"].includes(k));
  const [policy, setPolicy] = useState(
    arms.selective ? "selective" : arms.adaptive ? "adaptive" : "advisory"
  );
  const stages = ["private", "social", policy];
  const [team, setTeam] = useState(0);
  const [id, setId] = useState(0);
  const final = arms[policy];
  const counts = (a: Vote[], b: Vote[]) =>
    [true, false].map(
      (correct) => b.filter((v, i) => v.bit !== a[i].bit && (v.bit === v.truth) === correct).length
    );
  const teams = Array.from({ length: 10 }, (_, i) => i);
  return (
    <div className="max-w-6xl space-y-5 text-sm tabular-nums">
      <header className="flex flex-wrap justify-between items-end gap-3">
        <div>
          <h1 className="text-headline">Fleet observatory</h1>
          <a className="text-[var(--accent)] underline" href="?view=live">
            Follow live fleet →
          </a>
          <a className="ml-4 text-[var(--accent)] underline" href="?view=recovery">
            Recovery study →
          </a>
          <a className="ml-4 text-[var(--accent)] underline" href="?view=operations">
            Evidence study →
          </a>
          <a className="ml-4 text-[var(--accent)] underline" href="?view=authority">
            Authority →
          </a>
          <p className={muted}>GPT-6 Luna · 100 workers in 10 teams · Recorded decisions</p>
        </div>
        <div className="flex flex-wrap gap-3">
          <label>
            Seed{" "}
            <select
              id="seed"
              className={field}
              value={seed}
              onChange={(e) => location.assign("?seed=" + e.target.value)}
            >
              {teams.map((i) => (
                <option key={i}>{42 + i}</option>
              ))}
            </select>
          </label>
          <label>
            Final policy{" "}
            <select
              id="policy"
              className={field}
              value={policy}
              onChange={(e) => setPolicy(e.target.value)}
            >
              {policies.map((k) => (
                <option key={k} value={k}>
                  {labels[k]}
                </option>
              ))}
            </select>
          </label>
        </div>
      </header>
      <section className="grid gap-3 sm:grid-cols-3">
        {stages.map((k, i) => {
          const n = score(arms[k]),
            [gain, loss] = counts(arms[stages[Math.max(i - 1, 0)]], arms[k]);
          return (
            <div className={box} key={k}>
              <div>
                {i + 1} · {labels[k]}
              </div>
              <div className="text-3xl font-semibold my-2">
                {n}% <span className={"text-sm " + muted}>correct</span>
              </div>
              <div className="flex h-2 rounded overflow-hidden bg-[var(--surface-3)] mb-3">
                <div style={{ width: n + "%", background: "var(--accent)" }} />
              </div>
              {i ? (
                <span>
                  {gain} corrected · {loss} became wrong
                </span>
              ) : (
                <span className={muted}>One sensor per worker</span>
              )}
            </div>
          );
        })}
      </section>
      <div className="grid gap-4 lg:grid-cols-[1.15fr_1fr]">
        <section className={box}>
          <h2 className="font-semibold text-lg">Team accuracy</h2>
          <p className={muted}>Correct answers out of ten at each stage</p>
          <div className={"grid grid-cols-4 text-center text-xs py-3 " + muted}>
            <span>Team</span>
            <span>Private</span>
            <span>Peers</span>
            <span>Final</span>
          </div>
          {teams.map((i) => (
            <button
              key={i}
              id={"team-" + (i + 1)}
              aria-pressed={i === team}
              onClick={() => {
                setTeam(i);
                setId(i * 10);
              }}
              className="grid grid-cols-4 w-full items-center py-1 rounded hover:bg-[var(--surface-2)] aria-pressed:bg-[var(--accent-glow-strong)] cursor-pointer"
            >
              <span>{i + 1}</span>
              {stages.map((k, j) => {
                const n = score(arms[k].slice(i * 10, i * 10 + 10)),
                  delta = j ? n - score(arms[stages[j - 1]].slice(i * 10, i * 10 + 10)) : 0;
                return (
                  <span key={k} className="relative mx-1 py-1.5">
                    <span
                      className="absolute inset-y-0 left-0 rounded opacity-25"
                      style={{
                        width: n * 10 + "%",
                        background:
                          delta > 0
                            ? "var(--success)"
                            : delta < 0
                              ? "var(--danger)"
                              : "var(--accent)",
                      }}
                    />
                    <span className="relative">
                      {n}
                      {delta > 0 ? " ↑" : delta < 0 ? " ↓" : ""}
                    </span>
                  </span>
                );
              })}
            </button>
          ))}
        </section>
        <section className={box}>
          <h2 className="font-semibold text-lg">Team {team + 1}</h2>
          <p className={muted}>Final answers · ✓ correct · × wrong</p>
          <div className="grid grid-cols-5 gap-1 my-4">
            {teams.map((i) => {
              const w = team * 10 + i,
                ok = final[w].bit === final[w].truth;
              return (
                <button
                  id={"agent-" + w}
                  key={w}
                  onClick={() => setId(w)}
                  aria-pressed={w === id}
                  className="rounded py-3 cursor-pointer aria-pressed:ring-2 ring-[var(--accent)]"
                  style={{ background: ok ? "var(--success-dim)" : "var(--danger-dim)" }}
                >
                  {w} {ok ? "✓" : "×"}
                </button>
              );
            })}
          </div>
          <article aria-live="polite">
            <div className="flex justify-between">
              <h3 className="font-semibold">Worker {id}</h3>
              <span>True value {final[id].truth}</span>
            </div>
            {stages.map((k, j) => {
              const v = arms[k][id];
              return (
                <div key={k} className="border-t border-[var(--border)] mt-3 pt-3">
                  <div className="flex justify-between">
                    <span>
                      {j + 1} · {labels[k]}
                    </span>
                    <strong>
                      {v.bit} {v.bit === v.truth ? "✓" : "×"}
                    </strong>
                  </div>
                  {j > 0 && (
                    <>
                      <div className="flex gap-2 flex-wrap my-1">
                        {v.peers.map((peer, i) => (
                          <button
                            key={peer}
                            className={field + " cursor-pointer"}
                            onClick={() => setId(peer)}
                          >
                            #{peer} → {v.votes[i]}
                          </button>
                        ))}
                      </div>
                      <span className={"text-xs " + muted}>
                        {v.fresh ? "Fresh readings · " : ""}
                        {v.source === -1 ? "Cited own sensor" : "Cited worker " + v.source}
                      </span>
                    </>
                  )}
                </div>
              );
            })}
          </article>
        </section>
      </div>
      <section className={box}>
        <h2 className="text-lg font-semibold">Alternative final decisions</h2>
        <p className={muted}>
          Same first exchange, different policies. Select a row to compare the fleet and worker
          above.
        </p>
        {policies.map((k) => (
          <button
            key={k}
            onClick={() => setPolicy(k)}
            aria-pressed={policy === k}
            className="flex justify-between gap-2 w-full text-left py-3 px-2 rounded cursor-pointer aria-pressed:bg-[var(--accent-glow-strong)]"
          >
            <span>{labels[k]}</span>
            <span>
              {score(arms[k])}% · #{id} chose {arms[k][id].bit}
            </span>
          </button>
        ))}
        <p className={muted}>
          Each team estimates one hidden bit. Peer citations are self-reported.{" "}
          {seed >= 48
            ? "Replays select recorded fresh votes after any disagreement or missing vote (broad), or three opposing votes (selective). Other workers keep their enforced answer."
            : "Blocking cited relays removes peer estimates based on a reported source."}
        </p>
      </section>
    </div>
  );
}
