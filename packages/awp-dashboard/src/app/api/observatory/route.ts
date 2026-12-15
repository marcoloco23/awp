import { readFile, stat } from "node:fs/promises";
import type { RecoveryRun } from "@/lib/recovery";
import { validOperations } from "@/lib/operations";
import type { Run } from "@/lib/fleet";
import path from "node:path";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  const root = path.resolve(process.cwd(), "../..");
  const params = new URL(request.url).searchParams;
  const recovery = params.has("shared")
    ? "shared.json"
    : params.has("recovery")
      ? "recovery.json"
      : null;
  const operations = params.has("learning")
    ? "learning.json"
    : params.has("authority")
      ? "authority.json"
      : params.has("operations")
        ? "operations.json"
        : null;
  const latest = path.join(
    process.env.AWP_WORKSPACE || root,
    "artifacts/observatory",
    operations ?? recovery ?? "latest.json"
  );
  const archive = path.join(root, "examples/experiments", operations ?? recovery ?? "fleet.json");
  const replay = params.has("archive");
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
    const data = JSON.parse(await readFile(file, "utf8"));
    if (operations) {
      if (!validOperations(data, operations !== "operations.json", operations === "learning.json"))
        throw Error("Invalid operations snapshot");
      return Response.json({ archive: file === archive, run: data }, { headers });
    }
    if (recovery) {
      const run: RecoveryRun = data;
      if (
        !Array.isArray(run.policies) ||
        run.policies.length !== 5 ||
        !["running", "failed", "complete"].includes(run.status) ||
        run.post !== 8 ||
        !Array.isArray(run.seeds) ||
        !Number.isFinite(run.spend.totalCalls) ||
        !Number.isFinite(run.updated) ||
        !run.frames.every(
          (f, i) =>
            run.seeds.includes(f.seed) &&
            f.cycle === (run.frames[i - 1]?.seed === f.seed ? run.frames[i - 1].cycle + 1 : 0) &&
            Number.isInteger(f.after) &&
            f.after >= 0 &&
            f.after <= run.post &&
            f.teams.length === 10 &&
            f.panels.length === 10 &&
            f.panels.every(
              (panel) =>
                panel.length === 4 && panel.every((n) => Number.isInteger(n) && n >= 0 && n < 10)
            ) &&
            f.teams.every(
              (t) =>
                t.bits.length === 10 &&
                t.sensor.length === 10 &&
                t.sensor.every((b) => b === 0 || b === 1) &&
                (t.truth === 0 || t.truth === 1) &&
                t.bits.every((b) => b === 0 || b === 1)
            )
        )
      )
        throw Error("Invalid recovery snapshot");
      return Response.json({ archive: file === archive, run }, { headers });
    }
    const run: Run = data;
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
