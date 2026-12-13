import { join } from "node:path";
import {
  REPUTATION_DIR,
  REPUTATION_EWMA_ALPHA,
  REPUTATION_DECAY_RATE,
  REPUTATION_BASELINE,
} from "@agent-workspace/core";
import type { ReputationProfileFrontmatter, WorkspaceFile } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import {
  computeConfidence,
  computeDecayedScore,
  updateDimension,
  validateSlug,
} from "@agent-workspace/utils";

// Re-export from @agent-workspace/utils for backwards compatibility
export { computeConfidence, computeDecayedScore, updateDimension, validateSlug };

// Re-export constants for backwards compatibility
export const DEFAULT_ALPHA = REPUTATION_EWMA_ALPHA;
export const DEFAULT_DECAY_RATE = REPUTATION_DECAY_RATE;
export const SCORE_FLOOR = REPUTATION_BASELINE;

/**
 * Get the file path for a reputation profile slug.
 */
export function slugToProfilePath(workspaceRoot: string, slug: string): string {
  return join(workspaceRoot, REPUTATION_DIR, `${slug}.md`);
}

/**
 * Load a reputation profile by slug through `SocietyStore`.
 */
export async function loadProfile(
  workspaceRoot: string,
  slug: string
): Promise<WorkspaceFile<ReputationProfileFrontmatter>> {
  const rec = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.reputation.get(slug),
    { sections: ["reputation"] }
  );
  if (!rec) {
    throw new Error(`Reputation profile "${slug}" not found`);
  }
  return {
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToProfilePath(workspaceRoot, slug),
  };
}

/**
 * List all reputation profiles in the workspace through `SocietyStore`.
 */
export async function listProfiles(
  workspaceRoot: string
): Promise<WorkspaceFile<ReputationProfileFrontmatter>[]> {
  const records = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.reputation.list(),
    { sections: ["reputation"] }
  );
  return records.map((rec) => ({
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToProfilePath(workspaceRoot, rec.slug),
  }));
}

/**
 * Persist a reputation profile through `SocietyStore`.
 */
export async function saveProfile(
  workspaceRoot: string,
  slug: string,
  file: Pick<WorkspaceFile<ReputationProfileFrontmatter>, "frontmatter" | "body">
): Promise<void> {
  const now = new Date().toISOString();
  await withWorkspaceStore(
    workspaceRoot,
    async (store) => {
      const existing = await store.reputation.get(slug);
      await store.reputation.upsert({
        slug,
        frontmatter: file.frontmatter,
        body: file.body,
        integrity: existing?.integrity,
        updatedAt: file.frontmatter.lastUpdated ?? now,
      });
    },
    { mutate: true, sections: ["reputation"] }
  );
}
