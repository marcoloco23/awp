/**
 * The figures of `awp gate report`, derived again from the compact
 * observations. The CLI's `buildGateReport` is not exported by its package;
 * this follows it rule for rule, and the tests compare both on the same fleet
 * workspace. Pure: no file access.
 */

import { localDay } from "./day";
import {
  TALLY_DROPPED,
  TALLY_ERROR,
  TALLY_LOST,
  TALLY_OVERFLOW,
  TALLY_REPAIRED,
  type Tally,
} from "./fleet";
import type { GateObs } from "./types";

export interface GateReportGroup {
  class: string;
  kind: string;
  effect: string;
  project: string;
  count: number;
  verdicts: Record<string, number>;
  topTargets: { target: string; count: number }[];
  sessions: number;
}

export interface GateReportDay {
  day: string;
  observations: number;
  calls: number;
  askParts: number;
  askCalls: number;
}

/** The JSON of `awp gate report --json`, without `tornLastLine` */
export interface GateReport {
  since: string;
  until: string;
  days: number;
  fullDay: boolean;
  observations: number;
  calls: number;
  askParts: number;
  askCalls: number;
  asksPerDay: number | null;
  askPartsPerDay: number | null;
  sessions: number;
  byDay: GateReportDay[];
  groups: GateReportGroup[];
  otherCalls: { total: number; byTool: Record<string, number> };
  dropped: number;
  lost: { total: number; byCause: Record<string, number> };
  overflowCalls: number;
  logRepairs: number;
  errors: number;
}

/** The observations in `[since, now]`, in the order of the log */
export function inWindow(observations: readonly GateObs[], since: Date, now: Date): GateObs[] {
  const from = since.getTime();
  const to = now.getTime();
  return observations.filter((o) => o.t >= from && o.t <= to);
}

/**
 * Days the period covers: from `since`, or from the first observation of the
 * period (in log order) if that is later. The same for the report and the
 * what-if panel, so their rates compare.
 */
export function periodDays(window: readonly GateObs[], since: Date, now: Date): number {
  const first = window.length > 0 ? window[0].t : now.getTime();
  return (now.getTime() - Math.max(since.getTime(), Math.min(first, now.getTime()))) / 86_400_000;
}

/** Rate per day as the report rounds it; null without a full day of data */
export function perDay(n: number, days: number): number | null {
  return days >= 1 ? Math.round((n / days) * 10) / 10 : null;
}

/** The gate's counters and the counted calls of the days in the period */
export function tallyFigures(tallyDays: Tally, since: Date, now: Date) {
  const byTool: Record<string, number> = {};
  const lostByCause: Record<string, number> = {};
  let dropped = 0;
  let errors = 0;
  let overflowCalls = 0;
  let logRepairs = 0;
  const sinceDay = localDay(since);
  const untilDay = localDay(now);
  for (const [day, counts] of Object.entries(tallyDays)) {
    if (day < sinceDay || day > untilDay) continue;
    for (const [name, n] of Object.entries(counts)) {
      if (name.startsWith(`${TALLY_DROPPED}:`) || name === TALLY_DROPPED) dropped += n;
      else if (name.startsWith(`${TALLY_LOST}:`)) {
        const cause = name.slice(TALLY_LOST.length + 1);
        lostByCause[cause] = (lostByCause[cause] ?? 0) + n;
      } else if (name === TALLY_ERROR) errors += n;
      else if (name === TALLY_OVERFLOW) overflowCalls += n;
      else if (name === TALLY_REPAIRED) logRepairs += n;
      else if (!name.startsWith("!")) byTool[name] = (byTool[name] ?? 0) + n;
    }
  }
  return {
    otherCalls: { total: Object.values(byTool).reduce((a, b) => a + b, 0), byTool },
    dropped,
    lost: { total: Object.values(lostByCause).reduce((a, b) => a + b, 0), byCause: lostByCause },
    overflowCalls,
    logRepairs,
    errors,
  };
}

/** `buildGateReport` of the CLI over compact observations */
export function buildGateReport(
  observations: readonly GateObs[],
  tallyDays: Tally,
  since: Date,
  now: Date
): GateReport {
  const window = inWindow(observations, since, now);
  const days = periodDays(window, since, now);
  const fullDay = days >= 1;

  type Group = GateReportGroup & { targets: Map<string, number>; sessionIds: Set<string> };
  /** By class/kind/effect, then by project: keys the reader made once */
  const groups = new Map<string, Map<string, Group>>();
  /** In order of first appearance, as the CLI's map iterates them */
  const groupOrder: Group[] = [];
  const byDay = new Map<string, GateReportDay & { seen: Set<number>; asked: Set<number> }>();
  const sessions = new Set<string>();
  const calls = new Set<number>();
  const askCalls = new Set<number>();
  let askParts = 0;
  for (const o of window) {
    let byProject = groups.get(o.cke);
    if (!byProject) {
      byProject = new Map();
      groups.set(o.cke, byProject);
    }
    let group = byProject.get(o.project);
    if (!group) {
      group = {
        class: o.class,
        kind: o.kind,
        effect: o.effect,
        project: o.project,
        count: 0,
        verdicts: {},
        topTargets: [],
        sessions: 0,
        targets: new Map(),
        sessionIds: new Set(),
      };
      byProject.set(o.project, group);
      groupOrder.push(group);
    }
    group.count++;
    group.verdicts[o.verdict] = (group.verdicts[o.verdict] ?? 0) + 1;
    if (o.target !== undefined) group.targets.set(o.target, (group.targets.get(o.target) ?? 0) + 1);
    group.sessionIds.add(o.sessionId);
    sessions.add(o.sessionId);

    let entry = byDay.get(o.day);
    if (!entry) {
      entry = {
        day: o.day,
        observations: 0,
        calls: 0,
        askParts: 0,
        askCalls: 0,
        seen: new Set(),
        asked: new Set(),
      };
      byDay.set(o.day, entry);
    }
    entry.observations++;
    entry.seen.add(o.call);
    calls.add(o.call);
    if (o.verdict === "require_approval") {
      entry.askParts++;
      entry.asked.add(o.call);
      askParts++;
      askCalls.add(o.call);
    }
  }

  return {
    since: since.toISOString(),
    until: now.toISOString(),
    days: Math.round(days * 100) / 100,
    fullDay,
    observations: window.length,
    calls: calls.size,
    askParts,
    askCalls: askCalls.size,
    asksPerDay: perDay(askCalls.size, days),
    askPartsPerDay: perDay(askParts, days),
    sessions: sessions.size,
    byDay: [...byDay.values()]
      .map(({ seen, asked, ...d }) => ({ ...d, calls: seen.size, askCalls: asked.size }))
      .sort((a, b) => a.day.localeCompare(b.day)),
    groups: groupOrder
      .map(({ targets, sessionIds, ...group }) => ({
        ...group,
        topTargets: [...targets.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 5)
          .map(([target, count]) => ({ target, count })),
        sessions: sessionIds.size,
      }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          `${a.class}${a.kind}${a.project}`.localeCompare(`${b.class}${b.kind}${b.project}`)
      ),
    ...tallyFigures(tallyDays, since, now),
  };
}
