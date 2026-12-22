/**
 * MCP server E2E — a tool call that would replace a file the store could not
 * read comes back as an error result and leaves the file as it was.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { mkdir, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stringifyDocument } from "@agent-workspace/utils";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const BROKEN = '---\ntype: [unclosed\nid: "no end quote\n---\n\nHand-written notes that must survive.\n';

let WS: string;
let client: Client;

async function put(rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(WS, rel)), { recursive: true });
  await writeFile(join(WS, rel), content);
}

async function call(name: string, args: Record<string, unknown>) {
  const out = await client.callTool({ name, arguments: args });
  return { isError: Boolean(out.isError), text: (out.content as Array<{ text: string }>)[0].text };
}

beforeAll(() => {
  if (!existsSync(SERVER_PATH)) {
    throw new Error(`MCP server not built at ${SERVER_PATH}.`);
  }
});

beforeEach(async () => {
  WS = join(await realpath(tmpdir()), `awp-mcp-unreadable-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await put(
    ".awp/workspace.json",
    JSON.stringify({
      awp: "1.0.0",
      name: "t",
      id: "urn:awp:workspace:t",
      agent: { did: "did:awp:test-agent", identityFile: "IDENTITY.md" },
    })
  );
  await put(
    "IDENTITY.md",
    stringifyDocument("\n# Identity\n", { awp: "1.0.0", type: "identity", name: "Test Agent", did: "did:awp:test-agent" })
  );
  client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [SERVER_PATH],
      env: { ...process.env, AWP_WORKSPACE: WS } as Record<string, string>,
      stderr: "pipe",
    })
  );
});

afterEach(async () => {
  await client.close();
  await rm(WS, { recursive: true, force: true });
});

describe("MCP server E2E — files that could not be read are never replaced", () => {
  it("awp_write_memory returns an error when today's file has broken YAML", async () => {
    const rel = `memory/${new Date().toISOString().split("T")[0]}.md`;
    await put(rel, BROKEN);

    const out = await call("awp_write_memory", { content: "new entry" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain(rel);
    expect(out.text).toContain("could not be read");
    expect(await readFile(join(WS, rel), "utf-8")).toBe(BROKEN);
  });

  it("awp_artifact_write returns an error over an unreadable artifact and still writes another", async () => {
    await put("artifacts/foo.md", BROKEN);

    const out = await call("awp_artifact_write", { slug: "foo", title: "Foo", content: "replacement" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("artifacts/foo.md");
    expect(await readFile(join(WS, "artifacts/foo.md"), "utf-8")).toBe(BROKEN);

    const other = await call("awp_artifact_write", { slug: "bar", title: "Bar", content: "fine" });
    expect(other.isError).toBe(false);
    expect(await readFile(join(WS, "artifacts/bar.md"), "utf-8")).toContain("fine");
    expect(await readFile(join(WS, "artifacts/foo.md"), "utf-8")).toBe(BROKEN);
  });

  it("awp_task_create returns an error over a task file with broken YAML", async () => {
    expect((await call("awp_project_create", { slug: "p1", title: "P1" })).isError).toBe(false);
    await put("projects/p1/tasks/t1.md", BROKEN);

    const out = await call("awp_task_create", { projectSlug: "p1", taskSlug: "t1", title: "T1" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("projects/p1/tasks/t1.md");
    expect(await readFile(join(WS, "projects/p1/tasks/t1.md"), "utf-8")).toBe(BROKEN);
  });

  it("awp_workspace_status warns about unreadable files and files that are not records", async () => {
    const healthy = JSON.parse((await call("awp_workspace_status", {})).text);
    expect(healthy.health.warnings.join("\n")).not.toMatch(/could not be read|not an AWP record/);

    await put("artifacts/foo.md", BROKEN);
    await put("contracts/TEMPLATE.md", "Just notes.\n");
    const status = JSON.parse((await call("awp_workspace_status", {})).text);
    expect(status.health.ok).toBe(false);
    const warnings = status.health.warnings.join("\n");
    expect(warnings).toMatch(/1 file could not be read and will not be overwritten \(artifacts\/foo\.md\)/);
    expect(warnings).toMatch(/1 file in record directories is not an AWP record.*contracts\/TEMPLATE\.md/);
  });

  it("awp_write_memory keeps the text between two rules in a day file without frontmatter", async () => {
    const rel = `memory/${new Date().toISOString().split("T")[0]}.md`;
    const original = "\n---\nShopping list and private notes\nsecond line\n---\n\nrest of my notes\n";
    await put(rel, original);

    expect((await call("awp_write_memory", { content: "hello" })).isError).toBe(false);
    const after = await readFile(join(WS, rel), "utf-8");
    expect(after).toContain(original);
    expect(after).toContain("hello");
  });

  it("awp_artifact_write updates an artifact whose frontmatter follows a blank line", async () => {
    expect((await call("awp_artifact_write", { slug: "foo", title: "Foo", content: "Version one body." })).isError).toBe(false);
    const raw = await readFile(join(WS, "artifacts/foo.md"), "utf-8");
    await put("artifacts/foo.md", `\n${raw}`);

    const read = await call("awp_artifact_read", { slug: "foo" });
    expect(read.isError).toBe(false);
    expect(read.text).toContain("Version one body.");

    const out = await call("awp_artifact_write", { slug: "foo", content: "Version two body." });
    expect(out.isError).toBe(false);
    const after = await readFile(join(WS, "artifacts/foo.md"), "utf-8");
    expect(after).toMatch(/^version: 2$/m);
    expect(after).toContain("title: Foo");
    expect(after.match(/^---$/gm)).toHaveLength(2);
  });
});
