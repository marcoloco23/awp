import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  MEMORY_DIR,
  SYNC_REMOTES_FILE,
  SYNC_STATE_DIR,
  SYNC_CONFLICTS_DIR,
} from "@agent-workspace/core";
import type {
  IdentityFrontmatter,
  SoulFrontmatter,
  MemoryLongtermFrontmatter,
  WorkspaceManifest,
  ReputationDimension,
  OrganizationFrontmatter,
  ProjectFrontmatter,
} from "@agent-workspace/core";
import { withWorkspaceStore, type ContractStatus } from "@agent-workspace/store";
import {
  computeDecayedScore,
  buildOrgTree,
  getOrgSummary,
  resolveCapabilities,
  validateOrgStructure,
  getSocietiesRoot,
} from "@agent-workspace/utils";
import type {
  ProjectSummary,
  ProjectDetail,
  TaskSummary,
  ReputationSummary,
  ReputationDetail,
  DimensionSummary,
  ArtifactSummary,
  ArtifactDetail,
  ContractSummary,
  DailyLogSummary,
  WorkspaceHealth,
  WorkspaceStats,
  SocietySummary,
  SocietyDetail,
  SocietyAgentSummary,
  ExperimentListItem,
  CycleDataPoint,
  ReputationTimelineData,
  ExperimentResult,
  SyncRemoteSummary,
  SyncConflictSummary,
  SyncOverview,
  OrgUnitNode,
  OrgChart,
} from "./types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getRoot(): string {
  return process.env.AWP_WORKSPACE || process.cwd();
}

function dimToSummary(name: string, dim: ReputationDimension, now: Date): DimensionSummary {
  return {
    name,
    score: dim.score,
    decayedScore: computeDecayedScore(dim, now),
    confidence: dim.confidence,
    sampleSize: dim.sampleSize,
    lastSignal: dim.lastSignal,
  };
}

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

/**
 * Read the workspace manifest from the active `SocietyStore`.
 */
export async function readManifest(): Promise<WorkspaceManifest | null> {
  return withWorkspaceStore(getRoot(), (store) => store.getManifest(), {
    sections: ["manifest"],
  });
}

/**
 * Read `IDENTITY.md` frontmatter and body from the active `SocietyStore`.
 */
export async function readIdentity(): Promise<{
  frontmatter: IdentityFrontmatter;
  body: string;
} | null> {
  const doc = await withWorkspaceStore(
    getRoot(),
    (store) => store.documents.get("IDENTITY.md"),
    { sections: ["documents"] }
  );
  if (!doc) return null;
  return {
    frontmatter: doc.frontmatter as unknown as IdentityFrontmatter,
    body: doc.body.trim(),
  };
}

/**
 * Read `SOUL.md` frontmatter and body from the active `SocietyStore`.
 */
export async function readSoul(): Promise<{ frontmatter: SoulFrontmatter; body: string } | null> {
  const doc = await withWorkspaceStore(
    getRoot(),
    (store) => store.documents.get("SOUL.md"),
    { sections: ["documents"] }
  );
  if (!doc) return null;
  return {
    frontmatter: doc.frontmatter as unknown as SoulFrontmatter,
    body: doc.body.trim(),
  };
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

/**
 * List project summaries from the active `SocietyStore`.
 */
export async function listProjects(statusFilter?: string): Promise<ProjectSummary[]> {
  const records = await withWorkspaceStore(
    getRoot(),
    (store) =>
      store.projects.list(
        statusFilter ? { status: statusFilter as ProjectFrontmatter["status"] } : undefined
      ),
    { sections: ["projects"] }
  );

  return records.map((rec) => {
    const fm = rec.frontmatter;
    return {
      slug: rec.slug,
      title: fm.title || rec.slug,
      status: fm.status as ProjectSummary["status"],
      taskCount: fm.taskCount || 0,
      completedCount: fm.completedCount || 0,
      deadline: fm.deadline,
      owner: fm.owner || "unknown",
      memberCount: Array.isArray(fm.members) ? fm.members.length : 0,
      tags: fm.tags,
    };
  });
}

/**
 * Read project detail and its child tasks from the active `SocietyStore`.
 */
export async function readProject(slug: string): Promise<ProjectDetail | null> {
  return withWorkspaceStore(
    getRoot(),
    async (store) => {
      const proj = await store.projects.get(slug);
      if (!proj) return null;

      const taskRecords = await store.tasks.list(slug);
      const tasks: TaskSummary[] = taskRecords.map((t) => ({
        slug: t.taskSlug,
        title: t.frontmatter.title || t.taskSlug,
        status: t.frontmatter.status as TaskSummary["status"],
        assigneeSlug: t.frontmatter.assigneeSlug,
        priority: (t.frontmatter.priority as TaskSummary["priority"]) || "medium",
        deadline: t.frontmatter.deadline,
        blockedBy: t.frontmatter.blockedBy || [],
        blocks: t.frontmatter.blocks || [],
        tags: t.frontmatter.tags,
      }));

      return {
        frontmatter: proj.frontmatter as unknown as ProjectDetail["frontmatter"],
        body: proj.body.trim(),
        tasks,
      };
    },
    { sections: ["projects", "tasks"] }
  );
}

// ---------------------------------------------------------------------------
// Reputation
// ---------------------------------------------------------------------------

/**
 * List reputation profile summaries with time-decayed scores.
 */
export async function listReputationProfiles(): Promise<ReputationSummary[]> {
  const records = await withWorkspaceStore(
    getRoot(),
    (store) => store.reputation.list(),
    { sections: ["reputation"] }
  );
  const now = new Date();

  return records.map((rec) => {
    const fm = rec.frontmatter;
    const dims: DimensionSummary[] = [];
    for (const [name, dim] of Object.entries(fm.dimensions ?? {})) {
      dims.push(dimToSummary(name, dim, now));
    }

    return {
      slug: rec.slug,
      agentName: fm.agentName || "Unknown",
      agentDid: fm.agentDid || "",
      signalCount: Array.isArray(fm.signals) ? fm.signals.length : 0,
      dimensions: dims,
      domainCount: Object.keys(fm.domainCompetence ?? {}).length,
      lastUpdated: fm.lastUpdated || "",
    };
  });
}

/**
 * Read a single reputation profile with decayed dimensions, domains, and signals.
 */
export async function readReputationProfile(slug: string): Promise<ReputationDetail | null> {
  const rec = await withWorkspaceStore(
    getRoot(),
    (store) => store.reputation.get(slug),
    { sections: ["reputation"] }
  );
  if (!rec) return null;

  const fm = rec.frontmatter;
  const now = new Date();

  const dims: DimensionSummary[] = Object.entries(fm.dimensions ?? {}).map(([name, dim]) =>
    dimToSummary(name, dim, now)
  );
  const domains: DimensionSummary[] = Object.entries(fm.domainCompetence ?? {}).map(
    ([name, dim]) => dimToSummary(name, dim, now)
  );

  return {
    frontmatter: fm as unknown as ReputationDetail["frontmatter"],
    body: rec.body.trim(),
    dimensions: dims,
    domains,
    signals: (fm.signals as ReputationDetail["signals"]) || [],
  };
}

// ---------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------

/**
 * List knowledge artifact summaries from the active `SocietyStore`.
 */
export async function listArtifacts(tagFilter?: string): Promise<ArtifactSummary[]> {
  const records = await withWorkspaceStore(
    getRoot(),
    (store) => store.artifacts.list(tagFilter ? { tag: tagFilter } : undefined),
    { sections: ["artifacts"] }
  );

  return records.map((rec) => {
    const fm = rec.frontmatter;
    return {
      slug: rec.slug,
      title: fm.title || rec.slug,
      confidence: fm.confidence,
      version: fm.version || 1,
      tags: fm.tags,
      authors: fm.authors || [],
      created: fm.created || "",
      lastModified: fm.lastModified,
    };
  });
}

/**
 * Read a knowledge artifact by slug from the active `SocietyStore`.
 */
export async function readArtifact(slug: string): Promise<ArtifactDetail | null> {
  const rec = await withWorkspaceStore(
    getRoot(),
    (store) => store.artifacts.get(slug),
    { sections: ["artifacts"] }
  );
  if (!rec) return null;
  return {
    frontmatter: rec.frontmatter as unknown as ArtifactDetail["frontmatter"],
    body: rec.body.trim(),
  };
}

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

/**
 * List delegation contract summaries with computed weighted evaluation scores.
 */
export async function listContracts(statusFilter?: string): Promise<ContractSummary[]> {
  const records = await withWorkspaceStore(
    getRoot(),
    (store) =>
      store.contracts.list(
        statusFilter ? { status: statusFilter as ContractStatus } : undefined
      ),
    { sections: ["contracts"] }
  );

  return records.map((rec) => {
    const fm = rec.frontmatter;
    const evaluation = fm.evaluation;
    const hasEval = Boolean(evaluation?.result);
    let weightedScore: number | undefined;

    if (hasEval && evaluation?.result && evaluation?.criteria) {
      let totalW = 0;
      let wSum = 0;
      for (const [k, w] of Object.entries(evaluation.criteria)) {
        if (evaluation.result[k] !== undefined) {
          wSum += evaluation.result[k] * w;
          totalW += w;
        }
      }
      if (totalW > 0) weightedScore = Math.round((wSum / totalW) * 100) / 100;
    }

    return {
      slug: rec.slug,
      status: fm.status as ContractSummary["status"],
      delegator: fm.delegator || "",
      delegate: fm.delegate || "",
      delegateSlug: fm.delegateSlug || "",
      description: fm.task?.description || "",
      deadline: fm.deadline,
      created: fm.created || "",
      hasEvaluation: hasEval,
      weightedScore,
    };
  });
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

/**
 * Read daily memory logs sorted descending by date.
 */
export async function readMemoryLogs(limit = 14): Promise<DailyLogSummary[]> {
  const docs = await withWorkspaceStore(
    getRoot(),
    (store) => store.documents.list(`${MEMORY_DIR}/`),
    { sections: ["memory"] }
  );

  const sorted = [...docs].sort((a, b) => b.key.localeCompare(a.key)).slice(0, limit);
  return sorted.map((doc) => {
    const fm = doc.frontmatter;
    const filename = doc.key.slice(`${MEMORY_DIR}/`.length);
    const entries =
      (fm.entries as Array<{ time?: string; content: string; tags?: string[] }>) || [];
    return {
      date: (fm.date as string) || filename.replace(/\.md$/, ""),
      entryCount: entries.length,
      entries,
    };
  });
}

/**
 * Read `MEMORY.md` frontmatter and body from the active `SocietyStore`.
 */
export async function readLongTermMemory(): Promise<{
  frontmatter: MemoryLongtermFrontmatter;
  body: string;
} | null> {
  const doc = await withWorkspaceStore(
    getRoot(),
    (store) => store.documents.get("MEMORY.md"),
    { sections: ["documents"] }
  );
  if (!doc) return null;
  return {
    frontmatter: doc.frontmatter as unknown as MemoryLongtermFrontmatter,
    body: doc.body.trim(),
  };
}

// ---------------------------------------------------------------------------
// Health & Stats
// ---------------------------------------------------------------------------

/**
 * Compute workspace health warnings (missing core docs, overdue contracts, decaying reputation).
 */
export async function computeWorkspaceHealth(): Promise<WorkspaceHealth> {
  return withWorkspaceStore(
    getRoot(),
    async (store) => {
      const warnings: string[] = [];
      const now = new Date();
      const MS_PER_DAY = 86400000;

      if (!(await store.documents.get("IDENTITY.md"))) warnings.push("IDENTITY.md missing");
      if (!(await store.documents.get("SOUL.md"))) warnings.push("SOUL.md missing");
      if (!(await store.getManifest())) warnings.push(".awp/workspace.json missing");

      for (const contract of await store.contracts.list()) {
        const fm = contract.frontmatter;
        if (fm.deadline && (fm.status === "active" || fm.status === "draft")) {
          if (new Date(fm.deadline) < now) {
            warnings.push(`Contract "${contract.slug}" is past deadline`);
          }
        }
      }

      for (const rep of await store.reputation.list()) {
        const fm = rep.frontmatter;
        if (fm.lastUpdated) {
          const days = Math.floor(
            (now.getTime() - new Date(fm.lastUpdated).getTime()) / MS_PER_DAY
          );
          if (days > 30) {
            warnings.push(`${rep.slug} reputation decaying (no signal in ${days} days)`);
          }
        }
      }

      return { ok: warnings.length === 0, warnings };
    },
    { sections: ["manifest", "documents", "contracts", "reputation"] }
  );
}

/**
 * Compute aggregate workspace statistics from the active `SocietyStore`.
 */
export async function computeStats(): Promise<WorkspaceStats> {
  return withWorkspaceStore(
    getRoot(),
    async (store) => {
      const projects = await store.projects.list();
      const artifacts = await store.artifacts.list();
      const contracts = await store.contracts.list();
      const repProfiles = await store.reputation.list();
      const memLogs = await store.documents.list(`${MEMORY_DIR}/`);

      let totalTasks = 0;
      let activeTasks = 0;
      let completedTasks = 0;

      for (const p of projects) {
        totalTasks += p.frontmatter.taskCount || 0;
        completedTasks += p.frontmatter.completedCount || 0;
        const tasks = await store.tasks.list(p.slug);
        for (const t of tasks) {
          if (
            t.frontmatter.status === "in-progress" ||
            t.frontmatter.status === "blocked" ||
            t.frontmatter.status === "review"
          ) {
            activeTasks += 1;
          }
        }
      }

      return {
        projects: projects.length,
        tasks: { total: totalTasks, active: activeTasks, completed: completedTasks },
        artifacts: artifacts.length,
        reputationProfiles: repProfiles.length,
        contracts: {
          total: contracts.length,
          active: contracts.filter((c) => c.frontmatter.status === "active").length,
          evaluated: contracts.filter((c) => c.frontmatter.status === "evaluated").length,
        },
        memoryLogs: memLogs.length,
      };
    },
    { sections: ["projects", "tasks", "artifacts", "contracts", "reputation", "memory"] }
  );
}

// ---------------------------------------------------------------------------
// Societies & Experiments
// ---------------------------------------------------------------------------

const AGENT_COLORS = [
  "var(--accent)",
  "var(--success)",
  "var(--warning)",
  "var(--danger)",
  "#a78bfa",
  "#f472b6",
];

/**
 * List societies with experiment counts from the active `SocietyStore`.
 */
export async function listSocieties(statusFilter?: string): Promise<SocietySummary[]> {
  return withWorkspaceStore(
    getRoot(),
    async (store) => {
      const records = await store.societies.list(
        statusFilter ? { status: statusFilter as "active" | "paused" | "archived" } : undefined
      );
      const summaries: SocietySummary[] = [];

      for (const config of records) {
        const exps = await store.experiments.list(config.id);
        summaries.push({
          id: config.id,
          manifestoId: config.manifestoId,
          status: config.status,
          agentCount: Array.isArray(config.agents) ? config.agents.length : 0,
          currentCycle: config.currentCycle || 0,
          createdAt: config.createdAt,
          experimentCount: exps.length,
        });
      }

      return summaries.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    },
    { sections: ["societies", "experiments"], societiesRoot: getSocietiesRoot() }
  );
}

/**
 * Read detailed society metadata, agent roster, and experiment history.
 */
export async function readSocietyDetail(societyId: string): Promise<SocietyDetail | null> {
  const societiesRoot = getSocietiesRoot();
  const societyDir = join(societiesRoot, societyId);

  return withWorkspaceStore(
    getRoot(),
    async (store) => {
      const config = await store.societies.get(societyId);
      if (!config) return null;

      const storeAgents = await store.agents.list({ societyId });
      const agentPaths: string[] = config.agents || [];
      const agents: SocietyAgentSummary[] = [];

      for (const agentPath of agentPaths) {
        const agentId = agentPath.split("/").pop() || agentPath;
        const fromStore = storeAgents.find((a) => a.id === agentId);
        let name = fromStore?.name ?? agentId;
        let did = fromStore?.did ?? "";

        if (!fromStore) {
          const identityDoc = await withWorkspaceStore(
            join(societyDir, agentId),
            (agentStore) => agentStore.documents.get("IDENTITY.md"),
            { sections: ["documents"], ignoreEnvStore: true }
          );
          if (identityDoc) {
            name = (identityDoc.frontmatter.name as string) || agentId;
            did = (identityDoc.frontmatter.did as string) || "";
          }
        }

        agents.push({ id: agentId, name, did });
      }

      const expRecords = await store.experiments.list(societyId);
      const experiments: ExperimentListItem[] = [];
      const fullExps = new Map<string, ExperimentResult>();

      for (const rec of expRecords) {
        const exp = rec.data as unknown as ExperimentResult;
        fullExps.set(exp.experimentId, exp);
        experiments.push({
          experimentId: exp.experimentId,
          societyId: exp.societyId,
          startedAt: exp.startedAt,
          endedAt: exp.endedAt,
          totalCycles: exp.totalCycles,
          overallSuccessRate: exp.aggregateMetrics.overallSuccessRate,
          totalTasks: exp.aggregateMetrics.totalTasks,
          totalTokens: exp.aggregateMetrics.totalTokens,
          criteriaMetCount: exp.successCriteriaResults.filter((c) => c.met).length,
          criteriaTotalCount: exp.successCriteriaResults.length,
        });
      }

      const sortedByEnded = [...experiments].sort(
        (a, b) => new Date(b.endedAt).getTime() - new Date(a.endedAt).getTime()
      );
      if (sortedByEnded.length > 0) {
        const latest = fullExps.get(sortedByEnded[0].experimentId);
        if (latest) {
          for (const agent of agents) {
            const rep =
              latest.finalReputations[agent.id] ??
              (agent.did ? latest.finalReputations[agent.did] : undefined);
            if (rep) agent.reputation = rep;
          }
        }
      }

      return {
        config: config as unknown as SocietyDetail["config"],
        agents,
        experiments: experiments.sort(
          (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
        ),
      };
    },
    { sections: ["societies", "experiments", "agents"], societiesRoot }
  );
}

/**
 * Read a single experiment result by society ID and experiment ID.
 */
export async function readExperiment(
  societyId: string,
  experimentId: string
): Promise<ExperimentResult | null> {
  const rec = await withWorkspaceStore(
    getRoot(),
    (store) => store.experiments.get(societyId, experimentId),
    { sections: ["experiments"], societiesRoot: getSocietiesRoot() }
  );
  return rec ? (rec.data as unknown as ExperimentResult) : null;
}

/**
 * Map experiment cycles to flat chart data points.
 */
export function computeCycleDataPoints(experiment: ExperimentResult): CycleDataPoint[] {
  return experiment.cycles.map((c) => ({
    cycle: c.cycleNumber,
    successRate: c.metrics.successRate,
    totalTokens: c.metrics.totalTokens,
    tasksAttempted: c.metrics.tasksAttempted,
    tasksSucceeded: c.metrics.tasksSucceeded,
    tasksFailed: c.metrics.tasksFailed,
  }));
}

// ---------------------------------------------------------------------------
// Sync / Federation (snapshot sync utility)
// ---------------------------------------------------------------------------

/**
 * Read snapshot sync remote & conflict overview from `.awp/sync`.
 */
export async function readSyncOverview(): Promise<SyncOverview> {
  const root = getRoot();
  const remotes: SyncRemoteSummary[] = [];
  let totalArtifactsSynced = 0;
  let totalSignalsSynced = 0;

  try {
    const raw = await readFile(join(root, SYNC_REMOTES_FILE), "utf-8");
    const registry = JSON.parse(raw) as {
      remotes: Record<
        string,
        { url: string; transport: string; added: string; lastSync: string | null }
      >;
    };

    for (const [name, remote] of Object.entries(registry.remotes)) {
      let trackedArtifacts = 0;
      let signalsSynced = 0;

      try {
        const stateRaw = await readFile(join(root, SYNC_STATE_DIR, `${name}.json`), "utf-8");
        const state = JSON.parse(stateRaw) as {
          artifacts: Record<string, unknown>;
          signals: { signalCount: number };
        };
        trackedArtifacts = Object.keys(state.artifacts).length;
        signalsSynced = state.signals.signalCount;
      } catch {
        /* no state file yet */
      }

      totalArtifactsSynced += trackedArtifacts;
      totalSignalsSynced += signalsSynced;

      remotes.push({
        name,
        url: remote.url,
        transport: remote.transport as SyncRemoteSummary["transport"],
        added: remote.added,
        lastSync: remote.lastSync,
        trackedArtifacts,
        signalsSynced,
      });
    }
  } catch {
    /* no remotes configured */
  }

  const conflicts: SyncConflictSummary[] = [];
  try {
    const conflictFiles = await readdir(join(root, SYNC_CONFLICTS_DIR));
    for (const f of conflictFiles) {
      if (!f.endsWith(".conflict.json")) continue;
      try {
        const raw = await readFile(join(root, SYNC_CONFLICTS_DIR, f), "utf-8");
        const descriptor = JSON.parse(raw) as {
          artifact: string;
          remote: string;
          localVersion: number;
          remoteVersion: number;
          detectedAt: string;
          reason: string;
        };
        conflicts.push({
          artifact: descriptor.artifact,
          remote: descriptor.remote,
          localVersion: descriptor.localVersion,
          remoteVersion: descriptor.remoteVersion,
          detectedAt: descriptor.detectedAt,
          reason: descriptor.reason,
        });
      } catch {
        /* skip invalid conflict files */
      }
    }
  } catch {
    /* no conflicts dir */
  }

  return { remotes, conflicts, totalArtifactsSynced, totalSignalsSynced };
}

/**
 * Load two experiment results for statistical comparison.
 */
export async function readExperimentComparison(
  societyA: string,
  experimentA: string,
  societyB: string,
  experimentB: string
): Promise<{ expA: ExperimentResult; expB: ExperimentResult } | null> {
  const expA = await readExperiment(societyA, experimentA);
  const expB = await readExperiment(societyB, experimentB);
  if (!expA || !expB) return null;
  return { expA, expB };
}

/**
 * Compute per-cycle agent reputation trajectories for timeline charts.
 */
export function computeReputationTimeline(experiment: ExperimentResult): ReputationTimelineData {
  const agentIds = Object.keys(experiment.finalReputations);
  const agents = agentIds.map((id, i) => ({
    id,
    name: experiment.finalReputations[id].agentName || id,
    color: AGENT_COLORS[i % AGENT_COLORS.length],
  }));

  const currentScores: Record<string, number> = {};
  for (const id of agentIds) {
    currentScores[id] = 50;
  }

  const points: Array<Record<string, number>> = [];
  const initialPoint: Record<string, number> = { cycle: 0 };
  for (const id of agentIds) {
    initialPoint[id] = 50;
  }
  points.push(initialPoint);

  for (const cycle of experiment.cycles) {
    const cycleDeltas = new Map<string, number[]>();
    for (const change of cycle.reputationChanges) {
      const agentId = change.agentId;
      if (agentId in currentScores) {
        const existing = cycleDeltas.get(agentId);
        if (existing) {
          existing.push(change.delta);
        } else {
          cycleDeltas.set(agentId, [change.delta]);
        }
      }
    }

    for (const [agentId, deltas] of cycleDeltas) {
      const avgDelta = deltas.reduce((sum, d) => sum + d, 0) / deltas.length;
      currentScores[agentId] += avgDelta * 100;
    }

    const point: Record<string, number> = { cycle: cycle.cycleNumber + 1 };
    for (const id of agentIds) {
      point[id] = Math.round(Math.max(0, Math.min(100, currentScores[id])));
    }
    points.push(point);
  }

  return { points, agents };
}

// ---------------------------------------------------------------------------
// Organizations (OGP)
// ---------------------------------------------------------------------------

/**
 * Read the workspace org chart: a forest of organization units with rolled-up
 * member/capability/budget data and structural validation issues.
 */
export async function readOrgChart(): Promise<OrgChart> {
  const records = await withWorkspaceStore(
    getRoot(),
    (store) => store.orgs.list(),
    { sections: ["orgs"] }
  );
  const orgs: OrganizationFrontmatter[] = records.map((r) => r.frontmatter);

  if (orgs.length === 0) {
    return { unitCount: 0, roots: [], issues: [] };
  }

  const tree = buildOrgTree(orgs);
  const issues = validateOrgStructure(orgs);
  const seenGlobal = new Set<string>();

  const build = (id: string, depth: number, visited: Set<string>): OrgUnitNode => {
    seenGlobal.add(id);
    const nextVisited = new Set(visited);
    nextVisited.add(id);

    const org = tree.byId.get(id);
    if (!org) {
      throw new Error(`Org "${id}" missing from tree`);
    }
    const summary = getOrgSummary(tree, id);
    const effective = resolveCapabilities(tree, id).effective;
    return {
      id,
      slug: id.replace(/^org:/, ""),
      name: org.name,
      kind: org.kind,
      status: org.status,
      mission: org.mission,
      accountableAgent: org.accountableAgent,
      humanOwner: org.humanOwner,
      memberCount: summary.memberCount,
      directChildren: summary.directChildren,
      totalDescendants: summary.totalDescendants,
      ownCapabilityCount: org.capabilities?.length ?? 0,
      effectiveCapabilityCount: effective.length,
      overBudget: summary.budget.overBudget,
      exceededBudgetLines: summary.budget.exceededLines,
      depth,
      children: (tree.childrenOf.get(id) ?? [])
        .filter((childId) => !nextVisited.has(childId))
        .map((childId) => build(childId, depth + 1, nextVisited)),
    };
  };

  const roots: OrgUnitNode[] = orgs
    .filter((org) => !org.parent || !tree.byId.has(org.parent))
    .map((org) => build(org.id, 0, new Set()));

  for (const org of orgs) {
    if (!seenGlobal.has(org.id)) {
      roots.push(build(org.id, 0, new Set()));
    }
  }

  return { unitCount: orgs.length, roots, issues };
}
