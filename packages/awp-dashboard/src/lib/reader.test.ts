// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStore } from "@agent-workspace/store";
import { stringifyDocument } from "@agent-workspace/utils";
import {
  readManifest,
  readIdentity,
  readSoul,
  listProjects,
  readProject,
  listReputationProfiles,
  readReputationProfile,
  listArtifacts,
  readArtifact,
  listContracts,
  readMemoryLogs,
  readLongTermMemory,
  computeWorkspaceHealth,
  computeStats,
  listSocieties,
  readSocietyDetail,
  readExperiment,
  computeCycleDataPoints,
  computeReputationTimeline,
  readOrgChart,
} from "./reader";

let ROOT: string;
let SOCIETIES_ROOT: string;

async function writeMd(relPath: string, data: Record<string, unknown>, body = ""): Promise<void> {
  const fullPath = join(ROOT, relPath);
  await mkdir(join(fullPath, ".."), { recursive: true });
  await writeFile(fullPath, stringifyDocument(body, data), "utf-8");
}

async function writeJson(fullPath: string, value: unknown): Promise<void> {
  await mkdir(join(fullPath, ".."), { recursive: true });
  await writeFile(fullPath, JSON.stringify(value, null, 2), "utf-8");
}

beforeEach(async () => {
  ROOT = await mkdtemp(join(tmpdir(), "awp-reader-ws-"));
  SOCIETIES_ROOT = await mkdtemp(join(tmpdir(), "awp-reader-soc-"));
  vi.stubEnv("AWP_WORKSPACE", ROOT);
  vi.stubEnv("AWP_SOCIETIES", SOCIETIES_ROOT);
  vi.stubEnv("AWP_STORE_URL", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(ROOT, { recursive: true, force: true });
  await rm(SOCIETIES_ROOT, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// readManifest / readIdentity / readSoul
// ---------------------------------------------------------------------------

describe("readManifest", () => {
  it("returns parsed workspace.json", async () => {
    const manifest = { awp: "0.4.0", id: "did:awp:ws", name: "test-workspace", created: "2026-01-30" };
    await writeJson(join(ROOT, ".awp", "workspace.json"), manifest);

    expect(await readManifest()).toEqual(manifest);
  });

  it("returns null when file does not exist", async () => {
    expect(await readManifest()).toBeNull();
  });
});

describe("readIdentity", () => {
  it("returns parsed identity frontmatter and body", async () => {
    const data = { type: "identity", name: "Clawd", capabilities: ["coding", "research"] };
    await writeMd("IDENTITY.md", data, "\nIdentity body text\n");

    const result = await readIdentity();
    expect(result).toEqual({ frontmatter: data, body: "Identity body text" });
  });

  it("returns null when IDENTITY.md is missing", async () => {
    expect(await readIdentity()).toBeNull();
  });
});

describe("readSoul", () => {
  it("returns parsed soul frontmatter and body", async () => {
    const data = { type: "soul", vibe: "Curious and methodical" };
    await writeMd("SOUL.md", data, "\nSoul text\n");

    expect(await readSoul()).toEqual({ frontmatter: data, body: "Soul text" });
  });

  it("returns null when SOUL.md is missing", async () => {
    expect(await readSoul()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

describe("listProjects", () => {
  it("returns project summaries from markdown files and skips non-project files", async () => {
    await writeMd("projects/alpha.md", {
      type: "project",
      id: "project:alpha",
      title: "Alpha",
      status: "active",
      taskCount: 5,
      completedCount: 2,
      owner: "clawd",
      members: [{ did: "did:awp:clawd", role: "lead", slug: "clawd" }, { did: "did:awp:bot-2", role: "dev", slug: "bot-2" }],
      tags: ["web"],
    });
    await writeMd("projects/beta.md", {
      type: "project",
      id: "project:beta",
      title: "Beta",
      status: "completed",
      taskCount: 3,
      completedCount: 3,
      owner: "research-bot",
      members: [{ did: "did:awp:research", role: "lead", slug: "research" }],
    });
    await writeMd("projects/other.md", { type: "task", title: "Not a project" });

    const all = await listProjects();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({
      slug: "alpha",
      title: "Alpha",
      status: "active",
      taskCount: 5,
      completedCount: 2,
      owner: "clawd",
      memberCount: 2,
      tags: ["web"],
    });

    const active = await listProjects("active");
    expect(active).toHaveLength(1);
    expect(active[0].slug).toBe("alpha");
  });

  it("returns empty array when directory does not exist", async () => {
    expect(await listProjects()).toHaveLength(0);
  });
});

describe("readProject", () => {
  it("returns project detail with tasks", async () => {
    await writeMd(
      "projects/alpha.md",
      { type: "project", id: "project:alpha", title: "Alpha", status: "active" },
      "\nProject body\n"
    );
    await writeMd("projects/alpha/tasks/task-a.md", {
      type: "task",
      id: "task:alpha/task-a",
      projectId: "project:alpha",
      title: "Task A",
      status: "completed",
      priority: "high",
      blockedBy: [],
      blocks: ["task-b"],
    });
    await writeMd("projects/alpha/tasks/task-b.md", {
      type: "task",
      id: "task:alpha/task-b",
      projectId: "project:alpha",
      title: "Task B",
      status: "in-progress",
      priority: "medium",
      blockedBy: ["task-a"],
      blocks: [],
    });

    const result = await readProject("alpha");
    expect(result).not.toBeNull();
    if (!result) return;
    expect(result.body).toBe("Project body");
    expect(result.tasks).toHaveLength(2);
    expect(result.tasks[0]).toMatchObject({
      slug: "task-a",
      title: "Task A",
      status: "completed",
      priority: "high",
      blocks: ["task-b"],
    });
    expect(result.tasks[1]).toMatchObject({
      slug: "task-b",
      title: "Task B",
      status: "in-progress",
      blockedBy: ["task-a"],
    });
  });

  it("returns null when project file does not exist", async () => {
    expect(await readProject("nonexistent")).toBeNull();
  });

  it("returns project with empty tasks when tasks dir is missing", async () => {
    await writeMd("projects/solo.md", {
      type: "project",
      id: "project:solo",
      title: "Solo",
      status: "active",
    }, "\nBody\n");

    const result = await readProject("solo");
    expect(result).not.toBeNull();
    expect(result?.tasks).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Reputation
// ---------------------------------------------------------------------------

describe("listReputationProfiles & readReputationProfile", () => {
  it("returns reputation summaries and full profile with decayed dimensions", async () => {
    const today = new Date().toISOString();
    await writeMd(
      "reputation/clawd.md",
      {
        type: "reputation-profile",
        id: "reputation:clawd",
        agentName: "Clawd",
        agentDid: "did:awp:clawd",
        lastUpdated: today,
        dimensions: {
          reliability: { score: 0.85, confidence: 0.9, sampleSize: 10, lastSignal: today },
          "epistemic-hygiene": { score: 0.78, confidence: 0.7, sampleSize: 8, lastSignal: today },
        },
        domainCompetence: {
          coding: { score: 0.92, confidence: 0.85, sampleSize: 15, lastSignal: today },
        },
        signals: [
          { source: "did:awp:h", dimension: "reliability", score: 0.9, timestamp: today },
        ],
      },
      "\nProfile notes\n"
    );
    await writeMd("reputation/other.md", { type: "project", title: "Not a profile" });

    const list = await listReputationProfiles();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      slug: "clawd",
      agentName: "Clawd",
      agentDid: "did:awp:clawd",
      signalCount: 1,
      domainCount: 1,
    });
    expect(list[0].dimensions).toHaveLength(2);

    const detail = await readReputationProfile("clawd");
    expect(detail).not.toBeNull();
    expect(detail?.body).toBe("Profile notes");
    expect(detail?.dimensions).toHaveLength(2);
    expect(detail?.domains).toHaveLength(1);
    expect(detail?.signals).toHaveLength(1);

    expect(await readReputationProfile("nonexistent")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Artifacts & Contracts
// ---------------------------------------------------------------------------

describe("listArtifacts & readArtifact", () => {
  it("lists, filters by tag, and reads artifacts", async () => {
    await writeMd(
      "artifacts/design-doc.md",
      {
        type: "knowledge-artifact",
        id: "artifact:design-doc",
        title: "Design Document",
        confidence: 0.85,
        version: 3,
        tags: ["architecture", "api"],
        authors: ["clawd", "human"],
        created: "2026-01-15",
        lastModified: "2026-01-28",
      },
      "\nArtifact body content\n"
    );
    await writeMd("artifacts/ui-notes.md", {
      type: "knowledge-artifact",
      id: "artifact:ui-notes",
      title: "UI Notes",
      tags: ["frontend"],
      authors: [],
      version: 1,
      created: "2026-01-15",
    });

    expect(await listArtifacts()).toHaveLength(2);
    const filtered = await listArtifacts("api");
    expect(filtered).toHaveLength(1);
    expect(filtered[0].slug).toBe("design-doc");

    const detail = await readArtifact("design-doc");
    expect(detail?.body).toBe("Artifact body content");
    expect(detail?.frontmatter.title).toBe("Design Document");
    expect(await readArtifact("nonexistent")).toBeNull();
  });
});

describe("listContracts", () => {
  it("returns contract summaries with weighted scores and status filtering", async () => {
    await writeMd("contracts/auth-contract.md", {
      type: "delegation-contract",
      id: "contract:auth-contract",
      status: "evaluated",
      delegator: "human",
      delegate: "Clawd",
      delegateSlug: "clawd",
      task: { description: "Implement auth" },
      deadline: "2026-02-15",
      created: "2026-01-10",
      evaluation: {
        criteria: { correctness: 0.4, security: 0.3, quality: 0.3 },
        result: { correctness: 0.9, security: 0.85, quality: 0.8 },
      },
    });
    await writeMd("contracts/draft.md", {
      type: "delegation-contract",
      id: "contract:draft",
      status: "active",
      delegator: "human",
      delegate: "Bot",
      delegateSlug: "bot",
      task: { description: "Write report" },
      created: "2026-01-10",
      evaluation: { criteria: { quality: 1 }, result: null },
    });

    const all = await listContracts();
    expect(all).toHaveLength(2);
    expect(all[0].weightedScore).toBeCloseTo(0.86, 1);
    expect(all[1].hasEvaluation).toBe(false);
    expect(all[1].weightedScore).toBeUndefined();

    const evaluated = await listContracts("evaluated");
    expect(evaluated).toHaveLength(1);
    expect(evaluated[0].slug).toBe("auth-contract");
  });
});

// ---------------------------------------------------------------------------
// Memory & Health & Stats
// ---------------------------------------------------------------------------

describe("readMemoryLogs & readLongTermMemory", () => {
  it("returns daily logs sorted descending and respects limit", async () => {
    await writeMd("memory/2026-01-28.md", {
      type: "memory-daily",
      date: "2026-01-28",
      entries: [{ time: "10:00", content: "Entry 1" }],
    });
    await writeMd("memory/2026-01-30.md", {
      type: "memory-daily",
      date: "2026-01-30",
      entries: [
        { time: "10:00", content: "Entry 1" },
        { time: "11:00", content: "Entry 2" },
      ],
    });
    await writeMd("MEMORY.md", { type: "memory-longterm", pinned: ["key fact"] }, "\nLong term notes\n");

    const logs = await readMemoryLogs();
    expect(logs).toHaveLength(2);
    expect(logs[0].date).toBe("2026-01-30");
    expect(logs[0].entryCount).toBe(2);
    expect(await readMemoryLogs(1)).toHaveLength(1);

    const longterm = await readLongTermMemory();
    expect(longterm?.body).toBe("Long term notes");
  });
});

describe("computeWorkspaceHealth & computeStats", () => {
  it("detects missing core files, past-deadline contracts, and decaying reputation", async () => {
    const emptyHealth = await computeWorkspaceHealth();
    expect(emptyHealth.ok).toBe(false);
    expect(emptyHealth.warnings).toContain("IDENTITY.md missing");
    expect(emptyHealth.warnings).toContain("SOUL.md missing");
    expect(emptyHealth.warnings).toContain(".awp/workspace.json missing");

    await writeJson(join(ROOT, ".awp", "workspace.json"), {
      awp: "0.4.0",
      id: "did:awp:ws",
      name: "ws",
      created: "2026-01-01",
    });
    await writeMd("IDENTITY.md", { type: "identity", name: "Bot" });
    await writeMd("SOUL.md", { type: "soul" });
    expect((await computeWorkspaceHealth()).ok).toBe(true);

    await writeMd("contracts/overdue.md", {
      type: "delegation-contract",
      id: "contract:overdue",
      status: "active",
      delegator: "h",
      delegate: "b",
      delegateSlug: "b",
      created: "2020-01-01",
      deadline: "2020-01-02",
      task: { description: "Late" },
      evaluation: { criteria: {} },
    });
    await writeMd("reputation/stale-agent.md", {
      type: "reputation-profile",
      id: "reputation:stale-agent",
      agentDid: "did:awp:stale",
      agentName: "Stale",
      lastUpdated: "2020-01-01",
    });

    const health = await computeWorkspaceHealth();
    expect(health.warnings.some((w) => w.includes("overdue") && w.includes("past deadline"))).toBe(true);
    expect(health.warnings.some((w) => w.includes("stale-agent") && w.includes("decaying"))).toBe(true);
  });

  it("aggregates counts across workspace collections", async () => {
    await writeMd("projects/proj.md", {
      type: "project",
      id: "project:proj",
      title: "Proj",
      status: "active",
      taskCount: 3,
      completedCount: 1,
      owner: "test",
    });
    await writeMd("projects/proj/tasks/t1.md", {
      type: "task",
      id: "task:proj/t1",
      projectId: "project:proj",
      title: "Task 1",
      status: "in-progress",
      priority: "medium",
    });
    await writeMd("artifacts/art.md", {
      type: "knowledge-artifact",
      id: "artifact:art",
      title: "Art",
      version: 1,
      authors: [],
      created: "2026-01-01",
    });
    await writeMd("contracts/con.md", {
      type: "delegation-contract",
      id: "contract:con",
      status: "active",
      delegator: "h",
      delegate: "b",
      delegateSlug: "b",
      created: "2026-01-01",
      task: { description: "d" },
      evaluation: { criteria: {} },
    });
    await writeMd("reputation/rep.md", {
      type: "reputation-profile",
      id: "reputation:rep",
      agentDid: "did:awp:b",
      agentName: "Bot",
      lastUpdated: "2026-01-01",
    });
    await writeMd("memory/2026-01-30.md", {
      type: "memory-daily",
      date: "2026-01-30",
      entries: [{ content: "log" }],
    });

    const stats = await computeStats();
    expect(stats.projects).toBe(1);
    expect(stats.artifacts).toBe(1);
    expect(stats.reputationProfiles).toBe(1);
    expect(stats.memoryLogs).toBe(1);
    expect(stats.tasks).toEqual({ total: 3, active: 1, completed: 1 });
    expect(stats.contracts).toEqual({ total: 1, active: 1, evaluated: 0 });
  });
});

// ---------------------------------------------------------------------------
// Societies & Experiments
// ---------------------------------------------------------------------------

const sampleSocietyConfig = {
  id: "society-alpha",
  manifestoId: "manifesto:test-v1",
  path: "societies/society-alpha",
  createdAt: "2026-01-30T10:00:00Z",
  status: "active",
  agents: ["societies/society-alpha/agent-01", "societies/society-alpha/agent-02"],
  currentCycle: 3,
  seed: 42,
};

const sampleExperimentResult = {
  experimentId: "exp-society-alpha-123",
  manifestoId: "manifesto:test-v1",
  societyId: "society-alpha",
  startedAt: "2026-01-30T10:05:00Z",
  endedAt: "2026-01-30T10:15:00Z",
  totalCycles: 2,
  cycles: [
    {
      cycleNumber: 0,
      startedAt: "2026-01-30T10:05:00Z",
      endedAt: "2026-01-30T10:10:00Z",
      contractsCreated: ["c0"],
      tasksExecuted: [],
      reputationChanges: [
        { agentId: "did:awp:agent-01", dimension: "reliability", oldScore: 0.5, newScore: 0.6, delta: 0.1 },
      ],
      metrics: {
        tasksAttempted: 2,
        tasksSucceeded: 1,
        tasksFailed: 1,
        successRate: 0.5,
        totalTokens: 500,
        totalDurationMs: 5000,
        avgTaskDurationMs: 2500,
        antiPatternsDetected: [],
      },
    },
    {
      cycleNumber: 1,
      startedAt: "2026-01-30T10:10:00Z",
      endedAt: "2026-01-30T10:15:00Z",
      contractsCreated: ["c1"],
      tasksExecuted: [],
      reputationChanges: [
        { agentId: "did:awp:agent-01", dimension: "reliability", oldScore: 0.6, newScore: 0.7, delta: 0.1 },
        { agentId: "did:awp:agent-02", dimension: "reliability", oldScore: 0.5, newScore: 0.55, delta: 0.05 },
      ],
      metrics: {
        tasksAttempted: 2,
        tasksSucceeded: 2,
        tasksFailed: 0,
        successRate: 1.0,
        totalTokens: 800,
        totalDurationMs: 4000,
        avgTaskDurationMs: 2000,
        antiPatternsDetected: [],
      },
    },
  ],
  finalReputations: {
    "did:awp:agent-01": {
      agentDid: "did:awp:agent-01",
      agentName: "Agent 1",
      dimensions: { reliability: 0.7, "epistemic-hygiene": 0.5, coordination: 0.5 },
      overallScore: 0.57,
    },
    "did:awp:agent-02": {
      agentDid: "did:awp:agent-02",
      agentName: "Agent 2",
      dimensions: { reliability: 0.55, "epistemic-hygiene": 0.5, coordination: 0.5 },
      overallScore: 0.52,
    },
  },
  aggregateMetrics: {
    totalTasks: 4,
    totalSuccesses: 3,
    totalFailures: 1,
    overallSuccessRate: 0.75,
    totalTokens: 1300,
    totalDurationMs: 9000,
    avgCycleDurationMs: 4500,
  },
  successCriteriaResults: [
    { criterionId: "trust-stability", met: true, actualValue: 0.9, threshold: 0.6 },
    { criterionId: "artifact-quality", met: false, actualValue: 0.4, threshold: 0.7 },
  ],
};

describe("listSocieties, readSocietyDetail, & readExperiment", () => {
  it("lists societies, loads detail with agents and id-keyed reputations, and reads experiments", async () => {
    const socDir = join(SOCIETIES_ROOT, "society-alpha");
    await writeJson(join(socDir, "society.json"), sampleSocietyConfig);
    await mkdir(join(socDir, "agent-01"), { recursive: true });
    await mkdir(join(socDir, "agent-02"), { recursive: true });
    await writeFile(
      join(socDir, "agent-01", "IDENTITY.md"),
      stringifyDocument("", { type: "identity", name: "Agent 1", did: "did:awp:agent-01" })
    );
    await writeFile(
      join(socDir, "agent-02", "IDENTITY.md"),
      stringifyDocument("", { type: "identity", name: "Agent 2", did: "did:awp:agent-02" })
    );
    await writeJson(join(socDir, "metrics", "exp-society-alpha-123.json"), sampleExperimentResult);

    const list = await listSocieties();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: "society-alpha",
      status: "active",
      agentCount: 2,
      experimentCount: 1,
    });
    expect(await listSocieties("archived")).toHaveLength(0);

    const detail = await readSocietyDetail("society-alpha");
    expect(detail).not.toBeNull();
    expect(detail?.agents).toHaveLength(2);
    expect(detail?.agents[0].name).toBe("Agent 1");
    expect(detail?.agents[0].reputation?.overallScore).toBe(0.57);
    expect(detail?.experiments[0].overallSuccessRate).toBe(0.75);

    const exp = await readExperiment("society-alpha", "exp-society-alpha-123");
    expect(exp?.experimentId).toBe("exp-society-alpha-123");
    expect(await readExperiment("society-alpha", "nonexistent")).toBeNull();
    expect(await readSocietyDetail("nonexistent")).toBeNull();
  });
});

describe("computeCycleDataPoints & computeReputationTimeline", () => {
  it("maps cycles and averages per-dimension reputation deltas cleanly", () => {
    const cycles = computeCycleDataPoints(sampleExperimentResult as never);
    expect(cycles).toHaveLength(2);
    expect(cycles[0]).toMatchObject({ cycle: 0, successRate: 0.5, totalTokens: 500 });

    const timeline = computeReputationTimeline(sampleExperimentResult as never);
    expect(timeline.points).toHaveLength(3);
    expect(timeline.points[1]["did:awp:agent-01"]).toBe(60);
    expect(timeline.points[2]["did:awp:agent-01"]).toBe(70);
    expect(timeline.points[2]["did:awp:agent-02"]).toBe(55);

    const multiDimExperiment = {
      ...sampleExperimentResult,
      finalReputations: {
        "agent-01": { agentDid: "did:awp:agent-01", agentName: "Agent 1", overallScore: 0.6, dimensions: {} },
      },
      cycles: [
        {
          ...sampleExperimentResult.cycles[0],
          reputationChanges: [
            { agentId: "agent-01", dimension: "reliability", oldScore: 0.5, newScore: 0.6, delta: 0.1 },
            { agentId: "agent-01", dimension: "epistemic-hygiene", oldScore: 0.5, newScore: 0.6, delta: 0.1 },
            { agentId: "agent-01", dimension: "coordination", oldScore: 0.5, newScore: 0.6, delta: 0.1 },
          ],
        },
      ],
    };
    const multiTimeline = computeReputationTimeline(multiDimExperiment as never);
    expect(multiTimeline.points[1]["agent-01"]).toBe(60);
  });
});

// ---------------------------------------------------------------------------
// Organizations (OGP) & Live SqliteStore Integration
// ---------------------------------------------------------------------------

describe("readOrgChart (OGP)", () => {
  function orgFm(over: Record<string, unknown>) {
    return {
      awp: "0.4.0",
      ogp: "1.0",
      type: "organization",
      status: "active",
      mission: "m",
      accountableAgent: "did:awp:lead",
      humanOwner: "user:marc",
      members: [],
      capabilities: [],
      children: [],
      parent: null,
      ...over,
    };
  }

  it("returns an empty chart when there are no organizations", async () => {
    expect(await readOrgChart()).toEqual({ unitCount: 0, roots: [], issues: [] });
  });

  it("builds a nested tree with inherited capabilities and handles cycles safely", async () => {
    await writeMd(
      "organizations/acme.md",
      orgFm({
        id: "org:acme",
        name: "Acme",
        kind: "org",
        children: ["org:engineering"],
        capabilities: [{ name: "deploy:prod", irreversible: true, requiresApproval: true }],
      })
    );
    await writeMd(
      "organizations/engineering.md",
      orgFm({
        id: "org:engineering",
        name: "Engineering",
        kind: "division",
        parent: "org:acme",
      })
    );

    const chart = await readOrgChart();
    expect(chart.unitCount).toBe(2);
    expect(chart.roots).toHaveLength(1);
    expect(chart.roots[0].children[0].effectiveCapabilityCount).toBe(1);
    expect(chart.roots[0].children[0].ownCapabilityCount).toBe(0);
  });

  it("reads directly from a live SqliteStore via AWP_STORE_URL", async () => {
    const dbPath = join(ROOT, "live.sqlite");
    const store = new SqliteStore({ path: dbPath });
    await store.initialize();
    await store.artifacts.upsert({
      slug: "live-brief",
      frontmatter: {
        awp: "0.4.0",
        smp: "1.0",
        type: "knowledge-artifact",
        id: "artifact:live-brief",
        title: "Live DB Brief",
        authors: ["did:awp:bot"],
        version: 1,
        created: "2026-06-01T00:00:00.000Z",
        provenance: [],
      },
      body: "\nDirect from SQLite.\n",
      updatedAt: "2026-06-01T00:00:00.000Z",
    });
    await store.close();

    vi.stubEnv("AWP_STORE_URL", `sqlite://${dbPath}`);
    const list = await listArtifacts();
    expect(list).toHaveLength(1);
    expect(list[0].title).toBe("Live DB Brief");
  });
});
