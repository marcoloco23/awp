/**
 * What the approvals queue needs from the fleet workspace's event log: whether
 * it pinned an approver key or recorded a signed policy (the gate was set up
 * to sign, `gate-chain.ts` in the CLI reads the same events for the hook), and
 * how often each grant was used (`listScopedGrants` counts the same events).
 * Server only.
 *
 * The queue asks every 5 seconds, and the log grows with every tool call. So
 * the answer is kept per fleet in the server process with the byte position it
 * covers and a hash of the last line there, as the gate's own chain index
 * does; the next read takes only the bytes appended since, and a log that got
 * shorter or no longer holds that line is read again from the start. Reading
 * is asynchronous, in pieces, so a large log does not stop the server.
 */

import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";

export interface GateLogFacts {
  /** The approver key the log pinned last, if any */
  pinnedKey?: string;
  /** True when the log recorded a signed policy */
  policySigned: boolean;
  /** `GATE_GRANT_USED` events per grant id */
  uses: ReadonlyMap<string, number>;
}

/** The event log cannot be read (it exists, but opening or reading it failed) */
export class GateLogError extends Error {}

interface Index {
  size: number;
  lastStart: number;
  lastHash: string;
  pinnedKey?: string;
  policySigned: boolean;
  uses: Map<string, number>;
}

const PIECE = 4 * 1024 * 1024;
const NEEDLES = ["GATE_KEY_PINNED", "GATE_POLICY_SIGNED", "GATE_GRANT_USED"].map((type) =>
  Buffer.from(`"type":"${type}"`)
);

const empty = (): Index => ({ size: 0, lastStart: 0, lastHash: "", policySigned: false, uses: new Map() });
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// One cache for the server process: each route is bundled on its own
const CACHE = Symbol.for("awp.dashboard.gateLogIndex");
function cache(): Map<string, { index: Index; reading?: Promise<Index> }> {
  const g = globalThis as { [CACHE]?: Map<string, { index: Index; reading?: Promise<Index> }> };
  return (g[CACHE] ??= new Map());
}

function take(index: Index, line: string): void {
  let event: { type?: unknown; payload?: Record<string, unknown> };
  try {
    event = JSON.parse(line) as typeof event;
  } catch {
    return; // A damaged line: `awp gate status` reports it
  }
  const p = event.payload;
  if (p === null || typeof p !== "object") return;
  if (event.type === "GATE_KEY_PINNED") {
    if (typeof p.keyId === "string") index.pinnedKey = p.keyId;
  } else if (event.type === "GATE_POLICY_SIGNED") index.policySigned = true;
  else if (event.type === "GATE_GRANT_USED") {
    const id = String(p.grantId);
    index.uses.set(id, (index.uses.get(id) ?? 0) + 1);
  }
}

/** Take the whole lines of `buffer` that hold one of the needles, in the order of the log */
function scan(index: Index, buffer: Buffer): void {
  const starts = new Set<number>();
  for (const needle of NEEDLES) {
    let from = 0;
    for (;;) {
      const hit = buffer.indexOf(needle, from);
      if (hit === -1) break;
      const start = buffer.lastIndexOf(0x0a, hit) + 1;
      const end = buffer.indexOf(0x0a, hit);
      if (end === -1) break;
      starts.add(start);
      from = end + 1;
    }
  }
  for (const start of [...starts].sort((a, b) => a - b))
    take(index, buffer.toString("utf-8", start, buffer.indexOf(0x0a, start)));
}

async function refresh(file: string, previous: Index): Promise<Index> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty();
    throw new GateLogError(`The event log ${file} cannot be read: ${(err as Error).message}`);
  }
  try {
    const { size } = await handle.stat();
    const read = async (from: number, length: number) => {
      const buffer = Buffer.alloc(length);
      let got = 0;
      while (got < length) {
        const { bytesRead } = await handle.read(buffer, got, length - got, from + got);
        if (bytesRead <= 0) break;
        got += bytesRead;
      }
      return buffer.subarray(0, got);
    };
    // Go on from where the last read ended, if the log still holds what it read there
    let index = empty();
    if (
      previous.size > 0 &&
      previous.size <= size &&
      sha(await read(previous.lastStart, previous.size - previous.lastStart)) === previous.lastHash
    )
      index = { ...previous, uses: new Map(previous.uses) };
    let carry = Buffer.alloc(0);
    let at = index.size;
    while (at < size) {
      const piece = await read(at, Math.min(PIECE, size - at));
      if (piece.length === 0) break;
      const base = at - carry.length;
      at += piece.length;
      const data = carry.length > 0 ? Buffer.concat([carry, piece]) : piece;
      const end = data.lastIndexOf(0x0a) + 1;
      if (end === 0) {
        carry = data;
        continue;
      }
      scan(index, data.subarray(0, end));
      const lastStart = data.lastIndexOf(0x0a, end - 2) + 1;
      index.size = base + end;
      index.lastStart = base + lastStart;
      index.lastHash = sha(data.subarray(lastStart, end));
      carry = data.subarray(end);
    }
    return index;
  } catch (err) {
    throw err instanceof GateLogError
      ? err
      : new GateLogError(`The event log ${file} cannot be read: ${(err as Error).message}`);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** What the event log of `fleet` says, read from where the last call stopped. Throws `GateLogError`. */
export async function gateLogFacts(fleet: string): Promise<GateLogFacts> {
  const file = join(fleet, ".awp", "store", "events.jsonl");
  const entries = cache();
  let entry = entries.get(file);
  if (!entry) entries.set(file, (entry = { index: empty() }));
  // One read at a time per log; a caller that arrives meanwhile waits for it and reads on from there
  const prior = entry.reading ?? Promise.resolve(entry.index);
  const current = entry;
  const reading = prior
    .catch(() => current.index)
    .then((index) => refresh(file, index))
    .then((index) => (current.index = index));
  current.reading = reading;
  try {
    const index = await reading;
    return { pinnedKey: index.pinnedKey, policySigned: index.policySigned, uses: index.uses };
  } finally {
    if (current.reading === reading) current.reading = undefined;
  }
}
