import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { AWP_VERSION, CDP_VERSION } from "@agent-workspace/core";
import type { TaskFrontmatter } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import {
  assertSlug,
  getWorkspaceRoot,
  getAgentDid,
  analyzeGraph,
  getTaskSlug,
  type TaskNode,
} from "@agent-workspace/utils";
import { invalidInput } from "./input-guard.js";

/**
 * Register task-related tools: create, update, list, graph.
 * All persistence flows through `@agent-workspace/store`.
 */
export function registerTaskTools(server: McpServer): void {
  // --- Tool: awp_task_create ---
  server.registerTool(
    "awp_task_create",
    {
      title: "Create Task",
      description: "Create a new task within a project.",
      inputSchema: {
        projectSlug: z.string().describe("Project slug"),
        taskSlug: z.string().describe("Task slug"),
        title: z.string().optional().describe("Task title"),
        assignee: z.string().optional().describe("Assignee agent DID"),
        assigneeSlug: z.string().optional().describe("Assignee reputation profile slug"),
        priority: z.string().optional().describe("Priority (low, medium, high, critical)"),
        deadline: z.string().optional().describe("Deadline (ISO 8601 or YYYY-MM-DD)"),
        blockedBy: z.array(z.string()).optional().describe("Task IDs that block this task"),
        outputArtifact: z.string().optional().describe("Output artifact slug"),
        contractSlug: z.string().optional().describe("Associated contract slug"),
        tags: z.array(z.string()).optional().describe("Tags"),
      },
    },
    async ({
      projectSlug,
      taskSlug,
      title,
      assignee,
      assigneeSlug,
      priority,
      deadline,
      blockedBy,
      outputArtifact,
      contractSlug,
      tags,
    }) => {
      // The project must already exist (and may carry a legacy name); only the new task name is checked.
      const invalid = invalidInput(() => assertSlug(taskSlug, "task slug"));
      if (invalid) return invalid;
      const root = getWorkspaceRoot();
      const did = await getAgentDid(root);
      const now = new Date().toISOString();
      const taskTitle =
        title ||
        taskSlug
          .split("-")
          .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const project = await store.projects.get(projectSlug);
          if (!project) {
            return { error: `Project "${projectSlug}" not found.` };
          }
          if (await store.tasks.get(projectSlug, taskSlug)) {
            return { error: `Task "${taskSlug}" already exists in project "${projectSlug}".` };
          }

          const frontmatter: TaskFrontmatter = {
            awp: AWP_VERSION,
            cdp: CDP_VERSION,
            type: "task",
            id: `task:${projectSlug}/${taskSlug}`,
            projectId: `project:${projectSlug}`,
            title: taskTitle,
            status: "pending",
            priority: (priority || "medium") as TaskFrontmatter["priority"],
            created: now,
            blockedBy: blockedBy || [],
            blocks: [],
            lastModified: now,
            modifiedBy: did,
            ...(assignee ? { assignee } : {}),
            ...(assigneeSlug ? { assigneeSlug } : {}),
            ...(deadline ? { deadline } : {}),
            ...(outputArtifact ? { outputArtifact } : {}),
            ...(contractSlug ? { contractSlug } : {}),
            ...(tags?.length ? { tags } : {}),
          };

          await store.tasks.upsert({
            projectSlug,
            taskSlug,
            frontmatter,
            body: `\n# ${taskTitle}\n\n`,
            updatedAt: now,
          });

          await store.projects.upsert({
            ...project,
            frontmatter: {
              ...project.frontmatter,
              taskCount: (project.frontmatter.taskCount || 0) + 1,
            },
            updatedAt: now,
          });

          return { created: true };
        },
        { mutate: true, sections: ["projects", "tasks"] }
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
            text: `Created task "${taskSlug}" in project "${projectSlug}" (status: pending)`,
          },
        ],
      };
    }
  );

  // --- Tool: awp_task_update ---
  server.registerTool(
    "awp_task_update",
    {
      title: "Update Task",
      description: "Update a task's status, assignee, or other fields.",
      inputSchema: {
        projectSlug: z.string().describe("Project slug"),
        taskSlug: z.string().describe("Task slug"),
        status: z
          .string()
          .optional()
          .describe("New status (pending, in-progress, blocked, review, completed, cancelled)"),
        assignee: z.string().optional().describe("New assignee DID"),
        assigneeSlug: z.string().optional().describe("New assignee reputation slug"),
      },
    },
    async ({ projectSlug, taskSlug, status: newStatus, assignee, assigneeSlug }) => {
      const root = getWorkspaceRoot();
      const did = await getAgentDid(root);
      const now = new Date().toISOString();

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const task = await store.tasks.get(projectSlug, taskSlug);
          if (!task) {
            return { error: `Task "${taskSlug}" not found in project "${projectSlug}".` };
          }

          const fm: TaskFrontmatter = { ...task.frontmatter };
          const changes: string[] = [];

          if (newStatus) {
            fm.status = newStatus as TaskFrontmatter["status"];
            changes.push(`status → ${newStatus}`);
          }
          if (assignee) {
            fm.assignee = assignee;
            changes.push(`assignee → ${assignee}`);
          }
          if (assigneeSlug) {
            fm.assigneeSlug = assigneeSlug;
            changes.push(`assigneeSlug → ${assigneeSlug}`);
          }
          fm.lastModified = now;
          fm.modifiedBy = did;

          await store.tasks.upsert({
            ...task,
            frontmatter: fm,
            updatedAt: now,
          });

          if (newStatus) {
            const project = await store.projects.get(projectSlug);
            if (project) {
              const allTasks = await store.tasks.list(projectSlug);
              const completedCount = allTasks.filter(
                (t) => t.frontmatter.status === "completed"
              ).length;
              await store.projects.upsert({
                ...project,
                frontmatter: {
                  ...project.frontmatter,
                  taskCount: allTasks.length,
                  completedCount,
                },
                updatedAt: now,
              });
            }
          }

          return { changes };
        },
        { mutate: true, sections: ["projects", "tasks"] }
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
            text: `Updated task "${taskSlug}": ${outcome.changes!.join(", ")}`,
          },
        ],
      };
    }
  );

  // --- Tool: awp_task_list ---
  server.registerTool(
    "awp_task_list",
    {
      title: "List Tasks",
      description: "List all tasks for a project with optional status and assignee filters.",
      inputSchema: {
        projectSlug: z.string().describe("Project slug"),
        status: z.string().optional().describe("Filter by status"),
        assigneeSlug: z.string().optional().describe("Filter by assignee slug"),
      },
    },
    async ({ projectSlug, status: statusFilter, assigneeSlug }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) =>
          store.tasks.list(projectSlug, {
            ...(statusFilter ? { status: statusFilter as TaskFrontmatter["status"] } : {}),
            ...(assigneeSlug ? { assigneeSlug } : {}),
          }),
        { sections: ["tasks"] }
      );

      const tasks = records.map((t) => ({
        slug: t.taskSlug,
        title: t.frontmatter.title,
        status: t.frontmatter.status,
        assigneeSlug: t.frontmatter.assigneeSlug,
        priority: t.frontmatter.priority,
        deadline: t.frontmatter.deadline,
        blockedBy: t.frontmatter.blockedBy || [],
        blocks: t.frontmatter.blocks || [],
      }));

      return {
        content: [{ type: "text" as const, text: JSON.stringify({ tasks }, null, 2) }],
      };
    }
  );

  // --- Tool: awp_task_graph ---
  server.registerTool(
    "awp_task_graph",
    {
      title: "Analyze Task Dependencies",
      description:
        "Analyze task dependency graph: topological order, cycles, critical path (every task of the longest chain, in order), blocked tasks, and blockedBy entries that name no task of the project",
      inputSchema: {
        projectSlug: z.string().describe("Project slug"),
      },
    },
    async ({ projectSlug }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) => store.tasks.list(projectSlug),
        { sections: ["tasks"] }
      );

      if (records.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  error: `No tasks found for project "${projectSlug}"`,
                  isValid: true,
                  sorted: [],
                  cycles: [],
                  criticalPath: [],
                  blocked: {},
                  unresolved: [],
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const taskNodes: TaskNode[] = records.map((t) => ({
        id: t.frontmatter.id,
        blockedBy: t.frontmatter.blockedBy || [],
        blocks: t.frontmatter.blocks || [],
        status: t.frontmatter.status,
      }));

      const analysis = analyzeGraph(taskNodes);

      const result = {
        projectSlug,
        taskCount: taskNodes.length,
        isValid: analysis.isValid,
        sorted: analysis.sorted?.map((id) => ({
          id,
          slug: getTaskSlug(id),
        })),
        cycles: analysis.cycles.map((cycle) => cycle.map((id) => getTaskSlug(id))),
        criticalPath: analysis.criticalPath.map((id) => ({
          id,
          slug: getTaskSlug(id),
        })),
        blocked: Object.fromEntries(
          Array.from(analysis.blocked.entries()).map(([taskId, blockers]) => [
            getTaskSlug(taskId),
            blockers.map((b) => getTaskSlug(b)),
          ])
        ),
        unresolved: analysis.unresolved.map((u) => ({
          task: getTaskSlug(u.taskId),
          dependency: u.dependency,
          reason: u.reason,
        })),
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}
