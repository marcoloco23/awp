"use client";

import { useState } from "react";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { GateSeriesBucket } from "@/lib/gate/types";
import { classColor, fmtNum } from "./ui";

const axis = { fill: "var(--text-secondary)", fontSize: 11 };
const tooltipStyle = {
  contentStyle: { background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 10, fontSize: 12 },
  labelStyle: { color: "var(--text-primary)" },
  itemStyle: { color: "var(--text-primary)" },
};

const VERDICTS = [
  { key: "askCalls", label: "Would ask", color: "var(--warning)" },
  { key: "denyCalls", label: "Deny", color: "var(--danger)" },
  { key: "allowCalls", label: "Allow", color: "var(--gate-allow)" },
] as const;

/** `2026-12-21 14:00` → `21 Dec 14:00`, `2026-12-21` → `21 Dec` */
function short(bucket: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}:\d{2}))?$/.exec(bucket);
  if (!m) return bucket;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1];
  return `${Number(m[3])} ${month}${m[4] ? ` ${m[4]}` : ""}`;
}

/**
 * Risky calls per hour or day, stacked by class or by verdict, with the calls
 * that would have asked as a line. A table of the same numbers is one click away.
 */
export function ActivityChart({
  series,
  classes,
  granularity,
}: {
  series: GateSeriesBucket[];
  classes: string[];
  granularity: "hour" | "day";
}) {
  const [split, setSplit] = useState<"class" | "verdict">("class");
  const shown = classes.filter((c) => series.some((b) => (b.byClass[c] ?? 0) > 0));
  const data = series.map((b) => ({
    ...b,
    label: short(b.bucket),
    ...Object.fromEntries(shown.map((c) => [`class:${c}`, b.byClass[c] ?? 0])),
  }));
  const total = series.reduce((sum, b) => sum + b.calls, 0);
  const asks = series.reduce((sum, b) => sum + b.askCalls, 0);
  const busiest = series.reduce<GateSeriesBucket | null>((best, b) => (!best || b.calls > best.calls ? b : best), null);
  const summary = `Risky calls per ${granularity}: ${fmtNum(total)} in ${series.length} ${granularity}s, ${fmtNum(asks)} would have asked${
    busiest && busiest.calls > 0 ? `; busiest ${granularity} ${busiest.bucket} with ${busiest.calls}` : ""
  }.`;

  return (
    <div className="space-y-3">
      <div role="radiogroup" aria-label="Split the bars by" className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-0.5 text-xs">
        {(["class", "verdict"] as const).map((s) => (
          <button
            key={s}
            type="button"
            role="radio"
            aria-checked={split === s}
            onClick={() => setSplit(s)}
            className={`rounded-md px-2.5 py-1 ${split === s ? "bg-[var(--accent-glow-strong)] text-[var(--accent)] font-medium" : "text-[var(--text-secondary)]"}`}
          >
            By {s}
          </button>
        ))}
      </div>
      <div role="img" aria-label={summary} className="h-64">
        {total === 0 ? (
          <div className="h-full grid place-items-center text-sm text-[var(--text-secondary)]">
            No risky calls in this period.
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -12 }} barCategoryGap={granularity === "hour" ? 1 : "20%"}>
              <CartesianGrid vertical={false} stroke="var(--border-subtle)" />
              <XAxis dataKey="label" tick={axis} tickLine={false} axisLine={{ stroke: "var(--border)" }} minTickGap={24} />
              <YAxis tick={axis} tickLine={false} axisLine={false} allowDecimals={false} />
              <Tooltip {...tooltipStyle} cursor={{ fill: "var(--accent-glow)" }} />
              <Legend
                wrapperStyle={{ fontSize: 12 }}
                formatter={(value: string) => <span style={{ color: "var(--text-secondary)" }}>{value}</span>}
              />
              {split === "class"
                ? shown.map((c) => (
                    <Bar key={c} dataKey={`class:${c}`} name={c} stackId="calls" fill={classColor(c, classes)} stroke="var(--surface-1)" strokeWidth={1} isAnimationActive={false} />
                  ))
                : VERDICTS.map((v) => (
                    <Bar key={v.key} dataKey={v.key} name={v.label} stackId="calls" fill={v.color} stroke="var(--surface-1)" strokeWidth={1} isAnimationActive={false} />
                  ))}
              {split === "class" && (
                <Line dataKey="askCalls" name="Would ask" type="monotone" stroke="var(--text-primary)" strokeWidth={2} strokeDasharray="4 3" dot={false} isAnimationActive={false} />
              )}
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer text-[var(--accent)]">Show the numbers as a table</summary>
        <div className="mt-2 max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)]">
          <table className="w-full">
            <caption className="sr-only">Risky calls per {granularity}</caption>
            <thead className="bg-[var(--surface-2)] text-[var(--text-secondary)] sticky top-0">
              <tr>
                <th scope="col" className="px-3 py-1.5 text-left font-medium">{granularity === "hour" ? "Hour" : "Day"}</th>
                {shown.map((c) => (
                  <th key={c} scope="col" className="px-3 py-1.5 text-right font-medium">{c}</th>
                ))}
                <th scope="col" className="px-3 py-1.5 text-right font-medium">Calls</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">Would ask</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">Deny</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">Allow</th>
              </tr>
            </thead>
            <tbody className="font-mono tabular-nums">
              {series.map((b) => (
                <tr key={b.bucket} className="border-t border-[var(--border-subtle)]">
                  <th scope="row" className="px-3 py-1 text-left font-normal">{b.bucket}</th>
                  {shown.map((c) => (
                    <td key={c} className="px-3 py-1 text-right">{b.byClass[c] ?? 0}</td>
                  ))}
                  <td className="px-3 py-1 text-right">{b.calls}</td>
                  <td className="px-3 py-1 text-right">{b.askCalls}</td>
                  <td className="px-3 py-1 text-right">{b.denyCalls}</td>
                  <td className="px-3 py-1 text-right">{b.allowCalls}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

/** Tool calls that would have asked, per day: the trend of the headline */
export function AskTrend({ days }: { days: { day: string; askCalls: number; calls: number }[] }) {
  const summary = days.length
    ? `Would have asked per day: ${days.map((d) => `${d.day} ${d.askCalls}`).join(", ")}.`
    : "No days with risky calls in this period.";
  return (
    <div className="space-y-2">
      <div role="img" aria-label={summary} className="h-32">
        {days.length < 2 ? (
          <div className="h-full grid place-items-center text-xs text-[var(--text-secondary)] text-center px-4">
            {days.length === 0 ? "No data yet." : "A trend needs at least two days of data."}
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={days.map((d) => ({ ...d, label: short(d.day) }))} margin={{ top: 8, right: 8, bottom: 0, left: -12 }}>
              <CartesianGrid vertical={false} stroke="var(--border-subtle)" />
              <XAxis dataKey="label" tick={axis} tickLine={false} axisLine={{ stroke: "var(--border)" }} minTickGap={16} />
              <YAxis tick={axis} tickLine={false} axisLine={false} allowDecimals={false} />
              <Tooltip {...tooltipStyle} />
              <Line dataKey="askCalls" name="Would ask" type="monotone" stroke="var(--warning)" strokeWidth={2} dot={{ r: 3, fill: "var(--warning)", stroke: "var(--surface-1)", strokeWidth: 2 }} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer text-[var(--accent)]">Show as a table</summary>
        <table className="mt-2 w-full">
          <caption className="sr-only">Would have asked per day</caption>
          <thead className="text-[var(--text-secondary)]">
            <tr>
              <th scope="col" className="text-left font-medium">Day</th>
              <th scope="col" className="text-right font-medium">Would ask</th>
              <th scope="col" className="text-right font-medium">Risky calls</th>
            </tr>
          </thead>
          <tbody className="font-mono tabular-nums">
            {days.map((d) => (
              <tr key={d.day}>
                <th scope="row" className="text-left font-normal">{d.day}</th>
                <td className="text-right">{d.askCalls}</td>
                <td className="text-right">{d.calls}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
