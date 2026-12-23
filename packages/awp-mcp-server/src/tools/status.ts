import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MEMORY_DIR, SCAFFOLD_FILES } from "@agent-workspace/core";
import {
  describeUnloadableFiles,
  listUnloadableFiles,
  withWorkspaceStore,
} from "@agent-workspace/store";
import { getWorkspaceRoot } from "@agent-workspace/utils";

/**
 * Register status-related tools: workspace_status.
 * Backed by `@agent-workspace/store`.
 */
export function registerStatusTools(server: McpServer): void {
  server.registerTool(
    "awp_workspace_status",
    {
      title: "Workspace Status",
      description:
        "Get AWP workspace health status — manifest, files, projects, tasks, reputation, contracts, artifacts, memory, health warnings",
      inputSchema: {},
    },
    async () => {
      const root = getWorkspaceRoot();
      const status = await withWorkspaceStore(
        root,
        async (store) => {
          const out: Record<string, unknown> = { root };

          const manifest = await store.getManifest();
          if (manifest) {
            out.manifest = manifest;
          } else {
            out.manifest = null;
            out.error = "No .awp/workspace.json found";
          }

          const fileChecks = [
            "IDENTITY.md",
            "SOUL.md",
            "AGENTS.md",
            "USER.md",
            "TOOLS.md",
            "HEARTBEAT.md",
            "MEMORY.md",
          ];
          const allDocs = await store.documents.list();
          const docKeys = new Set(allDocs.map((d) => d.key));
          const filesStatus: Record<string, boolean> = {};
          for (const f of fileChecks) {
            filesStatus[f] = docKeys.has(f);
          }
          out.files = filesStatus;

          const memFiles = allDocs
            .filter((d) => d.key.startsWith(`${MEMORY_DIR}/`))
            .map((d) => d.key.slice(`${MEMORY_DIR}/`.length))
            .sort();
          out.memory = {
            logCount: memFiles.length,
            latest: memFiles.length > 0 ? memFiles[memFiles.length - 1] : null,
          };

          const artifacts = await store.artifacts.list();
          out.artifacts = { count: artifacts.length };

          const reputations = await store.reputation.list();
          out.reputation = { count: reputations.length };

          const contracts = await store.contracts.list();
          out.contracts = { count: contracts.length };

          const projects = await store.projects.list();
          const projectsSummary: Record<string, unknown>[] = [];
          let totalTasks = 0;
          let activeTasks = 0;

          for (const proj of projects) {
            const projInfo: Record<string, unknown> = {
              slug: proj.slug,
              title: proj.frontmatter.title,
              status: proj.frontmatter.status,
              taskCount: proj.frontmatter.taskCount || 0,
              completedCount: proj.frontmatter.completedCount || 0,
            };
            if (proj.frontmatter.deadline) projInfo.deadline = proj.frontmatter.deadline;
            projectsSummary.push(projInfo);
            totalTasks += proj.frontmatter.taskCount || 0;

            const tasks = await store.tasks.list(proj.slug);
            for (const task of tasks) {
              if (
                task.frontmatter.status === "in-progress" ||
                task.frontmatter.status === "blocked" ||
                task.frontmatter.status === "review"
              ) {
                activeTasks += 1;
              }
            }
          }

          out.projects = {
            count: projectsSummary.length,
            totalTasks,
            activeTasks,
            list: projectsSummary,
          };

          const warnings: string[] = [];
          const now = new Date();
          const MS_PER_DAY = 24 * 60 * 60 * 1000;

          if (!filesStatus["IDENTITY.md"]) warnings.push("IDENTITY.md missing");
          if (!filesStatus["SOUL.md"]) warnings.push("SOUL.md missing");
          // The optional files `awp init` creates: a note, which does not affect `ok`
          const notes: string[] = [];
          const missingOptional = SCAFFOLD_FILES.filter((f) => !filesStatus[f]);
          if (missingOptional.length > 0) {
            notes.push(`Optional files not present: ${missingOptional.join(", ")}`);
          }

          for (const contract of contracts) {
            if (
              contract.frontmatter.deadline &&
              (contract.frontmatter.status === "active" || contract.frontmatter.status === "draft")
            ) {
              if (new Date(contract.frontmatter.deadline) < now) {
                warnings.push(`Contract "${contract.slug}" is past deadline`);
              }
            }
          }

          for (const rep of reputations) {
            if (rep.frontmatter.lastUpdated) {
              const daysSince = Math.floor(
                (now.getTime() - new Date(rep.frontmatter.lastUpdated).getTime()) / MS_PER_DAY
              );
              if (daysSince > 30) {
                warnings.push(
                  `${rep.slug} reputation decaying (no signal in ${daysSince} days)`
                );
              }
            }
          }

          // Files that exist but could not be loaded are missing from everything above
          warnings.push(...describeUnloadableFiles(await listUnloadableFiles(root)));

          out.health = {
            warnings,
            ok: warnings.length === 0,
            notes,
          };
          return out;
        },
        {
          sections: [
            "manifest",
            "documents",
            "memory",
            "artifacts",
            "reputation",
            "contracts",
            "projects",
            "tasks",
          ],
        }
      );

      return {
        content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
      };
    }
  );
}
