import { AWP_VERSION, RDP_VERSION } from "@agent-workspace/core";
import type {
  OrgBudgetLine,
  OrganizationFrontmatter,
  ReputationProfileFrontmatter,
  ReputationSignal,
} from "@agent-workspace/core";
import {
  buildOrgTree,
  getAncestors,
  rollupBudget,
  updateDimension,
  updateReporterIntegrity,
} from "@agent-workspace/utils";
import type {
  AddReputationSignalOptions,
  BudgetDebitOptions,
  BudgetDebitResult,
  OrgRecord,
  ReputationRecord,
} from "./types.js";

/**
 * Pure helper computing the result of debiting `delta` against `targetSlug`
 * across the OGP ancestor chain. Used inside backend transactions so SQLite
 * and Postgres enforce identical budget physics.
 */
export function computeBudgetDebit(
  allOrgs: OrgRecord[],
  targetSlug: string,
  delta: OrgBudgetLine,
  options?: BudgetDebitOptions
): { result: BudgetDebitResult; updatedTarget: OrgRecord | null } {
  const target = allOrgs.find((o) => o.slug === targetSlug);
  if (!target) {
    throw new Error(`Organization "${targetSlug}" not found`);
  }

  const existingBudget = target.frontmatter.budget ?? {
    currency: "tokens",
    allocation: {},
    consumption: {},
  };

  const nextConsumption: OrgBudgetLine = {
    ...existingBudget.consumption,
    ...(delta.tokens !== undefined
      ? { tokens: (existingBudget.consumption.tokens ?? 0) + delta.tokens }
      : {}),
    ...(delta.toolCalls !== undefined
      ? { toolCalls: (existingBudget.consumption.toolCalls ?? 0) + delta.toolCalls }
      : {}),
    ...(delta.spend !== undefined
      ? {
          spend:
            Math.round(((existingBudget.consumption.spend ?? 0) + delta.spend) * 1_000_000) /
            1_000_000,
        }
      : {}),
  };

  const projectedTargetFm: OrganizationFrontmatter = {
    ...target.frontmatter,
    budget: {
      ...existingBudget,
      consumption: nextConsumption,
    },
  };

  const projectedFrontmatters = allOrgs.map((o) =>
    o.slug === targetSlug ? projectedTargetFm : o.frontmatter
  );
  const tree = buildOrgTree(projectedFrontmatters);
  const targetId = projectedTargetFm.id;
  const chain = [projectedTargetFm, ...getAncestors(tree, targetId)];

  const exceededOrgs: BudgetDebitResult["exceededOrgs"] = [];
  for (const unit of chain) {
    const rollup = rollupBudget(tree, unit.id);
    if (rollup.overBudget) {
      exceededOrgs.push({
        orgId: unit.id,
        exceededLines: rollup.exceededLines.filter(
          (line): line is "tokens" | "toolCalls" | "spend" =>
            line === "tokens" || line === "toolCalls" || line === "spend"
        ),
      });
    }
  }

  if (options?.enforce && exceededOrgs.length > 0) {
    return {
      result: {
        allowed: false,
        slug: targetSlug,
        consumption: { ...existingBudget.consumption },
        exceededOrgs,
      },
      updatedTarget: null,
    };
  }

  const updatedTarget: OrgRecord = {
    ...target,
    frontmatter: projectedTargetFm,
    updatedAt: new Date().toISOString(),
  };

  return {
    result: {
      allowed: true,
      slug: targetSlug,
      consumption: nextConsumption,
      exceededOrgs,
    },
    updatedTarget,
  };
}

/**
 * Pure helper applying a reputation signal to an existing or new ReputationRecord.
 */
export function applyReputationSignal(
  existing: ReputationRecord | null,
  slug: string,
  signal: ReputationSignal,
  options?: AddReputationSignalOptions
): ReputationRecord {
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();

  let frontmatter: ReputationProfileFrontmatter;
  let body: string;

  if (existing) {
    frontmatter = {
      ...existing.frontmatter,
      lastUpdated: nowIso,
      dimensions: { ...(existing.frontmatter.dimensions ?? {}) },
      domainCompetence: { ...(existing.frontmatter.domainCompetence ?? {}) },
      signals: [...(existing.frontmatter.signals ?? []), signal],
    };
    body = existing.body;
  } else {
    if (!options?.agentDid || !options?.agentName) {
      throw new Error(
        `Cannot create new reputation profile "${slug}" without agentDid and agentName`
      );
    }
    frontmatter = {
      awp: AWP_VERSION,
      rdp: RDP_VERSION,
      type: "reputation-profile",
      id: `reputation:${slug}`,
      agentDid: options.agentDid,
      agentName: options.agentName,
      lastUpdated: nowIso,
      dimensions: {},
      domainCompetence: {},
      signals: [signal],
    };
    body = `\n# ${options.agentName} — Reputation Profile\n\nTracked since ${nowIso.split("T")[0]}.\n`;
  }

  if (signal.dimension === "domain-competence" && signal.domain) {
    const domainCompetence = (frontmatter.domainCompetence ??= {});
    domainCompetence[signal.domain] = updateDimension(
      domainCompetence[signal.domain],
      signal.score,
      now
    );
  } else {
    const dimensions = (frontmatter.dimensions ??= {});
    dimensions[signal.dimension] = updateDimension(
      dimensions[signal.dimension],
      signal.score,
      now
    );
  }

  let reporterIntegrity =
    options?.reporterIntegrity ??
    existing?.reporterIntegrity ??
    existing?.integrity ??
    existing?.frontmatter.reporterIntegrity;

  if (options?.reportEvaluation) {
    reporterIntegrity = updateReporterIntegrity(
      reporterIntegrity,
      signal.score,
      options.reportEvaluation.referenceScore,
      now,
      {
        deadband: options.reportEvaluation.deadband,
        penaltyScale: options.reportEvaluation.penaltyScale,
        accurateReward: options.reportEvaluation.accurateReward,
      }
    ).state;
  }

  if (reporterIntegrity) {
    frontmatter.reporterIntegrity = reporterIntegrity;
  }

  return {
    slug,
    frontmatter,
    body,
    integrity: reporterIntegrity,
    reporterIntegrity,
    updatedAt: nowIso,
  };
}
