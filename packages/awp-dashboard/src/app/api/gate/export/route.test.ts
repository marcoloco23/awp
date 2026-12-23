// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildFleetFixture } from "../../../../../scripts/gate-fixture.mjs";
import { GET } from "./route";

const saved = process.env.AWP_FLEET_DIR;
let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "awp-dashboard-export-"));
  const fleet = join(root, "fleet");
  await buildFleetFixture({ fleet, count: 1200, days: 2, seed: 5 });
  process.env.AWP_FLEET_DIR = fleet;
}, 120_000);
afterAll(async () => {
  if (saved === undefined) delete process.env.AWP_FLEET_DIR;
  else process.env.AWP_FLEET_DIR = saved;
  await rm(root, { recursive: true, force: true });
});

const get = (query: string) => GET(new Request(`http://localhost:3000/api/gate/export?${query}`));

async function chunksOf(res: Response): Promise<string[]> {
  const body = res.body;
  if (!body) throw new Error("no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(decoder.decode(r.value));
  return chunks;
}

it("streams every matching observation as CSV, in more than one piece", async () => {
  const res = await get("range=7d&view=observations&format=csv");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="gate-observations-.*\.csv"/);
  const chunks = await chunksOf(res);
  expect(chunks.length).toBeGreaterThan(1);
  const lines = chunks.join("").trimEnd().split("\n");
  expect(lines[0]).toMatch(/^timestamp,/);
  expect(lines).toHaveLength(1 + 1200);
});

it("streams JSON that parses to the same rows", async () => {
  const res = await get("range=7d&view=observations&format=json");
  const chunks = await chunksOf(res);
  expect(chunks.length).toBeGreaterThan(1);
  const rows = JSON.parse(chunks.join("")) as Array<Record<string, unknown>>;
  expect(rows).toHaveLength(1200);
  expect(rows[0]).toHaveProperty("timestamp");
});

it("exports a breakdown, and an empty one as a header or []", async () => {
  expect((await (await get("range=7d&view=repo&format=csv")).text()).split("\n")[0]).toMatch(/^label,/);
  expect(JSON.parse(await (await get("range=7d&view=repo&format=json&q=no-such-thing")).text())).toEqual([]);
});
