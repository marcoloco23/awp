"use client";

import type { RefObject } from "react";
import { AlertTriangle, CheckCircle2, KeyRound, Undo2, XCircle } from "lucide-react";
import type { GateApprovalItem } from "@/lib/gate/queue";
import { Time } from "./ui";

/** What a signed confirmation does */
export type SignedAction = "approve" | "deny" | "lift" | "revoke";
export type GrantScopeChoice = "once" | "session" | "repo";

/**
 * The whole call of a gate request, as the person who decides has to read it:
 * the part the gate recognised, then everything the approval lets run.
 */
export function CallDetails({ item }: { item: GateApprovalItem }) {
  const call = item.call;
  if (!call) return null;
  const classified =
    call.parts && call.parts.length > 1 ? call.parts.map((p) => p.summary).join("; ") : (item.summary ?? "");
  const where = [item.repo ?? call.projectDir, call.gitBranch].filter(Boolean).join("@");
  return (
    <div className="space-y-1.5 text-xs">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-[var(--text-secondary)]">classified</dt>
        <dd className="font-mono text-[var(--accent)] [overflow-wrap:anywhere]">{classified}</dd>
        <dt className="text-[var(--text-secondary)]">whole call</dt>
        <dd className="font-mono text-[var(--text-primary)] whitespace-pre-wrap [overflow-wrap:anywhere]">
          {call.fullSummary}
          {call.fullCut > 0
            ? ` … +${call.fullCut} more characters not shown (digest ${(item.digest ?? "").slice(0, 12)})`
            : ""}
        </dd>
      </dl>
      {call.otherParts > 0 && (
        <p className="flex items-start gap-1.5 text-[var(--warning)]">
          <AlertTriangle size={14} className="mt-px shrink-0" aria-hidden />
          {`The line runs ${call.otherParts} more command${call.otherParts === 1 ? "" : "s"} besides the classified part: approving lets the whole line run.`}
        </p>
      )}
      <p className="text-[var(--text-secondary)] [overflow-wrap:anywhere]">
        <span className="font-mono">
          {item.class}/{item.kind}
        </span>
        {item.effect ? ` · ${item.effect}` : ""} · target <span className="font-mono">{item.target ?? "(none)"}</span>
        {where ? ` · ${where}` : ""}
        {call.dest ? ` · goes to ${call.dest}` : ""}
        {call.repoId ? ` · ${call.repoId}` : ""}
        {call.policyReason ? ` · rule: ${call.policyReason}` : ""}
      </p>
    </div>
  );
}

export interface SignedConfirmProps {
  action: SignedAction;
  /** The request decided; none when a grant is revoked */
  item?: GateApprovalItem;
  /** Label of what is revoked */
  what?: string;
  deniedTtlMinutes: number;
  scope: GrantScopeChoice;
  onScope: (scope: GrantScopeChoice) => void;
  minutes: string;
  onMinutes: (minutes: string) => void;
  wholeLine: boolean;
  onWholeLine: (checked: boolean) => void;
  passphrase: string;
  onPassphrase: (passphrase: string) => void;
  busy: boolean;
  onSubmit: () => void;
  onCancel: () => void;
  passRef: RefObject<HTMLInputElement | null>;
  wholeLineRef: RefObject<HTMLInputElement | null>;
}

const PRIMARY: Record<SignedAction, string> = {
  approve: "Sign and approve",
  lift: "Sign and approve once",
  deny: "Sign and deny",
  revoke: "Revoke",
};

/**
 * The confirmation of a signed decision: scope and minutes, the second action
 * a line that does more than the classified part needs, and the passphrase.
 * Enter in the passphrase field submits, Esc cancels. The passphrase lives in
 * the page's state until the request is sent, and is emptied after it.
 */
export function SignedConfirm(props: SignedConfirmProps) {
  const { action, item } = props;
  const id = `signed-${item?.id ?? props.what ?? "grant"}`.replace(/[^\w-]/g, "_");
  const severalParts = (item?.call?.parts?.length ?? 0) > 1;
  const otherParts = item?.call?.otherParts ?? 0;
  const approving = action === "approve" || action === "lift";
  return (
    <div
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      className="space-y-2.5 rounded-md border border-[var(--warning)]/40 bg-[var(--warning-dim)] px-3 py-3 text-xs text-[var(--text-primary)]"
    >
      <p id={`${id}-title`} className="font-medium">
        {action === "approve" && "Approve with the approver key"}
        {action === "lift" && "Approve this denied call once"}
        {action === "deny" && "Deny this call"}
        {action === "revoke" && `Revoke ${props.what ?? "this grant"}`}
      </p>
      {action === "approve" && (
        <fieldset className="space-y-1">
          <legend className="text-[var(--text-secondary)]">What may run</legend>
          {(
            [
              ["once", "this call, once (within the approval's hour)"],
              ["session", "every call like it by this session"],
              ["repo", "every call like it in this repository"],
            ] as const
          ).map(([value, label]) => (
            <label key={value} className="flex items-center gap-2">
              <input
                type="radio"
                name={`${id}-scope`}
                value={value}
                checked={props.scope === value}
                disabled={value !== "once" && severalParts}
                onChange={() => props.onScope(value)}
              />
              {label}
            </label>
          ))}
          {severalParts && (
            <p className="text-[var(--text-secondary)]">
              This call has several risky parts: it can only be approved once.
            </p>
          )}
          {props.scope !== "once" && (
            <>
              <label className="flex items-center gap-2">
                Minutes
                <input
                  type="number"
                  min={1}
                  max={1440}
                  step={1}
                  value={props.minutes}
                  onChange={(e) => props.onMinutes(e.target.value)}
                  className="w-20 rounded-md border border-[var(--border)] bg-[var(--surface-1)] px-2 py-1"
                />
              </label>
              <p className="text-[var(--text-secondary)]">
                {`A grant is for class, kind and target (${item?.class}/${item?.kind} on ${item?.target ?? "(no target)"}), not for this command line: whatever else stands on such a line runs with it.`}
              </p>
            </>
          )}
        </fieldset>
      )}
      {action === "deny" && (
        <p>
          {`A denial is final for its period: it holds for ${props.deniedTtlMinutes} minutes against the identical call by this session, also against session and repository grants, and no new request is made in that time. You can still approve it once later.`}
        </p>
      )}
      {action === "lift" && (
        <p>
          This lets the denied call run once, as a whole. After that the denial holds again
          {item?.deniedUntil ? (
            <>
              {" "}
              until <Time at={item.deniedUntil} />
            </>
          ) : null}
          .
        </p>
      )}
      {action === "revoke" && <p>Revoking takes the grant back: the calls it covered need approval again.</p>}
      {approving && item?.call && (
        <div className="space-y-1">
          <p className="text-[var(--text-secondary)]">Approving lets this whole call run:</p>
          <p className="font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">{item.call.fullSummary}</p>
          {otherParts > 0 && (
            <p className="font-medium text-[var(--warning)]">
              {`The line runs ${otherParts} more command${otherParts === 1 ? "" : "s"} besides the classified part (${item.summary ?? item.kind}).`}
            </p>
          )}
        </div>
      )}
      {approving && otherParts > 0 && (
        <label className="flex items-start gap-2 font-medium text-[var(--warning)]">
          <input
            ref={props.wholeLineRef}
            type="checkbox"
            checked={props.wholeLine}
            onChange={(e) => props.onWholeLine(e.target.checked)}
            className="mt-0.5"
          />
          {`I have read the whole line: approve it with its ${otherParts} other command${otherParts === 1 ? "" : "s"}`}
        </label>
      )}
      <label className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1">
          <KeyRound size={13} aria-hidden /> Passphrase
        </span>
        <input
          ref={props.passRef}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={props.passphrase}
          onChange={(e) => props.onPassphrase(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              props.onSubmit();
            }
          }}
          className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--surface-1)] px-3 py-1.5"
        />
      </label>
      <p className="text-[var(--text-secondary)]">
        Sent to this server in this one request to unlock the approver key; not kept anywhere.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={props.busy}
          onClick={props.onSubmit}
          className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50 ${
            approving ? "bg-emerald-600 hover:bg-emerald-500" : "bg-rose-600 hover:bg-rose-500"
          }`}
        >
          {approving ? <CheckCircle2 size={14} aria-hidden /> : action === "deny" ? <XCircle size={14} aria-hidden /> : <Undo2 size={14} aria-hidden />}
          {PRIMARY[action]}
        </button>
        <button
          type="button"
          onClick={props.onCancel}
          className="rounded-md px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          Cancel (Esc)
        </button>
      </div>
    </div>
  );
}
