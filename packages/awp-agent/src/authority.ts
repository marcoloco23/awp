import type { PolicyEngine, ActionApprovalRequest } from "./policy-engine.js";
import { aggregateEvidence, type EvidenceReport } from "@agent-workspace/utils";

export type AuthorityPolicy = "independent" | "weighted" | "guarded" | "adaptive" | "cautious";
export interface AuthorityInput {
  proposal: string;
  reports: readonly EvidenceReport[];
  now: number;
  weights: Readonly<Record<string, number>>;
  policy: AuthorityPolicy;
  /** Trusted caller marks actions that cannot be automated. */
  requireHuman?: boolean;
}
export interface AuthorityRoute {
  route: "agent" | "evidence" | "human";
  action: string | null;
  reason: string;
}
/** Select an action before runtime approval checks. No truth labels or future observations. */
export function routeAuthority(input: AuthorityInput): AuthorityRoute {
  const { proposal, reports, now, weights, policy } = input;
  if (!proposal.trim()) throw Error("Missing proposal");
  const hold = (reason: string): AuthorityRoute => ({ route: "human", action: null, reason });
  const agent = (reason: string): AuthorityRoute => ({ route: "agent", action: proposal, reason });
  const bind = (action: string): AuthorityRoute => ({
    route: "evidence",
    action,
    reason: "binding evidence",
  });
  if (input.requireHuman) return hold("mandatory review");
  if (policy === "independent") return agent("independent control");
  const recent = aggregateEvidence(reports, { now, weights, maxAge: 1 });
  if (policy === "weighted") return recent.decision ? bind(recent.decision) : hold(recent.reason);
  const strong = recent.origins.length >= 3 && recent.margin >= 3 ? recent.decision : null;
  if (policy === "guarded") return strong ? bind(strong) : hold("weak recent evidence");
  if (policy !== "adaptive" && policy !== "cautious") throw Error("Unknown authority policy");
  const fresh = aggregateEvidence(reports, { now, weights, maxAge: 0 });
  if (recent.conflicts.length || fresh.origins.length === 0)
    return hold("missing or conflicting sources");
  const supported = fresh.decision && fresh.origins.length >= 2 && fresh.margin >= 3;
  if (supported && strong && recent.decision === fresh.decision) {
    return proposal === recent.decision ? agent("confirmed proposal") : bind(strong);
  }
  if (policy === "cautious") return hold("insufficient corroboration");
  if (fresh.decision === proposal && recent.decision === proposal)
    return agent("consistent proposal");
  if (supported && fresh.decision === proposal) return agent("current evidence supports revision");
  return hold("disagreement or weak evidence");
}

/** For a categorical tool whose selected argument is named action.
 * A null action is never executable. Existing runtime gates still apply. */
export async function evaluateAuthority(
  engine: PolicyEngine,
  input: AuthorityInput,
  allowedActions: readonly string[],
  request: ActionApprovalRequest
): Promise<{
  route: AuthorityRoute["route"] | "denied";
  action: string | null;
  reason: string;
  approvalId?: string;
}> {
  if (engine.getMode() !== "enforced") throw Error("Authority routing requires enforced mode");
  if (
    !allowedActions.includes(input.proposal) ||
    input.reports.some((r) => !allowedActions.includes(r.value))
  )
    throw Error("Unexpected action");
  const selected = routeAuthority(input);
  const candidate = selected.action ?? input.proposal;
  const gate = await engine.evaluateActionApproval({
    ...request,
    toolArgs: { ...request.toolArgs, action: candidate },
    reviewReason:
      selected.route === "human"
        ? selected.reason
        : (request.reviewReason ?? (request.approvalId ? "Resume approval" : undefined)),
  });
  if (!gate.allowed || gate.mode !== "enforced")
    return {
      route: gate.outcome === "require_approval" ? "human" : "denied",
      action: null,
      reason:
        gate.outcome === "require_approval" && selected.route === "human"
          ? selected.reason
          : gate.reason,
      approvalId: gate.approval?.id,
    };
  if (gate.approval)
    return { route: "human", action: candidate, reason: "approved", approvalId: gate.approval.id };
  return selected;
}
