/**
 * The seam between the Gate section's approvals queue and whatever records
 * and decides gate approvals. Server only.
 *
 * Two modes, told apart by `gateMode`:
 *
 * - `shadow` (a fleet without an approver key, nothing enforced): the
 *   approvals store of the fleet workspace, through the same server code as
 *   the Human oversight page (`readLiveApprovals`, `decideLiveApproval`): the
 *   policy engine decides, it refuses a decider outside the approver and
 *   escalation path and the requesting agent, a request routed only to its
 *   requester is not decidable, a decision is final (a second one is refused)
 *   and an approval authorizes one execution.
 * - `signed` (the fleet has an approver key, or something is enforced): the
 *   gate's own backend, the functions `awp gate approve`, `deny` and `revoke`
 *   call (`decideGateApproval`, `revokeGateGrant`), with the key unlocked by
 *   the passphrase the person typed (`passphrase.ts`). Every decision needs the
 *   passphrase, denying and revoking too: any process of the user can post to
 *   this server, and without the passphrase it changes nothing. Listing only
 *   reads; the expiries that are due are recorded by the next hook run or
 *   decision, and shown as expired meanwhile.
 *
 * The queue UI and the API routes only see `GateApprovals` and the types of
 * `queue.ts`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isPastExpiry } from "@agent-workspace/agent";
import { withWorkspaceStore, type ApprovalRecord, type SocietyStore } from "@agent-workspace/store";
import {
  approvalPaths,
  grantProblem,
  loadTrustAnchor,
  readGrant,
  SYSTEM_TRUST_FILE,
  type TrustAnchor,
} from "@agent-workspace/utils/gate-approval";
import {
  decideGateApproval,
  GATE_DEFAULTS,
  GateDecisionError,
  grantIdOf,
  isGateApproval,
  listScopedGrants,
  parseGateSettings,
  readPolicySync,
  revokeGateGrant,
} from "@agent-workspace/cli/gate-enforce";
import { decideLiveApproval, readLiveApprovals } from "@/lib/governance";
import { approvalDecider } from "@/lib/review";
import { gatePaths } from "./fleet";
import { gateLogFacts } from "./log-index";
import { PassphraseError, unlockForDecision } from "./passphrase";
import type { GateApprovalItem, GateCallView, GateGrantItem } from "./queue";

export type { GateApprovalItem, GateGrantItem } from "./queue";

/**
 * How decisions are made. `shadow`: unsigned, through the policy engine, as
 * before enforce mode existed. `signed`: signed with the approver key, which
 * the gate requires once the fleet has a key or enforces anything.
 */
export type GateMode = "shadow" | "signed";

/**
 * Why `fleet` needs signed decisions, or [] when nothing says so. Any trace of
 * a gate that was set up to sign counts, also a damaged one: a fleet whose key
 * files were deleted, or whose policy was damaged or edited back to shadow,
 * is still held by its enforcing hook (the event log pinned the key), and an
 * unsigned decision there would be ignored, or worse, taken for a way past
 * the passphrase. The cheap checks come first; the event log is read last.
 */
export async function signedReasons(fleet: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const paths = approvalPaths(fleet);
  const system = env.AWP_GATE_TRUST_FILE || SYSTEM_TRUST_FILE;
  for (const [file, why] of [
    [paths.key, "the fleet has an approver key file (gate/approver-key.json)"],
    [paths.trust, "the fleet has a trusted key file (gate/approver.json)"],
    [system, `a trusted key file exists at ${system}`],
    [paths.policySignature, "the policy is signed (gate/policy.sig.json)"],
  ] as const)
    if (existsSync(file)) return [why];
  if (existsSync(gatePaths(fleet).policy)) {
    let settings: ReturnType<typeof parseGateSettings>;
    try {
      settings = parseGateSettings(readPolicySync(fleet));
    } catch {
      return ["the fleet policy (gate/policy.json) cannot be read"];
    }
    if (
      [settings.modes, ...Object.values(settings.projects).map((p) => p.modes)].some((modes) =>
        Object.values(modes).includes("enforce")
      )
    )
      return ["the fleet policy enforces a class"];
  }
  // What the gate's chain index remembers, even of a log that was cut back
  try {
    const chain = JSON.parse(readFileSync(join(fleet, "gate", "chain.json"), "utf-8")) as { keyIds?: unknown; policyVersion?: unknown };
    if ((Array.isArray(chain.keyIds) && chain.keyIds.length > 0) || (typeof chain.policyVersion === "number" && chain.policyVersion > 0))
      return ["the gate's chain index (gate/chain.json) remembers a pinned key or a signed policy"];
  } catch {
    // None, or damaged: the hook does not believe it either
  }
  try {
    const facts = await gateLogFacts(fleet);
    if (facts.pinnedKey) return [`the event log pinned approver key ${facts.pinnedKey}`];
    if (facts.policySigned) return ["the event log recorded a signed policy"];
  } catch (err) {
    return [err instanceof Error ? err.message : "the event log cannot be read"];
  }
  return [];
}

export async function gateMode(fleet: string, env: NodeJS.ProcessEnv = process.env): Promise<GateMode> {
  return (await signedReasons(fleet, env)).length > 0 ? "signed" : "shadow";
}

/**
 * Why decisions cannot be signed here, before any passphrase is asked for: the
 * approver key file is missing or cannot be read in a fleet set up to sign.
 * Names what is missing and what a person runs; null when the key file is there.
 */
export async function approverKeyProblem(fleet: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const file = approvalPaths(fleet).key;
  let problem: string | undefined;
  if (!existsSync(file)) problem = "the approver key file gate/approver-key.json is missing";
  else
    try {
      const key = JSON.parse(readFileSync(file, "utf-8")) as { kdf?: { name?: unknown }; cipher?: { name?: unknown } } | null;
      if (key?.kdf?.name !== "scrypt" || key.cipher?.name !== "aes-256-gcm")
        problem = "the approver key file gate/approver-key.json cannot be read as an approver key";
    } catch {
      problem = "the approver key file gate/approver-key.json cannot be read as an approver key";
    }
  if (problem === undefined) return null;
  const [why] = await signedReasons(fleet, env);
  return (
    `Decisions here must be signed (${why}), and ${problem}. Nothing was changed. ` +
    "Restore gate/approver-key.json from a backup; or, to start over with a new key, remove it and run " +
    '"awp gate key init" in your own terminal (requests and grants signed with the old key are void).'
  );
}

/** Minutes after which the queue marks a request as waiting long: `AWP_DASHBOARD_WAIT_ALERT_MINUTES`, default 10 */
export function waitAlertMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.AWP_DASHBOARD_WAIT_ALERT_MINUTES);
  return Number.isFinite(value) && value > 0 ? value : 10;
}

/** How long a denial holds (`gate.deniedTtlMinutes` of the fleet policy) */
export function deniedTtlMinutes(fleet: string): number {
  try {
    return parseGateSettings(readPolicySync(fleet)).deniedTtlMinutes;
  } catch {
    return GATE_DEFAULTS.deniedTtlMinutes;
  }
}

/** A decision the queue sends */
export interface GateDecision {
  approvalId: string;
  status: "approved" | "denied";
  /** Required for a denial */
  reason?: string;
  // Signed mode
  /** The approver's passphrase, typed for this decision */
  passphrase?: unknown;
  /** `once` (default), `session` or `repo` */
  scope?: unknown;
  /** Length of a `session` or `repo` grant, 1 to 1440 */
  minutes?: unknown;
  /** The person confirmed that the whole line runs, when it holds more than the classified part */
  wholeLine?: unknown;
}

/** The decision is not well-formed (answered with 400) */
export class GateDecisionInputError extends Error {}

export interface GateApprovals {
  mode: GateMode;
  list(): Promise<GateApprovalItem[]>;
  /** The decided item; null when there is no such request */
  decide(decision: GateDecision): Promise<GateApprovalItem | null>;
  /** Signed mode: the session and repository grants in force. Throws `GateLogError` when the event log cannot be read. */
  grants(): Promise<GateGrantItem[]>;
  /** Signed mode: take a grant back, by its id or the id of the approval it answers */
  revoke(id: string, passphrase: unknown): Promise<{ grantId: string; approvalId: string; scope: string }>;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const sessionOf = (actorDid: string): string | undefined =>
  /^session:[^:]+:(.+)$/.exec(actorDid)?.[1];

/** The queue's view of an approval record; gate fields come from its tool arguments */
export function toGateItem(record: ApprovalRecord, now: Date = new Date()): GateApprovalItem {
  const args = record.toolArgs ?? {};
  // The engine's rule, so the queue shows as expired what deciding refuses as expired
  const expired = record.status === "pending" && isPastExpiry(record.expiresAt, now.getTime());
  return {
    id: record.id,
    status: record.status,
    expired,
    tool: record.toolName,
    capability: record.capability,
    class: text(args.class) ?? (record.capability.startsWith("gate:") ? record.capability.slice(5) : undefined),
    kind: text(args.kind),
    effect: text(args.effect),
    target: text(args.target),
    summary: text(args.summary),
    repo: text(args.repo),
    sessionId: text(args.sessionId) ?? sessionOf(record.actorDid),
    digest: text(args.digest),
    reason: record.reason,
    irreversible: record.irreversible,
    approver: record.approver,
    decider: approvalDecider(record),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    decidedAt: record.decidedAt,
    decisionBy: record.decisionBy,
    decisionNote: record.decisionNote,
    decidedVia: record.decidedVia,
    consumedAt: record.consumedAt,
    // The gate closes an approval it takes back, or that ran out unused, under these names
    ...(record.status === "consumed" && record.consumedBy === "system:gate:revoked"
      ? { closedUnused: "revoked" as const }
      : record.status === "consumed" && record.consumedBy === "system:gate:expired-unused"
        ? { closedUnused: "expired" as const }
        : {}),
  };
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The queue's view of a request of the signed gate: the whole call, the signature, the denial's end */
export function toSignedItem(
  fleet: string,
  record: ApprovalRecord,
  context: { now: Date; anchor: TrustAnchor | undefined; deniedTtlMinutes: number }
): GateApprovalItem {
  const item = toGateItem(record, context.now);
  if (!isGateApproval(record)) return item;
  const args = record.toolArgs ?? {};
  item.sessionId = text(args.session) ?? item.sessionId;
  if (typeof args.fullSummary === "string") {
    const call: GateCallView = {
      fullSummary: args.fullSummary,
      fullCut: num(args.fullCut),
      otherParts: num(args.otherParts),
    };
    if (Array.isArray(args.parts)) call.parts = args.parts as GateCallView["parts"];
    for (const key of ["dest", "projectDir", "gitBranch", "repoId", "policyReason", "lifts"] as const) {
      const value = text(args[key]);
      if (value !== undefined) call[key] = value;
    }
    item.call = call;
  }
  if (record.status === "approved") {
    const grant = readGrant(fleet, grantIdOf(record.id));
    const problem = grantProblem(grant, context.anchor, context.now);
    if (grant && problem === "expired") {
      // Ran out unused; the gate closes it as such at its next look
      item.signature = "valid";
      item.closedUnused = "expired";
    } else {
      item.signature = problem ?? "valid";
      if (grant && problem === undefined) {
        item.grantId = grant.grantId;
        item.grantUntil = grant.notAfter;
      }
    }
  } else if (record.status === "denied" && record.decidedAt) {
    const until = Date.parse(record.decidedAt) + context.deniedTtlMinutes * 60_000;
    if (Number.isFinite(until)) {
      item.deniedUntil = new Date(until).toISOString();
      item.denialInForce = context.now.getTime() < until;
    }
  } else if (record.status === "consumed" && record.consumedBy?.startsWith("grant:")) {
    item.answeredByGrant = record.consumedBy.slice("grant:".length);
  }
  return item;
}

const SCOPES = new Set(["once", "session", "repo"]);

/** The approvals of the fleet workspace (its own files, whatever `AWP_STORE_URL` says) */
export async function gateApprovals(fleet: string, storeOverride?: SocietyStore): Promise<GateApprovals> {
  const mode = await gateMode(fleet);
  return mode === "signed" ? signedApprovals(fleet, storeOverride) : shadowApprovals(fleet, storeOverride);
}

function signedApprovals(fleet: string, storeOverride?: SocietyStore): GateApprovals {
  const workspace = { root: fleet, ignoreEnvStore: true };
  const context = () => ({
    now: new Date(),
    anchor: loadTrustAnchor(fleet),
    deniedTtlMinutes: deniedTtlMinutes(fleet),
  });
  const requireKey = async () => {
    const problem = await approverKeyProblem(fleet);
    if (problem !== null) throw new PassphraseError(problem, 409);
  };
  return {
    mode: "signed",
    async list() {
      const records = await readLiveApprovals(undefined, storeOverride, workspace);
      const ctx = context();
      return records.map((r) => toSignedItem(fleet, r, ctx));
    },
    async decide(decision) {
      if (!decision.approvalId) throw new GateDecisionInputError("approvalId is required");
      if (decision.status !== "approved" && decision.status !== "denied")
        throw new GateDecisionInputError('status must be "approved" or "denied"');
      const reason = decision.reason?.trim();
      if (decision.status === "denied" && !reason)
        throw new GateDecisionInputError("A denial needs a reason");
      const scope = decision.scope ?? "once";
      let minutes: number | undefined;
      if (decision.status === "approved") {
        if (typeof scope !== "string" || !SCOPES.has(scope))
          throw new GateDecisionInputError('scope must be "once", "session" or "repo"');
        if (scope === "once") {
          if (decision.minutes !== undefined)
            throw new GateDecisionInputError("Minutes belong to a session or repository grant");
        } else {
          minutes = decision.minutes as number;
          if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
            throw new GateDecisionInputError(`A ${scope} grant needs minutes, a whole number from 1 to 1440 (24 hours)`);
        }
      }
      const records = await readLiveApprovals(undefined, storeOverride, workspace);
      const record = records.find((r) => r.id === decision.approvalId);
      if (!record) return null;
      if (!isGateApproval(record)) throw new GateDecisionInputError(`${record.id} is not a request of the gate`);
      const otherParts = num(record.toolArgs?.otherParts);
      if (decision.status === "approved" && otherParts > 0 && decision.wholeLine !== true)
        throw new GateDecisionInputError(
          `The line runs ${otherParts} more command${otherParts === 1 ? "" : "s"} besides the classified part, and approving lets the whole line run. ` +
            "Read the whole call and confirm that you approve all of it."
        );
      await requireKey();
      // Denying needs the passphrase here too: a session can post to this server, and must not decide anything
      const key = unlockForDecision(fleet, decision.passphrase);
      const { approval } = await decideGateApproval(fleet, record.id, {
        status: decision.status,
        ...(decision.status === "approved" ? { scope: scope as "once" | "session" | "repo", minutes, key } : {}),
        ...(reason ? { note: reason } : {}),
        decidedVia: "dashboard",
      });
      return toSignedItem(fleet, approval, context());
    },
    async grants() {
      // The uses come from the log read on from the last poll, not from reading the whole log each time
      const { uses } = await gateLogFacts(fleet);
      return listScopedGrants(fleet, []).map((g) => ({ ...g, uses: g.notAfter === "" ? 0 : (uses.get(g.grantId) ?? 0) }));
    },
    async revoke(id, passphrase) {
      if (!id.trim()) throw new GateDecisionInputError("id is required: a grant id or an approval id");
      await requireKey();
      unlockForDecision(fleet, passphrase);
      const grant = await revokeGateGrant(fleet, id, { revokedBy: "user:owner", revokedVia: "dashboard" });
      return { grantId: grant.grantId, approvalId: grant.approvalId, scope: grant.scope };
    },
  };
}

/**
 * True when `approvalId` in the workspace at `root` is a request of a gate
 * that requires signed decisions: the older approvals route refuses it,
 * because an unsigned decision of it would be ignored by the gate.
 */
export async function isSignedGateRequest(root: string, approvalId: string): Promise<boolean> {
  if ((await gateMode(root)) !== "signed") return false;
  const record = await withWorkspaceStore(root, (store) => store.approvals.get(approvalId), {
    sections: ["approvals"],
    ignoreEnvStore: true,
  }).catch(() => null);
  return record !== null && isGateApproval(record);
}

function notSigned(): never {
  throw new GateDecisionInputError(
    "Revocation is only for a gate with an approver key: grants exist only when the gate signs its approvals."
  );
}

function shadowApprovals(fleet: string, storeOverride?: SocietyStore): GateApprovals {
  const workspace = { root: fleet, ignoreEnvStore: true };
  return {
    mode: "shadow",
    grants: async () => [],
    revoke: async () => notSigned(),
    async list() {
      const records = await readLiveApprovals(undefined, storeOverride, workspace);
      const now = new Date();
      return records.map((r) => toGateItem(r, now));
    },
    async decide(decision) {
      if (!decision.approvalId) throw new GateDecisionInputError("approvalId is required");
      if (decision.status !== "approved" && decision.status !== "denied")
        throw new GateDecisionInputError('status must be "approved" or "denied"');
      const reason = decision.reason?.trim();
      if (decision.status === "denied" && !reason)
        throw new GateDecisionInputError("A denial needs a reason");
      // The dashboard always decides on behalf of the designated approver, as the Human oversight page does
      const record = await decideLiveApproval(
        { approvalId: decision.approvalId, status: decision.status, decisionNote: reason || undefined },
        storeOverride,
        workspace
      );
      return record ? toGateItem(record) : null;
    },
  };
}

/**
 * The answer to a refusal on the signed path: a missing, wrong or too early
 * passphrase, or a decision the gate's backend refuses. Null for other errors.
 */
export function signedErrorResponse(err: unknown): Response | null {
  if (err instanceof PassphraseError)
    return Response.json(
      { error: err.message },
      {
        status: err.status,
        ...(err.retryAfterSeconds !== undefined ? { headers: { "retry-after": String(err.retryAfterSeconds) } } : {}),
      }
    );
  if (err instanceof GateDecisionError)
    return Response.json({ error: `${err.message} Nothing was changed.` }, { status: 409 });
  return null;
}
