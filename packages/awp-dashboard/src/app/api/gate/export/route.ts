import { parseFilters } from "@/lib/gate/filters";
import { exportStream, gateContext, type ExportView } from "@/lib/gate/service";

export const dynamic = "force-dynamic";

const VIEWS = new Set<ExportView>(["observations", "kind", "repo", "session", "target"]);

/**
 * GET /api/gate/export?view=observations|kind|repo|session|target&format=csv|json&<filters>
 *
 * The filtered rows of a view as a file download, streamed a few hundred rows
 * at a time. Only an explicit click in the page requests it; nothing is sent
 * anywhere else.
 */
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const ctx = await gateContext();
    if (!ctx.exists)
      return Response.json({ error: `No fleet workspace at ${ctx.fleet}` }, { status: 404 });
    const view = (params.get("view") ?? "observations") as ExportView;
    if (!VIEWS.has(view)) return Response.json({ error: "Unknown view" }, { status: 400 });
    const format = params.get("format") === "json" ? "json" : "csv";
    const body = await exportStream(parseFilters(params), view, format);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    return new Response(body, {
      headers: {
        "Content-Type": format === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="gate-${view}-${stamp}.${format}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Export failed" },
      { status: 500 }
    );
  }
}
