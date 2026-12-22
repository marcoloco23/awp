/**
 * The agent's document tools write through a documents-only session. A document
 * key must never land on a file that is something else: another record, a stray
 * file, tool state.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { stringifyDocument } from "@agent-workspace/utils";
import { executeToolCall } from "./tools.js";

const BROKEN = '---\ntype: [unclosed\nid: "no end quote\n---\n\nHand-written notes that must survive.\n';

let ws: string;

async function put(rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(ws, rel)), { recursive: true });
  await writeFile(join(ws, rel), content);
}

beforeEach(async () => {
  ws = join(tmpdir(), `awp-docguard-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await put(
    ".awp/workspace.json",
    JSON.stringify({
      awp: "1.0.0",
      name: "t",
      id: "urn:awp:workspace:t",
      agent: { did: "did:awp:agent", identityFile: "IDENTITY.md" },
    })
  );
  await put(
    "IDENTITY.md",
    stringifyDocument("\n# Identity\n", { awp: "1.0.0", type: "identity", name: "Original" })
  );
});

afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

describe("awp_document_write / awp_workspace_write", () => {
  const record = (type: string, id: string) => stringifyDocument("\nKept body.\n", { type, id });
  const TAKEN: [string, string][] = [
    ["artifacts/broken.md", BROKEN],
    ["artifacts/example-research.md", record("knowledge-artifact", "artifact:example-research")],
    ["contracts/example-contract.md", record("delegation-contract", "contract:example-contract")],
    ["projects/p1/tasks/t1.md", record("task", "task:p1/t1")],
    ["README.md", "# Readme\n"],
    [".awp/store/artifact-meta.json", "{}\n"],
    [".git/hooks/pre-commit", "#!/bin/sh\n"],
  ];

  for (const tool of ["awp_document_write", "awp_workspace_write"]) {
    for (const [path, content] of TAKEN) {
      it(`${tool} refuses ${path} and leaves it byte-identical`, async () => {
        await put(path, content);
        const r = await executeToolCall(ws, tool, { path, content: "new" });
        expect(r.isError).toBe(true);
        expect(String(r.result)).toContain(path);
        expect(await readFile(join(ws, path), "utf-8")).toBe(content);
      });
    }

    it(`${tool} still writes a new notes document and an existing root document`, async () => {
      const created = await executeToolCall(ws, tool, { path: "notes/plan.md", content: "the plan" });
      expect(created.isError).toBeFalsy();
      expect(await readFile(join(ws, "notes/plan.md"), "utf-8")).toContain("the plan");

      const updated = await executeToolCall(ws, tool, { path: "notes/plan.md", content: "plan v2" });
      expect(updated.isError).toBeFalsy();
      expect(await readFile(join(ws, "notes/plan.md"), "utf-8")).toContain("plan v2");

      await put("TOOLS.md", stringifyDocument("\nold tools\n", { awp: "1.0.0", type: "tools", owner: "kept" }));
      const root = await executeToolCall(ws, tool, { path: "TOOLS.md", content: "updated tools" });
      expect(String(root.result)).toBe("Updated TOOLS.md");
      const tools = await readFile(join(ws, "TOOLS.md"), "utf-8");
      expect(tools).toContain("updated tools");
      expect(tools).toContain("owner: kept");
    });
  }
});
