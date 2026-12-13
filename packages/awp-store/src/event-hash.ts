import { createHash } from "node:crypto";
import type { ChainVerificationResult, EventRecord } from "./types.js";

/**
 * Genesis `prevHash` used for the first event (`seq = 1`) in an EventLog chain.
 */
export const GENESIS_HASH = "0".repeat(64);

/**
 * Deterministic JSON serialization with recursively sorted object keys.
 * Ensures identical SHA-256 digests across SQLite TEXT and PostgreSQL JSONB.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/**
 * Compute the SHA-256 hex digest of an EventLog record from its canonical fields.
 */
export function computeEventHash(
  fields: Pick<EventRecord, "seq" | "timestamp" | "type" | "actorDid" | "payload" | "prevHash">
): string {
  const canonical = canonicalJson({
    seq: fields.seq,
    timestamp: fields.timestamp,
    type: fields.type,
    actorDid: fields.actorDid,
    payload: fields.payload,
    prevHash: fields.prevHash,
  });
  return createHash("sha256").update(canonical, "utf-8").digest("hex");
}

/**
 * Verify sequence continuity, `prevHash` linkage, and SHA-256 digests across
 * an ordered list of EventLog records.
 */
export function verifyEventChain(events: EventRecord[]): ChainVerificationResult {
  let expectedSeq = 1;
  let expectedPrevHash = GENESIS_HASH;

  for (const event of events) {
    if (event.seq !== expectedSeq) {
      return {
        valid: false,
        checkedCount: expectedSeq - 1,
        lastSeq: expectedSeq - 1,
        lastHash: expectedPrevHash,
        firstBrokenSeq: event.seq,
        reason: `Sequence gap or out-of-order event: expected seq ${expectedSeq}, got ${event.seq}`,
      };
    }

    if (event.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        checkedCount: expectedSeq - 1,
        lastSeq: expectedSeq - 1,
        lastHash: expectedPrevHash,
        firstBrokenSeq: event.seq,
        reason: `Broken prevHash link at seq ${event.seq}: expected ${expectedPrevHash}, got ${event.prevHash}`,
      };
    }

    const recomputed = computeEventHash(event);
    if (event.eventHash !== recomputed) {
      return {
        valid: false,
        checkedCount: expectedSeq - 1,
        lastSeq: expectedSeq - 1,
        lastHash: expectedPrevHash,
        firstBrokenSeq: event.seq,
        reason: `Hash mismatch (tampered record) at seq ${event.seq}: expected ${recomputed}, got ${event.eventHash}`,
      };
    }

    expectedPrevHash = event.eventHash;
    expectedSeq += 1;
  }

  return {
    valid: true,
    checkedCount: events.length,
    lastSeq: events.length,
    lastHash: expectedPrevHash,
  };
}
