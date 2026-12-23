"use client";

import Link from "next/link";
import { useState } from "react";
import { AlertTriangle, CheckCircle2, CircleDashed, Link2, RefreshCw, ShieldAlert } from "lucide-react";
import { filtersQuery } from "@/lib/gate/filters";
import type { GateOverviewData } from "@/lib/gate/service";
import type { GateLedgerInfo } from "@/lib/gate/types";
import { ActivityChart, AskTrend } from "./ActivityChart";
import { RangePicker } from "./Controls";
import { useGateFeed, useGateParams } from "./hooks";
import { buttonClass, ErrorNote, fmtAge, fmtBytes, fmtNum, Panel, Stat, Time, VerdictBadge, WarningNote } from "./ui";

export function LiveStatus({ loading, error, updatedAt }: { loading: boolean; error: string | null; updatedAt: number | null }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)]" aria-live="polite">
      <RefreshCw size={12} className={loading ? "animate-spin" : ""} aria-hidden />
      {error ? "Not updating" : loading ? "Loading…" : updatedAt ? "Live · checks every 5 s" : "Live"}
    </span>
  );
}

function Headline({ data }: { data: GateOverviewData }) {
  const r = data.report;
  if (!r) return null;
  const counts = `${fmtNum(r.askCalls)} of ${fmtNum(r.calls)} risky tool calls · ${fmtNum(r.askParts)} of ${fmtNum(r.observations)} risky parts · ${fmtNum(r.sessions)} session${r.sessions === 1 ? "" : "s"}`;
  return (
    <section aria-labelledby="headline" className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-6 glow-line">
      <h2 id="headline" className="text-xs font-mono uppercase tracking-wider text-[var(--text-secondary)]">
        If the gate were enforcing
      </h2>
      {r.calls === 0 ? (
        <p className="mt-2 text-2xl font-semibold text-[var(--text-primary)]">No risky tool calls in this period.</p>
      ) : r.asksPerDay !== null && r.days <= 1 ? (
        <>
          <p className="mt-2 text-2xl sm:text-3xl font-semibold text-[var(--text-primary)]">
            It would have asked you <span className="font-mono text-[var(--warning)]">{fmtNum(r.askCalls)}</span>{" "}
            time{r.askCalls === 1 ? "" : "s"}{" "}
            {data.range.key === "24h" ? "in the last 24 hours" : `in these ${Math.round(r.days * 24 * 10) / 10} hours`}
          </p>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            A rate per day needs more than one day: over a single day it is only this count. Choose 7 days for the
            daily average. {counts}.
          </p>
        </>
      ) : r.asksPerDay === null ? (
        <>
          <p className="mt-2 text-2xl sm:text-3xl font-semibold text-[var(--text-primary)]">
            It would have asked you <span className="font-mono text-[var(--warning)]">{fmtNum(r.askCalls)}</span>{" "}
            time{r.askCalls === 1 ? "" : "s"} so far
          </p>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            Less than one full day of data ({Math.round(r.days * 24 * 10) / 10} hours), so no rate per day yet. {counts}.
          </p>
        </>
      ) : (
        <>
          <p className="mt-2 text-2xl sm:text-4xl font-semibold tracking-tight text-[var(--text-primary)]">
            It would have asked you <span className="font-mono text-[var(--warning)]">{r.asksPerDay}</span> times per day
          </p>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            Counted per tool call. Per risky part, where one command line can have several:{" "}
            <span className="font-mono text-[var(--text-primary)]">{r.askPartsPerDay}</span> per day. {counts} over{" "}
            {r.days} days.
          </p>
        </>
      )}
    </section>
  );
}

function Health({ data }: { data: GateOverviewData }) {
  const h = data.health;
  const notRunning = h.projects.filter((p) => p.hook !== "installed");
  const lostCauses = Object.entries(h.lost.byCause)
    .sort((a, b) => b[1] - a[1])
    .map(([cause, n]) => `${cause} ${n}`)
    .join(", ");
  return (
    <Panel
      id="health"
      title="Health"
      description="Risky calls the gate saw but could not record, and the projects it watches. Counters cover the period."
    >
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <Stat label="Hook errors" value={fmtNum(h.errors)} tone={h.errors > 0 ? "warning" : "default"} />
        <Stat label="Dropped" value={fmtNum(h.dropped)} tone={h.dropped > 0 ? "warning" : "default"} detail="lock busy or out of time" />
        <Stat label="Lost" value={fmtNum(h.lost.total)} tone={h.lost.total > 0 ? "danger" : "default"} detail={lostCauses || "by cause: none"} />
        <Stat label="Cut-off lines set aside" value={fmtNum(h.logRepairs)} tone={h.logRepairs > 0 ? "warning" : "default"} />
      </div>
      {h.overflowCalls > 0 && (
        <p className="text-xs text-[var(--text-secondary)]">
          {fmtNum(h.overflowCalls)} calls had more risky parts than are recorded for one call.
        </p>
      )}
      <div className="text-xs space-y-1">
        <div className="text-[var(--text-secondary)]">Last hook error</div>
        <div className="font-mono rounded-md bg-[var(--surface-2)] px-3 py-2 [overflow-wrap:anywhere] text-[var(--text-primary)]">
          {h.lastError.line ?? "none"}
        </div>
      </div>
      <div className="space-y-1.5">
        <div className="text-xs text-[var(--text-secondary)]">
          Projects ({h.projects.length}){notRunning.length > 0 && ` · ${notRunning.length} not recording`}
        </div>
        {h.projects.length === 0 ? (
          <p className="text-sm text-[var(--text-secondary)]">
            No project has the hook. Run <code className="font-mono">awp gate install /path/to/project</code>.
          </p>
        ) : (
          <ul className="space-y-1">
            {h.projects.map((p) => (
              <li key={p.dir} className="flex flex-wrap items-start justify-between gap-2 rounded-md bg-[var(--surface-2)] px-3 py-1.5 text-xs">
                <span className="font-mono [overflow-wrap:anywhere] min-w-0">{p.dir}</span>
                <span className={`inline-flex items-center gap-1 ${p.hook === "installed" ? "text-[var(--success)]" : "text-[var(--warning)]"}`}>
                  {p.hook === "installed" ? <CheckCircle2 size={12} aria-hidden /> : <AlertTriangle size={12} aria-hidden />}
                  {p.hook === "installed" ? "recording" : p.hook}
                </span>
                {p.problem && (
                  <span className="basis-full text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {p.problem}. Build the CLI, then run <code className="font-mono">awp gate install {p.dir}</code>.
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}

export function Integrity({ ledger, now }: { ledger: GateLedgerInfo; now: string }) {
  const chain = ledger.chain;
  const [asked, setAsked] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const fullSeq = chain.fullSeq ?? 0;
  // A verification asked for here runs until the server reports one that ended after the ask
  const running = chain.fullPending === true || (asked !== null && (chain.fullAt ?? "") < asked && !chain.pending && chain.valid);
  const verifiedAt = chain.fullAt ? (
    <>
      {" "}
      at <Time at={chain.fullAt} />
    </>
  ) : null;
  const state = ledger.damaged
    ? { icon: AlertTriangle, tone: "text-[var(--danger)]", text: <>Damaged</> }
    : !chain.valid
      ? {
          icon: AlertTriangle,
          tone: "text-[var(--danger)]",
          text: (
            <>
              Chain broken at seq {fmtNum(chain.firstBrokenSeq)}
              {fullSeq > 0 && <span className="text-sm font-normal"> · verified up to seq {fmtNum(fullSeq)}{verifiedAt}</span>}
            </>
          ),
        }
      : chain.pending
        ? { icon: CircleDashed, tone: "text-[var(--text-secondary)]", text: <>Verifying… {Math.floor((chain.progress ?? 0) * 100)} %</> }
        : chain.fullAt
          ? { icon: Link2, tone: "text-[var(--success)]", text: <>Verified up to seq {fmtNum(fullSeq)}{verifiedAt}</> }
          : { icon: CircleDashed, tone: "text-[var(--text-secondary)]", text: <>Not verified yet</> };
  const Icon = state.icon;
  async function verifyNow() {
    setAskError(null);
    setAsked(new Date().toISOString());
    try {
      const res = await fetch("/api/gate/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error || `HTTP ${res.status}`);
    } catch (err) {
      setAsked(null);
      setAskError(err instanceof Error ? err.message : String(err));
    }
  }
  return (
    <Panel
      id="ledger"
      title="Ledger integrity"
      description="The fleet workspace's hash-chained event log, checked with the store's event hash."
      actions={
        <button type="button" className={buttonClass} onClick={verifyNow} disabled={running}>
          <RefreshCw size={13} aria-hidden className={running ? "animate-spin" : undefined} />
          {running ? "Verifying…" : "Verify now"}
        </button>
      }
    >
      <div className={`flex flex-wrap items-baseline gap-x-2 text-lg font-semibold ${state.tone}`} role="status" aria-label="Chain state">
        <Icon size={18} aria-hidden className="self-center" /> {state.text}
      </div>
      {chain.valid && !chain.pending && chain.fullAt && chain.lastSeq > fullSeq && (
        <p className="text-xs text-[var(--text-secondary)]">
          Events {fmtNum(fullSeq + 1)} to {fmtNum(chain.lastSeq)} were checked as they were appended. The whole chain is
          verified again every 5 minutes while this page is open, or now with Verify now.
        </p>
      )}
      {askError && <ErrorNote>Cannot start a verification: {askError}</ErrorNote>}
      <div className="grid grid-cols-2 gap-2">
        <Stat label="Events" value={fmtNum(ledger.events)} detail={`${fmtNum(ledger.observations)} observations`} />
        <Stat label="Log size" value={fmtBytes(ledger.size)} />
        <Stat label="Checked" value={fmtNum(chain.checkedCount)} detail={chain.lastSeq ? `seq 1 to ${fmtNum(chain.lastSeq)}` : undefined} />
        <Stat label="Last event" value={<span className="text-sm"><Time at={ledger.lastEventAt} /></span>} detail={fmtAge(ledger.lastEventAt, now)} />
      </div>
      {ledger.damaged && <ErrorNote>{ledger.damaged.message}</ErrorNote>}
      {!chain.valid && (
        <ErrorNote>
          The chain breaks at seq {chain.firstBrokenSeq}: {chain.reason}. An event was changed or removed after it was
          written.
        </ErrorNote>
      )}
      {ledger.tornLastLine && (
        <WarningNote>
          The last line of the log is cut off (a hook was stopped in the middle of a write). It is skipped; the next
          recorded call sets it aside.
        </WarningNote>
      )}
      {ledger.tornFiles.length > 0 && (
        <WarningNote>
          {ledger.tornFiles.length} cut-off line{ledger.tornFiles.length === 1 ? " was" : "s were"} set aside next to the
          log: <span className="font-mono [overflow-wrap:anywhere]">{ledger.tornFiles.join(", ")}</span>
        </WarningNote>
      )}
      <p className="text-xs text-[var(--text-secondary)] font-mono [overflow-wrap:anywhere]">{ledger.file}</p>
    </Panel>
  );
}

export function GateOverview({ initial }: { initial: GateOverviewData }) {
  const { query, filters } = useGateParams();
  const { data, error, loading, updatedAt } = useGateFeed("overview", query, initial);
  const r = data.report;
  const qs = filtersQuery(filters);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <RangePicker />
        <LiveStatus loading={loading} error={error} updatedAt={updatedAt} />
      </div>
      {error && <ErrorNote>Cannot refresh: {error}. Showing what was last read.</ErrorNote>}
      {data.ledger.damaged ? (
        <ErrorNote>{data.ledger.damaged.message} Nothing was changed. See Ledger integrity below.</ErrorNote>
      ) : (
        <Headline data={data} />
      )}
      {data.policy.error && <ErrorNote>{data.policy.error}. Observations are lost until it is fixed.</ErrorNote>}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
        <Panel
          id="activity"
          className="xl:col-span-2"
          title={`Risky calls per ${data.granularity}`}
          description={
            data.matching.parts !== (r?.observations ?? 0)
              ? `Filtered: ${fmtNum(data.matching.calls)} calls, ${fmtNum(data.matching.askCalls)} would ask`
              : "Stacked by class; the dashed line is the calls that would have asked."
          }
        >
          <ActivityChart series={data.series} classes={data.classes} granularity={data.granularity} />
        </Panel>
        <Panel id="trend" title="Would ask, per day" description="The headline's trend.">
          <AskTrend days={r?.byDay ?? []} />
        </Panel>
      </div>

      {r && r.groups.length > 0 && (
        <Panel
          id="top"
          title="What it would ask about"
          description="The largest groups by class, kind, effect and project."
          actions={
            <Link href={`/gate/breakdowns${qs ? `?${qs}` : ""}`} className="text-xs text-[var(--accent)] underline">
              All breakdowns
            </Link>
          }
        >
          <ul className="divide-y divide-[var(--border-subtle)]">
            {r.groups
              .filter((g) => (g.verdicts.require_approval ?? 0) > 0)
              .slice(0, 6)
              .map((g) => (
                <li key={`${g.class}/${g.kind}/${g.effect}/${g.project}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                  <ShieldAlert size={14} className="text-[var(--warning)]" aria-hidden />
                  <span className="font-mono text-[var(--text-primary)]">
                    {g.class}/{g.kind}/{g.effect}
                  </span>
                  <span className="text-[var(--text-secondary)]">{g.project}</span>
                  <span className="text-xs text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {g.topTargets.slice(0, 2).map((t) => `${t.target} (${t.count})`).join(", ")}
                  </span>
                  <span className="ml-auto inline-flex items-center gap-2 font-mono tabular-nums">
                    {fmtNum(g.verdicts.require_approval ?? 0)} <VerdictBadge verdict="require_approval" />
                  </span>
                </li>
              ))}
          </ul>
        </Panel>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <Health data={data} />
        <Integrity ledger={data.ledger} now={data.now} />
      </div>
      <p className="text-xs text-[var(--text-secondary)]">
        Policy {data.policy.id ?? "—"} ({data.policy.hash ?? "—"}) · period <Time at={data.range.since} /> to{" "}
        <Time at={data.range.until} /> · {fmtNum(r?.otherCalls.total ?? 0)} other tool calls counted, not recorded. This page
        reads local files only and sends nothing anywhere.
      </p>
    </div>
  );
}
