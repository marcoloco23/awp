/**
 * Small building blocks and formatters of the Gate section. Times are rendered
 * with `<Time>`: in UTC on the server and while the page hydrates, so both
 * renders agree whatever their time zones, then in the browser's local time.
 */

import { useSyncExternalStore, type ReactNode } from "react";
import { Badge } from "@/components/ui/Badge";

export function Panel({
  title,
  description,
  actions,
  children,
  className = "",
  id,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  const headingId = id ? `${id}-title` : undefined;
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className={`rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-5 space-y-4 min-w-0 ${className}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={headingId} className="text-base font-semibold text-[var(--text-primary)]">
            {title}
          </h2>
          {description && <p className="text-xs text-[var(--text-secondary)] mt-0.5">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function Stat({
  label,
  value,
  detail,
  tone = "default",
}: {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  tone?: "default" | "warning" | "danger" | "success";
}) {
  const color =
    tone === "warning"
      ? "text-[var(--warning)]"
      : tone === "danger"
        ? "text-[var(--danger)]"
        : tone === "success"
          ? "text-[var(--success)]"
          : "text-[var(--text-primary)]";
  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-3 py-2.5 min-w-0">
      <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--text-secondary)]">{label}</div>
      <div className={`mt-0.5 text-lg font-semibold tabular-nums font-mono ${color}`}>{value}</div>
      {detail && <div className="text-xs text-[var(--text-secondary)] mt-0.5 [overflow-wrap:anywhere]">{detail}</div>}
    </div>
  );
}

const VERDICT_LABEL: Record<string, string> = {
  require_approval: "would ask",
  allow: "allow",
  deny: "deny",
};

export function VerdictBadge({ verdict }: { verdict: string }) {
  const variant = verdict === "require_approval" ? "warning" : verdict === "deny" ? "danger" : verdict === "allow" ? "success" : "muted";
  return (
    <span className="whitespace-nowrap">
      <Badge variant={variant}>{VERDICT_LABEL[verdict] ?? verdict}</Badge>
    </span>
  );
}

export const verdictLabel = (verdict: string) => VERDICT_LABEL[verdict] ?? verdict;

const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM-DD HH:mm` in local time */
export function fmtTime(iso: string | number | null | undefined): string {
  if (iso === null || iso === undefined || iso === "") return "—";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return String(iso);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** `YYYY-MM-DD HH:mm UTC` */
export function fmtTimeUtc(iso: string | number | null | undefined): string {
  if (iso === null || iso === undefined || iso === "") return "—";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return String(iso);
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const noSubscription = () => () => undefined;

/** False on the server and during hydration, true once the page runs in the browser */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscription,
    () => true,
    () => false
  );
}

/** A time: UTC until the page has hydrated, then the browser's local time */
export function Time({ at }: { at: string | number | null | undefined }) {
  const hydrated = useHydrated();
  if (at === null || at === undefined || at === "") return <>—</>;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return <>{String(at)}</>;
  return (
    <time dateTime={date.toISOString()} title={fmtTimeUtc(at)}>
      {hydrated ? fmtTime(at) : fmtTimeUtc(at)}
    </time>
  );
}

/** A duration in words: `45 s`, `12 min`, `3.5 h`, `2.1 days` */
export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const s = Math.abs(ms) / 1000;
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min`;
  if (s < 36 * 3600) return `${Math.round((s / 3600) * 10) / 10} h`;
  return `${Math.round((s / 86400) * 10) / 10} days`;
}

/** How long ago, relative to `now` (both ISO or ms) */
export function fmtAge(iso: string | null | undefined, now: string | number): string {
  if (!iso) return "—";
  return `${fmtDuration(new Date(now).getTime() - new Date(iso).getTime())} ago`;
}

export function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 / 102.4) / 10} MB`;
  return `${Math.round(bytes / 1024 ** 2 / 102.4) / 10} GB`;
}

export function fmtNum(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return n.toLocaleString("en-US");
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-dim)] px-4 py-3 text-sm text-[var(--danger)] [overflow-wrap:anywhere]">
      {children}
    </div>
  );
}

export function WarningNote({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-lg border border-[var(--warning)]/40 bg-[var(--warning-dim)] px-4 py-3 text-sm text-[var(--text-primary)]">
      {children}
    </div>
  );
}

/** Class colours: the three validated categorical slots (see globals.css `--gate-*`) */
export function classColor(cls: string, order: readonly string[]): string {
  const i = order.indexOf(cls);
  return i >= 0 && i < 3 ? `var(--gate-c${i + 1})` : "var(--gate-other)";
}

export const buttonClass =
  "inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-50";
