"use client";

import { useMemo, useState } from "react";
import { Check, Copy, RotateCcw } from "lucide-react";
import { parseWhatIf, whatIfQuery, type WhatIfChoice } from "@/lib/gate/filters";
import type { GateWhatIfData } from "@/lib/gate/service";
import { policyWithRules, type WhatIfRules } from "@/lib/gate/whatif";
import { RangePicker } from "./Controls";
import { LiveStatus } from "./GateOverview";
import { useGateFeed, useGateParams } from "./hooks";
import { buttonClass, classColor, ErrorNote, fmtDuration, fmtNum, Panel, Stat, WarningNote } from "./ui";

const GRANTS = [0, 15, 60];

const sameRules = (a: WhatIfRules, b: WhatIfRules) =>
  [...a.classKinds].sort().join() === [...b.classKinds].sort().join() &&
  [...a.classEffects].sort().join() === [...b.classEffects].sort().join();

function Toggle({ checked, onChange, label, detail }: { checked: boolean; onChange: (v: boolean) => void; label: string; detail?: string }) {
  return (
    <label className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-[var(--surface-2)] cursor-pointer text-sm">
      <span className="min-w-0">
        <span className="font-mono">{label}</span>
        {detail && <span className="ml-2 text-xs text-[var(--text-secondary)]">{detail}</span>}
      </span>
      <input type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 accent-[var(--warning)]" />
    </label>
  );
}

function Segmented<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="space-y-1">
      <div className="text-xs text-[var(--text-secondary)]">{label}</div>
      <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-0.5 text-xs">
        {options.map((o) => (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={value === o.value}
            onClick={() => onChange(o.value)}
            className={`rounded-md px-2.5 py-1 ${value === o.value ? "bg-[var(--accent-glow-strong)] text-[var(--accent)] font-medium" : "text-[var(--text-secondary)]"}`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function GateWhatIf({ initial }: { initial: GateWhatIfData }) {
  const { params, query, set } = useGateParams();
  const { data, error, loading, updatedAt } = useGateFeed("whatif", query, initial);
  const choice = parseWhatIf(params);
  const rules = choice.rules ?? data.policy.rules;
  const classes = Object.keys(data.catalog);
  const [copied, setCopied] = useState(false);

  const choose = (next: WhatIfChoice) => {
    const custom = next.rules && !sameRules(next.rules, data.policy.rules) ? next.rules : undefined;
    set({ rules: undefined, kinds: undefined, effects: undefined, grant: undefined, scope: undefined, ...whatIfQuery({ ...next, rules: custom }) });
  };
  const toggle = (list: "classKinds" | "classEffects", value: string, on: boolean) =>
    choose({
      ...choice,
      rules: { ...rules, [list]: on ? [...new Set([...rules[list], value])] : rules[list].filter((v) => v !== value) },
    });

  const snippet = useMemo(
    () => JSON.stringify(policyWithRules(data.policy.document, rules, data.catalog), null, 2) + "\n",
    [data.policy.document, rules, data.catalog]
  );
  const changed = !sameRules(rules, data.policy.rules);
  const r = data.result;
  const base = data.baseline;
  const headline = r.asksPerDay ?? r.askCalls;
  const was = base.asksPerDay ?? base.askCalls;
  const change = was > 0 ? Math.round(((headline - was) / was) * 100) : null;
  const mismatch = base.askCalls !== data.recorded.askCalls;
  const count = (key: string) => data.counts[key]?.calls ?? 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <RangePicker />
        <LiveStatus loading={loading} error={error} updatedAt={updatedAt} />
      </div>
      {error && <ErrorNote>Cannot recompute: {error}</ErrorNote>}
      {data.ledger.damaged && <ErrorNote>{data.ledger.damaged.message}</ErrorNote>}

      <section aria-labelledby="whatif-headline" aria-live="polite" className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-6 glow-line">
        <h2 id="whatif-headline" className="text-xs font-mono uppercase tracking-wider text-[var(--text-secondary)]">
          With these choices, on the {fmtNum(data.recorded.calls)} risky calls of this period
        </h2>
        <p className="mt-2 text-2xl sm:text-4xl font-semibold tracking-tight text-[var(--text-primary)]">
          It would ask you <span className="font-mono text-[var(--warning)]">{headline}</span>{" "}
          {r.asksPerDay === null ? `time${r.askCalls === 1 ? "" : "s"} in total` : "times per day"}
        </p>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          The current policy: {base.asksPerDay ?? base.askCalls} {base.asksPerDay === null ? "in total" : "per day"}
          {change !== null && change !== 0 && (
            <span className={change < 0 ? "text-[var(--success)]" : "text-[var(--danger)]"}>
              {" "}
              ({change > 0 ? "+" : ""}
              {change} %)
            </span>
          )}
          .{r.asksPerDay === null && " Less than one full day of data, so no rate per day."}
        </p>
        <div className="mt-4 grid grid-cols-2 lg:grid-cols-4 gap-2">
          <Stat label="Per risky part" value={r.askPartsPerDay ?? r.askParts} detail={r.askPartsPerDay === null ? "in total" : "per day"} />
          <Stat label="Median gap between asks" value={fmtDuration(r.medianGapMs)} />
          <Stat label="Longest gap" value={fmtDuration(r.longestGapMs)} />
          <Stat label="Covered by a grant" value={fmtNum(r.coveredByGrant)} detail="calls that did not ask again" />
        </div>
      </section>

      {(mismatch || data.policy.unmodeled.length > 0 || data.policy.hashes.length > 1 || data.policy.error) && (
        <WarningNote>
          {data.policy.error && <span className="block">{data.policy.error}.</span>}
          {mismatch && (
            <span className="block">
              The current policy recomputed gives {fmtNum(base.askCalls)} asks; the gate recorded {fmtNum(data.recorded.askCalls)}.
              The difference comes from a policy change during the period or from rules this panel does not model.
            </span>
          )}
          {data.policy.hashes.length > 1 && (
            <span className="block">The period was judged by {data.policy.hashes.length} versions of the policy.</span>
          )}
          {data.policy.unmodeled.length > 0 && (
            <span className="block">
              Not modeled here, kept as they are in the snippet: <span className="font-mono [overflow-wrap:anywhere]">{data.policy.unmodeled.join("; ")}</span>
            </span>
          )}
        </WarningNote>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-5">
        <Panel
          id="choices"
          className="xl:col-span-3"
          title="Which calls need you"
          description="A class switch covers every kind of that class with that effect. Counts are risky calls in this period."
          actions={
            (changed || choice.grant.minutes > 0) && (
              <button type="button" className={buttonClass} onClick={() => set({ rules: undefined, kinds: undefined, effects: undefined, grant: undefined, scope: undefined })}>
                <RotateCcw size={12} aria-hidden /> Back to the current policy
              </button>
            )
          }
        >
          <div className="space-y-4">
            {classes.map((cls) => (
              <fieldset key={cls} className="rounded-lg border border-[var(--border-subtle)] p-3">
                <legend className="px-1 text-sm font-semibold">
                  <span aria-hidden className="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style={{ background: classColor(cls, classes) }} />
                  {cls}
                </legend>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">
                  {(["write", "read"] as const).map((effect) => (
                    <Toggle
                      key={effect}
                      label={`every ${effect}`}
                      detail={`${fmtNum(count(`${cls}/${effect}`))} calls`}
                      checked={rules.classEffects.includes(`${cls}/${effect}`)}
                      onChange={(on) => toggle("classEffects", `${cls}/${effect}`, on)}
                    />
                  ))}
                </div>
                <div className="mt-1 border-t border-[var(--border-subtle)] pt-1 grid grid-cols-1 md:grid-cols-2 gap-x-4">
                  {data.catalog[cls].map((kind) => (
                    <Toggle
                      key={kind}
                      label={kind}
                      detail={`${fmtNum(count(`${cls}/${kind}`))} calls`}
                      checked={rules.classKinds.includes(`${cls}/${kind}`)}
                      onChange={(on) => toggle("classKinds", `${cls}/${kind}`, on)}
                    />
                  ))}
                </div>
              </fieldset>
            ))}
            <div className="flex flex-wrap gap-6 rounded-lg border border-[var(--border-subtle)] p-3">
              <Segmented
                label="After you approve, do not ask again for"
                value={choice.grant.minutes}
                options={GRANTS.map((m) => ({ value: m, label: m === 0 ? "Ask every time" : `${m} min` }))}
                onChange={(minutes) => choose({ ...choice, rules: choice.rules, grant: { ...choice.grant, minutes } })}
              />
              <Segmented
                label="for the same class, kind and target in"
                value={choice.grant.scope}
                options={[
                  { value: "session", label: "the same session" },
                  { value: "repo", label: "the same project" },
                ]}
                onChange={(scope) => choose({ ...choice, rules: choice.rules, grant: { ...choice.grant, scope } })}
              />
            </div>
          </div>
        </Panel>

        <div className="xl:col-span-2 space-y-5">
          <Panel id="by-class" title="Remaining asks by class">
            <ul className="space-y-2">
              {classes.map((cls) => {
                const n = r.byClass[cls] ?? 0;
                // On the scale of the current policy, so a reduction shows as a shorter bar
                const max = Math.max(1, ...Object.values(base.byClass), ...Object.values(r.byClass));
                return (
                  <li key={cls} className="text-xs">
                    <div className="flex justify-between">
                      <span className="font-mono">{cls}</span>
                      <span className="font-mono tabular-nums">
                        {fmtNum(n)} <span className="text-[var(--text-secondary)]">(now {fmtNum(base.byClass[cls] ?? 0)})</span>
                      </span>
                    </div>
                    <div className="mt-1 h-2 rounded-full bg-[var(--surface-3)]" aria-hidden>
                      <div className="h-2 rounded-full" style={{ width: `${(n / max) * 100}%`, background: classColor(cls, classes) }} />
                    </div>
                  </li>
                );
              })}
            </ul>
          </Panel>
          <Panel
            id="snippet"
            title="Policy to copy"
            description="Paste it into gate/policy.json yourself; this page never writes it. Everything else in the file is kept."
            actions={
              <button
                type="button"
                className={buttonClass}
                onClick={async () => {
                  await navigator.clipboard?.writeText(snippet);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />} {copied ? "Copied" : "Copy"}
              </button>
            }
          >
            {!changed && <p className="text-xs text-[var(--text-secondary)]">Unchanged from the current policy.</p>}
            <pre className="max-h-96 overflow-auto rounded-lg bg-[var(--surface-2)] p-3 text-[11px] font-mono text-[var(--text-primary)]" tabIndex={0} aria-label="Policy JSON">
              {snippet}
            </pre>
            {choice.grant.minutes > 0 && (
              <p className="text-xs text-[var(--text-secondary)]">
                The grant length is not part of the policy file: the gate only records in shadow mode. It shows what a
                grant would save once approvals are enforced.
              </p>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
