/**
 * Live `SocietyStore` read view and HitL approval triage helpers for `awp-dashboard`.
 *
 * Uses `withWorkspaceStore` so setting `AWP_STORE_URL` (`sqlite://...` or
 * `postgres://...`) points directly at the live governance database while
 * preserving the existing file-based workspace path when unset.
 */

import { ApprovalDecisionError, PolicyEngine } from "@agent-workspace/agent";
import {
  withWorkspaceStore,
  type AgentRecord,
  type ApprovalRecord,
  type ApprovalStatus,
  type EventRecord,
  type ProposalRecord,
  type SocietyStore,
} from "@agent-workspace/store";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { approvalDecider } from "./review";

/** Active persistence backing mode detected by the dashboard. */
export interface DashboardStoreMode {
  mode: "live-store" | "workspace-files";
  storeUrlConfigured: boolean;
  workspaceRoot: string;
}

/** Live governance overview snapshot read from `SocietyStore`. */
export interface LiveGovernanceOverview {
  storeMode: DashboardStoreMode;
  agents: {
    total: number;
    active: number;
    quarantined: number;
    suspended: number;
    retired: number;
    items: AgentRecord[];
  };
  approvals: {
    pending: number;
    approved: number;
    denied: number;
    expired: number;
    consumed: number;
    items: ApprovalRecord[];
  };
  proposals: {
    open: number;
    total: number;
    items: ProposalRecord[];
  };
  events: {
    totalChecked: number;
    chainValid: boolean;
    recent: EventRecord[];
  };
}

function getWorkspaceRoot(): string {
  return process.env.AWP_WORKSPACE || process.cwd();
}

/**
 * Another workspace than `AWP_WORKSPACE` to read approvals from and decide
 * them in, such as the gate's fleet workspace. With `ignoreEnvStore` its own
 * files are used even when `AWP_STORE_URL` is set.
 */
export interface ApprovalWorkspace {
  root: string;
  ignoreEnvStore?: boolean;
}

/**
 * Report whether the dashboard is connected to a live `SocietyStore` URL or
 * file-backed workspace snapshots.
 */
export function getDashboardStoreMode(): DashboardStoreMode {
  const storeUrlConfigured = Boolean(process.env.AWP_STORE_URL?.trim());
  return {
    mode: storeUrlConfigured ? "live-store" : "workspace-files",
    storeUrlConfigured,
    workspaceRoot: getWorkspaceRoot(),
  };
}

/**
 * List HitL approval records from the active `SocietyStore`.
 */
export async function readLiveApprovals(
  status?: ApprovalStatus,
  storeOverride?: SocietyStore,
  workspace?: ApprovalWorkspace
): Promise<ApprovalRecord[]> {
  return withWorkspaceStore(
    workspace?.root ?? getWorkspaceRoot(),
    (store) => store.approvals.list(status ? { status } : undefined),
    workspace
      ? // Only the approvals: the fleet workspace's event log can be long
        { store: storeOverride, sections: ["approvals"], ignoreEnvStore: workspace.ignoreEnvStore }
      : { store: storeOverride }
  );
}

/**
 * The workspace's event log ends in a line a writer cut off. The store will not
 * load it; the next append (the gate's next recorded call) sets the line aside.
 */
export class LedgerIncompleteError extends Error {
  constructor() {
    super(
      "The ledger's last line is incomplete (a writer was stopped mid-line); it repairs itself at the next recorded call. Nothing was decided; try again then."
    );
    this.name = "LedgerIncompleteError";
  }
}

/** True when the event log's last line has no line end and is not an event */
async function lastLineIncomplete(root: string): Promise<boolean> {
  const handle = await open(join(root, ".awp", "store", "events.jsonl"), "r").catch(() => null);
  if (!handle) return false;
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const length = Math.min(size, 1024 * 1024);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    if (buffer[length - 1] === 0x0a) return false;
    const last = buffer.toString("utf-8", buffer.lastIndexOf(0x0a) + 1);
    try {
      JSON.parse(last);
      return false;
    } catch {
      return true;
    }
  } finally {
    await handle.close();
  }
}

/**
 * A request past its `expiresAt` is not decided. The policy engine does not
 * check expiry when it decides (a follow-up there); the dashboard refuses
 * before it is asked.
 */
export class ApprovalExpiredError extends Error {
  constructor(id: string, expiresAt: string) {
    super(`Approval "${id}" expired at ${expiresAt}; it can no longer be decided`);
    this.name = "ApprovalExpiredError";
  }
}

/**
 * Record a human operator's HitL approval decision (`approved` or `denied`)
 * through `PolicyEngine.decideApproval` so `APPROVAL_DECIDED` is appended to
 * the SHA-256 hash-chained `EventLog`.
 *
 * The dashboard has no login, so it decides on behalf of the request's
 * designated approver (see `approvalDecider`) unless `decisionBy` names another
 * member of the approver set, and marks the decision `decidedVia: "dashboard"`.
 * Throws `ApprovalDecisionError` when the engine refuses the decider or the
 * request is routed only to its requester.
 */
export async function decideLiveApproval(
  params: {
    approvalId: string;
    status: "approved" | "denied";
    decisionBy?: string;
    decisionNote?: string;
  },
  storeOverride?: SocietyStore,
  workspace?: ApprovalWorkspace
): Promise<ApprovalRecord | null> {
  try {
    return await decideInStore(params, storeOverride, workspace);
  } catch (error) {
    // A cut-off last line fails the store's load with a parse error
    if (!storeOverride && (await lastLineIncomplete(workspace?.root ?? getWorkspaceRoot())))
      throw new LedgerIncompleteError();
    throw error;
  }
}

async function decideInStore(
  params: Parameters<typeof decideLiveApproval>[0],
  storeOverride?: SocietyStore,
  workspace?: ApprovalWorkspace
): Promise<ApprovalRecord | null> {
  const outcome = await withWorkspaceStore(
    workspace?.root ?? getWorkspaceRoot(),
    async (store) => {
      const engine = new PolicyEngine({ store });
      try {
        let decisionBy = params.decisionBy;
        const pending = await store.approvals.get(params.approvalId);
        if (!pending) return { approval: null };
        if (pending.status === "pending" && pending.expiresAt && Date.parse(pending.expiresAt) <= Date.now())
          throw new ApprovalExpiredError(pending.id, pending.expiresAt);
        if (decisionBy === undefined) {
          const decider = approvalDecider(pending);
          if (!decider) {
            throw new ApprovalDecisionError(
              `Approval "${pending.id}" cannot be decided here: it is routed only to the requesting agent ${pending.actorDid}`
            );
          }
          decisionBy = decider;
        }
        const approval = await engine.decideApproval(params.approvalId, {
          status: params.status,
          decisionBy,
          decisionNote: params.decisionNote,
          decidedVia: "dashboard",
        });
        return { approval };
      } catch (error) {
        // Rethrown below, after a file-backed session has persisted the refusal event
        return { error };
      }
    },
    // File-backed workspaces only persist sessions opened with `mutate`
    {
      store: storeOverride,
      mutate: true,
      sections: ["approvals", "events"],
      ignoreEnvStore: workspace?.ignoreEnvStore,
    }
  );
  if ("error" in outcome) throw outcome.error;
  return outcome.approval;
}

/**
 * Read a unified live governance snapshot (agents, HitL approvals, proposals,
 * recent hash-chained EventLog entries) from `SocietyStore`.
 */
export async function readLiveGovernanceOverview(
  storeOverride?: SocietyStore
): Promise<LiveGovernanceOverview> {
  const storeMode = getDashboardStoreMode();
  return withWorkspaceStore(
    getWorkspaceRoot(),
    async (store) => {
      const [agents, approvals, proposals, allEvents, chain] = await Promise.all([
        store.agents.list(),
        store.approvals.list(),
        store.proposals.list(),
        store.events.list(),
        store.events.verifyChain(),
      ]);

      const recentEvents = allEvents.slice(-50).reverse();

      return {
        storeMode,
        agents: {
          total: agents.length,
          active: agents.filter((a) => a.status === "active").length,
          quarantined: agents.filter((a) => a.status === "quarantined").length,
          suspended: agents.filter((a) => a.status === "suspended").length,
          retired: agents.filter((a) => a.status === "retired").length,
          items: agents,
        },
        approvals: {
          pending: approvals.filter((a) => a.status === "pending").length,
          approved: approvals.filter((a) => a.status === "approved").length,
          denied: approvals.filter((a) => a.status === "denied").length,
          expired: approvals.filter((a) => a.status === "expired").length,
          consumed: approvals.filter((a) => a.status === "consumed").length,
          items: approvals,
        },
        proposals: {
          open: proposals.filter((p) => p.status === "open").length,
          total: proposals.length,
          items: proposals,
        },
        events: {
          totalChecked: chain.checkedCount,
          chainValid: chain.valid,
          recent: recentEvents,
        },
      };
    },
    { store: storeOverride }
  );
}
