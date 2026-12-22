import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { AWP_VERSION, CDP_VERSION } from "@agent-workspace/core";
import type { ProjectFrontmatter } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import { assertSlug, getWorkspaceRoot, getAgentDid } from "@agent-workspace/utils";
import { invalidInput } from "./input-guard.js";

/**
 * Register project-related tools: create, list, status.
 * All persistence flows through `@agent-workspace/store`.
 */
export function registerProjectTools(server: McpServer): void {
  // --- Tool: awp_project_create ---
  server.registerTool(
    "awp_project_create",
    {
      title: "Create Project",
      description:
        "Create a new coordination project with member roles and optional reputation gates.",
      inputSchema: {
        slug: z.string().describe("Project slug (e.g., 'q3-product-launch')"),
        title: z.string().optional().describe("Project title"),
        deadline: z.string().optional().describe("Deadline (ISO 8601 or YYYY-MM-DD)"),
        tags: z.array(z.string()).optional().describe("Classification tags"),
      },
    },
    async ({ slug, title, deadline, tags }) => {
      const invalid = invalidInput(() => assertSlug(slug, "project slug"));
      if (invalid) return invalid;
      const root = getWorkspaceRoot();
      const did = await getAgentDid(root);
      const now = new Date().toISOString();
      const projectTitle =
        title ||
        slug
          .split("-")
          .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          if (await store.projects.get(slug)) {
            return { error: `Project "${slug}" already exists.` };
          }

          const frontmatter: ProjectFrontmatter = {
            awp: AWP_VERSION,
            cdp: CDP_VERSION,
            type: "project",
            id: `project:${slug}`,
            title: projectTitle,
            status: "active",
            owner: did,
            created: now,
            members: [{ did, role: "lead", slug: "self" }],
            taskCount: 0,
            completedCount: 0,
            ...(deadline ? { deadline } : {}),
            ...(tags?.length ? { tags } : {}),
          };

          await store.projects.upsert({
            slug,
            frontmatter,
            body: `\n# ${projectTitle}\n\n`,
            updatedAt: now,
          });
          return { created: true };
        },
        { mutate: true, sections: ["projects"] }
      );

      if ("error" in outcome && outcome.error) {
        return {
          content: [{ type: "text" as const, text: outcome.error }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text" as const, text: `Created projects/${slug}.md (status: active)` }],
      };
    }
  );

  // --- Tool: awp_project_list ---
  server.registerTool(
    "awp_project_list",
    {
      title: "List Projects",
      description: "List all projects in the workspace with status and task progress.",
      inputSchema: {
        status: z
          .string()
          .optional()
          .describe("Filter by status (draft, active, paused, completed, archived)"),
      },
    },
    async ({ status: statusFilter }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) =>
          store.projects.list(
            statusFilter ? { status: statusFilter as ProjectFrontmatter["status"] } : undefined
          ),
        { sections: ["projects"] }
      );

      const projects = records.map((rec) => ({
        slug: rec.slug,
        title: rec.frontmatter.title,
        status: rec.frontmatter.status,
        taskCount: rec.frontmatter.taskCount || 0,
        completedCount: rec.frontmatter.completedCount || 0,
        deadline: rec.frontmatter.deadline,
        owner: rec.frontmatter.owner,
        memberCount: rec.frontmatter.members?.length || 0,
      }));

      return {
        content: [{ type: "text" as const, text: JSON.stringify({ projects }, null, 2) }],
      };
    }
  );

  // --- Tool: awp_project_status ---
  server.registerTool(
    "awp_project_status",
    {
      title: "Project Status",
      description: "Get detailed project status including members, tasks, and progress.",
      inputSchema: {
        slug: z.string().describe("Project slug"),
      },
    },
    async ({ slug }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const project = await store.projects.get(slug);
          if (!project) return null;
          const taskRecords = await store.tasks.list(slug);
          return {
            frontmatter: project.frontmatter,
            body: project.body.trim(),
            tasks: taskRecords.map((t) => ({
              slug: t.taskSlug,
              title: t.frontmatter.title,
              status: t.frontmatter.status,
              assigneeSlug: t.frontmatter.assigneeSlug,
              priority: t.frontmatter.priority,
              deadline: t.frontmatter.deadline,
              blockedBy: t.frontmatter.blockedBy || [],
            })),
          };
        },
        { sections: ["projects", "tasks"] }
      );

      if (!outcome) {
        return {
          content: [{ type: "text" as const, text: `Project "${slug}" not found.` }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text" as const, text: JSON.stringify(outcome, null, 2) }],
      };
    }
  );
}
