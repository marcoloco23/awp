import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { AWP_VERSION, RDP_VERSION, REPUTATION_DIR } from "@agent-workspace/core";
import {
  listUnloadableFiles,
  UnreadableFileError,
  withWorkspaceStore,
  type ContractStatus,
} from "@agent-workspace/store";
import { assertSlug, getWorkspaceRoot, getAgentDid } from "@agent-workspace/utils";
import { invalidInput } from "./input-guard.js";

/**
 * Register contract-related tools: create, evaluate, list.
 * All persistence flows through `@agent-workspace/store`.
 */
export function registerContractTools(server: McpServer): void {
  // --- Tool: awp_contract_create ---
  server.registerTool(
    "awp_contract_create",
    {
      title: "Create Delegation Contract",
      description:
        "Create a new delegation contract between agents with task definition and evaluation criteria.",
      inputSchema: {
        slug: z.string().describe("Contract slug"),
        delegate: z.string().describe("Delegate agent DID"),
        delegateSlug: z.string().describe("Delegate reputation profile slug"),
        description: z.string().describe("Task description"),
        deadline: z.string().optional().describe("Deadline (ISO 8601)"),
        outputFormat: z.string().optional().describe("Expected output type"),
        outputSlug: z.string().optional().describe("Expected output artifact slug"),
        criteria: z
          .record(z.string(), z.number())
          .optional()
          .describe(
            "Evaluation criteria weights (default: completeness:0.3, accuracy:0.4, clarity:0.2, timeliness:0.1)"
          ),
      },
    },
    async ({
      slug,
      delegate,
      delegateSlug,
      description,
      deadline,
      outputFormat,
      outputSlug,
      criteria,
    }) => {
      const root = getWorkspaceRoot();
      const delegatorDid = await getAgentDid(root);
      const now = new Date().toISOString();

      const evalCriteria = criteria || {
        completeness: 0.3,
        accuracy: 0.4,
        clarity: 0.2,
        timeliness: 0.1,
      };

      const task: {
        description: string;
        outputFormat?: string;
        outputSlug?: string;
      } = { description };
      if (outputFormat) task.outputFormat = outputFormat;
      if (outputSlug) task.outputSlug = outputSlug;

      const body = `\n# ${slug} — Delegation Contract\n\nDelegated to ${delegateSlug}: ${description}\n\n## Status\nActive — awaiting completion.\n`;

      const invalid = await withWorkspaceStore(
        root,
        async (store) => {
          if (!(await store.contracts.get(slug))) {
            // New names must be schema slugs; existing (legacy) names stay writable.
            const invalidSlug = invalidInput(() => {
              assertSlug(slug, "contract slug");
              assertSlug(delegateSlug, "delegate slug");
            });
            if (invalidSlug) return invalidSlug;
          }
          await store.contracts.upsert({
            slug,
            frontmatter: {
              awp: AWP_VERSION,
              rdp: RDP_VERSION,
              type: "delegation-contract",
              id: `contract:${slug}`,
              status: "active",
              delegator: delegatorDid,
              delegate,
              delegateSlug,
              created: now,
              ...(deadline ? { deadline } : {}),
              task,
              evaluation: { criteria: evalCriteria, result: null },
            },
            body,
            updatedAt: now,
          });
          return null;
        },
        { mutate: true, sections: ["contracts"] }
      );
      if (invalid) return invalid;

      return {
        content: [
          {
            type: "text" as const,
            text: `Created contracts/${slug}.md (status: active)`,
          },
        ],
      };
    }
  );

  // --- Tool: awp_contract_evaluate ---
  server.registerTool(
    "awp_contract_evaluate",
    {
      title: "Evaluate Delegation Contract",
      description:
        "Evaluate a completed contract with scores for each criterion. Generates reputation signals for the delegate automatically.",
      inputSchema: {
        slug: z.string().describe("Contract slug"),
        scores: z
          .record(z.string(), z.number().min(0).max(1))
          .describe("Map of criterion name to score (0.0-1.0)"),
      },
    },
    async ({ slug, scores }) => {
      const root = getWorkspaceRoot();
      const evaluatorDid = await getAgentDid(root);
      const now = new Date();
      const timestamp = now.toISOString();

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const contract = await store.contracts.get(slug);
          if (!contract) {
            return { error: `Contract "${slug}" not found.` };
          }
          if (contract.frontmatter.status === "evaluated") {
            return { error: "Contract has already been evaluated." };
          }

          const criteria = contract.frontmatter.evaluation.criteria;
          let weightedScore = 0;
          for (const [name, weight] of Object.entries(criteria)) {
            if (scores[name] === undefined) {
              return { error: `Missing score for criterion: ${name}` };
            }
            weightedScore += weight * scores[name];
          }
          weightedScore = Math.round(weightedScore * 1000) / 1000;

          // A delegate profile that exists but cannot be read must not be mistaken for a
          // missing one: stop before the contract is marked evaluated and the signal is lost.
          // Names that differ only in case are one file on a case-insensitive file system.
          // They are compared without case on every file system, as the store's case-collision
          // rule does: the result does not depend on where the workspace lives, and a workspace
          // copied or synced to a case-insensitive one cannot lose the signal there. On a
          // case-sensitive file system this refuses also for a different file of that name,
          // until it is fixed or renamed.
          const profilePath = `${REPUTATION_DIR}/${contract.frontmatter.delegateSlug}.md`;
          const unreadable = (await listUnloadableFiles(root, ["reputation"])).find(
            (file) => file.path.toLowerCase() === profilePath.toLowerCase()
          );
          if (unreadable) {
            return { error: new UnreadableFileError(unreadable.path, unreadable.reason).message };
          }

          const updatedContract = {
            ...contract,
            frontmatter: {
              ...contract.frontmatter,
              status: "evaluated" as ContractStatus,
              evaluation: {
                ...contract.frontmatter.evaluation,
                result: scores,
              },
            },
            updatedAt: timestamp,
          };
          await store.contracts.upsert(updatedContract);

          const delegateSlug = contract.frontmatter.delegateSlug;
          let repUpdated = false;
          const existingProfile = await store.reputation.get(delegateSlug);
          if (existingProfile) {
            await store.reputation.addSignal(
              delegateSlug,
              {
                source: evaluatorDid,
                dimension: "reliability",
                score: weightedScore,
                timestamp,
                evidence: contract.frontmatter.id,
                message: `Contract evaluation: ${contract.frontmatter.task.description}`,
              },
              { now }
            );
            repUpdated = true;
          }

          return {
            text: [
              `Evaluated contracts/${slug}.md — weighted score: ${weightedScore}`,
              repUpdated
                ? `Updated reputation/${delegateSlug}.md with reliability signal`
                : `Note: No reputation profile for ${delegateSlug} — signal not recorded`,
            ].join("\n"),
          };
        },
        { mutate: true, sections: ["contracts", "reputation"] }
      );

      if ("error" in outcome && outcome.error) {
        return {
          content: [{ type: "text" as const, text: outcome.error }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text" as const, text: outcome.text! }],
      };
    }
  );

  // --- Tool: awp_contract_list ---
  server.registerTool(
    "awp_contract_list",
    {
      title: "List Delegation Contracts",
      description: "List all delegation contracts with optional status filter",
      inputSchema: {
        status: z
          .string()
          .optional()
          .describe("Filter by status (active, completed, evaluated, cancelled)"),
      },
    },
    async ({ status: statusFilter }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) =>
          store.contracts.list(
            statusFilter ? { status: statusFilter as ContractStatus } : undefined
          ),
        { sections: ["contracts"] }
      );

      if (records.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: statusFilter
                ? `No contracts with status: ${statusFilter}`
                : "No contracts found.",
            },
          ],
        };
      }

      const contracts = records.map((rec) => ({
        slug: rec.slug,
        status: rec.frontmatter.status || "unknown",
        delegate: rec.frontmatter.delegate || "unknown",
        delegateSlug: rec.frontmatter.delegateSlug || "unknown",
        created: rec.frontmatter.created || "unknown",
        deadline: rec.frontmatter.deadline,
      }));

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(contracts, null, 2),
          },
        ],
      };
    }
  );
}
