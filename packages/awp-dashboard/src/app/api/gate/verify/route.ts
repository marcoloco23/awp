import { NextResponse } from "next/server";
import { loadLedger } from "@/lib/gate/ledger";
import { gateContext } from "@/lib/gate/service";
import { guardResponse } from "@/lib/request-guard";

export const dynamic = "force-dynamic";

/**
 * POST /api/gate/verify: verify the fleet's hash chain again from its first
 * event, in the background. Answers 202 with the chain's state; the overview
 * shows the result when the verification ends.
 */
export async function POST(request: Request) {
  const refused = guardResponse(request);
  if (refused) return refused;
  const ctx = await gateContext();
  if (!ctx.exists) return NextResponse.json({ error: `No fleet workspace at ${ctx.fleet}` }, { status: 404 });
  const reader = await loadLedger(ctx.fleet, 0);
  reader.requestFullVerify();
  return NextResponse.json({ chain: reader.info.chain }, { status: 202 });
}
