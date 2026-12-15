import { describe, it, expect } from "vitest";
import { SqliteStore } from "@agent-workspace/store";
import { PolicyEngine } from "./policy-engine.js";
import { routeAuthority, evaluateAuthority, type AuthorityInput } from "./authority.js";

const input: AuthorityInput = {
  now: 1,
  policy: "adaptive",
  proposal: "track",
  weights: { a: 4, b: 3, c: 2 },
  reports: ["a", "b", "c"].map((origin) => ({ origin, value: "rebook", observed: 1, arrived: 1 })),
};
const request = { actorDid: "did:awp:worker", toolName: "classify", toolArgs: { caseId: 1 } };
const allowed = ["track", "rebook"];
describe("adaptive authority", () => {
  it("accepts a supported proposal, overrides a contradicted one and holds uncertainty", () => {
    expect(routeAuthority(input)).toMatchObject({ route: "evidence", action: "rebook" });
    expect(routeAuthority({ ...input, proposal: "rebook" }).route).toBe("agent");
    expect(routeAuthority({ ...input, now: 2 })).toMatchObject({ route: "human", action: null });
    expect(routeAuthority({ ...input, requireHuman: true }).route).toBe("human");
  });
  it("does not multiply mirrored reports or bind conflicting observations", () => {
    const a = input.reports[0];
    expect(routeAuthority({ ...input, reports: [a, a, a] }).route).toBe("human");
    expect(
      routeAuthority({ ...input, reports: [...input.reports, { ...a, value: "track" }] }).route
    ).toBe("human");
  });
  it("allows a supported revision only under the less conservative policy", () => {
    const revised = {
      ...input,
      reports: [
        ...input.reports.slice(1).map((r) => ({ ...r, value: "track" })),
        { ...input.reports[0], observed: 0 },
      ],
    };
    expect(routeAuthority(revised)).toMatchObject({
      route: "agent",
      reason: "consistent proposal",
    });
    expect(routeAuthority({ ...revised, policy: "cautious" }).route).toBe("human");
    expect(routeAuthority({ ...revised, weights: { a: 6, b: 3, c: 2 } })).toMatchObject({
      route: "agent",
      reason: "current evidence supports revision",
    });
  });
  it("keeps decisions pending until a bound approval and rejects mismatched resumption", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      const engine = new PolicyEngine({ store, mode: "enforced" });
      const review = { ...input, requireHuman: true };
      const held = await evaluateAuthority(engine, review, allowed, request);
      expect(held).toMatchObject({ route: "human", action: null });
      if (!("approvalId" in held) || !held.approvalId) throw Error("Missing approval");
      const resume = { ...request, approvalId: held.approvalId };
      expect((await evaluateAuthority(engine, review, allowed, resume)).action).toBeNull();
      await engine.decideApproval(held.approvalId, {
        status: "approved",
        decisionBy: "user:owner",
      });
      expect(await evaluateAuthority(engine, review, allowed, resume)).toMatchObject({
        route: "human",
        action: "track",
      });
      expect((await evaluateAuthority(engine, input, allowed, resume)).action).toBeNull();
      expect(
        (await evaluateAuthority(engine, review, allowed, { ...resume, toolArgs: { caseId: 2 } }))
          .action
      ).toBeNull();
      expect(
        (await evaluateAuthority(engine, input, allowed, { ...request, irreversible: true })).action
      ).toBeNull();
      await expect(evaluateAuthority(engine, input, ["track"], request)).rejects.toThrow(
        "Unexpected action"
      );
      const second = await evaluateAuthority(engine, review, allowed, request);
      if (!second.approvalId) throw Error("Missing approval");
      await engine.decideApproval(second.approvalId, {
        status: "denied",
        decisionBy: "user:owner",
      });
      expect(
        await evaluateAuthority(engine, review, allowed, {
          ...request,
          approvalId: second.approvalId,
        })
      ).toMatchObject({ route: "denied", action: null });
      engine.setMode("advisory");
      await expect(evaluateAuthority(engine, input, allowed, request)).rejects.toThrow("enforced");
    } finally {
      await store.close();
    }
  });
});
