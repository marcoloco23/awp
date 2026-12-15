/** One categorical observation. Relays must retain the verified original source. */
export interface EvidenceReport {
  origin: string;
  observed: number;
  arrived: number;
  value: string;
}
export interface EvidenceOptions {
  now: number;
  maxAge: number;
  minOrigins?: number;
  minMargin?: number;
  /** Trusted caller-supplied integer weights. Unlisted origins weigh one. */
  weights?: Readonly<Record<string, number>>;
}

/** Aggregate one subject at one point in time. All clocks use the same integer unit.
 * Conflicting values at the newest timestamp disqualify that origin. */
export function aggregateEvidence(reports: readonly EvidenceReport[], options: EvidenceOptions) {
  const { now, maxAge, minOrigins = 1, minMargin = 0, weights = {} } = options;
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (![now, maxAge, minOrigins, minMargin].every(valid) || minOrigins < 1)
    throw new RangeError("Invalid evidence limits");
  const latest = new Map<string, { time: number; values: Set<string> }>();
  let unavailable = 0,
    expired = 0;
  for (const { origin, value, observed, arrived } of reports) {
    if (
      !valid(observed) ||
      !valid(arrived) ||
      observed > arrived ||
      typeof origin !== "string" ||
      !origin.trim() ||
      typeof value !== "string" ||
      !value.trim()
    )
      throw new TypeError("Invalid evidence report");
    if (arrived > now) {
      unavailable++;
      continue;
    }
    if (now - observed > maxAge) {
      expired++;
      continue;
    }
    const previous = latest.get(origin);
    if (!previous || observed > previous.time)
      latest.set(origin, { time: observed, values: new Set([value]) });
    else if (observed === previous.time) previous.values.add(value);
  }
  const origins: string[] = [],
    conflicts: string[] = [];
  const totals = new Map<string, number>();
  for (const origin of [...latest.keys()].sort()) {
    const entry = latest.get(origin);
    if (!entry || entry.values.size !== 1) {
      conflicts.push(origin);
      continue;
    }
    const [value] = entry.values;
    const weight = Object.hasOwn(weights, origin) ? weights[origin] : 1;
    const total = (totals.get(value) ?? 0) + weight;
    if (!valid(weight) || weight < 1 || !valid(total))
      throw new RangeError("Invalid evidence weight");
    totals.set(value, total);
    origins.push(origin);
  }
  const scores = Array.from(totals, ([value, weight]) => ({ value, weight })).sort(
    (a, b) => b.weight - a.weight || (a.value < b.value ? -1 : 1)
  );
  const margin = (scores[0]?.weight ?? 0) - (scores[1]?.weight ?? 0);
  const reason =
    origins.length < minOrigins
      ? "quorum"
      : margin === 0
        ? "tie"
        : margin < minMargin
          ? "margin"
          : "winner";
  return {
    decision: reason === "winner" ? scores[0].value : null,
    reason,
    margin,
    scores,
    origins,
    conflicts,
    expired,
    unavailable,
  };
}
