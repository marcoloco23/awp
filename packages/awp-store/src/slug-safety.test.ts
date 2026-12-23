/**
 * Path-safety tests for the Markdown workspace boundary: a slug, id or document
 * key supplied by a caller must never make a write land outside its folder.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportMarkdown, importMarkdown } from "./markdown-snapshot.js";
import { SqliteStore } from "./sqlite-store.js";
import { openSocietyStore } from "./workspace-session.js";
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

const md = (frontmatter: Record<string, unknown>, body = "body"): string =>
  `---\n${Object.entries(frontmatter)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join("\n")}\n---\n${body}\n`;

describe("legacy names that are a safe path segment keep working", () => {
  it("a non-slug file is imported, updatable, and survives an unrelated write", async () => {
    const { ws } = await makeWorkspace();
    await mkdir(join(ws, "artifacts"), { recursive: true });
    await writeFile(
      join(ws, "artifacts", "My_Notes.md"),
      md({ type: "knowledge-artifact", id: "artifact:My_Notes", title: "Legacy", version: 1 }, "PRECIOUS")
    );

    const listed = await withWorkspaceStore(ws, (store) => store.artifacts.list());
    expect(listed.map((a) => a.slug)).toEqual(["My_Notes"]);

    await withWorkspaceStore(
      ws,
      async (store) => {
        const rec = await store.artifacts.get("My_Notes");
        if (!rec) throw new Error("My_Notes was not imported");
        await store.artifacts.upsert({ ...rec, body: "\nUPDATED\n" });
        await store.artifacts.upsert(artifact("another"));
      },
      { mutate: true }
    );
    expect(await readFile(join(ws, "artifacts", "My_Notes.md"), "utf-8")).toContain("UPDATED");
    expect(existsSync(join(ws, "artifacts", "another.md"))).toBe(true);
  });

  it("sidecar metadata of non-slug-named records survives an unrelated write (M2)", async () => {
    const { ws } = await makeWorkspace();
    await mkdir(join(ws, "artifacts"), { recursive: true });
    await mkdir(join(ws, "reputation"), { recursive: true });
    await mkdir(join(ws, ".awp", "store"), { recursive: true });
    await writeFile(
      join(ws, "artifacts", "My_Notes.md"),
      md({ type: "knowledge-artifact", id: "artifact:My_Notes", title: "Legacy", version: 1 })
    );
    await writeFile(
      join(ws, "reputation", "My_Agent.md"),
      md({ type: "reputation-profile", id: "reputation:My_Agent", agentDid: "did:awp:m", agentName: "M" })
    );
    const integrity = { alpha: 5, beta: 1, falseReportCount: 0, totalReports: 4, score: 5 / 6, lastUpdated: NOW };
    await writeFile(
      join(ws, ".awp", "store", "artifact-meta.json"),
      JSON.stringify({ My_Notes: { retracted: true } })
    );
    await writeFile(
      join(ws, ".awp", "store", "reputation-meta.json"),
      JSON.stringify({ My_Agent: { integrity } })
    );

    await withWorkspaceStore(
      ws,
      async (store) => {
        // Records that carry sidecar metadata themselves, so both meta files are rewritten.
        await store.artifacts.upsert({ ...artifact("unrelated"), scope: "society" });
        await store.reputation.upsert({ ...reputation("someone-else"), integrity });
      },
      { mutate: true }
    );

    const artMeta = JSON.parse(await readFile(join(ws, ".awp", "store", "artifact-meta.json"), "utf-8"));
    expect(artMeta.My_Notes).toEqual({ retracted: true });
    expect(artMeta.unrelated).toEqual({ scope: "society" });
    const repMeta = JSON.parse(
      await readFile(join(ws, ".awp", "store", "reputation-meta.json"), "utf-8")
    );
    expect(repMeta.My_Agent).toEqual({ integrity });
    expect(repMeta["someone-else"]).toEqual({ integrity });
  });

  it("a legacy record in a live store stays writable and does not abort a full export (F1)", async () => {
    const { outer } = await makeWorkspace();
    const store = await openSocietyStore({ url: `sqlite://${join(outer, "live.db")}` });
    try {
      await store.artifacts.upsert(artifact("aaa-first"));
      await store.artifacts.upsert(artifact("Legacy_Art"));
      await store.artifacts.upsert({ ...artifact("Legacy_Art"), body: "\nEDITED\n" });
      await store.projects.upsert(project("proj-after"));
      const target = join(outer, "export-live");
      const summary = await exportMarkdown(store, target);
      expect(summary.artifacts).toBe(2);
      expect(summary.projects).toBe(1);
      expect(await readFile(join(target, "artifacts", "Legacy_Art.md"), "utf-8")).toContain("EDITED");
      expect(existsSync(join(target, "projects", "proj-after.md"))).toBe(true);
    } finally {
      await store.close();
    }
  });
});

describe("importMarkdown reports files it cannot import (M3, F2)", () => {
  it("lists files whose name is not a safe segment, and unparseable ones", async () => {
    const { ws } = await makeWorkspace();
    await mkdir(join(ws, "artifacts"), { recursive: true });
    const fm = { type: "knowledge-artifact", id: "artifact:x", title: "x", version: 1 };
    await writeFile(join(ws, "artifacts", "..md"), md(fm));
    await writeFile(join(ws, "artifacts", "good.md"), md(fm));
    await writeFile(join(ws, "artifacts", "broken.md"), "---\n: : [unclosed\n---\n");

    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      const summary = await importMarkdown(ws, store);
      expect(summary.artifacts).toBe(1);
      expect(summary.skipped).toEqual([
        { path: "artifacts/..md", reason: expect.stringMatching(/Invalid artifact slug/) },
        { path: "artifacts/broken.md", reason: expect.any(String) },
      ]);
    } finally {
      await store.close();
    }
  });

  it("one bad society.json or metrics file does not hide the later ones", async () => {
    const { ws } = await makeWorkspace();
    const society = (id: string) => ({
      id,
      manifestoId: "m",
      createdAt: NOW,
      status: "active",
      agents: [],
      currentCycle: 0,
    });
    for (const dir of ["a-bad", "b-good"]) {
      await mkdir(join(ws, "societies", dir, "metrics"), { recursive: true });
    }
    await writeFile(join(ws, "societies", "a-bad", "society.json"), JSON.stringify(society("x/y")));
    await writeFile(join(ws, "societies", "b-good", "society.json"), JSON.stringify(society("b-good")));
    await writeFile(
      join(ws, "societies", "b-good", "metrics", "a-bad.json"),
      JSON.stringify({ experimentId: "../../x", societyId: "b-good" })
    );
    await writeFile(
      join(ws, "societies", "b-good", "metrics", "b-good.json"),
      JSON.stringify({ experimentId: "exp-1", societyId: "b-good" })
    );

    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      const summary = await importMarkdown(ws, store);
      expect((await store.societies.list()).map((s) => s.id)).toEqual(["b-good"]);
      expect((await store.experiments.list()).map((e) => e.experimentId)).toEqual(["exp-1"]);
      expect(summary.skipped.map((s) => s.path).sort()).toEqual([
        "societies/a-bad/society.json",
        "societies/b-good/metrics/a-bad.json",
      ]);
    } finally {
      await store.close();
    }
  });
});

describe("exportMarkdown keeps societies inside the target (M4)", () => {
  it("ignores a society path that points outside the societies directory", async () => {
    const { outer, ws } = await makeWorkspace();
    const elsewhere = join(outer, "elsewhere");
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      await store.societies.upsert({
        id: "soc-ok",
        manifestoId: "m",
        path: elsewhere,
        createdAt: NOW,
        status: "active",
        agents: [],
        currentCycle: 0,
      });
      await store.experiments.upsert({
        experimentId: "exp-1",
        societyId: "soc-ok",
        manifestoId: "m",
        startedAt: NOW,
        endedAt: NOW,
        totalCycles: 0,
        data: { experimentId: "exp-1" },
      });
      await exportMarkdown(store, ws);
      expect(existsSync(elsewhere)).toBe(false);
      expect(existsSync(join(ws, "societies", "soc-ok", "society.json"))).toBe(true);
      expect(existsSync(join(ws, "societies", "soc-ok", "metrics", "exp-1.json"))).toBe(true);
    } finally {
      await store.close();
    }
  });

  it("does not follow an outside path planted in a society.json", async () => {
    const { outer, ws } = await makeWorkspace();
    const elsewhere = join(outer, "elsewhere");
    await mkdir(join(ws, "societies", "s1", "metrics"), { recursive: true });
    await writeFile(
      join(ws, "societies", "s1", "society.json"),
      JSON.stringify({
        id: "s1",
        manifestoId: "m",
        path: elsewhere,
        createdAt: NOW,
        status: "active",
        agents: [],
        currentCycle: 0,
      })
    );
    await writeFile(
      join(ws, "societies", "s1", "metrics", "e1.json"),
      JSON.stringify({ experimentId: "e1", societyId: "s1" })
    );
    await withWorkspaceStore(ws, async () => undefined, {
      mutate: true,
      sections: ["societies", "experiments"],
    });
    expect(existsSync(elsewhere)).toBe(false);
    expect(existsSync(join(ws, "societies", "s1", "metrics", "e1.json"))).toBe(true);
  });

  it("still honours a society path inside a custom societies root", async () => {
    const { outer, ws } = await makeWorkspace();
    const root = join(outer, "soc-root");
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      await store.societies.upsert({
        id: "soc-id",
        manifestoId: "m",
        path: join(root, "soc-dir"),
        createdAt: NOW,
        status: "active",
        agents: [],
        currentCycle: 0,
      });
      await exportMarkdown(store, ws, { societiesRoot: root });
      expect(existsSync(join(root, "soc-dir", "society.json"))).toBe(true);
    } finally {
      await store.close();
    }
  });
});

describe("creating a record whose name differs only by case from an existing file is refused (F5)", () => {
  const cases: Record<string, { file: string; type: string; write: Write }> = {
    artifact: {
      file: "artifacts/My-Caps.md",
      type: "knowledge-artifact",
      write: (store) => store.artifacts.upsert(artifact("my-caps")),
    },
    org: {
      file: "organizations/My-Caps.md",
      type: "organization",
      write: (store) => store.orgs.upsert(org("my-caps")),
    },
    contract: {
      file: "contracts/My-Caps.md",
      type: "delegation-contract",
      write: (store) => store.contracts.upsert(contract("my-caps")),
    },
    reputation: {
      file: "reputation/My-Caps.md",
      type: "reputation-profile",
      write: (store) => store.reputation.upsert(reputation("my-caps")),
    },
    project: {
      file: "projects/My-Caps.md",
      type: "project",
      write: (store) => store.projects.upsert(project("my-caps")),
    },
    swarm: {
      file: "swarms/My-Caps.md",
      type: "swarm",
      write: (store) => store.swarms.upsert(swarm("my-caps")),
    },
    task: {
      file: "projects/p1/tasks/My-Caps.md",
      type: "task",
      write: (store) => store.tasks.upsert(task("p1", "my-caps")),
    },
    "task project directory": {
      file: "projects/My-Proj/tasks/t1.md",
      type: "task",
      write: (store) => store.tasks.upsert(task("my-proj", "t2")),
    },
  };

  for (const [label, c] of Object.entries(cases)) {
    it(`${label}: refuses and leaves the existing file untouched`, async () => {
      const { ws } = await makeWorkspace();
      const existing = join(ws, c.file);
      await mkdir(join(existing, ".."), { recursive: true });
      const original = md({ type: c.type, id: "x:My-Caps", title: "ORIGINAL", status: "active" });
      await writeFile(existing, original);
      const before = await snapshotTree(ws);

      await expect(
        withWorkspaceStore(ws, (store) => c.write(store, ""), { mutate: true })
      ).rejects.toThrow(/differs only by case/);

      expect(await snapshotTree(ws)).toEqual(before);
      expect(await readFile(existing, "utf-8")).toBe(original);
    });
  }

  it("updating the existing mixed-case record itself still works", async () => {
    const { ws } = await makeWorkspace();
    await mkdir(join(ws, "artifacts"), { recursive: true });
    await writeFile(
      join(ws, "artifacts", "My-Caps.md"),
      md({ type: "knowledge-artifact", id: "artifact:My-Caps", title: "ORIGINAL", version: 1 })
    );
    await withWorkspaceStore(
      ws,
      (store) => store.artifacts.upsert({ ...artifact("My-Caps"), body: "\nEDITED\n" }),
      { mutate: true }
    );
    expect(await readFile(join(ws, "artifacts", "My-Caps.md"), "utf-8")).toContain("EDITED");
  });
});

describe("a project file and its task directory that differ only by case (existing pairing)", () => {
  async function pairedWorkspace(): Promise<string> {
    const { ws } = await makeWorkspace();
    await mkdir(join(ws, "projects", "Alpha", "tasks"), { recursive: true });
    await writeFile(
      join(ws, "projects", "alpha.md"),
      md({ type: "project", id: "project:alpha", title: "Alpha", status: "active" })
    );
    await writeFile(
      join(ws, "projects", "Alpha", "tasks", "t1.md"),
      md({ type: "task", id: "task:alpha/t1", title: "T1", status: "pending" })
    );
    return ws;
  }

  it("imports the tasks once, under the project's own slug", async () => {
    const ws = await pairedWorkspace();
    const tasks = await withWorkspaceStore(ws, (store) => store.tasks.list());
    expect(tasks.map((t) => `${t.projectSlug}/${t.taskSlug}`)).toEqual(["alpha/t1"]);
  });

  it("task create and task update keep working and write into the existing directory", async () => {
    const ws = await pairedWorkspace();
    await withWorkspaceStore(
      ws,
      async (store) => {
        const t1 = await store.tasks.get("alpha", "t1");
        if (!t1) throw new Error("alpha/t1 was not imported");
        await store.tasks.upsert({ ...t1, body: "\nUPDATED\n" });
        await store.tasks.upsert(task("alpha", "t2"));
      },
      { mutate: true }
    );
    expect(await readFile(join(ws, "projects", "Alpha", "tasks", "t1.md"), "utf-8")).toContain("UPDATED");
    expect((await readdir(join(ws, "projects", "Alpha", "tasks"))).sort()).toEqual(["t1.md", "t2.md"]);
    // No second, case-variant directory is created next to the existing one.
    expect((await readdir(join(ws, "projects"))).sort()).toEqual(["Alpha", "alpha.md"]);
  });

  it("still refuses a new project directory that collides with a different project's directory", async () => {
    const ws = await pairedWorkspace();
    await writeFile(
      join(ws, "projects", "Alpha.md"),
      md({ type: "project", id: "project:Alpha", title: "Other", status: "active" })
    ).catch(() => undefined);
    const names = await readdir(join(ws, "projects"));
    // Only meaningful where both project files can coexist (case-sensitive filesystem).
    if (!names.includes("Alpha.md") || !names.includes("alpha.md")) return;
    await expect(
      withWorkspaceStore(ws, (store) => store.tasks.upsert(task("alpha", "t9")), { mutate: true })
    ).rejects.toThrow(/differs only by case/);
  });
});

describe("society import isolates every failing entry (F2)", () => {
  it("a society.json missing required fields is reported and does not hide the next", async () => {
    const { ws } = await makeWorkspace();
    for (const dir of ["a-odd", "b-good"]) {
      await mkdir(join(ws, "societies", dir, "metrics"), { recursive: true });
    }
    await writeFile(join(ws, "societies", "a-odd", "society.json"), JSON.stringify({ id: "a-odd" }));
    await writeFile(
      join(ws, "societies", "b-good", "society.json"),
      JSON.stringify({
        id: "b-good",
        manifestoId: "m",
        createdAt: NOW,
        status: "active",
        agents: [],
        currentCycle: 0,
      })
    );
    await writeFile(
      join(ws, "societies", "b-good", "metrics", "a-odd.json"),
      JSON.stringify({ experimentId: "exp-odd", societyId: "b-good", startedAt: { not: "a string" }, manifestoId: null, totalCycles: "x", endedAt: 5, data: 1 })
    );
    await writeFile(
      join(ws, "societies", "b-good", "metrics", "b-good.json"),
      JSON.stringify({ experimentId: "exp-1", societyId: "b-good" })
    );

    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      const summary = await importMarkdown(ws, store);
      expect((await store.societies.list()).map((s) => s.id)).toEqual(["b-good"]);
      expect((await store.experiments.list()).map((e) => e.experimentId)).toContain("exp-1");
      expect(summary.skipped.map((s) => s.path)).toContain("societies/a-odd/society.json");
      expect(summary.skipped.every((s) => s.reason.length > 0)).toBe(true);
    } finally {
      await store.close();
    }
  });
});

describe("sidecar metadata for names that shadow Object.prototype members", () => {
  it("a retracted artifact named __proto__ stays retracted across export and reload", async () => {
    const { ws } = await makeWorkspace();
    await withWorkspaceStore(
      ws,
      async (store) => {
        await store.artifacts.upsert({ ...artifact("__proto__"), retracted: true });
        await store.artifacts.upsert({ ...artifact("constructor"), retracted: true });
        await store.artifacts.upsert(artifact("plain"));
      },
      { mutate: true }
    );
    const reloaded = await withWorkspaceStore(ws, (store) =>
      store.artifacts.list({ includeRetracted: true })
    );
    const bySlug = new Map(reloaded.map((a) => [a.slug, a.retracted]));
    expect(bySlug.get("__proto__")).toBe(true);
    expect(bySlug.get("constructor")).toBe(true);
    expect(bySlug.get("plain")).toBeFalsy();

    // An unrelated write must keep both flags.
    await withWorkspaceStore(ws, (store) => store.artifacts.upsert(artifact("later")), { mutate: true });
    const again = await withWorkspaceStore(ws, (store) => store.artifacts.get("__proto__"));
    expect(again?.retracted).toBe(true);
  });

  it("org policy, contract society and reputation integrity survive for __proto__ too", async () => {
    const { ws } = await makeWorkspace();
    const integrity = { alpha: 5, beta: 1, falseReportCount: 0, totalReports: 4, score: 5 / 6, lastUpdated: NOW };
    await withWorkspaceStore(
      ws,
      async (store) => {
        await store.orgs.upsert({ ...org("__proto__"), policy: { maxSpawnDepth: 3 } });
        await store.contracts.upsert({ ...contract("__proto__"), societyId: "soc-x" });
        await store.reputation.upsert({ ...reputation("__proto__"), integrity });
      },
      { mutate: true }
    );
    const [o, c, r] = await withWorkspaceStore(ws, async (store) => [
      await store.orgs.get("__proto__"),
      await store.contracts.get("__proto__"),
      await store.reputation.get("__proto__"),
    ] as const);
    expect(o?.policy).toEqual({ maxSpawnDepth: 3 });
    expect(c?.societyId).toBe("soc-x");
    expect(r?.integrity ?? r?.reporterIntegrity).toEqual(integrity);
  });
});

describe("record directories that are symbolic links", () => {
  const CASES: [string, string, string, Write][] = [
    ["artifacts", "artifacts", "artifacts", (store) => store.artifacts.upsert(artifact("planted"))],
    ["contracts", "contracts", "contracts", (store) => store.contracts.upsert(contract("planted"))],
    ["reputation", "reputation", "reputation", (store) => store.reputation.upsert(reputation("planted"))],
    ["projects/x/tasks", "projects/x/tasks", "tasks", (store) => store.tasks.upsert(task("x", "planted"))],
  ];

  for (const [name, linkPath, section, write] of CASES) {
    it(`a write is refused when ${name}/ leads outside the workspace, and nothing outside changes`, async () => {
      const { outer, ws } = await makeWorkspace();
      const elsewhere = join(outer, "elsewhere");
      await mkdir(elsewhere, { recursive: true });
      await writeFile(join(elsewhere, "keep.txt"), "keep\n");
      await mkdir(join(ws, linkPath, ".."), { recursive: true });
      if (name === "projects/x/tasks") {
        await writeFile(
          join(ws, "projects", "x.md"),
          "---\ntype: project\nid: project:x\nstatus: active\n---\n\nx\n"
        );
      }
      await symlink(elsewhere, join(ws, linkPath), "dir");
      const before = await snapshotTree(elsewhere);

      await expect(
        withWorkspaceStore(ws, (store) => write(store, ""), {
          mutate: true,
          sections: [section as never, ...(section === "tasks" ? ["projects" as never] : [])],
        })
      ).rejects.toThrow(/symbolic link .*outside/);
      expect(await snapshotTree(elsewhere)).toEqual(before);
    });
  }

  it("a record directory linked to another place inside the workspace still works", async () => {
    const { ws } = await makeWorkspace();
    await mkdir(join(ws, "store", "artifacts-real"), { recursive: true });
    await symlink(join(ws, "store", "artifacts-real"), join(ws, "artifacts"), "dir");
    await withWorkspaceStore(ws, (store) => store.artifacts.upsert(artifact("kept")), {
      mutate: true,
      sections: ["artifacts"],
    });
    expect(existsSync(join(ws, "store", "artifacts-real", "kept.md"))).toBe(true);
  });
});
