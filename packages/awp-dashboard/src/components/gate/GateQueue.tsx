"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Inbox, Keyboard, XCircle } from "lucide-react";
import { groupPending, historyBadge, type GateApprovalItem, type GateGrantItem } from "@/lib/gate/queue";
import { Badge } from "@/components/ui/Badge";
import { GATE_POLL_MS } from "./hooks";
import { CallDetails, SignedConfirm, type GrantScopeChoice, type SignedAction } from "./SignedDecision";
import { buttonClass, ErrorNote, fmtAge, fmtTimeUtc, Panel, Time, WarningNote } from "./ui";

export interface GateQueueProps {
  mode: string;
  initialItems: GateApprovalItem[];
  now: string;
  /** Requests waiting longer than this many minutes are marked */
  waitAlertMinutes?: number;
  /** Signed mode: the session and repository grants in force */
  grants?: GateGrantItem[];
  /** Signed mode: why the grants cannot be listed (the event log cannot be read) */
  grantsError?: string;
  /** Signed mode: whether this connection may carry the passphrase, how long a denial holds, whether the key can be used, wrong passphrases sent */
  signing?: {
    refusal: string | null;
    deniedTtlMinutes: number;
    keyProblem?: string | null;
    wrongPassphrases?: WrongPassphrases | null;
  };
}

interface WrongPassphrases {
  count: number;
  since: string;
}

/** What the signed confirmation is open for: a request, or a grant (`grant:<id>`) */
interface Signing {
  key: string;
  action: SignedAction;
  item?: GateApprovalItem;
  grantId?: string;
}

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

/** Minutes a request has waited */
const waitedMinutes = (createdAt: string, now: string) => (Date.parse(now) - Date.parse(createdAt)) / 60_000;

/**
 * Pending gate approvals grouped by class, kind, target and project, decided
 * one request at a time through `/api/gate/approvals`. Keys: j/k move,
 * a approves (after a confirmation), d denies with a reason.
 *
 * In signed mode (`mode="signed"`) every decision, revocation included, is
 * confirmed with the approver's passphrase, typed in the confirmation and
 * sent in that one request; a row shows the whole call, and a line that runs
 * more than the classified part needs a second, deliberate action.
 */
export function GateQueue({
  mode,
  initialItems,
  now: initialNow,
  waitAlertMinutes = 10,
  grants: initialGrants = [],
  grantsError: initialGrantsError,
  signing: signingInfo,
}: GateQueueProps) {
  const signed = mode === "signed";
  /** Why a passphrase must not be typed here (a server reachable from the network, or no usable approver key) */
  const refusal = signed ? (signingInfo?.refusal ?? signingInfo?.keyProblem ?? null) : null;
  const [items, setItems] = useState(initialItems);
  const [grants, setGrants] = useState(initialGrants);
  const [grantsError, setGrantsError] = useState(initialGrantsError ?? null);
  const [wrong, setWrong] = useState<WrongPassphrases | null>(signingInfo?.wrongPassphrases ?? null);
  const [signing, setSigning] = useState<Signing | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [scope, setScope] = useState<GrantScopeChoice>("once");
  const [minutes, setMinutes] = useState("15");
  const [wholeLine, setWholeLine] = useState(false);
  const passRef = useRef<HTMLInputElement>(null);
  const wholeLineRef = useRef<HTMLInputElement>(null);
  /** Where focus goes back to when a confirmation outside the pending list closes */
  const opener = useRef<HTMLElement | null>(null);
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
    const body = (await res.json()) as {
      items?: GateApprovalItem[];
      grants?: GateGrantItem[];
      grantsError?: string;
      wrongPassphrases?: WrongPassphrases;
      error?: string;
    };
    if (!res.ok || !body.items) throw new Error(body.error || "Cannot load the queue");
    setItems(body.items);
    if (body.grants) setGrants(body.grants);
    setGrantsError(body.grantsError ?? null);
    setWrong(body.wrongPassphrases ?? null);
    setNow(new Date().toISOString());
  }, []);

  const pollFailed = useRef(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const tick = async () => {
      // A successful poll clears only its own failure: a refused decision's message stays until the next action
      if (!document.hidden)
        await refresh().then(
          () => {
            if (pollFailed.current) setError(null);
            pollFailed.current = false;
          },
          (err: Error) => {
            pollFailed.current = true;
            setError(err.message);
          }
        );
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
  const waiting = pending.filter((p) => !p.expired).length;

  // A pinned tab shows how many requests wait
  useEffect(() => {
    const plain = (title: string) => title.replace(/^\(\d+\) /, "");
    document.title = waiting > 0 ? `(${waiting}) ${plain(document.title)}` : plain(document.title);
    return () => {
      document.title = plain(document.title);
    };
  }, [waiting]);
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
  // A signed confirmation takes focus on the passphrase: Enter submits, Esc cancels
  const signingKey = signing?.key;
  useEffect(() => {
    if (signingKey) passRef.current?.focus();
  }, [signingKey]);

  // The passphrase lives only as long as the confirmation it was typed into
  useEffect(() => {
    if (!signing) setPassphrase("");
  }, [signing]);

  // A request decided elsewhere, run out, or a grant gone while its confirmation is open: close it
  useEffect(() => {
    if (!signing) return;
    const { action, item, grantId, key } = signing;
    const there =
      action === "approve" || action === "deny"
        ? pending.some((p) => p.id === item?.id && !p.expired)
        : action === "lift"
          ? items.some((i) => i.id === item?.id && i.status === "denied" && i.denialInForce)
          : key.startsWith("grant:")
            ? grants.some((g) => g.grantId === grantId)
            : items.some((i) => i.id === item?.id && i.grantId === grantId);
    if (there) return;
    setSigning(null);
    setError("The request was decided or ran out while the confirmation was open; nothing was sent.");
    setFocusRow("current");
  }, [signing, pending, items, grants]);

  const cancelConfirm = useCallback(() => {
    if (signing) {
      if (signing.item && pending.some((p) => p.id === signing.item?.id)) setFocusRow(signing.item.id);
      else opener.current?.focus();
      setSigning(null);
      setPassphrase("");
      return;
    }
    setFocusRow(confirming);
    setConfirming(null);
  }, [confirming, signing, pending]);

  const decidable = (item: GateApprovalItem) =>
    item.status === "pending" && !item.expired && item.decider !== null && refusal === null;

  const openSigning = useCallback((next: Signing, from?: HTMLElement | null) => {
    opener.current = from ?? null;
    setError(null);
    setPassphrase("");
    setScope("once");
    setMinutes("15");
    setWholeLine(false);
    setSigning(next);
  }, []);

  /** Send a signed decision or revocation with the passphrase typed in the confirmation */
  const submitSigned = useCallback(async () => {
    if (!signing) return;
    const { action, item, grantId } = signing;
    const other = item?.call?.otherParts ?? 0;
    if ((action === "approve" || action === "lift") && other > 0 && !wholeLine) {
      setError(
        `The line runs ${other} more command${other === 1 ? "" : "s"} besides the classified part. Read the whole call, then tick the box to approve all of it.`
      );
      // Not sent, not kept: type it again after ticking the box
      setPassphrase("");
      wholeLineRef.current?.focus();
      return;
    }
    if (passphrase === "") {
      setError("Type the approver's passphrase.");
      passRef.current?.focus();
      return;
    }
    let url = "/api/gate/approvals";
    let body: Record<string, unknown>;
    if (action === "revoke") {
      url = "/api/gate/revoke";
      body = { id: grantId, passphrase };
    } else if (action === "deny") {
      body = { approvalId: item?.id, status: "denied", reason: reasons[item?.id ?? ""]?.trim(), passphrase };
    } else {
      const chosen = action === "lift" ? "once" : scope;
      body = {
        approvalId: item?.id,
        status: "approved",
        scope: chosen,
        ...(chosen !== "once" ? { minutes: Number(minutes) } : {}),
        ...(other > 0 ? { wholeLine: true } : {}),
        passphrase,
      };
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const answer = (await res.json()) as { item?: GateApprovalItem; error?: string };
      if (!res.ok) throw new Error(answer.error || "Nothing was changed");
      const decided = answer.item;
      if (decided) setItems((list) => list.map((i) => (i.id === decided.id ? decided : i)));
      setNotice(
        action === "revoke"
          ? `Revoked ${grantId}`
          : `${action === "deny" ? "Denied" : "Approved"} ${item?.class ?? item?.tool} ${item?.target ?? ""}`.trim()
      );
      setPassphrase("");
      setSigning(null);
      if (item && pending.some((p) => p.id === item.id)) {
        const index = pending.findIndex((p) => p.id === item.id);
        setSelected(pending[index + 1]?.id ?? pending[index - 1]?.id ?? null);
        setFocusRow("current");
      } else opener.current?.focus();
      await refresh().catch(() => undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Nothing was changed");
      // The confirmation stays open, empty, for another try
      setPassphrase("");
      passRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }, [signing, wholeLine, passphrase, reasons, scope, minutes, pending, refresh]);

  const signedConfirm = (key: string) =>
    signing?.key === key ? (
      <SignedConfirm
        action={signing.action}
        item={signing.item}
        what={signing.grantId}
        deniedTtlMinutes={signingInfo?.deniedTtlMinutes ?? 60}
        scope={scope}
        onScope={setScope}
        minutes={minutes}
        onMinutes={setMinutes}
        wholeLine={wholeLine}
        onWholeLine={setWholeLine}
        passphrase={passphrase}
        onPassphrase={setPassphrase}
        busy={busy}
        onSubmit={submitSigned}
        onCancel={cancelConfirm}
        passRef={passRef}
        wholeLineRef={wholeLineRef}
      />
    ) : null;

  const decide = useCallback(
    async (item: GateApprovalItem, status: "approved" | "denied") => {
      const reason = reasons[item.id]?.trim();
      if (status === "denied" && !reason) {
        setError("A denial needs a reason: type it in the reason field, then press Enter.");
        reasonRefs.current.get(item.id)?.focus();
        return;
      }
      if (signed) {
        openSigning({ key: item.id, action: status === "denied" ? "deny" : "approve", item });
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
    [pending, reasons, refresh, signed, openSigning]
  );

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (confirming || signing) {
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
        if (signed) openSigning({ key: current.id, action: "approve", item: current });
        else setConfirming(current.id);
      } else if (event.key === "d" && decidable(current)) {
        event.preventDefault();
        reasonRefs.current.get(current.id)?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming, signing, current, pending, cancelConfirm, signed, openSigning]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--text-secondary)]">
        <span className="inline-flex items-center gap-1.5">
          <Keyboard size={14} aria-hidden /> <kbd className="font-mono">j</kbd>/<kbd className="font-mono">k</kbd> move ·{" "}
          <kbd className="font-mono">a</kbd> approve · <kbd className="font-mono">d</kbd> deny with a reason
        </span>
        {signed ? (
          <span>
            Every decision, a denial or revocation too, is signed with the approver key: type its passphrase each time. It
            goes to this server in that one request and is not kept.
          </span>
        ) : (
          <span>
            Each decision covers one call, is final, and is recorded for the request&apos;s approver with the note
            &quot;via dashboard&quot;.
          </span>
        )}
      </div>
      {refusal && <WarningNote>{refusal}</WarningNote>}
      {signed && wrong && (
        <WarningNote>
          {`${wrong.count} wrong passphrase${wrong.count === 1 ? " was" : "s were"} sent to this server since ${wrong.since}; if that was not you, another program on this machine is guessing. While it goes on, every try here has to wait; \`awp gate approve\` in a terminal is not affected. The count is forgotten on the right passphrase and when the server restarts.`}
        </WarningNote>
      )}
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
                    const waitedLong = !item.expired && waitedMinutes(item.createdAt, now) > waitAlertMinutes;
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
                            Session <span className="font-mono">{signed ? (item.sessionId ?? "?") : (item.sessionId?.slice(0, 8) ?? "?")}</span>
                          </span>
                          <span
                            className={waitedLong ? "font-medium text-[var(--warning)]" : "text-[var(--text-secondary)]"}
                            title={fmtTimeUtc(item.createdAt)}
                          >
                            {`waiting ${fmtAge(item.createdAt, now).replace(" ago", "")}${waitedLong ? ` · over ${waitAlertMinutes} min` : ""}`}
                          </span>
                          {signed && item.expiresAt && !item.expired && (
                            <span className="text-[var(--text-secondary)]">
                              expires <Time at={item.expiresAt} />
                            </span>
                          )}
                          {item.expired && <Badge variant="muted">expired</Badge>}
                          {item.digest && (
                            <span className="font-mono text-[var(--text-secondary)]" title={item.digest}>
                              digest {item.digest.slice(0, 12)}
                            </span>
                          )}
                        </div>
                        {item.call ? (
                          <CallDetails item={item} />
                        ) : (
                          item.summary && <div className="font-mono text-xs text-[var(--text-primary)] [overflow-wrap:anywhere]">{item.summary}</div>
                        )}
                        <div className="text-xs text-[var(--text-secondary)]">
                          {item.reason ?? "No reason given"} · approver {item.approver}
                        </div>
                        {item.decider === null ? (
                          <p className="text-xs text-[var(--warning)]">
                            Not decidable here: routed only to the requesting session, which cannot decide its own request.
                          </p>
                        ) : item.expired || refusal ? null : signing?.key === item.id ? (
                          signedConfirm(item.id)
                        ) : confirming === item.id ? (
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
                              onClick={() => (signed ? openSigning({ key: item.id, action: "approve", item }) : setConfirming(item.id))}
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
                <Badge variant={historyBadge(item).variant}>{historyBadge(item).label}</Badge>
                <span className="font-mono">
                  {item.class ?? item.capability}/{item.kind ?? item.tool}
                </span>
                <span className="font-mono [overflow-wrap:anywhere]">{item.target}</span>
                {item.repo && <span className="text-[var(--text-secondary)]">{item.repo}</span>}
                {item.decisionNote && <span className="text-[var(--text-secondary)]">“{item.decisionNote}”</span>}
                {signed && <SignedHistory item={item} />}
                <span className="ml-auto text-[var(--text-secondary)]">
                  {item.decisionBy ? `${item.decisionBy}${item.decidedVia ? ` via ${item.decidedVia}` : ""} · ` : ""}
                  <Time at={item.decidedAt ?? item.expiresAt ?? item.createdAt} />
                </span>
                {signed && refusal === null && item.decider !== null && item.status === "denied" && item.denialInForce && signing?.key !== item.id && (
                  <button
                    type="button"
                    className={buttonClass}
                    onClick={(e) => openSigning({ key: item.id, action: "lift", item }, e.currentTarget)}
                  >
                    Approve once anyway
                  </button>
                )}
                {signed && refusal === null && item.grantId && signing?.key !== item.id && (
                  <button
                    type="button"
                    className={buttonClass}
                    onClick={(e) => openSigning({ key: item.id, action: "revoke", item, grantId: item.grantId }, e.currentTarget)}
                  >
                    Revoke
                  </button>
                )}
                {signing?.key === item.id && <div className="basis-full">{signedConfirm(item.id)}</div>}
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {signed && (
        <Panel id="grants" title={`Grants in force${grantsError ? "" : ` · ${grants.length}`}`} description="Session and repository grants: every call of their class, kind and target passes while they hold.">
          {grantsError ? (
            <ErrorNote>{grantsError}</ErrorNote>
          ) : grants.length === 0 ? (
            <p className="text-sm text-[var(--text-secondary)]">No session or repository grant is in force.</p>
          ) : (
            <ul className="space-y-1.5">
              {grants.map((grant) => (
                <li key={grant.grantId} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-[var(--surface-2)] px-3 py-2 text-xs">
                  <Badge variant={grant.problem ? "danger" : "success"}>{grant.scope}</Badge>
                  <span className="font-mono">{grant.grantId}</span>
                  <span className="font-mono">
                    {grant.class}/{grant.kind}
                  </span>
                  <span className="font-mono [overflow-wrap:anywhere]">{grant.target ?? "(no target)"}</span>
                  <span className="text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {grant.scope === "repo" ? `repository ${grant.repoId}` : `session ${grant.session}`}
                  </span>
                  <span className="text-[var(--text-secondary)]">
                    {`${grant.minutesLeft} min left · used ${grant.uses}×`}
                  </span>
                  {grant.problem && <span className="text-[var(--danger)]">{`NOT ACCEPTED: ${grant.problem}`}</span>}
                  {refusal === null && signing?.key !== `grant:${grant.grantId}` && (
                    <button
                      type="button"
                      className={`${buttonClass} ml-auto`}
                      onClick={(e) => openSigning({ key: `grant:${grant.grantId}`, action: "revoke", grantId: grant.grantId }, e.currentTarget)}
                    >
                      Revoke
                    </button>
                  )}
                  {signing?.key === `grant:${grant.grantId}` && <div className="basis-full">{signedConfirm(`grant:${grant.grantId}`)}</div>}
                </li>
              ))}
            </ul>
          )}
        </Panel>
      )}
    </div>
  );
}

/** What a decided request of the signed gate amounts to: whether the gate honours it, and until when */
function SignedHistory({ item }: { item: GateApprovalItem }) {
  if (item.status === "denied" && item.deniedUntil)
    return (
      <span className="text-[var(--text-secondary)]">
        {item.denialInForce ? "holds until " : "held until "}
        <Time at={item.deniedUntil} />
      </span>
    );
  if (item.status === "approved" && item.signature !== undefined && item.signature !== "valid")
    return <span className="text-[var(--danger)]">{`no valid signature (${item.signature}): the gate ignores this decision`}</span>;
  if (item.status === "approved" && item.grantId)
    return (
      <span className="text-[var(--text-secondary)]">
        waiting for its call until <Time at={item.grantUntil} /> · {item.grantId}
      </span>
    );
  if (item.answeredByGrant) return <span className="text-[var(--text-secondary)]">{`answered by ${item.answeredByGrant}`}</span>;
  if (item.call?.lifts) return <span className="text-[var(--text-secondary)]">{`approves the denied ${item.call.lifts.replace(/^approval:/, "")} once`}</span>;
  return null;
}
