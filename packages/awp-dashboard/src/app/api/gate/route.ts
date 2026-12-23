import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { parseFilters, parseWhatIf } from "@/lib/gate/filters";
import { loadLedger } from "@/lib/gate/ledger";
import { PAGE_SIZE, parseObservationQuery } from "@/lib/gate/query";
import {
  breakdownData,
  gateContext,
  overviewData,
  sessionData,
  whatIfData,
} from "@/lib/gate/service";

export const dynamic = "force-dynamic";

/**
 * GET /api/gate?view=overview|breakdown|session|whatif&<filters>
 *
 * The data of one view of the Gate section. Answers 304 while neither the
 * event log nor the minute nor the query changed, so polling stays cheap.
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const params = url.searchParams;
    const ctx = await gateContext();
    if (!ctx.exists) return NextResponse.json(ctx, { headers: { "Cache-Control": "no-store" } });
    const reader = await loadLedger(ctx.fleet);
    const etag =
      '"' +
      createHash("sha256")
        .update(`${ctx.fleet}\u0000${reader.info.version}\u0000${Math.floor(Date.now() / 60_000)}\u0000${url.search}`)
        .digest("hex")
        .slice(0, 24) +
      '"';
    const headers = { etag, "Cache-Control": "private, no-store" };
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });

    const filters = parseFilters(params);
    const view = params.get("view") ?? "overview";
    const data =
      view === "breakdown"
        ? await breakdownData(filters, parseObservationQuery(params))
        : view === "session"
          ? await sessionData(params.get("id") ?? "", Number(params.get("page")) || 1, PAGE_SIZE)
          : view === "whatif"
            ? await whatIfData(filters, parseWhatIf(params))
            : await overviewData(filters);
    return NextResponse.json(data, { headers });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to read the fleet workspace" },
      { status: 500 }
    );
  }
}
