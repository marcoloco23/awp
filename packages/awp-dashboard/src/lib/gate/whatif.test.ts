import { describe, expect, it } from "vitest";
import { DEFAULT_FLEET_POLICY, GATE_KINDS } from "@agent-workspace/utils/gate";
import { policyWithRules, rulesFromPolicy, whatIf, type WhatIfObs, type WhatIfRules } from "./whatif";

const MIN = 60_000;
let n = 0;
function obs(minute: number, over: Partial<WhatIfObs> = {}): WhatIfObs {
  n++;
  const o = {
    t: minute * MIN,
    sessionId: "s1",
    project: "app",
    call: n,
    class: "push-merge-main",
    kind: "git-push-main",
    effect: "write",
    target: "origin/main",
    verdict: "require_approval",
    ...over,
  };
  return { ...o, ck: `${o.class}/${o.kind}`, ce: `${o.class}/${o.effect}`, ckt: `${o.class}\u0000${o.kind}\u0000${o.target ?? ""}` };
}

const pushes: WhatIfRules = { classKinds: ["push-merge-main/git-push-main"], classEffects: [] };
const none = { minutes: 0, scope: "session" as const };

describe("whatIf", () => {
  it("does not extend a grant when a call that asks for something else also uses it", () => {
    // 60 min grants per session. Hand-computed:
    //   0 min  push to main            asks; push granted until 60
    //  30 min push to main + merge     asks (merge is new); merge granted until 90, push stays until 60
    //  75 min push to main            asks again: its grant ended at 60
    //  80 min merge                   covered by the grant of 30
    const merge = { class: "push-merge-main", kind: "gh-pr-merge", target: "pr 42" };
    const rules: WhatIfRules = { classKinds: ["push-merge-main/git-push-main", "push-merge-main/gh-pr-merge"], classEffects: [] };
    const result = whatIf(
      [obs(0), obs(30, { call: 2000 }), obs(30, { call: 2000, ...merge }), obs(75), obs(80, merge)],
      rules,
      { minutes: 60, scope: "session" },
      1
    );
    expect(result).toMatchObject({ askCalls: 3, askParts: 3, coveredByGrant: 1 });
  });

  it("counts a call once however many of its parts ask, and a deny never asks", () => {
    const rules: WhatIfRules = { classKinds: [], classEffects: ["cloud-prod/write"] };
    const result = whatIf(
      [
        obs(0, { call: 1000, class: "cloud-prod", kind: "terraform", effect: "write", target: "terraform apply" }),
        obs(0, { call: 1000, class: "cloud-prod", kind: "aws", effect: "write", target: "ecs update-service" }),
        obs(1, { class: "cloud-prod", kind: "aws", effect: "read", target: "s3 ls" }),
        obs(2, { class: "cloud-prod", kind: "aws", effect: "write", verdict: "deny" }),
      ],
      rules,
      none,
      2
    );
    expect(result).toMatchObject({ askCalls: 1, askParts: 2, asksPerDay: 0.5, askPartsPerDay: 1 });
    expect(result.byClass).toEqual({ "cloud-prod": 1 });
    expect(result.byClassKind).toEqual({ "cloud-prod/terraform": 1, "cloud-prod/aws": 1 });
  });

  it("asks again after a grant runs out, and only for the same class, kind and target", () => {
    const list = [
      obs(0),
      obs(10),
      obs(14),
      obs(16), // the 15-minute grant from minute 0 has run out
      obs(20, { target: "origin/release" }), // another target asks
      obs(25),
    ];
    expect(whatIf(list, pushes, none, 1).askCalls).toBe(6);
    const granted = whatIf(list, pushes, { minutes: 15, scope: "session" }, 1);
    expect(granted.askCalls).toBe(3);
    expect(granted.coveredByGrant).toBe(3);
    expect(whatIf(list, pushes, { minutes: 60, scope: "session" }, 1).askCalls).toBe(2);
  });

  it("scopes a grant to the session or to the project", () => {
    const list = [obs(0, { sessionId: "a" }), obs(5, { sessionId: "b" }), obs(7, { sessionId: "b", project: "other" })];
    expect(whatIf(list, pushes, { minutes: 15, scope: "session" }, 1).askCalls).toBe(2);
    expect(whatIf(list, pushes, { minutes: 15, scope: "repo" }, 1).askCalls).toBe(2);
    expect(whatIf(list.slice(0, 2), pushes, { minutes: 15, scope: "repo" }, 1).askCalls).toBe(1);
  });

  it("reports the median and longest gap between asks, and no rate under a full day", () => {
    const result = whatIf([obs(0), obs(10), obs(40), obs(100)], pushes, none, 0.5);
    expect(result.medianGapMs).toBe(30 * MIN);
    expect(result.longestGapMs).toBe(60 * MIN);
    expect(result.asksPerDay).toBeNull();
    expect(whatIf([obs(0)], pushes, none, 1)).toMatchObject({ medianGapMs: null, longestGapMs: null });
    expect(whatIf([obs(0), obs(10), obs(30)], pushes, none, 1).medianGapMs).toBe(15 * MIN);
  });

  it("orders calls by time, not by their place in the log", () => {
    const result = whatIf([obs(20), obs(0), obs(10)], pushes, { minutes: 15, scope: "session" }, 1);
    expect(result.askCalls).toBe(2);
  });
});

describe("rules and the policy document", () => {
  it("reads the rules of the default fleet policy and models all of it", () => {
    const { rules, unmodeled } = rulesFromPolicy(DEFAULT_FLEET_POLICY as Record<string, unknown>);
    expect(unmodeled).toEqual([]);
    expect(rules.classEffects).toEqual(["cloud-prod/write"]);
    expect(rules.classKinds).toContain("spend-outward/slack-send");
    expect(rules.classKinds).not.toContain("spend-outward/github-write");
  });

  it("names what it does not model", () => {
    const { unmodeled } = rulesFromPolicy({
      approvals: {
        requireApprovalForCapabilities: ["gate:cloud-prod"],
        highBlastRadiusArgRules: [{ toolName: "Bash", argPath: "target", match: "x" }],
      },
    });
    expect(unmodeled).toHaveLength(2);
  });

  it("writes the chosen rules into the policy, keeping everything else and the existing reasons", () => {
    const policy = {
      ...(DEFAULT_FLEET_POLICY as Record<string, unknown>),
      approvals: {
        ...(DEFAULT_FLEET_POLICY.approvals as Record<string, unknown>),
        highBlastRadiusArgRules: [
          ...(DEFAULT_FLEET_POLICY.approvals?.highBlastRadiusArgRules ?? []),
          { toolName: "Bash", argPath: "target", match: "x", reason: "custom" },
        ],
      },
    };
    const chosen: WhatIfRules = {
      classKinds: ["push-merge-main/gh-pr-merge", "spend-outward/github-write"],
      classEffects: ["cloud-prod/write"],
    };
    const next = policyWithRules(policy, chosen, GATE_KINDS);
    expect(next.id).toBe("policy:fleet-shadow");
    const rules = (next.approvals as { highBlastRadiusArgRules: { argPath: string; match: string; reason: string }[] })
      .highBlastRadiusArgRules;
    expect(rules[0]).toMatchObject({ toolName: "Bash", reason: "custom" });
    expect(rules.find((r) => r.match === "push-merge-main/gh-pr-merge")?.reason).toBe("Merge of a pull request");
    expect(rules.find((r) => r.match === "spend-outward/github-write")?.reason).toBe(
      "Approval for spend-outward/github-write"
    );
    expect(rulesFromPolicy(next).rules).toEqual(chosen);
    // Unchanged choices give back the same rules
    const same = rulesFromPolicy(DEFAULT_FLEET_POLICY as Record<string, unknown>).rules;
    expect(
      rulesFromPolicy(policyWithRules(DEFAULT_FLEET_POLICY as Record<string, unknown>, same, GATE_KINDS)).rules
    ).toEqual(same);
  });
});
