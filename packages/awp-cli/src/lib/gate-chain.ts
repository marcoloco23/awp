/**
 * What the fleet workspace's event log says about the gate's own state: which
 * approver keys were pinned, the highest policy version that was signed, and
 * which grants are used up, taken back or run out.
 *
 * The files the gate works with (`approvals.json`, `gate/grants/`,
 * `gate/policy.json` with its signature) can be put back to an earlier state
 * with a copy or a rename. The event log is appended to and hash-chained, so
 * the hook asks it as well: a grant the log calls spent is refused whatever the
 * files say, and so is a signed policy older than the newest the log knows.
 *
 * The answer is kept in `gate/chain.json` with the size of the log it was read
 * from, so a hook run reads only what was appended since. The index only ever
 * grows: what it has seen stays, also when the log is cut or replaced.
 *
 * Both the log and the index are files of the user the sessions run as. Someone
 * who rewrites the whole log consistently, and removes the index, defeats this.
 * It closes the one-rename and one-copy ways back, not that one.
 *
 * File system only, nothing heavy: this runs in the enforcing hook.
 */

import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** Why a grant no longer counts */
export type SpentHow = "used" | "revoked" | "expired";

export interface ChainIndex {
  v: 1;
  /** Bytes of the log, in whole lines, that the index was read from */
  size: number;
  /** Ids of the approver keys the log pinned, oldest first */
  keyIds: string[];
  /** Highest version of a policy signature the log recorded */
  policyVersion: number;
  /** Grants that are used up, taken back or run out, by id */
  spent: Record<string, { how: SpentHow; at: string }>;
}

/** Spent grants are remembered this long; no grant is valid for more than 24 hours */
const SPENT_KEEP_MS = 49 * 60 * 60 * 1000;

export const chainIndexFile = (fleet: string): string => join(fleet, "gate", "chain.json");
const eventLog = (fleet: string): string => join(fleet, ".awp", "store", "events.jsonl");

const empty = (): ChainIndex => ({ v: 1, size: 0, keyIds: [], policyVersion: 0, spent: {} });

function readCached(fleet: string): ChainIndex {
  try {
    const parsed = JSON.parse(readFileSync(chainIndexFile(fleet), "utf-8")) as Partial<ChainIndex>;
    if (parsed === null || typeof parsed !== "object" || parsed.v !== 1) return empty();
    return {
      v: 1,
      size: typeof parsed.size === "number" && parsed.size >= 0 ? parsed.size : 0,
      keyIds: Array.isArray(parsed.keyIds)
        ? parsed.keyIds.filter((k): k is string => typeof k === "string")
        : [],
      policyVersion:
        typeof parsed.policyVersion === "number" && Number.isFinite(parsed.policyVersion)
          ? parsed.policyVersion
          : 0,
      spent:
        parsed.spent !== null && typeof parsed.spent === "object" && !Array.isArray(parsed.spent)
          ? (parsed.spent as ChainIndex["spent"])
          : {},
    };
  } catch {
    return empty();
  }
}

/** Take one line of the log into the index */
function take(index: ChainIndex, line: string): void {
  if (!line.includes('"GATE_')) return;
  let event: { type?: unknown; timestamp?: unknown; payload?: Record<string, unknown> };
  try {
    event = JSON.parse(line) as typeof event;
  } catch {
    return; // A damaged line: `awp gate status` reports it
  }
  const p = event.payload;
  if (p === null || typeof p !== "object") return;
  const at = typeof event.timestamp === "string" ? event.timestamp : "";
  const spend = (how: SpentHow): void => {
    if (typeof p.grantId === "string" && index.spent[p.grantId] === undefined)
      index.spent[p.grantId] = { how, at };
  };
  switch (event.type) {
    case "GATE_KEY_PINNED":
      if (typeof p.keyId === "string") {
        // The newest is last
        index.keyIds = [...index.keyIds.filter((k) => k !== p.keyId), p.keyId];
      }
      break;
    case "GATE_POLICY_SIGNED":
      if (typeof p.version === "number" && p.version > index.policyVersion)
        index.policyVersion = p.version;
      break;
    case "GATE_APPROVAL_CONSUMED":
      spend("used");
      break;
    case "GATE_GRANT_REVOKED":
      spend("revoked");
      break;
    case "GATE_APPROVAL_EXPIRED":
      spend("expired");
      break;
  }
}

/**
 * The index, brought up to the end of the log. Reads the lines appended since
 * the last call, or the whole log when it is shorter than what was read
 * before; what the index already holds is kept either way. Never throws: a log
 * that cannot be read gives the index as it was last written.
 */
export function readChainIndex(fleet: string, now: Date = new Date()): ChainIndex {
  const index = readCached(fleet);
  let fd: number | undefined;
  try {
    fd = openSync(eventLog(fleet), "r");
    const size = fstatSync(fd).size;
    if (size === index.size) return index;
    // A shorter log was cut or replaced: read all of it, and keep what is known
    const from = size < index.size ? 0 : index.size;
    const buffer = Buffer.alloc(size - from);
    let got = 0;
    while (got < buffer.length) {
      const n = readSync(fd, buffer, got, buffer.length - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    // Whole lines only: a writer may be in the middle of the last one
    const end = buffer.lastIndexOf(0x0a, got - 1) + 1;
    for (const line of buffer.subarray(0, end).toString("utf-8").split("\n")) take(index, line);
    index.size = from + end;
    for (const [id, entry] of Object.entries(index.spent)) {
      const at = Date.parse(entry.at);
      if (Number.isFinite(at) && now.getTime() - at > SPENT_KEEP_MS) delete index.spent[id];
    }
    try {
      const file = chainIndexFile(fleet);
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(index) + "\n");
      renameSync(tmp, file);
    } catch {
      // Read again next time
    }
    return index;
  } catch {
    return index;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Nothing to do
      }
    }
  }
}
