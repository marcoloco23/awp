import { join } from "node:path";
import { ARTIFACTS_DIR } from "@agent-workspace/core";
import type { ArtifactFrontmatter, WorkspaceFile } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import { validateSlug, getAgentDid } from "@agent-workspace/utils";

// Re-export from @agent-workspace/utils for backwards compatibility
export { validateSlug, getAgentDid };

/**
 * Convert a slug to an artifact ID.
 */
export function idFromSlug(slug: string): string {
  return `artifact:${slug}`;
}

/**
 * Extract slug from an artifact ID.
 */
export function slugFromId(id: string): string {
  return id.replace(/^artifact:/, "");
}

/**
 * Get the file path for an artifact slug.
 */
export function slugToPath(workspaceRoot: string, slug: string): string {
  return join(workspaceRoot, ARTIFACTS_DIR, `${slug}.md`);
}

/**
 * Load an artifact by slug through `SocietyStore`.
 */
export async function loadArtifact(
  workspaceRoot: string,
  slug: string
): Promise<WorkspaceFile<ArtifactFrontmatter>> {
  const rec = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.artifacts.get(slug),
    { sections: ["artifacts"] }
  );
  if (!rec) {
    throw new Error(`Artifact "${slug}" not found`);
  }
  return {
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToPath(workspaceRoot, slug),
  };
}

/**
 * List all artifacts in the workspace through `SocietyStore`.
 */
export async function listArtifacts(
  workspaceRoot: string
): Promise<WorkspaceFile<ArtifactFrontmatter>[]> {
  const records = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.artifacts.list(),
    { sections: ["artifacts"] }
  );
  return records.map((rec) => ({
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToPath(workspaceRoot, rec.slug),
  }));
}

/**
 * Persist an artifact through `SocietyStore`.
 */
export async function saveArtifact(
  workspaceRoot: string,
  slug: string,
  file: Pick<WorkspaceFile<ArtifactFrontmatter>, "frontmatter" | "body">
): Promise<void> {
  const now = new Date().toISOString();
  await withWorkspaceStore(
    workspaceRoot,
    async (store) => {
      const existing = await store.artifacts.get(slug);
      await store.artifacts.upsert({
        slug,
        frontmatter: file.frontmatter,
        body: file.body,
        scope: existing?.scope,
        channel: existing?.channel,
        ttlExpiresAt: existing?.ttlExpiresAt,
        retracted: existing?.retracted,
        retractedReason: existing?.retractedReason,
        envelope: existing?.envelope,
        updatedAt: file.frontmatter.lastModified ?? now,
      });
    },
    { mutate: true, sections: ["artifacts"] }
  );
}
