import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { AWP_VERSION, CDP_VERSION } from "@agent-workspace/core";
import type { SwarmFrontmatter, SwarmRole } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import {
  assertSlug,
  getWorkspaceRoot,
  findCandidatesForRole,
  autoRecruitSwarm,
  getSwarmStaffingSummary,
} from "@agent-workspace/utils";
import { invalidInput } from "./input-guard.js";

/**
 * Register swarm-related tools backed by `@agent-workspace/store`.
 */
export function registerSwarmTools(server: McpServer): void {
  // --- Tool: awp_swarm_create ---
  server.registerTool(
    "awp_swarm_create",
    {
      title: "Create Swarm",
      description: "Create a new multi-agent swarm for coordination.",
      inputSchema: {
        slug: z.string().describe("Swarm slug (e.g., 'q3-launch-team')"),
        name: z.string().optional().describe("Swarm name"),
        goal: z.string().describe("Swarm goal/objective"),
        projectId: z.string().optional().describe("Optional linked project ID"),
        orgId: z
          .string()
          .optional()
          .describe("Owning OGP organization ID (org:<slug>) — preferred over legacy governance"),
        humanLead: z
          .string()
          .optional()
          .describe("Deprecated: Human lead user ID (prefer OGP orgId + OrgEscalation)"),
        vetoPower: z
          .boolean()
          .optional()
          .describe("Deprecated: Human veto power (prefer OGP orgId + OrgEscalation)"),
      },
    },
    async ({ slug, name, goal, projectId, orgId, humanLead, vetoPower }) => {
      const invalid = invalidInput(() => assertSlug(slug, "swarm slug"));
      if (invalid) return invalid;
      const root = getWorkspaceRoot();
      const now = new Date().toISOString();
      const swarmName =
        name ||
        slug
          .split("-")
          .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          if (await store.swarms.get(slug)) {
            return { error: `Swarm "${slug}" already exists.` };
          }

          const frontmatter: SwarmFrontmatter = {
            awp: AWP_VERSION,
            cdp: CDP_VERSION,
            type: "swarm",
            id: `swarm:${slug}`,
            name: swarmName,
            goal,
            status: "recruiting",
            created: now,
            roles: [],
            ...(projectId ? { projectId } : {}),
            ...(orgId ? { orgId } : {}),
            ...(humanLead || vetoPower !== undefined
              ? {
                  governance: {
                    ...(humanLead ? { humanLead } : {}),
                    ...(vetoPower !== undefined ? { vetoPower } : {}),
                  },
                }
              : {}),
          };

          await store.swarms.upsert({
            slug,
            frontmatter,
            body: `\n# ${swarmName}\n\n${goal}\n`,
            updatedAt: now,
          });
          return { created: true };
        },
        { mutate: true, sections: ["swarms"] }
      );

      if ("error" in outcome && outcome.error) {
        return {
          content: [{ type: "text" as const, text: outcome.error }],
          isError: true,
        };
      }

      return {
        content: [
          { type: "text" as const, text: `Created swarms/${slug}.md (status: recruiting)` },
        ],
      };
    }
  );

  // --- Tool: awp_swarm_list ---
  server.registerTool(
    "awp_swarm_list",
    {
      title: "List Swarms",
      description: "List all swarms with optional status filter.",
      inputSchema: {
        status: z
          .string()
          .optional()
          .describe("Filter by status (recruiting, active, completed, disbanded)"),
      },
    },
    async ({ status: statusFilter }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) =>
          store.swarms.list(
            statusFilter ? { status: statusFilter as SwarmFrontmatter["status"] } : undefined
          ),
        { sections: ["swarms"] }
      );

      const swarms = records.map((rec) => {
        let filled = 0;
        let total = 0;
        for (const role of rec.frontmatter.roles || []) {
          filled += role.assigned?.length || 0;
          total += role.count || 0;
        }
        return {
          slug: rec.slug,
          name: rec.frontmatter.name,
          goal: rec.frontmatter.goal,
          status: rec.frontmatter.status,
          staffing: { filled, total },
          projectId: rec.frontmatter.projectId,
        };
      });

      return {
        content: [{ type: "text" as const, text: JSON.stringify({ swarms }, null, 2) }],
      };
    }
  );

  // --- Tool: awp_swarm_show ---
  server.registerTool(
    "awp_swarm_show",
    {
      title: "Show Swarm",
      description: "Show swarm details including roles and staffing.",
      inputSchema: {
        slug: z.string().describe("Swarm slug"),
      },
    },
    async ({ slug }) => {
      const root = getWorkspaceRoot();
      const record = await withWorkspaceStore(
        root,
        (store) => store.swarms.get(slug),
        { sections: ["swarms"] }
      );

      if (!record) {
        return {
          content: [{ type: "text" as const, text: `Swarm "${slug}" not found.` }],
          isError: true,
        };
      }

      let filled = 0;
      let total = 0;
      const rolesSummary = (record.frontmatter.roles || []).map((role) => {
        const roleFilled = role.assigned?.length || 0;
        filled += roleFilled;
        total += role.count || 0;
        return {
          name: role.name,
          count: role.count,
          assigned: role.assigned,
          assignedSlugs: role.assignedSlugs,
          minReputation: role.minReputation,
          filled: roleFilled,
        };
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                frontmatter: record.frontmatter,
                body: record.body.trim(),
                staffing: { filled, total },
                roles: rolesSummary,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // --- Tool: awp_swarm_recruit ---
  server.registerTool(
    "awp_swarm_recruit",
    {
      title: "Recruit for Swarm",
      description:
        "Find candidates for unfilled swarm roles. Use auto=true to automatically assign best candidates.",
      inputSchema: {
        slug: z.string().describe("Swarm slug"),
        auto: z.boolean().optional().describe("Auto-assign qualified candidates"),
      },
    },
    async ({ slug, auto }) => {
      const root = getWorkspaceRoot();
      const now = new Date();

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const swarm = await store.swarms.get(slug);
          if (!swarm) return { error: `Swarm "${slug}" not found.` };

          const roles = swarm.frontmatter.roles || [];
          if (roles.length === 0) {
            return { text: "Swarm has no roles defined." };
          }

          const profiles = (await store.reputation.list()).map((r) => r.frontmatter);

          if (auto) {
            const fm: SwarmFrontmatter = {
              ...swarm.frontmatter,
              roles: roles.map((r) => ({
                ...r,
                assigned: [...r.assigned],
                ...(r.assignedSlugs ? { assignedSlugs: [...r.assignedSlugs] } : {}),
              })),
            };
            const results = autoRecruitSwarm(fm, profiles, now);

            let anyAssigned = false;
            for (const result of results) {
              if (result.assigned.length > 0) {
                anyAssigned = true;
                const role = fm.roles.find((r) => r.name === result.role);
                if (role) {
                  role.assigned.push(...result.assigned);
                  if (!role.assignedSlugs) role.assignedSlugs = [];
                  role.assignedSlugs.push(...result.assignedSlugs);
                }
              }
            }

            if (anyAssigned) {
              const summary = getSwarmStaffingSummary(fm);
              if (summary.needed === 0 && fm.status === "recruiting") {
                fm.status = "active";
              }
              await store.swarms.upsert({
                ...swarm,
                frontmatter: fm,
                updatedAt: now.toISOString(),
              });
            }

            return {
              text: JSON.stringify(
                { recruited: anyAssigned, results, newStatus: fm.status },
                null,
                2
              ),
            };
          }

          const candidatesByRole = roles.map((role) => ({
            role: role.name,
            count: role.count,
            filled: role.assigned?.length || 0,
            candidates: findCandidatesForRole(role, profiles, now).map((c) => ({
              slug: c.slug,
              did: c.did,
              name: c.name,
              scores: c.scores,
              qualifies: c.qualifies,
              gaps: c.gaps,
            })),
          }));

          return { text: JSON.stringify({ roles: candidatesByRole }, null, 2) };
        },
        { mutate: Boolean(auto), sections: ["swarms", "reputation"] }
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

  // --- Tool: awp_swarm_assign ---
  server.registerTool(
    "awp_swarm_assign",
    {
      title: "Assign Agent to Swarm Role",
      description: "Manually assign an agent to a swarm role.",
      inputSchema: {
        slug: z.string().describe("Swarm slug"),
        role: z.string().describe("Role name"),
        agentDid: z.string().describe("Agent DID to assign"),
        agentSlug: z.string().describe("Agent reputation profile slug"),
      },
    },
    async ({ slug, role: roleName, agentDid, agentSlug }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const swarm = await store.swarms.get(slug);
          if (!swarm) return { error: `Swarm "${slug}" not found.` };

          const fm: SwarmFrontmatter = {
            ...swarm.frontmatter,
            roles: (swarm.frontmatter.roles || []).map((r) => ({
              ...r,
              assigned: [...r.assigned],
              ...(r.assignedSlugs ? { assignedSlugs: [...r.assignedSlugs] } : {}),
            })),
          };
          const role = fm.roles.find((r) => r.name === roleName);
          if (!role) return { error: `Role "${roleName}" not found in swarm.` };
          if (role.assigned.includes(agentDid)) {
            return { error: "Agent already assigned to role." };
          }
          if (role.assigned.length >= role.count) {
            return { error: `Role "${roleName}" is already fully staffed.` };
          }

          role.assigned.push(agentDid);
          if (!role.assignedSlugs) role.assignedSlugs = [];
          role.assignedSlugs.push(agentSlug);

          const summary = getSwarmStaffingSummary(fm);
          if (summary.needed === 0 && fm.status === "recruiting") {
            fm.status = "active";
          }

          await store.swarms.upsert({
            ...swarm,
            frontmatter: fm,
            updatedAt: new Date().toISOString(),
          });

          return {
            text: `Assigned ${agentSlug} to role "${roleName}" in swarm "${slug}". Status: ${fm.status}`,
          };
        },
        { mutate: true, sections: ["swarms"] }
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

  // --- Tool: awp_swarm_update ---
  server.registerTool(
    "awp_swarm_update",
    {
      title: "Update Swarm",
      description: "Update swarm status.",
      inputSchema: {
        slug: z.string().describe("Swarm slug"),
        status: z
          .string()
          .optional()
          .describe("New status (recruiting, active, completed, disbanded)"),
      },
    },
    async ({ slug, status: newStatus }) => {
      const root = getWorkspaceRoot();
      const validStatuses = ["recruiting", "active", "completed", "disbanded"];
      if (newStatus && !validStatuses.includes(newStatus)) {
        return {
          content: [{ type: "text" as const, text: `Invalid status. Use: ${validStatuses.join(", ")}` }],
          isError: true,
        };
      }

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const swarm = await store.swarms.get(slug);
          if (!swarm) return { error: `Swarm "${slug}" not found.` };
          if (!newStatus) return { text: "No changes specified." };

          await store.swarms.upsert({
            ...swarm,
            frontmatter: {
              ...swarm.frontmatter,
              status: newStatus as SwarmFrontmatter["status"],
            },
            updatedAt: new Date().toISOString(),
          });
          return { text: `Updated swarm "${slug}": status → ${newStatus}` };
        },
        { mutate: Boolean(newStatus), sections: ["swarms"] }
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

  // --- Tool: awp_swarm_role_add ---
  server.registerTool(
    "awp_swarm_role_add",
    {
      title: "Add Role to Swarm",
      description: "Add a new role to a swarm with optional reputation requirements.",
      inputSchema: {
        slug: z.string().describe("Swarm slug"),
        roleName: z.string().describe("Role name (e.g., 'researcher')"),
        count: z.number().optional().describe("Number of agents needed (default: 1)"),
        minReputation: z
          .record(z.string(), z.number())
          .optional()
          .describe("Map of dimension/domain to minimum score"),
      },
    },
    async ({ slug, roleName, count, minReputation }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const swarm = await store.swarms.get(slug);
          if (!swarm) return { error: `Swarm "${slug}" not found.` };

          const roles = [...(swarm.frontmatter.roles || [])];
          if (roles.some((r) => r.name === roleName)) {
            return { error: `Role "${roleName}" already exists in swarm.` };
          }

          const newRole: SwarmRole = {
            name: roleName,
            count: count || 1,
            assigned: [],
            ...(minReputation && Object.keys(minReputation).length > 0 ? { minReputation } : {}),
          };
          roles.push(newRole);

          await store.swarms.upsert({
            ...swarm,
            frontmatter: { ...swarm.frontmatter, roles },
            updatedAt: new Date().toISOString(),
          });
          return {
            text: `Added role "${roleName}" (count: ${newRole.count}) to swarm "${slug}"`,
          };
        },
        { mutate: true, sections: ["swarms"] }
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
}
