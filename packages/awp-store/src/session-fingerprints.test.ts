/**
 * A mutating Markdown session fingerprints the files of its own sections and no
 * others: an unrelated file under `.awp/store/` can be large and is never read.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readPaths: string[] = [];

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = ((path: unknown, ...rest: unknown[]) => {
    if (typeof path === "string") readPaths.push(path);
    return (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

const { MarkdownConflictError } = await import("./markdown-snapshot.js");
const { withWorkspaceStore } = await import("./workspace-session.js");

const NOW = "2026-06-01T00:00:00.000Z";
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "awp-fingerprints-"));
  await mkdir(join(root, ".awp", "store"), { recursive: true });
  await mkdir(join(root, "artifacts"));
  await writeFile(join(root, ".awp", "store", "events.jsonl"), '{"not":"read"}\n');
  await writeFile(join(root, ".awp", "store", "approvals.json"), "[]\n");
  await writeFile(join(root, ".awp", "store", "artifact-meta.json"), '{"a":{"scope":"team"}}\n');
  await writeFile(join(root, ".awp", "store", "unrelated-large-file.bin"), "x".repeat(1000));
  await writeFile(join(root, ".awp", "workspace.json"), "{}\n");
  await writeFile(join(root, ".awp", "notes.txt"), "not the manifest\n");
  readPaths.length = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const readUnderAwp = (): string[] =>
  [...new Set(readPaths.map((path) => relative(root, path)))]
    .filter((path) => path.startsWith(".awp") && !path.includes("store.sync.lock"))
    .sort();

describe("what a mutating session reads under .awp/", () => {
  it("a memory-only session reads nothing there", async () => {
    await withWorkspaceStore(
      root,
      (store) =>
        store.documents.upsert({
          key: "memory/2026-06-01.md",
          docType: "memory-daily",
          frontmatter: { awp: "1.0.0" },
          body: "\nentry\n",
          updatedAt: NOW,
        }),
      { mutate: true, sections: ["memory"], ignoreEnvStore: true }
    );
    expect(readUnderAwp()).toEqual([]);
  });

  it("an artifacts-only session reads its own sidecar and nothing else", async () => {
    await withWorkspaceStore(root, async () => {}, {
      mutate: true,
      sections: ["artifacts"],
      ignoreEnvStore: true,
    });
    expect(readUnderAwp()).toEqual([join(".awp", "store", "artifact-meta.json")]);
  });

  it("a manifest-only session reads the manifest and no other file in .awp/", async () => {
    await withWorkspaceStore(root, async () => {}, {
      mutate: true,
      sections: ["manifest"],
      ignoreEnvStore: true,
    });
    expect(readUnderAwp()).toEqual([join(".awp", "workspace.json")]);
  });

  it("still sees an edit to the collection file of a selected section", async () => {
    const session = withWorkspaceStore(
      root,
      async (store) => {
        await store.approvals.create({
          id: "approval-1",
          actorDid: "did:awp:agent-a",
          capability: "org.spawn",
          toolName: "spawn_agent",
          toolArgs: {},
          irreversible: true,
          approver: "user:owner",
          escalationPath: ["user:owner"],
          status: "pending",
          createdAt: NOW,
        });
        await writeFile(join(root, ".awp", "store", "approvals.json"), '[{"id":"by-hand"}]\n');
      },
      { mutate: true, sections: ["approvals"], ignoreEnvStore: true }
    );
    await expect(session).rejects.toThrow(MarkdownConflictError);
  });
});
