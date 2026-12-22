import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { AWP_VERSION, SMP_VERSION } from "@agent-workspace/core";
import type { ArtifactFrontmatter, ReputationDimension } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import {
  assertSlug,
  getWorkspaceRoot,
  getAgentDid,
  computeDecayedScore,
  stripUndefined,
} from "@agent-workspace/utils";
import { invalidInput } from "./input-guard.js";

/**
 * Register artifact-related tools: read, write, list, search, merge.
 * All reads and writes go through `@agent-workspace/store`.
 */
export function registerArtifactTools(server: McpServer): void {
  // --- Tool: awp_artifact_read ---
  server.registerTool(
    "awp_artifact_read",
    {
      title: "Read Knowledge Artifact",
      description:
        "Read a knowledge artifact by slug. Returns metadata (title, version, confidence, provenance) and body content.",
      inputSchema: {
        slug: z.string().describe("Artifact slug (e.g., 'llm-context-research')"),
      },
    },
    async ({ slug }) => {
      const root = getWorkspaceRoot();
      const record = await withWorkspaceStore(
        root,
        (store) => store.artifacts.get(slug),
        { sections: ["artifacts"] }
      );
      if (!record) {
        return {
          content: [{ type: "text" as const, text: `Artifact "${slug}" not found.` }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              { frontmatter: record.frontmatter, body: record.body.trim() },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // --- Tool: awp_artifact_write ---
  server.registerTool(
    "awp_artifact_write",
    {
      title: "Write Knowledge Artifact",
      description:
        "Create or update a knowledge artifact. If the artifact exists, increments version and appends provenance. If new, creates it with version 1.",
      inputSchema: {
        slug: z.string().describe("Artifact slug (lowercase, hyphens only)"),
        title: z.string().optional().describe("Title (required for new artifacts)"),
        content: z.string().describe("Markdown body content"),
        tags: z.array(z.string()).optional().describe("Categorization tags"),
        confidence: z.number().min(0).max(1).optional().describe("Confidence score (0.0-1.0)"),
        message: z.string().optional().describe("Commit message for provenance"),
      },
    },
    async ({ slug, title, content: bodyContent, tags, confidence, message }) => {
      const root = getWorkspaceRoot();
      const did = await getAgentDid(root);
      const now = new Date().toISOString();

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const existing = await store.artifacts.get(slug);
          if (!existing) {
            // New names must be schema slugs; existing (legacy) names stay updatable.
            const invalid = invalidInput(() => assertSlug(slug, "artifact slug"));
            if (invalid) return { invalid };
          }
          let nextVersion = 1;
          let created = false;
          let frontmatter: ArtifactFrontmatter;

          if (existing) {
            const fm = { ...existing.frontmatter };
            nextVersion = (fm.version || 1) + 1;
            fm.version = nextVersion;
            fm.lastModified = now;
            fm.modifiedBy = did;
            if (confidence !== undefined) fm.confidence = confidence;
            if (tags) fm.tags = tags;
            if (title) fm.title = title;

            const authors = [...(fm.authors ?? [])];
            if (!authors.includes(did)) authors.push(did);
            fm.authors = authors;

            const provenance = [...(fm.provenance ?? [])];
            provenance.push(
              stripUndefined({
                agent: did,
                action: "updated",
                timestamp: now,
                message,
                confidence,
              }) as NonNullable<ArtifactFrontmatter["provenance"]>[number]
            );
            fm.provenance = provenance;
            frontmatter = stripUndefined(fm) as ArtifactFrontmatter;
          } else {
            created = true;
            const artifactTitle =
              title ||
              slug
                .split("-")
                .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1))
                .join(" ");

            frontmatter = stripUndefined({
              awp: AWP_VERSION,
              smp: SMP_VERSION,
              type: "knowledge-artifact",
              id: `artifact:${slug}`,
              title: artifactTitle,
              authors: [did],
              version: 1,
              confidence,
              tags: tags?.length ? tags : undefined,
              created: now,
              lastModified: now,
              modifiedBy: did,
              provenance: [
                stripUndefined({
                  agent: did,
                  action: "created",
                  timestamp: now,
                  message,
                }),
              ],
            }) as ArtifactFrontmatter;
          }

          await store.artifacts.upsert({
            slug,
            frontmatter,
            body: `\n${bodyContent}\n`,
            scope: existing?.scope,
            channel: existing?.channel,
            ttlExpiresAt: existing?.ttlExpiresAt,
            retracted: existing?.retracted,
            retractedReason: existing?.retractedReason,
            envelope: existing?.envelope,
            updatedAt: now,
          });

          return { isNew: created, version: nextVersion };
        },
        { mutate: true, sections: ["artifacts"] }
      );
      if (outcome.invalid) return outcome.invalid;
      const { isNew, version } = outcome;

      return {
        content: [
          {
            type: "text" as const,
            text: `${isNew ? "Created" : "Updated"} artifacts/${slug}.md (version ${version})`,
          },
        ],
      };
    }
  );

  // --- Tool: awp_artifact_list ---
  server.registerTool(
    "awp_artifact_list",
    {
      title: "List Knowledge Artifacts",
      description: "List all knowledge artifacts in the workspace with metadata",
      inputSchema: {
        tag: z.string().optional().describe("Filter by tag"),
      },
    },
    async ({ tag }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) => store.artifacts.list(tag ? { tag } : undefined),
        { sections: ["artifacts"] }
      );

      const artifacts = records.map((rec) => ({
        slug: rec.slug,
        title: rec.frontmatter.title,
        version: rec.frontmatter.version,
        confidence: rec.frontmatter.confidence,
        tags: rec.frontmatter.tags,
        authors: rec.frontmatter.authors,
        lastModified: rec.frontmatter.lastModified,
      }));

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ artifacts }, null, 2),
          },
        ],
      };
    }
  );

  // --- Tool: awp_artifact_search ---
  server.registerTool(
    "awp_artifact_search",
    {
      title: "Search Knowledge Artifacts",
      description: "Search artifacts by title, tags, or body content",
      inputSchema: {
        query: z.string().describe("Search query"),
      },
    },
    async ({ query }) => {
      const root = getWorkspaceRoot();
      const queryLower = query.toLowerCase();
      const records = await withWorkspaceStore(
        root,
        (store) => store.artifacts.list(),
        { sections: ["artifacts"] }
      );

      const results: Record<string, unknown>[] = [];
      for (const rec of records) {
        const titleMatch = rec.frontmatter.title?.toLowerCase().includes(queryLower);
        const tagMatch = rec.frontmatter.tags?.some((t) => t.toLowerCase().includes(queryLower));
        const bodyMatch = rec.body.toLowerCase().includes(queryLower);

        if (titleMatch || tagMatch || bodyMatch) {
          results.push({
            slug: rec.slug,
            title: rec.frontmatter.title,
            version: rec.frontmatter.version,
            confidence: rec.frontmatter.confidence,
            tags: rec.frontmatter.tags,
            matchedIn: [titleMatch && "title", tagMatch && "tags", bodyMatch && "body"].filter(
              Boolean
            ),
          });
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ results }, null, 2),
          },
        ],
      };
    }
  );

  // --- Tool: awp_artifact_merge ---
  server.registerTool(
    "awp_artifact_merge",
    {
      title: "Merge Artifacts",
      description:
        "Merge a source artifact into a target artifact. Supports 'additive' (append) and 'authority' (reputation-based ordering) strategies.",
      inputSchema: {
        targetSlug: z.string().describe("Target artifact slug"),
        sourceSlug: z.string().describe("Source artifact slug"),
        strategy: z
          .string()
          .optional()
          .describe("Merge strategy: 'additive' (default) or 'authority'"),
        message: z.string().optional().describe("Merge message"),
      },
    },
    async ({ targetSlug, sourceSlug, strategy: strat, message }) => {
      const root = getWorkspaceRoot();
      const strategy = strat || "additive";

      if (strategy !== "additive" && strategy !== "authority") {
        return {
          content: [
            {
              type: "text" as const,
              text: `Unknown strategy "${strategy}". Use "additive" or "authority".`,
            },
          ],
          isError: true,
        };
      }

      const did = await getAgentDid(root);
      const now = new Date();
      const nowIso = now.toISOString();

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const target = await store.artifacts.get(targetSlug);
          if (!target) {
            return { error: `Target artifact "${targetSlug}" not found.` };
          }
          const source = await store.artifacts.get(sourceSlug);
          if (!source) {
            return { error: `Source artifact "${sourceSlug}" not found.` };
          }

          const tfm: ArtifactFrontmatter = { ...target.frontmatter };
          const sfm = source.frontmatter;
          let mergedBody = target.body;

          if (strategy === "authority") {
            const sharedTags = (tfm.tags ?? []).filter((t) => (sfm.tags ?? []).includes(t));
            const targetAuthor = tfm.authors?.[0] || "anonymous";
            const sourceAuthor = sfm.authors?.[0] || "anonymous";
            const profiles = await store.reputation.list();

            const getScore = (authorDid: string): number => {
              const profile = profiles.find((p) => p.frontmatter.agentDid === authorDid);
              if (!profile) return 0;
              let best = 0;
              const domainComp = profile.frontmatter.domainCompetence as
                | Record<string, ReputationDimension>
                | undefined;
              for (const tag of sharedTags) {
                const dim = domainComp?.[tag];
                if (dim) {
                  const decayed = computeDecayedScore(dim, now);
                  if (decayed > best) best = decayed;
                }
              }
              const dims = profile.frontmatter.dimensions as
                | Record<string, ReputationDimension>
                | undefined;
              if (best === 0 && dims?.reliability) {
                best = computeDecayedScore(dims.reliability, now);
              }
              return best;
            };

            const targetScore = getScore(targetAuthor);
            const sourceScore = getScore(sourceAuthor);
            const targetIsHigher = targetScore >= sourceScore;

            const higherBody = targetIsHigher ? target.body.trim() : source.body.trim();
            const lowerBody = targetIsHigher ? source.body.trim() : target.body.trim();
            const lowerAuthor = targetIsHigher ? sourceAuthor : targetAuthor;
            const lowerScore = targetIsHigher ? sourceScore : targetScore;
            const higherScore = targetIsHigher ? targetScore : sourceScore;

            mergedBody = `\n${higherBody}\n\n---\n*Authority merge: content below from ${lowerAuthor} (authority score: ${lowerScore.toFixed(2)} vs ${higherScore.toFixed(2)})*\n\n${lowerBody}\n`;
          } else {
            const separator = `\n---\n*Merged from ${sfm.id} (version ${sfm.version}) on ${nowIso}*\n\n`;
            mergedBody += separator + source.body.trim() + "\n";
          }

          // Union authors
          const authors = [...(tfm.authors ?? [])];
          for (const author of sfm.authors ?? []) {
            if (!authors.includes(author)) authors.push(author);
          }
          if (!authors.includes(did)) authors.push(did);
          tfm.authors = authors;

          // Union tags
          if (sfm.tags?.length) {
            const tags = [...(tfm.tags ?? [])];
            for (const tag of sfm.tags) {
              if (!tags.includes(tag)) tags.push(tag);
            }
            tfm.tags = tags;
          }

          // Confidence: minimum
          if (tfm.confidence !== undefined && sfm.confidence !== undefined) {
            tfm.confidence = Math.min(tfm.confidence, sfm.confidence);
          } else if (sfm.confidence !== undefined) {
            tfm.confidence = sfm.confidence;
          }

          tfm.version = (tfm.version || 1) + 1;
          tfm.lastModified = nowIso;
          tfm.modifiedBy = did;
          tfm.provenance = [
            ...(tfm.provenance ?? []),
            stripUndefined({
              agent: did,
              action: "merged",
              timestamp: nowIso,
              message:
                message ||
                `Merged from ${sfm.id} (version ${sfm.version}, strategy: ${strategy})`,
              confidence: tfm.confidence,
            }) as NonNullable<ArtifactFrontmatter["provenance"]>[number],
          ];

          await store.artifacts.upsert({
            ...target,
            frontmatter: stripUndefined(tfm) as ArtifactFrontmatter,
            body: mergedBody,
            updatedAt: nowIso,
          });

          return {
            message: `Merged ${sfm.id} into ${tfm.id} (now version ${tfm.version}, strategy: ${strategy})`,
          };
        },
        { mutate: true, sections: ["artifacts", "reputation"] }
      );

      if ("error" in outcome && outcome.error) {
        return {
          content: [{ type: "text" as const, text: outcome.error }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text" as const, text: outcome.message! }],
      };
    }
  );
}
