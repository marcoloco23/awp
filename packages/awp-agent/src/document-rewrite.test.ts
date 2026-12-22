/**
 * A document the import does not load (anything but the root documents and
 * memory/) must stay writable by one tool call after another.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { executeToolCall } from "./tools.js";

let ws: string;

beforeEach(async () => {
  ws = await mkdtemp(join(tmpdir(), "awp-docrewrite-"));
  await mkdir(join(ws, ".awp"), { recursive: true });
  await writeFile(
    join(ws, ".awp", "workspace.json"),
    JSON.stringify({
      awp: "1.0.0",
      name: "t",
      id: "urn:awp:workspace:t",
      agent: { did: "did:awp:agent", identityFile: "IDENTITY.md" },
    })
  );
});

afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

describe("writing a document twice", () => {
  // POLICY.md is a constitution file: only the human owner may write it
  const owner = { principalType: "human_owner" as const };
  const CASES: [string, Record<string, unknown>, string][] = [
    ["awp_policy_write", {}, "POLICY.md"],
    ["awp_document_write", { path: "NOTES.md" }, "NOTES.md"],
    ["awp_workspace_write", { path: "docs/plan.md" }, "docs/plan.md"],
  ];

  for (const [tool, args, path] of CASES) {
    it(`${tool} writes ${path} a second and a third time`, async () => {
      for (const content of ["first version", "second version", "third version"]) {
        const r = await executeToolCall(ws, tool, { ...args, content }, owner);
        expect(r.isError, String(r.result)).toBeFalsy();
        expect(await readFile(join(ws, path), "utf-8")).toContain(content);
      }
    });
  }
});
