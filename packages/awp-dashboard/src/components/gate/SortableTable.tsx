"use client";

import { useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from "lucide-react";
import { useGateParams } from "./hooks";
import { buttonClass } from "./ui";

export interface Column<T> {
  key: string;
  label: string;
  value: (row: T) => string | number;
  render?: (row: T) => ReactNode;
  numeric?: boolean;
  className?: string;
}

/**
 * A table sorted by any column, with its sort in the URL (`sort.<id>=<column>.<dir>`)
 * and a page of `pageSize` rows at a time.
 */
export function SortableTable<T>({
  id,
  caption,
  columns,
  rows,
  rowKey,
  defaultSort,
  pageSize = 15,
  empty = "Nothing in this period.",
}: {
  id: string;
  caption: string;
  columns: Column<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  defaultSort: { key: string; dir: "asc" | "desc" };
  pageSize?: number;
  empty?: string;
}) {
  const { params, set } = useGateParams();
  const raw = params.get(`sort.${id}`);
  const [sortKey, sortDir] = raw && /^[\w-]+\.(asc|desc)$/.test(raw) ? (raw.split(".") as [string, "asc" | "desc"]) : [defaultSort.key, defaultSort.dir];
  const column = columns.find((c) => c.key === sortKey) ?? columns.find((c) => c.key === defaultSort.key) ?? columns[0];
  const [page, setPage] = useState(1);

  const sorted = useMemo(() => {
    const sign = sortDir === "asc" ? 1 : -1;
    return rows
      .map((row, i) => ({ row, i, v: column.value(row) }))
      .sort((a, b) => (a.v < b.v ? -sign : a.v > b.v ? sign : a.i - b.i))
      .map((x) => x.row);
  }, [rows, column, sortDir]);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pages);
  const visible = sorted.slice((current - 1) * pageSize, current * pageSize);

  const sortBy = (key: string) => {
    const dir = key === column.key ? (sortDir === "asc" ? "desc" : "asc") : columns.find((c) => c.key === key)?.numeric ? "desc" : "asc";
    set({ [`sort.${id}`]: key === defaultSort.key && dir === defaultSort.dir ? undefined : `${key}.${dir}` }, { keepPage: true });
    setPage(1);
  };

  return (
    <div className="space-y-2">
      <div className="overflow-x-auto rounded-lg border border-[var(--border-subtle)]">
        <table className="w-full text-xs">
          <caption className="sr-only">{caption}</caption>
          <thead className="bg-[var(--surface-2)] text-[var(--text-secondary)]">
            <tr>
              {columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  aria-sort={c.key === column.key ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                  className={`px-3 py-2 font-medium whitespace-nowrap ${c.numeric ? "text-right" : "text-left"}`}
                >
                  <button
                    type="button"
                    onClick={() => sortBy(c.key)}
                    className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                  >
                    {c.label}
                    {c.key === column.key &&
                      (sortDir === "asc" ? <ArrowUp size={11} aria-hidden /> : <ArrowDown size={11} aria-hidden />)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="px-3 py-6 text-center text-[var(--text-secondary)]">
                  {empty}
                </td>
              </tr>
            ) : (
              visible.map((row) => (
                <tr key={rowKey(row)} className="border-t border-[var(--border-subtle)] hover:bg-[var(--surface-2)]">
                  {columns.map((c) => (
                    <td
                      key={c.key}
                      className={`px-3 py-1.5 align-top ${c.numeric ? "text-right tabular-nums font-mono" : ""} ${c.className ?? ""}`}
                    >
                      {c.render ? c.render(row) : c.value(row)}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <Pager page={current} pages={pages} total={sorted.length} onPage={setPage} label={caption} />
      )}
    </div>
  );
}

export function Pager({
  page,
  pages,
  total,
  onPage,
  label,
}: {
  page: number;
  pages: number;
  total: number;
  onPage: (page: number) => void;
  label: string;
}) {
  return (
    <nav aria-label={`Pages of ${label}`} className="flex items-center justify-end gap-2 text-xs text-[var(--text-secondary)]">
      <span>
        {total.toLocaleString("en-US")} rows · page {page} of {pages}
      </span>
      <button type="button" className={buttonClass} disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Previous page">
        <ChevronLeft size={12} aria-hidden />
      </button>
      <button type="button" className={buttonClass} disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label="Next page">
        <ChevronRight size={12} aria-hidden />
      </button>
    </nav>
  );
}
