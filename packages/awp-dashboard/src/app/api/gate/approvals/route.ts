import { NextResponse } from "next/server";
import { ApprovalDecisionError, ApprovalExpiredError } from "@agent-workspace/agent";
import { ApprovalAlreadyDecidedError, MarkdownConflictError } from "@agent-workspace/store";
import { GateDecisionInputError, gateApprovals, signedErrorResponse } from "@/lib/gate/approvals";
import { wrongPassphrases } from "@/lib/gate/passphrase";
import { gateContext } from "@/lib/gate/service";
import { decisionConflictMessage, LedgerIncompleteError } from "@/lib/governance";
import { guardResponse, passphraseTransportResponse } from "@/lib/request-guard";

export const dynamic = "force-dynamic";

/**
 * GET /api/gate/approvals: the approval requests of the fleet workspace; in
 * signed mode also the grants in force (or `grantsError` when the event log
 * cannot be read: no grants is not the same as none known) and the wrong
 * passphrases sent since the last right one.
 */
export async function GET() {
  try {
    const ctx = await gateContext();
    if (!ctx.exists) return NextResponse.json({ ...ctx, items: [] });
    const approvals = await gateApprovals(ctx.fleet);
    if (approvals.mode === "shadow") return NextResponse.json({ ...ctx, items: await approvals.list() });
    const items = await approvals.list();
    const grants = await approvals.grants().then(
      (list) => ({ grants: list }),
      (err: Error) => ({ grantsError: `The grants cannot be listed: ${err.message}` })
    );
    const wrong = wrongPassphrases();
    return NextResponse.json({ ...ctx, items, ...grants, ...(wrong ? { wrongPassphrases: wrong } : {}) });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load approvals" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/gate/approvals { approvalId, status: "approved" | "denied", reason }
 *
 * Decides through the seam, on behalf of the request's designated approver, as
 * the Human oversight page does. A `decisionBy` in the body is ignored. Only
 * the dashboard's own pages may decide (see `request-guard.ts`).
 *
 * In signed mode the body also carries `passphrase` (always), `scope` and
 * `minutes` (approving), and `wholeLine: true` (approving a line that runs
 * more than the classified part). The passphrase is not echoed, logged or
 * kept; on a server reachable from the network it is refused before use.
 */
export async function POST(request: Request) {
  const refused = guardResponse(request);
  if (refused) return refused;
  try {
    const ctx = await gateContext();
    if (!ctx.exists)
      return NextResponse.json({ error: `No fleet workspace at ${ctx.fleet}` }, { status: 404 });
    const approvals = await gateApprovals(ctx.fleet);
    if (approvals.mode === "signed") {
      const insecure = passphraseTransportResponse(request);
      if (insecure) return insecure;
    }
    const body: unknown = await request.json().catch(() => undefined);
    if (body === null || typeof body !== "object" || Array.isArray(body))
      return NextResponse.json({ error: "The body must be a JSON object" }, { status: 400 });
    const fields = body as Record<string, unknown>;
    const item = await approvals.decide({
      approvalId: typeof fields.approvalId === "string" ? fields.approvalId : "",
      status: fields.status as "approved" | "denied",
      reason: typeof fields.reason === "string" ? fields.reason : undefined,
      ...(approvals.mode === "signed"
        ? { passphrase: fields.passphrase, scope: fields.scope, minutes: fields.minutes, wholeLine: fields.wholeLine }
        : {}),
    });
    if (!item)
      return NextResponse.json(
        { error: `Approval "${String((body as { approvalId?: unknown }).approvalId)}" not found` },
        { status: 404 }
      );
    return NextResponse.json({ item });
  } catch (err) {
    if (err instanceof MarkdownConflictError)
      return NextResponse.json({ error: decisionConflictMessage(err) }, { status: 409 });
    const signedRefusal = signedErrorResponse(err);
    if (signedRefusal) return signedRefusal;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to record the decision" },
      {
        status:
          err instanceof LedgerIncompleteError
            ? 503
            : err instanceof GateDecisionInputError
            ? 400
            : err instanceof ApprovalDecisionError
              ? 403
              : err instanceof ApprovalAlreadyDecidedError || err instanceof ApprovalExpiredError
                ? 409
                : 500,
      }
    );
  }
}
