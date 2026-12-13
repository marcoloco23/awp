import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withWorkspaceStore } from "@agent-workspace/store";
import { getWorkspaceRoot } from "@agent-workspace/utils";

/**
 * Register config-related tools: read_heartbeat, read_tools, read_agents.
 * Backed by `@agent-workspace/store`.
 */
export function registerConfigTools(server: McpServer): void {
  const registerConfigDocTool = (
    name: string,
    title: string,
    description: string,
    docKey: string
  ): void => {
    server.registerTool(
      name,
      { title, description, inputSchema: {} },
      async () => {
        const root = getWorkspaceRoot();
        const doc = await withWorkspaceStore(
          root,
          (store) => store.documents.get(docKey),
          { sections: ["documents"] }
        );
        if (!doc) {
          return {
            content: [{ type: "text" as const, text: `${docKey} not found` }],
            isError: true,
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
    );
  };

  registerConfigDocTool(
    "awp_read_heartbeat",
    "Read Heartbeat Config",
    "Read the agent's heartbeat configuration (HEARTBEAT.md)",
    "HEARTBEAT.md"
  );
  registerConfigDocTool(
    "awp_read_tools",
    "Read Tools Config",
    "Read the agent's tools configuration (TOOLS.md)",
    "TOOLS.md"
  );
  registerConfigDocTool(
    "awp_read_agents",
    "Read Operations/Agents Config",
    "Read the agent's operations configuration (AGENTS.md)",
    "AGENTS.md"
  );
}
