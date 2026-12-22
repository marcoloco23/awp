import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import type { ReputationDimension, ReputationSignal } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import { assertSlug, getWorkspaceRoot, getAgentDid, computeDecayedScore } from "@agent-workspace/utils";
import { invalidInput } from "./input-guard.js";

/**
 * Register reputation-related tools: query, signal.
 * All persistence flows through `@agent-workspace/store`.
 */
export function registerReputationTools(server: McpServer): void {
  // --- Tool: awp_reputation_query ---
  server.registerTool(
    "awp_reputation_query",
    {
      title: "Query Reputation",
      description:
        "Query an agent's reputation profile. Returns multi-dimensional scores with decay applied. Omit slug to list all tracked agents.",
      inputSchema: {
        slug: z.string().optional().describe("Agent reputation slug (omit to list all)"),
        dimension: z.string().optional().describe("Filter by dimension"),
        domain: z.string().optional().describe("Filter by domain competence"),
      },
    },
    async ({ slug, dimension, domain }) => {
      const root = getWorkspaceRoot();

      if (!slug) {
        const records = await withWorkspaceStore(
          root,
          (store) => store.reputation.list(),
          { sections: ["reputation"] }
        );
        const profiles = records.map((rec) => ({
          slug: rec.slug,
          agentName: rec.frontmatter.agentName,
          agentDid: rec.frontmatter.agentDid,
          signalCount: rec.frontmatter.signals?.length || 0,
          dimensions: Object.keys(rec.frontmatter.dimensions || {}),
          domains: Object.keys(rec.frontmatter.domainCompetence || {}),
        }));
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ profiles }, null, 2) }],
        };
      }

      const record = await withWorkspaceStore(
        root,
        (store) => store.reputation.get(slug),
        { sections: ["reputation"] }
      );
      if (!record) {
        return {
          content: [{ type: "text" as const, text: `Reputation profile "${slug}" not found.` }],
          isError: true,
        };
      }

      const now = new Date();
      const applyDecay = (dim: ReputationDimension) => {
        if (!dim?.lastSignal) return dim;
        return { ...dim, decayedScore: computeDecayedScore(dim, now) };
      };

      const result: Record<string, unknown> = {
        ...record.frontmatter,
        body: record.body.trim(),
      };

      if (record.frontmatter.dimensions) {
        const decayedDims: Record<string, unknown> = {};
        for (const [name, dim] of Object.entries(record.frontmatter.dimensions)) {
          if (dimension && name !== dimension) continue;
          decayedDims[name] = applyDecay(dim);
        }
        result.dimensions = decayedDims;
      }

      if (record.frontmatter.domainCompetence) {
        const decayedDomains: Record<string, unknown> = {};
        for (const [name, dim] of Object.entries(record.frontmatter.domainCompetence)) {
          if (domain && name !== domain) continue;
          decayedDomains[name] = applyDecay(dim);
        }
        result.domainCompetence = decayedDomains;
      }

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- Tool: awp_reputation_signal ---
  server.registerTool(
    "awp_reputation_signal",
    {
      title: "Log Reputation Signal",
      description:
        "Log a reputation signal for an agent. Creates the profile if it doesn't exist (requires agentDid and agentName for new profiles).",
      inputSchema: {
        slug: z.string().describe("Agent reputation slug"),
        dimension: z
          .string()
          .describe("Dimension (reliability, epistemic-hygiene, coordination, domain-competence)"),
        score: z.number().min(0).max(1).describe("Score (0.0-1.0)"),
        domain: z.string().optional().describe("Domain (required for domain-competence)"),
        evidence: z.string().optional().describe("Evidence reference"),
        message: z.string().optional().describe("Human-readable note"),
        agentDid: z.string().optional().describe("Agent DID (required for new profiles)"),
        agentName: z.string().optional().describe("Agent name (required for new profiles)"),
      },
    },
    async ({
      slug,
      dimension: dim,
      score,
      domain,
      evidence,
      message,
      agentDid: newDid,
      agentName: newName,
    }) => {
      const root = getWorkspaceRoot();
      const sourceDid = await getAgentDid(root);
      const now = new Date();
      const timestamp = now.toISOString();

      const signal: ReputationSignal = {
        source: sourceDid,
        dimension: dim,
        score,
        timestamp,
        ...(domain ? { domain } : {}),
        ...(evidence ? { evidence } : {}),
        ...(message ? { message } : {}),
      };

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const existing = await store.reputation.get(slug);
          if (!existing) {
            // New names must be schema slugs; existing (legacy) profiles stay writable.
            const invalid = invalidInput(() => assertSlug(slug, "reputation slug"));
            if (invalid) return { error: invalid.content[0].text };
          }
          if (!existing && (!newDid || !newName)) {
            return { error: "Error: agentDid and agentName required for new profiles." };
          }
          await store.reputation.addSignal(slug, signal, {
            agentDid: newDid,
            agentName: newName,
            now,
          });
          return { isNew: !existing };
        },
        { mutate: true, sections: ["reputation"] }
      );

      if ("error" in outcome && outcome.error) {
        return {
          content: [{ type: "text" as const, text: outcome.error }],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `${outcome.isNew ? "Created" : "Updated"} reputation/${slug}.md — ${dim}${domain ? `:${domain}` : ""}: ${score}`,
          },
        ],
      };
    }
  );
}
