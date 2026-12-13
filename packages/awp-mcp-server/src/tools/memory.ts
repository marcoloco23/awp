import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { AWP_VERSION, MEMORY_DIR } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import { getWorkspaceRoot } from "@agent-workspace/utils";

/**
 * Register memory-related tools: read_memory, write_memory.
 * Backed by `@agent-workspace/store`.
 */
export function registerMemoryTools(server: McpServer): void {
  // --- Tool: awp_read_memory ---
  server.registerTool(
    "awp_read_memory",
    {
      title: "Read Memory",
      description:
        "Read memory entries. Specify a date (YYYY-MM-DD) for daily logs, or 'longterm' for MEMORY.md, or 'recent' for the last 3 days",
      inputSchema: {
        target: z
          .string()
          .describe("Which memory to read: a date like '2026-01-30', 'longterm', or 'recent'"),
      },
    },
    async ({ target }) => {
      const root = getWorkspaceRoot();

      if (target === "longterm") {
        const doc = await withWorkspaceStore(
          root,
          (store) => store.documents.get("MEMORY.md"),
          { sections: ["documents"] }
        );
        if (!doc) {
          return {
            content: [{ type: "text" as const, text: "No long-term memory file exists yet." }],
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                { frontmatter: doc.frontmatter, body: doc.body.trim() },
                null,
                2
              ),
            },
          ],
        };
      }

      if (target === "recent") {
        const docs = await withWorkspaceStore(
          root,
          (store) => store.documents.list(`${MEMORY_DIR}/`),
          { sections: ["memory"] }
        );
        const recent = [...docs]
          .sort((a, b) => b.key.localeCompare(a.key))
          .slice(0, 3);

        const results = recent.map((doc) => {
          const filename = doc.key.slice(`${MEMORY_DIR}/`.length);
          return `--- ${filename} ---\n${JSON.stringify(doc.frontmatter, null, 2)}\n${doc.body.trim()}`;
        });

        return {
          content: [
            {
              type: "text" as const,
              text: results.length ? results.join("\n\n") : "No recent memory entries.",
            },
          ],
        };
      }

      // Specific date
      const doc = await withWorkspaceStore(
        root,
        (store) => store.documents.get(`${MEMORY_DIR}/${target}.md`),
        { sections: ["memory"] }
      );
      if (!doc) {
        return {
          content: [{ type: "text" as const, text: `No memory entry for ${target}.` }],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ frontmatter: doc.frontmatter, body: doc.body.trim() }, null, 2),
          },
        ],
      };
    }
  );

  // --- Tool: awp_write_memory ---
  server.registerTool(
    "awp_write_memory",
    {
      title: "Write Memory",
      description: "Append an entry to today's memory log in the AWP workspace",
      inputSchema: {
        content: z.string().describe("The memory entry to log"),
        tags: z.array(z.string()).optional().describe("Optional categorization tags"),
      },
    },
    async ({ content: entryContent, tags }) => {
      const root = getWorkspaceRoot();
      const now = new Date();
      const date = now.toISOString().split("T")[0];
      const time = now.toTimeString().slice(0, 5);
      const key = `${MEMORY_DIR}/${date}.md`;

      const entry: { time: string; content: string; tags?: string[] } = {
        time,
        content: entryContent,
      };
      if (tags?.length) entry.tags = tags;

      await withWorkspaceStore(
        root,
        async (store) => {
          const existing = await store.documents.get(key);
          const tagStr = tags?.length ? ` [${tags.join(", ")}]` : "";
          const line = `- **${time}** — ${entryContent}${tagStr}\n`;

          if (existing) {
            const entries = Array.isArray(existing.frontmatter.entries)
              ? [...existing.frontmatter.entries, entry]
              : [entry];
            await store.documents.upsert({
              key,
              docType: "memory-daily",
              frontmatter: { ...existing.frontmatter, entries },
              body: existing.body + line,
              updatedAt: now.toISOString(),
            });
          } else {
            await store.documents.upsert({
              key,
              docType: "memory-daily",
              frontmatter: {
                awp: AWP_VERSION,
                type: "memory-daily",
                date,
                entries: [entry],
              },
              body: `\n# ${date}\n\n${line}`,
              updatedAt: now.toISOString(),
            });
          }
        },
        { mutate: true, sections: ["memory"] }
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `Logged to memory/${date}.md at ${time}`,
          },
        ],
      };
    }
  );
}
