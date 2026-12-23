import { NextResponse } from "next/server";
import { ApprovalDecisionError, ApprovalExpiredError } from "@agent-workspace/agent";
import {
  ApprovalAlreadyDecidedError,
  MarkdownConflictError,
  type ApprovalStatus,
} from "@agent-workspace/store";
import { isSignedGateRequest } from "@/lib/gate/approvals";
import {
  decideLiveApproval,
  decisionConflictMessage,
  getDashboardStoreMode,
  LedgerIncompleteError,
  readLiveApprovals,
} from "@/lib/governance";
import { guardResponse } from "@/lib/request-guard";

export const dynamic = "force-dynamic";

const VALID_STATUSES = new Set<ApprovalStatus>([
  "pending",
  "approved",
  "denied",
  "expired",
  "consumed",
]);

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const rawStatus = searchParams.get("status");
    const status =
      rawStatus && VALID_STATUSES.has(rawStatus as ApprovalStatus)
        ? (rawStatus as ApprovalStatus)
        : undefined;
    const approvals = await readLiveApprovals(status);
    return NextResponse.json({ approvals });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load approvals" },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  // Only the dashboard's own pages may decide (see request-guard.ts)
  const refused = guardResponse(request);
  if (refused) return refused;
  try {
    const parsed: unknown = await request.json().catch(() => undefined);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return NextResponse.json({ error: "The body must be a JSON object" }, { status: 400 });
    const body = parsed as {
      approvalId?: string;
      status?: string;
      decisionBy?: string;
      decisionNote?: string;
    };

    if (!body.approvalId || typeof body.approvalId !== "string") {
      return NextResponse.json({ error: "approvalId is required" }, { status: 400 });
    }
    if (body.status !== "approved" && body.status !== "denied") {
      return NextResponse.json(
        { error: 'status must be "approved" or "denied"' },
        { status: 400 }
      );
    }

    // A request of a gate that signs its approvals: a decision here would carry no signature,
    // and the gate would ignore it. It is decided in the Gate section, with the passphrase.
    if (await isSignedGateRequest(getDashboardStoreMode().workspaceRoot, body.approvalId)) {
      return NextResponse.json(
        {
          error:
            "This is a request of the gate, which takes only decisions signed with the approver's passphrase. Decide it on the Gate approvals page (/gate/approvals). Nothing was changed.",
        },
        { status: 409 }
      );
    }

    // Without a named decider the dashboard decides on behalf of the designated approver
    const decisionBy =
      typeof body.decisionBy === "string" && body.decisionBy.trim().length > 0
        ? body.decisionBy.trim()
        : undefined;

    const updated = await decideLiveApproval({
      approvalId: body.approvalId,
      status: body.status,
      decisionBy,
      decisionNote: typeof body.decisionNote === "string" ? body.decisionNote : undefined,
    });

    if (!updated) {
      return NextResponse.json(
        { error: `Approval "${body.approvalId}" not found` },
        { status: 404 }
      );
    }

    return NextResponse.json({ approval: updated });
  } catch (err) {
    if (err instanceof MarkdownConflictError)
      return NextResponse.json({ error: decisionConflictMessage(err) }, { status: 409 });
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to record approval decision" },
      {
        status:
          err instanceof LedgerIncompleteError
            ? 503
            : err instanceof ApprovalDecisionError
            ? 403
            : err instanceof ApprovalAlreadyDecidedError || err instanceof ApprovalExpiredError
              ? 409
              : 500,
      }
    );
  }
}
