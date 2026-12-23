/**
 * The Gate section's filters and time range, to and from the URL. Pure and
 * safe for the browser: every view of the section reads its state from the
 * query string, so a filtered view can be bookmarked and shared locally.
 */

import type { GateFilters, GateObs, GateRangeKey } from "./types";

const RANGES: Record<Exclude<GateRangeKey, "custom" | "all">, number> = {
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

export const RANGE_LABELS: Record<GateRangeKey, string> = {
  "24h": "24 h",
  "7d": "7 days",
  "30d": "30 days",
  custom: "Custom",
  all: "All time",
};

/** The filter keys that narrow observations, in display order */
export const FILTER_KEYS = ["class", "kind", "effect", "verdict", "repo", "session", "q"] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];

type Params = { get(name: string): string | null };

const clean = (value: string | null | undefined): string | undefined => {
  const v = value?.trim();
  return v ? v.slice(0, 200) : undefined;
};

/** Read the filters from a query string (`URLSearchParams` or Next's `searchParams`) */
export function parseFilters(params: Params | Record<string, string | string[] | undefined>): GateFilters {
  const get = (name: string): string | null => {
    if (typeof (params as Params).get === "function") return (params as Params).get(name);
    const v = (params as Record<string, string | string[] | undefined>)[name];
    return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
  };
  const range = get("range");
  const filters: GateFilters = {
    range: range === "24h" || range === "30d" || range === "custom" || range === "all" ? range : "7d",
  };
  if (filters.range === "custom") {
    filters.from = clean(get("from"));
    filters.to = clean(get("to"));
  }
  for (const key of FILTER_KEYS) {
    const value = clean(get(key));
    if (value) filters[key] = value;
  }
  return filters;
}

/** The query string of filters (without the leading `?`); defaults are left out */
export function filtersQuery(filters: GateFilters, extra: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams();
  if (filters.range !== "7d") params.set("range", filters.range);
  if (filters.range === "custom") {
    if (filters.from) params.set("from", filters.from);
    if (filters.to) params.set("to", filters.to);
  }
  for (const key of FILTER_KEYS) if (filters[key]) params.set(key, filters[key] as string);
  for (const [key, value] of Object.entries(extra)) if (value) params.set(key, value);
  return params.toString();
}

/** A date or date-time from the URL, in local time; a bare date is the start (or end) of that day */
function localTime(value: string | undefined, endOfDay: boolean): number | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(value);
  if (m) {
    const [, y, mo, d, h, mi] = m;
    const at = new Date(Number(y), Number(mo) - 1, Number(d), h ? Number(h) : 0, mi ? Number(mi) : 0);
    if (!h && endOfDay) at.setHours(23, 59, 59, 999);
    return Number.isNaN(at.getTime()) ? null : at.getTime();
  }
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}

/**
 * The period of the filters at time `now`: `since` and `until`. A custom range
 * without a valid start falls back to seven days before its end; an end in the
 * future is now.
 */
export function resolveRange(filters: GateFilters, now: Date): { since: Date; until: Date } {
  if (filters.range === "all") return { since: new Date(0), until: now };
  if (filters.range !== "custom") return { since: new Date(now.getTime() - RANGES[filters.range]), until: now };
  const until = Math.min(localTime(filters.to, true) ?? now.getTime(), now.getTime());
  let since = localTime(filters.from, false) ?? until - RANGES["7d"];
  if (since > until) since = until - RANGES["24h"];
  return { since: new Date(since), until: new Date(until) };
}

/** Whether an observation passes the filters (the time range is applied separately) */
export function matchesFilters(o: GateObs, f: GateFilters, q = f.q?.toLowerCase()): boolean {
  return (
    (!f.class || o.class === f.class) &&
    (!f.kind || o.kind === f.kind) &&
    (!f.effect || o.effect === f.effect) &&
    (!f.verdict || o.verdict === f.verdict) &&
    (!f.repo || o.project === f.repo) &&
    (!f.session || o.sessionId === f.session) &&
    (!q || (o.target ?? "").toLowerCase().includes(q) || o.summary.toLowerCase().includes(q))
  );
}

/** Whether any filter other than the range is set */
export function hasFilters(f: GateFilters): boolean {
  return FILTER_KEYS.some((key) => Boolean(f[key]));
}

/** The what-if panel's choices in the URL */
export interface WhatIfChoice {
  /** Undefined: the rules of the current policy */
  rules?: { classKinds: string[]; classEffects: string[] };
  grant: { minutes: number; scope: "session" | "repo" };
}

const list = (value: string | null): string[] =>
  (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => /^[\w.-]+\/[\w.-]+$/.test(v))
    .slice(0, 200);

export function parseWhatIf(params: Params): WhatIfChoice {
  const minutes = Number(params.get("grant"));
  return {
    rules:
      params.get("rules") === "custom"
        ? { classKinds: list(params.get("kinds")), classEffects: list(params.get("effects")) }
        : undefined,
    grant: {
      minutes: Number.isFinite(minutes) && minutes > 0 ? Math.min(Math.round(minutes), 24 * 60) : 0,
      scope: params.get("scope") === "repo" ? "repo" : "session",
    },
  };
}

export function whatIfQuery(choice: WhatIfChoice): Record<string, string | undefined> {
  return {
    rules: choice.rules ? "custom" : undefined,
    kinds: choice.rules?.classKinds.join(",") || undefined,
    effects: choice.rules?.classEffects.join(",") || undefined,
    grant: choice.grant.minutes > 0 ? String(choice.grant.minutes) : undefined,
    scope: choice.grant.scope === "repo" ? "repo" : undefined,
  };
}
