/**
 * What the fleet workspace's event log says about the gate's own state: which
 * approver keys were pinned, the highest policy version that was signed, and
 * which grants are used up, taken back or run out.
 *
 * The files the gate works with (`approvals.json`, `gate/grants/`,
 * `gate/policy.json` with its signature) can be put back to an earlier state
 * with a copy or a rename. The event log is appended to, so the hook asks it
 * as well: a grant the log calls spent is refused whatever the files say, and
 * so is a signed policy older than the newest the log knows.
 *
 * The log is the authority, and it is read whole as long as that is cheap
 * (`CHAIN_LIMITS.wholeLogBytes`). `gate/chain.json` is a cache with two jobs
 * and no say of its own:
 *
 * - For a longer log it saves reading all of it every time. It records the
 *   byte position it covers, a hash of the last line there, and a hash over
 *   its own content. Before it is used, all three are checked against the log;
 *   if one fails the log is read whole. Even a cache that passes is not
 *   believed for long: the log is read whole every `everyReads` reads or
 *   `everyMs`, and a grant is looked up in the whole log before it is honoured
 *   (`grantSpentInLog`).
 * - It remembers what the gate read before. When the log has become shorter
 *   than the cache's position, or no longer holds the line the cache saw
 *   there, the log was cut back or replaced: what the cache knew is kept on
 *   top of what the log now says, and the fact is reported.
 *
 * So a cache that is missing, damaged, edited, stale or ahead of the log makes
 * the hook slower or stricter, never more permissive. The exception is the
 * window named above: a cache edited so that all three checks still pass, on a
 * log too long to read whole, can hide a newer policy version or pinned key
 * until the next whole read.
 *
 * Both the log and the cache are files of the user the sessions run as. Whoever
 * puts an earlier copy of the log back AND removes or replaces the cache has
 * undone what happened since; nothing here can prevent that.
 *
 * File system only, nothing heavy: this runs in the enforcing hook.
 */

import { createHash } from "node:crypto";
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
  v: 2;
  /** Bytes of the log, in whole lines, that the index covers */
  size: number;
  /** Where the last line it covers starts, and the SHA-256 of that line */
  lastStart: number;
  lastHash: string;
  /** Ids of the approver keys the log pinned, oldest first */
  keyIds: string[];
  /** Highest version of a policy signature the log recorded */
  policyVersion: number;
  /**
   * Grants that are used up, taken back or run out, by id: how and when, as the
   * log says, and when the index first took that in (ms; outside the seal, it
   * can only make the gate stricter)
   */
  spent: Record<string, { how: SpentHow; at: string; seen?: number }>;
  /** When the log was last read whole (ms), and how often the cache was used since */
  scannedAt: number;
  reads: number;
  /** SHA-256 over everything above */
  seal: string;
  /**
   * When a read last found the log cut back or changed (ms). Kept from read to
   * read, and outside the seal: it can only make the gate stricter.
   */
  cutBackAt?: number;
  /** Not stored: true when this answer comes from reading the whole log just now */
  whole?: boolean;
  /** Not stored: set when the log no longer holds what the cache had read from it */
  cutBack?: string;
  /**
   * Not stored: the part of the log the stored index covered when this read
   * began, and still fitted: its size, and where its last line starts, with
   * that line's SHA-256. Unset when there was no such index.
   */
  anchor?: { size: number; lastStart: number; lastHash: string };
}

/**
 * When the cache is not enough. Exported so that tests can set them; nothing
 * else changes them.
 */
export const CHAIN_LIMITS = {
  /** A log up to this size is read whole every time */
  wholeLogBytes: 32 * 1024 * 1024,
  /** A longer log is read whole after this many reads from the cache */
  everyReads: 20,
  /** and after this long */
  everyMs: 5 * 60 * 1000,
};

/** Spent grants are remembered this long; no grant is valid for more than 24 hours */
const SPENT_KEEP_MS = 49 * 60 * 60 * 1000;

export const chainIndexFile = (fleet: string): string => join(fleet, "gate", "chain.json");
const eventLog = (fleet: string): string => join(fleet, ".awp", "store", "events.jsonl");

const SPENDING: Record<string, SpentHow> = {
  GATE_APPROVAL_CONSUMED: "used",
  GATE_GRANT_REVOKED: "revoked",
  GATE_APPROVAL_EXPIRED: "expired",
};
/** The event types the index is built from, as they stand in a line of the log */
const NEEDLES = ["GATE_KEY_PINNED", "GATE_POLICY_SIGNED", ...Object.keys(SPENDING)].map((type) =>
  Buffer.from(`"type":"${type}"`)
);

const empty = (): ChainIndex => ({
  v: 2,
  size: 0,
  lastStart: 0,
  lastHash: "",
  keyIds: [],
  policyVersion: 0,
  spent: {},
  scannedAt: 0,
  reads: 0,
  seal: "",
});

const sha = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

/** The hash over an index's content, in a fixed order of fields and grant ids */
export function chainSeal(index: Omit<ChainIndex, "seal" | "whole" | "cutBack">): string {
  return sha(
    JSON.stringify([
      index.v,
      index.size,
      index.lastStart,
      index.lastHash,
      index.keyIds,
      index.policyVersion,
      Object.keys(index.spent)
        .sort()
        .map((id) => [id, index.spent[id].how, index.spent[id].at]),
      index.scannedAt,
      index.reads,
    ])
  );
}

/** The cache when it is whole and its seal fits; undefined otherwise */
function readCached(fleet: string): ChainIndex | undefined {
  try {
    const p = JSON.parse(readFileSync(chainIndexFile(fleet), "utf-8")) as Partial<ChainIndex>;
    const count = (n: unknown): n is number =>
      typeof n === "number" && Number.isFinite(n) && n >= 0;
    if (p === null || typeof p !== "object" || p.v !== 2) return undefined;
    if (!count(p.size) || !count(p.lastStart) || typeof p.lastHash !== "string") return undefined;
    if (!count(p.policyVersion) || !count(p.scannedAt) || !count(p.reads)) return undefined;
    if (!Array.isArray(p.keyIds) || !p.keyIds.every((k) => typeof k === "string")) return undefined;
    if (p.spent === null || typeof p.spent !== "object" || Array.isArray(p.spent)) return undefined;
    for (const entry of Object.values(p.spent))
      if (
        entry === null ||
        typeof entry !== "object" ||
        typeof entry.at !== "string" ||
        !["used", "revoked", "expired"].includes(entry.how) ||
        (entry.seen !== undefined && !count(entry.seen))
      )
        return undefined;
    const index: ChainIndex = {
      v: 2,
      size: p.size,
      lastStart: p.lastStart,
      lastHash: p.lastHash,
      keyIds: p.keyIds,
      policyVersion: p.policyVersion,
      spent: p.spent,
      scannedAt: p.scannedAt,
      reads: p.reads,
      seal: typeof p.seal === "string" ? p.seal : "",
      ...(count(p.cutBackAt) ? { cutBackAt: p.cutBackAt } : {}),
    };
    return index.seal === chainSeal(index) ? index : undefined;
  } catch {
    return undefined;
  }
}

/** Take one line of the log into the index */
function take(index: ChainIndex, line: string): void {
  let event: { type?: unknown; timestamp?: unknown; payload?: Record<string, unknown> };
  try {
    event = JSON.parse(line) as typeof event;
  } catch {
    return; // A damaged line: `awp gate status` reports it
  }
  const p = event.payload;
  if (p === null || typeof p !== "object" || typeof event.type !== "string") return;
  const at = typeof event.timestamp === "string" ? event.timestamp : "";
  if (event.type === "GATE_KEY_PINNED") {
    // The newest is last
    if (typeof p.keyId === "string")
      index.keyIds = [...index.keyIds.filter((k) => k !== p.keyId), p.keyId];
  } else if (event.type === "GATE_POLICY_SIGNED") {
    if (typeof p.version === "number" && p.version > index.policyVersion)
      index.policyVersion = p.version;
  } else if (event.type in SPENDING) {
    if (typeof p.grantId === "string" && index.spent[p.grantId] === undefined)
      index.spent[p.grantId] = { how: SPENDING[event.type], at };
  }
}

/** Where the lines of `buffer` that hold one of `needles` start and end, in the order of the log */
function matchingSpans(buffer: Buffer, needles: readonly Buffer[]): [number, number][] {
  const found: [number, number][] = [];
  for (const needle of needles) {
    let from = 0;
    for (;;) {
      const hit = buffer.indexOf(needle, from);
      if (hit === -1) break;
      const start = buffer.lastIndexOf(0x0a, hit) + 1;
      const end = buffer.indexOf(0x0a, hit);
      if (end === -1) break; // A writer is in the middle of the last line
      found.push([start, end]);
      from = end + 1;
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  return found.filter((line, i) => i === 0 || line[0] !== found[i - 1][0]);
}

/** The lines of `buffer` that hold one of `needles`, in the order of the log */
function matchingLines(buffer: Buffer, needles: readonly Buffer[]): string[] {
  return matchingSpans(buffer, needles).map(([start, end]) => buffer.toString("utf-8", start, end));
}

function readBytes(fd: number, from: number, to: number): Buffer {
  const buffer = Buffer.alloc(Math.max(0, to - from));
  let got = 0;
  while (got < buffer.length) {
    const n = readSync(fd, buffer, got, buffer.length - got, from + got);
    if (n <= 0) break;
    got += n;
  }
  return buffer.subarray(0, got);
}

/** Take the log's bytes from `from` on into `index` and move its position to the last whole line */
function extend(index: ChainIndex, fd: number, from: number, size: number): void {
  const buffer = readBytes(fd, from, size);
  const end = buffer.lastIndexOf(0x0a) + 1;
  if (end === 0) return;
  const whole = buffer.subarray(0, end);
  for (const line of matchingLines(whole, NEEDLES)) take(index, line);
  const lastStart = whole.lastIndexOf(0x0a, end - 2) + 1;
  index.size = from + end;
  index.lastStart = from + lastStart;
  index.lastHash = sha(whole.subarray(lastStart, end));
}

const same = (a: ChainIndex, b: ChainIndex): boolean =>
  chainSeal({ ...a, reads: 0, scannedAt: 0 }) === chainSeal({ ...b, reads: 0, scannedAt: 0 });

function store(fleet: string, index: ChainIndex): void {
  try {
    const file = chainIndexFile(fleet);
    mkdirSync(dirname(file), { recursive: true });
    const kept = {
      ...index,
      whole: undefined,
      cutBack: undefined,
      anchor: undefined,
      seal: chainSeal(index),
    };
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(kept) + "\n");
    renameSync(tmp, file);
  } catch {
    // Read again next time
  }
}

/**
 * The whole log as this process read it a moment ago. A second read in the
 * same process (the look before the lock, the look under it, the look after
 * the gate's own append) then reads only what was appended since, and still
 * counts as a whole read: this process has seen every line itself.
 */
let memo: { fleet: string; at: number; index: ChainIndex } | undefined;
const MEMO_MS = 10_000;

/** True when the log still holds, where `index` says, the line `index` read there */
function fitsLog(fd: number, index: ChainIndex, size: number): boolean {
  if (index.size > size || index.lastStart > index.size) return false;
  if (index.size === 0) return index.lastHash === "";
  return sha(readBytes(fd, index.lastStart, index.size)) === index.lastHash;
}

/**
 * The gate's state according to the event log. Never throws: a log that cannot
 * be read gives what the cache last held, or nothing.
 */
export function readChainIndex(fleet: string, now: Date = new Date()): ChainIndex {
  const cached = readCached(fleet);
  let fd: number | undefined;
  try {
    fd = openSync(eventLog(fleet), "r");
    const size = fstatSync(fd).size;
    const mine =
      memo !== undefined &&
      memo.fleet === fleet &&
      memo.index.whole === true &&
      performance.now() - memo.at < MEMO_MS &&
      cached !== undefined &&
      same(cached, memo.index) &&
      fitsLog(fd, memo.index, size)
        ? memo.index
        : undefined;
    const fits = cached !== undefined && fitsLog(fd, cached, size);
    const due =
      cached !== undefined &&
      (cached.reads + 1 >= CHAIN_LIMITS.everyReads ||
        Math.abs(now.getTime() - cached.scannedAt) >= CHAIN_LIMITS.everyMs);

    let index: ChainIndex;
    if (cached !== undefined && fits && !due && size > CHAIN_LIMITS.wholeLogBytes) {
      index = { ...cached, keyIds: [...cached.keyIds], spent: { ...cached.spent } };
      if (size > cached.size) extend(index, fd, cached.size, size);
      index.reads = cached.reads + 1;
    } else if (mine !== undefined) {
      index = { ...mine, keyIds: [...mine.keyIds], spent: { ...mine.spent }, cutBack: undefined };
      if (size > mine.size) extend(index, fd, mine.size, size);
    } else {
      index = empty();
      extend(index, fd, 0, size);
      index.scannedAt = now.getTime();
      index.reads = 0;
      index.whole = true;
      if (cached !== undefined) {
        // What the gate read before stays known, whatever the log says now
        if (!fits)
          index.cutBack =
            cached.size > size
              ? `the event log is ${cached.size - size} bytes shorter than when the gate last read it`
              : "the event log no longer holds the line the gate last read at that place";
        index.cutBackAt = fits ? cached.cutBackAt : now.getTime();
        for (const [id, entry] of Object.entries(cached.spent)) index.spent[id] ??= entry;
        index.policyVersion = Math.max(index.policyVersion, cached.policyVersion);
        const last = cached.keyIds[cached.keyIds.length - 1];
        if (last !== undefined && !index.keyIds.includes(last)) index.keyIds.push(last);
      } else if (size > 0) {
        // No index, or a damaged one, for a log with lines: nothing says what the log held before
        index.cutBackAt = now.getTime();
      }
    }
    // When the index first took in each spending: kept for an entry the stored
    // index already held as it is, now for one that is new or changed (0 when
    // the stored index did not say)
    for (const [id, entry] of Object.entries(index.spent)) {
      if (entry.seen !== undefined) continue;
      const old = cached?.spent[id];
      index.spent[id] = {
        ...entry,
        seen:
          old !== undefined && old.how === entry.how && old.at === entry.at
            ? (old.seen ?? 0)
            : now.getTime(),
      };
    }
    for (const [id, entry] of Object.entries(index.spent)) {
      const at = Date.parse(entry.at);
      if (Number.isFinite(at) && now.getTime() - at > SPENT_KEEP_MS) delete index.spent[id];
    }
    index.anchor =
      cached !== undefined && fits
        ? { size: cached.size, lastStart: cached.lastStart, lastHash: cached.lastHash }
        : undefined;
    index.seal = chainSeal(index);
    if (
      cached === undefined ||
      !same(cached, index) ||
      index.cutBack !== undefined ||
      index.reads !== cached.reads ||
      (due && size > CHAIN_LIMITS.wholeLogBytes)
    )
      store(fleet, index);
    if (index.whole)
      memo = { fleet, at: mine !== undefined && memo ? memo.at : performance.now(), index };
    return index;
  } catch {
    return cached ?? empty();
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

/** An event as a line of the log holds it */
export interface LoggedEvent {
  type: string;
  actorDid?: unknown;
  timestamp?: unknown;
  payload: Record<string, unknown>;
}

const parseEvent = (line: string): LoggedEvent | undefined => {
  try {
    const event = JSON.parse(line) as Partial<LoggedEvent> | null;
    if (event === null || typeof event !== "object" || typeof event.type !== "string") return;
    const payload = event.payload;
    if (payload === null || typeof payload !== "object") return;
    return event as LoggedEvent;
  } catch {
    return undefined; // A damaged line
  }
};

/** The first line of `buffer` that spends `grantId`: its span and its event */
function firstSpending(
  buffer: Buffer,
  grantId: string
): { start: number; end: number; event: LoggedEvent } | undefined {
  for (const [start, end] of matchingSpans(buffer, [
    Buffer.from(`"grantId":${JSON.stringify(grantId)}`),
  ])) {
    const event = parseEvent(buffer.toString("utf-8", start, end));
    if (event !== undefined && event.type in SPENDING && event.payload.grantId === grantId)
      return { start, end, event };
  }
  return undefined;
}

/** The event by which the whole log says a grant was spent, or undefined */
export function grantSpending(fleet: string, grantId: string): LoggedEvent | undefined {
  try {
    return firstSpending(readFileSync(eventLog(fleet)), grantId)?.event;
  } catch {
    return undefined;
  }
}

/** The fields of an event that its hash covers, as `computeEventHash` takes them */
export interface HashedFields {
  seq: number;
  timestamp: string;
  type: string;
  actorDid: string;
  payload: Record<string, unknown>;
  prevHash: string;
}

/** Lines of the log, from the spending line on, that `anchoredSpending` checks at most */
export const ANCHORED_LINES_MAX = 5000;

/**
 * The event by which the log says a grant was spent, held to the event log's
 * hash chain and to the index as it stood when `index` was read (its `anchor`).
 * `problem` says why the log cannot be relied on for it:
 *
 * - the read that gave `index` found the log cut back or changed, or one did
 *   at or after `since` (`cutBackAt`), or the index was missing then;
 * - the index took in the grant's spending, as it now stands, before `since`:
 *   the use did not happen while the process that started at `since` ran;
 * - the line is not inside the part of the log the stored index covered, or
 *   that part no longer ends in the line the index hashed;
 * - the line's hash, recomputed with `hash`, is not its `eventHash`, its
 *   `prevHash` is not the line before it's `eventHash`, or a line between it
 *   and the end of that part does not verify or link (at most
 *   `ANCHORED_LINES_MAX` lines are checked; more is a problem too).
 *
 * A line rewritten in place breaks its hash; computed again, it breaks the
 * link to the next line; with every hash after it computed again, the last
 * line the index covers no longer has the hash the index holds for it.
 */
export function anchoredSpending(
  fleet: string,
  grantId: string,
  index: ChainIndex,
  hash: (fields: HashedFields) => string,
  since: number
): { event?: LoggedEvent; problem?: string } {
  // Never the deciding check: the read that sets cutBack sets cutBackAt too. Kept for its message
  if (index.cutBack !== undefined) return { problem: index.cutBack };
  if (index.cutBackAt !== undefined && index.cutBackAt >= since)
    return {
      problem:
        "the event log was found cut back or changed, or its index missing, while this process ran",
    };
  const seen = index.spent[grantId]?.seen;
  if (seen === undefined || seen < since)
    return { problem: "the index took in the grant's spending before this process started" };
  const anchor = index.anchor;
  if (anchor === undefined) return { problem: "the event log has no index to hold it to" };
  let buffer: Buffer;
  try {
    buffer = readFileSync(eventLog(fleet));
  } catch {
    return { problem: "the event log cannot be read" };
  }
  if (
    buffer.length < anchor.size ||
    sha(buffer.subarray(anchor.lastStart, anchor.size)) !== anchor.lastHash
  )
    return { problem: "the event log no longer holds the line its index last read" };
  const found = firstSpending(buffer, grantId);
  if (found === undefined) return {};
  if (found.end + 1 > anchor.size)
    return { problem: "the line that spends the grant is not yet covered by the index" };
  const line = (start: number, end: number): Partial<HashedFields & { eventHash: string }> => {
    try {
      return JSON.parse(buffer.toString("utf-8", start, end)) as HashedFields;
    } catch {
      return {};
    }
  };
  const verifies = (e: Partial<HashedFields & { eventHash: string }>): boolean => {
    try {
      return typeof e.eventHash === "string" && hash(e as HashedFields) === e.eventHash;
    } catch {
      return false;
    }
  };
  const before =
    found.start === 0
      ? { eventHash: "0".repeat(64) }
      : line(buffer.lastIndexOf(0x0a, found.start - 2) + 1, found.start - 1);
  let previous = before.eventHash;
  let checked = 0;
  for (let start = found.start; start < anchor.size; checked++) {
    if (checked >= ANCHORED_LINES_MAX)
      return { problem: `more than ${ANCHORED_LINES_MAX} lines to check after the spending line` };
    const end = buffer.indexOf(0x0a, start);
    const e = line(start, end);
    if (!verifies(e) || e.prevHash !== previous)
      return { problem: `the event log's line at byte ${start} does not verify in its chain` };
    previous = e.eventHash;
    start = end + 1;
  }
  return { event: found.event };
}

/**
 * How the whole log says a grant was spent, or undefined. For the moment a
 * grant is about to be honoured on an answer that came from the cache.
 */
export function grantSpentInLog(fleet: string, grantId: string): SpentHow | undefined {
  const event = grantSpending(fleet, grantId);
  return event === undefined ? undefined : SPENDING[event.type];
}

/** Bytes at the end of the log that `callEventInLog` reads */
export const CALL_EVENTS_TAIL_BYTES = 256 * 1024;

/**
 * Whether the newest part of the log holds an event of `type` for the call
 * `key` (`payload.callKey`) whose payload has `decision`, stamped from `since`
 * to `until` (ms). Never throws: a log that cannot be read holds nothing.
 */
export function callEventInLog(
  fleet: string,
  key: string,
  type: string,
  decision: unknown,
  since: number,
  until: number
): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(eventLog(fleet), "r");
    const size = fstatSync(fd).size;
    const buffer = readBytes(fd, Math.max(0, size - CALL_EVENTS_TAIL_BYTES), size);
    return matchingLines(buffer, [Buffer.from(`"callKey":${JSON.stringify(key)}`)]).some((line) => {
      const event = parseEvent(line);
      const at = typeof event?.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
      return (
        event !== undefined &&
        event.type === type &&
        event.payload.callKey === key &&
        event.payload.decision === decision &&
        at >= since &&
        at <= until
      );
    });
  } catch {
    return false;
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

/**
 * Forget the approver keys the cache remembers beyond the log. For the moment a
 * person sets the gate up with a new key: the key pinned then is the newest.
 */
export function forgetChainKeys(fleet: string, now: Date = new Date()): void {
  const cached = readCached(fleet);
  if (cached === undefined) return;
  store(fleet, { ...cached, keyIds: [] });
  memo = undefined;
  readChainIndex(fleet, now);
}
