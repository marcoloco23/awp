"use client";
import { useState } from "react";
import { status } from "@/lib/fleet";
import { score, summary, type OperationsRun } from "@/lib/operations";
import { useFleetFeed } from "./useFleetFeed";
const box = "rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4 space-y-3";
const muted = "text-[var(--text-secondary)]";
const pick =
  "p-2 cursor-pointer rounded bg-[var(--surface-2)] aria-pressed:ring-2 ring-[var(--accent)] disabled:opacity-40";
const link = "cursor-pointer underline text-[var(--accent)]";
export default function Operations({
  archive,
  initialId,
  initialSeed,
  initialCycle,
}: {
  archive: boolean;
  initialId: number;
  initialSeed: number;
  initialCycle: number;
}) {
  const { snapshot, error, now } = useFleetFeed<OperationsRun>(archive, "operations");
  const [seed, select] = useState(initialSeed),
    [index, seek] = useState(initialCycle - 1),
    [id, inspect] = useState(
      Number.isInteger(initialId) && initialId >= 0 && initialId < 100 ? initialId : 30
    );
  const run = snapshot?.run;
  const selected = run?.seeds.includes(seed) ? seed : run?.frames.at(-1)?.seed;
  const frames = run?.frames.filter((f) => f.seed === selected) ?? [];
  const f = Number.isInteger(index) && index >= 0 && index < 12 ? frames[index] : frames.at(-1);
  const k = Math.floor(id / 50),
    p = Math.floor(id / 10) % 5,
    i = id % 10,
    start = id - i;
  const c = f?.cases[k],
    a = c?.aggregates[p];
  const jump = (cycle: number) => {
    select(selected ?? NaN);
    seek(cycle);
  };
  return (
    <div className="max-w-6xl text-sm space-y-4 tabular-nums">
      <header className="flex flex-wrap justify-between gap-3 items-center">
        <div>
          <h1 className="text-headline">Evidence under change</h1>
          <p className={muted}>100 Luna workers · Simulated operations · Five matched policies</p>
        </div>
        <nav className="flex gap-4">
          <a className={link} href="?view=live">
            Fleet
          </a>
          <a className={link} href="?view=recovery">
            Recovery
          </a>
          <a className={link} href={archive ? "?view=operations" : "?view=evidence"}>
            {archive ? "Live study" : "Reference run"}
          </a>
        </nav>
      </header>
      {error && (
        <p role="alert">
          Disconnected. Retrying every four seconds. Any visible snapshot may be stale.
        </p>
      )}
      {!run && !error && <p>Loading decisions…</p>}
      {run && (
        <>
          <section className={box}>
            <div className="flex flex-wrap gap-3 justify-between">
              <strong role="status">
                {error ? "Disconnected" : snapshot.archive ? "Reference run" : status(run, now)} ·{" "}
                {run.spend.totalCalls.toLocaleString()} calls
              </strong>
              <span className={muted}>
                {run.frames.length}/{run.seeds.length * run.cycles} rounds ·{" "}
                {new Date(run.updated).toLocaleString()}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {run.tasks.map((t, j) => (
                <button
                  className={pick}
                  key={t.title}
                  aria-pressed={k === j}
                  onClick={() => inspect(j * 50 + (id % 50))}
                >
                  {t.title}
                </button>
              ))}
              <span className="ml-2">Seed</span>
              {run.seeds.map((s) => (
                <button
                  className={pick}
                  aria-pressed={selected === s}
                  disabled={!run.frames.some((r) => r.seed === s)}
                  key={s}
                  onClick={() => {
                    select(s);
                    seek(NaN);
                  }}
                >
                  {s}
                </button>
              ))}
              <button
                className={link}
                onClick={() => {
                  select(NaN);
                  seek(NaN);
                }}
              >
                Follow latest
              </button>
            </div>
            <p className={muted}>{run.tasks[k].brief}</p>
          </section>
          {!f && <p>Waiting for this round.</p>}
          {c && f && (
            <>
              <section className={box}>
                <h2 className="text-lg font-semibold">Correct decisions out of ten</h2>
                <div
                  className="grid gap-1 items-center text-xs sm:text-sm"
                  style={{ gridTemplateColumns: "clamp(72px,18vw,115px) repeat(12,minmax(0,1fr))" }}
                >
                  {["Round", ...run.policies].map((name, row) => (
                    <div key={name} className="contents">
                      <span className={row === p + 1 ? "font-bold" : muted}>{name}</span>
                      {Array.from({ length: 12 }, (_, j) => {
                        const change = j > 0 && j % 3 === 0;
                        if (!row)
                          return (
                            <span
                              key={j}
                              className={
                                "text-center " + (change ? "text-[var(--accent)] font-bold" : muted)
                              }
                            >
                              {j + 1}
                            </span>
                          );
                        if (!frames[j]) return <span key={j} />;
                        const n = score(frames[j].cases[k], row - 1);
                        return (
                          <button
                            key={j}
                            aria-label={name + " round " + (j + 1) + " correct " + n}
                            aria-pressed={row === p + 1 && f.cycle === j}
                            className={
                              "py-2 rounded cursor-pointer aria-pressed:ring-2 ring-[var(--accent)] " +
                              (change ? "border-l-2 border-[var(--accent)]" : "")
                            }
                            style={{
                              background:
                                n >= 8
                                  ? "var(--success-dim)"
                                  : n < 6
                                    ? "var(--danger-dim)"
                                    : "var(--warning-dim)",
                            }}
                            onClick={() => {
                              inspect(k * 50 + (row - 1) * 10 + i);
                              jump(j);
                            }}
                          >
                            {n}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
                <p className={muted}>
                  Blue lines mark changes in the underlying state. Select a cell to inspect the
                  reports and worker decisions.
                </p>
              </section>
              <div className="grid lg:grid-cols-2 gap-4">
                <section className={box}>
                  <h2 className="text-lg font-semibold">
                    Round {f.cycle + 1} · {run.policies[p]}
                  </h2>
                  <p>
                    Correct action <b>{c.truth}</b> · AWP{" "}
                    <b>{a?.decision ?? (p ? "abstained" : "off")}</b>
                    {a && " · " + a.reason}
                  </p>
                  {a && (
                    <p className={muted}>
                      Scores {a.scores.map((s) => s.value + " " + s.weight).join(" · ")} · Margin{" "}
                      {a.margin}
                    </p>
                  )}
                  {c.display.map((d, j) => (
                    <div key={j} className="border-t border-[var(--border)] pt-1">
                      <div className="flex justify-between gap-2">
                        <strong>
                          {d.origin}
                          {d.via && " via " + d.via}
                        </strong>
                        <span className={muted}>
                          {d.age ? "Age " + d.age : "Current"} ·{" "}
                          {d.via
                            ? "Mirror"
                            : !a
                              ? "Raw"
                              : a.origins.includes(d.origin)
                                ? "Weight " +
                                  (p >= 3
                                    ? [5, 4, 3, 2, 1, 1][run.tasks[k].sources.indexOf(d.origin)]
                                    : 1)
                                : "Excluded"}
                        </span>
                      </div>
                      <p className={muted}>{d.signal}</p>
                    </div>
                  ))}
                </section>
                <article className={box}>
                  <h2 className="text-lg font-semibold">
                    Worker {id} chose {c.teams[p][i]}
                  </h2>
                  <p>
                    {score(c, p)}/10 correct{" "}
                    {a?.decision &&
                      " · " +
                        c.teams[p].filter((v) => v === a.decision).length +
                        "/10 agreed with AWP"}
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {c.teams[p].map((v, j) => (
                      <button
                        key={j}
                        className={pick}
                        onClick={() => inspect(start + j)}
                        aria-pressed={i === j}
                      >
                        #{start + j} · {v}
                      </button>
                    ))}
                  </div>
                  <strong className="block">Recent decisions supplied</strong>
                  <div className="flex gap-3 flex-wrap">
                    {!f.cycle
                      ? "No previous round"
                      : frames.slice(Math.max(0, f.cycle - 3), f.cycle).map((g) => (
                          <button key={g.cycle} className={link} onClick={() => jump(g.cycle)}>
                            R{g.cycle + 1} {g.cases[k].teams[p][i]}
                          </button>
                        ))}
                  </div>
                  {!!f.cycle && (
                    <>
                      <strong className="block">Peers in the previous round</strong>
                      <div className="flex gap-3 flex-wrap">
                        {c.panels[i].map((j) => (
                          <button
                            key={j}
                            className={link}
                            onClick={() => {
                              inspect(start + j);
                              jump(f.cycle - 1);
                            }}
                          >
                            #{start + j} {frames[f.cycle - 1].cases[k].teams[p][j]}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  <a
                    className={link + " block"}
                    href={
                      "?view=" +
                      (snapshot.archive ? "evidence" : "operations") +
                      "&seed=" +
                      selected +
                      "&cycle=" +
                      (f.cycle + 1) +
                      "&id=" +
                      id
                    }
                  >
                    Link to decision
                  </a>
                </article>
              </div>
              <section className={box}>
                <h2 className="text-lg font-semibold">
                  {run.tasks[k].title} · All received rounds
                </h2>
                <div className="grid grid-cols-4 text-xs sm:text-sm">
                  <span>Policy</span>
                  <span>Workers</span>
                  <span>At change</span>
                  <span>AWP correct / issued</span>
                </div>
                {run.policies.map((name, j) => {
                  const s = summary(run, k, j);
                  return (
                    <button
                      key={name}
                      className="grid grid-cols-4 w-full text-left border-t border-[var(--border)] pt-2 cursor-pointer"
                      onClick={() => inspect(k * 50 + j * 10 + i)}
                    >
                      <span className={link}>{name}</span>
                      <span>{s.accuracy}</span>
                      <span>{s.change}</span>
                      <span>{j ? s.correct + " / " + s.issued : "—"}</span>
                    </button>
                  );
                })}
                <p className={muted}>
                  All teams see the same reports. AWP advice is optional. Fresh policies accept
                  observations at most one round old. Mirrors carry no extra weight. Guarded
                  requires three sources and a lead of three points.
                </p>
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
}
