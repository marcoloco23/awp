import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { PROJECTS_DIR } from "@agent-workspace/core";
import type {
  ProjectFrontmatter,
  TaskFrontmatter,
  ProjectMember,
  ReputationDimension,
  WorkspaceFile,
} from "@agent-workspace/core";
import { withWorkspaceStore, type SocietyStore } from "@agent-workspace/store";
import { fileExists } from "./workspace.js";
import { computeDecayedScore } from "./reputation.js";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const TASK_ID_PATTERN = /^task:[a-z0-9][a-z0-9-]*\/([a-z0-9][a-z0-9-]*)$/;

/**
 * Validate a slug.
 */
export function validateSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug);
}

/**
 * Get the file path for a project slug.
 */
export function slugToProjectPath(workspaceRoot: string, slug: string): string {
  return join(workspaceRoot, PROJECTS_DIR, `${slug}.md`);
}

/**
 * Get the tasks directory for a project slug.
 */
export function slugToTaskDir(workspaceRoot: string, projectSlug: string): string {
  return join(workspaceRoot, PROJECTS_DIR, projectSlug, "tasks");
}

/**
 * Get the file path for a task within a project.
 */
export function slugToTaskPath(
  workspaceRoot: string,
  projectSlug: string,
  taskSlug: string
): string {
  return join(workspaceRoot, PROJECTS_DIR, projectSlug, "tasks", `${taskSlug}.md`);
}

/**
 * Check for a file that saving a new item would replace, although the store does not list it:
 * one its import skips (unreadable frontmatter, plain Markdown) or, on a case-insensitive
 * filesystem, one whose name differs only in case. With AWP_STORE_URL, items are not files.
 */
export async function isPathTaken(path: string): Promise<boolean> {
  return !process.env.AWP_STORE_URL && (await fileExists(path));
}

/**
 * Load a project by slug through `SocietyStore`.
 */
export async function loadProject(
  workspaceRoot: string,
  slug: string
): Promise<WorkspaceFile<ProjectFrontmatter>> {
  const rec = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.projects.get(slug),
    { sections: ["projects"] }
  );
  if (!rec) {
    throw new Error(`Project "${slug}" not found`);
  }
  return {
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToProjectPath(workspaceRoot, slug),
  };
}

/**
 * List all projects in the workspace through `SocietyStore`.
 */
export async function listProjects(
  workspaceRoot: string
): Promise<WorkspaceFile<ProjectFrontmatter>[]> {
  const records = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.projects.list(),
    { sections: ["projects"] }
  );
  return records.map((rec) => ({
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToProjectPath(workspaceRoot, rec.slug),
  }));
}

/**
 * Save a project in an open store session (see `mutateWorkspace`).
 */
export async function putProject(
  store: SocietyStore,
  slug: string,
  file: Pick<WorkspaceFile<ProjectFrontmatter>, "frontmatter" | "body">
): Promise<void> {
  await store.projects.upsert({
    slug,
    frontmatter: file.frontmatter,
    body: file.body,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Load a task by project slug and task slug through `SocietyStore`.
 */
export async function loadTask(
  workspaceRoot: string,
  projectSlug: string,
  taskSlug: string
): Promise<WorkspaceFile<TaskFrontmatter>> {
  const rec = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.tasks.get(projectSlug, taskSlug),
    { sections: ["tasks"] }
  );
  if (!rec) {
    throw new Error(`Task "${taskSlug}" not found in project "${projectSlug}"`);
  }
  return {
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToTaskPath(workspaceRoot, projectSlug, taskSlug),
  };
}

/**
 * List all tasks for a project through `SocietyStore`.
 */
export async function listTasks(
  workspaceRoot: string,
  projectSlug: string
): Promise<WorkspaceFile<TaskFrontmatter>[]> {
  const records = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.tasks.list(projectSlug),
    { sections: ["tasks"] }
  );
  return records.map((rec) => ({
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToTaskPath(workspaceRoot, projectSlug, rec.taskSlug),
  }));
}

/**
 * Get a task's slug from its id, or from its file name (with a warning) if the id is malformed.
 */
export function describeTask(task: WorkspaceFile<TaskFrontmatter>): {
  slug: string;
  warning?: string;
} {
  const { id } = task.frontmatter;
  const match = TASK_ID_PATTERN.exec(id);
  if (match) return { slug: match[1] };
  const slug = basename(task.filePath, ".md");
  return { slug, warning: `Task "${slug}" has invalid id "${id}"` };
}

/**
 * Save a task in an open store session (see `mutateWorkspace`).
 */
export async function putTask(
  store: SocietyStore,
  projectSlug: string,
  taskSlug: string,
  file: Pick<WorkspaceFile<TaskFrontmatter>, "frontmatter" | "body">
): Promise<void> {
  await store.tasks.upsert({
    projectSlug,
    taskSlug,
    frontmatter: file.frontmatter,
    body: file.body,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Set a project's taskCount and completedCount from its tasks, in the store session that
 * changed a task: counts taken in a session of their own drift when tasks change in between.
 */
export async function putProjectCounts(store: SocietyStore, projectSlug: string): Promise<void> {
  const project = await store.projects.get(projectSlug);
  if (!project) return;
  const tasks = await store.tasks.list(projectSlug);
  project.frontmatter.taskCount = tasks.length;
  project.frontmatter.completedCount = tasks.filter(
    (t) => t.frontmatter.status === "completed"
  ).length;
  await putProject(store, projectSlug, project);
}

/**
 * Ensure the tasks directory exists for a project.
 */
export async function ensureTaskDir(workspaceRoot: string, projectSlug: string): Promise<void> {
  const taskDir = slugToTaskDir(workspaceRoot, projectSlug);
  await mkdir(taskDir, { recursive: true });
}

/**
 * Recalculate taskCount and completedCount for a project from its tasks.
 */
export async function computeProjectCounts(
  workspaceRoot: string,
  projectSlug: string
): Promise<{ taskCount: number; completedCount: number }> {
  const tasks = await listTasks(workspaceRoot, projectSlug);
  const taskCount = tasks.length;
  const completedCount = tasks.filter((t) => t.frontmatter.status === "completed").length;
  return { taskCount, completedCount };
}

/**
 * Check reputation gates for a project member.
 * Returns warnings for any scores below the threshold.
 */
export function checkReputationGates(
  member: ProjectMember,
  dimensions: Record<string, ReputationDimension> | undefined,
  domainCompetence: Record<string, ReputationDimension> | undefined,
  now: Date = new Date()
): { passed: boolean; warnings: string[] } {
  const warnings: string[] = [];

  if (!member.minReputation) {
    return { passed: true, warnings };
  }

  for (const [gate, minScore] of Object.entries(member.minReputation)) {
    if (gate.startsWith("domain-competence:")) {
      const domain = gate.slice("domain-competence:".length);
      const dim = domainCompetence?.[domain];
      if (!dim) {
        warnings.push(`No domain data for "${domain}" (required: ${minScore})`);
        continue;
      }
      const decayed = computeDecayedScore(dim, now);
      if (decayed < minScore) {
        warnings.push(`${domain} domain score ${decayed.toFixed(2)} < required ${minScore}`);
      }
    } else {
      const dim = dimensions?.[gate];
      if (!dim) {
        warnings.push(`No data for dimension "${gate}" (required: ${minScore})`);
        continue;
      }
      const decayed = computeDecayedScore(dim, now);
      if (decayed < minScore) {
        warnings.push(`${gate} score ${decayed.toFixed(2)} < required ${minScore}`);
      }
    }
  }

  return { passed: warnings.length === 0, warnings };
}
