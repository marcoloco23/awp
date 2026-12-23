/**
 * Breakdowns, time series, pages and exports of observations for the Gate
 * section. Pure: they work on the compact observations of one period.
 */

import { localDay, localHour } from "./day";
import type { GateBreakdownRow, GateObs, GateSeriesBucket } from "./types";

export type BreakdownDimension = "kind" | "repo" | "session" | "target";

/** Row keys: strings the reader made once per distinct value */
const ROW_KEY: Record<BreakdownDimension, (o: GateObs) => string> = {
  kind: (o) => o.cke,
  repo: (o) => o.project,
  session: (o) => o.sessionId,
  target: (o) => o.ckt,
};

const ROW_COLS: Record<BreakdownDimension, (o: GateObs) => Record<string, string>> = {
  kind: (o) => ({ class: o.class, kind: o.kind, effect: o.effect }),
  repo: (o) => ({ project: o.project, projectDir: o.projectDir }),
  session: (o) => ({ session: o.sessionId, project: o.project, branch: o.gitBranch ?? "" }),
  target: (o) => ({ class: o.class, kind: o.kind, target: o.target ?? "" }),
};

const ROW_LABEL: Record<BreakdownDimension, (o: GateObs) => string> = {
  kind: (o) => `${o.class} / ${o.kind} / ${o.effect}`,
  repo: (o) => o.project,
  session: (o) => o.sessionId,
  target: (o) => o.target || "(no target)",
};

/**
 * One row per class/kind/effect, project, session or target, with parts and
 * calls, how many would have asked, and the verdict split. Sorted by parts.
 */
export function breakdown(observations: readonly GateObs[], dimension: BreakdownDimension): GateBreakdownRow[] {
  const rows = new Map<
    string,
    GateBreakdownRow & { callSet: Set<number>; askSet: Set<number>; sessionSet: Set<string>; firstT: number; lastT: number }
  >();
  for (const o of observations) {
    const key = ROW_KEY[dimension](o);
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        label: ROW_LABEL[dimension](o),
        cols: ROW_COLS[dimension](o),
        parts: 0,
        calls: 0,
        askParts: 0,
        askCalls: 0,
        allow: 0,
        deny: 0,
        sessions: 0,
        first: o.timestamp,
        last: o.timestamp,
        callSet: new Set(),
        askSet: new Set(),
        sessionSet: new Set(),
        firstT: o.t,
        lastT: o.t,
      };
      rows.set(key, row);
    }
    row.parts++;
    row.callSet.add(o.call);
    row.sessionSet.add(o.sessionId);
    if (o.verdict === "require_approval") {
      row.askParts++;
      row.askSet.add(o.call);
    } else if (o.verdict === "allow") row.allow++;
    else if (o.verdict === "deny") row.deny++;
    if (o.t < row.firstT) {
      row.firstT = o.t;
      row.first = o.timestamp;
    }
    if (o.t > row.lastT) {
      row.lastT = o.t;
      row.last = o.timestamp;
    }
  }
  return [...rows.values()]
    .map(({ callSet, askSet, sessionSet, firstT: _f, lastT: _l, ...row }) => ({
      ...row,
      calls: callSet.size,
      askCalls: askSet.size,
      sessions: sessionSet.size,
    }))
    .sort((a, b) => b.parts - a.parts || a.label.localeCompare(b.label));
}

export type Granularity = "hour" | "day";

/** Hours for a period of up to three days, days beyond */
export function granularityFor(since: Date, until: Date): Granularity {
  return until.getTime() - since.getTime() <= 3 * 86_400_000 ? "hour" : "day";
}

/** Every bucket of the period, oldest first, also the empty ones */
export function bucketsOf(since: Date, until: Date, granularity: Granularity): string[] {
  const out: string[] = [];
  const at = new Date(since);
  if (granularity === "hour") at.setMinutes(0, 0, 0);
  else at.setHours(0, 0, 0, 0);
  // Step by calendar unit, so days stay whole across a change of daylight saving time
  for (let guard = 0; at.getTime() <= until.getTime() && guard < 5000; guard++) {
    out.push(granularity === "hour" ? localHour(at) : localDay(at));
    if (granularity === "hour") at.setHours(at.getHours() + 1);
    else at.setDate(at.getDate() + 1);
  }
  return out;
}

/**
 * Risky calls per hour or day of the period, by class and by verdict. A call
 * is counted once per bucket; it counts in each class it has a part in, and as
 * an ask when any part would have asked (else deny, else allow).
 */
export function series(
  observations: readonly GateObs[],
  since: Date,
  until: Date,
  granularity: Granularity
): GateSeriesBucket[] {
  const buckets = new Map<string, GateSeriesBucket>();
  for (const bucket of bucketsOf(since, until, granularity))
    buckets.set(bucket, { bucket, byClass: {}, calls: 0, askCalls: 0, allowCalls: 0, denyCalls: 0 });
  const calls = new Map<number, { bucket: string; classes: Set<string>; ask: boolean; deny: boolean }>();
  for (const o of observations) {
    let call = calls.get(o.call);
    if (!call) {
      call = {
        bucket: granularity === "hour" ? localHour(new Date(o.t)) : o.day,
        classes: new Set(),
        ask: false,
        deny: false,
      };
      calls.set(o.call, call);
    }
    call.classes.add(o.class);
    if (o.verdict === "require_approval") call.ask = true;
    else if (o.verdict === "deny") call.deny = true;
  }
  for (const call of calls.values()) {
    const b = buckets.get(call.bucket);
    if (!b) continue;
    b.calls++;
    for (const cls of call.classes) b.byClass[cls] = (b.byClass[cls] ?? 0) + 1;
    if (call.ask) b.askCalls++;
    else if (call.deny) b.denyCalls++;
    else b.allowCalls++;
  }
  return [...buckets.values()];
}

export const OBSERVATION_SORTS = ["time", "class", "kind", "project", "verdict", "target", "session"] as const;
export type ObservationSort = (typeof OBSERVATION_SORTS)[number];

const SORT_VALUE: Record<ObservationSort, (o: GateObs) => string | number> = {
  time: (o) => o.t,
  class: (o) => `${o.class}/${o.kind}`,
  kind: (o) => o.kind,
  project: (o) => o.project,
  verdict: (o) => o.verdict,
  target: (o) => o.target ?? "",
  session: (o) => o.sessionId,
};

/** Rows per page of the observation lists */
export const PAGE_SIZE = 50;

/** Sort, direction and page of the observation list, from the URL */
export function parseObservationQuery(params: { get(name: string): string | null }): {
  sort: ObservationSort;
  dir: "asc" | "desc";
  page: number;
  size: number;
} {
  const sort = params.get("sort");
  return {
    sort: OBSERVATION_SORTS.includes(sort as ObservationSort) ? (sort as ObservationSort) : "time",
    dir: params.get("dir") === "asc" ? "asc" : "desc",
    page: Number(params.get("page")) || 1,
    size: PAGE_SIZE,
  };
}

/** Sort observations (stable: ties keep log order) */
export function sortObservations(observations: readonly GateObs[], sort: ObservationSort, dir: "asc" | "desc"): GateObs[] {
  const value = SORT_VALUE[sort];
  const sign = dir === "asc" ? 1 : -1;
  return observations
    .map((o, i) => ({ o, i, v: value(o) }))
    .sort((a, b) => (a.v < b.v ? -sign : a.v > b.v ? sign : a.i - b.i))
    .map((x) => x.o);
}

/** One page of observations; `page` counts from 1 and is clamped to the pages there are */
export function pageOf<T>(rows: readonly T[], page: number, size: number): { rows: T[]; page: number; pages: number; total: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  return { rows: rows.slice((current - 1) * size, current * size), page: current, pages, total: rows.length };
}

/** Columns of an exported observation */
export const OBSERVATION_COLUMNS = [
  "timestamp",
  "seq",
  "sessionId",
  "project",
  "projectDir",
  "gitBranch",
  "tool",
  "toolUseId",
  "class",
  "kind",
  "effect",
  "target",
  "summary",
  "verdict",
  "rule",
  "reason",
  "approver",
  "policyId",
  "policyHash",
] as const;

/** A row for export: the observation's stored fields, nothing derived */
export function exportRow(o: GateObs): Record<string, string | number> {
  const row: Record<string, string | number> = {};
  for (const col of OBSERVATION_COLUMNS) {
    const v = o[col];
    row[col] = v === undefined ? "" : v;
  }
  return row;
}

/**
 * CSV with a header line. Cells are quoted when they need it; a cell that a
 * spreadsheet would run as a formula (`= + - @`, also behind white space, or
 * a leading tab or carriage return) gets a leading apostrophe.
 */
export function toCsv(rows: readonly Record<string, string | number>[], columns: readonly string[]): string {
  return [columns.join(","), ...rows.map((r) => csvLine(r, columns))].join("\n") + "\n";
}

function csvCell(value: string | number | undefined): string {
  if (value === undefined) return "";
  let text = String(value);
  if (typeof value === "string" && /^(\s*[=+\-@]|[\t\r])/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One CSV line of a row, without its line end */
export function csvLine(row: Record<string, string | number>, columns: readonly string[]): string {
  return columns.map((c) => csvCell(row[c])).join(",");
}

/** A breakdown row flattened for export */
export function exportBreakdownRow(row: GateBreakdownRow): Record<string, string | number> {
  const { cols, key: _key, label, ...figures } = row;
  return { label, ...cols, ...figures };
}
