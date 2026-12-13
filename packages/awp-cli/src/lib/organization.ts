import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ORGANIZATIONS_DIR } from "@agent-workspace/core";
import type { OrganizationFrontmatter, WorkspaceFile } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Validate an organization slug. */
export function validateSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug);
}

/** Get the file path for an organization slug. */
export function slugToOrgPath(workspaceRoot: string, slug: string): string {
  return join(workspaceRoot, ORGANIZATIONS_DIR, `${slug}.md`);
}

/** Extract the slug from an org:<slug> ID. */
export function orgIdToSlug(id: string): string {
  return id.replace(/^org:/, "");
}

/** Load an organization by slug through `SocietyStore`. */
export async function loadOrganization(
  workspaceRoot: string,
  slug: string
): Promise<WorkspaceFile<OrganizationFrontmatter>> {
  const rec = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.orgs.get(slug),
    { sections: ["orgs"] }
  );
  if (!rec) {
    throw new Error(`Organization "${slug}" not found`);
  }
  return {
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToOrgPath(workspaceRoot, slug),
  };
}

/** List all organizations in the workspace through `SocietyStore`. */
export async function listOrganizations(
  workspaceRoot: string
): Promise<WorkspaceFile<OrganizationFrontmatter>[]> {
  const records = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.orgs.list(),
    { sections: ["orgs"] }
  );
  return records.map((rec) => ({
    frontmatter: rec.frontmatter,
    body: rec.body,
    filePath: slugToOrgPath(workspaceRoot, rec.slug),
  }));
}

/** Persist an organization unit through `SocietyStore`. */
export async function saveOrganization(
  workspaceRoot: string,
  slug: string,
  file: Pick<WorkspaceFile<OrganizationFrontmatter>, "frontmatter" | "body">
): Promise<void> {
  const now = new Date().toISOString();
  await withWorkspaceStore(
    workspaceRoot,
    async (store) => {
      const existing = await store.orgs.get(slug);
      await store.orgs.upsert({
        slug,
        frontmatter: file.frontmatter,
        body: file.body,
        policy: existing?.policy,
        updatedAt: now,
      });
    },
    { mutate: true, sections: ["orgs"] }
  );
}

/** Ensure the organizations directory exists. */
export async function ensureOrganizationsDir(workspaceRoot: string): Promise<void> {
  await mkdir(join(workspaceRoot, ORGANIZATIONS_DIR), { recursive: true });
}
