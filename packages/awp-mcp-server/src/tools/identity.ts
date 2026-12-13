import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withWorkspaceStore } from "@agent-workspace/store";
import { getWorkspaceRoot } from "@agent-workspace/utils";

/**
 * Register identity-related tools: read_identity, read_soul, read_user.
 * Backed by `@agent-workspace/store`.
 */
export function registerIdentityTools(server: McpServer): void {
  const registerDocTool = (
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
            content: [{ type: "text" as const, text: `Error: ${docKey} not found` }],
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

  registerDocTool(
    "awp_read_identity",
    "Read Agent Identity",
    "Read this agent's identity (name, creature, capabilities, DID) from the AWP workspace",
    "IDENTITY.md"
  );
  registerDocTool(
    "awp_read_soul",
    "Read Agent Soul",
    "Read this agent's values, boundaries, and governance rules from the AWP workspace",
    "SOUL.md"
  );
  registerDocTool(
    "awp_read_user",
    "Read Human Profile",
    "Read the human user's profile from the AWP workspace",
    "USER.md"
  );
}
