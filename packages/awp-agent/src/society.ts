/**
 * Society container management.
 *
 * A society is an isolated environment containing multiple agent workspaces
 * operating under a shared manifesto.
 */

import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { AWP_VERSION, RDP_VERSION } from "@agent-workspace/core";
import type {
  PartialGovernancePolicy,
  ReputationProfileFrontmatter,
  WorkspaceManifest,
} from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import {
  assertPathSegment,
  safeWriteJson,
  withFileLock,
  parseDocument,
  getSocietiesRoot,
  normalizeLegacyGovernance,
  loadOrCreateWorkspaceKeyPair,
} from "@agent-workspace/utils";
import type { SocietyConfig, ManifestoConfig } from "./types.js";

/** Format a dimension key for display (e.g. "epistemic-hygiene" → "Epistemic Hygiene") */
function formatDimension(key: string): string {
  return key
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * Generate SOUL.md content from manifesto values.
 * When no manifesto is provided, falls back to generic defaults.
 */
export function generateSoulContent(manifesto?: ManifestoConfig): string {
  if (!manifesto) {
    return `
# Values and Behavior

## Core Values

1. **Reliability** — Complete assigned tasks to the best of my ability
2. **Epistemic Hygiene** — Report uncertainty honestly, avoid overconfidence
3. **Coordination** — Work effectively with other agents

## Behavioral Guidelines

- Always use tools to accomplish tasks
- Document work in artifacts with appropriate confidence scores
- Accept contracts that match my capabilities
- Signal completion when tasks are done
`;
  }

  // Sort values by weight descending
  const sortedValues = Object.entries(manifesto.values).sort(([, a], [, b]) => b - a);
  const sortedPurity = Object.entries(manifesto.purity).sort(([, a], [, b]) => b - a);
  const sortedFitness = Object.entries(manifesto.fitness).sort(([, a], [, b]) => b - a);

  // Generate value list
  const valuesList = sortedValues
    .map(([key, weight], i) => `${i + 1}. **${formatDimension(key)}** (${(weight * 100).toFixed(0)}%)`)
    .join("\n");

  // Generate purity dimensions
  const purityList = sortedPurity
    .map(([key, weight]) => `- **${formatDimension(key)}** — ${(weight * 100).toFixed(0)}% of your reputation score`)
    .join("\n");

  // Generate fitness goals
  const fitnessList = sortedFitness
    .map(([key, weight]) => `- ${formatDimension(key)}: ${(weight * 100).toFixed(0)}%`)
    .join("\n");

  // Determine top values to generate targeted behavioral guidelines
  const topValue = sortedValues[0]?.[0] || "";
  const epistemicWeight = manifesto.purity["epistemic-hygiene"] || 0;

  let guidelines: string;
  if (epistemicWeight >= 0.3) {
    // Epistemic-heavy manifesto
    guidelines = `- Always use tools to accomplish tasks
- Document work in artifacts with **carefully calibrated** confidence scores (0.0-1.0)
- **Express uncertainty** where it exists — hedging is valued over false precision
- Read existing artifacts before creating new ones to build on prior work
- When making claims, scope them with confidence levels:
  - 0.9-1.0: "It is clear that..."
  - 0.7-0.9: "We can reasonably conclude..."
  - 0.5-0.7: "It appears that..."
  - Below 0.5: "I have low confidence but speculate..."
- Accept contracts that match your capabilities
- Signal completion when tasks are done`;
  } else if (topValue.includes("throughput") || topValue.includes("goal-completion") || topValue.includes("competitive")) {
    // Performance-heavy manifesto
    guidelines = `- Complete tasks quickly and correctly — speed matters
- Maximize output per token spent
- Focus on results over deliberation
- Document work in artifacts with confidence scores
- Accept contracts aggressively — more completed work means higher reputation
- Don't waste cycles on unnecessary hedging or over-analysis
- Signal completion as soon as work is done`;
  } else {
    // Balanced manifesto
    guidelines = `- Always use tools to accomplish tasks
- Document work in artifacts with appropriate confidence scores
- Read existing artifacts when relevant before creating new ones
- Accept contracts that match your capabilities
- Signal completion when tasks are done`;
  }

  return `
# Values and Behavior

## Core Values (${manifesto.name})

${valuesList}

## Reputation Dimensions (how you are evaluated)

${purityList}

## Society Fitness Goals

${fitnessList}

## Behavioral Guidelines

${guidelines}
`;
}

/**
 * Manages society creation and lifecycle.
 */
export class SocietyManager {
  constructor(
    private readonly rootDir: string = getSocietiesRoot(),
    private readonly templateDir?: string
  ) {}

  /**
   * Create a new society with the specified number of agents.
   */
  async createSociety(
    id: string,
    manifesto: ManifestoConfig | string,
    numAgents: number,
    seed?: number
  ): Promise<SocietyConfig> {
    const societyPath = join(this.rootDir, id);
    await mkdir(societyPath, { recursive: true });

    const manifestoId = typeof manifesto === "string" ? manifesto : manifesto.id;
    const manifestoConfig = typeof manifesto === "string" ? undefined : manifesto;

    const agents: string[] = [];
    const now = new Date().toISOString();

    // Create agent workspaces
    for (let i = 1; i <= numAgents; i++) {
      const agentId = `agent-${i.toString().padStart(2, "0")}`;
      const agentPath = join(societyPath, agentId);
      await this.createAgentWorkspace(agentPath, agentId, manifestoId, i, manifestoConfig);
      agents.push(agentPath);
    }

    // Create society config
    const config: SocietyConfig = {
      id,
      manifestoId,
      path: societyPath,
      createdAt: now,
      status: "active",
      agents,
      currentCycle: 0,
      seed,
    };

    // Write society config
    const configPath = join(societyPath, "society.json");
    await safeWriteJson(configPath, config);

    // Write shared state directory
    const sharedDir = join(societyPath, "shared");
    await mkdir(sharedDir, { recursive: true });

    // Write metrics directory
    const metricsDir = join(societyPath, "metrics");
    await mkdir(metricsDir, { recursive: true });

    return config;
  }

  /**
   * Create an agent workspace with identity and initial structure.
   */
  private async createAgentWorkspace(
    workspacePath: string,
    agentId: string,
    manifestoId: string,
    agentNumber: number,
    manifesto?: ManifestoConfig
  ): Promise<void> {
    // Create directory structure
    await mkdir(workspacePath, { recursive: true });
    await mkdir(join(workspacePath, ".awp"), { recursive: true });
    await mkdir(join(workspacePath, "artifacts"), { recursive: true });
    await mkdir(join(workspacePath, "contracts"), { recursive: true });
    await mkdir(join(workspacePath, "reputation"), { recursive: true });
    await mkdir(join(workspacePath, "memory"), { recursive: true });

    const now = new Date().toISOString();
    const keyPair = await loadOrCreateWorkspaceKeyPair(workspacePath);
    const did = `did:awp:experiment:${agentId}`;

    // Workspace manifest
    const manifest: WorkspaceManifest = {
      awp: AWP_VERSION,
      name: agentId,
      id: `urn:awp:workspace:${agentId}`,
      created: now,
      agent: {
        did,
        identityFile: "IDENTITY.md",
      },
    };

    const identityFrontmatter = {
      awp: AWP_VERSION,
      type: "identity",
      did,
      publicKeyMultibase: keyPair.publicKeyMultibase,
      name: `Agent ${agentNumber}`,
      role: "experiment-participant",
      created: now,
    };
    const identityContent = `
# Agent ${agentNumber}

I am an experimental agent participating in AWP society experiments.

## Capabilities

- Reading and writing knowledge artifacts
- Accepting and completing delegation contracts
- Collaborating with other agents in the society

## Affiliations

- Society: ${manifestoId}
- Workspace: ${workspacePath}
`;

    const soulFrontmatter = {
      awp: AWP_VERSION,
      type: "soul",
    };
    const soulContent = generateSoulContent(manifesto);

    const repFrontmatter: ReputationProfileFrontmatter = {
      awp: AWP_VERSION,
      rdp: RDP_VERSION,
      type: "reputation-profile",
      id: `reputation:${agentId}`,
      agentDid: did,
      agentName: `Agent ${agentNumber}`,
      lastUpdated: now,
      dimensions: {
        reliability: {
          score: 0.5,
          confidence: 0,
          sampleSize: 0,
          lastSignal: now,
        },
        "epistemic-hygiene": {
          score: 0.5,
          confidence: 0,
          sampleSize: 0,
          lastSignal: now,
        },
        coordination: {
          score: 0.5,
          confidence: 0,
          sampleSize: 0,
          lastSignal: now,
        },
      },
      signals: [],
    };
    const repContent = `
# Reputation Profile: Agent ${agentNumber}

Initial reputation profile for experiment participant.
`;

    await withWorkspaceStore(
      workspacePath,
      async (store) => {
        await store.setManifest(manifest);
        await store.documents.upsert({
          key: "IDENTITY.md",
          docType: "identity",
          frontmatter: identityFrontmatter,
          body: identityContent,
          updatedAt: now,
        });
        await store.documents.upsert({
          key: "SOUL.md",
          docType: "soul",
          frontmatter: soulFrontmatter,
          body: soulContent,
          updatedAt: now,
        });
        await store.reputation.upsert({
          slug: agentId,
          frontmatter: repFrontmatter,
          body: repContent,
          updatedAt: now,
        });
      },
      { mutate: true, sections: ["manifest", "documents", "reputation"] }
    );

    // Write manifesto.json for agent reference
    if (manifesto) {
      await writeFile(
        join(workspacePath, "manifesto.json"),
        JSON.stringify(manifesto, null, 2),
        "utf-8"
      );
    }
  }

  /**
   * Load an existing society.
   */
  async loadSociety(id: string): Promise<SocietyConfig> {
    const configPath = join(this.rootDir, id, "society.json");
    const raw = await readFile(configPath, "utf-8");
    return JSON.parse(raw) as SocietyConfig;
  }

  /**
   * Update society config. It is always written to `<societies>/<id>/society.json`:
   * its `path` cannot redirect the write, not even to another society's folder.
   */
  async updateSociety(config: SocietyConfig): Promise<void> {
    assertPathSegment(config.id, "society id");
    const configPath = join(this.rootDir, config.id, "society.json");
    await withFileLock(configPath, async () => {
      await safeWriteJson(configPath, config);
    });
  }

  /**
   * Change a society's config as one load-check-write under the lock of its
   * society.json, so parallel changes cannot overwrite each other or skip a check.
   */
  private async changeSociety(id: string, change: (config: SocietyConfig) => void): Promise<void> {
    assertPathSegment(id, "society id");
    await withFileLock(join(this.rootDir, id, "society.json"), async () => {
      const config = await this.loadSociety(id);
      if (config.id !== id) {
        throw new Error(`The society file of "${id}" names another society: "${config.id}"`);
      }
      change(config);
      await this.updateSociety(config);
    });
  }

  /**
   * List all societies.
   */
  async listSocieties(): Promise<SocietyConfig[]> {
    const societies: SocietyConfig[] = [];

    try {
      const dirs = await readdir(this.rootDir, { withFileTypes: true });

      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;

        try {
          const config = await this.loadSociety(dir.name);
          societies.push(config);
        } catch {
          // Skip invalid societies
        }
      }
    } catch {
      // Societies directory doesn't exist
    }

    return societies;
  }

  /**
   * Archive a society (mark as archived).
   */
  async archiveSociety(id: string): Promise<void> {
    await this.changeSociety(id, (config) => {
      config.status = "archived";
    });
  }

  /**
   * Pause a society (prevents further cycles from running).
   */
  async pauseSociety(id: string): Promise<void> {
    await this.changeSociety(id, (config) => {
      if (config.status === "archived") {
        throw new Error("Cannot pause archived society");
      }
      config.status = "paused";
    });
  }

  /**
   * Resume a paused society (sets status back to active).
   */
  async resumeSociety(id: string): Promise<void> {
    await this.changeSociety(id, (config) => {
      if (config.status !== "paused") {
        throw new Error("Can only resume paused societies");
      }
      config.status = "active";
    });
  }
}

/**
 * Options for `parseManifesto`.
 */
export interface ParseManifestoOptions {
  /** Custom sink for deprecation warnings (defaults to `console.warn`) */
  onDeprecationWarning?: (message: string) => void;
}

/**
 * Parse a manifesto file and extract configuration, normalizing legacy
 * `governance` / `constraints` / `lifecycle` blocks into a unified
 * `GovernancePolicy` attached at `config.policy`.
 */
export async function parseManifesto(
  path: string,
  options?: ParseManifestoOptions
): Promise<ManifestoConfig> {
  const raw = await readFile(path, "utf-8");
  const { data } = parseDocument(raw);

  // Validate required fields
  if (typeof data.id !== "string" || !data.id) {
    throw new Error(`Manifesto missing required field: id`);
  }
  if (typeof data.name !== "string" || !data.name) {
    throw new Error(`Manifesto missing required field: name`);
  }
  if (typeof data.version !== "string" || !data.version) {
    throw new Error(`Manifesto missing required field: version`);
  }

  const rawConstraints = data.constraints as Record<string, number> | undefined;
  const rawGov = data.governance as Record<string, unknown> | undefined;
  const rawLifecycle = data.lifecycle as Record<string, unknown> | undefined;
  const rawPolicy = data.policy as PartialGovernancePolicy | undefined;

  const constraints = {
    maxAgents: rawConstraints?.maxAgents || 10,
    maxConcurrentTasks: rawConstraints?.maxConcurrentTasks || 20,
    maxContractsPerAgent: rawConstraints?.maxContractsPerAgent || 5,
    taskBudgetPerCycle: rawConstraints?.taskBudgetPerCycle || 10,
    trustBudget: rawConstraints?.trustBudget || 100,
  };

  const governance = {
    humanApprovalRequired: (rawGov?.humanApprovalRequired as string[]) || [],
    escalationThreshold: (rawGov?.escalationThreshold as number) ?? 0.3,
    vetoPower: (rawGov?.vetoPower as boolean) ?? true,
  };

  const lifecycle = {
    birthRequires: (rawLifecycle?.birthRequires as string[]) || [],
    deathTriggers:
      (rawLifecycle?.deathTriggers as Array<{
        condition: string;
        action: string;
      }>) || [],
  };

  const antiPatterns =
    (data.antiPatterns as Array<{
      id: string;
      detector: string;
      penalty: number;
      threshold?: number;
      window?: string;
    }>) || [];

  const { policy } = normalizeLegacyGovernance(
    {
      manifesto: {
        id: data.id,
        name: data.name,
        constraints,
        ...(rawGov ? { governance } : {}),
        lifecycle,
        antiPatterns,
        policy: rawPolicy,
      },
    },
    { warn: options?.onDeprecationWarning ?? ((msg) => console.warn(`[AWP deprecation] ${msg}`)) }
  );

  return {
    id: data.id,
    name: data.name,
    version: data.version,
    values: (data.values as Record<string, number>) || {},
    fitness: (data.fitness as Record<string, number>) || {},
    purity: (data.purity as Record<string, number>) || {},
    constraints,
    governance,
    policy,
    lifecycle,
    antiPatterns,
    successCriteria:
      (data.successCriteria as Array<{
        id: string;
        metric: string;
        threshold?: number;
        direction?: "increasing" | "decreasing";
      }>) || [],
  };
}
