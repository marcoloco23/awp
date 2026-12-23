/**
 * Incremental reader of the fleet workspace's event log
 * (`<fleet>/.awp/store/events.jsonl`) for the Gate section.
 *
 * The log is append-only, so the reader remembers how far it has read and on
 * the next refresh reads only what was appended. It reads the whole file again
 * when the file was replaced (another inode), got shorter, changed without
 * growing, its first line or the last 64 KB it read changed, or it was damaged.
 * It verifies the hash chain behind the reading, with the store's event hash,
 * and keeps the `GATE_SHADOW_OBSERVED` events in a compact form.
 *
 * An edit in place further back than those 64 KB that keeps the length is only
 * found by verifying the whole log again: `requestFullVerify`, which
 * `loadLedger` runs every few minutes. The chain reports how far and when the
 * last verification from the first event got (`fullSeq`, `fullAt`).
 *
 * Line handling follows `readObservations` of the CLI: a last line that is cut
 * off is skipped and reported (`tornLastLine`); any other line that is not an
 * event marks the log as damaged, and the figures are withheld.
 */

import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { computeEventHash, GENESIS_HASH, type EventRecord } from "@agent-workspace/store";
import { localDay } from "./day";
import type { GateChain, GateLedgerInfo, GateObs } from "./types";

/** Event type of one recorded observation (`GATE_EVENT` of the CLI) */
export const GATE_EVENT = "GATE_SHADOW_OBSERVED";

const CHUNK = 4 * 1024 * 1024;
/**
 * Bytes verified between two yields: about 5 ms of hashing, so a request that
 * arrives while a long log is verified waits at most that long per step
 */
const VERIFY_CHUNK = 256 * 1024;
const FIRST_LINE_MAX = 64 * 1024;
/** Bytes before the read position whose hash must still match for an incremental read */
const TAIL_WINDOW = 64 * 1024;
/** How often `loadLedger` verifies the whole chain again */
export const FULL_VERIFY_MS = 5 * 60 * 1000;

/** Path of the event log of a workspace */
export function eventLogPath(fleet: string): string {
  return join(fleet, ".awp", "store", "events.jsonl");
}


const str = (value: unknown, fallback = "?"): string =>
  typeof value === "string" && value !== "" ? value : fallback;
const opt = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

function freshChain(): GateChain & { lastHash: string } {
  return { valid: true, checkedCount: 0, lastSeq: 0, lastHash: GENESIS_HASH };
}

export class GateLedgerReader {
  readonly file: string;
  private ino = -1;
  private mtimeMs = -1;
  private size = 0;
  /** Bytes read and accounted for; a cut-off last line starts here */
  private offset = 0;
  private firstLine: string | null = null;
  private lineNo = 0;
  private eventCount = 0;
  private lastEventAt: string | null = null;
  private chain = freshChain();
  private torn = false;
  private damaged: GateLedgerInfo["damaged"] = null;
  private tornFiles: string[] = [];
  private exists = false;
  private version = 0;
  private lastRead: GateLedgerInfo["lastRead"] = { mode: "none", bytes: 0, ms: 0 };
  private strings = new Map<string, string>();
  private callIds = new Map<string, number>();
  private nextCall = 0;
  /** The chain is verified in a second pass behind the reading, so a long log shows its figures first */
  private verifyOffset = 0;
  private verifyGen = 0;
  private verifying: Promise<void> | null = null;
  /** Hash of the bytes in [tailFrom, offset) when they were read */
  private tailFrom = 0;
  private tailHash: string | null = null;
  /** The next refresh reads the whole file again */
  private forceFull = false;
  /** The verification running now started at the first event */
  private fromStart = true;
  /** How far the last verification from the first event got, and when it ended */
  private fullSeq = 0;
  private fullAt: string | null = null;
  private fullPass: Promise<void> | null = null;
  /** Oldest first, in the order of the log */
  observations: GateObs[] = [];

  constructor(readonly fleet: string) {
    this.file = eventLogPath(fleet);
  }

  get info(): GateLedgerInfo {
    const { lastHash: _hash, ...chain } = this.chain;
    const pending = chain.valid && this.verifyOffset < this.offset;
    return {
      file: this.file,
      exists: this.exists,
      size: this.size,
      events: this.eventCount,
      observations: this.observations.length,
      lastEventAt: this.lastEventAt,
      chain: {
        ...chain,
        pending,
        progress: this.offset === 0 ? 1 : Math.min(1, this.verifyOffset / this.offset),
        fullSeq: this.fullSeq,
        fullAt: this.fullAt,
        fullPending: this.fullPass !== null,
      },
      tornLastLine: this.torn,
      damaged: this.damaged,
      tornFiles: this.tornFiles,
      version: this.version,
      lastRead: this.lastRead,
    };
  }

  private reset(): void {
    this.verifyGen++;
    this.verifyOffset = 0;
    this.offset = 0;
    this.firstLine = null;
    this.lineNo = 0;
    this.eventCount = 0;
    this.lastEventAt = null;
    this.chain = freshChain();
    this.torn = false;
    this.damaged = null;
    this.tailFrom = 0;
    this.tailHash = null;
    this.forceFull = false;
    this.fromStart = true;
    this.strings = new Map();
    this.callIds = new Map();
    this.nextCall = 0;
    this.observations = [];
  }

  private intern(value: string): string {
    const known = this.strings.get(value);
    if (known !== undefined) return known;
    this.strings.set(value, value);
    return value;
  }

  /** Bring the reader up to date with the file. Reads only what is new when it can. */
  async refresh(): Promise<void> {
    const started = performance.now();
    const before = this.version;
    await this.refreshTornFiles();
    const info = await stat(this.file).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!info) {
      if (this.exists || this.observations.length > 0) {
        this.reset();
        this.exists = false;
        this.ino = -1;
        this.size = 0;
        this.version++;
      }
      this.lastRead = { mode: "none", bytes: 0, ms: performance.now() - started };
      return;
    }
    this.exists = true;
    const unchanged = info.ino === this.ino && info.size === this.size && info.mtimeMs === this.mtimeMs;
    if (unchanged && !this.forceFull) {
      this.lastRead = { mode: "none", bytes: 0, ms: performance.now() - started };
      return;
    }
    const handle = await open(this.file, "r");
    try {
      let full =
        this.forceFull ||
        info.ino !== this.ino ||
        info.size < this.offset ||
        // Written to without growing: an edit in place
        info.size === this.size ||
        // A damaged log is read again whole, so a restored line clears it
        this.damaged !== null;
      if (!full && this.firstLine !== null) full = (await readFirstLine(handle)) !== this.firstLine;
      if (!full && this.tailHash !== null) full = (await hashRange(handle, this.tailFrom, this.offset)) !== this.tailHash;
      if (full) this.reset();
      const from = this.offset;
      await this.readFrom(handle, info.size);
      this.ino = info.ino;
      this.size = info.size;
      this.mtimeMs = info.mtimeMs;
      if (this.firstLine === null && this.offset > 0) this.firstLine = await readFirstLine(handle);
      this.tailFrom = Math.max(0, this.offset - TAIL_WINDOW);
      this.tailHash = await hashRange(handle, this.tailFrom, this.offset);
      this.lastRead = {
        mode: full ? "full" : "incremental",
        bytes: info.size - from,
        ms: performance.now() - started,
      };
      this.version = before + 1;
    } finally {
      await handle.close();
    }
    this.startVerify();
  }

  /** Resolves once the chain is verified up to what has been read, and a full verification asked for has ended */
  async whenVerified(): Promise<void> {
    while (this.verifying || this.fullPass) await (this.verifying ?? this.fullPass);
  }

  private startVerify(): void {
    if (this.verifying) return;
    if (!this.chain.valid || this.verifyOffset >= this.offset) {
      this.endFromStart();
      return;
    }
    const gen = this.verifyGen;
    this.verifying = this.scan(gen, this.verifyOffset, () => this.offset, this.chain, (at) => {
      this.verifyOffset = at;
    })
      .catch(() => undefined)
      .finally(() => {
        this.verifying = null;
        if (gen === this.verifyGen) this.version++;
        this.startVerify();
      });
  }

  /** A verification that began at the first event has caught up, or found the break */
  private endFromStart(): void {
    if (!this.fromStart) return;
    this.fromStart = false;
    this.fullSeq = this.chain.lastSeq;
    this.fullAt = new Date().toISOString();
    this.version++;
  }

  /** True when no verification runs and the last one from the first event is older than `intervalMs` */
  fullVerifyDue(intervalMs: number): boolean {
    if (this.verifying || this.fullPass || !this.exists) return false;
    return this.fullAt === null || Date.now() - Date.parse(this.fullAt) >= intervalMs;
  }

  /**
   * Verify the whole chain again, from the first event, in the background. If
   * it breaks (or the chain read so far was broken), the next refresh reads
   * the whole file again and reports where.
   */
  requestFullVerify(): void {
    if (this.fullPass || !this.exists) return;
    const gen = this.verifyGen;
    const end = this.offset;
    const chain = freshChain();
    this.fullPass = this.scan(gen, 0, () => end, chain)
      .then(() => {
        if (gen !== this.verifyGen) return;
        if (chain.valid && this.chain.valid) {
          this.fullSeq = chain.lastSeq;
          this.fullAt = new Date().toISOString();
        } else this.forceFull = true;
        this.version++;
      })
      .catch(() => undefined)
      .finally(() => {
        this.fullPass = null;
      });
  }

  /** Verify the lines from `from` up to `endAt()` into `chain`, one chunk at a time, yielding in between */
  private async scan(
    gen: number,
    from: number,
    endAt: () => number,
    chain: GateChain & { lastHash: string },
    progress?: (at: number) => void
  ): Promise<void> {
    const handle = await open(this.file, "r");
    try {
      const buffer = Buffer.alloc(VERIFY_CHUNK);
      let carry: Buffer = Buffer.alloc(0);
      let position = from;
      while (gen === this.verifyGen && chain.valid && position < endAt()) {
        const end = endAt();
        const { bytesRead } = await handle.read(buffer, 0, Math.min(VERIFY_CHUNK, end - position), position);
        if (bytesRead === 0) break;
        position += bytesRead;
        const data = carry.length > 0 ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
        let start = 0;
        for (let nl = data.indexOf(0x0a, start); nl !== -1; nl = data.indexOf(0x0a, start)) {
          verifyText(chain, data.toString("utf-8", start, nl));
          start = nl + 1;
        }
        carry = Buffer.from(data.subarray(start));
        // What was read up to `offset` is whole lines; a rest without a line end is the last event
        if (position >= end && carry.length > 0) {
          verifyText(chain, carry.toString("utf-8"));
          carry = Buffer.alloc(0);
        }
        if (gen !== this.verifyGen) return;
        progress?.(position - carry.length);
        // A timer, not setImmediate: requests in flight get their I/O and work done first
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    } finally {
      await handle.close();
    }
  }

  private async refreshTornFiles(): Promise<void> {
    const names = await readdir(join(this.fleet, ".awp", "store")).catch(() => [] as string[]);
    const torn = names.filter((n) => n.startsWith("events.jsonl.torn-")).sort();
    if (torn.join("\n") !== this.tornFiles.join("\n")) {
      this.tornFiles = torn;
      this.version++;
    }
  }

  private async readFrom(handle: Awaited<ReturnType<typeof open>>, size: number): Promise<void> {
    let position = this.offset;
    let carry: Buffer = Buffer.alloc(0);
    /** File position where `carry` starts */
    let carryAt = position;
    const buffer = Buffer.alloc(CHUNK);
    this.torn = false;
    while (position < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK, size - position), position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const data = carry.length > 0 ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      let start = 0;
      for (let nl = data.indexOf(0x0a, start); nl !== -1; nl = data.indexOf(0x0a, start)) {
        if (!this.line(data.toString("utf-8", start, nl), true)) {
          this.offset = carryAt + start;
          return;
        }
        start = nl + 1;
      }
      carry = Buffer.from(data.subarray(start));
      carryAt += start;
      this.offset = carryAt;
    }
    // A last line without its line end: an event the writer will end, or a line cut off
    if (carry.length > 0 && carry.toString("utf-8").trim() !== "") {
      const before = this.lineNo;
      if (this.line(carry.toString("utf-8"), false)) this.offset = carryAt + carry.length;
      else {
        this.lineNo = before;
        this.torn = true;
      }
    } else this.offset = carryAt + carry.length;
  }

  /** Account for one line; false when it is not an event (the reader stops there) */
  private line(text: string, terminated: boolean): boolean {
    this.lineNo++;
    if (text.trim() === "") return true;
    let event: EventRecord | null = null;
    try {
      event = JSON.parse(text) as EventRecord | null;
    } catch {
      // Handled below
    }
    if (event === null || typeof event !== "object" || typeof event.timestamp !== "string") {
      if (terminated)
        this.damaged = {
          line: this.lineNo,
          message: `Line ${this.lineNo} of the event log is not an event. The log is damaged; the dashboard shows no figures from it.`,
        };
      return false;
    }
    this.eventCount++;
    this.lastEventAt = event.timestamp;
    if (event.type === GATE_EVENT && event.payload !== null && typeof event.payload === "object")
      this.observations.push(this.compact(event));
    return true;
  }

  private compact(event: EventRecord): GateObs {
    const p = event.payload as Record<string, unknown>;
    const s = (v: string): string => this.intern(v);
    const o = (v: string | undefined): string | undefined => (v === undefined ? undefined : this.intern(v));
    const sessionId = s(str(p.sessionId));
    const toolUseId = opt(p.toolUseId);
    const policy = (p.policy ?? {}) as Record<string, unknown>;
    const t = Date.parse(event.timestamp);
    let call: number;
    if (toolUseId !== undefined) {
      const key = `${sessionId}\u0000${toolUseId}`;
      call = this.callIds.get(key) ?? this.nextCall++;
      this.callIds.set(key, call);
    } else call = this.nextCall++;
    const cls = s(str(p.class));
    const kind = s(str(p.kind));
    const effect = s(str(p.effect));
    const target = typeof p.target === "string" ? s(p.target) : undefined;
    return {
      seq: event.seq,
      t,
      timestamp: event.timestamp,
      harness: s(str(p.harness)),
      sessionId,
      projectDir: s(str(p.projectDir)),
      repo: o(opt(p.repo)),
      gitBranch: o(opt(p.gitBranch)),
      tool: s(str(p.tool)),
      toolUseId,
      class: cls,
      kind,
      effect,
      // Kept when it is a string, also an empty one: the report counts it as a target
      target,
      summary: s(typeof p.summary === "string" ? p.summary : ""),
      verdict: s(str(p.verdict)),
      rule: s(str(p.rule, "")),
      reason: s(str(p.reason, "")),
      approver: o(opt(p.approver)),
      policyId: o(opt(policy.id)),
      policyHash: o(opt(policy.hash)),
      moreParts: typeof p.moreParts === "number" ? p.moreParts : undefined,
      project: s(str(p.repo, str(p.projectDir))),
      call,
      ck: s(`${cls}/${kind}`),
      ce: s(`${cls}/${effect}`),
      cke: s(`${cls}/${kind}/${effect}`),
      ckt: s(`${cls}\u0000${kind}\u0000${target ?? ""}`),
      day: s(localDay(new Date(t))),
    };
  }
}

function verifyText(chain: GateChain & { lastHash: string }, text: string): void {
  if (text.trim() === "") return;
  let event: EventRecord;
  try {
    event = JSON.parse(text) as EventRecord;
  } catch {
    // Not an event: the reader has reported the line as damaged or cut off
    return;
  }
  if (event !== null && typeof event === "object") verifyEvent(chain, event);
}

/** The checks of the store's `verifyEventChain`, one event at a time */
function verifyEvent(chain: GateChain & { lastHash: string }, event: EventRecord): void {
  if (!chain.valid) return;
  const expectedSeq = chain.lastSeq + 1;
  let reason: string | undefined;
  if (event.seq !== expectedSeq)
    reason = `Sequence gap or out-of-order event: expected seq ${expectedSeq}, got ${event.seq}`;
  else if (event.prevHash !== chain.lastHash)
    reason = `Broken prevHash link at seq ${event.seq}: expected ${chain.lastHash}, got ${event.prevHash}`;
  else {
    const recomputed = computeEventHash(event);
    if (event.eventHash !== recomputed)
      reason = `Hash mismatch (tampered record) at seq ${event.seq}: expected ${recomputed}, got ${event.eventHash}`;
  }
  if (reason) {
    chain.valid = false;
    chain.firstBrokenSeq = event.seq;
    chain.reason = reason;
    return;
  }
  chain.lastSeq = event.seq;
  chain.lastHash = event.eventHash;
  chain.checkedCount++;
}

async function hashRange(handle: Awaited<ReturnType<typeof open>>, from: number, to: number): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(Math.max(0, to - from));
  if (buffer.length > 0) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
    hash.update(buffer.subarray(0, bytesRead));
  }
  return hash.digest("hex");
}

async function readFirstLine(handle: Awaited<ReturnType<typeof open>>): Promise<string> {
  const buffer = Buffer.alloc(FIRST_LINE_MAX);
  const { bytesRead } = await handle.read(buffer, 0, FIRST_LINE_MAX, 0);
  const nl = buffer.subarray(0, bytesRead).indexOf(0x0a);
  return buffer.toString("utf-8", 0, nl === -1 ? bytesRead : nl);
}

interface Cached {
  reader: GateLedgerReader;
  refreshedAt: number;
  inflight: Promise<void> | null;
}

const globalCache = globalThis as unknown as { __awpGateLedgers?: Map<string, Cached> };
/** Shared by every route of the server process (Next.js bundles routes separately) */
const readers = (globalCache.__awpGateLedgers ??= new Map());

/**
 * The reader of a fleet workspace's log, refreshed when the last refresh is
 * older than `maxAgeMs`. Concurrent callers share one refresh.
 */
export async function loadLedger(fleet: string, maxAgeMs = 1000): Promise<GateLedgerReader> {
  let cached = readers.get(fleet);
  if (!cached) {
    cached = { reader: new GateLedgerReader(fleet), refreshedAt: 0, inflight: null };
    readers.set(fleet, cached);
  }
  const entry = cached;
  if (entry.inflight) await entry.inflight;
  else if (Date.now() - entry.refreshedAt >= maxAgeMs) {
    entry.inflight = entry.reader.refresh().finally(() => {
      entry.refreshedAt = Date.now();
      entry.inflight = null;
    });
    await entry.inflight;
  }
  if (entry.reader.fullVerifyDue(FULL_VERIFY_MS)) entry.reader.requestFullVerify();
  return entry.reader;
}
