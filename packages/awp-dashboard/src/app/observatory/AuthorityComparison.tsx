import { useState } from "react";
import { authorityTotals, type OperationsRun } from "@/lib/operations";

export default function AuthorityComparison({
  run,
  show,
}: {
  run: OperationsRun;
  show: (p: number) => void;
}) {
  const [split, setSplit] = useState(0);
  const [cost, setCost] = useState(25);
  const [phase, setPhase] = useState(0);
  const rows = authorityTotals(
    phase
      ? { ...run, frames: run.frames.filter((f) => (phase === 1 ? f.cycle < 9 : f.cycle >= 9)) }
      : run,
    split,
    cost / 100
  );
  const total = rows[0].agent + rows[0].evidence + rows[0].human;
  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4 space-y-3">
      <div className="flex flex-wrap gap-3 justify-between items-center">
        <h2 className="text-lg font-semibold">Authority across both tasks</h2>
        <div className="flex gap-2">
          {["All", run.seeds[0] + "–" + run.seeds[3], run.seeds[4] + "–" + run.seeds[7]].map(
            (label, i) => (
              <button
                key={label}
                aria-pressed={split === i}
                className="p-2 cursor-pointer rounded bg-[var(--surface-2)] aria-pressed:ring-2 ring-[var(--accent)]"
                onClick={() => setSplit(i)}
              >
                {label}
              </button>
            )
          )}
        </div>
      </div>
      {run.frames[0]?.cases[0].learned && (
        <div className="flex flex-wrap gap-2">
          {["All rounds", "Before reversal", "After reversal"].map((label, i) => (
            <button
              key={label}
              aria-pressed={phase === i}
              className="p-2 cursor-pointer rounded bg-[var(--surface-2)] aria-pressed:ring-2 ring-[var(--accent)]"
              onClick={() => setPhase(i)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <label className="flex flex-wrap gap-2 items-center">
        Review cost · {cost}% of one error
        <input
          type="range"
          min="0"
          max="100"
          step="1"
          value={cost}
          onChange={(e) => setCost(Number(e.target.value))}
        />
      </label>
      {total ? (
        <>
          <p className="text-[var(--text-secondary)]">
            {total.toLocaleString()} proposals per policy. Loss adds automated errors and the
            selected cost for each pending review. Lower is better. Groups count matching actions
            and reasons within each task, policy, seed and round. Every request still requires a
            decision. Human outcomes are unknown.
          </p>
          <div className="hidden sm:grid grid-cols-9 text-right text-xs">
            <span className="col-span-2 text-left">Policy</span>
            {["Agent", "Evidence", "Review", "Groups", "Correct", "Errors", "Loss"].map((s) => (
              <span key={s}>{s}</span>
            ))}
          </div>
          {rows.map((r) => (
            <div
              key={r.name}
              className="grid grid-cols-3 sm:grid-cols-9 gap-y-2 sm:text-right border-t border-[var(--border)] pt-2"
            >
              <button
                className="cursor-pointer underline text-[var(--accent)] text-left col-span-3 sm:col-span-2 capitalize"
                onClick={() => show(r.p)}
              >
                {r.name}
              </button>
              {Object.entries({
                Agent: r.agent,
                Evidence: r.evidence,
                Review: r.human,
                Groups: r.groups,
                Correct: r.correct,
                Errors: r.wrong,
                Loss: r.loss.toFixed(2),
              }).map(([label, v]) => (
                <span key={label}>
                  <span className="block sm:hidden text-xs text-[var(--text-secondary)]">
                    {label}
                  </span>
                  {v}
                </span>
              ))}
              <div className="flex h-1.5 rounded overflow-hidden col-span-full">
                <span
                  className="bg-[var(--accent)]"
                  style={{ width: (r.agent / total) * 100 + "%" }}
                />
                <span
                  className="bg-[var(--success)]"
                  style={{ width: (r.evidence / total) * 100 + "%" }}
                />
                <span
                  className="bg-[var(--warning)]"
                  style={{ width: (r.human / total) * 100 + "%" }}
                />
              </div>
            </div>
          ))}
          <p className="text-xs text-[var(--text-secondary)]">
            Blue · agent choice. Green · binding evidence. Amber · pending human review. Select a
            policy to inspect the current round.
          </p>
        </>
      ) : (
        <p>Waiting for this group of seeds.</p>
      )}
    </section>
  );
}
