"use client";
import { useEffect, useState } from "react";
import { reviewSummary, metrics, status, type Run } from "@/lib/fleet";
const box = "rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4 space-y-3";
const muted = "text-[var(--text-secondary)]";
const action = "text-[var(--accent)] underline cursor-pointer";
const pick =
  "cursor-pointer rounded-md p-2 bg-[var(--surface-2)] aria-pressed:ring-2 ring-[var(--accent)]";
export default function Fleet({
  archive,
  initialSeed,
  initialId,
  initialCycle,
}: {
  archive: boolean;
  initialSeed: number;
  initialId: number;
  initialCycle: number;
}) {
  const [snapshot, setSnapshot] = useState<{ run: Run; archive: boolean }>();
  const [error, setError] = useState(false);
  const [now, setNow] = useState(0);
  const [selected, select] = useState(initialSeed);
  const [index, seek] = useState(initialCycle - 1);
  const [id, inspect] = useState(
    Number.isInteger(initialId) && initialId >= 0 && initialId < 100 ? initialId : 50
  );
  useEffect(() => {
    const controller = new AbortController();
    let tag = "",
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const res = await fetch("/api/observatory" + (archive ? "?archive" : ""), {
          signal: controller.signal,
          cache: "no-store",
          headers: tag ? { "If-None-Match": tag } : {},
        });
        if (res.status !== 304) {
          if (!res.ok) throw Error();
          const data = await res.json();
          setSnapshot(data);
          tag = res.headers.get("etag") || "";
        }
        setError(false);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
      if (!controller.signal.aborted) {
        setNow(Date.now());
        timer = setTimeout(poll, 4000);
      }
    }
    poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [archive]);
  const run = snapshot?.run;
  const latest = run?.frames.at(-1);
  const seed = run?.seeds.includes(selected) ? selected : latest?.seed;
  const frames = run?.frames.filter((f) => f.seed === seed) || [];
  const frame =
    Number.isInteger(index) && index >= 0 && run && index < run.cycles
      ? frames[index]
      : frames.at(-1);
  const cycle = frame?.cycle ?? 0;
  const reviews = reviewSummary(frames.slice(0, cycle + 1));
  const vote = frame?.votes[id];
  const team = Math.floor(id / 10);
  const previous = frames[cycle - 1];
  const state = run && status(run, now);
  const follow = () => {
    select(NaN);
    seek(NaN);
  };
  return (
    <div className="max-w-6xl text-sm space-y-5 tabular-nums">
      <header className="flex flex-wrap gap-3 justify-between items-end">
        <div>
          <h1 className="text-headline">Fleet observatory</h1>
          <p className={muted}>GPT-6 Luna · 100 workers · Five paired teams per policy</p>
        </div>
        <nav className="flex gap-4">
          <a className={action} href="?seed=44">
            Earlier studies
          </a>
          <a className={action} href={archive ? "?view=live" : "?view=archive"}>
            {archive ? "Live feed" : "Reference run"}
          </a>
        </nav>
      </header>
      {error && (
        <p role="alert">
          Feed unavailable. Retrying every four seconds. Any displayed results are from the last
          successful update.
        </p>
      )}
      {!run && !error && <p>Connecting to fleet…</p>}
      {run && (
        <section className={box}>
          <div className="flex flex-wrap justify-between gap-2" role="status">
            <strong>
              {snapshot.archive ? "Reference run" : error ? "Disconnected" : state} ·{" "}
              {run.frames.length}/{run.cycles * run.seeds.length} rounds
            </strong>
            <span className={muted}>
              {run.spend.totalCalls.toLocaleString()} calls · Updated{" "}
              {new Date(run.updated).toLocaleString()}
            </span>
          </div>
          {state === "Delayed" && (
            <p>No complete round received for 90 seconds. Check the runner.</p>
          )}
          {state === "Failed" && <p>Runner stopped. Only complete rounds are shown.</p>}
          <div className="flex flex-wrap items-center gap-2">
            Seed
            {run.seeds.map((s) => (
              <button
                key={s}
                disabled={!run.frames.some((f) => f.seed === s)}
                className={pick + " disabled:opacity-40"}
                aria-pressed={s === seed}
                onClick={() => {
                  select(s);
                  seek(NaN);
                }}
              >
                {s}
              </button>
            ))}
            <button className={action} onClick={follow}>
              Follow latest
            </button>
          </div>
          {latest && !frame && (
            <p>Waiting for this decision. Follow latest to return to the active cycle.</p>
          )}
          {!latest && <p>Waiting for all 100 private estimates…</p>}
        </section>
      )}
      {frame && vote && run && (
        <>
          <section className={box}>
            <div className="flex flex-wrap gap-2 justify-between">
              <h2 className="text-lg font-semibold">Accuracy over time</h2>
              <span>
                Cycle {cycle + 1} / {run.cycles} ·{" "}
                {cycle === 0
                  ? "Private readings"
                  : cycle === 1
                    ? "Peer exchange"
                    : "Adaptive checks enabled"}
              </span>
            </div>
            <div className="flex gap-4 flex-wrap">
              {["Peer only", "Adaptive"].map((name, i) => {
                const m = metrics(frame, previous, i * 50, 50);
                return (
                  <div key={name}>
                    <b style={{ color: i ? "var(--success)" : "var(--accent)" }}>●</b> {name}{" "}
                    <strong>{m.accuracy}%</strong> · {m.repairs} corrected · {m.losses} lost{" "}
                    {i === 1 && " · " + m.checks + " checks"}
                  </div>
                );
              })}
            </div>
            <div
              className="grid gap-1"
              style={{ gridTemplateColumns: "repeat(" + run.cycles + ", minmax(0,1fr))" }}
            >
              {frames.map((f) => (
                <button
                  key={f.cycle}
                  aria-label={"Cycle " + (f.cycle + 1)}
                  title={
                    metrics(f, undefined, 0, 50).accuracy +
                    "% peer · " +
                    metrics(f, undefined, 50, 50).accuracy +
                    "% adaptive"
                  }
                  aria-pressed={cycle === f.cycle}
                  className="cursor-pointer rounded aria-pressed:bg-[var(--accent-glow-strong)]"
                  onClick={() => {
                    select(frame.seed);
                    seek(f.cycle);
                  }}
                >
                  <span className="flex h-32 items-end justify-center gap-0.5 border-b border-[var(--border)]">
                    {[0, 50].map((start) => (
                      <span
                        key={start}
                        className="w-1/3 max-w-5 rounded-t"
                        style={{
                          height: metrics(f, undefined, start, 50).accuracy + "%",
                          background: start ? "var(--success)" : "var(--accent)",
                        }}
                      />
                    ))}
                  </span>
                  {f.cycle + 1}
                </button>
              ))}
            </div>
            <p className={muted}>
              Select a cycle. Bars span 0–100%. From cycle 3, three or more opposing peers trigger a
              review of those peers’ original estimates in adaptive teams.
            </p>
            {reviews.checks > 0 && (
              <div className="border-t border-[var(--border)] pt-3">
                <strong>Checks through cycle {cycle + 1}</strong> · {reviews.checks} triggered ·{" "}
                {reviews.repeat} revisits · {reviews.changed} changed a displayed vote ·{" "}
                {reviews.flips} followed by a switch
                <p className={muted}>
                  A revisit checks the same worker again. A switch after a check does not establish
                  cause.
                </p>
              </div>
            )}
          </section>
          <div className="grid lg:grid-cols-2 gap-4">
            <section className={box}>
              <h2 className="text-lg font-semibold">Team decisions</h2>
              <p className={muted}>
                Rows 1–5 use peer exchange. Rows 6–10 start with matching sensors and add adaptive
                checks.
              </p>
              {Array.from({ length: 10 }, (_, i) => (
                <div
                  key={i}
                  className={
                    "flex items-center gap-1 " +
                    (i === 5 ? "border-t pt-3 border-[var(--border)]" : "")
                  }
                >
                  <span className="w-6">{i + 1}</span>
                  {frame.votes.slice(i * 10, i * 10 + 10).map((v, j) => {
                    const n = i * 10 + j;
                    return (
                      <button
                        key={n}
                        onClick={() => inspect(n)}
                        aria-label={"Worker " + n}
                        aria-pressed={id === n}
                        className="cursor-pointer flex-1 py-1 rounded aria-pressed:ring-2 ring-[var(--accent)]"
                        style={{
                          background:
                            v.bit === v.truth ? "var(--success-dim)" : "var(--danger-dim)",
                          textDecoration: v.recheck ? "underline" : "none",
                        }}
                      >
                        {v.bit}
                      </button>
                    );
                  })}
                  <span className="text-right w-9">
                    {metrics(frame, previous, i * 10, 10).accuracy / 10}/10
                  </span>
                </div>
              ))}
              <p className={muted}>
                Green correct · Red wrong · Underlined recheck. Select any worker.
              </p>
            </section>
            <article className={box}>
              <h2 className="text-lg font-semibold">
                Worker {id} · Team {team + 1}
              </h2>
              <p>
                {id >= 50 ? "Adaptive" : "Peer only"} · Sensor {vote.sensor} · Truth {vote.truth} ·{" "}
                <strong>Chose {vote.bit}</strong>
              </p>
              <h3>Decision history</h3>
              <div className="flex gap-1">
                {frames.map((f) => (
                  <button
                    key={f.cycle}
                    className={pick + " flex-1 min-w-0 px-0"}
                    aria-label={"Inspect cycle " + (f.cycle + 1)}
                    aria-pressed={f.cycle === cycle}
                    onClick={() => {
                      select(frame.seed);
                      seek(f.cycle);
                    }}
                    style={{ textDecoration: f.votes[id].recheck ? "underline" : "none" }}
                  >
                    {f.votes[id].bit}
                  </button>
                ))}
              </div>
              {previous ? (
                <>
                  <p>
                    {vote.opposing} of 4 peers opposed the previous choice of{" "}
                    {previous.votes[id].bit}.{" "}
                    {vote.recheck
                      ? "Review triggered. Original estimates shown."
                      : "Previous estimates shown."}
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {vote.links.map((n) => (
                      <button
                        className={pick}
                        key={n}
                        onClick={() => {
                          inspect(n);
                          select(frame.seed);
                          seek(vote.recheck ? 0 : cycle - 1);
                        }}
                      >
                        #{n} voted {frames[vote.recheck ? 0 : cycle - 1].votes[n].bit} ↗
                      </button>
                    ))}
                  </div>
                  <p className={muted}>
                    Select a peer to inspect the exact cycle seen. Reported source{" "}
                    {vote.source < 0 ? "was self" : "was #" + vote.source}.
                  </p>
                </>
              ) : (
                <p>Private estimate before peer contact.</p>
              )}
              <button className={action} onClick={() => inspect((id + 50) % 100)}>
                Compare matched worker #{(id + 50) % 100}
              </button>
              <div>
                <a
                  className={action}
                  href={
                    "?view=" +
                    (snapshot?.archive ? "archive" : "live") +
                    "&seed=" +
                    seed +
                    "&cycle=" +
                    (cycle + 1) +
                    "&id=" +
                    id
                  }
                >
                  Link to this decision
                </a>
              </div>
              {vote.recheck && (
                <p className={muted}>
                  This review changed{" "}
                  {
                    vote.links.filter((n) => previous.votes[n].bit !== frames[0].votes[n].bit)
                      .length
                  }{" "}
                  of 4 votes compared with the last round.
                </p>
              )}
            </article>
          </div>
          <section className={box}>
            <h2 className="text-lg font-semibold">Completed seeds</h2>
            <p className={muted}>
              Correct answers out of 50, shown as peer only / adaptive. Compare cycle 2 before
              checks begin with the final cycle. Open a row to inspect that seed.
            </p>
            <div className="grid grid-cols-4 text-center text-xs">
              <span>Seed</span>
              <span>Cycle 2</span>
              <span>Final</span>
              <span>Checks</span>
            </div>
            {run.seeds.map((s) => {
              const rounds = run.frames.filter((f) => f.seed === s);
              if (rounds.length !== run.cycles) return null;
              return (
                <button
                  key={s}
                  onClick={() => {
                    select(s);
                    seek(run.cycles - 1);
                  }}
                  className="grid grid-cols-4 w-full py-2 cursor-pointer hover:bg-[var(--surface-2)] border-t border-[var(--border)]"
                >
                  <span className={action}>{s}</span>
                  {[rounds[1], rounds[run.cycles - 1]].map((f) => (
                    <span key={f.cycle}>
                      {metrics(f, undefined, 0, 50).accuracy / 2} /{" "}
                      {metrics(f, undefined, 50, 50).accuracy / 2}
                    </span>
                  ))}
                  <span>{reviewSummary(rounds).checks}</span>
                </button>
              );
            })}
            {!run.frames.some((f) => f.cycle === run.cycles - 1) && (
              <p>No seed has finished yet.</p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
