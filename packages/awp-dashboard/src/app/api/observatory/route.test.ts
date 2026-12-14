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
