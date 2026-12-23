// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { appendWorkspaceEvents } from "@agent-workspace/store";
import { GATE_EVENT, loadLedger } from "@/lib/gate/ledger";
import { CLI } from "../../../../../scripts/gate-fixture.mjs";
import { POST } from "./route";

const saved = process.env.AWP_FLEET_DIR;
let fleet: string;
beforeEach(async () => {
  fleet = join(await mkdtemp(join(tmpdir(), "awp-dashboard-verify-")), "fleet");
  execFileSync(process.execPath, [CLI, "gate", "init"], { env: { ...process.env, AWP_FLEET_DIR: fleet }, stdio: "ignore" });
  await appendWorkspaceEvents(fleet, [{ type: GATE_EVENT, actorDid: "session:x", payload: { sessionId: "s" } }]);
  process.env.AWP_FLEET_DIR = fleet;
});
afterEach(async () => {
  if (saved === undefined) delete process.env.AWP_FLEET_DIR;
  else process.env.AWP_FLEET_DIR = saved;
  await rm(join(fleet, ".."), { recursive: true, force: true });
});

const SAME_ORIGIN = { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" };
const post = (headers: Record<string, string>) =>
  POST(new Request("http://localhost:3000/api/gate/verify", { method: "POST", headers, body: "{}" }));

it("starts a full verification of the chain and answers with the chain's state", async () => {
  const res = await post(SAME_ORIGIN);
  expect(res.status).toBe(202);
  expect((await res.json()).chain).toMatchObject({ valid: true });
  const reader = await loadLedger(fleet);
  await reader.whenVerified();
  expect(reader.info.chain).toMatchObject({ valid: true, fullSeq: 1, fullPending: false });
});

it("is refused from another origin", async () => {
  expect((await post({ ...SAME_ORIGIN, origin: "https://evil.example" })).status).toBe(403);
});
