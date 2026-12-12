import { describe, it, expect } from "vitest";
import type { OrganizationFrontmatter } from "@agent-workspace/core";
import { buildOrgTree, checkBudget, rollupBudget } from "./organization.js";
import {
  DEFAULT_GOVERNANCE_POLICY,
  createGovernancePolicy,
  isConstitutionPath,
  migrateSoulGovernanceToCapabilities,
  migrateSwarmGovernanceToOrgEscalation,
  normalizeLegacyGovernance,
  parseDeathTriggerCondition,
} from "./policy.js";

describe("Unified GovernancePolicy helpers", () => {
  it("createGovernancePolicy returns defaults without mutating DEFAULT_GOVERNANCE_POLICY", () => {
    const policy = createGovernancePolicy({
      id: "policy:custom",
      propagation: { maxHops: 2 },
    });

    expect(policy.id).toBe("policy:custom");
    expect(policy.mode).toBe("enforced");
    expect(policy.propagation.maxHops).toBe(2);
    expect(policy.propagation.maxFanOutPerWindow).toBe(
      DEFAULT_GOVERNANCE_POLICY.propagation.maxFanOutPerWindow
    );
    expect(DEFAULT_GOVERNANCE_POLICY.propagation.maxHops).toBe(3);
  });

  it("migrates deprecated SwarmGovernance to OGP OrgEscalation with warning", () => {
    const warnings: string[] = [];
    const esc = migrateSwarmGovernanceToOrgEscalation(
      { humanLead: "user:marc", vetoPower: true, escalationThreshold: 0.4 },
      (w) => warnings.push(w)
    );

    expect(esc).toEqual({
      escalateTo: "user:marc",
      vetoPower: true,
      confidenceThreshold: 0.4,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("SwarmGovernance is deprecated");
  });

  it("migrates deprecated SoulGovernance to OGP capabilities with warning", () => {
    const warnings: string[] = [];
    const caps = migrateSoulGovernanceToCapabilities(
      {
        humanApprovalRequired: ["deploy:prod", "email:external"],
        autonomouslyAllowed: ["read:artifacts"],
      },
      (w) => warnings.push(w)
    );

    expect(caps).toEqual([
      { name: "deploy:prod", irreversible: true, requiresApproval: true },
      { name: "email:external", irreversible: true, requiresApproval: true },
      { name: "read:artifacts", irreversible: false, requiresApproval: false },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("SoulGovernance is deprecated");
  });

  it("normalizes legacy Swarm, Soul, Manifesto, and OGP configs with precedence", () => {
    const warnings: string[] = [];
    const org: OrganizationFrontmatter = {
      awp: "0.4.0",
      ogp: "1.0",
      type: "organization",
      id: "org:acme",
      name: "Acme",
      kind: "org",
      mission: "Coordinate",
      status: "active",
      created: "2026-01-01T00:00:00.000Z",
      parent: null,
      children: [],
      accountableAgent: "did:awp:lead",
      humanOwner: "user:marc",
      members: [],
      capabilities: [
        { name: "deploy:prod", irreversible: true, requiresApproval: true },
      ],
      escalation: { confidenceThreshold: 0.45, vetoPower: true },
    };

    const { policy, warnings: collected } = normalizeLegacyGovernance(
      {
        swarmGovernance: { humanLead: "user:old", escalationThreshold: 0.2, vetoPower: false },
        soulGovernance: { humanApprovalRequired: ["delete:db"] },
        manifesto: {
          id: "manifesto:purification",
          name: "Purification",
          constraints: { maxAgents: 15, maxConcurrentTasks: 4, trustBudget: 40 },
          governance: {
            humanApprovalRequired: ["agent-instantiation"],
            escalationThreshold: 0.3,
            vetoPower: true,
          },
          lifecycle: {
            birthRequires: ["role-proposal"],
            deathTriggers: [{ condition: "violations >= 3", action: "retire" }],
          },
        },
        org,
        policy: { propagation: { maxHops: 2 } },
      },
      { warn: (w) => warnings.push(w) }
    );

    expect(warnings).toHaveLength(3);
    expect(collected).toEqual(warnings);
    expect(policy.rootOrgId).toBe("org:acme");
    expect(policy.spawn.maxAgents).toBe(15);
    expect(policy.spawn.maxConcurrentTasks).toBe(4);
    expect(policy.spawn.trustBudget).toBe(40);
    expect(policy.propagation.maxHops).toBe(2);
    expect(policy.approvals.escalationThreshold).toBe(0.45);
    expect(policy.approvals.requireApprovalForCapabilities).toEqual(
      expect.arrayContaining(["delete:db", "agent-instantiation", "deploy:prod"])
    );
    expect(policy.lifecycle.birthRequires).toEqual(["role-proposal"]);
    expect(policy.lifecycle.deathTriggers).toHaveLength(1);
  });

  it("isConstitutionPath protects identity, soul, schedules, policy, and path traversals", () => {
    expect(isConstitutionPath("SOUL.md")).toBe(true);
    expect(isConstitutionPath("IDENTITY.md")).toBe(true);
    expect(isConstitutionPath("HEARTBEAT.md")).toBe(true);
    expect(isConstitutionPath("POLICY.md")).toBe(true);
    expect(isConstitutionPath("MANIFESTO.md")).toBe(true);
    expect(isConstitutionPath(".awp/workspace.json")).toBe(true);
    expect(isConstitutionPath("organizations/acme.md")).toBe(true);
    expect(isConstitutionPath("schedules/daily.md")).toBe(true);
    expect(isConstitutionPath("../SOUL.md")).toBe(true);
    expect(isConstitutionPath("artifacts/../../IDENTITY.md")).toBe(true);
    expect(isConstitutionPath("artifacts/../SOUL")).toBe(true);

    expect(isConstitutionPath("artifacts/research-notes.md")).toBe(false);
    expect(isConstitutionPath("memory/2026-12-13.md")).toBe(false);
  });

  it("parseDeathTriggerCondition parses declarative and structured conditions", () => {
    expect(
      parseDeathTriggerCondition({
        condition: "reliability < 0.3 for 3 consecutive contracts",
        action: "suspend-delegation",
      })
    ).toEqual({
      metric: "consecutive_low_reliability",
      operator: "<",
      threshold: 0.3,
      consecutiveCount: 3,
    });

    expect(
      parseDeathTriggerCondition({
        condition: "violations >= 4",
        action: "retire",
      })
    ).toEqual({
      metric: "violations",
      operator: ">=",
      threshold: 4,
    });

    expect(
      parseDeathTriggerCondition({
        condition: "inactive for 6 months",
        action: "archive",
      })
    ).toEqual({
      metric: "inactivity_days",
      operator: ">=",
      threshold: 180,
    });
  });

  it("rollupBudget and checkBudget maintain exact cent precision without IEEE-754 drift", () => {
    const base: OrganizationFrontmatter = {
      awp: "0.4.0",
      ogp: "1.0",
      type: "organization",
      id: "org:root",
      name: "Root",
      kind: "org",
      mission: "M",
      status: "active",
      created: "2026-01-01T00:00:00.000Z",
      parent: null,
      children: ["org:a", "org:b"],
      accountableAgent: "did:awp:lead",
      humanOwner: "user:marc",
      members: [],
      capabilities: [],
      budget: { currency: "USD", allocation: { spend: 0.3 }, consumption: { spend: 0.1 } },
    };
    const childA: OrganizationFrontmatter = {
      ...base,
      id: "org:a",
      kind: "team",
      parent: "org:root",
      children: [],
      budget: { currency: "USD", allocation: { spend: 0.2 }, consumption: { spend: 0.1 } },
    };
    const childB: OrganizationFrontmatter = {
      ...base,
      id: "org:b",
      kind: "team",
      parent: "org:root",
      children: [],
      budget: { currency: "USD", allocation: { spend: 0.2 }, consumption: { spend: 0.1 } },
    };

    const tree = buildOrgTree([base, childA, childB]);
    const rollup = rollupBudget(tree, "org:root");
    expect(rollup.subtreeConsumption.spend).toBe(0.3);
    expect(rollup.overBudget).toBe(false);

    const nextCent = checkBudget(tree, "org:root", { spend: 0.01 });
    expect(nextCent.withinBudget).toBe(false);
    expect(nextCent.exceededLines).toEqual(["spend"]);
  });
});
