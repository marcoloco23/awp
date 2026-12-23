/**
 * Single-use approval guarantees under real PostgreSQL concurrency. Skipped
 * unless `AWP_TEST_POSTGRES_URL` points at a disposable database; see
 * `packages/awp-store/src/postgres.integration.test.ts` for how to start one.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresStore } from "@agent-workspace/store";
import { ApprovalExpiredError, PolicyEngine } from "./policy-engine.js";

const url = process.env.AWP_TEST_POSTGRES_URL;

describe.runIf(url)("PolicyEngine approvals on a real PostgreSQL server", () => {
  let store: PostgresStore;
  let engine: PolicyEngine;
  const id = `pg-${randomUUID()}`;
  const did = `did:awp:${id}`;

  beforeAll(async () => {
    store = new PostgresStore({ connectionString: url });
    // Two test files migrating an empty database at once can collide; the retry sees it migrated
    await store.initialize().catch(() => store.initialize());
    const now = new Date().toISOString();
    await store.agents.upsert({
      id,
      did,
      name: id,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    engine = new PolicyEngine({
      store,
      mode: "enforced",
      policy: { approvals: { highBlastRadiusTools: ["wire_money"] } },
    });
  });

  afterAll(async () => {
    await store?.close();
  });

  const approvedCall = async (amount: number) => {
    const call = { actorDid: did, toolName: "wire_money", toolArgs: { amount, run: id } };
    const approvalId = (await engine.authorizeToolCall(call)).approval!.id;
    await engine.decideApproval(approvalId, { status: "approved", decisionBy: "user:owner" });
    return { ...call, approvalId };
  };
  const consumedEvents = async (approvalId: string) =>
    (await store.events.list({ type: "APPROVAL_CONSUMED" })).filter(
      (e) => e.payload.approvalId === approvalId
    );

  it("allows exactly one of four concurrent identical calls and logs its consumption", async () => {
    for (let round = 0; round < 10; round++) {
      const call = await approvedCall(round);
      const results = await Promise.all(
        Array.from({ length: 4 }, () => engine.authorizeToolCall(call))
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(1);
      expect(results.filter((r) => r.outcome === "require_approval")).toHaveLength(3);
      expect((await store.approvals.get(call.approvalId))?.status).toBe("consumed");
      expect(await consumedEvents(call.approvalId)).toHaveLength(1);
    }
    expect((await store.events.verifyChain()).valid).toBe(true);
  });

  it("refuses a decision on a request past its expiry and writes nothing", async () => {
    let at = new Date();
    const timed = new PolicyEngine({
      store,
      mode: "enforced",
      policy: { approvals: { highBlastRadiusTools: ["wire_money"], approvalTtlMs: 60_000 } },
      now: () => at,
    });
    const call = { actorDid: did, toolName: "wire_money", toolArgs: { amount: 300, run: id } };
    const approval = (await timed.authorizeToolCall(call)).approval!;
    at = new Date(Date.parse(approval.expiresAt!));
    await expect(
      timed.decideApproval(approval.id, { status: "approved", decisionBy: "user:owner" })
    ).rejects.toBeInstanceOf(ApprovalExpiredError);
    expect((await store.approvals.get(approval.id))?.status).toBe("pending");
    const decided = (await store.events.list({ type: "APPROVAL_DECIDED" })).filter(
      (e) => e.payload.approvalId === approval.id
    );
    expect(decided).toHaveLength(0);
  });

  it("opens one pending request for concurrent identical calls", async () => {
    for (let round = 200; round < 210; round++) {
      const call = { actorDid: did, toolName: "wire_money", toolArgs: { amount: round, run: id } };
      const results = await Promise.all(
        Array.from({ length: 4 }, () => engine.authorizeToolCall(call))
      );
      expect(new Set(results.map((r) => r.approval?.id)).size).toBe(1);
      const pending = (await store.approvals.list({ status: "pending", actorDid: did })).filter(
        (a) => a.toolArgs.amount === round
      );
      expect(pending).toHaveLength(1);
    }
  });

  it("allows a resumed call while other writers append events", async () => {
    for (let round = 100; round < 110; round++) {
      const call = await approvedCall(round);
      let stop = false;
      const writers = Array.from({ length: 2 }, async () => {
        while (!stop)
          await store.events.append({ type: "TEST_NOISE", actorDid: "did:awp:other", payload: {} });
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const decision = await engine.authorizeToolCall(call).finally(() => {
        stop = true;
      });
      await Promise.all(writers);
      expect(decision.allowed).toBe(true);
      expect(await consumedEvents(call.approvalId)).toHaveLength(1);
    }
    expect((await store.events.verifyChain()).valid).toBe(true);
  });
});
