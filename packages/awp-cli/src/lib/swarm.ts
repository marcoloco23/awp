import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SWARMS_DIR } from "@agent-workspace/core";
import type { SwarmFrontmatter, WorkspaceFile } from "@agent-workspace/core";
import { withWorkspaceStore, type SocietyStore } from "@agent-workspace/store";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Validate a swarm slug.
 */
export function validateSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug);
}

/**
 * Get the file path for a swarm slug.
 */
export function slugToSwarmPath(workspaceRoot: string, slug: string): string {
  return join(workspaceRoot, SWARMS_DIR, `${slug}.md`);
}

/**
 * Load a swarm by slug through `SocietyStore`.
 */
export async function loadSwarm(
  workspaceRoot: string,
  slug: string
): Promise<WorkspaceFile<SwarmFrontmatter>> {
  const rec = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.swarms.get(slug),
    { sections: ["swarms"] }
  );
  if (!rec) {
    throw new Error(`Swarm "${slug}" not found`);
  }
  return {
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToSwarmPath(workspaceRoot, slug),
  };
}

/**
 * List all swarms in the workspace through `SocietyStore`.
 */
export async function listSwarms(
  workspaceRoot: string
): Promise<WorkspaceFile<SwarmFrontmatter>[]> {
  const records = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.swarms.list(),
    { sections: ["swarms"] }
  );
  return records.map((rec) => ({
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToSwarmPath(workspaceRoot, rec.slug),
  }));
}

/**
 * Save a swarm in an open store session (see `mutateWorkspace`).
 */
export async function putSwarm(
  store: SocietyStore,
  slug: string,
  file: Pick<WorkspaceFile<SwarmFrontmatter>, "frontmatter" | "body">
): Promise<void> {
  await store.swarms.upsert({
    slug,
    frontmatter: file.frontmatter,
    body: file.body,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Ensure the swarms directory exists.
 */
export async function ensureSwarmsDir(workspaceRoot: string): Promise<void> {
  const swarmsDir = join(workspaceRoot, SWARMS_DIR);
  await mkdir(swarmsDir, { recursive: true });
}
