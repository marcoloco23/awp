"use client";

import { useEffect, useState } from "react";
import { Download, Search, X } from "lucide-react";
import { filtersQuery, RANGE_LABELS } from "@/lib/gate/filters";
import type { GateFilters, GateRangeKey } from "@/lib/gate/types";
import { useGateParams } from "./hooks";
import { buttonClass, verdictLabel } from "./ui";

const field =
  "rounded-md border border-[var(--border)] bg-[var(--surface-2)] px-2 py-1.5 text-xs text-[var(--text-primary)] min-w-0";

/** 24 h / 7 days / 30 days / custom, kept in the URL */
export function RangePicker() {
  const { filters, set } = useGateParams();
  const ranges: GateRangeKey[] = ["24h", "7d", "30d", "custom"];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div role="radiogroup" aria-label="Time range" className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
        {ranges.map((r) => (
          <button
            key={r}
            type="button"
            role="radio"
            aria-checked={filters.range === r}
            onClick={() => set({ range: r === "7d" ? undefined : r, from: r === "custom" ? filters.from : undefined, to: r === "custom" ? filters.to : undefined })}
            className={`rounded-md px-2.5 py-1 text-xs ${
              filters.range === r
                ? "bg-[var(--accent-glow-strong)] text-[var(--accent)] font-medium"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {RANGE_LABELS[r]}
          </button>
        ))}
      </div>
      {filters.range === "custom" && (
        <span className="inline-flex flex-wrap items-center gap-1.5 text-xs text-[var(--text-secondary)]">
          <label className="inline-flex items-center gap-1">
            From
            <input type="date" className={field} value={filters.from ?? ""} onChange={(e) => set({ from: e.target.value })} />
          </label>
          <label className="inline-flex items-center gap-1">
            to
            <input type="date" className={field} value={filters.to ?? ""} onChange={(e) => set({ to: e.target.value })} />
          </label>
        </span>
      )}
    </div>
  );
}

export interface FilterOptions {
  class: string[];
  kind: string[];
  effect: string[];
  verdict: string[];
  repo: string[];
}

/** Class, kind, effect, verdict, project and text search; every change goes to the URL */
export function FilterBar({ options }: { options: FilterOptions }) {
  const { filters, set } = useGateParams();
  const [text, setText] = useState(filters.q ?? "");
  useEffect(() => setText(filters.q ?? ""), [filters.q]);
  // Search as you type, without a request per key
  useEffect(() => {
    if (text === (filters.q ?? "")) return;
    const timer = setTimeout(() => set({ q: text || undefined }), 300);
    return () => clearTimeout(timer);
  }, [text, filters.q, set]);

  const select = (key: keyof FilterOptions, label: string, show: (v: string) => string = (v) => v) => {
    const values = options[key];
    const current = filters[key];
    return (
      <label className="inline-flex flex-col gap-0.5 text-[10px] font-mono uppercase tracking-wider text-[var(--text-secondary)] min-w-0">
        {label}
        <select
          className={field}
          value={current ?? ""}
          onChange={(e) => set({ [key]: e.target.value || undefined })}
        >
          <option value="">All</option>
          {current && !values.includes(current) && <option value={current}>{show(current)}</option>}
          {values.map((v) => (
            <option key={v} value={v}>
              {show(v)}
            </option>
          ))}
        </select>
      </label>
    );
  };
  const active = (["class", "kind", "effect", "verdict", "repo", "session", "q"] as const).filter((k) => filters[k]);
  return (
    <div className="flex flex-wrap items-end gap-3" role="search" aria-label="Filter observations">
      {select("class", "Class")}
      {select("kind", "Kind")}
      {select("effect", "Effect")}
      {select("verdict", "Verdict", verdictLabel)}
      {select("repo", "Project")}
      <label className="inline-flex flex-col gap-0.5 text-[10px] font-mono uppercase tracking-wider text-[var(--text-secondary)] grow min-w-[10rem]">
        Search target and summary
        <span className="relative">
          <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-[var(--text-secondary)]" aria-hidden />
          <input
            type="search"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="e.g. ecs, origin/main, @prod"
            className={`${field} w-full pl-6 normal-case tracking-normal font-sans`}
          />
        </span>
      </label>
      {active.length > 0 && (
        <button
          type="button"
          className={buttonClass}
          onClick={() => set(Object.fromEntries(active.map((k) => [k, undefined])))}
        >
          <X size={12} aria-hidden /> Clear {active.length} filter{active.length === 1 ? "" : "s"}
        </button>
      )}
    </div>
  );
}

/** CSV and JSON download links of a view's filtered rows */
export function ExportLinks({ view, filters, label }: { view: string; filters: GateFilters; label: string }) {
  const qs = filtersQuery(filters, { view });
  return (
    <span className="inline-flex items-center gap-1.5">
      {(["csv", "json"] as const).map((format) => (
        <a
          key={format}
          className={buttonClass}
          href={`/api/gate/export?${qs}&format=${format}`}
          download
          aria-label={`Export ${label} as ${format.toUpperCase()}`}
        >
          <Download size={12} aria-hidden /> {format.toUpperCase()}
        </a>
      ))}
    </span>
  );
}
