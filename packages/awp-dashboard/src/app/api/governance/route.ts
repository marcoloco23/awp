import { NextResponse } from "next/server";
import { readLiveGovernanceOverview } from "@/lib/governance";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const overview = await readLiveGovernanceOverview();
    return NextResponse.json(overview);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to read live governance state" },
      { status: 500 }
    );
  }
}
