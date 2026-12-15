"use client";
import { useState } from "react";
import { status } from "@/lib/fleet";
import AuthorityComparison from "./AuthorityComparison";
import { outcome, score, summary, type OperationsRun } from "@/lib/operations";
import { useFleetFeed } from "./useFleetFeed";
const box = "rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4 space-y-3";
const muted = "text-[var(--text-secondary)]";
const pick =
  "p-2 cursor-pointer rounded bg-[var(--surface-2)] aria-pressed:ring-2 ring-[var(--accent)] disabled:opacity-40";
const link = "cursor-pointer underline text-[var(--accent)]";
export default function Operations({
  learning,
  authority,
  archive,
  initialId,
  initialSeed,
  initialCycle,
}: {
  learning: boolean;
  authority: boolean;
  archive: boolean;
  initialId: number;
  initialSeed: number;
  initialCycle: number;
}) {
  const { snapshot, error, now } = useFleetFeed<OperationsRun>(
    archive,
    learning ? "learning" : authority ? "authority" : "operations"
  );
  const [seed, select] = useState(initialSeed),
    [index, seek] = useState(initialCycle - 1),
    [id, inspect] = useState(
      Number.isInteger(initialId) && initialId >= 0 && initialId < 100 ? initialId : 30
    );
  const run = snapshot?.run;
  const selected = run?.seeds.includes(seed) ? seed : run?.frames.at(-1)?.seed;
  const frames = run?.frames.filter((f) => f.seed === selected) ?? [];
  const f =
    Number.isInteger(index) && index >= 0 && index < (run?.cycles ?? 0)
      ? frames[index]
      : frames.at(-1);
  const k = Math.floor(id / 50),
    p = Math.floor(id / 10) % 5,
    i = id % 10,
    start = id - i;
  const c = f?.cases[k],
    a = c?.aggregates[p];
  const route = c?.routes?.[p][i];
  const liveView = learning ? "learning" : authority ? "authority" : "operations",
    recordedView = learning ? "weights" : authority ? "routing" : "evidence";
  const [metric, setMetric] = useState("Correct");
  const jump = (cycle: number) => {
    select(selected ?? NaN);
    seek(cycle);
  };
  return (
    <div className="max-w-6xl text-sm space-y-4 tabular-nums">
      <header className="flex flex-wrap justify-between gap-3 items-center">
        <div>
          <h1 className="text-headline">
            {learning
              ? "Source reliability"
              : authority
                ? "Adaptive authority"
                : "Evidence under change"}
          </h1>
          <p className={muted}>100 Luna workers · Simulated operations · Five matched policies</p>
        </div>
        <nav className="flex flex-wrap gap-4">
          {!learning && (
            <a className={link} href="?view=learning">
              Reliability
            </a>
          )}
          {learning && (
            <a className={link} href="?view=authority">
              Authority
            </a>
          )}
          <a className={link} href={authority ? "?view=operations" : "?view=authority"}>
            {authority ? "Evidence" : "Authority"}
          </a>
          <a className={link} href="?view=live">
            Fleet
          </a>
          <a className={link} href="?view=recovery">
            Recovery
          </a>
          <a className={link} href={"?view=" + (archive ? liveView : recordedView)}>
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
          {authority && (
            <AuthorityComparison run={run} show={(j) => inspect(k * 50 + j * 10 + i)} />
          )}
          {!f && <p>Waiting for this round.</p>}
          {c && f && (
            <>
              <section className={box}>
                <div className="flex flex-wrap justify-between gap-2">
                  <h2 className="text-lg font-semibold">{metric} decisions out of ten</h2>
                  {authority && (
                    <div className="flex gap-2">
                      {["Correct", "Errors", "Pending"].map((m) => (
                        <button
                          className={pick}
                          key={m}
                          aria-pressed={metric === m}
                          onClick={() => setMetric(m)}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div
                  className="grid gap-1 items-center text-xs sm:text-sm overflow-x-auto"
                  style={{
                    gridTemplateColumns: `clamp(72px,18vw,115px) repeat(${run.cycles},minmax(24px,1fr))`,
                  }}
                >
                  {["Round", ...run.policies].map((name, row) => (
                    <div key={name} className="contents">
                      <span className={row === p + 1 ? "font-bold" : muted}>{name}</span>
                      {Array.from({ length: run.cycles }, (_, j) => {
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
                        const obs = frames[j].cases[k];
                        const n =
                          metric === "Correct"
                            ? score(obs, row - 1)
                            : (obs.routes?.[row - 1].filter((d) =>
                                metric === "Errors"
                                  ? d.action !== null && d.action !== obs.truth
                                  : d.action === null
                              ).length ?? 0);
                        const waiting =
                          obs.routes?.[row - 1].filter((d) => d.action === null).length ?? 0;
                        const quality = metric === "Correct" ? n : 10 - n;
                        return (
                          <button
                            key={j}
                            aria-label={
                              name + " round " + (j + 1) + " " + metric.toLowerCase() + " " + n
                            }
                            aria-pressed={row === p + 1 && f.cycle === j}
                            className={
                              "py-2 rounded cursor-pointer aria-pressed:ring-2 ring-[var(--accent)] " +
                              (change ? "border-l-2 border-[var(--accent)]" : "")
                            }
                            style={{
                              background:
                                authority && waiting > 0 && (metric === "Pending" || waiting === 10)
                                  ? "var(--warning-dim)"
                                  : quality >= 8
                                    ? "var(--success-dim)"
                                    : quality < 6
                                      ? "var(--danger-dim)"
                                      : "var(--warning-dim)",
                            }}
                            onClick={() => {
                              const match =
                                obs.routes?.[row - 1].findIndex((d) =>
                                  metric === "Pending"
                                    ? d.action === null
                                    : d.action !== null && d.action !== obs.truth
                                ) ?? -1;
                              inspect(
                                k * 50 +
                                  (row - 1) * 10 +
                                  (metric !== "Correct" && match >= 0 ? match : i)
                              );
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
                {learning && (
                  <>
                    <h3 className="font-semibold">Learned source weights · Round {f.cycle + 1}</h3>
                    <p className={muted}>
                      Reliability reverses in round 10. Only arrived reports with verified outcomes
                      at least two rounds old affect the learned policies. Select a weight to
                      inspect that round.
                    </p>
                    <div
                      className="overflow-x-auto grid gap-1 text-xs items-center"
                      style={{
                        gridTemplateColumns: `110px repeat(${run.cycles},minmax(24px,1fr))`,
                      }}
                    >
                      <span className={muted}>Round</span>
                      {Array.from({ length: run.cycles }, (_, j) => (
                        <span key={j} className="text-center">
                          {j + 1}
                        </span>
                      ))}
                      {run.tasks[k].sources.map((origin) => (
                        <div key={origin} className="contents">
                          <span className="sticky left-0 bg-[var(--surface-1)]">{origin}</span>
                          {Array.from({ length: run.cycles }, (_, j) => {
                            const w = frames[j]?.cases[k].learned?.[origin];
                            return w ? (
                              <button
                                key={j}
                                className="rounded py-1 cursor-pointer aria-pressed:underline aria-pressed:font-bold"
                                aria-label={origin + " round " + (j + 1) + " weight " + w}
                                aria-pressed={j === f.cycle}
                                style={{
                                  backgroundColor:
                                    "color-mix(in srgb,var(--accent) " + w * 10 + "%,transparent)",
                                  borderLeft: j === 9 ? "2px solid var(--warning)" : undefined,
                                }}
                                onClick={() => jump(j)}
                              >
                                {w}
                              </button>
                            ) : (
                              <span key={j} />
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  </>
                )}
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
                    Correct action <b>{c.truth}</b> · {authority ? "Recent tally" : "AWP"}{" "}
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
                                  (authority || p >= 3
                                    ? c.learned && (p === 2 || p === 4)
                                      ? c.learned[d.origin]
                                      : [5, 4, 3, 2, 1, 1][run.tasks[k].sources.indexOf(d.origin)]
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
                    Worker {id} {authority ? "proposed" : "chose"} {c.teams[p][i]}
                  </h2>
                  {route && (
                    <div className="rounded-lg bg-[var(--surface-2)] p-3 space-y-1">
                      <strong className="capitalize">
                        {route.route} · {outcome(c, p, i)}
                      </strong>
                      <p>{route.reason}</p>
                      {route.approvalId && (
                        <p className={"break-all text-xs " + muted}>
                          Study queue · {route.approvalId}
                        </p>
                      )}
                    </div>
                  )}
                  <p>
                    {score(c, p)}/10 correct{" "}
                    {c.routes && (
                      <>
                        {" "}
                        ·{" "}
                        {
                          c.routes[p].filter((d) => d.action !== null && d.action !== c.truth)
                            .length
                        }{" "}
                        errors · {c.routes[p].filter((d) => d.action === null).length} pending
                      </>
                    )}
                    {!authority &&
                      a?.decision &&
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
                        #{start + j} · {authority ? outcome(c, p, j) : v}
                      </button>
                    ))}
                  </div>
                  <strong className="block">Recent decisions supplied</strong>
                  <div className="flex gap-3 flex-wrap">
                    {!f.cycle
                      ? "No previous round"
                      : frames.slice(Math.max(0, f.cycle - 3), f.cycle).map((g) => (
                          <button key={g.cycle} className={link} onClick={() => jump(g.cycle)}>
                            R{g.cycle + 1} {outcome(g.cases[k], p, i)}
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
                            #{start + j} {outcome(frames[f.cycle - 1].cases[k], p, j)}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  <a
                    className={link + " block"}
                    href={
                      "?view=" +
                      (snapshot.archive ? recordedView : liveView) +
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
              {authority ? (
                <section className={box}>
                  <h2 className="text-lg font-semibold">How routing works</h2>
                  <p>
                    Independent uses the proposal.{" "}
                    {!learning &&
                      "Weighted binds the last two rounds of evidence. Guarded also needs three origins and a three-point lead."}{" "}
                    Adaptive and cautious compare the recent winner with current reports. Strong
                    agreement accepts a matching proposal or overrides a conflicting one.
                  </p>
                  <p>
                    With weaker evidence, adaptive allows a consistent proposal or a well-supported
                    revision. Cautious waits for review. Deferred actions stay pending in a separate
                    study queue. No reviewer outcomes are simulated.
                  </p>
                </section>
              ) : (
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
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
