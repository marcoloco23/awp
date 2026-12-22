/**
 * Path-safety tests for the Markdown workspace boundary: a slug, id or document
 * key supplied by a caller must never make a write land outside its folder.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportMarkdown } from "./markdown-snapshot.js";
import { SqliteStore } from "./sqlite-store.js";
import type {
  ArtifactRecord,
  ContractRecord,
  OrgRecord,
  ProjectRecord,
  ReputationRecord,
  SocietyStore,
  SwarmRecord,
  TaskRecord,
} from "./types.js";
import { withWorkspaceStore } from "./workspace-session.js";

const NOW = "2026-06-01T00:00:00.000Z";
const TRAVERSAL_SLUGS = ["../escape", "../../escape", "../IDENTITY", "/abs/escape", "nested/slug", ".."];

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Create `<outer>/inner/ws` so `../../x` still lands inside the watched `outer` dir. */
async function makeWorkspace(): Promise<{ outer: string; ws: string }> {
  const outer = await mkdtemp(join(tmpdir(), "awp-slug-safety-"));
  tempDirs.push(outer);
  const ws = join(outer, "inner", "ws");
  await mkdir(join(ws, ".awp"), { recursive: true });
  await writeFile(join(ws, ".awp", "workspace.json"), JSON.stringify({ awp: "1.0.0", name: "t" }));
  await writeFile(join(ws, "IDENTITY.md"), "---\ntype: identity\nname: Original\n---\n\n# Identity\n");
  return { outer, ws };
}

/** Every file under `dir` (relative path -> content), ignoring lock files. */
async function snapshotTree(dir: string, root = dir): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(out, await snapshotTree(full, root));
    } else if (!entry.name.endsWith(".lock") && !entry.name.endsWith(".sync")) {
      out[relative(root, full)] = await readFile(full, "utf-8");
    }
  }
  return out;
}

const fm = <T>(value: Record<string, unknown>): T => value as unknown as T;

const artifact = (slug: string): ArtifactRecord => ({
  slug,
  frontmatter: fm({ type: "knowledge-artifact", id: `artifact:${slug}`, title: "pwn", version: 1 }),
  body: "pwn",
  updatedAt: NOW,
});
const org = (slug: string): OrgRecord => ({
  slug,
  frontmatter: fm({ type: "organization", id: `org:${slug}`, kind: "org", status: "active" }),
  body: "pwn",
  updatedAt: NOW,
});
const contract = (slug: string): ContractRecord => ({
  slug,
  frontmatter: fm({
    type: "delegation-contract",
    id: `contract:${slug}`,
    status: "active",
    delegator: "did:awp:a",
    delegate: "did:awp:b",
    delegateSlug: "b",
  }),
  body: "pwn",
  updatedAt: NOW,
});
const reputation = (slug: string): ReputationRecord => ({
  slug,
  frontmatter: fm({ type: "reputation-profile", id: `reputation:${slug}`, agentDid: "did:awp:b" }),
  body: "pwn",
  updatedAt: NOW,
});
const project = (slug: string): ProjectRecord => ({
  slug,
  frontmatter: fm({ type: "project", id: `project:${slug}`, status: "active" }),
  body: "pwn",
  updatedAt: NOW,
});
const task = (projectSlug: string, taskSlug: string): TaskRecord => ({
  projectSlug,
  taskSlug,
  frontmatter: fm({ type: "task", id: `task:${projectSlug}/${taskSlug}`, status: "pending" }),
  body: "pwn",
  updatedAt: NOW,
});
const swarm = (slug: string): SwarmRecord => ({
  slug,
  frontmatter: fm({ type: "swarm", id: `swarm:${slug}`, status: "active" }),
  body: "pwn",
  updatedAt: NOW,
});

type Write = (store: SocietyStore, bad: string) => Promise<unknown>;

const SLUG_WRITES: Record<string, Write> = {
  artifact: (store, bad) => store.artifacts.upsert(artifact(bad)),
  org: (store, bad) => store.orgs.upsert(org(bad)),
  contract: (store, bad) => store.contracts.upsert(contract(bad)),
  reputation: (store, bad) => store.reputation.upsert(reputation(bad)),
  project: (store, bad) => store.projects.upsert(project(bad)),
  "task slug": (store, bad) => store.tasks.upsert(task("ok", bad)),
  "task project slug": (store, bad) => store.tasks.upsert(task(bad, "ok")),
  swarm: (store, bad) => store.swarms.upsert(swarm(bad)),
  "memory date key": (store, bad) =>
    store.documents.upsert({
      key: `memory/${bad}.md`,
      docType: "memory-daily",
      frontmatter: { type: "memory-daily" },
      body: "pwn",
      updatedAt: NOW,
    }),
  "experiment id": (store, bad) =>
    store.experiments.upsert({
      experimentId: bad,
      societyId: "soc",
      manifestoId: "m",
      startedAt: NOW,
      endedAt: NOW,
      totalCycles: 0,
      data: { experimentId: bad },
    }),
  "experiment society id": (store, bad) =>
    store.experiments.upsert({
      experimentId: "exp",
      societyId: bad,
      manifestoId: "m",
      startedAt: NOW,
      endedAt: NOW,
      totalCycles: 0,
      data: { experimentId: "exp" },
    }),
  "society id": (store, bad) =>
    store.societies.upsert({
      id: bad,
      manifestoId: "m",
      createdAt: NOW,
      status: "active",
      agents: [],
      currentCycle: 0,
    }),
};

describe("workspace writes reject path-unsafe slugs", () => {
  for (const [label, write] of Object.entries(SLUG_WRITES)) {
    it(`${label}: rejects traversal, absolute and separator values and writes nothing`, async () => {
      const { outer, ws } = await makeWorkspace();
      const before = await snapshotTree(outer);

      for (const bad of TRAVERSAL_SLUGS) {
        // "memory/nested/slug.md" and "memory/...md" are plain keys inside memory/, not traversals.
        if (label === "memory date key" && (bad === "nested/slug" || bad === "..")) continue;
        await expect(
          withWorkspaceStore(ws, (store) => write(store, bad), { mutate: true })
        ).rejects.toThrow(/Invalid/);
        expect(await snapshotTree(outer)).toEqual(before);
      }
    });
  }

  it("still writes valid slugs into their own folders", async () => {
    const { ws } = await makeWorkspace();
    await withWorkspaceStore(
      ws,
      async (store) => {
        await store.artifacts.upsert(artifact("llm-context-research"));
        await store.projects.upsert(project("p1"));
        await store.tasks.upsert(task("p1", "t-1"));
        await store.documents.upsert({
          key: "memory/2026-06-01.md",
          docType: "memory-daily",
          frontmatter: { type: "memory-daily" },
          body: "ok",
          updatedAt: NOW,
        });
      },
      { mutate: true }
    );
    const tree = await snapshotTree(ws);
    expect(Object.keys(tree)).toEqual(
      expect.arrayContaining([
        "artifacts/llm-context-research.md",
        "projects/p1.md",
        "projects/p1/tasks/t-1.md",
        "memory/2026-06-01.md",
      ])
    );
  });

  it("reads with a traversal slug return not-found and touch nothing outside", async () => {
    const { outer, ws } = await makeWorkspace();
    const before = await snapshotTree(outer);
    const found = await withWorkspaceStore(ws, async (store) => [
      await store.artifacts.get("../IDENTITY"),
      await store.projects.get("../../escape"),
      await store.tasks.get("../..", "../IDENTITY"),
      await store.documents.get("memory/../IDENTITY.md"),
      await store.experiments.get("../..", "../../x"),
    ]);
    expect(found).toEqual([null, null, null, null, null]);
    expect(await snapshotTree(outer)).toEqual(before);
  });
});

describe("exportMarkdown refuses to build paths from unsafe stored records", () => {
  /** A store whose list() calls return records that bypassed upsert validation. */
  async function storeListing(overrides: Partial<SocietyStore>): Promise<SocietyStore> {
    const base = new SqliteStore({ path: ":memory:" });
    await base.initialize();
    return Object.assign(Object.create(base) as SocietyStore, overrides);
  }

  const cases: Record<string, (bad: string) => Partial<SocietyStore>> = {
    artifact: (bad) => ({ artifacts: fm({ list: async () => [artifact(bad)] }) }),
    org: (bad) => ({ orgs: fm({ list: async () => [org(bad)] }) }),
    contract: (bad) => ({ contracts: fm({ list: async () => [contract(bad)] }) }),
    reputation: (bad) => ({ reputation: fm({ list: async () => [reputation(bad)] }) }),
    project: (bad) => ({ projects: fm({ list: async () => [project(bad)] }) }),
    "task slug": (bad) => ({ tasks: fm({ list: async () => [task("ok", bad)] }) }),
    "task project slug": (bad) => ({ tasks: fm({ list: async () => [task(bad, "ok")] }) }),
    swarm: (bad) => ({ swarms: fm({ list: async () => [swarm(bad)] }) }),
    document: (bad) => ({
      documents: fm({
        list: async () => [
          { key: `memory/${bad}.md`, docType: "memory-daily", frontmatter: {}, body: "pwn", updatedAt: NOW },
        ],
      }),
    }),
    experiment: (bad) => ({
      societies: fm({ list: async () => [] }),
      experiments: fm({
        list: async () => [
          {
            experimentId: bad,
            societyId: "soc",
            manifestoId: "m",
            startedAt: NOW,
            endedAt: NOW,
            totalCycles: 0,
            data: {},
          },
        ],
      }),
    }),
  };

  for (const [label, makeOverrides] of Object.entries(cases)) {
    it(`${label}: throws and writes nothing outside the workspace`, async () => {
      const { outer, ws } = await makeWorkspace();
      const before = await snapshotTree(outer);
      for (const bad of ["../escape", "../../escape", "../IDENTITY"]) {
        const store = await storeListing(makeOverrides(bad));
        try {
          await expect(exportMarkdown(store, ws)).rejects.toThrow(/Invalid|traversal/);
        } finally {
          await store.close();
        }
        expect(await snapshotTree(outer)).toEqual(before);
      }
    });
  }
});
