import { NextResponse } from "next/server";
import { MarkdownConflictError } from "@agent-workspace/store";
import { GateDecisionInputError, gateApprovals, signedErrorResponse } from "@/lib/gate/approvals";
import { gateContext } from "@/lib/gate/service";
import { decisionConflictMessage } from "@/lib/governance";
import { guardResponse, passphraseTransportResponse } from "@/lib/request-guard";

export const dynamic = "force-dynamic";

/**
 * POST /api/gate/revoke { id, passphrase }
 *
 * Takes back a grant, by its id or by the id of the approval it answers, with
 * the gate's own `revokeGateGrant`. Only in signed mode, only from the
 * dashboard's own pages, and only with the approver's passphrase: a revocation
 * makes the gate stricter, but a session that can post here must not be able
 * to withdraw what a person approved.
 */
export async function POST(request: Request) {
  const refused = guardResponse(request);
  if (refused) return refused;
  try {
    const ctx = await gateContext();
    if (!ctx.exists)
      return NextResponse.json({ error: `No fleet workspace at ${ctx.fleet}` }, { status: 404 });
    const approvals = await gateApprovals(ctx.fleet);
    // Shadow mode has nothing to revoke: say that, not why a passphrase may not travel
    if (approvals.mode === "signed") {
      const insecure = passphraseTransportResponse(request);
      if (insecure) return insecure;
    }
    const body: unknown = await request.json().catch(() => undefined);
    if (body === null || typeof body !== "object" || Array.isArray(body))
      return NextResponse.json({ error: "The body must be a JSON object" }, { status: 400 });
    const fields = body as Record<string, unknown>;
    const grant = await approvals.revoke(
      typeof fields.id === "string" ? fields.id : "",
      fields.passphrase
    );
    return NextResponse.json({ grant });
  } catch (err) {
    if (err instanceof MarkdownConflictError)
      return NextResponse.json({ error: decisionConflictMessage(err) }, { status: 409 });
    const signedRefusal = signedErrorResponse(err);
    if (signedRefusal) return signedRefusal;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to revoke" },
      { status: err instanceof GateDecisionInputError ? 400 : 500 }
    );
  }
}
