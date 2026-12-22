"use client";

import { useState, useMemo } from "react";
import { CheckCircle2, XCircle, ShieldAlert, Database, Link2 } from "lucide-react";
import { approvalDecider, reviewGroups } from "@/lib/review";
import type { ApprovalRecord } from "@agent-workspace/store";
import type { LiveGovernanceOverview } from "@/lib/governance";

interface Props {
  initialOverview: LiveGovernanceOverview;
}

export function ApprovalTriageClient({ initialOverview }: Props) {
  const [overview, setOverview] = useState<LiveGovernanceOverview>(initialOverview);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleDecision(approvalId: string, status: "approved" | "denied") {
    setBusyId(approvalId);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/approvals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          approvalId,
          status,
          decisionNote: notes[approvalId] || undefined,
        }),
      });
      const data = (await res.json()) as { approval?: ApprovalRecord; error?: string };
      if (!res.ok || !data.approval) {
        throw new Error(data.error || "Decision failed");
      }

      setOverview((current) => ({
        ...current,
        approvals: {
          ...current.approvals,
          pending: current.approvals.pending - 1,
          [status]: current.approvals[status] + 1,
          items: current.approvals.items.map((item) =>
            item.id === approvalId ? (data.approval ?? item) : item
          ),
        },
      }));
      const refresh = await fetch("/api/governance");
      if (!refresh.ok) throw Error("Decision recorded. Reload to refresh the queue.");
      setOverview((await refresh.json()) as LiveGovernanceOverview);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to submit decision");
    } finally {
      setBusyId(null);
    }
  }

  const groups = useMemo(() => reviewGroups(overview.approvals.items), [overview]);
  const [selected, select] = useState<string | null | undefined>(undefined);
  const expanded = selected === undefined ? groups[0]?.key : selected;
  const resolvedApprovals = overview.approvals.items.filter((a) => a.status !== "pending");

  return (
    <div className="space-y-6">
      {/* Live SocietyStore Status Bar */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4">
          <div className="flex items-center gap-2 text-xs font-mono uppercase text-[var(--text-secondary)]">
            <Database size={14} /> Store Backend
          </div>
          <div className="mt-1 text-lg font-semibold text-[var(--text-primary)]">
            {overview.storeMode.mode === "live-store" ? "Live SocietyStore" : "Workspace Files"}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4">
          <div className="flex items-center gap-2 text-xs font-mono uppercase text-[var(--text-secondary)]">
            <ShieldAlert size={14} /> Pending decisions
          </div>
          <div className="mt-1 text-lg font-semibold text-[var(--text-primary)]">
            {overview.approvals.pending}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4">
          <div className="text-xs font-mono uppercase text-[var(--text-secondary)]">
            Agents (Active / Quarantined)
          </div>
          <div className="mt-1 text-lg font-semibold text-[var(--text-primary)]">
            {overview.agents.active} / {overview.agents.quarantined}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4">
          <div className="flex items-center gap-2 text-xs font-mono uppercase text-[var(--text-secondary)]">
            <Link2 size={14} /> EventLog Chain
          </div>
          <div className="mt-1 text-lg font-semibold text-[var(--text-primary)]">
            {overview.events.chainValid ? "Verified" : "Tampered"} ({overview.events.totalChecked})
          </div>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300"
        >
          {errorMsg}
        </div>
      )}

      {/* Pending decisions Approval Triage Queue */}
      <section className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-5 space-y-4">
        <h2 className="text-base font-semibold text-[var(--text-primary)]">
          {groups.length} review groups · {overview.approvals.pending} requests
        </h2>

        {groups.length === 0 ? (
          <p className="text-sm text-[var(--text-secondary)]">All requests have been reviewed.</p>
        ) : (
          <div className="space-y-4">
            {groups.map(({ key, first, requests }) => (
              <details
                key={key}
                open={expanded === key}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-4 [overflow-wrap:anywhere]"
              >
                <summary
                  onClick={(event) => {
                    event.preventDefault();
                    select(expanded === key ? null : key);
                  }}
                  className="cursor-pointer text-sm font-semibold"
                >
                  <span className="text-[var(--accent)]">{first.toolName}</span> · {requests.length}{" "}
                  {requests.length === 1 ? "request" : "requests"}
                  {expanded !== key && (
                    <span className="block truncate font-mono text-xs font-normal mt-1">
                      {JSON.stringify(first.toolArgs).slice(0, 90)}
                      {JSON.stringify(first.toolArgs).length > 90 ? "…" : ""}
                    </span>
                  )}
                  {first.irreversible && (
                    <strong className="ml-2 text-[var(--warning)]">Irreversible</strong>
                  )}
                  <span className="block text-xs font-normal text-[var(--text-secondary)] mt-1">
                    {first.reason} · {first.approver} {first.orgId && " · " + first.orgId}
                  </span>
                </summary>
                {expanded === key && (
                  <>
                    {" "}
                    <p className="mt-3 text-xs">
                      Capability · {first.capability}{" "}
                      {first.expiresAt && " · Expires " + first.expiresAt}
                    </p>
                    <pre className="my-3 rounded-md bg-[var(--surface-1)] p-3 text-xs font-mono whitespace-pre-wrap">
                      {JSON.stringify(first.toolArgs, null, 2)}
                    </pre>
                    {requests.map((item) => (
                      <div
                        key={item.id}
                        className="border-t border-[var(--border)] py-3 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="text-sm font-semibold">
                          {item.actorDid}
                          <div className="text-xs font-normal text-[var(--text-secondary)]">
                            {item.id} · {item.createdAt}
                          </div>
                        </div>
                        {approvalDecider(item) === null ? (
                          <p className="text-xs text-[var(--warning)]">
                            Not decidable here: routed only to the requesting agent, which cannot
                            decide its own request.
                          </p>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              aria-label={"Note for " + item.actorDid}
                              placeholder="Optional decision note..."
                              value={notes[item.id] ?? ""}
                              onChange={(e) =>
                                setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                              }
                              className="basis-full sm:flex-1 min-w-0 sm:min-w-[180px] rounded-md border border-[var(--border)] bg-[var(--surface-1)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
                            />
                            <button
                              type="button"
                              disabled={busyId !== null}
                              aria-label={"Approve " + item.actorDid}
                              onClick={() => handleDecision(item.id, "approved")}
                              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white"
                            >
                              <CheckCircle2 size={14} /> Approve
                            </button>
                            <button
                              type="button"
                              disabled={busyId !== null}
                              aria-label={"Deny " + item.actorDid}
                              onClick={() => handleDecision(item.id, "denied")}
                              className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 hover:bg-rose-500 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white"
                            >
                              <XCircle size={14} /> Deny
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </>
                )}{" "}
              </details>
            ))}
          </div>
        )}
      </section>

      {/* Resolved Decisions */}
      {resolvedApprovals.length > 0 && (
        <section className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-5 space-y-3">
          <h2 className="text-base font-semibold text-[var(--text-primary)]">
            Resolved Decisions ({resolvedApprovals.length})
          </h2>
          <div className="space-y-2">
            {resolvedApprovals.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-xs"
              >
                <div>
                  <span className="font-mono font-medium text-[var(--text-primary)]">
                    {item.toolName}
                  </span>{" "}
                  <span className="text-[var(--text-secondary)]">by {item.actorDid}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[var(--text-secondary)]">
                    {item.decisionBy ?? "operator"}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono uppercase ${
                      item.status === "approved" || item.status === "consumed"
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-rose-500/20 text-rose-300"
                    }`}
                  >
                    {item.status}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Recent Live EventLog Stream */}
      <section className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-5 space-y-3">
        <h2 className="text-base font-semibold text-[var(--text-primary)]">
          Live Governance EventLog ({overview.events.recent.length})
        </h2>
        {overview.events.recent.length === 0 ? (
          <p className="text-sm text-[var(--text-secondary)]">No governance events recorded yet.</p>
        ) : (
          <div className="space-y-1.5 max-h-80 overflow-y-auto">
            {overview.events.recent.map((ev) => (
              <div
                key={ev.seq}
                className="flex items-center justify-between gap-2 rounded border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-xs font-mono"
              >
                <span className="text-[var(--accent)]">
                  #{ev.seq} {ev.type}
                </span>
                <span className="text-[var(--text-secondary)] truncate">{ev.actorDid}</span>
                <span className="text-[var(--text-secondary)]">{ev.timestamp}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
