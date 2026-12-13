#!/usr/bin/env node

/**
 * AWP MCP Server
 *
 * Exposes Agent Workspace Protocol operations over either stdio (default)
 * or Streamable HTTP (`--transport http` or `AWP_MCP_TRANSPORT=http`),
 * with role-filtered toolsets (`--role worker|arbiter|accountable|admin`).
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { startStreamableHttpServer } from "./http.js";
import { createAwpMcpServer, parseMcpRole, type McpRole } from "./server.js";

export {
  createAwpMcpServer,
  parseMcpRole,
  ROLE_TOOL_ALLOWLISTS,
  VALID_MCP_ROLES,
  type McpRole,
  type CreateAwpMcpServerOptions,
} from "./server.js";
export {
  startStreamableHttpServer,
  type StreamableHttpServerOptions,
  type StreamableHttpServerHandle,
} from "./http.js";

/** Parsed CLI / environment startup options for the AWP MCP server. */
export interface McpCliOptions {
  transport: "stdio" | "http";
  role: McpRole;
  host: string;
  port: number;
  endpointPath: string;
  stateless: boolean;
}

/**
 * Parse CLI flags and environment variables for `awp-mcp-server`.
 */
export function parseMcpCliArgs(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): McpCliOptions {
  let transportRaw = env.AWP_MCP_TRANSPORT ?? "stdio";
  let roleRaw = env.AWP_MCP_ROLE ?? "admin";
  let host = env.AWP_MCP_HOST ?? "127.0.0.1";
  let port = env.AWP_MCP_PORT ? Number(env.AWP_MCP_PORT) : 3100;
  let endpointPath = env.AWP_MCP_ENDPOINT ?? "/mcp";
  let stateless = env.AWP_MCP_STATEFUL !== "1" && env.AWP_MCP_STATEFUL !== "true";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if ((arg === "--transport" || arg === "-t") && next) {
      transportRaw = next;
      i++;
    } else if (arg === "--http") {
      transportRaw = "http";
    } else if ((arg === "--role" || arg === "-r") && next) {
      roleRaw = next;
      i++;
    } else if ((arg === "--port" || arg === "-p") && next) {
      port = Number(next);
      i++;
    } else if (arg === "--host" && next) {
      host = next;
      i++;
    } else if (arg === "--endpoint" && next) {
      endpointPath = next;
      i++;
    } else if (arg === "--stateful") {
      stateless = false;
    }
  }

  const normalizedTransport = transportRaw.trim().toLowerCase();
  const transport: "stdio" | "http" =
    normalizedTransport === "http" || normalizedTransport === "streamable-http"
      ? "http"
      : "stdio";

  return {
    transport,
    role: parseMcpRole(roleRaw),
    host,
    port: Number.isFinite(port) && port >= 0 ? port : 3100,
    endpointPath,
    stateless,
  };
}

/**
 * Boot the AWP MCP server according to parsed CLI / environment options.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const opts = parseMcpCliArgs(argv, env);

  if (opts.transport === "http") {
    const handle = await startStreamableHttpServer({
      host: opts.host,
      port: opts.port,
      role: opts.role,
      endpointPath: opts.endpointPath,
      stateless: opts.stateless,
    });
    console.error(
      `AWP MCP Server listening on ${handle.url} (role=${handle.role}, health=${handle.healthUrl})`
    );
    return;
  }

  const { server } = createAwpMcpServer({ role: opts.role });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    const currentFile = realpathSync(fileURLToPath(import.meta.url));
    const entryFile = realpathSync(resolve(process.argv[1]));
    return currentFile === entryFile;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void main().catch((err) => {
    console.error("Failed to start AWP MCP Server:", err);
    process.exit(1);
  });
}
