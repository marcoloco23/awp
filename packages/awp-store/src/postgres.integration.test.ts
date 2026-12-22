/**
 * Concurrency guarantees that only a real PostgreSQL server can show: the
 * in-memory adapter of `contract.test.ts` runs every statement on one SQLite
 * connection. Skipped unless `AWP_TEST_POSTGRES_URL` points at a disposable
 * database, e.g.
 *
 *   docker run -d --name awp-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   AWP_TEST_POSTGRES_URL=postgres://postgres:test@127.0.0.1:55432/postgres \
 *     npx vitest run packages/awp-store/src/postgres.integration.test.ts
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresStore } from "./postgres-store.js";
import type { ApprovalRecord } from "./types.js";

const url = process.env.AWP_TEST_POSTGRES_URL;

describe.runIf(url)("PostgresStore on a real PostgreSQL server", () => {
  let store: PostgresStore;
  let raw: pg.Pool;

  beforeAll(async () => {
    store = new PostgresStore({ connectionString: url });
    // Two test files migrating an empty database at once can collide; the retry sees it migrated
    await store.initialize().catch(() => store.initialize());
    raw = new pg.Pool({ connectionString: url });
  });

  afterAll(async () => {
    await raw?.end();
    await store?.close();
  });

  const pendingApproval = async (): Promise<ApprovalRecord> => {
    const record: ApprovalRecord = {
      id: `approval:${randomUUID()}`,
      actorDid: "did:awp:agent-a",
      capability: "payments.wire",
      toolName: "wire_money",
      toolArgs: { amount: 100 },
      irreversible: true,
      approver: "user:owner",
      escalationPath: ["user:owner"],
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    await store.approvals.create(record);
    return record;
  };

  it("serializes concurrent event appends into one valid hash chain", async () => {
    const type = `TEST_APPEND_${randomUUID()}`;
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        store.events.append({ type, actorDid: "did:awp:agent-a", payload: { i } })
      )
    );
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    expect(await store.events.list({ type })).toHaveLength(12);
    expect((await store.events.verifyChain()).valid).toBe(true);
  });

  it("lets exactly one of many concurrent consumers use an approved record", async () => {
    for (let round = 0; round < 10; round++) {
      const { id } = await pendingApproval();
      await store.approvals.decide(id, { status: "approved", decisionBy: "user:owner" });
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          store.approvals.consume(id, { consumedBy: "did:awp:agent-a" })
        )
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    }
  });

  it("rejects a decision whose record was approved and consumed after it read it as pending", async () => {
    const record = await pendingApproval();
    const other = await raw.connect();
    let late: Promise<unknown>;
    try {
      // The other writer holds the row, so the late decision reads `pending`
      // and then waits on its UPDATE until the other writer has committed.
      await other.query("BEGIN");
      await other.query("SELECT id FROM awp_approvals WHERE id = $1 FOR UPDATE", [record.id]);
      late = store.approvals
        .decide(record.id, { status: "approved", decisionBy: "user:owner" })
        .then(
          () => "decided",
          (err: Error) => err.message
        );
      for (let i = 0; i < 200; i++) {
        const waiting = await raw.query(
          "SELECT 1 FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')"
        );
        if (waiting.rowCount) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await other.query(
        "UPDATE awp_approvals SET status = 'consumed', record_json = $1 WHERE id = $2",
        [
          JSON.stringify({
            ...record,
            status: "consumed",
            decisionBy: "user:owner",
            consumedBy: record.actorDid,
          }),
          record.id,
        ]
      );
      await other.query("COMMIT");
    } catch (err) {
      await other.query("ROLLBACK");
      throw err;
    } finally {
      other.release();
    }
    expect(await late).toMatch(/already consumed/);
    expect(await store.approvals.get(record.id)).toMatchObject({
      status: "consumed",
      consumedBy: record.actorDid,
    });
  });
});
