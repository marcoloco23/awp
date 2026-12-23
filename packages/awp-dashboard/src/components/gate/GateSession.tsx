"use client";

import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import type { GateSessionData } from "@/lib/gate/service";
import { ExportLinks } from "./Controls";
import { ObservationList } from "./GateBreakdowns";
import { LiveStatus } from "./GateOverview";
import { useGateFeed, useGateParams } from "./hooks";
import { ErrorNote, fmtDuration, fmtNum, Panel, Stat, Time } from "./ui";

/** One session's observations in the order they were recorded */
export function GateSession({ initial, classes }: { initial: GateSessionData; classes: string[] }) {
  const { params, set } = useGateParams();
  const page = params.get("page") ?? "1";
  const query = `id=${encodeURIComponent(initial.sessionId)}&page=${encodeURIComponent(page)}`;
  const { data, error, loading, updatedAt } = useGateFeed("session", query, initial);
  const s = data.summary;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link href="/gate/breakdowns#table-session" className="inline-flex items-center gap-1 text-sm text-[var(--accent)] underline">
          <ArrowLeft size={14} aria-hidden /> All sessions
        </Link>
        <LiveStatus loading={loading} error={error} updatedAt={updatedAt} />
      </div>
      {error && <ErrorNote>Cannot refresh: {error}</ErrorNote>}
      <Panel
        id="session"
        title={
          <>
            Session <span className="font-mono [overflow-wrap:anywhere]">{data.sessionId}</span>
          </>
        }
        description={s ? `${s.cols.project}${s.cols.branch ? ` · ${s.cols.branch}` : ""}` : undefined}
        actions={<ExportLinks view="observations" filters={{ range: "all", session: data.sessionId }} label="this session's observations" />}
      >
        {!s ? (
          <p className="text-sm text-[var(--text-secondary)]">The log has no observation of this session.</p>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
            <Stat label="Risky calls" value={fmtNum(s.calls)} detail={`${fmtNum(s.parts)} parts`} />
            <Stat label="Would ask" value={fmtNum(s.askCalls)} tone={s.askCalls > 0 ? "warning" : "default"} />
            <Stat label="Allowed" value={fmtNum(s.allow)} />
            <Stat label="Started" value={<span className="text-sm"><Time at={s.first} /></span>} />
            <Stat label="Span" value={<span className="text-sm">{fmtDuration(Date.parse(s.last) - Date.parse(s.first))}</span>} detail={<>last <Time at={s.last} /></>} />
          </div>
        )}
      </Panel>
      <Panel id="session-observations" title="Observations in order" description="Oldest first, across every period.">
        <ObservationList
          {...data.observations}
          classes={classes}
          sortable={false}
          showSession={false}
          onPage={(p) => set({ page: String(p) })}
        />
      </Panel>
    </div>
  );
}
