// @vitest-environment node
import { appendFileSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { appendWorkspaceEvents, verifyEventChain, type EventRecord } from "@agent-workspace/store";
import { eventLogPath, GATE_EVENT, GateLedgerReader } from "./ledger";

let fleet: string;
let file: string;

beforeEach(async () => {
  fleet = await mkdtemp(join(tmpdir(), "awp-dashboard-ledger-"));
  await mkdir(join(fleet, ".awp", "store"), { recursive: true });
  file = eventLogPath(fleet);
});

afterEach(async () => {
  await rm(fleet, { recursive: true, force: true });
});

let n = 0;
function observation(over: Record<string, unknown> = {}) {
  n++;
  return {
    type: GATE_EVENT,
    actorDid: "session:claude-code:s1",
    timestamp: new Date(Date.UTC(2026, 11, 1, 10, 0, n)).toISOString(),
    payload: {
      harness: "claude-code",
      sessionId: "s1",
      projectDir: "/work/app",
      repo: "app",
      tool: "Bash",
      toolUseId: `toolu_${n}`,
      class: "push-merge-main",
      kind: "git-push-main",
      effect: "write",
      target: "origin/main",
      summary: "git push origin main",
      verdict: "require_approval",
      rule: "capability_approval",
      reason: "Push to the main branch",
      policy: { id: "policy:fleet-shadow", version: "1.0", hash: "abc" },
      ...over,
    },
  };
}

const append = (count: number, options?: Parameters<typeof appendWorkspaceEvents>[3]) =>
  appendWorkspaceEvents(fleet, Array.from({ length: count }, () => observation()), undefined, options);

async function fresh(reader: GateLedgerReader) {
  await reader.refresh();
  await reader.whenVerified();
  return reader.info;
}

const parsedLog = (): EventRecord[] =>
  readFileSync(file, "utf-8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as EventRecord);

it("reads nothing and reports no file when the log does not exist", async () => {
  const info = await fresh(new GateLedgerReader(fleet));
  expect(info.exists).toBe(false);
  expect(info.observations).toBe(0);
  expect(info.chain.valid).toBe(true);
});

it("reads only what was appended, and verifies the chain as the store does", async () => {
  await append(20);
  // An event of another type is counted and verified but is not an observation
  await appendWorkspaceEvents(fleet, [{ type: "OTHER", actorDid: "x", payload: {} }]);
  const reader = new GateLedgerReader(fleet);
  let info = await fresh(reader);
  expect(info.lastRead.mode).toBe("full");
  expect(info.events).toBe(21);
  expect(info.observations).toBe(20);
  expect(info.chain).toMatchObject({ valid: true, checkedCount: 21, lastSeq: 21, pending: false });
  expect(verifyEventChain(parsedLog())).toMatchObject({ valid: true, checkedCount: 21 });

  const before = statSync(file).size;
  await append(5);
  info = await fresh(reader);
  expect(info.lastRead).toMatchObject({ mode: "incremental", bytes: statSync(file).size - before });
  expect(info.observations).toBe(25);
  expect(info.chain).toMatchObject({ valid: true, checkedCount: 26 });
  expect(reader.observations.map((o) => o.seq).slice(-6)).toEqual([20, 22, 23, 24, 25, 26]);

  // Nothing changed: nothing is read
  const version = info.version;
  info = await fresh(reader);
  expect(info.lastRead.mode).toBe("none");
  expect(info.version).toBe(version);
});

it("skips a cut-off last line, and picks up after the next append sets it aside", async () => {
  await append(3);
  appendFileSync(file, '{"seq":4,"timestamp":"2026-12-0');
  const reader = new GateLedgerReader(fleet);
  let info = await fresh(reader);
  expect(info.tornLastLine).toBe(true);
  expect(info.observations).toBe(3);
  expect(info.damaged).toBeNull();

  const repaired: string[] = [];
  await append(2, { repairTornTail: true, onRepair: (to) => repaired.push(to) });
  expect(repaired).toHaveLength(1);
  info = await fresh(reader);
  expect(info.tornLastLine).toBe(false);
  expect(info.observations).toBe(5);
  expect(info.chain).toMatchObject({ valid: true, checkedCount: 5 });
  expect(info.tornFiles).toHaveLength(1);
});

it("counts a whole last event without its line end, as the CLI does, and continues after it", async () => {
  await append(2);
  const text = readFileSync(file, "utf-8");
  writeFileSync(file, text.replace(/\n$/, ""));
  const reader = new GateLedgerReader(fleet);
  let info = await fresh(reader);
  expect(info.tornLastLine).toBe(false);
  expect(info.observations).toBe(2);
  // The next append writes the missing line end first
  await append(1, { repairTornTail: true });
  info = await fresh(reader);
  expect(info.lastRead.mode).toBe("incremental");
  expect(info.observations).toBe(3);
  expect(info.chain).toMatchObject({ valid: true, checkedCount: 3 });
});

it("reads the whole file again when it got shorter, was replaced, or its first line changed", async () => {
  await append(6);
  const reader = new GateLedgerReader(fleet);
  await fresh(reader);

  // Truncated: a new ledger was started
  writeFileSync(file, "");
  await append(2);
  let info = await fresh(reader);
  expect(info.lastRead.mode).toBe("full");
  expect(info.observations).toBe(2);

  // Rotated: the file was moved away and a new one written
  renameSync(file, `${file}.old`);
  await append(9);
  info = await fresh(reader);
  expect(info.lastRead.mode).toBe("full");
  expect(info.observations).toBe(9);

  // Rewritten in place, longer, with another first line (same inode)
  const lines = readFileSync(file, "utf-8").split("\n");
  const first = JSON.parse(lines[0]) as EventRecord;
  first.payload = { ...first.payload, target: "origin/other" };
  writeFileSync(file, [JSON.stringify(first), ...lines.slice(1)].join("\n"));
  info = await fresh(reader);
  expect(info.lastRead.mode).toBe("full");
  expect(reader.observations[0].target).toBe("origin/other");
});

it("reports a damaged line other than the last and withholds observations after it", async () => {
  await append(3);
  appendFileSync(file, "not json\n");
  await appendWorkspaceEvents(fleet, [observation()]).catch(() => undefined);
  appendFileSync(file, JSON.stringify({ ...observation(), seq: 99 }) + "\n");
  const info = await fresh(new GateLedgerReader(fleet));
  expect(info.damaged?.line).toBe(4);
  expect(info.observations).toBe(3);
});

it("finds an edited event, at the same place as the store's verifyEventChain", async () => {
  await append(5);
  const lines = readFileSync(file, "utf-8").trimEnd().split("\n");
  const third = JSON.parse(lines[2]) as EventRecord;
  third.payload = { ...third.payload, verdict: "allow" };
  lines[2] = JSON.stringify(third);
  writeFileSync(file, lines.join("\n") + "\n");
  const info = await fresh(new GateLedgerReader(fleet));
  const store = verifyEventChain(parsedLog());
  expect(store.valid).toBe(false);
  expect(info.chain).toMatchObject({
    valid: false,
    checkedCount: store.checkedCount,
    firstBrokenSeq: store.firstBrokenSeq,
    reason: store.reason,
  });
  // The figures are still read: an edit is shown as a warning, not hidden
  expect(info.observations).toBe(5);
});

it("keeps the compact fields the report needs", async () => {
  await appendWorkspaceEvents(fleet, [
    observation({ toolUseId: undefined, repo: undefined, target: "" }),
    observation({ moreParts: 3, approver: "user:owner" }),
  ]);
  const reader = new GateLedgerReader(fleet);
  await fresh(reader);
  const [a, b] = reader.observations;
  expect(a.project).toBe("/work/app");
  expect(a.call).not.toBe(b.call);
  expect(a.target).toBe("");
  expect(b).toMatchObject({ project: "app", ck: "push-merge-main/git-push-main", ce: "push-merge-main/write", moreParts: 3, approver: "user:owner", policyHash: "abc" });
});

/** Rewrite one event of the log in place, keeping the file's inode */
function editInPlace(seq: number, edit: (line: string) => string) {
  const lines = readFileSync(file, "utf-8").split("\n");
  const at = lines.findIndex((l) => l.includes(`"seq":${seq},`));
  lines[at] = edit(lines[at]);
  writeFileSync(file, lines.join("\n"));
}
/** Same length: one character of the summary swapped */
const sameLength = (line: string) => line.replace('"summary":"git push origin main"', '"summary":"git push origin mAin"');

it("finds an edit in place that keeps the file's length", async () => {
  await append(30);
  const reader = new GateLedgerReader(fleet);
  expect((await fresh(reader)).chain.valid).toBe(true);
  const size = statSync(file).size;
  editInPlace(11, sameLength);
  expect(statSync(file).size).toBe(size);
  const info = await fresh(reader);
  const store = verifyEventChain(parsedLog());
  expect(store).toMatchObject({ valid: false, firstBrokenSeq: 11 });
  expect(info.chain).toMatchObject({ valid: false, firstBrokenSeq: 11, reason: store.reason });
  expect(reader.observations.find((o) => o.seq === 11)?.summary).toBe("git push origin mAin");
});

it("names the right event after an edit in place that changes the file's length", async () => {
  await append(30);
  const reader = new GateLedgerReader(fleet);
  await fresh(reader);
  editInPlace(11, (l) => l.replace('"target":"origin/main"', '"target":"origin/main-but-longer"'));
  const info = await fresh(reader);
  expect(info.damaged).toBeNull();
  expect(info.chain).toMatchObject({ valid: false, firstBrokenSeq: 11 });
  expect(info.observations).toBe(30);
});

it("clears a damaged state once the line is restored", async () => {
  await append(30);
  const original = readFileSync(file, "utf-8");
  const reader = new GateLedgerReader(fleet);
  await fresh(reader);
  editInPlace(11, (l) => "x".repeat(l.length));
  let info = await fresh(reader);
  expect(info.damaged?.line).toBe(11);
  writeFileSync(file, original);
  info = await fresh(reader);
  expect(info.damaged).toBeNull();
  expect(info.chain).toMatchObject({ valid: true, lastSeq: 30 });
  expect(info.observations).toBe(30);
});

it("finds an edit before the last bytes it remembers with a full verification, and says up to where and when it verified", async () => {
  // Long enough that the edit lies far before what the reader fingerprints
  await append(400);
  const reader = new GateLedgerReader(fleet);
  let info = await fresh(reader);
  expect(info.chain).toMatchObject({ valid: true, lastSeq: 400, fullSeq: 400 });
  expect(Date.parse(info.chain.fullAt ?? "")).toBeGreaterThan(Date.now() - 60_000);
  editInPlace(11, sameLength);
  await append(2);
  info = await fresh(reader);
  // Appended events are checked as they come; the edit is not seen yet, and nothing claims it was
  expect(info.chain).toMatchObject({ valid: true, lastSeq: 402, fullSeq: 400 });
  reader.requestFullVerify();
  await reader.whenVerified();
  info = await fresh(reader);
  expect(info.chain).toMatchObject({ valid: false, firstBrokenSeq: 11, fullSeq: 10 });
});

it("verifies the whole log again when the last full verification is older than the interval", async () => {
  await append(5);
  const reader = new GateLedgerReader(fleet);
  const first = (await fresh(reader)).chain.fullAt;
  expect(reader.fullVerifyDue(60_000)).toBe(false);
  expect(reader.fullVerifyDue(0)).toBe(true);
  reader.requestFullVerify();
  await reader.whenVerified();
  expect(Date.parse(reader.info.chain.fullAt ?? "")).toBeGreaterThanOrEqual(Date.parse(first ?? ""));
});
