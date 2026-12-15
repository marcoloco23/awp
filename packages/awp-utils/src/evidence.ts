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

/** One subject per call. Supply externally verified outcomes, never fleet votes.
 * Each origin earns at most one observation per timestamp. Contradictions count as misses. */
export function learnSourceWeights(
  priors: Readonly<Record<string, number>>,
  reports: readonly EvidenceReport[],
  outcomes: readonly Omit<EvidenceReport, "origin">[],
  now: number
): Record<string, number> {
  const valid = (t: number) => Number.isSafeInteger(t) && t >= 0;
  if (!valid(now)) throw new RangeError("Invalid clock");
  const available = ({ observed, arrived, value }: Omit<EvidenceReport, "origin">) => {
    if (!valid(observed) || !valid(arrived) || observed > arrived || !value.trim())
      throw new TypeError("Invalid observation");
    return arrived <= now && observed < now;
  };
  const labels = new Map<number, string>();
  for (const outcome of outcomes.filter(available)) {
    const { observed, value } = outcome;
    if (labels.has(observed) && labels.get(observed) !== value) throw Error("Conflicting outcomes");
    labels.set(observed, value);
  }
  const seen = reports.filter(available);
  return Object.fromEntries(
    Object.entries(priors).map(([origin, prior]) => {
      if (!origin.trim() || !Number.isInteger(prior) || prior < 1 || prior > 5)
        throw new RangeError("Invalid source prior");
      const hits = new Map<number, boolean>();
      for (const r of seen)
        if (r.origin === origin && labels.has(r.observed))
          hits.set(
            r.observed,
            hits.get(r.observed) !== false && labels.get(r.observed) === r.value
          );
      // Two pseudo-observations. Map accuracy 50–100% onto weights 1–5.
      let mass = 2,
        correct = 2 * (0.5 + (prior - 1) / 8);
      for (const [t, hit] of [...hits].sort(([a], [b]) => a - b)) {
        const weight = 2 ** (-(now - t - 1) / 4);
        mass += weight;
        if (hit) correct += weight;
      }
      return [origin, Math.max(1, Math.round((8 * correct) / mass - 3))];
    })
  );
}
