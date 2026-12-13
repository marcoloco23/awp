import { describe, it, expect } from "vitest";
import { createGovernancePolicy } from "@agent-workspace/utils";
import { TieredModelRouter } from "./model-router.js";

describe("TieredModelRouter", () => {
  it("maps OGP seats to cheap / mid / frontier tiers by default", () => {
    const router = new TieredModelRouter();

    const contributor = router.route({ seat: "contributor" });
    expect(contributor.tier).toBe("cheap");
    expect(contributor.useDeterministicVerifier).toBe(false);

    const toolSeat = router.route({ seat: "tool" });
    expect(toolSeat.tier).toBe("cheap");

    const lead = router.route({ seat: "accountable" });
    expect(lead.tier).toBe("mid");

    const arbiter = router.route({ seat: "arbiter" });
    expect(arbiter.tier).toBe("frontier");
  });

  it("routes escalated disputes and arbiter evaluations to deterministic verifiers when available", () => {
    const router = new TieredModelRouter();

    const escalatedWithVerifier = router.route({
      seat: "contributor",
      escalated: true,
      hasDeterministicVerifier: true,
    });
    expect(escalatedWithVerifier.useDeterministicVerifier).toBe(true);
    expect(escalatedWithVerifier.provider).toBe("deterministic-verifier");

    const escalatedWithoutVerifier = router.route({
      seat: "contributor",
      escalated: true,
      hasDeterministicVerifier: false,
    });
    expect(escalatedWithoutVerifier.useDeterministicVerifier).toBe(false);
    expect(escalatedWithoutVerifier.tier).toBe("frontier");
    expect(escalatedWithoutVerifier.escalated).toBe(true);
  });

  it("honors policy-configured tier targets, seat overrides, org overrides, and verifier preference", () => {
    const policy = createGovernancePolicy({
      routing: {
        tiers: {
          cheap: {
            provider: "openrouter",
            model: "qwen/qwen-2.5-7b-instruct",
            baseURL: "https://openrouter.ai/api/v1",
          },
          mid: {
            provider: "anthropic",
            model: "claude-sonnet-4-20250514",
          },
          frontier: {
            provider: "anthropic",
            model: "claude-opus-4-20250514",
          },
        },
        preferDeterministicVerifier: false,
        orgOverrides: {
          "org:security-audit": "frontier",
        },
      },
    });

    const router = new TieredModelRouter({ policy });

    const worker = router.route({ seat: "contributor" });
    expect(worker.provider).toBe("openrouter");
    expect(worker.model).toBe("qwen/qwen-2.5-7b-instruct");
    expect(worker.baseURL).toBe("https://openrouter.ai/api/v1");

    const lead = router.route({ seat: "accountable" });
    expect(lead.provider).toBe("anthropic");
    expect(lead.model).toBe("claude-sonnet-4-20250514");

    const auditTeam = router.route({ seat: "contributor", orgId: "org:security-audit" });
    expect(auditTeam.tier).toBe("frontier");
    expect(auditTeam.model).toBe("claude-opus-4-20250514");

    // preferDeterministicVerifier=false routes arbiter to frontier LLM even if verifier exists
    const arbiter = router.route({ seat: "arbiter", hasDeterministicVerifier: true });
    expect(arbiter.useDeterministicVerifier).toBe(false);
    expect(arbiter.model).toBe("claude-opus-4-20250514");
  });
});
