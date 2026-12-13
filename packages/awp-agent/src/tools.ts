/**
 * AWP tools in OpenAI function calling format.
 *
 * These tool definitions mirror the MCP server tools but are formatted
 * for OpenAI's function calling API.
 */

import { AWP_VERSION, SMP_VERSION } from "@agent-workspace/core";
import type { ArtifactFrontmatter } from "@agent-workspace/core";
import { withWorkspaceStore, type ContractStatus } from "@agent-workspace/store";
import { getAgentDid, stripUndefined } from "@agent-workspace/utils";
import type { ToolDefinition } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Tool Definitions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Core AWP tools available to agents during task execution.
 * Subset of MCP tools most relevant for experiments.
 */
export const AWP_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "awp_artifact_read",
      description:
        "Read a knowledge artifact by slug. Returns metadata (title, version, confidence) and body content.",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Artifact slug (e.g., 'llm-context-research')",
          },
        },
        required: ["slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_artifact_write",
      description:
        "Create or update a knowledge artifact. If it exists, increments version. If new, creates it.",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Artifact slug (lowercase, hyphens only)",
          },
          title: {
            type: "string",
            description: "Title (required for new artifacts)",
          },
          content: {
            type: "string",
            description: "Markdown body content",
          },
          confidence: {
            type: "number",
            description: "Confidence score (0.0-1.0)",
          },
          message: {
            type: "string",
            description: "Commit message for provenance",
          },
        },
        required: ["slug", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_artifact_list",
      description: "List all knowledge artifacts in the workspace with metadata",
      parameters: {
        type: "object",
        properties: {
          tag: {
            type: "string",
            description: "Filter by tag (optional)",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_contract_accept",
      description: "Accept a delegation contract and mark it as in-progress",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Contract slug",
          },
        },
        required: ["slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_contract_complete",
      description: "Mark a contract as completed with output reference",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Contract slug",
          },
          outputSlug: {
            type: "string",
            description: "Slug of the output artifact",
          },
          message: {
            type: "string",
            description: "Completion message",
          },
        },
        required: ["slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_reputation_query",
      description: "Query reputation profile for an agent",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Reputation profile slug",
          },
        },
        required: ["slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "task_complete",
      description:
        "Signal that the current task is complete. Call this when you have finished the work.",
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description: "Brief summary of what was accomplished",
          },
          outputSlug: {
            type: "string",
            description: "Slug of the main output artifact (if any)",
          },
        },
        required: ["summary"],
      },
    },
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Tool Execution
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Execute a tool call and return the result as a string.
 *
 * @param workspace - Path to the agent's workspace
 * @param name - Tool name
 * @param args - Tool arguments
 * @returns Result string or error message
 */
export async function executeToolCall(
  workspace: string,
  name: string,
  args: Record<string, unknown>
): Promise<{ result: string; isError?: boolean; isComplete?: boolean }> {
  try {
    switch (name) {
      case "awp_artifact_read":
        return await executeArtifactRead(workspace, args.slug as string);

      case "awp_artifact_write":
        return await executeArtifactWrite(workspace, {
          slug: args.slug as string,
          title: args.title as string | undefined,
          content: args.content as string,
          confidence: args.confidence as number | undefined,
          message: args.message as string | undefined,
        });

      case "awp_artifact_list":
        return await executeArtifactList(workspace, args.tag as string | undefined);

      case "awp_contract_accept":
        return await executeContractAccept(workspace, args.slug as string);

      case "awp_contract_complete":
        return await executeContractComplete(workspace, {
          slug: args.slug as string,
          outputSlug: args.outputSlug as string | undefined,
          message: args.message as string | undefined,
        });

      case "awp_reputation_query":
        return await executeReputationQuery(workspace, args.slug as string);

      case "task_complete":
        return {
          result: `Task complete: ${args.summary as string}`,
          isComplete: true,
        };

      default:
        return { result: `Unknown tool: ${name}`, isError: true };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { result: `Error executing ${name}: ${message}`, isError: true };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool Implementations (backed by @agent-workspace/store)
// ─────────────────────────────────────────────────────────────────────────────

async function executeArtifactRead(
  workspace: string,
  slug: string
): Promise<{ result: string; isError?: boolean }> {
  const rec = await withWorkspaceStore(
    workspace,
    (store) => store.artifacts.get(slug),
    { sections: ["artifacts"] }
  );
  if (!rec) {
    return { result: `Artifact "${slug}" not found.`, isError: true };
  }
  const data = rec.frontmatter;
  return {
    result: JSON.stringify(
      {
        frontmatter: {
          title: data.title,
          version: data.version,
          confidence: data.confidence,
          tags: data.tags,
          authors: data.authors,
          lastModified: data.lastModified,
        },
        body: rec.body.trim(),
      },
      null,
      2
    ),
  };
}

async function executeArtifactWrite(
  workspace: string,
  params: {
    slug: string;
    title?: string;
    content: string;
    confidence?: number;
    message?: string;
  }
): Promise<{ result: string }> {
  const { slug, title, content: bodyContent, confidence, message } = params;
  const did = await getAgentDid(workspace);
  const now = new Date().toISOString();

  const { isNew, version } = await withWorkspaceStore(
    workspace,
    async (store) => {
      const existing = await store.artifacts.get(slug);
      let nextVersion = 1;
      let created = false;
      let frontmatter: ArtifactFrontmatter;

      if (existing) {
        const fm = { ...existing.frontmatter };
        nextVersion = (fm.version || 1) + 1;
        fm.version = nextVersion;
        fm.lastModified = now;
        fm.modifiedBy = did;
        if (confidence !== undefined) fm.confidence = confidence;
        if (title) fm.title = title;

        const authors = [...(fm.authors ?? [])];
        if (!authors.includes(did)) authors.push(did);
        fm.authors = authors;

        const provenance = [...(fm.provenance ?? [])];
        provenance.push(
          stripUndefined({
            agent: did,
            action: "updated",
            timestamp: now,
            message,
            confidence,
          }) as NonNullable<ArtifactFrontmatter["provenance"]>[number]
        );
        fm.provenance = provenance;
        frontmatter = stripUndefined(fm) as ArtifactFrontmatter;
      } else {
        created = true;
        const artifactTitle =
          title ||
          slug
            .split("-")
            .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(" ");

        frontmatter = stripUndefined({
          awp: AWP_VERSION,
          smp: SMP_VERSION,
          type: "knowledge-artifact",
          id: `artifact:${slug}`,
          title: artifactTitle,
          authors: [did],
          version: 1,
          confidence,
          created: now,
          lastModified: now,
          modifiedBy: did,
          provenance: [
            stripUndefined({
              agent: did,
              action: "created",
              timestamp: now,
              message,
            }),
          ],
        }) as ArtifactFrontmatter;
      }

      await store.artifacts.upsert({
        slug,
        frontmatter,
        body: `\n${bodyContent}\n`,
        scope: existing?.scope,
        channel: existing?.channel,
        ttlExpiresAt: existing?.ttlExpiresAt,
        retracted: existing?.retracted,
        retractedReason: existing?.retractedReason,
        envelope: existing?.envelope,
        updatedAt: now,
      });

      return { isNew: created, version: nextVersion };
    },
    { mutate: true, sections: ["artifacts"] }
  );

  return {
    result: `${isNew ? "Created" : "Updated"} artifacts/${slug}.md (version ${version})`,
  };
}

async function executeArtifactList(workspace: string, tag?: string): Promise<{ result: string }> {
  const records = await withWorkspaceStore(
    workspace,
    (store) => store.artifacts.list(tag ? { tag } : undefined),
    { sections: ["artifacts"] }
  );

  const artifacts = records.map((rec) => ({
    slug: rec.slug,
    title: rec.frontmatter.title,
    version: rec.frontmatter.version,
    confidence: rec.frontmatter.confidence,
  }));

  return { result: JSON.stringify({ artifacts }, null, 2) };
}

async function executeContractAccept(
  workspace: string,
  slug: string
): Promise<{ result: string; isError?: boolean }> {
  return withWorkspaceStore(
    workspace,
    async (store) => {
      const rec = await store.contracts.get(slug);
      if (!rec) {
        return { result: `Contract "${slug}" not found`, isError: true };
      }
      if (rec.frontmatter.status !== "active") {
        return {
          result: `Contract "${slug}" is not active (status: ${rec.frontmatter.status})`,
          isError: true,
        };
      }

      const now = new Date().toISOString();
      await store.contracts.upsert({
        ...rec,
        frontmatter: {
          ...rec.frontmatter,
          status: "in-progress" as ContractStatus,
          acceptedAt: now,
        },
        updatedAt: now,
      });
      return { result: `Accepted contract "${slug}" — now in-progress` };
    },
    { mutate: true, sections: ["contracts"] }
  );
}

async function executeContractComplete(
  workspace: string,
  params: { slug: string; outputSlug?: string; message?: string }
): Promise<{ result: string; isError?: boolean }> {
  const { slug, outputSlug, message } = params;
  return withWorkspaceStore(
    workspace,
    async (store) => {
      const rec = await store.contracts.get(slug);
      if (!rec) {
        return { result: `Contract "${slug}" not found`, isError: true };
      }

      const now = new Date().toISOString();
      await store.contracts.upsert({
        ...rec,
        frontmatter: {
          ...rec.frontmatter,
          status: "completed" as ContractStatus,
          completedAt: now,
          ...(outputSlug ? { outputSlug } : {}),
          ...(message ? { completionMessage: message } : {}),
        },
        updatedAt: now,
      });
      return { result: `Completed contract "${slug}"` };
    },
    { mutate: true, sections: ["contracts"] }
  );
}

async function executeReputationQuery(
  workspace: string,
  slug: string
): Promise<{ result: string; isError?: boolean }> {
  const rec = await withWorkspaceStore(
    workspace,
    (store) => store.reputation.get(slug),
    { sections: ["reputation"] }
  );
  if (!rec) {
    return { result: `Reputation profile "${slug}" not found`, isError: true };
  }

  return {
    result: JSON.stringify(
      {
        agentDid: rec.frontmatter.agentDid,
        agentName: rec.frontmatter.agentName,
        dimensions: rec.frontmatter.dimensions,
        lastUpdated: rec.frontmatter.lastUpdated,
      },
      null,
      2
    ),
  };
}
