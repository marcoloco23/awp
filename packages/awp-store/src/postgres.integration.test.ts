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
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresStore } from "./postgres-store.js";
import type { ApprovalRecord, SocietyStore } from "./types.js";
import { withWorkspaceStore } from "./workspace-session.js";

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

describe.runIf(url)("withWorkspaceStore on a real PostgreSQL server", () => {
  // Two stores with a pool each stand in for two processes
  let storeA: PostgresStore;
  let storeB: PostgresStore;
  let key: string;

  beforeAll(async () => {
    storeA = new PostgresStore({ connectionString: url });
    await storeA.initialize().catch(() => storeA.initialize());
    storeB = new PostgresStore({ connectionString: url });
    await storeB.initialize();
  });

  beforeEach(() => {
    key = `memory/${randomUUID()}.md`;
  });

  afterAll(async () => {
    await storeA?.close();
    await storeB?.close();
  });

  /** Read the entry list, wait, write it back with one more entry: lost unless serialized */
  const appendEntry = async (tx: SocietyStore, entry: string, pauseMs = 0): Promise<void> => {
    const existing = await tx.documents.get(key);
    const entries = [...((existing?.frontmatter.entries as string[] | undefined) ?? []), entry];
    if (pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    await tx.documents.upsert({
      key,
      docType: "memory-daily",
      frontmatter: { entries },
      body: "",
      updatedAt: new Date().toISOString(),
    });
  };

  const entriesOf = async (): Promise<string[]> =>
    (((await storeA.documents.get(key))?.frontmatter.entries as string[] | undefined) ?? []).sort();

  it("keeps every update when sessions on different connections read, wait and write", async () => {
    const names = Array.from({ length: 16 }, (_, i) => `entry-${String(i).padStart(2, "0")}`);
    await Promise.all(
      names.map((name, i) =>
        withWorkspaceStore("/unused", (tx) => appendEntry(tx, name, 15), {
          store: i % 2 ? storeA : storeB,
          mutate: true,
        })
      )
    );
    expect(await entriesOf()).toEqual(names);
  });

  it("keeps every update when separate processes write through AWP_STORE_URL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "awp-pg-session-"));
    try {
      const script = join(dir, "worker.mjs");
      await writeFile(
        script,
        `
        const { withWorkspaceStore } = await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
        const [, , key, worker] = process.argv;
        for (let i = 0; i < 4; i++) {
          await withWorkspaceStore(
            "/unused",
            async (store) => {
              const existing = await store.documents.get(key);
              const entries = [...(existing?.frontmatter.entries ?? []), "w" + worker + "-" + i];
              await new Promise((r) => setTimeout(r, 5));
              await store.documents.upsert({
                key,
                docType: "memory-daily",
                frontmatter: { entries },
                body: "",
                updatedAt: new Date().toISOString(),
              });
            },
            { mutate: true }
          );
        }
        `,
        "utf-8"
      );
      const failures: string[] = [];
      await Promise.all(
        Array.from({ length: 8 }, async (_, worker) => {
          const child = spawn(process.execPath, ["--no-warnings", script, key, String(worker)], {
            env: { ...process.env, AWP_STORE_URL: url },
            stdio: ["ignore", "ignore", "pipe"],
          });
          let stderr = "";
          child.stderr.on("data", (chunk) => (stderr += chunk));
          const [code] = await once(child, "exit");
          if (code !== 0) failures.push(stderr.trim().split("\n").slice(0, 6).join("\n"));
        })
      );
      expect(failures).toEqual([]);
      const expected = Array.from({ length: 8 }, (_, w) =>
        Array.from({ length: 4 }, (_, i) => `w${w}-${i}`)
      ).flat();
      expect(await entriesOf()).toEqual(expected.sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("rolls back a failed session and lets a nested session join instead of deadlocking", async () => {
    await expect(
      withWorkspaceStore(
        "/unused",
        async (tx) => {
          await appendEntry(tx, "outer");
          await withWorkspaceStore("/unused", (inner) => appendEntry(inner, "inner"), {
            store: storeA,
            mutate: true,
          });
          const seen = await withWorkspaceStore("/unused", (inner) => inner.documents.get(key), {
            store: storeA,
          });
          expect(seen?.frontmatter.entries).toEqual(["outer", "inner"]);
          throw new Error("session failed");
        },
        { store: storeA, mutate: true }
      )
    ).rejects.toThrow("session failed");
    expect(await storeA.documents.get(key)).toBeNull();
  }, 10_000);

  it("appends events from inside sessions while plain appends run, without a deadlock", async () => {
    const type = `TEST_SESSION_${randomUUID()}`;
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        i % 2
          ? storeB.events.append({ type, actorDid: "did:awp:agent-a", payload: { i } })
          : withWorkspaceStore(
              "/unused",
              async (tx) => {
                await appendEntry(tx, `entry-${i}`, 5);
                await tx.events.append({ type, actorDid: "did:awp:agent-a", payload: { i } });
              },
              { store: storeA, mutate: true }
            )
      )
    );
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    expect(await storeA.events.list({ type })).toHaveLength(12);
    expect((await storeA.events.verifyChain()).valid).toBe(true);
    expect(await entriesOf()).toHaveLength(6);
  }, 20_000);
});
