"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Inbox, Keyboard, XCircle } from "lucide-react";
import { groupPending, type GateApprovalItem } from "@/lib/gate/queue";
import { Badge } from "@/components/ui/Badge";
import { GATE_POLL_MS } from "./hooks";
import { ErrorNote, fmtAge, fmtTimeUtc, Panel, Time } from "./ui";

export interface GateQueueProps {
  mode: string;
  initialItems: GateApprovalItem[];
  now: string;
}

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

/**
 * Pending gate approvals grouped by class, kind, target and project, decided
 * one request at a time through `/api/gate/approvals`. Keys: j/k move,
 * a approves (after a confirmation), d denies with a reason.
 */
export function GateQueue({ mode, initialItems, now: initialNow }: GateQueueProps) {
  const [items, setItems] = useState(initialItems);
  const [now, setNow] = useState(initialNow);
  const [selected, setSelected] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const reasonRefs = useRef(new Map<string, HTMLInputElement>());
  const confirmRef = useRef<HTMLButtonElement>(null);
  /** The row to focus after the next render: an id, or "current" for whichever is current then */
  const [focusRow, setFocusRow] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const res = await fetch("/api/gate/approvals", { cache: "no-store" });
    const body = (await res.json()) as { items?: GateApprovalItem[]; error?: string };
    if (!res.ok || !body.items) throw new Error(body.error || "Cannot load the queue");
    setItems(body.items);
    setNow(new Date().toISOString());
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const tick = async () => {
      if (!document.hidden) await refresh().then(() => setError(null), (err: Error) => setError(err.message));
      if (!stopped) timer = setTimeout(tick, GATE_POLL_MS);
    };
    timer = setTimeout(tick, GATE_POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [refresh]);

  const groups = useMemo(() => groupPending(items), [items]);
  const pending = useMemo(() => groups.flatMap((g) => g.requests), [groups]);
  const history = useMemo(
    () =>
      items
        .filter((i) => i.status !== "pending" || i.expired)
        .sort((a, b) => (b.decidedAt ?? b.expiresAt ?? b.createdAt).localeCompare(a.decidedAt ?? a.expiresAt ?? a.createdAt)),
    [items]
  );
  const current = pending.find((p) => p.id === selected) ?? pending[0] ?? null;
  useEffect(() => {
    if (focusRow === null) return;
    const id = focusRow === "current" ? current?.id : focusRow;
    setFocusRow(null);
    if (id) document.getElementById(`request-${id}`)?.focus();
  }, [focusRow, current]);

  // The confirmation takes focus on its primary button: Enter approves, Esc cancels
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  const cancelConfirm = useCallback(() => {
    setFocusRow(confirming);
    setConfirming(null);
  }, [confirming]);

  const decidable = (item: GateApprovalItem) => item.status === "pending" && !item.expired && item.decider !== null;

  const decide = useCallback(
    async (item: GateApprovalItem, status: "approved" | "denied") => {
      const reason = reasons[item.id]?.trim();
      if (status === "denied" && !reason) {
        setError("A denial needs a reason: type it in the reason field, then press Enter.");
        reasonRefs.current.get(item.id)?.focus();
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const res = await fetch("/api/gate/approvals", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ approvalId: item.id, status, reason }),
        });
        const body = (await res.json()) as { item?: GateApprovalItem; error?: string };
        const decided = body.item;
        if (!res.ok || !decided) throw new Error(body.error || "The decision was not recorded");
        setItems((list) => list.map((i) => (i.id === item.id ? decided : i)));
        setNotice(`${status === "approved" ? "Approved" : "Denied"} ${item.class ?? item.tool} ${item.target ?? ""}`.trim());
        const index = pending.findIndex((p) => p.id === item.id);
        setSelected(pending[index + 1]?.id ?? pending[index - 1]?.id ?? null);
        setFocusRow("current");
        await refresh().catch(() => undefined);
      } catch (err) {
        setError(err instanceof Error ? err.message : "The decision was not recorded");
        setFocusRow(item.id);
      } finally {
        setBusy(false);
        setConfirming(null);
      }
    },
    [pending, reasons, refresh]
  );

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (confirming) {
        if (event.key === "Escape") cancelConfirm();
        return;
      }
      if (isTyping(event.target) || !current) return;
      const index = pending.findIndex((p) => p.id === current.id);
      if (event.key === "j" || event.key === "k") {
        event.preventDefault();
        const next = pending[Math.min(pending.length - 1, Math.max(0, index + (event.key === "j" ? 1 : -1)))];
        if (next) {
          setSelected(next.id);
          setFocusRow(next.id);
          document.getElementById(`request-${next.id}`)?.scrollIntoView?.({ block: "nearest" });
        }
      } else if (event.key === "a" && decidable(current)) {
        event.preventDefault();
        setConfirming(current.id);
      } else if (event.key === "d" && decidable(current)) {
        event.preventDefault();
        reasonRefs.current.get(current.id)?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming, current, pending, cancelConfirm]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--text-secondary)]">
        <span className="inline-flex items-center gap-1.5">
          <Keyboard size={14} aria-hidden /> <kbd className="font-mono">j</kbd>/<kbd className="font-mono">k</kbd> move ·{" "}
          <kbd className="font-mono">a</kbd> approve · <kbd className="font-mono">d</kbd> deny with a reason
        </span>
        <span>
          Each decision covers one call, is final, and is recorded for the request&apos;s approver with the note
          &quot;via dashboard&quot;.
        </span>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      <p className="sr-only" aria-live="polite">
        {notice}
      </p>

      <Panel
        id="pending"
        title={`Waiting for you · ${pending.length}`}
        description={pending.length > 0 ? `${groups.length} group${groups.length === 1 ? "" : "s"} of identical class, kind, target and project.` : undefined}
      >
        {pending.length === 0 ? (
          <div className="flex flex-col items-center text-center py-10 gap-3">
            <div className="grid place-items-center w-12 h-12 rounded-2xl bg-[var(--surface-2)]">
              <Inbox size={22} className="text-[var(--text-secondary)]" aria-hidden />
            </div>
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">Nothing waits for you</h3>
            <p className="text-sm text-[var(--text-secondary)] max-w-md">
              {mode === "shadow"
                ? "The gate is in shadow mode: it records what it would have asked and never asks, so this queue stays empty. Once it enforces, calls that need you appear here, grouped by class, target and project."
                : "Every request has been decided."}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map((group) => (
              <div key={group.key} className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)]">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3 border-b border-[var(--border-subtle)]">
                  <span className="font-mono text-sm text-[var(--accent)]">
                    {group.first.class ?? group.first.capability}/{group.first.kind ?? group.first.tool}
                  </span>
                  <span className="font-mono text-sm text-[var(--text-primary)] [overflow-wrap:anywhere]">{group.first.target ?? "(no target)"}</span>
                  {group.first.repo && <span className="text-xs text-[var(--text-secondary)]">{group.first.repo}</span>}
                  {group.first.irreversible && <Badge variant="danger">irreversible</Badge>}
                  <span className="ml-auto text-xs text-[var(--text-secondary)]">
                    {group.requests.length} request{group.requests.length === 1 ? "" : "s"}
                  </span>
                </div>
                <ul>
                  {group.requests.map((item) => {
                    const isCurrent = current?.id === item.id;
                    return (
                      <li
                        key={item.id}
                        id={`request-${item.id}`}
                        tabIndex={isCurrent ? 0 : -1}
                        aria-current={isCurrent ? "true" : undefined}
                        aria-label={`${item.class ?? item.capability}/${item.kind ?? item.tool} ${item.target ?? "(no target)"}${item.repo ? `, ${item.repo}` : ""}, session ${item.sessionId ?? "?"}, waiting ${fmtAge(item.createdAt, now).replace(" ago", "")}${item.expired ? ", expired" : ""}`}
                        onClick={() => setSelected(item.id)}
                        onFocus={(e) => {
                          if (e.target === e.currentTarget) setSelected(item.id);
                        }}
                        className={`px-4 py-3 border-t border-[var(--border-subtle)] first:border-t-0 space-y-2 ${isCurrent ? "bg-[var(--accent-glow)] ring-1 ring-inset ring-[var(--accent)]" : ""}`}
                      >
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                          <span className="text-[var(--text-primary)]">
                            Session <span className="font-mono">{item.sessionId?.slice(0, 8) ?? "?"}</span>
                          </span>
                          <span className="text-[var(--text-secondary)]" title={fmtTimeUtc(item.createdAt)}>
                            waiting {fmtAge(item.createdAt, now).replace(" ago", "")}
                          </span>
                          {item.expired && <Badge variant="muted">expired</Badge>}
                          {item.digest && <span className="font-mono text-[var(--text-secondary)]">digest {item.digest.slice(0, 12)}</span>}
                        </div>
                        {item.summary && <div className="font-mono text-xs text-[var(--text-primary)] [overflow-wrap:anywhere]">{item.summary}</div>}
                        <div className="text-xs text-[var(--text-secondary)]">
                          {item.reason ?? "No reason given"} · approver {item.approver}
                        </div>
                        {item.decider === null ? (
                          <p className="text-xs text-[var(--warning)]">
                            Not decidable here: routed only to the requesting session, which cannot decide its own request.
                          </p>
                        ) : item.expired ? null : confirming === item.id ? (
                          <div role="alertdialog" aria-labelledby={`confirm-${item.id}`} className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--warning)]/40 bg-[var(--warning-dim)] px-3 py-2">
                            <span id={`confirm-${item.id}`} className="text-xs text-[var(--text-primary)]">
                              Approve this one call?
                            </span>
                            <button
                              ref={confirmRef}
                              type="button"
                              disabled={busy}
                              onClick={() => decide(item, "approved")}
                              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white"
                            >
                              <CheckCircle2 size={14} aria-hidden /> Yes, approve
                            </button>
                            <button type="button" onClick={cancelConfirm} className="rounded-md px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                              Cancel (Esc)
                            </button>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              ref={(el) => {
                                if (el) reasonRefs.current.set(item.id, el);
                                else reasonRefs.current.delete(item.id);
                              }}
                              type="text"
                              aria-label={`Reason for ${item.id}`}
                              placeholder="Reason (needed to deny; Enter denies)"
                              value={reasons[item.id] ?? ""}
                              onChange={(e) => setReasons((r) => ({ ...r, [item.id]: e.target.value }))}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  decide(item, "denied");
                                } else if (e.key === "Escape") (e.target as HTMLInputElement).blur();
                              }}
                              className="basis-full sm:flex-1 min-w-0 rounded-md border border-[var(--border)] bg-[var(--surface-1)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
                            />
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setConfirming(item.id)}
                              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white"
                            >
                              <CheckCircle2 size={14} aria-hidden /> Approve
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => decide(item, "denied")}
                              className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 hover:bg-rose-500 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white"
                            >
                              <XCircle size={14} aria-hidden /> Deny
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <Panel id="history" title={`Decided and expired · ${history.length}`}>
        {history.length === 0 ? (
          <p className="text-sm text-[var(--text-secondary)]">No decisions yet.</p>
        ) : (
          <ul className="space-y-1.5">
            {history.slice(0, 200).map((item) => (
              <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-[var(--surface-2)] px-3 py-2 text-xs">
                <Badge variant={item.status === "approved" || item.status === "consumed" ? "success" : item.status === "denied" ? "danger" : "muted"}>
                  {item.expired ? "expired" : item.status}
                </Badge>
                <span className="font-mono">
                  {item.class ?? item.capability}/{item.kind ?? item.tool}
                </span>
                <span className="font-mono [overflow-wrap:anywhere]">{item.target}</span>
                {item.repo && <span className="text-[var(--text-secondary)]">{item.repo}</span>}
                {item.decisionNote && <span className="text-[var(--text-secondary)]">“{item.decisionNote}”</span>}
                <span className="ml-auto text-[var(--text-secondary)]">
                  {item.decisionBy ? `${item.decisionBy}${item.decidedVia ? ` via ${item.decidedVia}` : ""} · ` : ""}
                  <Time at={item.decidedAt ?? item.expiresAt ?? item.createdAt} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
