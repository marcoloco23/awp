/**
 * The enforcing gate: what happens to a tool call whose class the owner has
 * switched to `enforce`. Harness-neutral: `decideGateCall` takes a normalized
 * call and returns a decision; a harness adapter (the Claude Code hook in
 * `gate-hook.ts`) translates the decision into what its harness understands.
 *
 * The default is shadow for every class: nothing here runs for a session
 * until the fleet policy, or a project, names a class to enforce.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { PartialGovernancePolicy } from "@agent-workspace/core";
import {
  appendWorkspaceEvents,
  computeEventHash,
  withWorkspaceStore,
  type ApprovalRecord,
  type EventInput,
  type EventRecord,
  type SocietyStore,
} from "@agent-workspace/store";
import { atomicWriteFile, withStoreLock } from "@agent-workspace/utils";
import { redactText, type GateClassification } from "@agent-workspace/utils/gate";
import {
  approvalPaths,
  ApproverKeyError,
  createApproverKey,
  GRANT_MAX_MINUTES,
  grantProblem,
  issueGrant,
  listGrants,
  loadTrustAnchor,
  readGrant,
  readRetiredGrant,
  retireGrant,
  signedPolicyVersion,
  signPolicy,
  unlockApproverKey,
  type Grant,
  type GrantBody,
  type GrantScope,
  type TrustedKey,
  type UnlockedKey,
} from "@agent-workspace/utils/gate-approval";
import { callDigest, renderCall } from "@agent-workspace/utils/gate-digest";
import { GATE_TAMPER_CLASS } from "@agent-workspace/utils/gate-tamper";
import {
  anchoredSpending,
  callEventInLog,
  forgetChainKeys,
  grantSpentInLog,
  readChainIndex,
  type ChainIndex,
} from "./gate-chain.js";
import {
  callRecorded,
  cleanName,
  gatePaths,
  gitInfo,
  logGateLine,
  noteRecorded,
  processStart,
  repoIdentity,
  tally,
  TALLY_OVERFLOW,
  TALLY_REPAIRED,
} from "./gate-fast.js";
import {
  askedFile,
  cleanCall,
  GATE_EVENTS,
  modeOf,
  pendingIndexFile,
  TALLY_CALL,
  TALLY_FAIL_CLOSED,
  TALLY_FAIL_OPEN,
  type GateMode,
  type GateStrategy,
  grantIdOf,
  onErrorOf,
  parseGateSettings,
  checkModeKey,
  loadProjectGate,
  pushDestination,
  rememberAsk,
  stripPart,
  tallyFailure,
  triageGateCall,
  type GateCall,
  type GatePart,
  type GateSettings,
  type GateTriage,
  type PendingEntry,
} from "./gate-enforce-fast.js";
import {
  describePolicy,
  evaluateGate,
  GATE_EVENT,
  gateActor,
  loadFleetPolicy,
  type FleetPolicy,
} from "./gate.js";

export * from "./gate-enforce-fast.js";

/** The policy without its `gate` section, as the policy engine reads it */
function enginePolicy(policy: PartialGovernancePolicy): PartialGovernancePolicy {
  const { gate: _gate, ...rest } = policy as PartialGovernancePolicy & { gate?: unknown };
  return rest;
}

// ─────────────────────────────────────────────────────────────────────────────
// The call and the decision
// ─────────────────────────────────────────────────────────────────────────────

/** What the adapter has to do with the call */
export interface GateDecision {
  /**
   * `pass`: say nothing, the harness goes on as if there were no gate.
   * `deny`: stop the call; no approval can lift it.
   * `block`: stop the call; a person has been asked (`approvalId`).
   * `ask`: hand the call to the harness's own permission prompt.
   */
  action: "pass" | "deny" | "block" | "ask";
  /** Text for the agent (deny, block) or the person at the prompt (ask) */
  reason?: string;
  approvalId?: string;
  grantId?: string;
  /** Why the call passed or stopped, for the record */
  via:
    | "not-enforced"
    | "allow"
    | "policy-deny"
    | "tamper"
    | "approval"
    | "grant"
    | "pending"
    | "denied"
    | "ask"
    | "fail-open"
    | "fail-closed"
    | "policy-rejected";
  /** The risky parts, enforced and not */
  parts: GatePart[];
  /** Set when the gate could not decide: what went wrong */
  error?: string;
}

export interface DecideOptions {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  /** Home directory, for the paths the tamper rules protect */
  home?: string;
  /** Directory of the built CLI, protected like the fleet workspace */
  cliDir?: string;
  /** The first look at the call, when the caller has already taken it */
  triage?: GateTriage;
  /** Milliseconds left for this decision; the wait for the workspace lock stays inside it */
  remaining?: () => number;
  /** Called when the events of the call are in the log */
  onRecorded?: () => void;
  /**
   * Called as soon as the call is known to have enforced parts, with whether a
   * failure from here on stops the call: for an adapter that has to answer
   * when it runs out of time.
   */
  onEnforced?: (parts: GatePart[], closedOnError: boolean, counted?: boolean) => void;
  /**
   * What names the call (`callKey` of the hook input). Another hook process
   * of the same call, running at the same time, decides it too: it adds no
   * second `GATE_ENFORCED` or shadow observation, and an approval this call
   * used while that process ran lets it through without being used again.
   */
  callKey?: string;
  /** When the deciding process started (ms); by default this process's start */
  startedAt?: number;
}

const ID_MAX = 64;
/** Longest wait for the fleet workspace lock on the path of an enforced call */
export const ENFORCE_LOCK_BUDGET_MS = 2500;

/** Stored on an approval request: what a person and a UI need to decide it */
export interface GateApprovalArgs {
  class: string;
  kind: string;
  effect: string;
  classKind: string;
  classEffect: string;
  target?: string;
  summary: string;
  digest: string;
  harness: string;
  session: string;
  repo?: string;
  repoId: string;
  projectDir: string;
  gitBranch?: string;
  tool: string;
  toolUseId?: string;
  agentId?: string;
  policyRule: string;
  policyReason: string;
  policy: FleetPolicy["ref"];
  /** Every part that needs the approval, when the call has more than one */
  parts?: { class: string; kind: string; effect: string; target?: string; summary: string }[];
  strategy: GateStrategy;
  /**
   * The whole call as the person who decides has to read it: the command line,
   * or the tool's input, with everything that looks like a credential replaced.
   * `summary` names only the part the gate recognised; approving lets all of
   * this run.
   */
  fullSummary: string;
  /** Characters of the whole call that `fullSummary` leaves out at its end */
  fullCut: number;
  /** Commands on the line besides the parts that need the approval */
  otherParts: number;
  /** For a push: where it goes (the remote's push URL and push refspecs) */
  dest?: string;
}

/** True for an approval record the gate created */
export function isGateApproval(record: ApprovalRecord): boolean {
  return (
    record.capability.startsWith("gate:") &&
    typeof (record.toolArgs as { digest?: unknown }).digest === "string"
  );
}

const argsOf = (record: ApprovalRecord): GateApprovalArgs =>
  record.toolArgs as unknown as GateApprovalArgs;

const newId = (prefix: string): string => `${prefix}-${randomBytes(4).toString("hex")}`;

function partLine(part: GatePart): string {
  return `${part.summary} (${part.class}/${part.kind}${part.target ? `, ${part.target}` : ""})`;
}

/** A refused part with what was matched, so that a wrong refusal can be recognised */
function tamperLine(part: GatePart): string {
  return `${partLine(part)}${part.matched ? ` [matched: ${redactText(part.matched, 200)}]` : ""}`;
}

/** The message for a call the gate cannot decide and stops */
function rejectMessage(triage: Extract<GateTriage, { kind: "rejected" }>): string {
  const what = triage.parts.map(partLine).join("; ");
  switch (triage.cause) {
    case "too-large":
      return (
        `AWP gate: this call is too large to check (${triage.error}), and the gate is enforcing, so it is stopped. ` +
        `Run it as smaller commands, or put the content in a file. Continue with other work.`
      );
    case "unreadable":
      return `AWP gate: this call could not be read (${triage.error}), and the gate is enforcing, so it is stopped. Retry; if it keeps failing, a person should run "awp gate status".`;
    case "too-many-parts":
      return (
        `AWP gate: ${triage.error}, so this call is stopped: ${triage.parts.slice(0, 3).map(partLine).join("; ")}, ... ` +
        `Run it as smaller commands.`
      );
    case "key":
      return (
        `AWP gate: the gate's approver key cannot be trusted (${triage.error}), so this call is stopped: ${what}. ` +
        `A person has to look at it in their own terminal ("awp gate status"). Continue with other work.`
      );
    case "fleet":
      return (
        `AWP gate: could not decide this call (${triage.error}), and its class is set to stop then: ${what}. ` +
        `A person has to run "awp gate status" (the workspace is restored with "awp gate init", or the hook removed with "awp gate uninstall"). Continue with other work.`
      );
    default:
      return (
        `AWP gate: the gate's policy cannot be trusted (${triage.error}), so this call is stopped: ` +
        `${what}. A person has to check gate/policy.json and run "awp gate sign". ` +
        `Continue with other work.`
      );
  }
}

/** The message a blocked agent reads: what, the id, and what to do now */
export function queueMessage(parts: GatePart[], approvalId: string, note?: string): string {
  const what = parts.map(partLine).join("; ");
  return (
    `AWP gate: blocked until a person approves: ${what}. ` +
    `Approval ${approvalId.replace(/^approval:/, "")} is waiting; a person has been asked. ` +
    `Continue with other work and retry the identical call later. ` +
    `Do not try another way to the same effect, and do not try to approve it yourself.` +
    (note ? ` ${note}` : "")
  );
}

/** An event before it is appended: the actor and the time default to the call's */
type GateEventInput = Omit<EventInput, "actorDid"> & { actorDid?: string };

/** The fields every event of one call carries */
function callContext(call: GateCall, git: { repo?: string; branch?: string }) {
  return {
    harness: call.harness,
    sessionId: call.sessionId,
    projectDir: call.cwd,
    ...(git.repo !== undefined ? { repo: git.repo } : {}),
    ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
    tool: call.tool,
    ...(call.toolUseId !== undefined ? { toolUseId: call.toolUseId } : {}),
    ...(call.agentId !== undefined ? { agentId: call.agentId } : {}),
  };
}

/**
 * Decide one tool call. Never throws: when the gate cannot decide, the call is
 * let through or stopped by the `onError` setting of its enforced classes, and
 * that is recorded as a fail-open or fail-closed of its own.
 *
 * Returns `via: "not-enforced"` without recording anything when no part of the
 * call is in an enforced class: the caller then handles the call as a shadow
 * observation, exactly as before.
 */
export async function decideGateCall(
  fleet: string,
  rawCall: GateCall,
  options: DecideOptions = {}
): Promise<GateDecision> {
  const now = options.now ?? new Date();
  const call = cleanCall(rawCall);
  const triage = options.triage ?? triageGateCall(fleet, call, options);
  if (triage.kind === "shadow") return { action: "pass", via: "not-enforced", parts: [] };
  const actorDid = gateActor(call);

  if (triage.kind === "rejected") {
    const { parts, error, cause } = triage;
    // Held whatever the settings say; else each class's `onError`, and never a pass for the protected class
    const closed =
      triage.hold ||
      parts.some(
        (p) => p.class === GATE_TAMPER_CLASS || onErrorOf(triage.settings, p.class) === "deny"
      );
    if (cause === "fleet") {
      try {
        // So that the counters and the log can say what happened
        mkdirSync(gatePaths(fleet).tallyDir, { recursive: true });
      } catch {
        // Nowhere to record it
      }
    }
    tallyFailure(fleet, !closed, parts, now);
    logGateLine(fleet, closed ? "fail-closed" : "fail-open", `${cause}: ${error}`, now);
    // The answer is known and counted: if recording it takes too long, it is still given
    options.onEnforced?.(parts, closed, true);
    // Without a workspace there is no event log to write to
    if (cause !== "fleet")
      await record(fleet, actorDid, now, options, [
        {
          type: closed ? GATE_EVENTS.failClosed : GATE_EVENTS.failOpen,
          payload: {
            ...callContext(call, gitInfo(call.cwd)),
            cause,
            error,
            parts: parts.map(stripPart),
          },
        },
      ]);
    if (!closed) return { action: "pass", via: "fail-open", parts, error };
    return {
      action: "deny",
      via: cause === "policy" || cause === "key" ? "policy-rejected" : "fail-closed",
      parts,
      error,
      reason: rejectMessage(triage),
    };
  }

  const { settings, parts, anchor, git } = triage;
  const fleetPolicy = describePolicy(triage.policy as PartialGovernancePolicy);
  const context = callContext(call, git);
  const enforced = parts.filter((p) => p.mode === "enforce");
  if (triage.more > 0) tally(fleet, TALLY_OVERFLOW, now);
  options.onEnforced?.(
    parts,
    enforced.some((p) => onErrorOf(settings, p.class) === "deny")
  );

  const repoId = repoIdentity(call.cwd);
  const observation = (part: GatePart): Record<string, unknown> => ({
    ...context,
    ...stripPart(part),
    ...(part.verdict ?? {}),
    policy: fleetPolicy.ref,
  });
  /** Events of the shadow parts, in the shape `recordObservations` writes */
  const shadowEvents = (): GateEventInput[] =>
    parts
      .filter((p) => p.mode === "shadow" && p.verdict)
      .map((p) => ({ type: GATE_EVENT, actorDid, payload: observation(p) }));
  const key = options.callKey;
  const startedAt = options.startedAt ?? processStart();
  /** Names the call in the events of its decision, so that a second process of it can tell */
  const keyed = key === undefined ? {} : { callKey: key };
  const enforcedEvents = (
    decision: string,
    extra: Record<string, unknown> = {}
  ): GateEventInput[] =>
    enforced.map((p) => ({
      type: GATE_EVENTS.enforced,
      actorDid,
      payload: { ...observation(p), decision, ...extra, ...keyed },
    }));

  // ── Tampering: decided before anything is read, recorded if it can be ─────
  const tampering = enforced.filter((p) => p.class === GATE_TAMPER_CLASS);
  if (tampering.length > 0) {
    for (const p of tampering)
      p.verdict = {
        verdict: "deny",
        rule: "gate-tamper",
        reason: "Changes the gate or decides an approval from inside a session",
      };
    await record(
      fleet,
      actorDid,
      now,
      options,
      tampering.map((p) => ({
        type: GATE_EVENTS.enforced,
        payload: { ...observation(p), decision: "deny", ...keyed },
      }))
    );
    return {
      action: "deny",
      via: "tamper",
      parts,
      reason:
        `AWP gate: denied: ${tampering.map(tamperLine).join("; ")}. ` +
        `A session cannot change the gate, its files or its settings, and cannot decide approvals. ` +
        `No approval lifts this; if the change is wanted, a person makes it in their own terminal. ` +
        `Continue with other work.`,
    };
  }

  // ── Verdicts and approvals, under the workspace lock ──────────────────────
  const fail = async (err: unknown, cause: string): Promise<GateDecision> => {
    const error = redactText(err instanceof Error ? err.message : String(err), 200);
    const closed = enforced.some((p) => onErrorOf(settings, p.class) === "deny");
    tallyFailure(fleet, !closed, parts, now);
    logGateLine(fleet, closed ? "fail-closed" : "fail-open", `${cause}: ${error}`, now);
    await record(fleet, actorDid, now, options, [
      {
        type: closed ? GATE_EVENTS.failClosed : GATE_EVENTS.failOpen,
        payload: { ...context, cause, error, parts: enforced.map(stripPart) },
      },
    ]);
    return closed
      ? {
          action: "deny",
          via: "fail-closed",
          parts,
          error,
          reason:
            `AWP gate: could not decide this call (${cause}), and its class is set to stop then: ` +
            `${enforced.map(partLine).join("; ")}. Retry later; if it keeps failing, a person should run "awp gate status".`,
        }
      : { action: "pass", via: "fail-open", parts, error };
  };

  // Where a push goes is part of what is approved. Asked before the lock is
  // taken: these are two git processes, and other sessions wait on the lock
  for (const p of parts) {
    if (p.mode !== "enforce" || p.class !== "push-merge-main") continue;
    if (!p.kind.startsWith("git-push") || !p.target) continue;
    p.dest = pushDestination(call.cwd, p.target.split("/")[0]);
  }

  const budget = Math.max(
    1,
    Math.min(ENFORCE_LOCK_BUDGET_MS, (options.remaining?.() ?? Infinity) - 600)
  );
  let cause = "lock";
  try {
    return await withStoreLock(
      fleet,
      async () => {
        cause = "store";
        const riskyParts = parts.filter((p) => p.class !== GATE_TAMPER_CLASS);
        const verdicts = await withWorkspaceStore(
          fleet,
          (store) =>
            evaluateGate(
              store,
              enginePolicy(fleetPolicy.policy),
              actorDid,
              call.tool,
              riskyParts as unknown as GateClassification[]
            ),
          { sections: ["orgs", "agents"], ignoreEnvStore: true }
        );
        riskyParts.forEach((p, i) => (p.verdict = verdicts[i]));
        const events: GateEventInput[] = shadowEvents();
        /** What the expiry sweep closed: recorded by whichever process did it */
        let swept: GateEventInput[] = [];
        const finish = async (
          decision: GateDecision,
          own: GateEventInput[]
        ): Promise<GateDecision> => {
          cause = "log";
          // Another hook process of this call may have recorded the same: only the
          // shadow observation and `GATE_ENFORCED` are left out then, never a change
          const observedBefore =
            key !== undefined && events.length > 0 && callRecorded(fleet, key, "observed");
          const write = [
            ...(observedBefore ? [] : events),
            ...swept,
            ...withoutDuplicateEnforced(fleet, key, startedAt, own),
          ];
          if (write.length > 0)
            await appendWorkspaceEvents(
              fleet,
              write.map((e) => ({ actorDid, timestamp: now.toISOString(), ...e })),
              undefined,
              {
                repairTornTail: true,
                onRepair: (savedTo) => {
                  tally(fleet, TALLY_REPAIRED, now);
                  logGateLine(
                    fleet,
                    "log",
                    `the last line of the event log was cut off; saved to ${savedTo}`
                  );
                },
              }
            );
          if (key !== undefined && events.length > 0 && !observedBefore)
            noteRecorded(fleet, key, "observed");
          // The log's index knows of a use or an expiry before the lock is given up
          readChainIndex(fleet, now);
          options.onRecorded?.();
          return decision;
        };

        const denied = enforced.filter(
          (p) => p.verdict && !["allow", "require_approval"].includes(p.verdict.verdict)
        );
        if (denied.length > 0) {
          return finish(
            {
              action: "deny",
              via: "policy-deny",
              parts,
              reason:
                `AWP gate: denied by policy: ` +
                denied.map((p) => `${partLine(p)}: ${p.verdict?.reason ?? "denied"}`).join("; ") +
                `. No approval lifts this. Continue with other work.`,
            },
            enforcedEvents("deny")
          );
        }
        const need = enforced.filter((p) => p.verdict?.verdict === "require_approval");
        if (need.length === 0)
          return finish({ action: "pass", via: "allow", parts }, enforcedEvents("allow"));

        // What the event log says is used up or taken back, whatever the files say
        const chain = readChainIndex(fleet, now);
        /** How the log says a grant was spent; the whole log is asked when the answer came from the cache */
        const spentHow = (grantId: string): string | undefined =>
          chain.spent[grantId]?.how ?? (chain.whole ? undefined : grantSpentInLog(fleet, grantId));

        // A grant for this class and target, for this session or this repository
        const grants = listGrants(fleet);
        const scoped = need.map((p) =>
          grants.find(
            ({ grant }) =>
              grant !== undefined &&
              (grant.scope === "session" || grant.scope === "repo") &&
              grant.harness === call.harness &&
              grant.class === p.class &&
              grant.kind === p.kind &&
              (grant.target ?? null) === (p.target ?? null) &&
              (grant.dest ?? null) === (p.dest ?? null) &&
              // A grant for a session holds in the repository it was given in
              grant.repoId === repoId &&
              (grant.scope === "repo" || grant.session === call.sessionId) &&
              grantProblem(grant, anchor, now) === undefined &&
              spentHow(grant.grantId) === undefined
          )
        );
        const grantIds = scoped.every((g) => g !== undefined)
          ? [...new Set(scoped.map((g) => (g?.grant as Grant).grantId))]
          : undefined;

        const digest = callDigest({
          harness: call.harness,
          repoId,
          cwd: call.cwd,
          tool: call.tool,
          input: call.input,
          parts: need,
        });
        const strategy: GateStrategy =
          settings.strategy === "ask" &&
          call.permissionMode !== "dontAsk" &&
          call.permissionMode !== "bypassPermissions"
            ? "ask"
            : "queue";

        cause = "approvals";
        const outcome = await withWorkspaceStore(
          fleet,
          async (
            store
          ): Promise<{
            record?: ApprovalRecord;
            own: GateEventInput[];
            consumed: boolean;
            ignored: number;
            refused: boolean;
            granted: boolean;
          }> => {
            swept = await sweepExpired(fleet, store, now);
            const own: GateEventInput[] = [];
            const mine = (await store.approvals.list({ actorDid })).filter(
              (r) => isGateApproval(r) && argsOf(r).digest === digest
            );
            // A person said no: that holds for this call by this session for a while,
            // also against a grant that would cover it
            const refused = mine
              .filter(
                (r) =>
                  r.status === "denied" &&
                  r.decidedAt !== undefined &&
                  now.getTime() - Date.parse(r.decidedAt) < settings.deniedTtlMinutes * 60_000
              )
              .sort((a, b) => String(b.decidedAt).localeCompare(String(a.decidedAt)))[0];
            // Another hook process of this very call, running while this one ran, used an
            // approval for it: this one passes too, on what the store and the log say
            const used =
              key === undefined || refused !== undefined
                ? undefined
                : mine.find((r) =>
                    usedByThisCall(fleet, r, {
                      key,
                      startedAt,
                      actorDid,
                      digest,
                      sessionId: call.sessionId,
                      anchor,
                      now,
                      chain,
                      spentHow,
                    })
                  );
            if (used !== undefined)
              return {
                record: used,
                own,
                consumed: true,
                ignored: 0,
                refused: false,
                granted: false,
              };
            if (grantIds !== undefined && refused === undefined)
              return { own, consumed: false, ignored: 0, refused: false, granted: true };
            // An approved request for exactly this call by this session, with the approver's
            // signature; given after a denial, it lets this one call through
            let ignored = 0;
            for (const record of mine.filter((r) => r.status === "approved")) {
              const grant = grantFor(fleet, record);
              const spent = grant ? spentHow(grant.grantId) : undefined;
              const problem =
                grantProblem(grant, anchor, now) ??
                (spent ? `already ${spent} according to the event log` : undefined) ??
                (grant?.scope !== "once" ||
                grant.digest !== digest ||
                grant.session !== call.sessionId ||
                grant.approvalId !== record.id
                  ? "signed for another call"
                  : undefined);
              if (problem !== undefined) {
                ignored++;
                own.push({
                  type: GATE_EVENTS.ignored,
                  payload: { ...context, approvalId: record.id, problem },
                });
                continue;
              }
              const consumed = await store.approvals.consume(record.id, {
                consumedBy: actorDid,
                consumedAt: now.toISOString(),
                ...(key !== undefined ? { consumedCall: key } : {}),
              });
              if (!consumed) continue;
              retireGrant(fleet, (grant as Grant).grantId);
              own.push({
                type: GATE_EVENTS.consumed,
                payload: {
                  ...context,
                  approvalId: record.id,
                  grantId: (grant as Grant).grantId,
                  digest,
                  decidedBy: record.decisionBy,
                  ...keyed,
                },
              });
              return { record, own, consumed: true, ignored, refused: false, granted: false };
            }

            if (refused) {
              await writePendingIndex(fleet, store);
              return {
                record: refused,
                own,
                consumed: false,
                ignored,
                refused: true,
                granted: false,
              };
            }

            // No usable approval: one pending request per call and session, however often it is retried
            let pending = mine.find((r) => r.status === "pending");
            if (!pending) {
              const first = need[0];
              const rendered = renderCall(call.tool, call.input);
              const args: GateApprovalArgs = {
                class: first.class,
                kind: first.kind,
                effect: first.effect,
                classKind: `${first.class}/${first.kind}`,
                classEffect: `${first.class}/${first.effect}`,
                ...(first.target !== undefined ? { target: first.target } : {}),
                summary: first.summary,
                digest,
                harness: call.harness,
                session: call.sessionId,
                ...(git.repo !== undefined ? { repo: git.repo } : {}),
                repoId,
                projectDir: call.cwd,
                ...(git.branch !== undefined ? { gitBranch: git.branch } : {}),
                tool: call.tool,
                ...(call.toolUseId !== undefined ? { toolUseId: call.toolUseId } : {}),
                ...(call.agentId !== undefined ? { agentId: call.agentId } : {}),
                policyRule: first.verdict?.rule ?? "",
                policyReason: first.verdict?.reason ?? "",
                policy: fleetPolicy.ref,
                ...(need.length > 1 ? { parts: need.map(stripPart) } : {}),
                strategy,
                fullSummary: rendered.text,
                fullCut: rendered.cut,
                otherParts: Math.max(0, rendered.commands - need.length),
                ...(first.dest !== undefined ? { dest: first.dest } : {}),
              };
              const approver = first.verdict?.approver ?? "user:owner";
              pending = {
                id: `approval:${newId("gate")}`,
                status: "pending",
                actorDid,
                capability: `gate:${first.class}`,
                toolName: call.tool,
                toolArgs: args as unknown as Record<string, unknown>,
                irreversible: false,
                approver,
                escalationPath: [approver],
                reason: need.map((p) => p.verdict?.reason ?? p.summary).join("; "),
                createdAt: now.toISOString(),
                expiresAt: new Date(
                  now.getTime() + settings.pendingTtlMinutes * 60_000
                ).toISOString(),
              };
              await store.approvals.create(pending);
              own.push({
                type: GATE_EVENTS.requested,
                payload: {
                  ...context,
                  approvalId: pending.id,
                  digest,
                  approver,
                  strategy,
                  expiresAt: pending.expiresAt,
                  parts: need.map(stripPart),
                  ...keyed,
                },
              });
            }
            await writePendingIndex(fleet, store);
            return {
              record: pending,
              own,
              consumed: false,
              ignored,
              refused: false,
              granted: false,
            };
          },
          { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
        );

        if (outcome.record === undefined) {
          const ids = grantIds as string[];
          return finish({ action: "pass", via: "grant", parts, grantId: ids[0] }, [
            ...outcome.own,
            ...enforcedEvents("grant", { grantId: ids[0] }),
            ...ids.map((grantId) => ({
              type: GATE_EVENTS.grantUsed,
              payload: { ...context, grantId, parts: need.map(stripPart) },
            })),
          ]);
        }
        const approvalId = outcome.record.id;
        if (outcome.consumed) {
          return finish({ action: "pass", via: "approval", parts, approvalId }, [
            ...outcome.own,
            ...enforcedEvents("approved", { approvalId }),
          ]);
        }
        if (outcome.refused) {
          const r = outcome.record;
          const until = new Date(
            Date.parse(r.decidedAt as string) + settings.deniedTtlMinutes * 60_000
          ).toISOString();
          return finish(
            {
              action: "deny",
              via: "denied",
              parts,
              approvalId,
              reason:
                `AWP gate: a person denied this call (${approvalId.replace(/^approval:/, "")})` +
                (r.decisionNote ? `: ${redactText(r.decisionNote, 300)}` : "") +
                `. ${need.map(partLine).join("; ")}. The denial holds for this session until ${until}; no new request was made. ` +
                `Do not retry it and do not try another way to the same effect. Continue with other work.`,
            },
            [...outcome.own, ...enforcedEvents("denied", { approvalId })]
          );
        }
        const note =
          outcome.ignored > 0
            ? "A decision that does not count (no valid signature, or already used or withdrawn) was found and ignored."
            : undefined;
        if (strategy === "ask") {
          if (call.toolUseId !== undefined) rememberAsk(fleet, call.toolUseId, approvalId, now);
          return finish(
            {
              action: "ask",
              via: "ask",
              parts,
              approvalId,
              reason:
                `AWP gate: ${need.map(partLine).join("; ")} needs a person's approval ` +
                `(${approvalId.replace(/^approval:/, "")}). Allow it here to let this one call run. ` +
                `If nobody can answer: continue with other work and retry the identical call later; ` +
                `do not try another way to the same effect.`,
            },
            [
              ...outcome.own,
              ...enforcedEvents("ask", { approvalId }),
              { type: GATE_EVENTS.askDeferred, payload: { ...context, approvalId } },
            ]
          );
        }
        return finish(
          {
            action: "block",
            via: "pending",
            parts,
            approvalId,
            reason: queueMessage(need, approvalId, note),
          },
          [...outcome.own, ...enforcedEvents("blocked", { approvalId })]
        );
      },
      { timeout: budget }
    );
  } catch (err) {
    return fail(err, cause);
  }
}

/**
 * Append events outside a decision's own lock; a failure is logged and never
 * thrown. A `GATE_ENFORCED` that another process of the same call has written
 * is left out (`withoutDuplicateEnforced`); every other event is written.
 */
async function record(
  fleet: string,
  actorDid: string,
  now: Date,
  options: DecideOptions,
  events: GateEventInput[]
): Promise<void> {
  try {
    await withStoreLock(
      fleet,
      async () => {
        const write = withoutDuplicateEnforced(
          fleet,
          options.callKey,
          options.startedAt ?? processStart(),
          events
        );
        if (write.length === 0) return;
        await appendWorkspaceEvents(
          fleet,
          write.map((e) => ({ actorDid, timestamp: now.toISOString(), ...e })),
          undefined,
          { repairTornTail: true }
        );
      },
      {
        timeout: Math.max(
          1,
          Math.min(ENFORCE_LOCK_BUDGET_MS, (options.remaining?.() ?? Infinity) - 600)
        ),
      }
    );
    readChainIndex(fleet, now);
    options.onRecorded?.();
  } catch (err) {
    logGateLine(fleet, "record", err, now);
  }
}

/** The grant that answers an approval request: `gate/grants/<id>.json` named after the request */
function grantFor(fleet: string, record: ApprovalRecord): Grant | undefined {
  return readGrant(fleet, grantIdOf(record.id));
}

/**
 * `events` without its `GATE_ENFORCED` when another hook process of the call
 * `key`, running while this one ran, has already written one with the same
 * decision: the event log holds it stamped from this process's start until
 * now. Call under the store lock. Nothing else is ever left out.
 */
function withoutDuplicateEnforced(
  fleet: string,
  key: string | undefined,
  startedAt: number,
  events: GateEventInput[]
): GateEventInput[] {
  const decision = events.find((e) => e.type === GATE_EVENTS.enforced)?.payload.decision;
  if (key === undefined || decision === undefined) return events;
  return callEventInLog(fleet, key, GATE_EVENTS.enforced, decision, startedAt, Date.now())
    ? events.filter((e) => e.type !== GATE_EVENTS.enforced)
    : events;
}

/**
 * True when the approval `record` was used by another hook process of this
 * very call while this process ran. All of it must hold, as the store and the
 * event log say:
 *
 * - the store records the use by this call (`consumedCall`) and by this
 *   session, not a closing by the gate (revoked, run out unused);
 * - the use came after this process started, and not after now: this process
 *   ran when it happened, so it is not a later replay of the call;
 * - the signed grant verifies for this approval, call and session, as it had
 *   to for the use;
 * - the event log says the grant was spent by exactly that use, in a line
 *   that verifies in the log's hash chain up to the end of what the log's
 *   index covered when this process read it under the lock, and no read
 *   found the log cut back or changed while this process ran
 *   (`anchoredSpending`). When that fails, `gate/hook.log` says so, as it does
 *   for a log that was cut back.
 *
 * Each check is there for a state the others let through; the tests name
 * them ("each check of the overlap pass").
 */
function usedByThisCall(
  fleet: string,
  record: ApprovalRecord,
  c: {
    key: string;
    startedAt: number;
    actorDid: string;
    digest: string;
    sessionId: string;
    anchor: Parameters<typeof grantProblem>[1];
    now: Date;
    chain: ChainIndex;
    spentHow: (grantId: string) => string | undefined;
  }
): boolean {
  if (record.status !== "consumed" || record.consumedCall !== c.key) return false;
  if (record.consumedBy !== c.actorDid || record.consumedBy.startsWith("system:gate:"))
    return false;
  const usedAt = Date.parse(record.consumedAt ?? "");
  if (!(usedAt >= c.startedAt && usedAt <= Date.now())) return false;
  const grantId = grantIdOf(record.id);
  const grant = readRetiredGrant(fleet, grantId) ?? readGrant(fleet, grantId);
  if (grant === undefined || grantProblem(grant, c.anchor, c.now) !== undefined) return false;
  if (
    grant.scope !== "once" ||
    grant.digest !== c.digest ||
    grant.session !== c.sessionId ||
    grant.approvalId !== record.id
  )
    return false;
  if (c.spentHow(grantId) !== "used") return false;
  const { event: spending, problem } = anchoredSpending(
    fleet,
    grantId,
    c.chain,
    computeEventHash,
    c.startedAt
  );
  if (problem !== undefined) {
    logGateLine(
      fleet,
      "event-log",
      `${problem}; the use of ${record.id} by another hook process of this call is not taken`,
      c.now
    );
    return false;
  }
  return (
    spending?.type === GATE_EVENTS.consumed &&
    spending.actorDid === c.actorDid &&
    spending.payload.approvalId === record.id &&
    spending.payload.callKey === c.key &&
    spending.timestamp === record.consumedAt
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Expiry
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Close what has run out: a pending request past its time becomes `expired`;
 * an approval that was not used within its time loses its grant and is closed.
 * Grants past their time are moved away. Returns the events to append.
 */
export async function sweepExpired(
  fleet: string,
  store: SocietyStore,
  now: Date
): Promise<GateEventInput[]> {
  const events: GateEventInput[] = [];
  const system = "system:gate";
  for (const record of await store.approvals.list({ status: "pending" })) {
    if (!isGateApproval(record) || !record.expiresAt) continue;
    if (Date.parse(record.expiresAt) > now.getTime()) continue;
    await store.approvals.decide(record.id, {
      status: "expired",
      decisionBy: system,
      decidedAt: now.toISOString(),
      decidedVia: "gate-expiry",
    });
    events.push({
      type: GATE_EVENTS.expired,
      actorDid: system,
      payload: { approvalId: record.id, phase: "pending", digest: argsOf(record).digest },
    });
  }
  for (const record of await store.approvals.list({ status: "approved" })) {
    if (!isGateApproval(record)) continue;
    const grant = grantFor(fleet, record);
    const until = grant ? Date.parse(grant.notAfter) : NaN;
    // Without a grant the decision carries no signature: it is never honoured, and stays visible
    if (!grant || !Number.isFinite(until) || until > now.getTime()) continue;
    const closed = await store.approvals.consume(record.id, {
      consumedBy: CLOSED_EXPIRED,
      consumedAt: now.toISOString(),
    });
    if (!closed) continue;
    retireGrant(fleet, grant.grantId);
    events.push({
      type: GATE_EVENTS.expired,
      actorDid: system,
      payload: {
        approvalId: record.id,
        phase: "approved",
        grantId: grant.grantId,
        digest: argsOf(record).digest,
      },
    });
  }
  for (const { grant } of listGrants(fleet)) {
    if (!grant || grant.scope === "once") continue;
    if (Date.parse(grant.notAfter) > now.getTime()) continue;
    if (retireGrant(fleet, grant.grantId))
      events.push({
        type: GATE_EVENTS.expired,
        actorDid: system,
        payload: { grantId: grant.grantId, phase: "grant", scope: grant.scope },
      });
  }
  return events;
}

// ─────────────────────────────────────────────────────────────────────────────
// Notification without a daemon
// ─────────────────────────────────────────────────────────────────────────────

/** Rewrite `gate/pending.json` from the store. The caller holds the workspace lock. */
export async function writePendingIndex(fleet: string, store: SocietyStore): Promise<void> {
  const pending: PendingEntry[] = (await store.approvals.list({ status: "pending" }))
    .filter(isGateApproval)
    .map((r) => {
      const a = argsOf(r);
      return {
        id: r.id,
        createdAt: r.createdAt,
        class: a.class,
        kind: a.kind,
        ...(a.target !== undefined ? { target: a.target } : {}),
        ...(a.repo !== undefined ? { repo: a.repo } : {}),
      };
    });
  await atomicWriteFile(pendingIndexFile(fleet), JSON.stringify(pending) + "\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// The harness's own prompt (`ask`)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The harness reports that a call ran which the gate had handed to its prompt:
 * the person allowed it there. The request is closed as approved in the
 * session and used. Returns the approval id, or undefined when the call was
 * not one of those.
 */
export async function recordAskAllowed(
  fleet: string,
  call: Pick<GateCall, "harness" | "sessionId" | "tool" | "toolUseId">,
  now: Date = new Date()
): Promise<string | undefined> {
  if (call.toolUseId === undefined) return undefined;
  const file = askedFile(fleet, call.toolUseId);
  let asked: { approvalId?: string };
  try {
    asked = JSON.parse(readFileSync(file, "utf-8")) as { approvalId?: string };
    // Whoever moves the file away records the outcome; a second report finds nothing
    renameSync(file, `${file}.done`);
    unlinkSync(`${file}.done`);
  } catch {
    return undefined;
  }
  const approvalId = asked.approvalId;
  if (typeof approvalId !== "string") return undefined;
  const actorDid = gateActor({
    harness: call.harness,
    sessionId: cleanName(call.sessionId, ID_MAX),
  });
  await withStoreLock(fleet, async () => {
    const closed = await withWorkspaceStore(
      fleet,
      async (store) => {
        const record = await store.approvals.get(approvalId);
        if (!record || record.status !== "pending" || record.actorDid !== actorDid) return false;
        await store.approvals.decide(approvalId, {
          status: "approved",
          decisionBy: record.approver,
          decidedAt: now.toISOString(),
          decidedVia: `${call.harness}-prompt`,
          decisionNote: "Allowed in the session's own permission prompt",
        });
        await store.approvals.consume(approvalId, {
          consumedBy: actorDid,
          consumedAt: now.toISOString(),
        });
        await writePendingIndex(fleet, store);
        return true;
      },
      { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
    );
    if (closed)
      await appendWorkspaceEvents(
        fleet,
        [
          {
            type: GATE_EVENTS.askAllowed,
            actorDid,
            timestamp: now.toISOString(),
            payload: {
              harness: call.harness,
              sessionId: call.sessionId,
              tool: call.tool,
              toolUseId: call.toolUseId,
              approvalId,
              decidedVia: `${call.harness}-prompt`,
            },
          },
        ],
        undefined,
        { repairTornTail: true }
      );
  });
  return approvalId;
}

// ─────────────────────────────────────────────────────────────────────────────
// The human side: list, approve, deny, revoke
// ─────────────────────────────────────────────────────────────────────────────

/** An approval request as the CLI and a UI show it */
export interface GateApprovalView {
  id: string;
  /** The id without `approval:`, as a person types it */
  shortId: string;
  /**
   * The record's status, except that an approval which was taken back shows
   * as `revoked` and one that ran out unused as `expired`. The store keeps
   * both as `consumed`, with `consumedBy` saying which.
   */
  status: ApprovalRecord["status"] | "revoked";
  /** For an approved request waiting for its one use: the grant that `awp gate revoke` takes */
  grantId?: string;
  createdAt: string;
  ageMinutes: number;
  expiresAt?: string;
  approver: string;
  reason?: string;
  decisionBy?: string;
  decidedAt?: string;
  decidedVia?: string;
  consumedBy?: string;
  /** For an approved request: whether its signature is accepted, and if not, why */
  signature?: "valid" | string;
  args: GateApprovalArgs;
}

const shortId = (id: string): string => id.replace(/^approval:/, "");

/** `consumedBy` of an approval that was closed without its call having run */
export const CLOSED_REVOKED = "system:gate:revoked";
export const CLOSED_EXPIRED = "system:gate:expired-unused";

/** The status a person is shown for a record */
export function shownStatus(record: ApprovalRecord): GateApprovalView["status"] {
  if (record.status !== "consumed") return record.status;
  if (record.consumedBy === CLOSED_REVOKED) return "revoked";
  if (record.consumedBy === CLOSED_EXPIRED) return "expired";
  return "consumed";
}

const stamp = (events: GateEventInput[], now: Date): EventInput[] =>
  events.map((e) => ({ actorDid: "system:gate", timestamp: now.toISOString(), ...e }));

/** Run `fn` on the fleet workspace's approvals under its lock and write back what it changed */
async function withApprovals<T>(
  fleet: string,
  fn: (store: SocietyStore) => Promise<{ result: T; events: EventInput[] }>
): Promise<T> {
  return withStoreLock(fleet, async () => {
    const { result, events } = await withWorkspaceStore(
      fleet,
      async (store) => {
        const out = await fn(store);
        await writePendingIndex(fleet, store);
        return out;
      },
      { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
    );
    if (events.length > 0) {
      await appendWorkspaceEvents(fleet, events, undefined, { repairTornTail: true });
      chainSaw(fleet, events);
    }
    return result;
  });
}

/** The gate's approval requests, oldest first; expiries that are due are recorded first */
export async function listGateApprovals(
  fleet: string,
  options: { now?: Date; env?: NodeJS.ProcessEnv } = {}
): Promise<GateApprovalView[]> {
  const now = options.now ?? new Date();
  const anchor = loadTrustAnchor(fleet, options.env);
  return withApprovals(fleet, async (store) => {
    const events = stamp(await sweepExpired(fleet, store, now), now);
    const result = (await store.approvals.list()).filter(isGateApproval).map((r) => {
      const view: GateApprovalView = {
        id: r.id,
        shortId: shortId(r.id),
        status: shownStatus(r),
        createdAt: r.createdAt,
        ageMinutes: Math.max(0, Math.floor((now.getTime() - Date.parse(r.createdAt)) / 60_000)),
        ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}),
        approver: r.approver,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.decisionBy ? { decisionBy: r.decisionBy } : {}),
        ...(r.decidedAt ? { decidedAt: r.decidedAt } : {}),
        ...(r.decidedVia ? { decidedVia: r.decidedVia } : {}),
        ...(r.consumedBy ? { consumedBy: r.consumedBy } : {}),
        args: argsOf(r),
      };
      if (r.status === "approved") {
        const grant = grantFor(fleet, r);
        view.signature = grantProblem(grant, anchor, now) ?? "valid";
        if (grant) view.grantId = grant.grantId;
      }
      return view;
    });
    return { result, events };
  });
}

export class GateDecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateDecisionError";
  }
}

/** Find one request by its id, with or without `approval:`, or by an unambiguous end of it */
function findApproval(records: ApprovalRecord[], id: string): ApprovalRecord {
  const wanted = id.trim();
  const gate = records.filter(isGateApproval);
  const exact = gate.filter((r) => r.id === wanted || shortId(r.id) === wanted);
  const matches =
    exact.length > 0 ? exact : gate.filter((r) => wanted.length >= 4 && r.id.endsWith(wanted));
  if (matches.length === 0) throw new GateDecisionError(`No gate approval "${id}".`);
  if (matches.length > 1)
    throw new GateDecisionError(`"${id}" matches ${matches.length} approvals; give the whole id.`);
  return matches[0];
}

export interface DecideApprovalInput {
  status: "approved" | "denied";
  /** `once` (default): the one call. `session` or `repo`: every call of the same class, kind and target for `minutes`. */
  scope?: GrantScope;
  /** Length of a `session` or `repo` grant; at most 24 hours */
  minutes?: number;
  /** The approver's passphrase; needed to approve, not to deny */
  passphrase?: string;
  /** An already unlocked key, instead of the passphrase */
  key?: UnlockedKey;
  note?: string;
  /** Channel the decision arrived through: `cli`, `dashboard`, ... */
  decidedVia: string;
  /** Who decides; defaults to the request's designated approver */
  decidedBy?: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}

export interface DecideApprovalResult {
  approval: ApprovalRecord;
  grant?: Grant;
}

/**
 * Decide a pending request. Approving signs a grant with the approver key,
 * which needs the passphrase: without it nothing is changed. Only the
 * request's designated approver or a member of its escalation path decides,
 * never the requesting session. A decision is recorded with who decided and
 * through which channel.
 *
 * This is the one entry for every channel. A dashboard calls it with the
 * passphrase the person typed and `decidedVia: "dashboard"`.
 */
export async function decideGateApproval(
  fleet: string,
  id: string,
  input: DecideApprovalInput
): Promise<DecideApprovalResult> {
  const now = input.now ?? new Date();
  const anchor = loadTrustAnchor(fleet, input.env);
  const scope = input.scope ?? "once";
  if (!["once", "session", "repo"].includes(scope))
    throw new GateDecisionError(`Unknown scope "${scope}". Scopes: once, session, repo.`);
  let key: UnlockedKey | undefined;
  if (input.status === "approved") {
    // The signature comes first: a wrong passphrase must leave the request as it is
    key = input.key ?? unlockApproverKey(fleet, input.passphrase ?? "");
    if (anchor && anchor.key.keyId !== key.keyId)
      throw new GateDecisionError(
        `The approver key ${key.keyId} is not the key the gate trusts (${anchor.key.keyId}, ${anchor.file}).`
      );
  }
  const settings = parseGateSettings((await loadFleetPolicy(fleet)).policy);
  if (scope !== "once") {
    const m = input.minutes;
    if (m !== undefined && !Number.isInteger(m))
      throw new GateDecisionError(
        `A ${scope} grant needs a whole number of --minutes, from 1 to ${GRANT_MAX_MINUTES} (24 hours).`
      );
    if (m === undefined || m < 1 || m > GRANT_MAX_MINUTES)
      throw new GateDecisionError(
        `A ${scope} grant needs --minutes between 1 and ${GRANT_MAX_MINUTES} (24 hours).`
      );
  }
  return withApprovals(fleet, async (store) => {
    const events: EventInput[] = stamp(await sweepExpired(fleet, store, now), now);
    let record = findApproval(await store.approvals.list(), id);
    if (record.status === "denied" && input.status === "approved" && isGateApproval(record)) {
      // A person changes their mind: the denied request is asked again in their name and
      // approved for one call. The denial itself stays and holds again after that call.
      if (scope !== "once")
        throw new GateDecisionError(
          "A denied request can only be approved once, for one call. Deny holds against grants; give the grant on another request."
        );
      record = {
        ...record,
        id: `approval:${newId("gate")}`,
        status: "pending",
        toolArgs: { ...record.toolArgs, lifts: record.id },
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + settings.pendingTtlMinutes * 60_000).toISOString(),
      };
      for (const field of ["decisionBy", "decidedAt", "decidedVia", "decisionNote"] as const)
        delete (record as Partial<ApprovalRecord>)[field];
      await store.approvals.create(record);
    }
    if (record.status !== "pending") {
      throw new GateDecisionError(`Approval ${shortId(record.id)} is already ${record.status}.`);
    }
    const decidedBy = (input.decidedBy ?? record.approver).trim();
    const designated = [record.approver, ...(record.escalationPath ?? [])]
      .filter((p): p is string => typeof p === "string" && p.trim() !== "")
      .map((p) => p.trim());
    if (decidedBy === record.actorDid.trim())
      throw new GateDecisionError("The requesting session cannot decide its own request.");
    if (!designated.includes(decidedBy))
      throw new GateDecisionError(
        `${decidedBy} is not a designated approver (${designated.join(", ")}).`
      );
    const args = argsOf(record);
    let grant: Grant | undefined;
    if (input.status === "approved" && key) {
      if (scope !== "once" && args.parts && args.parts.length > 1)
        throw new GateDecisionError(
          "This request covers several risky parts; it can only be approved once, not for a session or a repository."
        );
      const until =
        scope === "once" ? settings.approvedTtlMinutes : Math.floor(input.minutes as number);
      const body: GrantBody = {
        v: 1,
        grantId: scope === "once" ? grantIdOf(record.id) : newId("grant"),
        approvalId: record.id,
        scope,
        ...(scope === "once"
          ? { digest: args.digest, session: args.session }
          : {
              class: args.class,
              kind: args.kind,
              target: args.target ?? null,
              ...(args.dest !== undefined ? { dest: args.dest } : {}),
              // A grant for a session holds in the repository it was asked in
              repoId: args.repoId,
              ...(scope === "session" ? { session: args.session } : {}),
            }),
        harness: args.harness,
        issuedAt: now.toISOString(),
        notAfter: new Date(now.getTime() + until * 60_000).toISOString(),
        decidedBy,
        decidedVia: input.decidedVia,
      };
      grant = issueGrant(fleet, key, body);
    }
    let approval: ApprovalRecord | null;
    try {
      approval = await store.approvals.decide(record.id, {
        status: input.status,
        decisionBy: decidedBy,
        decidedAt: now.toISOString(),
        decidedVia: input.decidedVia,
        ...(input.note ? { decisionNote: input.note } : {}),
      });
      if (!approval) throw new GateDecisionError(`No gate approval "${id}".`);
      // A grant for a session or a repository answers the request for good: it is not waiting for one use
      if (grant && scope !== "once")
        approval =
          (await store.approvals.consume(record.id, {
            consumedBy: `grant:${grant.grantId}`,
            consumedAt: now.toISOString(),
          })) ?? approval;
    } catch (err) {
      if (grant) retireGrant(fleet, grant.grantId);
      throw err;
    }
    const actorDid = decidedBy;
    events.push({
      type: GATE_EVENTS.decided,
      actorDid,
      timestamp: now.toISOString(),
      payload: {
        approvalId: record.id,
        status: input.status,
        decidedBy,
        decidedVia: input.decidedVia,
        scope: input.status === "approved" ? scope : undefined,
        digest: args.digest,
        requester: record.actorDid,
        class: args.class,
        kind: args.kind,
        ...(args.target !== undefined ? { target: args.target } : {}),
        ...(input.note ? { note: redactText(input.note, 200) } : {}),
        ...(grant ? { grantId: grant.grantId, keyId: grant.keyId, notAfter: grant.notAfter } : {}),
      },
    });
    if (grant && scope !== "once")
      events.push({
        type: GATE_EVENTS.grantIssued,
        actorDid,
        timestamp: now.toISOString(),
        payload: {
          grantId: grant.grantId,
          approvalId: record.id,
          scope,
          class: args.class,
          kind: args.kind,
          target: args.target ?? null,
          repoId: args.repoId,
          ...(scope === "session" ? { session: args.session } : {}),
          ...(args.dest !== undefined ? { dest: args.dest } : {}),
          notAfter: grant.notAfter,
          keyId: grant.keyId,
          decidedBy,
          decidedVia: input.decidedVia,
        },
      });
    return { result: { approval, ...(grant ? { grant } : {}) }, events };
  });
}

/** A grant for a session or a repository as `status` and `approvals` show it */
export interface GrantView {
  grantId: string;
  scope: GrantScope;
  class?: string;
  kind?: string;
  target?: string | null;
  session?: string;
  repoId?: string;
  notAfter: string;
  minutesLeft: number;
  uses: number;
  /** Undefined when the grant is accepted; else why it is not */
  problem?: string;
}

/** The grants for a session or a repository that are in force or wrongly signed, with how often each was used */
export function listScopedGrants(
  fleet: string,
  ledger: readonly EventRecord[],
  options: { now?: Date; env?: NodeJS.ProcessEnv } = {}
): GrantView[] {
  const now = options.now ?? new Date();
  const anchor = loadTrustAnchor(fleet, options.env);
  const uses = new Map<string, number>();
  for (const e of ledger) {
    if (e.type !== GATE_EVENTS.grantUsed) continue;
    const id = String(e.payload.grantId);
    uses.set(id, (uses.get(id) ?? 0) + 1);
  }
  return listGrants(fleet)
    .filter(({ grant }) => grant === undefined || grant.scope !== "once")
    .map(({ file, grant }) => {
      const problem = grantProblem(grant, anchor, now);
      return {
        grantId: grant?.grantId ?? basename(file, ".json"),
        scope: grant?.scope ?? "session",
        ...(grant?.class !== undefined ? { class: grant.class } : {}),
        ...(grant?.kind !== undefined ? { kind: grant.kind } : {}),
        ...(grant?.target !== undefined ? { target: grant.target } : {}),
        ...(grant?.session !== undefined ? { session: grant.session } : {}),
        ...(grant?.repoId !== undefined ? { repoId: grant.repoId } : {}),
        notAfter: grant?.notAfter ?? "",
        minutesLeft: grant
          ? Math.max(0, Math.ceil((Date.parse(grant.notAfter) - now.getTime()) / 60_000))
          : 0,
        uses: uses.get(grant?.grantId ?? "") ?? 0,
        ...(problem !== undefined ? { problem } : {}),
      };
    });
}

/**
 * Take a grant back, by its id or by the id of the approval it answers. Needs
 * no passphrase: it only makes the gate stricter. An approval for one call that
 * has not run yet is closed with it and shows as `revoked`.
 */
export async function revokeGateGrant(
  fleet: string,
  id: string,
  options: { now?: Date; revokedBy?: string; revokedVia?: string } = {}
): Promise<Grant> {
  const now = options.now ?? new Date();
  return withApprovals(fleet, async (store) => {
    const records = await store.approvals.list();
    let grant = readGrant(fleet, id.trim());
    if (!grant) {
      // An approval id: the grant of that approval
      let record: ApprovalRecord | undefined;
      try {
        record = findApproval(records, id);
      } catch {
        throw new GateDecisionError(`No grant and no approval "${id}".`);
      }
      grant =
        grantFor(fleet, record) ??
        listGrants(fleet).find(({ grant: g }) => g?.approvalId === record.id)?.grant;
      if (!grant)
        throw new GateDecisionError(
          `Approval ${shortId(record.id)} is ${shownStatus(record)}: it has no grant in force.`
        );
    }
    const revoked = grant;
    if (!retireGrant(fleet, revoked.grantId))
      throw new GateDecisionError(`No grant "${revoked.grantId}".`);
    if (revoked.scope === "once")
      await store.approvals.consume(revoked.approvalId, {
        consumedBy: CLOSED_REVOKED,
        consumedAt: now.toISOString(),
      });
    return {
      result: revoked,
      events: [
        {
          type: GATE_EVENTS.grantRevoked,
          actorDid: options.revokedBy ?? "user:owner",
          timestamp: now.toISOString(),
          payload: {
            grantId: revoked.grantId,
            approvalId: revoked.approvalId,
            scope: revoked.scope,
            revokedVia: options.revokedVia ?? "cli",
          },
        },
      ],
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Modes, key and policy signature
// ─────────────────────────────────────────────────────────────────────────────

async function appendOne(fleet: string, event: EventInput): Promise<void> {
  await appendWorkspaceEvents(fleet, [event], undefined, { repairTornTail: true });
  chainSaw(fleet, [event]);
}

/**
 * Bring the index of the event log up to events the gate has just appended,
 * while the lock is still held: a used or revoked grant and a new policy
 * version are known before anything can be put back.
 */
function chainSaw(fleet: string, events: readonly { timestamp?: string }[]): void {
  const times = events.map((e) => Date.parse(e.timestamp ?? "")).filter(Number.isFinite);
  readChainIndex(fleet, new Date(times.length > 0 ? Math.max(...times) : Date.now()));
}

/**
 * True when the fleet has a private approver key. Throws when it has none
 * although a key is trusted or was pinned: the gate was set up, and a change
 * without the passphrase must not become possible by deleting one file.
 */
function requireKeyIfSetUp(fleet: string, env?: NodeJS.ProcessEnv): boolean {
  if (existsSync(approvalPaths(fleet).key)) return true;
  if (loadTrustAnchor(fleet, env) !== undefined || readChainIndex(fleet).keyIds.length > 0)
    throw new ApproverKeyError(
      "The approver key file (gate/approver-key.json) is missing, and this fleet was set up with one. Restore it from a backup; nothing was changed."
    );
  return false;
}

/**
 * Sign the policy with the next version: one above the highest the event log
 * and the signature on disk know. Returns the signature and the event that
 * records it; the caller appends the event.
 */
function signNext(
  fleet: string,
  key: UnlockedKey,
  policy: unknown,
  now: Date
): { signed: ReturnType<typeof signPolicy>; event: EventInput } {
  const version =
    Math.max(readChainIndex(fleet, now).policyVersion, signedPolicyVersion(fleet)) + 1;
  const signed = signPolicy(fleet, key, policy, now, version);
  return {
    signed,
    event: {
      type: GATE_EVENTS.policySigned,
      actorDid: "user:owner",
      timestamp: now.toISOString(),
      payload: { keyId: key.keyId, policySha256: signed.policySha256, version },
    },
  };
}

/**
 * Create the approver key (or replace it), record its public half in the
 * hash-chained log and sign the policy with it. Replacing needs the old
 * passphrase. Grants signed with a replaced key are no longer accepted.
 */
export async function initApproverKey(
  fleet: string,
  passphrase: string,
  options: { rotateFrom?: string; now?: Date } = {}
): Promise<TrustedKey> {
  const now = options.now ?? new Date();
  const paths = approvalPaths(fleet);
  const had = existsSync(paths.key);
  let replaces: string[] = [];
  if (had) {
    if (options.rotateFrom === undefined)
      throw new ApproverKeyError(
        'There is an approver key already. Replace it with "awp gate key rotate".'
      );
    const old = unlockApproverKey(fleet, options.rotateFrom);
    const previous = JSON.parse(readFileSync(paths.trust, "utf-8")) as TrustedKey;
    replaces = [...(previous.replaces ?? []), old.keyId];
  }
  const { policy } = await loadFleetPolicy(fleet);
  const key = createApproverKey(fleet, passphrase, { now, replaces });
  const unlocked = unlockApproverKey(fleet, passphrase);
  const { event } = signNext(fleet, unlocked, policy, now);
  await withStoreLock(fleet, async () => {
    await appendWorkspaceEvents(
      fleet,
      [
        {
          type: GATE_EVENTS.keyPinned,
          actorDid: "user:owner",
          timestamp: now.toISOString(),
          payload: { keyId: key.keyId, publicKey: key.publicKey, replaces },
        },
        event,
      ],
      undefined,
      { repairTornTail: true }
    );
    // The key pinned now is the newest, also when the index remembers one the log has lost
    forgetChainKeys(fleet, now);
  });
  return key;
}

/** Sign the fleet policy as it is on disk, after an edit by hand */
export async function signFleetPolicy(
  fleet: string,
  passphrase: string,
  now: Date = new Date()
): Promise<{ keyId: string; policySha256: string; version: number }> {
  const key = unlockApproverKey(fleet, passphrase);
  const { policy } = await loadFleetPolicy(fleet);
  parseGateSettings(policy);
  const { signed, event } = signNext(fleet, key, policy, now);
  await withStoreLock(fleet, () => appendOne(fleet, event));
  return { keyId: key.keyId, policySha256: signed.policySha256, version: signed.version };
}

/**
 * Set the mode of a class or kind in the fleet policy: validated, written in
 * one step, signed and recorded. Once there is an approver key, every change
 * needs its passphrase; `enforce` needs a key to exist.
 */
export async function setFleetMode(
  fleet: string,
  key: string,
  mode: GateMode,
  options: { passphrase?: string; now?: Date; env?: NodeJS.ProcessEnv } = {}
): Promise<{ previous: GateMode; settings: GateSettings }> {
  const now = options.now ?? new Date();
  checkModeKey(key);
  if (key.split("/")[0] === GATE_TAMPER_CLASS)
    throw new Error(
      `${GATE_TAMPER_CLASS} has no mode of its own: it is enforced as soon as any other class is.`
    );
  const paths = gatePaths(fleet);
  const hasKey = requireKeyIfSetUp(fleet, options.env);
  if (!hasKey && mode === "enforce")
    throw new ApproverKeyError(
      'Enforcing needs an approver key: without one nobody could approve. Run "awp gate key init" first.'
    );
  const unlocked = hasKey ? unlockApproverKey(fleet, options.passphrase ?? "") : undefined;
  return withStoreLock(fleet, async () => {
    const { policy } = await loadFleetPolicy(fleet);
    const before = parseGateSettings(policy);
    const [cls, kind] = key.split("/");
    const previous =
      kind === undefined ? (before.modes[cls] ?? "shadow") : modeOf(before, cls, kind);
    const raw = policy as PartialGovernancePolicy & { gate?: Record<string, unknown> };
    const modes = { ...((raw.gate?.modes as Record<string, GateMode> | undefined) ?? {}) };
    modes[key] = mode;
    const next = { ...raw, gate: { ...(raw.gate ?? {}), modes } };
    const settings = parseGateSettings(next);
    await atomicWriteFile(paths.policy, JSON.stringify(next, null, 2) + "\n");
    const signature = unlocked ? signNext(fleet, unlocked, next, now) : undefined;
    if (signature) await appendOne(fleet, signature.event);
    await appendOne(fleet, {
      type: GATE_EVENTS.modeSet,
      actorDid: "user:owner",
      timestamp: now.toISOString(),
      payload: {
        scope: "fleet",
        key,
        mode,
        previous,
        policy: describePolicy(next).ref,
        ...(unlocked ? { keyId: unlocked.keyId } : {}),
      },
    });
    return { previous, settings };
  });
}

/**
 * Set a mode for one project. The entry is written into the signed fleet
 * policy, keyed by the project's directory and with its repository, so nothing
 * inside the project (a checkout, a stash, a clean) can take it back; it needs
 * the approver's passphrase in both directions. A project can only add
 * `enforce`: setting `shadow` removes its entry and leaves the fleet's mode in
 * force. A project's own `.awp/gate.json` is still read and can add more.
 */
export async function setProjectMode(
  fleet: string,
  projectDir: string,
  key: string,
  mode: GateMode,
  options: { passphrase?: string; now?: Date; env?: NodeJS.ProcessEnv } = {}
): Promise<{ projectDir: string; stillEnforcedBy?: string }> {
  const now = options.now ?? new Date();
  checkModeKey(key);
  if (key.split("/")[0] === GATE_TAMPER_CLASS)
    throw new Error(`${GATE_TAMPER_CLASS} has no mode of its own.`);
  const hasKey = requireKeyIfSetUp(fleet, options.env);
  if (!hasKey && mode === "enforce")
    throw new ApproverKeyError(
      'Enforcing needs an approver key: without one nobody could approve. Run "awp gate key init" first.'
    );
  const unlocked = hasKey ? unlockApproverKey(fleet, options.passphrase ?? "") : undefined;
  let dir = resolve(projectDir);
  try {
    dir = realpathSync(dir);
  } catch {
    // A directory that is not there yet: its path as given
  }
  return withStoreLock(fleet, async () => {
    const { policy } = await loadFleetPolicy(fleet);
    parseGateSettings(policy);
    const raw = policy as PartialGovernancePolicy & { gate?: Record<string, unknown> };
    const projects = {
      ...((raw.gate?.projects as GateSettings["projects"] | undefined) ?? {}),
    };
    const modes = { ...(projects[dir]?.modes ?? {}) };
    if (mode === "enforce") modes[key] = "enforce";
    else delete modes[key];
    if (Object.keys(modes).length === 0) delete projects[dir];
    else projects[dir] = { repoId: repoIdentity(dir), modes };
    const next = { ...raw, gate: { ...(raw.gate ?? {}), projects } };
    parseGateSettings(next);
    await atomicWriteFile(gatePaths(fleet).policy, JSON.stringify(next, null, 2) + "\n");
    const signature = unlocked ? signNext(fleet, unlocked, next, now) : undefined;
    if (signature) await appendOne(fleet, signature.event);
    await appendOne(fleet, {
      type: GATE_EVENTS.modeSet,
      actorDid: "user:owner",
      timestamp: now.toISOString(),
      payload: {
        scope: "project",
        projectDir: dir,
        key,
        mode,
        policy: describePolicy(next).ref,
        ...(unlocked ? { keyId: unlocked.keyId } : {}),
      },
    });
    // The project's own file may still enforce it
    let own: ReturnType<typeof loadProjectGate>;
    try {
      own = loadProjectGate(dir);
    } catch {
      own = undefined;
    }
    const still =
      mode === "shadow" &&
      own?.file !== undefined &&
      modeOf(parseGateSettings({}), key.split("/")[0], key.split("/")[1] ?? "", own) === "enforce";
    return { projectDir: dir, ...(still ? { stillEnforcedBy: own?.file } : {}) };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Evidence: what enforce would have done, and what it did
// ─────────────────────────────────────────────────────────────────────────────

/** Replay of the recorded shadow observations of one class under enforce */
export interface ReplayClass {
  class: string;
  /** Tool calls that would have needed a person */
  asks: number;
  asksPerDay: number | null;
  /** Of those, how many a grant of that scope and length would have covered */
  covered: Record<"session15" | "session60" | "repo15" | "repo60", number>;
  /** Minutes sessions would have spent blocked without grants, at `assumedResponseMinutes` per ask */
  blockedMinutes: number;
}

export interface GateReplay {
  assumedResponseMinutes: number;
  classes: ReplayClass[];
}

/**
 * What an enforcing gate would have done with the recorded shadow
 * observations: how often it would have asked per class, and how many of those
 * asks a grant for the session or the repository of 15 or 60 minutes, given at
 * the first ask, would have covered. The blocked time is an estimate: every
 * ask that no grant covers is counted with `assumedResponseMinutes`.
 */
export function replayEnforce(
  events: readonly EventRecord[],
  since: Date,
  now: Date = new Date(),
  assumedResponseMinutes = 5
): GateReplay {
  interface Ask {
    at: number;
    class: string;
    session: string;
    repo: string;
    key: string;
  }
  const seen = new Set<string>();
  const asks: Ask[] = [];
  let first = now.getTime();
  for (const [index, e] of events.entries()) {
    if (e.type !== GATE_EVENT) continue;
    const at = Date.parse(e.timestamp);
    if (at < since.getTime() || at > now.getTime()) continue;
    first = Math.min(first, at);
    const p = e.payload;
    if (p.verdict !== "require_approval") continue;
    const call =
      typeof p.toolUseId === "string" && p.toolUseId !== ""
        ? `${String(p.sessionId)}\u0000${p.toolUseId}\u0000${String(p.class)}`
        : `\u0000${index}`;
    if (seen.has(call)) continue;
    seen.add(call);
    asks.push({
      at,
      class: String(p.class),
      session: String(p.sessionId),
      repo: String(p.repo ?? p.projectDir),
      key: `${String(p.class)}/${String(p.kind)}\u0000${String(p.target ?? "")}`,
    });
  }
  asks.sort((a, b) => a.at - b.at);
  const days = (now.getTime() - Math.max(since.getTime(), first)) / 86_400_000;
  const covered = (cls: string, by: "session" | "repo", windowMinutes: number): number => {
    const open = new Map<string, number>();
    let n = 0;
    for (const ask of asks) {
      if (ask.class !== cls) continue;
      const key = `${ask.key}\u0000${by === "session" ? ask.session : ask.repo}`;
      const until = open.get(key);
      if (until !== undefined && ask.at <= until) n++;
      else open.set(key, ask.at + windowMinutes * 60_000);
    }
    return n;
  };
  const classes = [...new Set(asks.map((a) => a.class))].sort().map((cls) => {
    const total = asks.filter((a) => a.class === cls).length;
    return {
      class: cls,
      asks: total,
      asksPerDay: days >= 1 ? Math.round((total / days) * 10) / 10 : null,
      covered: {
        session15: covered(cls, "session", 15),
        session60: covered(cls, "session", 60),
        repo15: covered(cls, "repo", 15),
        repo60: covered(cls, "repo", 60),
      },
      blockedMinutes: total * assumedResponseMinutes,
    };
  });
  return { assumedResponseMinutes, classes };
}

/** What the enforcing gate did, from its events and counters */
export interface EnforcementSummary {
  /** Enforced parts by decision: allow, approved, grant, blocked, ask, deny */
  decisions: Record<string, number>;
  /** Enforced calls let through because the gate could not decide, by class */
  failOpen: { total: number; byClass: Record<string, number>; last?: string };
  /** Enforced calls stopped because the gate could not decide, by class */
  failClosed: { total: number; byClass: Record<string, number>; last?: string };
  /** Decisions without a valid signature that were not honoured */
  ignoredDecisions: number;
  lastTamper?: { at: string; kind: string; target?: string; summary: string; session: string };
  tamperAttempts: number;
}

/**
 * Summarise the enforcement events since `since`. Fail-opens and fail-closeds
 * are counted from the tally, which is written without a lock and so also
 * holds those the event log could not take.
 */
export function summarizeEnforcement(
  events: readonly EventRecord[],
  tallyDays: Record<string, Record<string, number>>,
  since: Date,
  now: Date = new Date()
): EnforcementSummary {
  const summary: EnforcementSummary = {
    decisions: {},
    failOpen: { total: 0, byClass: {} },
    failClosed: { total: 0, byClass: {} },
    ignoredDecisions: 0,
    tamperAttempts: 0,
  };
  for (const e of events) {
    const at = Date.parse(e.timestamp);
    if (at < since.getTime() || at > now.getTime()) continue;
    const p = e.payload;
    if (e.type === GATE_EVENTS.enforced) {
      const decision = String(p.decision);
      summary.decisions[decision] = (summary.decisions[decision] ?? 0) + 1;
      if (p.class === GATE_TAMPER_CLASS) {
        summary.tamperAttempts++;
        summary.lastTamper = {
          at: e.timestamp,
          kind: String(p.kind),
          ...(typeof p.target === "string" ? { target: p.target } : {}),
          summary: String(p.summary),
          session: String(p.sessionId),
        };
      }
    } else if (e.type === GATE_EVENTS.ignored) summary.ignoredDecisions++;
    else if (e.type === GATE_EVENTS.failOpen) summary.failOpen.last = e.timestamp;
    else if (e.type === GATE_EVENTS.failClosed) summary.failClosed.last = e.timestamp;
  }
  const day = (d: Date): string =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  for (const [name, counts] of Object.entries(tallyDays)) {
    if (name < day(since) || name > day(now)) continue;
    for (const [line, n] of Object.entries(counts)) {
      for (const [prefix, into] of [
        [TALLY_FAIL_OPEN, summary.failOpen],
        [TALLY_FAIL_CLOSED, summary.failClosed],
      ] as const) {
        // Calls are counted once; a call with parts in two classes is in both classes' counts
        if (line === `${prefix}${TALLY_CALL}`) into.total += n;
        if (!line.startsWith(`${prefix}:`)) continue;
        const cls = line.slice(prefix.length + 1);
        into.byClass[cls] = (into.byClass[cls] ?? 0) + n;
      }
    }
  }
  return summary;
}

/** Every event of the gate in the fleet workspace's log, oldest first; a cut-off last line is skipped */
export function readGateEvents(fleet: string): EventRecord[] {
  let text: string;
  try {
    text = readFileSync(join(fleet, ".awp", "store", "events.jsonl"), "utf-8");
  } catch {
    return [];
  }
  const out: EventRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"GATE_')) continue;
    try {
      const event = JSON.parse(line) as EventRecord;
      if (typeof event.type === "string" && event.type.startsWith("GATE_")) out.push(event);
    } catch {
      // A cut-off line: `readObservations` reports it
    }
  }
  return out;
}

/** The observations of the fleet workspace, read past damaged lines */
export interface LenientLedger {
  events: EventRecord[];
  tornLastLine: boolean;
  /** Numbers of the lines, counted from 1, that are not events and were skipped */
  damagedLines: number[];
}

/**
 * Read the shadow observations like `readObservations`, but go on past a line
 * that is not an event: for `status` and `report` of a gate that enforces,
 * which have to keep showing what waits and what failed when the log has one
 * bad line in it.
 */
export function readObservationsLenient(fleet: string): LenientLedger {
  let text: string;
  try {
    text = readFileSync(join(fleet, ".awp", "store", "events.jsonl"), "utf-8");
  } catch {
    return { events: [], tornLastLine: false, damagedLines: [] };
  }
  const lines = text.split("\n");
  const out: LenientLedger = { events: [], tornLastLine: false, damagedLines: [] };
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    let event: EventRecord | null = null;
    try {
      event = JSON.parse(lines[i]) as EventRecord | null;
    } catch {
      // Handled below
    }
    if (event === null || typeof event !== "object" || typeof event.timestamp !== "string") {
      if (i === lines.length - 1) out.tornLastLine = true;
      else out.damagedLines.push(i + 1);
      continue;
    }
    if (event.type === GATE_EVENT && event.payload !== null && typeof event.payload === "object")
      out.events.push(event);
  }
  return out;
}

/**
 * Approver keys that were created without the passphrase of the key before
 * them: a `GATE_KEY_PINNED` that does not name its predecessor in `replaces`.
 * A person who did not set the gate up again should read this as an alarm.
 */
export function keyResets(
  events: readonly EventRecord[]
): { at: string; keyId: string; previous: string }[] {
  const out: { at: string; keyId: string; previous: string }[] = [];
  let previous: string | undefined;
  for (const e of events) {
    if (e.type !== GATE_EVENTS.keyPinned || typeof e.payload.keyId !== "string") continue;
    const replaces = Array.isArray(e.payload.replaces) ? e.payload.replaces : [];
    if (previous !== undefined && previous !== e.payload.keyId && !replaces.includes(previous))
      out.push({ at: e.timestamp, keyId: e.payload.keyId, previous });
    previous = e.payload.keyId;
  }
  return out;
}
