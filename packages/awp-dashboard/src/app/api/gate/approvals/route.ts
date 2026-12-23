import { NextResponse } from "next/server";
import { ApprovalDecisionError, ApprovalExpiredError } from "@agent-workspace/agent";
import { ApprovalAlreadyDecidedError, MarkdownConflictError } from "@agent-workspace/store";
import { GateDecisionInputError, gateApprovals } from "@/lib/gate/approvals";
import { gateContext } from "@/lib/gate/service";
import { decisionConflictMessage, LedgerIncompleteError } from "@/lib/governance";
import { guardResponse } from "@/lib/request-guard";

export const dynamic = "force-dynamic";

/** GET /api/gate/approvals: the approval requests of the fleet workspace */
export async function GET() {
  try {
    const ctx = gateContext();
    if (!ctx.exists) return NextResponse.json({ ...ctx, items: [] });
    return NextResponse.json({ ...ctx, items: await gateApprovals(ctx.fleet).list() });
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
 */
export async function POST(request: Request) {
  const refused = guardResponse(request);
  if (refused) return refused;
  try {
    const ctx = gateContext();
    if (!ctx.exists)
      return NextResponse.json({ error: `No fleet workspace at ${ctx.fleet}` }, { status: 404 });
    const body: unknown = await request.json().catch(() => undefined);
    if (body === null || typeof body !== "object" || Array.isArray(body))
      return NextResponse.json({ error: "The body must be a JSON object" }, { status: 400 });
    const item = await gateApprovals(ctx.fleet).decide({
      approvalId: "approvalId" in body && typeof body.approvalId === "string" ? body.approvalId : "",
      status: ("status" in body ? body.status : undefined) as "approved" | "denied",
      reason: "reason" in body && typeof body.reason === "string" ? body.reason : undefined,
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
