"use client";

import { useState } from "react";
import { CheckCircle2, XCircle, ShieldAlert, Database, Link2 } from "lucide-react";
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
          decisionBy: "user:dashboard-operator",
          decisionNote: notes[approvalId] || undefined,
        }),
      });
      const data = (await res.json()) as { approval?: ApprovalRecord; error?: string };
      if (!res.ok || !data.approval) {
        throw new Error(data.error || "Decision failed");
      }

      const refresh = await fetch("/api/governance");
      if (refresh.ok) {
        setOverview((await refresh.json()) as LiveGovernanceOverview);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to submit decision");
    } finally {
      setBusyId(null);
    }
  }

  const pendingApprovals = overview.approvals.items.filter((a) => a.status === "pending");
  const resolvedApprovals = overview.approvals.items.filter((a) => a.status !== "pending");

  return (
    <div className="space-y-6">
      {/* Live SocietyStore Status Bar */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4">
          <div className="flex items-center gap-2 text-xs font-mono uppercase text-[var(--text-muted)]">
            <Database size={14} /> Store Backend
          </div>
          <div className="mt-1 text-lg font-semibold text-[var(--text-primary)]">
            {overview.storeMode.mode === "live-store" ? "Live SocietyStore" : "Workspace Files"}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4">
          <div className="flex items-center gap-2 text-xs font-mono uppercase text-[var(--text-muted)]">
            <ShieldAlert size={14} /> Pending HitL
          </div>
          <div className="mt-1 text-lg font-semibold text-[var(--text-primary)]">
            {overview.approvals.pending}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4">
          <div className="text-xs font-mono uppercase text-[var(--text-muted)]">
            Agents (Active / Quarantined)
          </div>
          <div className="mt-1 text-lg font-semibold text-[var(--text-primary)]">
            {overview.agents.active} / {overview.agents.quarantined}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-4">
          <div className="flex items-center gap-2 text-xs font-mono uppercase text-[var(--text-muted)]">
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

      {/* Pending HitL Approval Triage Queue */}
      <section className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-5 space-y-4">
        <h2 className="text-base font-semibold text-[var(--text-primary)]">
          Pending HitL Approval Triage ({pendingApprovals.length})
        </h2>

        {pendingApprovals.length === 0 ? (
          <p className="text-sm text-[var(--text-secondary)]">
            No pending high-blast-radius actions awaiting human approval.
          </p>
        ) : (
          <div className="space-y-4">
            {pendingApprovals.map((item) => (
              <div
                key={item.id}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold text-[var(--text-primary)]">
                      {item.toolName}{" "}
                      <span className="font-mono text-xs text-[var(--text-muted)]">
                        ({item.capability})
                      </span>
                    </div>
                    <div className="text-xs font-mono text-[var(--text-muted)]">
                      Actor: {item.actorDid} · Approver: {item.approver}
                    </div>
                  </div>
                  <span className="rounded-full px-2.5 py-0.5 text-xs font-mono uppercase bg-amber-500/20 text-amber-300">
                    {item.irreversible ? "Irreversible" : "High Blast Radius"}
                  </span>
                </div>

                <p className="text-sm text-[var(--text-secondary)]">{item.reason}</p>

                <pre className="rounded-md bg-[var(--surface-1)] p-3 text-xs font-mono overflow-x-auto text-[var(--text-secondary)]">
                  {JSON.stringify(item.toolArgs, null, 2)}
                </pre>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    placeholder="Optional decision note..."
                    value={notes[item.id] ?? ""}
                    onChange={(e) => setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                    className="flex-1 min-w-[200px] rounded-md border border-[var(--border)] bg-[var(--surface-1)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
                  />
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => handleDecision(item.id, "approved")}
                    className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white"
                  >
                    <CheckCircle2 size={14} /> Approve
                  </button>
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => handleDecision(item.id, "denied")}
                    className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 hover:bg-rose-500 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white"
                  >
                    <XCircle size={14} /> Deny
                  </button>
                </div>
              </div>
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
                  <span className="text-[var(--text-muted)]">by {item.actorDid}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[var(--text-muted)]">
                    {item.decisionBy ?? "operator"}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono uppercase ${
                      item.status === "approved"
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
          <p className="text-sm text-[var(--text-secondary)]">
            No governance events recorded yet.
          </p>
        ) : (
          <div className="space-y-1.5 max-h-80 overflow-y-auto">
            {overview.events.recent.map((ev) => (
              <div
                key={ev.seq}
                className="flex items-center justify-between gap-2 rounded border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-xs font-mono"
              >
                <span className="text-[var(--accent)]">#{ev.seq} {ev.type}</span>
                <span className="text-[var(--text-secondary)] truncate">{ev.actorDid}</span>
                <span className="text-[var(--text-muted)]">{ev.timestamp}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
