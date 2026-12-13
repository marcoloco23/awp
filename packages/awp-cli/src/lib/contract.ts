import { join } from "node:path";
import { CONTRACTS_DIR } from "@agent-workspace/core";
import type {
  DelegationContractFrontmatter,
  ReputationSignal,
  WorkspaceFile,
} from "@agent-workspace/core";
import { withWorkspaceStore, type ContractFrontmatterRecord } from "@agent-workspace/store";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Validate a contract slug.
 */
export function validateSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug);
}

/**
 * Get the file path for a contract slug.
 */
export function slugToContractPath(workspaceRoot: string, slug: string): string {
  return join(workspaceRoot, CONTRACTS_DIR, `${slug}.md`);
}

/**
 * Load a contract by slug through `SocietyStore`.
 */
export async function loadContract(
  workspaceRoot: string,
  slug: string
): Promise<WorkspaceFile<DelegationContractFrontmatter>> {
  const rec = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.contracts.get(slug),
    { sections: ["contracts"] }
  );
  if (!rec) {
    throw new Error(`Contract "${slug}" not found`);
  }
  return {
    frontmatter: rec.frontmatter as unknown as DelegationContractFrontmatter,
    body: rec.body,
    filePath: slugToContractPath(workspaceRoot, slug),
  };
}

/**
 * List all contracts in the workspace through `SocietyStore`.
 */
export async function listContracts(
  workspaceRoot: string
): Promise<WorkspaceFile<DelegationContractFrontmatter>[]> {
  const records = await withWorkspaceStore(
    workspaceRoot,
    (store) => store.contracts.list(),
    { sections: ["contracts"] }
  );
  return records.map((rec) => ({
    frontmatter: rec.frontmatter as unknown as DelegationContractFrontmatter,
    body: rec.body,
    filePath: slugToContractPath(workspaceRoot, rec.slug),
  }));
}

/**
 * Persist a contract through `SocietyStore`.
 */
export async function saveContract(
  workspaceRoot: string,
  slug: string,
  file: Pick<WorkspaceFile<DelegationContractFrontmatter>, "frontmatter" | "body">
): Promise<void> {
  const now = new Date().toISOString();
  await withWorkspaceStore(
    workspaceRoot,
    async (store) => {
      const existing = await store.contracts.get(slug);
      await store.contracts.upsert({
        slug,
        frontmatter: file.frontmatter as unknown as ContractFrontmatterRecord,
        body: file.body,
        societyId: existing?.societyId,
        updatedAt: now,
      });
    },
    { mutate: true, sections: ["contracts"] }
  );
}

/**
 * Evaluate a contract: compute weighted score and generate reputation signals.
 */
export function evaluateContract(
  contract: DelegationContractFrontmatter,
  scores: Record<string, number>,
  evaluatorDid: string,
  now: Date = new Date()
): { weightedScore: number; signals: ReputationSignal[] } {
  const { criteria } = contract.evaluation;

  let weightedScore = 0;
  for (const [criterion, weight] of Object.entries(criteria)) {
    const score = scores[criterion];
    if (score === undefined) {
      throw new Error(`Missing score for criterion: ${criterion}`);
    }
    weightedScore += weight * score;
  }
  weightedScore = Math.round(weightedScore * 1000) / 1000;

  const timestamp = now.toISOString();
  const evidence = contract.id;

  const signals: ReputationSignal[] = [
    {
      source: evaluatorDid,
      dimension: "reliability",
      score: weightedScore,
      timestamp,
      evidence,
      message: `Contract evaluation: ${contract.task.description}`,
    },
  ];

  return { weightedScore, signals };
}
