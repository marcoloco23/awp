/**
 * Integration tests for the Streamable HTTP MCP transport and role-filtered toolsets.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AWP_VERSION } from "@agent-workspace/core";
import { stringifyDocument } from "@agent-workspace/utils";
import { startStreamableHttpServer, type StreamableHttpServerHandle } from "./http.js";
import { createAwpMcpServer, ROLE_TOOL_ALLOWLISTS } from "./server.js";

const packageVersion = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

async function makeTempWorkspace(): Promise<string> {
  const base = await realpath(tmpdir());
  const dir = join(base, `awp-http-mcp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(dir, ".awp"), { recursive: true });
  await writeFile(
    join(dir, ".awp", "workspace.json"),
    JSON.stringify({
      awp: "1.0.0",
      name: "http-test-ws",
      id: "urn:awp:workspace:http-test",
      agent: { did: "did:awp:http-test-agent", identityFile: "IDENTITY.md" },
    })
  );
  await writeFile(
    join(dir, "IDENTITY.md"),
    stringifyDocument("\n# HTTP Test Agent\n", {
      awp: "1.0.0",
      type: "identity",
      name: "HTTP Test Agent",
      did: "did:awp:http-test-agent",
    })
  );
  await writeFile(
    join(dir, "SOUL.md"),
    stringifyDocument("\n# Soul\n", { awp: "1.0.0", type: "soul", values: ["integrity"] })
  );
  return dir;
}

describe("AWP MCP Streamable HTTP transport & role-filtered toolsets", () => {
  let wsDir: string;
  let prevWorkspace: string | undefined;
  let serverHandle: StreamableHttpServerHandle | undefined;

  beforeEach(async () => {
    wsDir = await makeTempWorkspace();
    prevWorkspace = process.env.AWP_WORKSPACE;
    process.env.AWP_WORKSPACE = wsDir;
  });

  afterEach(async () => {
    if (serverHandle) {
      await serverHandle.close();
      serverHandle = undefined;
    }
    if (prevWorkspace === undefined) delete process.env.AWP_WORKSPACE;
    else process.env.AWP_WORKSPACE = prevWorkspace;
    await rm(wsDir, { recursive: true, force: true });
  });

  it("filters registered MCP tools deterministically per institutional role", () => {
    const worker = createAwpMcpServer({ role: "worker" });
    const arbiter = createAwpMcpServer({ role: "arbiter" });
    const accountable = createAwpMcpServer({ role: "accountable" });
    const admin = createAwpMcpServer({ role: "admin" });

    expect(worker.registeredTools.length).toBe(ROLE_TOOL_ALLOWLISTS.worker?.size);
    expect(worker.registeredTools).toContain("awp_workspace_status");
    expect(worker.registeredTools).toContain("awp_artifact_read");
    expect(worker.registeredTools).not.toContain("awp_org_create");
    expect(worker.registeredTools).not.toContain("awp_sync_push");

    expect(arbiter.registeredTools).toContain("awp_contract_evaluate");
    expect(arbiter.registeredTools).toContain("awp_experiment_compare");
    expect(arbiter.registeredTools).not.toContain("awp_artifact_write");

    expect(accountable.registeredTools.length).toBeGreaterThan(worker.registeredTools.length);
    expect(admin.registeredTools.length).toBeGreaterThan(accountable.registeredTools.length);
  });

  it("completes a full Streamable HTTP client/server round-trip with role filtering and health check", async () => {
    serverHandle = await startStreamableHttpServer({
      host: "127.0.0.1",
      port: 0,
      role: "worker",
      stateless: true,
    });

    // 1. Health endpoint
    const healthRes = await fetch(serverHandle.healthUrl);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      status: string;
      role: string;
      transport: string;
      version: string;
      formatVersion: string;
    };
    expect(health.status).toBe("ok");
    expect(health.version).toBe(packageVersion);
    expect(health.formatVersion).toBe(AWP_VERSION);
    expect(health.role).toBe("worker");
    expect(health.transport).toBe("streamable-http");

    // 2. MCP Streamable HTTP client handshake, listTools, and callTool
    const transport = new StreamableHTTPClientTransport(new URL(serverHandle.url));
    const client = new Client({ name: "http-roundtrip-test", version: "0.1.0" });
    await client.connect(transport);

    try {
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name);
      expect(toolNames.length).toBe(ROLE_TOOL_ALLOWLISTS.worker?.size);
      expect(toolNames).toContain("awp_workspace_status");
      expect(toolNames).not.toContain("awp_org_create");

      const statusRes = await client.callTool({
        name: "awp_workspace_status",
        arguments: {},
      });
      expect(statusRes.isError).not.toBe(true);
      const firstContent = (statusRes.content as Array<{ type: string; text?: string }>)[0];
      expect(firstContent.type).toBe("text");
      expect(firstContent.text).toContain("http-test-ws");
    } finally {
      await client.close();
    }
  });
});
