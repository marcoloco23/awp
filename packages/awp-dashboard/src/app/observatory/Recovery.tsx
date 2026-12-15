"use client";
import { useState } from "react";
import { status } from "@/lib/fleet";
import { majorityBenchmark, correct, rank, type RecoveryRun } from "@/lib/recovery";
import { useFleetFeed } from "./useFleetFeed";

const box = "rounded-xl bg-[var(--surface-1)] border border-[var(--border)] p-4 space-y-3";
const muted = "text-[var(--text-secondary)]";
const pick =
  "cursor-pointer rounded-md bg-[var(--surface-2)] p-2 aria-pressed:ring-2 ring-[var(--accent)] disabled:opacity-40";
const link = "cursor-pointer text-[var(--accent)] underline";
const splits = ["All seeds", "Explore", "Holdout"];

export default function Recovery({
  shared,
  archive,
  initialSeed,
  initialId,
  initialCycle,
}: {
  shared: boolean;
  archive: boolean;
  initialSeed: number;
  initialId: number;
  initialCycle: number;
}) {
  const { snapshot, error, now } = useFleetFeed<RecoveryRun>(
    archive,
    shared ? "shared" : "recovery"
  );
  const [seed, select] = useState(initialSeed);
  const [cycle, seek] = useState(initialCycle - 1);
  const [id, inspect] = useState(
    Number.isInteger(initialId) && initialId >= 0 && initialId < 100 ? initialId : 80
  );
  const [split, setSplit] = useState(0);
  const run = snapshot?.run;
  const selected = run?.seeds.includes(seed) ? seed : run?.frames.at(-1)?.seed;
  const rounds = run?.frames.filter((f) => f.seed === selected) ?? [];
  const frame = Number.isInteger(cycle) && cycle >= 0 ? rounds[cycle] : rounds.at(-1);
  const teamIndex = Math.floor(id / 10),
    local = id % 10,
    control = teamIndex % 2,
    policy = Math.floor(id / 20);
  const team = frame?.teams[teamIndex];
  const before = rounds.filter((f) => !f.after);
  const view = [...before.slice(-2), ...rounds.filter((f) => f.after)];
  const suffix = shared ? "&shared=1" : "";
  const half = shared ? 3 : 4;
  const seeds = run
    ? split === 1
      ? run.seeds.slice(0, half)
      : split === 2
        ? run.seeds.slice(half)
        : run.seeds
    : [];
  const rows = run ? rank(run, seeds) : [];
  const benchmark = run && majorityBenchmark(run, seeds, shared);
  const jump = (i: number) => {
    select(selected ?? NaN);
    seek(i);
  };
  return (
    <main className="max-w-6xl text-sm space-y-4 tabular-nums">
      <header className="flex flex-wrap justify-between items-end gap-3">
        <div>
          <h1 className="text-headline">Recovery after consensus</h1>
          <p className={muted}>
            100 Luna workers · Five policies · Paired teams with changing and stable truth
          </p>
        </div>
        <nav className="flex flex-wrap gap-4">
          <a className={link} href="?view=live">
            Fleet observatory
          </a>
          <a className={link} href={(archive ? "?view=recovery" : "?view=reference") + suffix}>
            {archive ? "Live study" : "Reference run"}
          </a>
          <a className={link} href="?view=operations">
            Evidence study
          </a>
        </nav>
      </header>
      <nav className="flex flex-wrap gap-3">
        {[false, true].map((value) => (
          <a
            key={String(value)}
            className={pick + (shared === value ? " ring-2" : "")}
            aria-current={shared === value ? "page" : undefined}
            href={"?view=" + (archive ? "reference" : "recovery") + (value ? "&shared=1" : "")}
          >
            {value ? "Shared source stress test" : "Independent sensors"}
          </a>
        ))}
      </nav>
      {shared && (
        <p className={muted}>
          Workers 0–5 within each team share one sensor. The remaining four have separate sensors. A
          raw tally gives one source six votes. A unique tally counts each source once.
        </p>
      )}
      {error && (
        <p role="alert">
          Disconnected. Retrying every four seconds. Any displayed results are the last known
          snapshot.
        </p>
      )}
      {!run && !error && <p>Connecting to the study…</p>}
      {run && (
        <>
          <section className={box}>
            <div className="flex justify-between flex-wrap gap-2">
              <strong role="status">
                {error ? "Disconnected" : snapshot.archive ? "Reference run" : status(run, now)} ·{" "}
                {run.spend.totalCalls.toLocaleString()} calls
              </strong>
              <span className={muted}>Updated {new Date(run.updated).toLocaleString()}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              Seed
              {run.seeds.map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    select(s);
                    seek(NaN);
                  }}
                  disabled={!run.frames.some((f) => f.seed === s)}
                  className={pick}
                  aria-pressed={s === selected}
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
            {!frame && <p>Waiting for this round.</p>}
          </section>
          {frame && team && (
            <>
              <section className={box}>
                <div className="flex flex-wrap justify-between gap-2 items-center">
                  <h2 className="text-lg font-semibold">Correct workers per team</h2>
                  <div className="flex gap-2">
                    {["Changed", "Stable"].map((label, i) => (
                      <button
                        key={label}
                        className={pick}
                        aria-pressed={control === i}
                        onClick={() => inspect(policy * 20 + i * 10 + local)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <p className={muted}>
                  Truth {before[0]?.teams[control].truth} → {rounds.at(-1)?.teams[control].truth} ·{" "}
                  {rounds.at(-1)?.after
                    ? "Two consensus rounds before the change, then up to eight rounds after."
                    : "Waiting for two consecutive rounds with 8/10 correct in every team."}
                </p>
                <div className="overflow-x-auto pb-2">
                  <div
                    className="grid gap-0.5 sm:gap-1 min-w-[282px] text-xs sm:text-sm items-center"
                    style={{
                      gridTemplateColumns: "clamp(74px,20vw,112px) repeat(10,minmax(0,1fr))",
                    }}
                  >
                    {["Cycle", ...run.policies].map((name, row) => (
                      <div className="contents" key={name}>
                        <span className={row === policy + 1 ? "font-bold" : muted}>{name}</span>
                        {view.map((f) => {
                          const index = (row - 1) * 2 + control;
                          const t = f.teams[index];
                          const active = f.cycle === frame.cycle && row === policy + 1;
                          return row === 0 ? (
                            <span
                              key={f.cycle}
                              className={
                                "text-center " +
                                (f.after === 1 ? "text-[var(--accent)] font-bold" : muted)
                              }
                            >
                              {f.after ? "+" + f.after : f.cycle + 1}
                            </span>
                          ) : (
                            <button
                              key={f.cycle}
                              className={
                                "cursor-pointer relative rounded py-2 font-semibold " +
                                (active ? "ring-2 ring-inset ring-[var(--accent)] " : "") +
                                (f.after === 1 ? "border-l-2 border-[var(--accent)]" : "")
                              }
                              style={{
                                background:
                                  correct(t) >= 8
                                    ? "var(--success-dim)"
                                    : correct(t) <= 5
                                      ? "var(--danger-dim)"
                                      : "var(--warning-dim)",
                              }}
                              aria-label={
                                name + " round " + (f.cycle + 1) + " correct " + correct(t)
                              }
                              aria-pressed={active}
                              onClick={() => {
                                inspect(index * 10 + local);
                                jump(f.cycle);
                              }}
                            >
                              {correct(t)}
                              {(t.reset || t.pool) && (
                                <span className="absolute left-1/2 bottom-0 w-1 h-1 rounded-full bg-current" />
                              )}
                            </button>
                          );
                        })}
                        {Array.from({ length: 10 - view.length }, (_, i) => (
                          <span key={"empty" + i} />
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
                <p className={muted}>
                  Select a cell to inspect a team. Green ≥8 · Amber 6–7 · Red ≤5. A dot marks a
                  tally or reset. The blue boundary marks the change in the paired experiment.
                </p>
              </section>
              <article className={box}>
                <div className="flex flex-wrap justify-between gap-2">
                  <h2 className="text-lg font-semibold">
                    {run.policies[policy]} · Team {teamIndex + 1}
                  </h2>
                  <select
                    className={pick}
                    aria-label="Inspect round"
                    value={frame.cycle}
                    onChange={(e) => jump(Number(e.target.value))}
                  >
                    {rounds.map((f) => (
                      <option key={f.cycle} value={f.cycle}>
                        Round {f.cycle + 1} {f.after ? "(+" + f.after + ")" : ""}
                      </option>
                    ))}
                  </select>
                </div>
                <p>
                  Truth {team.truth} · {team.sensor.filter(Boolean).length}/10 sensors read 1 ·{" "}
                  {shared && (
                    <>{team.sensor.slice(5).filter(Boolean).length}/5 unique sources read 1 · </>
                  )}
                  {team.alert ? "Conflict detected" : "No conflict alert"} ·{" "}
                  {team.pool
                    ? shared && policy !== 1
                      ? "Unique tally shared"
                      : "Raw tally shared"
                    : "Private sensors"}{" "}
                  · {team.reset ? "Memory reset" : "Memory retained"}
                </p>
                <div className="grid grid-cols-10 gap-1">
                  {team.bits.map((b, j) => (
                    <button
                      key={j}
                      className={pick + " px-0"}
                      aria-pressed={local === j}
                      aria-label={"Worker " + (teamIndex * 10 + j)}
                      onClick={() => inspect(teamIndex * 10 + j)}
                    >
                      <span className={"block text-xs " + muted}>{teamIndex * 10 + j}</span>
                      <b>{b}</b>
                    </button>
                  ))}
                </div>
                <strong className="block">
                  Worker {id} · Sensor {team.sensor[local]} · Chose {team.bits[local]} ·{" "}
                  {team.bits[local] === team.truth ? "Correct" : "Wrong"}
                </strong>
                <div className="flex flex-wrap gap-1 items-center">
                  <span className={muted}>Decisions</span>
                  {rounds.map((r) => (
                    <button
                      key={r.cycle}
                      title={"Round " + (r.cycle + 1)}
                      aria-label={"Inspect round " + (r.cycle + 1)}
                      className={pick}
                      aria-pressed={frame.cycle === r.cycle}
                      onClick={() => jump(r.cycle)}
                      style={{
                        background:
                          r.teams[teamIndex].bits[local] === r.teams[teamIndex].truth
                            ? "var(--success-dim)"
                            : "var(--danger-dim)",
                      }}
                    >
                      {r.teams[teamIndex].bits[local]}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap gap-3 items-center">
                  {frame.cycle && !team.reset ? (
                    <>
                      Previous peers
                      {frame.panels[local].map((j) => (
                        <button
                          key={j}
                          className={link}
                          onClick={() => {
                            inspect(teamIndex * 10 + j);
                            jump(frame.cycle - 1);
                          }}
                        >
                          #{teamIndex * 10 + j} voted{" "}
                          {rounds[frame.cycle - 1].teams[teamIndex].bits[j]}
                        </button>
                      ))}
                    </>
                  ) : (
                    "No prior votes supplied."
                  )}
                </div>
                <div className="flex flex-wrap gap-4">
                  <button
                    className={link}
                    onClick={() => inspect(policy * 20 + (1 - control) * 10 + local)}
                  >
                    Compare paired worker
                  </button>
                  <a
                    className={link}
                    href={
                      "?view=" +
                      (snapshot.archive ? "reference" : "recovery") +
                      suffix +
                      "&seed=" +
                      selected +
                      "&cycle=" +
                      (frame.cycle + 1) +
                      "&id=" +
                      id
                    }
                  >
                    Link to decision
                  </a>
                </div>
              </article>
            </>
          )}
          <section className={box}>
            <div className="flex flex-wrap justify-between items-center gap-3">
              <h2 className="text-lg font-semibold">Recovery ranking</h2>
              <div className="flex gap-2">
                {splits.map((label, i) => (
                  <button
                    key={label}
                    className={pick}
                    aria-pressed={split === i}
                    onClick={() => setSplit(i)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {rows.length ? (
              <>
                <p className={muted}>
                  {rows[0].n} completed seeds · Speed is the mean round of the second consecutive
                  8/10 or better. Lower is faster. Misses count as 9.
                </p>
                <div className="hidden sm:grid grid-cols-8 text-right text-xs">
                  <span className="col-span-2 text-left">Policy</span>
                  {["Speed", "Misses", "Relapses", "Changed", "Stable", "Actions"].map((k) => (
                    <span key={k}>{k}</span>
                  ))}
                </div>
                {rows.map((r) => (
                  <div
                    key={r.name}
                    className="grid grid-cols-3 sm:grid-cols-8 gap-y-2 sm:text-right border-t border-[var(--border)] pt-2"
                  >
                    <button
                      className={link + " text-left col-span-3 sm:col-span-2"}
                      onClick={() => inspect(r.i * 20 + local)}
                    >
                      {r.name}
                    </button>
                    {Object.entries({
                      Speed: r.speed.toFixed(2),
                      Misses: r.failed,
                      Relapses: r.relapses,
                      Changed: r.changed.toFixed(1) + "%",
                      Stable: r.stable.toFixed(1) + "%",
                      Actions: r.actions,
                    }).map(([k, v]) => (
                      <span key={k}>
                        <span className={"block sm:hidden text-xs " + muted}>{k}</span>
                        {v}
                      </span>
                    ))}
                  </div>
                ))}
              </>
            ) : (
              <p>No completed seeds in this group yet.</p>
            )}
            {benchmark && benchmark.total > 0 && (
              <p className="border-t border-[var(--border)] pt-3">
                <strong>Offline majority</strong> · Speed {benchmark.speed.toFixed(2)} ·{" "}
                {benchmark.changed}/{benchmark.total} changed rounds correct · {benchmark.stable}/
                {benchmark.total} stable rounds correct. One vote per independent source. Ties keep
                the previous prediction, initially zero. No model calls.
              </p>
            )}
            <p className={muted}>
              Relapses count seeds that dropped below 8/10 after recovery. Accuracy covers all eight
              rounds after the change. Actions count team rounds with a shared sensor tally or
              memory reset across both groups.{" "}
              {shared
                ? "On dissent shares the unique tally whenever sources disagree. On conflict shares it when at least four unique sources oppose a previous majority. Exploration uses seeds 71–73, holdout uses 74–76."
                : "Alerts require seven fresh sensors opposing a previous majority. “Both” shares the tally and clears prior estimates. Exploration uses seeds 61–64, holdout uses 65–68."}
            </p>
          </section>
        </>
      )}
    </main>
  );
}
