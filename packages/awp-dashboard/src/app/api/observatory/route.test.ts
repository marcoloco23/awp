// @vitest-environment node
import { it, expect, vi, afterEach } from "vitest";
import { GET } from "./route";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
afterEach(() => vi.unstubAllEnvs());
it("serves the workspace snapshot, avoids repeat transfers and reports corrupt updates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "awp-fleet-"));
  try {
    vi.stubEnv("AWP_WORKSPACE", root);
    const dir = path.join(root, "artifacts/observatory");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "latest.json");
    const url = "http://localhost/api/observatory";
    await writeFile(
      file,
      JSON.stringify({
        updated: 1,
        frames: [],
        status: "running",
        seeds: [44],
        cycles: 10,
        spend: { totalCalls: 0 },
      })
    );
    const first = await GET(new Request(url));
    expect((await first.json()).archive).toBe(false);
    const tag = first.headers.get("etag") || "";
    expect(tag).toBeTruthy();
    expect((await GET(new Request(url, { headers: { "if-none-match": tag } }))).status).toBe(304);
    await writeFile(file, '{"frames":[{}]}');
    expect((await GET(new Request(url))).status).toBe(503);
    await writeFile(file, "{");
    expect((await GET(new Request(url))).status).toBe(503);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps the two recovery studies distinct and rejects missing panel members", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "awp-recovery-"));
  try {
    vi.stubEnv("AWP_WORKSPACE", root);
    const dir = path.join(root, "artifacts/observatory");
    await mkdir(dir, { recursive: true });
    const team = { truth: 0, bits: Array(10).fill(0), sensor: Array(10).fill(0) };
    const frame = {
      seed: 61,
      cycle: 0,
      after: 0,
      teams: Array(10).fill(team),
      panels: Array(10).fill([0, 1, 2, 3]),
    };
    for (const study of ["recovery", "shared"]) {
      const file = path.join(dir, study + ".json");
      const url = "http://localhost/api/observatory?" + study;
      const run = {
        post: 8,
        status: "running",
        updated: 1,
        seeds: [61],
        policies: Array(5).fill(study),
        spend: { totalCalls: 100 },
        frames: [frame],
      };
      await writeFile(file, JSON.stringify(run));
      expect((await (await GET(new Request(url))).json()).run).toEqual(run);
      await writeFile(file, JSON.stringify({ ...run, frames: [{ ...frame, panels: [] }] }));
      expect((await GET(new Request(url))).status).toBe(503);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
