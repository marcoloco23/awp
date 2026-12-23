/**
 * Where the agent's document tools may write. One rule: the key is a relative path
 * of safe segments, no segment starts with "." (no dotfile, no dot-directory at any
 * depth), the target is not a symbolic link, and the deepest existing part of the
 * path resolves to a place inside the workspace that is not under a dot-directory.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringifyDocument } from "@agent-workspace/utils";
import { executeToolCall } from "./tools.js";

let base: string;
let ws: string;
let outside: string;

// The human owner may write constitution files, so only the path rule can refuse
const owner = { principalType: "human_owner" as const };

/** Every entry under `dir`, symlinks not followed: path -> file content or link target */
async function snapshot(dir: string, prefix = ""): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of await readdir(dir)) {
    // Lock bookkeeping of the session itself
    if (/\.(lock|queue|break)$/.test(name)) continue;
    const rel = prefix ? `${prefix}/${name}` : name;
    const abs = join(dir, name);
    const info = await lstat(abs);
    if (info.isSymbolicLink()) out.set(rel, `link:${await readlink(abs)}`);
    else if (info.isDirectory()) {
      out.set(rel, "dir");
      for (const [k, v] of await snapshot(abs, rel)) out.set(k, v);
    } else out.set(rel, `file:${await readFile(abs, "utf-8")}`);
  }
  return out;
}

async function put(path: string, content: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "awp-docpath-"));
  ws = join(base, "ws");
  outside = join(base, "outside");
  await put(
    join(ws, ".awp", "workspace.json"),
    JSON.stringify({
      awp: "1.0.0",
      name: "t",
      id: "urn:awp:workspace:t",
      agent: { did: "did:awp:agent", identityFile: "IDENTITY.md" },
    })
  );
  await put(join(ws, ".git", "hooks", "README"), "hooks\n");
  await put(join(ws, "notes", "target.md"), stringifyDocument("\nInside target.\n", { awp: "1.0.0" }));
  await put(join(outside, "secret.md"), stringifyDocument("\nOutside file.\n", { awp: "1.0.0" }));
  await symlink(outside, join(ws, "out-link"), "dir");
  await symlink(join(ws, "notes"), join(ws, "in-link"), "dir");
  await symlink(join(ws, ".git", "hooks"), join(ws, "hooks-link"), "dir");
  await symlink(join(ws, ".awp"), join(ws, "state"), "dir");
  await symlink(join(ws, "notes", "target.md"), join(ws, "link-file.md"));
  await symlink(join(outside, "secret.md"), join(ws, "link-out.md"));
  await symlink(join(ws, "missing.md"), join(ws, "dangling.md"));
  await symlink(join(base, "no-such-dir"), join(ws, "dangling-dir"), "dir");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const REFUSED: string[] = [
  // dotfiles and dot-directories at any depth
  ".env",
  "a/.env",
  "notes/.env.local",
  ".npmrc",
  ".github/workflows/x.yml",
  ".git/hooks/pre-commit",
  ".git/config",
  ".GIT/hooks/pre-commit",
  ".awp/private-key.pem",
  ".awp/store/artifact-meta.json",
  ".awp/workspace.json",
  ".AWP/x.md",
  ".claude/settings.json",
  ".vscode/settings.json",
  ".ssh/authorized_keys",
  "notes/.hidden/x.md",
  "...",
  "notes/...",
  // traversal, absolute paths, separators, NUL
  "",
  "..",
  "../escape.md",
  "../outside/x.md",
  "notes/../../escape.md",
  "./notes/x.md",
  "notes/./x.md",
  "notes//x.md",
  "notes/",
  "OUTSIDE_ABSOLUTE",
  "/etc-awp-test.md",
  "notes\\..\\..\\escape.md",
  "notes\\x.md",
  "C:\\escape.md",
  "notes/x\0.md",
  // symbolic links
  "out-link/x.md",
  "out-link/deep/x.md",
  "out-link/secret.md",
  "hooks-link/pre-commit",
  "state/private-key.pem",
  "link-file.md",
  "link-out.md",
  "dangling.md",
  "dangling-dir/x.md",
];

const ALLOWED: [string, string][] = [
  ["notes/2026/plan.md", "notes/2026/plan.md"],
  ["POLICY.md", "POLICY.md"],
  ["memory/2026-01-01.md", "memory/2026-01-01.md"],
  ["NOTES.md", "NOTES.md"],
  ["docs/plan.md", "docs/plan.md"],
  ["a/b/c/d/e/f.md", "a/b/c/d/e/f.md"],
  ["notes/plan.v2.md", "notes/plan.v2.md"],
  ["notes/a..b.md", "notes/a..b.md"],
  ["notes/file with spaces.md", "notes/file with spaces.md"],
  ["notes/überblick.md", "notes/überblick.md"],
  ["日本語/メモ.md", "日本語/メモ.md"],
  ["notes/-dash.md", "notes/-dash.md"],
  ["notes/~tilde.md", "notes/~tilde.md"],
  ["plain", "plain"],
  ["notes/target.md", "notes/target.md"],
  ["in-link/via-inside.md", "notes/via-inside.md"],
];

describe("agent document write path rule", () => {
  for (const tool of ["awp_document_write", "awp_workspace_write"]) {
    for (const raw of REFUSED) {
      it(`${tool} refuses ${JSON.stringify(raw)} and writes nothing anywhere`, async () => {
        const key = raw === "OUTSIDE_ABSOLUTE" ? join(outside, "abs.md") : raw;
        const before = await snapshot(base);
        const r = await executeToolCall(ws, tool, { path: key, content: "planted" }, owner);
        expect(r.isError, String(r.result)).toBe(true);
        expect(await snapshot(base)).toEqual(before);
      });
    }

    for (const [key, landsAt] of ALLOWED) {
      it(`${tool} writes ${key}`, async () => {
        const outsideBefore = await snapshot(outside);
        const r = await executeToolCall(ws, tool, { path: key, content: "written here" }, owner);
        expect(r.isError, String(r.result)).toBeFalsy();
        expect(await readFile(join(ws, landsAt), "utf-8")).toContain("written here");
        expect(await snapshot(outside)).toEqual(outsideBefore);
      });
    }
  }

  it("covers at least forty paths", () => {
    expect(REFUSED.length + ALLOWED.length).toBeGreaterThanOrEqual(40);
  });
});
