import { NextResponse, type NextRequest } from "next/server";
import { checkRequest } from "@/lib/request-guard";

/**
 * Every page and API route: the Host must be this machine (or an allowed
 * name), and a change must come from the dashboard's own pages as JSON. See
 * `src/lib/request-guard.ts`. Routes that change state check again themselves.
 */
export function middleware(request: NextRequest) {
  const result = checkRequest(request);
  if (!result.ok) return NextResponse.json({ error: result.reason }, { status: result.status });
  return NextResponse.next();
}

export const config = {
  // The Node.js runtime, so AWP_DASHBOARD_ALLOWED_HOSTS is read when the server runs
  runtime: "nodejs",
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
