/**
 * Sync never writes over a file it could not read, on either side, and never over a
 * file whose name differs only by case: it reports the artifact as refused instead.
 * Signal sync syncs the readable reputation profiles and reports the others, keeping
 * its watermark so no signal is lost; no second profile is created for a subject.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringifyDocument } from "@agent-workspace/utils";
import { addRemote } from "./remote-registry.js";
import { SyncEngine } from "./sync-engine.js";
import { computeArtifactDiff, loadSyncState, saveSyncState } from "./sync-state.js";
import { importSignals, exportSignals } from "./operations/signal-sync.js";

const BROKEN = '---\ntype: [unclosed\nid: "no end quote\n---\n\nHand-written notes that must survive.\n';
const NOW = "2026-06-01T00:00:00.000Z";
const LATER = "2026-06-02T00:00:00.000Z";

async function makeWorkspace(name: string): Promise<string> {
  const dir = join(tmpdir(), `awp-sync-refusals-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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
  stringifyDocument(`Body of ${slug} v${version}.\n`, {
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

const profile = (did: string, source: string, timestamp = NOW) =>
  stringifyDocument("\n# Profile\n", {
    awp: "1.0.0",
    rdp: "1.0.0",
    type: "reputation-profile",
    id: `reputation:${did.replace(/[^a-z0-9]/g, "-")}`,
    agentDid: did,
    agentName: did,
    lastUpdated: timestamp,
    dimensions: {},
    signals: [{ source, dimension: "reliability", score: 0.9, timestamp }],
  });

/** Contents a file can have that sync must not take for a record */
const UNREADABLE: [string, string | Uint8Array | null][] = [
  ["broken YAML", BROKEN],
  ["a NUL byte", "---\ntype: knowledge-artifact\nversion: 1\n---\nbefore\0after\n"],
  [
    "invalid UTF-8",
    Uint8Array.from([...Buffer.from("---\ntype: knowledge-artifact\nversion: 1\n---\nnotes "), 0xff, 0x0a]),
  ],
  ["no frontmatter", "Plain notes, not an AWP record.\n"],
  ["a dangling symlink", null],
];

async function put(path: string, content: string | Uint8Array | null): Promise<void> {
  if (content === null) await symlink(join(path, "..", "missing-target.md"), path);
  else await writeFile(path, content);
}

/** Bytes of a file, or of the link itself for a symlink */
async function snapshot(path: string): Promise<string> {
  const stat = await lstat(path);
  return stat.isSymbolicLink() ? "symlink" : (await readFile(path)).toString("hex");
}

/** Record `slug` as synced at version 1 on both sides */
async function markSynced(workspace: string, ...slugs: string[]): Promise<void> {
  const state = await loadSyncState(workspace, "peer");
  for (const slug of slugs) {
    state.artifacts[slug] = { localVersionAtSync: 1, remoteVersionAtSync: 1, lastSyncedAt: NOW };
  }
  await saveSyncState(workspace, "peer", state);
}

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

describe("artifact push over a remote file that is not a readable record", () => {
  for (const [label, content] of UNREADABLE) {
    it(`${label}: refused and left as it was, the rest of the push continues`, async () => {
      await markSynced(local, "foo");
      await writeFile(join(local, "artifacts", "foo.md"), artifact("foo", 2));
      await writeFile(join(local, "artifacts", "ok.md"), artifact("ok"));
      await put(join(remote, "artifacts", "foo.md"), content);
      const before = await snapshot(join(remote, "artifacts", "foo.md"));

      const engine = new SyncEngine(local);
      for (const dryRun of [true, false]) {
        const result = await engine.push("peer", { dryRun });
        expect(result.updated).toEqual(["ok"]);
        expect(result.refused).toEqual([
          { slug: "foo", reason: expect.stringContaining("Remote artifacts/foo.md could not be read") },
        ]);
      }
      expect(await snapshot(join(remote, "artifacts", "foo.md"))).toBe(before);
      expect(await readFile(join(remote, "artifacts", "ok.md"), "utf-8")).toContain("Body of ok");
      // Nothing is recorded as pushed for it
      expect((await loadSyncState(local, "peer")).artifacts.foo.localVersionAtSync).toBe(1);
    });
  }
});

describe("artifact pull over a synced local file that is no longer a readable record", () => {
  for (const [label, content] of UNREADABLE) {
    it(`${label}: refused and left as it was`, async () => {
      await markSynced(local, "foo");
      await put(join(local, "artifacts", "foo.md"), content);
      await writeFile(join(remote, "artifacts", "foo.md"), artifact("foo", 2));
      await writeFile(join(remote, "artifacts", "bar.md"), artifact("bar"));
      const before = await snapshot(join(local, "artifacts", "foo.md"));

      const result = await new SyncEngine(local).pull("peer");
      expect(result.imported).toEqual(["bar"]);
      expect(result.updated).toEqual([]);
      expect(result.refused).toEqual([
        { slug: "foo", reason: expect.stringContaining("Local artifacts/foo.md could not be read") },
      ]);
      expect(await snapshot(join(local, "artifacts", "foo.md"))).toBe(before);
    });
  }
});

describe("artifact names that differ only by case", () => {
  it("pull refuses a remote artifact whose name differs only by case from a local one", async () => {
    await writeFile(join(local, "artifacts", "my-caps.md"), artifact("my-caps"));
    await writeFile(join(remote, "artifacts", "MY-CAPS.md"), artifact("MY-CAPS", 3));
    const before = await readFile(join(local, "artifacts", "my-caps.md"), "utf-8");

    const result = await new SyncEngine(local).pull("peer");
    expect(result.imported).toEqual([]);
    expect(result.refused).toEqual([
      { slug: "MY-CAPS", reason: expect.stringContaining("differs only by case from local artifacts/my-caps.md") },
    ]);
    expect(await readdir(join(local, "artifacts"))).toEqual(["my-caps.md"]);
    expect(await readFile(join(local, "artifacts", "my-caps.md"), "utf-8")).toBe(before);
  });

  it("push refuses a local artifact whose name differs only by case from a remote one", async () => {
    await writeFile(join(local, "artifacts", "MY-CAPS.md"), artifact("MY-CAPS", 3));
    await writeFile(join(remote, "artifacts", "my-caps.md"), artifact("my-caps"));
    const before = await readFile(join(remote, "artifacts", "my-caps.md"), "utf-8");

    // Also when a slug pattern hides the remote name
    for (const slugPattern of [undefined, "MY-*"]) {
      const result = await new SyncEngine(local).push("peer", { slugPattern });
      expect(result.updated).toEqual([]);
      expect(result.refused).toEqual([
        { slug: "MY-CAPS", reason: expect.stringContaining("differs only by case from remote artifacts/my-caps.md") },
      ]);
    }
    expect(await readdir(join(remote, "artifacts"))).toEqual(["my-caps.md"]);
    expect(await readFile(join(remote, "artifacts", "my-caps.md"), "utf-8")).toBe(before);
  });

  it("two names in one batch that differ only by case: the second is refused", () => {
    const state = {
      version: 1,
      remote: "peer",
      lastSync: NOW,
      artifacts: {},
      signals: { lastSyncedTimestamp: NOW, signalCount: 0 },
    };
    const meta = (slug: string) => ({ slug, version: 1, lastModified: NOW, authors: [] });

    const pull = computeArtifactDiff([], [meta("Foo"), meta("foo")], state, "pull");
    expect(pull.map((e) => [e.slug, e.action, e.refused ?? false])).toEqual([
      ["Foo", "import", false],
      ["foo", "skip", true],
    ]);

    const push = computeArtifactDiff(
      [
        { slug: "Foo", version: 1, lastModified: NOW },
        { slug: "foo", version: 1, lastModified: NOW },
      ],
      [],
      state,
      "push"
    );
    expect(push.map((e) => [e.slug, e.action, e.refused ?? false])).toEqual([
      ["Foo", "push", false],
      ["foo", "skip", true],
    ]);
  });
});

describe("signal sync with a reputation profile that is not readable", () => {
  /** Signals in a profile, by source and timestamp */
  async function signalsIn(path: string): Promise<string[]> {
    const raw = await readFile(path, "utf-8");
    return [...raw.matchAll(/source: (\S+)\n\s+dimension: \S+\n\s+score: \S+\n\s+timestamp: (\S+)/g)].map(
      (m) => `${m[1]}@${m[2]}`
    );
  }
  const EPOCH = new Date(0).toISOString();

  for (const [label, content] of UNREADABLE.filter(([label]) => label !== "no frontmatter")) {
    it(`pull: a remote profile with ${label} is reported, the readable ones sync, none is lost`, async () => {
      await writeFile(join(remote, "reputation", "subj.md"), profile("did:awp:subj", "did:awp:remote"));
      await put(join(remote, "reputation", "other.md"), content);

      const engine = new SyncEngine(local);
      const first = await engine.pullSignals("peer");
      expect(first.imported).toBe(1);
      expect(first.unreadable.map((f) => f.path)).toEqual(["remote:reputation/other.md"]);
      // The watermark stays, so other.md's signals are pulled once it is fixed
      expect((await loadSyncState(local, "peer")).signals.pulledThrough).toBe(EPOCH);

      await rm(join(remote, "reputation", "other.md"));
      await writeFile(join(remote, "reputation", "other.md"), profile("did:awp:other", "did:awp:remote", LATER));
      const second = await engine.pullSignals("peer");
      expect(second).toMatchObject({ imported: 1, unreadable: [], heldBack: [] });
      expect((await loadSyncState(local, "peer")).signals.pulledThrough).not.toBe(EPOCH);
      // No signal twice
      const files = (await readdir(join(local, "reputation"))).sort();
      expect(files).toEqual(["did-awp-other.md", "did-awp-subj.md"]);
      expect(await signalsIn(join(local, "reputation", "did-awp-subj.md"))).toEqual([`did:awp:remote@${NOW}`]);
      expect(await signalsIn(join(local, "reputation", "did-awp-other.md"))).toEqual([`did:awp:remote@${LATER}`]);
    });

    it(`push: a local profile with ${label} is reported, the readable ones sync, none is lost`, async () => {
      await writeFile(join(local, "reputation", "subj.md"), profile("did:awp:subj", "did:awp:local"));
      await put(join(local, "reputation", "other.md"), content);

      const engine = new SyncEngine(local);
      const first = await engine.pushSignals("peer");
      expect(first.imported).toBe(1);
      expect(first.unreadable.map((f) => f.path)).toEqual(["reputation/other.md"]);
      expect((await loadSyncState(local, "peer")).signals.pushedThrough).toBe(EPOCH);

      await rm(join(local, "reputation", "other.md"));
      await writeFile(join(local, "reputation", "other.md"), profile("did:awp:other", "did:awp:local", LATER));
      expect(await engine.pushSignals("peer")).toMatchObject({ imported: 1, unreadable: [], heldBack: [] });
      expect(await signalsIn(join(remote, "reputation", "did-awp-subj.md"))).toEqual([`did:awp:local@${NOW}`]);
      expect(await signalsIn(join(remote, "reputation", "did-awp-other.md"))).toEqual([`did:awp:local@${LATER}`]);
    });

    it(`import: a profile with ${label} under another name holds the subject back, no second profile`, async () => {
      await writeFile(join(remote, "reputation", "subj.md"), profile("did:awp:subj", "did:awp:remote"));
      const batch = await exportSignals(remote, "1900-01-01T00:00:00Z");
      await put(join(local, "reputation", "subj.md"), content);
      const before = await snapshot(join(local, "reputation", "subj.md"));

      const result = await importSignals(local, batch);
      expect(result.imported).toBe(0);
      expect(result.unreadable.map((f) => f.path)).toEqual(["reputation/subj.md"]);
      expect(result.heldBack.map((h) => h.subjectDid)).toEqual(["did:awp:subj"]);
      expect(await readdir(join(local, "reputation"))).toEqual(["subj.md"]);
      expect(await snapshot(join(local, "reputation", "subj.md"))).toBe(before);
    });
  }

  it("a plain-text file without frontmatter is skipped with a note, and the watermark moves", async () => {
    await writeFile(join(remote, "reputation", "subj.md"), profile("did:awp:subj", "did:awp:remote"));
    await writeFile(join(remote, "reputation", "README.md"), "Notes about these profiles.\n");
    await writeFile(join(local, "reputation", "README.md"), "Local notes.\n");

    const result = await new SyncEngine(local).pullSignals("peer");
    expect(result).toMatchObject({
      imported: 1,
      unreadable: [],
      heldBack: [],
      notRecords: ["remote:reputation/README.md", "reputation/README.md"],
    });
    expect((await loadSyncState(local, "peer")).signals.pulledThrough).not.toBe(EPOCH);
    expect(await readFile(join(local, "reputation", "README.md"), "utf-8")).toBe("Local notes.\n");
  });

  it("a sync that imports nothing leaves every profile byte-identical", async () => {
    await writeFile(join(remote, "reputation", "subj.md"), profile("did:awp:subj", "did:awp:remote"));
    await writeFile(join(remote, "reputation", "other.md"), BROKEN);
    const engine = new SyncEngine(local);
    expect((await engine.pullSignals("peer")).imported).toBe(1);
    const before = await readFile(join(local, "reputation", "did-awp-subj.md"));
    // The broken file holds the watermark, so the same signal comes again
    expect((await engine.pullSignals("peer")).imported).toBe(0);
    expect((await readFile(join(local, "reputation", "did-awp-subj.md"))).equals(before)).toBe(true);
  });

  it("a pull does not move the push watermark: a signal logged before a pull is still pushed", async () => {
    await writeFile(join(local, "reputation", "bob.md"), profile("did:awp:bob", "did:awp:local"));
    await writeFile(join(remote, "reputation", "alice.md"), profile("did:awp:alice", "did:awp:remote", LATER));
    const engine = new SyncEngine(local);
    expect((await engine.pullSignals("peer")).imported).toBe(1);
    expect((await engine.pushSignals("peer")).imported).toBe(1);
    expect(await signalsIn(join(remote, "reputation", "did-awp-bob.md"))).toEqual([`did:awp:local@${NOW}`]);
  });

  it("signals of a local profile unreadable during a push arrive after a pull and the repair", async () => {
    const carol = profile("did:awp:carol", "did:awp:local");
    await writeFile(join(local, "reputation", "carol.md"), BROKEN);
    const engine = new SyncEngine(local);
    expect((await engine.pushSignals("peer")).unreadable.map((f) => f.path)).toEqual(["reputation/carol.md"]);

    // A pull while the file is still broken: the receiving side's unreadable file holds its watermark too
    await writeFile(join(remote, "reputation", "alice.md"), profile("did:awp:alice", "did:awp:remote", LATER));
    const pull = await engine.pullSignals("peer");
    expect(pull.unreadable.map((f) => f.path)).toEqual(["reputation/carol.md"]);
    expect((await loadSyncState(local, "peer")).signals.pulledThrough).toBe(EPOCH);

    await writeFile(join(local, "reputation", "carol.md"), carol);
    expect(await engine.pushSignals("peer")).toMatchObject({ imported: 1, unreadable: [] });
    expect(await signalsIn(join(remote, "reputation", "did-awp-carol.md"))).toEqual([`did:awp:local@${NOW}`]);
    expect((await engine.pullSignals("peer")).unreadable).toEqual([]);
    expect((await loadSyncState(local, "peer")).signals.pulledThrough).not.toBe(EPOCH);
  });

  it("a state file with the single watermark of 0.11 starts both directions there", async () => {
    const state = await loadSyncState(local, "peer");
    await saveSyncState(local, "peer", {
      ...state,
      signals: { lastSyncedTimestamp: LATER, signalCount: 3 },
    });
    // Older than the 0.11 watermark: neither direction syncs it again
    await writeFile(join(local, "reputation", "bob.md"), profile("did:awp:bob", "did:awp:local", NOW));
    await writeFile(join(remote, "reputation", "alice.md"), profile("did:awp:alice", "did:awp:remote", NOW));
    const engine = new SyncEngine(local);
    expect((await engine.pullSignals("peer")).imported).toBe(0);
    expect((await engine.pushSignals("peer")).imported).toBe(0);
    const after = (await loadSyncState(local, "peer")).signals;
    expect(after.pulledThrough && after.pulledThrough > LATER).toBe(true);
    // An empty push leaves its watermark where it was
    expect(after.pushedThrough).toBe(LATER);
    // Kept for older versions reading the same file: the earlier of the two
    expect(after.lastSyncedTimestamp).toBe(LATER);
  });

  it("import: a profile of the subject with invalid UTF-8 is not rewritten", async () => {
    await writeFile(join(remote, "reputation", "subj.md"), profile("did:awp:subj", "did:awp:remote"));
    const batch = await exportSignals(remote, "1900-01-01T00:00:00Z");
    const bytes = Buffer.concat([
      Buffer.from(profile("did:awp:subj", "did:awp:local", LATER)),
      Buffer.from([0xff, 0x0a]),
    ]);
    await writeFile(join(local, "reputation", "subj.md"), bytes);

    const result = await importSignals(local, batch);
    expect(result.unreadable.map((f) => f.path)).toEqual(["reputation/subj.md"]);
    expect(result.heldBack.map((h) => h.subjectDid)).toEqual(["did:awp:subj"]);
    expect((await readFile(join(local, "reputation", "subj.md"))).equals(bytes)).toBe(true);
  });
});
