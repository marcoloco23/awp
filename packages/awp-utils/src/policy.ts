/**
 * Unified Governance Policy helpers.
 *
 * Normalizes declarative Public Governance Graph policies (`GovernancePolicy`)
 * and provides backward-compatible migration with deprecation warnings for
 * legacy `SwarmGovernance`, `SoulGovernance`, and `ManifestoConfig.governance`
 * structures.
 */

import { posix } from "node:path";
import { POLICY_VERSION } from "@agent-workspace/core";
import type {
  AntiPatternRule,
  ComparisonOperator,
  DeathTriggerMetric,
  DeathTriggerRule,
  GovernancePolicy,
  OrgCapability,
  OrgEscalation,
  OrganizationFrontmatter,
  PartialGovernancePolicy,
  SoulGovernance,
  SwarmGovernance,
} from "@agent-workspace/core";

/**
 * Default constitution files that are strictly read-only for worker agents.
 */
export const DEFAULT_IMMUTABLE_CONSTITUTION_FILES: readonly string[] = [
  "IDENTITY.md",
  "SOUL.md",
  "HEARTBEAT.md",
  "AGENTS.md",
  "POLICY.md",
  "MANIFESTO.md",
  "manifesto.json",
  ".awp/workspace.json",
];

/**
 * Canonical default `GovernancePolicy` applied when no overrides are specified.
 */
export const DEFAULT_GOVERNANCE_POLICY: GovernancePolicy = {
  policyVersion: POLICY_VERSION,
  id: "policy:default",
  name: "Default AWP Governance Policy",
  mode: "enforced",
  constitution: {
    immutableFiles: [...DEFAULT_IMMUTABLE_CONSTITUTION_FILES],
    allowedMutators: ["human_owner", "rule_patch_supermajority"],
    rulePatchQuorum: 7,
    supermajorityFraction: 5 / 7,
  },
  propagation: {
    maxHops: 3,
    maxFanOutPerWindow: 10,
    windowMs: 60_000,
    maxDirectoryQueriesPerWindow: 20,
    anomalyFailureThreshold: 5,
    quarantineOnHopViolation: true,
  },
  spawn: {
    maxAgents: 30,
    maxConcurrentTasks: 20,
    maxContractsPerAgent: 5,
    taskBudgetPerCycle: 10,
    trustBudget: 100,
  },
  lifecycle: {
    birthRequires: [],
    deathTriggers: [],
  },
  approvals: {
    requireApprovalForCapabilities: [],
    autoEscalateIrreversible: true,
    highBlastRadiusTools: [],
    highBlastRadiusArgRules: [],
    escalationThreshold: 0.3,
    vetoPower: true,
  },
  antiPatterns: [],
  jury: {
    retractionQuorum: 5,
    retractionThreshold: 3,
    sanctionQuorum: 5,
    sanctionThreshold: 3,
    rulePatchQuorum: 7,
    rulePatchThreshold: 5,
    maxActiveProposalsPerAgent: 3,
  },
};

/**
 * Construct a complete `GovernancePolicy` by merging partial overrides onto
 * `DEFAULT_GOVERNANCE_POLICY` without mutating the defaults.
 */
export function createGovernancePolicy(
  overrides?: PartialGovernancePolicy
): GovernancePolicy {
  if (!overrides) {
    return {
      ...DEFAULT_GOVERNANCE_POLICY,
      constitution: {
        ...DEFAULT_GOVERNANCE_POLICY.constitution,
        immutableFiles: [...DEFAULT_GOVERNANCE_POLICY.constitution.immutableFiles],
        allowedMutators: [...DEFAULT_GOVERNANCE_POLICY.constitution.allowedMutators],
      },
      propagation: { ...DEFAULT_GOVERNANCE_POLICY.propagation },
      spawn: { ...DEFAULT_GOVERNANCE_POLICY.spawn },
      lifecycle: {
        birthRequires: [...DEFAULT_GOVERNANCE_POLICY.lifecycle.birthRequires],
        deathTriggers: [...DEFAULT_GOVERNANCE_POLICY.lifecycle.deathTriggers],
      },
      approvals: {
        ...DEFAULT_GOVERNANCE_POLICY.approvals,
        requireApprovalForCapabilities: [
          ...DEFAULT_GOVERNANCE_POLICY.approvals.requireApprovalForCapabilities,
        ],
        highBlastRadiusTools: [...DEFAULT_GOVERNANCE_POLICY.approvals.highBlastRadiusTools],
        highBlastRadiusArgRules: [
          ...(DEFAULT_GOVERNANCE_POLICY.approvals.highBlastRadiusArgRules ?? []),
        ],
      },
      antiPatterns: [...DEFAULT_GOVERNANCE_POLICY.antiPatterns],
      jury: { ...DEFAULT_GOVERNANCE_POLICY.jury },
    };
  }

  return {
    policyVersion: overrides.policyVersion ?? DEFAULT_GOVERNANCE_POLICY.policyVersion,
    id: overrides.id ?? DEFAULT_GOVERNANCE_POLICY.id,
    name: overrides.name ?? DEFAULT_GOVERNANCE_POLICY.name,
    mode: overrides.mode ?? DEFAULT_GOVERNANCE_POLICY.mode,
    ...(overrides.rootOrgId !== undefined ? { rootOrgId: overrides.rootOrgId } : {}),
    ...(overrides.budgets !== undefined ? { budgets: { ...overrides.budgets } } : {}),
    constitution: {
      immutableFiles: overrides.constitution?.immutableFiles
        ? [...overrides.constitution.immutableFiles]
        : [...DEFAULT_GOVERNANCE_POLICY.constitution.immutableFiles],
      allowedMutators: overrides.constitution?.allowedMutators
        ? [...overrides.constitution.allowedMutators]
        : [...DEFAULT_GOVERNANCE_POLICY.constitution.allowedMutators],
      rulePatchQuorum:
        overrides.constitution?.rulePatchQuorum ??
        DEFAULT_GOVERNANCE_POLICY.constitution.rulePatchQuorum,
      supermajorityFraction:
        overrides.constitution?.supermajorityFraction ??
        DEFAULT_GOVERNANCE_POLICY.constitution.supermajorityFraction,
    },
    propagation: {
      ...DEFAULT_GOVERNANCE_POLICY.propagation,
      ...(overrides.propagation ?? {}),
    },
    spawn: {
      ...DEFAULT_GOVERNANCE_POLICY.spawn,
      ...(overrides.spawn ?? {}),
    },
    lifecycle: {
      birthRequires: overrides.lifecycle?.birthRequires
        ? [...overrides.lifecycle.birthRequires]
        : [...DEFAULT_GOVERNANCE_POLICY.lifecycle.birthRequires],
      deathTriggers: overrides.lifecycle?.deathTriggers
        ? overrides.lifecycle.deathTriggers.map((t) => ({ ...t }))
        : [...DEFAULT_GOVERNANCE_POLICY.lifecycle.deathTriggers],
    },
    approvals: {
      ...DEFAULT_GOVERNANCE_POLICY.approvals,
      ...(overrides.approvals ?? {}),
      requireApprovalForCapabilities: overrides.approvals?.requireApprovalForCapabilities
        ? [...overrides.approvals.requireApprovalForCapabilities]
        : [...DEFAULT_GOVERNANCE_POLICY.approvals.requireApprovalForCapabilities],
      highBlastRadiusTools: overrides.approvals?.highBlastRadiusTools
        ? [...overrides.approvals.highBlastRadiusTools]
        : [...DEFAULT_GOVERNANCE_POLICY.approvals.highBlastRadiusTools],
      highBlastRadiusArgRules: overrides.approvals?.highBlastRadiusArgRules
        ? overrides.approvals.highBlastRadiusArgRules.map((r) => ({ ...r }))
        : [...(DEFAULT_GOVERNANCE_POLICY.approvals.highBlastRadiusArgRules ?? [])],
    },
    antiPatterns: overrides.antiPatterns
      ? overrides.antiPatterns.map((p) => ({ ...p }))
      : [...DEFAULT_GOVERNANCE_POLICY.antiPatterns],
    jury: {
      ...DEFAULT_GOVERNANCE_POLICY.jury,
      ...(overrides.jury ?? {}),
    },
    ...(overrides.routing !== undefined
      ? {
          routing: {
            ...overrides.routing,
            ...(overrides.routing.tiers ? { tiers: { ...overrides.routing.tiers } } : {}),
            ...(overrides.routing.seatTiers
              ? { seatTiers: { ...overrides.routing.seatTiers } }
              : {}),
            ...(overrides.routing.orgOverrides
              ? { orgOverrides: { ...overrides.routing.orgOverrides } }
              : {}),
          },
        }
      : {}),
    ...(overrides.deprecationWarnings && overrides.deprecationWarnings.length > 0
      ? { deprecationWarnings: [...overrides.deprecationWarnings] }
      : {}),
  };
}

/**
 * Migrate deprecated `SwarmGovernance` to OGP `OrgEscalation`, emitting a
 * deprecation warning via the optional callback.
 */
export function migrateSwarmGovernanceToOrgEscalation(
  governance: SwarmGovernance,
  warn?: (message: string) => void
): OrgEscalation {
  const msg =
    "SwarmGovernance is deprecated; link swarms to an OGP unit via orgId and configure OrgEscalation / GovernancePolicy.";
  warn?.(msg);

  const escalation: OrgEscalation = {};
  if (governance.humanLead) escalation.escalateTo = governance.humanLead;
  if (governance.escalationThreshold !== undefined) {
    escalation.confidenceThreshold = governance.escalationThreshold;
  }
  if (governance.vetoPower !== undefined) {
    escalation.vetoPower = governance.vetoPower;
  }
  return escalation;
}

/**
 * Migrate deprecated `SoulGovernance` into OGP `OrgCapability[]` grants,
 * emitting a deprecation warning via the optional callback.
 */
export function migrateSoulGovernanceToCapabilities(
  governance: SoulGovernance,
  warn?: (message: string) => void
): OrgCapability[] {
  const msg =
    "SoulGovernance is deprecated; declare capabilities in OGP OrganizationFrontmatter.capabilities and GovernancePolicy.approvals.";
  warn?.(msg);

  const caps: OrgCapability[] = [];
  const seen = new Set<string>();

  for (const name of governance.humanApprovalRequired ?? []) {
    if (seen.has(name)) continue;
    seen.add(name);
    caps.push({
      name,
      irreversible: true,
      requiresApproval: true,
    });
  }

  for (const name of governance.autonomouslyAllowed ?? []) {
    if (seen.has(name)) continue;
    seen.add(name);
    caps.push({
      name,
      irreversible: false,
      requiresApproval: false,
    });
  }

  return caps;
}

/**
 * Legacy manifesto shape accepted by `normalizeLegacyGovernance` without
 * introducing a circular dependency from `@agent-workspace/utils` to `@agent-workspace/agent`.
 */
export interface LegacyManifestoInput {
  id?: string;
  name?: string;
  constraints?: {
    maxAgents?: number;
    maxConcurrentTasks?: number;
    maxContractsPerAgent?: number;
    taskBudgetPerCycle?: number;
    trustBudget?: number;
  };
  governance?: {
    humanApprovalRequired?: string[];
    escalationThreshold?: number;
    vetoPower?: boolean;
  };
  lifecycle?: {
    birthRequires?: string[];
    deathTriggers?: Array<{ condition: string; action: string }>;
  };
  antiPatterns?: AntiPatternRule[];
  policy?: PartialGovernancePolicy;
}

/**
 * Sources merged by `normalizeLegacyGovernance` in increasing precedence order:
 * `DEFAULT_GOVERNANCE_POLICY` < legacy `swarmGovernance` / `soulGovernance` / `manifesto`
 * < OGP `org` < explicit `policy`.
 */
export interface GovernanceNormalizationSources {
  org?: OrganizationFrontmatter;
  swarmGovernance?: SwarmGovernance;
  soulGovernance?: SoulGovernance;
  manifesto?: LegacyManifestoInput;
  policy?: PartialGovernancePolicy;
}

/**
 * Result of normalizing legacy and declarative governance configs into a single
 * unified `GovernancePolicy`.
 */
export interface NormalizedGovernanceResult {
  policy: GovernancePolicy;
  warnings: string[];
}

/**
 * Normalize fragmented legacy governance fields (`SwarmGovernance`, `SoulGovernance`,
 * `ManifestoConfig.governance`, and OGP unit config) into one unified `GovernancePolicy`,
 * returning non-fatal deprecation warnings whenever legacy fields are encountered.
 */
export function normalizeLegacyGovernance(
  sources: GovernanceNormalizationSources,
  options?: { warn?: (message: string) => void }
): NormalizedGovernanceResult {
  const warnings: string[] = [];
  const emitWarning = (msg: string): void => {
    if (!warnings.includes(msg)) {
      warnings.push(msg);
      options?.warn?.(msg);
    }
  };

  const approvalCaps = new Set<string>();
  let escalationThreshold: number | undefined;
  let vetoPower: boolean | undefined;
  let autoEscalateIrreversible: boolean | undefined;

  // 1. Legacy SwarmGovernance
  if (sources.swarmGovernance) {
    const migrated = migrateSwarmGovernanceToOrgEscalation(
      sources.swarmGovernance,
      emitWarning
    );
    if (migrated.confidenceThreshold !== undefined) {
      escalationThreshold = migrated.confidenceThreshold;
    }
    if (migrated.vetoPower !== undefined) {
      vetoPower = migrated.vetoPower;
    }
  }

  // 2. Legacy SoulGovernance
  if (sources.soulGovernance) {
    const hasFields =
      (sources.soulGovernance.humanApprovalRequired?.length ?? 0) > 0 ||
      (sources.soulGovernance.autonomouslyAllowed?.length ?? 0) > 0;
    if (hasFields) {
      const migrated = migrateSoulGovernanceToCapabilities(
        sources.soulGovernance,
        emitWarning
      );
      for (const cap of migrated) {
        if (cap.requiresApproval) approvalCaps.add(cap.name);
      }
    }
  }

  // 3. Legacy ManifestoConfig fields
  const mf = sources.manifesto;
  const spawnOverrides: Partial<GovernancePolicy["spawn"]> = {};
  const lifecycleOverrides: Partial<GovernancePolicy["lifecycle"]> = {};
  let antiPatterns: AntiPatternRule[] | undefined;

  if (mf) {
    if (mf.constraints) {
      if (mf.constraints.maxAgents !== undefined) {
        spawnOverrides.maxAgents = mf.constraints.maxAgents;
      }
      if (mf.constraints.maxConcurrentTasks !== undefined) {
        spawnOverrides.maxConcurrentTasks = mf.constraints.maxConcurrentTasks;
      }
      if (mf.constraints.maxContractsPerAgent !== undefined) {
        spawnOverrides.maxContractsPerAgent = mf.constraints.maxContractsPerAgent;
      }
      if (mf.constraints.taskBudgetPerCycle !== undefined) {
        spawnOverrides.taskBudgetPerCycle = mf.constraints.taskBudgetPerCycle;
      }
      if (mf.constraints.trustBudget !== undefined) {
        spawnOverrides.trustBudget = mf.constraints.trustBudget;
      }
    }

    if (mf.governance && !mf.policy) {
      const hasLegacyGov =
        (mf.governance.humanApprovalRequired?.length ?? 0) > 0 ||
        mf.governance.escalationThreshold !== undefined ||
        mf.governance.vetoPower !== undefined;
      if (hasLegacyGov) {
        emitWarning(
          "ManifestoConfig.governance is deprecated; declare a unified `policy` block (`GovernancePolicy`) parameterized over OGP."
        );
      }
    }
    if (mf.governance) {
      for (const cap of mf.governance.humanApprovalRequired ?? []) {
        approvalCaps.add(cap);
      }
      if (mf.governance.escalationThreshold !== undefined) {
        escalationThreshold = mf.governance.escalationThreshold;
      }
      if (mf.governance.vetoPower !== undefined) {
        vetoPower = mf.governance.vetoPower;
      }
    }

    if (mf.lifecycle) {
      if (mf.lifecycle.birthRequires) {
        lifecycleOverrides.birthRequires = [...mf.lifecycle.birthRequires];
      }
      if (mf.lifecycle.deathTriggers) {
        lifecycleOverrides.deathTriggers = mf.lifecycle.deathTriggers.map((t) => ({
          condition: t.condition,
          action: t.action as DeathTriggerRule["action"],
        }));
      }
    }

    if (mf.antiPatterns) {
      antiPatterns = mf.antiPatterns.map((p) => ({ ...p }));
    }
  }

  // 4. OGP OrganizationFrontmatter parameters
  if (sources.org) {
    if (sources.org.escalation) {
      if (sources.org.escalation.confidenceThreshold !== undefined) {
        escalationThreshold = sources.org.escalation.confidenceThreshold;
      }
      if (sources.org.escalation.vetoPower !== undefined) {
        vetoPower = sources.org.escalation.vetoPower;
      }
      if (sources.org.escalation.autoEscalateIrreversible !== undefined) {
        autoEscalateIrreversible = sources.org.escalation.autoEscalateIrreversible;
      }
    }
    for (const cap of sources.org.capabilities ?? []) {
      if (cap.requiresApproval || cap.irreversible) {
        approvalCaps.add(cap.name);
      }
    }
    if (sources.org.spawnAuthority) {
      spawnOverrides.defaultCanSpawnKinds = [...sources.org.spawnAuthority.canSpawnKinds];
      if (sources.org.spawnAuthority.maxChildren !== undefined) {
        spawnOverrides.defaultMaxChildren = sources.org.spawnAuthority.maxChildren;
      }
      if (sources.org.spawnAuthority.maxDepth !== undefined) {
        spawnOverrides.defaultMaxDepth = sources.org.spawnAuthority.maxDepth;
      }
    }
  }

  // 5. Merge explicit declarative policies (manifesto.policy < org.policy < sources.policy)
  const explicitOverrides: PartialGovernancePolicy[] = [
    ...(mf?.policy ? [mf.policy] : []),
    ...(sources.org?.policy ? [sources.org.policy] : []),
    ...(sources.policy ? [sources.policy] : []),
  ];

  let merged = createGovernancePolicy({
    id: mf?.id ? `policy:${mf.id.replace(/^manifesto:/, "")}` : sources.org ? `policy:${sources.org.id.replace(/^org:/, "")}` : undefined,
    name: mf?.name ?? sources.org?.name,
    rootOrgId: sources.org?.id,
    budgets: sources.org?.budget?.allocation,
    spawn: spawnOverrides,
    lifecycle: lifecycleOverrides,
    approvals: {
      requireApprovalForCapabilities: [...approvalCaps],
      ...(escalationThreshold !== undefined ? { escalationThreshold } : {}),
      ...(vetoPower !== undefined ? { vetoPower } : {}),
      ...(autoEscalateIrreversible !== undefined ? { autoEscalateIrreversible } : {}),
    },
    ...(antiPatterns !== undefined ? { antiPatterns } : {}),
  });

  for (const override of explicitOverrides) {
    merged = createGovernancePolicy({
      ...merged,
      ...override,
      constitution: {
        ...merged.constitution,
        ...(override.constitution ?? {}),
      },
      propagation: {
        ...merged.propagation,
        ...(override.propagation ?? {}),
      },
      spawn: {
        ...merged.spawn,
        ...(override.spawn ?? {}),
      },
      lifecycle: {
        birthRequires: override.lifecycle?.birthRequires ?? merged.lifecycle.birthRequires,
        deathTriggers: override.lifecycle?.deathTriggers ?? merged.lifecycle.deathTriggers,
      },
      approvals: {
        ...merged.approvals,
        ...(override.approvals ?? {}),
        requireApprovalForCapabilities: override.approvals?.requireApprovalForCapabilities
          ? [...new Set([...merged.approvals.requireApprovalForCapabilities, ...override.approvals.requireApprovalForCapabilities])]
          : merged.approvals.requireApprovalForCapabilities,
        highBlastRadiusTools: override.approvals?.highBlastRadiusTools
          ? [...new Set([...merged.approvals.highBlastRadiusTools, ...override.approvals.highBlastRadiusTools])]
          : merged.approvals.highBlastRadiusTools,
        highBlastRadiusArgRules:
          override.approvals?.highBlastRadiusArgRules ?? merged.approvals.highBlastRadiusArgRules,
      },
      antiPatterns: override.antiPatterns ?? merged.antiPatterns,
      jury: {
        ...merged.jury,
        ...(override.jury ?? {}),
      },
    });
  }

  if (warnings.length > 0) {
    merged.deprecationWarnings = [...warnings];
  }

  return { policy: merged, warnings };
}

/**
 * Determine whether a target file path resolves to an immutable constitution
 * resource (IDENTITY, SOUL, schedules, policy manifests, or workspace config).
 * Normalizes POSIX/Windows slashes and path traversals (`..`) before matching.
 */
export function isConstitutionPath(
  targetPath: string,
  immutableFiles: readonly string[] = DEFAULT_IMMUTABLE_CONSTITUTION_FILES
): boolean {
  const sanitized = targetPath.replace(/\\/g, "/").trim();
  if (!sanitized) return false;

  const normalized = posix.normalize(sanitized).replace(/^(\.\.\/)+/, "").replace(/^\.\//, "").replace(/^\/+/, "");
  const lowerNormalized = normalized.toLowerCase();
  const baseName = posix.basename(normalized).toLowerCase();

  // Protect schedules, policy manifests, and organization charters by prefix/suffix as well
  if (
    lowerNormalized.startsWith("organizations/") ||
    lowerNormalized.startsWith("schedules/") ||
    baseName.endsWith(".policy.md") ||
    baseName.endsWith(".policy.json")
  ) {
    return true;
  }

  for (const entry of immutableFiles) {
    const cleanEntry = posix.normalize(entry.replace(/\\/g, "/")).replace(/^\.\//, "").replace(/^\/+/, "").toLowerCase();
    if (lowerNormalized === cleanEntry) return true;
    // Match root constitution filenames regardless of relative prefix (e.g., "./SOUL.md", "agent-01/SOUL.md")
    if (!cleanEntry.includes("/") && baseName === cleanEntry) return true;
    // Handle extensionless references like "SOUL" or "IDENTITY"
    if (!cleanEntry.includes("/") && cleanEntry.endsWith(".md")) {
      const stem = cleanEntry.slice(0, -3);
      if (baseName === stem) return true;
    }
  }

  return false;
}

/**
 * Parsed deterministic representation of a `DeathTriggerRule` condition.
 */
export interface ParsedDeathTriggerCondition {
  metric: DeathTriggerMetric;
  operator: ComparisonOperator;
  threshold: number;
  consecutiveCount?: number;
}

/**
 * Parse a `DeathTriggerRule` into a deterministic comparison predicate.
 * Supports both structured fields and declarative manifesto condition strings
 * such as `"reliability < 0.3 for 3 consecutive contracts"`, `"violations >= 3"`,
 * `"reputation < 0.3"`, or `"inactive for 6 months"`.
 */
export function parseDeathTriggerCondition(
  rule: DeathTriggerRule
): ParsedDeathTriggerCondition | null {
  if (rule.metric && rule.operator && rule.threshold !== undefined) {
    return {
      metric: rule.metric,
      operator: rule.operator,
      threshold: rule.threshold,
      ...(rule.consecutiveCount !== undefined ? { consecutiveCount: rule.consecutiveCount } : {}),
    };
  }

  const expr = rule.condition.trim().toLowerCase();

  // "inactive for N months/days/weeks"
  const inactiveMatch = expr.match(
    /inactive\s+for\s+(\d+(?:\.\d+)?)\s*(day|days|week|weeks|month|months)/
  );
  if (inactiveMatch) {
    const count = parseFloat(inactiveMatch[1]);
    const unit = inactiveMatch[2];
    const days = unit.startsWith("month")
      ? count * 30
      : unit.startsWith("week")
        ? count * 7
        : count;
    return {
      metric: "inactivity_days",
      operator: ">=",
      threshold: days,
    };
  }

  // "<metric> <op> <num> [for N consecutive contracts]"
  const cmpMatch = expr.match(
    /(reputation|reliability|epistemic-hygiene|coordination|violations?)\s*(<=|>=|<|>)\s*(\d+(?:\.\d+)?)/
  );
  if (cmpMatch) {
    const rawMetric = cmpMatch[1];
    const metric: DeathTriggerMetric =
      rawMetric === "violation" || rawMetric === "violations"
        ? "violations"
        : (rawMetric as DeathTriggerMetric);
    const operator = cmpMatch[2] as ComparisonOperator;
    const threshold = parseFloat(cmpMatch[3]);
    const consecMatch = expr.match(/for\s+(\d+)\s+consecutive/);
    const consecutiveCount = consecMatch ? parseInt(consecMatch[1], 10) : undefined;
    return {
      metric:
        metric === "reliability" && consecutiveCount && consecutiveCount > 1
          ? "consecutive_low_reliability"
          : metric,
      operator,
      threshold,
      ...(consecutiveCount !== undefined ? { consecutiveCount } : {}),
    };
  }

  return null;
}
