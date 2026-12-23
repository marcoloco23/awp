"use client";

import Link from "next/link";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { GateBreakdownData } from "@/lib/gate/service";
import type { ObservationSort } from "@/lib/gate/query";
import type { GateBreakdownRow, GateObs } from "@/lib/gate/types";
import { ExportLinks, FilterBar, RangePicker } from "./Controls";
import { useGateFeed, useGateParams } from "./hooks";
import { LiveStatus } from "./GateOverview";
import { Pager, SortableTable, type Column } from "./SortableTable";
import { classColor, ErrorNote, fmtDuration, fmtNum, Panel, Time, VerdictBadge } from "./ui";

const figures: Column<GateBreakdownRow>[] = [
  { key: "parts", label: "Parts", value: (r) => r.parts, numeric: true },
  { key: "calls", label: "Calls", value: (r) => r.calls, numeric: true },
  {
    key: "askCalls",
    label: "Would ask",
    value: (r) => r.askCalls,
    numeric: true,
    render: (r) => <span className={r.askCalls > 0 ? "text-[var(--warning)]" : ""}>{fmtNum(r.askCalls)}</span>,
  },
  { key: "allow", label: "Allow", value: (r) => r.allow, numeric: true },
  { key: "deny", label: "Deny", value: (r) => r.deny, numeric: true },
  { key: "sessions", label: "Sessions", value: (r) => r.sessions, numeric: true },
];

const last: Column<GateBreakdownRow> = { key: "last", label: "Last", value: (r) => r.last, render: (r) => <span className="whitespace-nowrap"><Time at={r.last} /></span> };

function ClassDot({ cls, classes }: { cls: string; classes: string[] }) {
  return <span aria-hidden className="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style={{ background: classColor(cls, classes) }} />;
}

export function ObservationList({
  rows,
  page,
  pages,
  total,
  classes,
  sortable,
  onPage,
  showSession = true,
}: {
  rows: GateObs[];
  page: number;
  pages: number;
  total: number;
  classes: string[];
  sortable: boolean;
  onPage: (page: number) => void;
  showSession?: boolean;
}) {
  const { params, set } = useGateParams();
  const sort = (params.get("sort") ?? "time") as ObservationSort;
  const dir = params.get("dir") === "asc" ? "asc" : "desc";
  const header = (key: ObservationSort, label: string) =>
    sortable ? (
      <th scope="col" aria-sort={sort === key ? (dir === "asc" ? "ascending" : "descending") : "none"} className="px-3 py-2 text-left font-medium whitespace-nowrap">
        <button
          type="button"
          className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
          onClick={() => {
            const next = sort === key ? (dir === "asc" ? "desc" : "asc") : key === "time" ? "desc" : "asc";
            set({ sort: key === "time" ? undefined : key, dir: next === "desc" ? undefined : "asc" });
          }}
        >
          {label}
          {sort === key && (dir === "asc" ? <ArrowUp size={11} aria-hidden /> : <ArrowDown size={11} aria-hidden />)}
        </button>
      </th>
    ) : (
      <th scope="col" className="px-3 py-2 text-left font-medium whitespace-nowrap">
        {label}
      </th>
    );
  return (
    <div className="space-y-2">
      <div className="overflow-x-auto rounded-lg border border-[var(--border-subtle)]">
        <table className="w-full text-xs">
          <caption className="sr-only">Observations</caption>
          <thead className="bg-[var(--surface-2)] text-[var(--text-secondary)]">
            <tr>
              {header("time", "Time")}
              {showSession && header("session", "Session")}
              {header("project", "Project")}
              {header("class", "Class / kind")}
              {header("target", "Target")}
              <th scope="col" className="px-3 py-2 text-left font-medium">Summary</th>
              {header("verdict", "Verdict")}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-3 py-6 text-center text-[var(--text-secondary)]">
                  No observations match.
                </td>
              </tr>
            ) : (
              rows.map((o) => (
                <tr key={o.seq} className="border-t border-[var(--border-subtle)] align-top hover:bg-[var(--surface-2)]">
                  <td className="px-3 py-1.5 whitespace-nowrap font-mono tabular-nums"><Time at={o.timestamp} /></td>
                  {showSession && (
                    <td className="px-3 py-1.5 font-mono">
                      <Link href={`/gate/sessions/${encodeURIComponent(o.sessionId)}`} className="text-[var(--accent)] underline" title={o.sessionId}>
                        {o.sessionId.slice(0, 8)}
                      </Link>
                    </td>
                  )}
                  <td className="px-3 py-1.5">
                    {o.project}
                    {o.gitBranch && <span className="block text-[var(--text-secondary)] font-mono">{o.gitBranch}</span>}
                  </td>
                  <td className="px-3 py-1.5 font-mono whitespace-nowrap">
                    <ClassDot cls={o.class} classes={classes} />
                    {o.class}/{o.kind}
                    <span className="block text-[var(--text-secondary)]">{o.effect}</span>
                  </td>
                  <td className="px-3 py-1.5 font-mono [overflow-wrap:anywhere] min-w-[8rem]">{o.target ?? "—"}</td>
                  <td className="px-3 py-1.5 font-mono [overflow-wrap:anywhere] min-w-[12rem] text-[var(--text-secondary)]">
                    {o.summary}
                    {o.moreParts ? <span className="block text-[var(--warning)]">+{o.moreParts} more parts not recorded</span> : null}
                  </td>
                  <td className="px-3 py-1.5" title={o.reason}>
                    <VerdictBadge verdict={o.verdict} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {pages > 1 && <Pager page={page} pages={pages} total={total} onPage={onPage} label="observations" />}
    </div>
  );
}

export function GateBreakdowns({ initial }: { initial: GateBreakdownData }) {
  const { query, filters, set } = useGateParams();
  const { data, error, loading, updatedAt } = useGateFeed("breakdown", query, initial);
  const classes = data.classes;
  const filter = (patch: Record<string, string>) => set(patch);

  const kindColumns: Column<GateBreakdownRow>[] = [
    {
      key: "class",
      label: "Class",
      value: (r) => r.cols.class,
      render: (r) => (
        <button type="button" className="font-mono hover:underline text-left" onClick={() => filter({ class: r.cols.class })} title="Filter to this class">
          <ClassDot cls={r.cols.class} classes={classes} />
          {r.cols.class}
        </button>
      ),
    },
    {
      key: "kind",
      label: "Kind",
      value: (r) => r.cols.kind,
      render: (r) => (
        <button type="button" className="font-mono hover:underline" onClick={() => filter({ class: r.cols.class, kind: r.cols.kind })} title="Filter to this kind">
          {r.cols.kind}
        </button>
      ),
    },
    {
      key: "effect",
      label: "Effect",
      value: (r) => r.cols.effect,
      render: (r) => (
        <button type="button" className="font-mono hover:underline" onClick={() => filter({ class: r.cols.class, kind: r.cols.kind, effect: r.cols.effect })} title="Filter to this effect">
          {r.cols.effect}
        </button>
      ),
    },
    ...figures,
    last,
  ];
  const repoColumns: Column<GateBreakdownRow>[] = [
    {
      key: "project",
      label: "Project",
      value: (r) => r.cols.project,
      render: (r) => (
        <button type="button" className="hover:underline text-left" onClick={() => filter({ repo: r.cols.project })} title={r.cols.projectDir}>
          {r.cols.project}
        </button>
      ),
    },
    ...figures.filter((c) => c.key !== "deny"),
    last,
  ];
  const sessionColumns: Column<GateBreakdownRow>[] = [
    {
      key: "session",
      label: "Session",
      value: (r) => r.cols.session,
      render: (r) => (
        <Link href={`/gate/sessions/${encodeURIComponent(r.cols.session)}`} className="font-mono text-[var(--accent)] underline" title={r.cols.session}>
          {r.cols.session.slice(0, 8)}
        </Link>
      ),
    },
    { key: "project", label: "Project", value: (r) => r.cols.project },
    { key: "branch", label: "Branch", value: (r) => r.cols.branch, render: (r) => <span className="font-mono">{r.cols.branch || "—"}</span> },
    ...figures.filter((c) => c.key !== "sessions" && c.key !== "deny"),
    { key: "first", label: "Started", value: (r) => r.first, render: (r) => <span className="whitespace-nowrap"><Time at={r.first} /></span> },
    {
      key: "span",
      label: "Span",
      value: (r) => Date.parse(r.last) - Date.parse(r.first),
      numeric: true,
      render: (r) => fmtDuration(Date.parse(r.last) - Date.parse(r.first)),
    },
  ];
  const targetColumns: Column<GateBreakdownRow>[] = [
    {
      key: "target",
      label: "Target",
      value: (r) => r.cols.target,
      render: (r) => (
        <button type="button" className="font-mono hover:underline text-left [overflow-wrap:anywhere]" onClick={() => filter({ q: r.cols.target })} title="Search for this target">
          {r.cols.target || "(no target)"}
        </button>
      ),
    },
    { key: "kind", label: "Class / kind", value: (r) => `${r.cols.class}/${r.cols.kind}`, render: (r) => <span className="font-mono whitespace-nowrap"><ClassDot cls={r.cols.class} classes={classes} />{r.cols.class}/{r.cols.kind}</span> },
    ...figures.filter((c) => c.key !== "calls" && c.key !== "deny"),
    last,
  ];

  const tables = [
    { id: "kind", title: "By class, kind and effect", description: "Click a class, kind or effect to filter to it.", columns: kindColumns, rows: data.tables.kind },
    { id: "repo", title: "By project", description: "Projects are named by their repository, else their directory.", columns: repoColumns, rows: data.tables.repo },
    { id: "session", title: "By session", description: "Which sessions would have asked; open one to see its calls in order.", columns: sessionColumns, rows: data.tables.session, sort: { key: "askCalls", dir: "desc" as const } },
    { id: "target", title: "Top targets", description: "What the calls act on. Use these to decide which rules to loosen, such as a sandbox profile.", columns: targetColumns, rows: data.tables.target },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <RangePicker />
        <LiveStatus loading={loading} error={error} updatedAt={updatedAt} />
      </div>
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4">
        <FilterBar options={data.options} />
        {filters.session && (
          <p className="mt-2 text-xs text-[var(--text-secondary)]">
            Session <span className="font-mono">{filters.session}</span>
          </p>
        )}
      </div>
      {error && <ErrorNote>Cannot refresh: {error}. Showing what was last read.</ErrorNote>}
      {data.ledger.damaged && <ErrorNote>{data.ledger.damaged.message}</ErrorNote>}
      <div className="grid grid-cols-1 2xl:grid-cols-2 gap-5">
        {tables.map((t) => (
          <Panel
            key={t.id}
            id={`table-${t.id}`}
            title={t.title}
            description={`${t.description} ${fmtNum(t.rows.length)} rows.`}
            actions={<ExportLinks view={t.id} filters={filters} label={t.title} />}
          >
            <SortableTable
              id={t.id}
              caption={t.title}
              columns={t.columns}
              rows={t.rows}
              rowKey={(r) => r.key}
              defaultSort={t.sort ?? { key: "parts", dir: "desc" }}
            />
          </Panel>
        ))}
      </div>
      <Panel
        id="observations"
        title="Observations"
        description={`Every recorded risky part that matches, ${fmtNum(data.observations.total)} in all. Sort by a column; export gives all matching rows.`}
        actions={<ExportLinks view="observations" filters={filters} label="observations" />}
      >
        <ObservationList
          {...data.observations}
          classes={classes}
          sortable
          onPage={(page) => set({ page: String(page) })}
        />
      </Panel>
    </div>
  );
}
