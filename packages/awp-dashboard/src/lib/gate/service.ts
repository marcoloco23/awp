/**
 * The data of each view of the Gate section, read from the fleet workspace.
 * Server only. Every function reads; none creates or changes a file.
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "@agent-workspace/store";
import { GATE_KINDS } from "@agent-workspace/utils/gate";
import { approverKeyProblem, deniedTtlMinutes, gateMode, type GateMode } from "./approvals";
import { wrongPassphrases } from "./passphrase";
import { passphraseTransportProblem } from "@/lib/request-guard";
import { fleetDir, isFleetWorkspace, readLastError, readPolicyFile, readProjects, readTally, type GateProjectState } from "./fleet";
import { matchesFilters, resolveRange } from "./filters";
import { loadLedger } from "./ledger";
import {
  breakdown,
  exportBreakdownRow,
  exportRow,
  granularityFor,
  OBSERVATION_COLUMNS,
  pageOf,
  series,
  sortObservations,
  csvLine,
  type BreakdownDimension,
  type Granularity,
  type ObservationSort,
} from "./query";
import { buildGateReport, inWindow, periodDays, type GateReport } from "./report";
import type { GateBreakdownRow, GateFilters, GateLedgerInfo, GateObs, GateSeriesBucket } from "./types";
import { rulesFromPolicy, whatIf, type WhatIfGrant, type WhatIfResult, type WhatIfRules } from "./whatif";

/** Classes and their kinds in the order the gate defines them */
export const CATALOG: Record<string, readonly string[]> = GATE_KINDS;

export interface GateContext {
  fleet: string;
  exists: boolean;
  mode: GateMode;
}

export async function gateContext(): Promise<GateContext> {
  const fleet = fleetDir();
  return { fleet, exists: isFleetWorkspace(fleet), mode: await gateMode(fleet) };
}

/** What the signed approvals queue needs besides the requests */
export interface GateSigning {
  /** Why this connection must not carry the passphrase; null when it may */
  refusal: string | null;
  /** How long a denial holds */
  deniedTtlMinutes: number;
  /** Why no decision can be signed here (the approver key file is missing or damaged); null when it can */
  keyProblem: string | null;
  /** Wrong passphrases sent to this server since the last right one */
  wrongPassphrases: { count: number; since: string } | null;
}

export async function gateSigning(fleet: string, host: string): Promise<GateSigning> {
  return {
    refusal: passphraseTransportProblem(host),
    deniedTtlMinutes: deniedTtlMinutes(fleet),
    keyProblem: await approverKeyProblem(fleet),
    wrongPassphrases: wrongPassphrases(),
  };
}

/** The values each filter can take in the period, for the filter menus */
export interface FilterOptions {
  class: string[];
  kind: string[];
  effect: string[];
  verdict: string[];
  repo: string[];
}

function optionsOf(window: readonly GateObs[]): FilterOptions {
  const sets = { class: new Set<string>(), kind: new Set<string>(), effect: new Set<string>(), verdict: new Set<string>(), repo: new Set<string>() };
  for (const o of window) {
    sets.class.add(o.class);
    sets.kind.add(o.kind);
    sets.effect.add(o.effect);
    sets.verdict.add(o.verdict);
    sets.repo.add(o.project);
  }
  const sorted = (s: Set<string>) => [...s].sort();
  return { class: sorted(sets.class), kind: sorted(sets.kind), effect: sorted(sets.effect), verdict: sorted(sets.verdict), repo: sorted(sets.repo) };
}

/** Classes in catalog order, then any other class seen */
function classOrder(window: readonly GateObs[]): string[] {
  const seen = new Set(window.map((o) => o.class));
  return [...Object.keys(CATALOG), ...[...seen].filter((c) => !(c in CATALOG)).sort()];
}

async function policyRef(fleet: string) {
  const file = await readPolicyFile(fleet);
  if (!file.policy) return { id: null, hash: null, error: file.error, policy: null };
  return {
    id: typeof file.policy.id === "string" ? file.policy.id : "policy:default",
    hash: createHash("sha256").update(canonicalJson(file.policy)).digest("hex").slice(0, 16),
    error: null,
    policy: file.policy,
  };
}

interface Period {
  since: Date;
  until: Date;
  window: GateObs[];
  ledger: GateLedgerInfo;
  all: readonly GateObs[];
}

async function period(fleet: string, filters: GateFilters, now: Date): Promise<Period> {
  const reader = await loadLedger(fleet);
  const { since, until } = resolveRange(filters, now);
  const ledger = reader.info;
  const all = ledger.damaged ? [] : reader.observations;
  return { since, until, window: inWindow(all, since, until), ledger, all };
}

function filtered(window: readonly GateObs[], filters: GateFilters): GateObs[] {
  const q = filters.q?.toLowerCase();
  return window.filter((o) => matchesFilters(o, filters, q));
}

export interface GateHealth {
  projects: GateProjectState[];
  lastError: { line: string | null; at: string | null };
  errors: number;
  dropped: number;
  lost: GateReport["lost"];
  overflowCalls: number;
  logRepairs: number;
  tornLastLine: boolean;
}

export interface GateOverviewData extends GateContext {
  now: string;
  range: { key: GateFilters["range"]; since: string; until: string };
  granularity: Granularity;
  /** Unfiltered, over the period: what `awp gate report --since` shows */
  report: GateReport | null;
  ledger: GateLedgerInfo;
  health: GateHealth;
  policy: { id: string | null; hash: string | null; error: string | null };
  /** Filtered */
  series: GateSeriesBucket[];
  classes: string[];
  /** Figures of the filtered observations, when a filter is set */
  matching: { parts: number; calls: number; askCalls: number };
  options: FilterOptions;
}

export async function overviewData(filters: GateFilters, now = new Date()): Promise<GateOverviewData> {
  const ctx = await gateContext();
  const p = await period(ctx.fleet, filters, now);
  const [tally, projects, lastError, policy] = await Promise.all([
    readTally(ctx.fleet),
    readProjects(ctx.fleet),
    readLastError(ctx.fleet),
    policyRef(ctx.fleet),
  ]);
  const report = p.ledger.damaged ? null : buildGateReport(p.all, tally, p.since, p.until);
  const matching = filtered(p.window, filters);
  const granularity = granularityFor(p.since, p.until);
  return {
    ...ctx,
    now: now.toISOString(),
    range: { key: filters.range, since: p.since.toISOString(), until: p.until.toISOString() },
    granularity,
    report,
    ledger: p.ledger,
    health: {
      projects,
      lastError,
      errors: report?.errors ?? 0,
      dropped: report?.dropped ?? 0,
      lost: report?.lost ?? { total: 0, byCause: {} },
      overflowCalls: report?.overflowCalls ?? 0,
      logRepairs: report?.logRepairs ?? 0,
      tornLastLine: p.ledger.tornLastLine,
    },
    policy: { id: policy.id, hash: policy.hash, error: policy.error },
    series: series(matching, p.since, p.until, granularity),
    classes: classOrder(p.window),
    matching: {
      parts: matching.length,
      calls: new Set(matching.map((o) => o.call)).size,
      askCalls: new Set(matching.filter((o) => o.verdict === "require_approval").map((o) => o.call)).size,
    },
    options: optionsOf(p.window),
  };
}

export interface ObservationQuery {
  sort: ObservationSort;
  dir: "asc" | "desc";
  page: number;
  size: number;
}

export interface GateBreakdownData extends GateContext {
  now: string;
  range: { key: GateFilters["range"]; since: string; until: string };
  ledger: GateLedgerInfo;
  tables: Record<BreakdownDimension, GateBreakdownRow[]>;
  observations: { rows: GateObs[]; page: number; pages: number; total: number };
  options: FilterOptions;
  classes: string[];
}

export async function breakdownData(
  filters: GateFilters,
  query: ObservationQuery,
  now = new Date()
): Promise<GateBreakdownData> {
  const ctx = await gateContext();
  const p = await period(ctx.fleet, filters, now);
  const matching = filtered(p.window, filters);
  return {
    ...ctx,
    now: now.toISOString(),
    range: { key: filters.range, since: p.since.toISOString(), until: p.until.toISOString() },
    ledger: p.ledger,
    tables: {
      kind: breakdown(matching, "kind"),
      repo: breakdown(matching, "repo"),
      session: breakdown(matching, "session"),
      target: breakdown(matching, "target"),
    },
    observations: pageOf(sortObservations(matching, query.sort, query.dir), query.page, query.size),
    options: optionsOf(p.window),
    classes: classOrder(p.window),
  };
}

export interface GateSessionData extends GateContext {
  sessionId: string;
  ledger: GateLedgerInfo;
  summary: GateBreakdownRow | null;
  observations: { rows: GateObs[]; page: number; pages: number; total: number };
}

/** Every observation of one session, in log order, whatever the period */
export async function sessionData(sessionId: string, page: number, size: number): Promise<GateSessionData> {
  const ctx = await gateContext();
  const reader = await loadLedger(ctx.fleet);
  const ledger = reader.info;
  const rows = ledger.damaged ? [] : reader.observations.filter((o) => o.sessionId === sessionId);
  return {
    ...ctx,
    sessionId,
    ledger,
    summary: breakdown(rows, "session")[0] ?? null,
    observations: pageOf(rows, page, size),
  };
}

export interface GateWhatIfData extends GateContext {
  now: string;
  range: { key: GateFilters["range"]; since: string; until: string };
  days: number;
  ledger: GateLedgerInfo;
  /** The recorded verdicts of the period, as the report counts them */
  recorded: { askCalls: number; askParts: number; asksPerDay: number | null; calls: number; observations: number };
  /** The current policy's rules, recomputed without grants: should equal `recorded` */
  baseline: WhatIfResult;
  result: WhatIfResult;
  policy: { rules: WhatIfRules; unmodeled: string[]; document: Record<string, unknown> | null; error: string | null; hashes: string[] };
  catalog: Record<string, readonly string[]>;
  /** Parts and calls per `<class>/<kind>` and `<class>/<effect>` in the period */
  counts: Record<string, { parts: number; calls: number }>;
}

export async function whatIfData(
  filters: GateFilters,
  choice: { rules?: WhatIfRules; grant: WhatIfGrant },
  now = new Date()
): Promise<GateWhatIfData> {
  const ctx = await gateContext();
  const p = await period(ctx.fleet, filters, now);
  const file = await readPolicyFile(ctx.fleet);
  const fromPolicy = rulesFromPolicy(file.policy);
  const days = periodDays(p.window, p.since, p.until);
  const baseline = whatIf(p.window, fromPolicy.rules, { minutes: 0, scope: "session" }, days);
  const result = whatIf(p.window, choice.rules ?? fromPolicy.rules, choice.grant, days);
  const askers = p.window.filter((o) => o.verdict === "require_approval");
  const counts: Record<string, { parts: number; calls: Set<number> }> = {};
  for (const o of p.window)
    for (const key of [o.ck, o.ce]) {
      const c = (counts[key] ??= { parts: 0, calls: new Set() });
      c.parts++;
      c.calls.add(o.call);
    }
  const askCalls = new Set(askers.map((o) => o.call)).size;
  return {
    ...ctx,
    now: now.toISOString(),
    range: { key: filters.range, since: p.since.toISOString(), until: p.until.toISOString() },
    days,
    ledger: p.ledger,
    recorded: {
      askCalls,
      askParts: askers.length,
      asksPerDay: days >= 1 ? Math.round((askCalls / days) * 10) / 10 : null,
      calls: new Set(p.window.map((o) => o.call)).size,
      observations: p.window.length,
    },
    baseline,
    result,
    policy: {
      ...fromPolicy,
      document: file.policy,
      error: file.error,
      hashes: [...new Set(p.window.map((o) => o.policyHash ?? "?"))],
    },
    catalog: CATALOG,
    counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, { parts: v.parts, calls: v.calls.size }])),
  };
}

export type ExportView = "observations" | BreakdownDimension;

/** The filtered rows of a view as CSV or JSON text */
/** Rows per piece of an export stream */
const EXPORT_BATCH = 500;

/**
 * The filtered rows of a view as a stream of CSV or JSON text, in pieces of
 * a few hundred rows, so a large export is not built as one string.
 */
export async function exportStream(
  filters: GateFilters,
  view: ExportView,
  format: "csv" | "json",
  now = new Date()
): Promise<ReadableStream<Uint8Array>> {
  const ctx = await gateContext();
  const p = await period(ctx.fleet, filters, now);
  const matching = filtered(p.window, filters);
  const source: readonly (GateObs | GateBreakdownRow)[] =
    view === "observations" ? sortObservations(matching, "time", "asc") : breakdown(matching, view);
  const toRow = (item: GateObs | GateBreakdownRow) =>
    view === "observations" ? exportRow(item as GateObs) : exportBreakdownRow(item as GateBreakdownRow);
  const columns =
    view === "observations"
      ? [...OBSERVATION_COLUMNS]
      : source.length > 0
        ? Object.keys(toRow(source[0]))
        : ["label"];
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const parts: string[] = [];
      if (index === 0) parts.push(format === "json" ? "[" : `${columns.join(",")}\n`);
      const end = Math.min(source.length, index + EXPORT_BATCH);
      for (let i = index; i < end; i++) {
        const row = toRow(source[i]);
        parts.push(format === "json" ? `${i === 0 ? "" : ","}\n${JSON.stringify(row)}` : `${csvLine(row, columns)}\n`);
      }
      const done = end >= source.length;
      if (done && format === "json") parts.push(source.length === 0 ? "]\n" : "\n]\n");
      index = end;
      controller.enqueue(encoder.encode(parts.join("")));
      if (done) controller.close();
    },
  });
}
