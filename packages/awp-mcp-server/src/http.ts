/**
 * Streamable HTTP transport for the AWP MCP Server.
 *
 * Exposes the MCP Streamable HTTP endpoint (`POST` / `GET` / `DELETE /mcp`)
 * alongside a health endpoint (`GET /health`), supporting role-filtered toolsets
 * via server configuration or optional `X-AWP-Role` request header (when enabled).
 */

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AWP_VERSION } from "@agent-workspace/core";
import { createAwpMcpServer, parseMcpRole, type McpRole } from "./server.js";
import { PACKAGE_VERSION } from "./version.js";

/** Configuration options for `startStreamableHttpServer`. */
export interface StreamableHttpServerOptions {
  /** Listening TCP port (`0` selects an ephemeral port; default: `3100`) */
  port?: number;
  /** Bind address (default: `"127.0.0.1"`) */
  host?: string;
  /** Default institutional role for exposed toolset (default: `"admin"`) */
  role?: McpRole;
  /** HTTP endpoint path for MCP JSON-RPC / SSE traffic (default: `"/mcp"`) */
  endpointPath?: string;
  /** Use stateless per-request transports (default: `true` for horizontal scaling) */
  stateless?: boolean;
  /** Allow callers to narrow toolset via `x-awp-role` header (only allows narrowing unless admin) */
  allowRoleHeader?: boolean;
}

/** Running Streamable HTTP MCP server handle. */
export interface StreamableHttpServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  healthUrl: string;
  role: McpRole;
  close(): Promise<void>;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  closeServer: () => Promise<void>;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Start a Node HTTP server hosting the AWP MCP Server over Streamable HTTP.
 */
export async function startStreamableHttpServer(
  options?: StreamableHttpServerOptions
): Promise<StreamableHttpServerHandle> {
  const host = options?.host ?? "127.0.0.1";
  const requestedPort = options?.port ?? 3100;
  const defaultRole = options?.role ?? "admin";
  const endpointPath = options?.endpointPath ?? "/mcp";
  const stateless = options?.stateless !== false;
  const allowRoleHeader = options?.allowRoleHeader ?? false;

  const sessions = new Map<string, SessionEntry>();

  const resolveRequestRole = (req: IncomingMessage): McpRole => {
    if (!allowRoleHeader) return defaultRole;
    const hdr = req.headers["x-awp-role"];
    const raw = Array.isArray(hdr) ? hdr[0] : hdr;
    if (!raw) return defaultRole;
    const requested = parseMcpRole(raw);
    // Never allow a header to escalate above the server's configured defaultRole
    if (defaultRole !== "admin" && requested === "admin") {
      return defaultRole;
    }
    return requested;
  };

  const httpServer = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? "/", `http://${req.headers.host ?? host}`);

      if (req.method === "GET" && urlObj.pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          transport: "streamable-http",
          stateless,
          role: defaultRole,
          endpoint: endpointPath,
          version: PACKAGE_VERSION,
          formatVersion: AWP_VERSION,
        });
        return;
      }

      if (urlObj.pathname !== endpointPath) {
        sendJson(res, 404, { error: "Not Found", endpoint: endpointPath });
        return;
      }

      const role = resolveRequestRole(req);

      if (stateless) {
        if (req.method !== "POST") {
          sendJson(res, 405, {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Method not allowed in stateless Streamable HTTP mode" },
            id: null,
          });
          return;
        }

        let parsedBody: unknown;
        try {
          parsedBody = await readJsonBody(req);
        } catch {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error: invalid JSON body" },
            id: null,
          });
          return;
        }

        const { server } = createAwpMcpServer({ role });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });

        res.on("close", () => {
          void transport.close();
          void server.close();
        });

        await server.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      // Stateful session mode
      const sessionIdHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

      if (sessionId && sessions.has(sessionId)) {
        const entry = sessions.get(sessionId)!;
        const parsedBody = req.method === "POST" ? await readJsonBody(req) : undefined;
        await entry.transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (!sessionId && req.method === "POST") {
        const parsedBody = await readJsonBody(req);
        const { server } = createAwpMcpServer({ role });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, {
              transport,
              closeServer: () => server.close(),
            });
          },
        });

        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
        };

        await server.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Invalid or missing MCP session ID" },
        id: null,
      });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal MCP HTTP transport error",
          },
          id: null,
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo;
  const boundPort = addr.port;
  const baseUrl = `http://${host}:${boundPort}`;

  return {
    server: httpServer,
    host,
    port: boundPort,
    url: `${baseUrl}${endpointPath}`,
    healthUrl: `${baseUrl}/health`,
    role: defaultRole,
    async close(): Promise<void> {
      for (const entry of sessions.values()) {
        await entry.transport.close();
        await entry.closeServer();
      }
      sessions.clear();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
