/**
 * "What if": how often a blocking gate would ask under other policy choices,
 * recomputed on the recorded observations. Pure, and safe for the browser.
 *
 * The rules are the two kinds the fleet policy uses
 * (`approvals.highBlastRadiusArgRules` with `toolName: "*"`): a `classKind`
 * rule asks for every part of that class and kind, a `classEffect` rule for
 * every part of that class with that effect. The policy engine matches each
 * rule by equality, so a part asks when any rule matches it. A recorded `deny`
 * stays a deny: it is not an ask.
 *
 * A scoped grant models enforce mode's "approve for N minutes": once a call is
 * asked about and approved, later parts with the same class, kind and target
 * in the same session (or the same project) do not ask again until the grant
 * runs out. A grant starts when it is given and is not extended by use.
 */

import type { GateObs } from "./types";

export interface WhatIfRules {
  /** `<class>/<kind>` values that need a person */
  classKinds: string[];
  /** `<class>/<effect>` values that need a person */
  classEffects: string[];
}

export interface WhatIfGrant {
  /** 0: every call asks */
  minutes: number;
  scope: "session" | "repo";
}

export type WhatIfObs = Pick<
  GateObs,
  "t" | "sessionId" | "project" | "call" | "class" | "kind" | "effect" | "target" | "verdict"
>;

export interface WhatIfResult {
  askCalls: number;
  askParts: number;
  asksPerDay: number | null;
  askPartsPerDay: number | null;
  /** Calls that would have asked without the grant and did not because of it */
  coveredByGrant: number;
  /** Gaps between consecutive asks, in ms; null with fewer than two asks */
  medianGapMs: number | null;
  longestGapMs: number | null;
  /** Asks per class (a call counts in each class it asks for) */
  byClass: Record<string, number>;
  /** Asks per `<class>/<kind>` */
  byClassKind: Record<string, number>;
}

/** Whether a part needs a person under the rules */
export function partAsks(o: Pick<WhatIfObs, "class" | "kind" | "effect" | "verdict">, rules: WhatIfRules): boolean {
  if (o.verdict === "deny") return false;
  return (
    rules.classKinds.includes(`${o.class}/${o.kind}`) ||
    rules.classEffects.includes(`${o.class}/${o.effect}`)
  );
}

/**
 * Recompute the asks of the observations (one period, in log order) under
 * `rules` and `grant`. `days` is the length of the period as the report counts
 * it (`periodDays`), so the rate compares with the report's.
 */
export function whatIf(
  observations: readonly WhatIfObs[],
  rules: WhatIfRules,
  grant: WhatIfGrant,
  days: number
): WhatIfResult {
  const kinds = new Set(rules.classKinds);
  const effects = new Set(rules.classEffects);
  const asks = (o: WhatIfObs) =>
    o.verdict !== "deny" && (kinds.has(`${o.class}/${o.kind}`) || effects.has(`${o.class}/${o.effect}`));

  // Calls in time order; the parts of a call share its time
  const calls = new Map<string, { t: number; order: number; parts: WhatIfObs[] }>();
  observations.forEach((o, order) => {
    const call = calls.get(o.call);
    if (call) {
      call.parts.push(o);
      call.t = Math.min(call.t, o.t);
    } else calls.set(o.call, { t: o.t, order, parts: [o] });
  });
  const ordered = [...calls.values()].sort((a, b) => a.t - b.t || a.order - b.order);

  const grantMs = Math.max(0, grant.minutes) * 60_000;
  const grants = new Map<string, number>();
  const askTimes: number[] = [];
  const byClass: Record<string, number> = {};
  const byClassKind: Record<string, number> = {};
  let askParts = 0;
  let coveredByGrant = 0;
  for (const call of ordered) {
    const asking = call.parts.filter(asks);
    if (asking.length === 0) continue;
    const keyOf = (o: WhatIfObs) =>
      `${grant.scope === "session" ? o.sessionId : o.project}\u0000${o.class}\u0000${o.kind}\u0000${o.target ?? ""}`;
    const open = grantMs > 0 ? asking.filter((o) => (grants.get(keyOf(o)) ?? -Infinity) < o.t) : asking;
    if (open.length === 0) {
      coveredByGrant++;
      continue;
    }
    askTimes.push(call.t);
    askParts += open.length;
    for (const cls of new Set(open.map((o) => o.class))) byClass[cls] = (byClass[cls] ?? 0) + 1;
    for (const ck of new Set(open.map((o) => `${o.class}/${o.kind}`)))
      byClassKind[ck] = (byClassKind[ck] ?? 0) + 1;
    // Approving the call approves each of its parts that asks
    if (grantMs > 0) for (const o of asking) grants.set(keyOf(o), call.t + grantMs);
  }

  const gaps = askTimes.slice(1).map((t, i) => t - askTimes[i]).sort((a, b) => a - b);
  const median =
    gaps.length === 0
      ? null
      : gaps.length % 2 === 1
        ? gaps[(gaps.length - 1) / 2]
        : (gaps[gaps.length / 2 - 1] + gaps[gaps.length / 2]) / 2;
  const rate = (n: number) => (days >= 1 ? Math.round((n / days) * 10) / 10 : null);
  return {
    askCalls: askTimes.length,
    askParts,
    asksPerDay: rate(askTimes.length),
    askPartsPerDay: rate(askParts),
    coveredByGrant,
    medianGapMs: median,
    longestGapMs: gaps.length === 0 ? null : gaps[gaps.length - 1],
    byClass,
    byClassKind,
  };
}

/** A rule of `approvals.highBlastRadiusArgRules` */
export interface ArgRule {
  toolName: string;
  argPath: string;
  match?: unknown;
  reason?: string;
  [key: string]: unknown;
}

const isGateRule = (rule: unknown): rule is ArgRule =>
  rule !== null &&
  typeof rule === "object" &&
  (rule as ArgRule).toolName === "*" &&
  ((rule as ArgRule).argPath === "classKind" || (rule as ArgRule).argPath === "classEffect") &&
  typeof (rule as ArgRule).match === "string";

/**
 * The rules of a policy document that this panel models, and a description of
 * each part of the policy it does not model (those can change verdicts the
 * panel cannot recompute).
 */
export function rulesFromPolicy(policy: Record<string, unknown> | null): {
  rules: WhatIfRules;
  unmodeled: string[];
} {
  const rules: WhatIfRules = { classKinds: [], classEffects: [] };
  const unmodeled: string[] = [];
  const approvals = (policy?.approvals ?? {}) as Record<string, unknown>;
  for (const rule of Array.isArray(approvals.highBlastRadiusArgRules) ? approvals.highBlastRadiusArgRules : []) {
    if (isGateRule(rule)) {
      (rule.argPath === "classKind" ? rules.classKinds : rules.classEffects).push(rule.match as string);
    } else unmodeled.push(`approvals.highBlastRadiusArgRules: ${JSON.stringify(rule)}`);
  }
  for (const key of ["requireApprovalForCapabilities", "highBlastRadiusTools"]) {
    const list = approvals[key];
    if (Array.isArray(list) && list.length > 0) unmodeled.push(`approvals.${key}: ${JSON.stringify(list)}`);
  }
  if (approvals.escalationThreshold !== undefined && typeof approvals.escalationThreshold !== "number")
    unmodeled.push("approvals.escalationThreshold");
  return { rules, unmodeled };
}

/**
 * The policy document with the panel's rules: every modeled rule of the
 * current policy is replaced, everything else is kept as it is. Reasons of
 * rules that stay are kept. `catalog` gives the order of classes and kinds.
 */
export function policyWithRules(
  policy: Record<string, unknown> | null,
  rules: WhatIfRules,
  catalog: Record<string, readonly string[]>
): Record<string, unknown> {
  const base = policy ?? {};
  const approvals = (base.approvals ?? {}) as Record<string, unknown>;
  const existing = Array.isArray(approvals.highBlastRadiusArgRules) ? approvals.highBlastRadiusArgRules : [];
  const reasons = new Map<string, string>();
  for (const rule of existing)
    if (isGateRule(rule) && typeof rule.reason === "string") reasons.set(`${rule.argPath}:${rule.match}`, rule.reason);
  const ordered: ArgRule[] = [];
  const push = (argPath: string, match: string, fallback: string) =>
    ordered.push({ toolName: "*", argPath, match, reason: reasons.get(`${argPath}:${match}`) ?? fallback });
  const known = new Set<string>();
  for (const [cls, kinds] of Object.entries(catalog)) {
    for (const kind of kinds) {
      known.add(`classKind:${cls}/${kind}`);
      if (rules.classKinds.includes(`${cls}/${kind}`)) push("classKind", `${cls}/${kind}`, `Approval for ${cls}/${kind}`);
    }
    for (const effect of ["write", "read"]) {
      known.add(`classEffect:${cls}/${effect}`);
      if (rules.classEffects.includes(`${cls}/${effect}`))
        push("classEffect", `${cls}/${effect}`, `Approval for ${cls} ${effect}s`);
    }
  }
  // Rules for classes or kinds the catalog does not list are kept as chosen
  for (const ck of rules.classKinds) if (!known.has(`classKind:${ck}`)) push("classKind", ck, `Approval for ${ck}`);
  for (const ce of rules.classEffects) if (!known.has(`classEffect:${ce}`)) push("classEffect", ce, `Approval for ${ce}`);
  return {
    ...base,
    approvals: {
      ...approvals,
      highBlastRadiusArgRules: [...existing.filter((r) => !isGateRule(r)), ...ordered],
    },
  };
}
