/**
 * A local file that exists but cannot be read is not a free slot: a pull must
 * never write over it.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringifyDocument } from "@agent-workspace/utils";
import { addRemote } from "./remote-registry.js";
import { SyncEngine } from "./sync-engine.js";
import { scanLocalArtifacts } from "./operations/artifact-sync.js";
import { exportSignals, importSignals } from "./operations/signal-sync.js";

const BROKEN = '---\ntype: [unclosed\nid: "no end quote\n---\n\nHand-written notes that must survive.\n';
const NOW = "2026-06-01T00:00:00.000Z";

async function makeWorkspace(name: string): Promise<string> {
  const dir = join(tmpdir(), `awp-sync-unreadable-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(dir, ".awp"), { recursive: true });
  await mkdir(join(dir, "artifacts"), { recursive: true });
  await mkdir(join(dir, "reputation"), { recursive: true });
  await writeFile(
    join(dir, ".awp", "workspace.json"),
    JSON.stringify({ awp: "1.0.0", name, agent: { did: `did:awp:${name}`, identityFile: "IDENTITY.md" } })
  );
  return dir;
}

const artifact = (slug: string, version = 1) =>
  stringifyDocument(`Body of ${slug}.\n`, {
    awp: "1.0.0",
    smp: "1.0.0",
    type: "knowledge-artifact",
    id: `artifact:${slug}`,
    title: slug,
    authors: ["did:awp:author"],
    version,
    created: NOW,
    lastModified: NOW,
    modifiedBy: "did:awp:author",
    provenance: [],
  });

let local: string;
let remote: string;

beforeEach(async () => {
  local = await makeWorkspace("local");
  remote = await makeWorkspace("remote");
  await addRemote(local, "peer", { url: remote, transport: "local-fs" });
});
afterEach(async () => {
  await rm(local, { recursive: true, force: true });
  await rm(remote, { recursive: true, force: true });
});

describe("artifact pull over an unreadable local file", () => {
  const UNREADABLE: [string, string | Uint8Array][] = [
    ["broken YAML", BROKEN],
    ["a NUL byte", "---\ntype: knowledge-artifact\nversion: 1\n---\nbefore\0after\n"],
    ["invalid UTF-8", Uint8Array.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a])],
  ];

  for (const [label, content] of UNREADABLE) {
    it(`${label}: the scan records it, diff and pull refuse it, the rest of the pull continues`, async () => {
      await writeFile(join(local, "artifacts", "foo.md"), content);
      await writeFile(join(remote, "artifacts", "foo.md"), artifact("foo"));
      await writeFile(join(remote, "artifacts", "bar.md"), artifact("bar"));
      const before = await readFile(join(local, "artifacts", "foo.md"));

      const scanned = await scanLocalArtifacts(local);
      expect(scanned).toEqual([
        { slug: "foo", version: 0, lastModified: "", unreadable: expect.any(String) },
      ]);

      const engine = new SyncEngine(local);
      const diff = await engine.diff("peer", "pull");
      expect(diff.find((e) => e.slug === "foo")).toMatchObject({ action: "skip", refused: true });
      expect(diff.find((e) => e.slug === "foo")?.reason).toContain("could not be read");

      for (const dryRun of [true, false]) {
        const result = await engine.pull("peer", { dryRun });
        expect(result.imported).toEqual(["bar"]);
        expect(result.updated).toEqual([]);
        expect(result.skipped).toEqual(["foo"]);
        expect(result.refused).toEqual([
          { slug: "foo", reason: expect.stringContaining("artifacts/foo.md could not be read") },
        ]);
      }
      expect(before.equals(await readFile(join(local, "artifacts", "foo.md")))).toBe(true);
      expect(await readFile(join(local, "artifacts", "bar.md"), "utf-8")).toContain("Body of bar.");

      // Still refused on the next pull, and nothing is recorded as synced for it
      const again = await engine.pull("peer");
      expect(again.imported).toEqual([]);
      expect(again.refused?.map((r) => r.slug)).toEqual(["foo"]);
      expect(before.equals(await readFile(join(local, "artifacts", "foo.md")))).toBe(true);
    });
  }

  it("an unreadable local artifact is not pushed", async () => {
    await writeFile(join(local, "artifacts", "foo.md"), BROKEN);
    await writeFile(join(local, "artifacts", "ok.md"), artifact("ok"));

    const engine = new SyncEngine(local);
    expect((await engine.diff("peer", "push")).map((e) => e.slug)).toEqual(["ok"]);
    await engine.push("peer");
    await expect(readFile(join(remote, "artifacts", "foo.md"))).rejects.toThrow(/ENOENT/);
  });

  it("a healthy pull reports nothing refused", async () => {
    await writeFile(join(remote, "artifacts", "bar.md"), artifact("bar"));
    const result = await new SyncEngine(local).pull("peer");
    expect(result.imported).toEqual(["bar"]);
    expect(result.refused).toEqual([]);
  });
});

describe("signal pull with an unreadable local profile", () => {
  async function remoteBatch() {
    await writeFile(
      join(remote, "reputation", "subj.md"),
      stringifyDocument("\n# Profile\n", {
        awp: "1.0.0",
        rdp: "1.0.0",
        type: "reputation-profile",
        id: "reputation:subj",
        agentDid: "did:awp:subj",
        agentName: "subj",
        lastUpdated: NOW,
        dimensions: {},
        signals: [{ source: "did:awp:remote", dimension: "reliability", score: 0.9, timestamp: NOW }],
      })
    );
    const batch = await exportSignals(remote, "1900-01-01T00:00:00Z");
    expect(batch.signals.length).toBe(1);
    return batch;
  }

  it("refuses to create the profile over an unreadable file at its path", async () => {
    const batch = await remoteBatch();
    // importSignals would create reputation/did-awp-subj.md for this subject
    await writeFile(join(local, "reputation", "did-awp-subj.md"), BROKEN);

    const result = await importSignals(local, batch);
    expect(result.heldBack).toEqual([
      {
        subjectDid: "did:awp:subj",
        reason: expect.stringMatching(/reputation\/did-awp-subj\.md/),
      },
    ]);
    expect(await readFile(join(local, "reputation", "did-awp-subj.md"), "utf-8")).toBe(BROKEN);
  });

  it("an unreadable profile under another name is left byte-identical and no second profile is created", async () => {
    const batch = await remoteBatch();
    await writeFile(join(local, "reputation", "subj.md"), BROKEN);

    const result = await importSignals(local, batch);
    expect(result.unreadable.map((f) => f.path)).toEqual(["reputation/subj.md"]);
    expect(result.heldBack.map((h) => h.subjectDid)).toEqual(["did:awp:subj"]);
    expect(await readFile(join(local, "reputation", "subj.md"), "utf-8")).toBe(BROKEN);
    await expect(readFile(join(local, "reputation", "did-awp-subj.md"))).rejects.toThrow(/ENOENT/);
  });
});
