import { NextResponse } from "next/server";
import { ApprovalDecisionError } from "@agent-workspace/agent";
import { ApprovalAlreadyDecidedError } from "@agent-workspace/store";
import { GateDecisionInputError, gateApprovals } from "@/lib/gate/approvals";
import { gateContext } from "@/lib/gate/service";
import { ApprovalExpiredError } from "@/lib/governance";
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
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const item = await gateApprovals(ctx.fleet).decide({
      approvalId: typeof body.approvalId === "string" ? body.approvalId : "",
      status: body.status as "approved" | "denied",
      reason: typeof body.reason === "string" ? body.reason : undefined,
    });
    if (!item)
      return NextResponse.json({ error: `Approval "${String(body.approvalId)}" not found` }, { status: 404 });
    return NextResponse.json({ item });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to record the decision" },
      {
        status:
          err instanceof GateDecisionInputError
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
