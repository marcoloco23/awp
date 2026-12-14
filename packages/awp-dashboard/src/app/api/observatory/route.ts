import { readFile, stat } from "node:fs/promises";
import type { Run } from "@/lib/fleet";
import path from "node:path";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  const root = path.resolve(process.cwd(), "../..");
  const latest = path.join(process.env.AWP_WORKSPACE || root, "artifacts/observatory/latest.json");
  const archive = path.join(root, "examples/experiments/fleet.json");
  const replay = new URL(request.url).searchParams.has("archive");
  let file = replay ? archive : latest;
  try {
    const info = await stat(file).catch(async (err) => {
      if (err.code !== "ENOENT" || replay) throw err;
      file = archive;
      return stat(file);
    });
    const etag = '"' + [file === archive, info.mtimeMs, info.size].join("-") + '"';
    const headers = { etag, "Cache-Control": "private, no-store" };
    if (request.headers.get("if-none-match") === etag)
      return new Response(null, { status: 304, headers });
    const run: Run = JSON.parse(await readFile(file, "utf8"));
    if (
      !Array.isArray(run.seeds) ||
      run.cycles !== 10 ||
      !Number.isFinite(run.spend.totalCalls) ||
      !Number.isFinite(run.updated) ||
      !["running", "failed", "complete"].includes(run.status) ||
      !run.frames.every(
        (f, i) =>
          f.cycle === i % run.cycles &&
          f.seed === run.seeds[Math.floor(i / run.cycles)] &&
          f.votes.length === 100 &&
          f.votes.every(
            (v) =>
              [0, 1].includes(v.bit) &&
              v.links.length === (f.cycle ? 4 : 0) &&
              v.links.every((n) => Number.isInteger(n) && n >= 0 && n < 100)
          )
      )
    )
      throw Error("Invalid fleet snapshot");
    return Response.json({ archive: file === archive, run }, { headers });
  } catch {
    return Response.json({ error: "Fleet snapshot unavailable" }, { status: 503 });
  }
}
