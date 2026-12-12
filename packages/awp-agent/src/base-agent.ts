/**
 * Base agent class with shared functionality.
 *
 * Provides common methods for system prompt building, reputation fetching,
 * and identity loading through `@agent-workspace/store`.
 */

import type { ReputationDimension } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import {
  getAgentDid as getAgentDidFromWorkspace,
  computeDecayedScore,
} from "@agent-workspace/utils";
import type {
  AgentAdapter,
  AgentTask,
  TaskResult,
  AgentReputation,
  ManifestoConfig,
} from "./types.js";
import type { PolicyEngine } from "./policy-engine.js";

/** Maximum tool call iterations to prevent infinite loops */
export const MAX_ITERATIONS = 20;

/** Default timeout in milliseconds */
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Abstract base class for agent implementations.
 *
 * Provides shared functionality for:
 * - Building system prompts from IDENTITY.md and SOUL.md via `SocietyStore`
 * - Fetching and computing reputation with decay via `SocietyStore`
 * - Loading agent identity from workspace manifest
 */
export abstract class BaseAgent implements AgentAdapter {
  protected _did: string | null = null;
  protected policyEngine?: PolicyEngine;
  protected orgSlug?: string;

  constructor(
    public readonly id: string,
    public readonly workspace: string,
    protected readonly manifesto?: ManifestoConfig,
    policyEngine?: PolicyEngine,
    orgSlug?: string
  ) {
    this.policyEngine = policyEngine;
    this.orgSlug = orgSlug;
  }

  /**
   * Attach a deterministic `PolicyEngine` (and optional OGP `orgSlug`) to
   * enforce budgets, constitution locks, and HitL approvals on every turn.
   */
  attachPolicyEngine(policyEngine: PolicyEngine, orgSlug?: string): void {
    this.policyEngine = policyEngine;
    if (orgSlug !== undefined) this.orgSlug = orgSlug;
  }

  /**
   * Get the agent's DID. Must call getIdentity() first.
   */
  get did(): string {
    if (!this._did) {
      throw new Error("Agent DID not initialized. Call getIdentity() first.");
    }
    return this._did;
  }

  /**
   * Execute a task. Must be implemented by subclasses.
   */
  abstract executeTask(task: AgentTask): Promise<TaskResult>;

  /**
   * Get the agent's current reputation profile through `SocietyStore`.
   */
  async getReputation(): Promise<AgentReputation> {
    const did = await this.getAgentDid();
    const now = new Date();

    const profiles = await withWorkspaceStore(
      this.workspace,
      (store) => store.reputation.list(),
      { sections: ["reputation"] }
    );

    const match = profiles.find((p) => p.frontmatter.agentDid === did);
    if (match) {
      const dimensions = match.frontmatter.dimensions || {};
      const decayedDimensions: Record<string, ReputationDimension> = {};
      let totalScore = 0;
      let dimCount = 0;

      for (const [key, dim] of Object.entries(dimensions)) {
        const decayedScore = computeDecayedScore(dim, now);
        decayedDimensions[key] = { ...dim, score: decayedScore };
        totalScore += decayedScore;
        dimCount += 1;
      }

      return {
        agentDid: did,
        agentName: match.frontmatter.agentName || this.id,
        dimensions: decayedDimensions,
        overallScore: dimCount > 0 ? totalScore / dimCount : 0.5,
      };
    }

    return this.getDefaultReputation(did);
  }

  /**
   * Get the agent's identity information through `SocietyStore`.
   */
  async getIdentity(): Promise<{ name: string; did: string; role?: string }> {
    const did = await this.getAgentDid();
    this._did = did;

    const doc = await withWorkspaceStore(
      this.workspace,
      (store) => store.documents.get("IDENTITY.md"),
      { sections: ["documents"] }
    );

    if (doc) {
      return {
        name: (doc.frontmatter.name as string) || this.id,
        did,
        role: doc.frontmatter.role as string | undefined,
      };
    }
    return { name: this.id, did };
  }

  /**
   * Build the system prompt for the agent from IDENTITY.md and SOUL.md via `SocietyStore`.
   */
  protected async buildSystemPrompt(task: AgentTask): Promise<string> {
    const { identity, soul } = await withWorkspaceStore(
      this.workspace,
      async (store) => {
        const idDoc = await store.documents.get("IDENTITY.md");
        const soulDoc = await store.documents.get("SOUL.md");
        return {
          identity: idDoc ? idDoc.body.trim() : `You are agent ${this.id}.`,
          soul: soulDoc ? soulDoc.body.trim() : "",
        };
      },
      { sections: ["documents"] }
    );

    let manifestoSection = "";
    if (this.manifesto) {
      const sortedValues = Object.entries(this.manifesto.values)
        .sort(([, a], [, b]) => b - a)
        .map(([k, v]) => `  - ${k}: ${(v * 100).toFixed(0)}%`)
        .join("\n");

      const sortedPurity = Object.entries(this.manifesto.purity)
        .sort(([, a], [, b]) => b - a)
        .map(([k, v]) => `  - ${k}: ${(v * 100).toFixed(0)}%`)
        .join("\n");

      const topPurity = Object.entries(this.manifesto.purity).sort(([, a], [, b]) => b - a)[0];
      const epistemicWeight = this.manifesto.purity["epistemic-hygiene"] || 0;

      let emphasis = "";
      if (epistemicWeight >= 0.3) {
        emphasis = `\nYour society values epistemic hygiene above all. Express uncertainty honestly. Calibrate confidence scores carefully — moderate scores (0.4-0.7) are better than overconfident ones. Retract errors publicly when discovered.`;
      } else if (topPurity[0] === "reliability") {
        emphasis = `\nYour society values reliability above all. Complete tasks efficiently and correctly. Focus on throughput and results.`;
      }

      manifestoSection = `## Manifesto: ${this.manifesto.name}

Your reputation is scored on these dimensions (higher weight = more important):
${sortedPurity}

Your society prioritizes these values:
${sortedValues}
${emphasis}
`;
    }

    return `${identity}

${soul ? `## Values and Behavior\n\n${soul}\n\n` : ""}${manifestoSection}## Your Current Task

You have been assigned a delegation contract: ${task.contractId}

Your workspace is at: ${this.workspace}

You have access to AWP tools for reading/writing artifacts, managing contracts, and querying reputation. Use these tools to complete your task.

## Important Guidelines

1. Work systematically — read relevant artifacts first, then create or update as needed
2. Document your work — write clear artifacts with appropriate confidence scores
3. When finished, call the task_complete tool with a summary of what you accomplished
4. If you encounter errors, try to recover or explain what went wrong`;
  }

  /**
   * Get the agent's DID from workspace manifest.
   */
  protected async getAgentDid(): Promise<string> {
    return getAgentDidFromWorkspace(this.workspace);
  }

  /**
   * Get default reputation for a new agent.
   */
  protected getDefaultReputation(did: string): AgentReputation {
    const now = new Date().toISOString();
    return {
      agentDid: did,
      agentName: this.id,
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
      overallScore: 0.5,
    };
  }
}
