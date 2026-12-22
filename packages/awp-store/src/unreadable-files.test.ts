/**
 * A file the importer finds on disk but cannot load must be reported, and a
 * session must never write over it: the record is absent from the store only
 * because it could not be read, not because it does not exist.
 */

import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importMarkdown } from "./markdown-snapshot.js";
import { SqliteStore } from "./sqlite-store.js";
import type { SocietyStore } from "./types.js";
import { withWorkspaceStore } from "./workspace-session.js";

const NOW = "2026-06-01T00:00:00.000Z";
const BROKEN = '---\ntype: [unclosed\nid: "no end quote\n---\n\nHand-written notes that must survive.\n';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeWorkspace(): Promise<string> {
  const ws = await mkdtemp(join(tmpdir(), "awp-unreadable-"));
  tempDirs.push(ws);
  await mkdir(join(ws, ".awp"), { recursive: true });
  await writeFile(join(ws, ".awp", "workspace.json"), JSON.stringify({ awp: "1.0.0", name: "t" }));
  return ws;
}

async function put(ws: string, rel: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(join(ws, rel)), { recursive: true });
  await writeFile(join(ws, rel), content);
}

async function importSummary(ws: string) {
  const store = new SqliteStore({ path: ":memory:" });
  await store.initialize();
  try {
    return await importMarkdown(ws, store);
  } finally {
    await store.close();
  }
}

const fm = <T>(value: Record<string, unknown>): T => value as unknown as T;
const doc = (type: string, id: string, extra = "") =>
  `---\ntype: ${type}\nid: "${id}"\nkind: org\nstatus: active\ndelegator: did:awp:a\ndelegate: did:awp:b\ndelegateSlug: b\n${extra}---\n\nBody of ${id}.\n`;

interface Section {
  /** File the importer cannot read */
  path: string;
  /** A readable sibling in the same section, to prove unrelated writes still work */
  otherPath: string;
  /** Write the record whose file is `path` */
  write: (store: SocietyStore) => Promise<unknown>;
  /** Write the record whose file is `otherPath` */
  writeOther: (store: SocietyStore) => Promise<unknown>;
}

const memoryDoc = (key: string) => ({
  key,
  docType: "memory-daily",
  frontmatter: { type: "memory-daily", entries: [{ time: "10:00", content: "new" }] },
  body: "new",
  updatedAt: NOW,
});

const SECTIONS: Record<string, Section> = {
  memory: {
    path: "memory/2026-06-01.md",
    otherPath: "memory/2026-06-02.md",
    write: (s) => s.documents.upsert(memoryDoc("memory/2026-06-01.md")),
    writeOther: (s) => s.documents.upsert(memoryDoc("memory/2026-06-02.md")),
  },
  documents: {
    path: "MEMORY.md",
    otherPath: "TOOLS.md",
    write: (s) =>
      s.documents.upsert({ ...memoryDoc("MEMORY.md"), docType: "memory-longterm" }),
    writeOther: (s) => s.documents.upsert({ ...memoryDoc("TOOLS.md"), docType: "tools" }),
  },
  orgs: {
    path: "organizations/acme.md",
    otherPath: "organizations/other.md",
    write: (s) => s.orgs.upsert(orgRecord("acme")),
    writeOther: (s) => s.orgs.upsert(orgRecord("other")),
  },
  artifacts: {
    path: "artifacts/foo.md",
    otherPath: "artifacts/other.md",
    write: (s) => s.artifacts.upsert(artifactRecord("foo")),
    writeOther: (s) => s.artifacts.upsert(artifactRecord("other")),
  },
  contracts: {
    path: "contracts/deal.md",
    otherPath: "contracts/other.md",
    write: (s) => s.contracts.upsert(contractRecord("deal")),
    writeOther: (s) => s.contracts.upsert(contractRecord("other")),
  },
  reputation: {
    path: "reputation/bob.md",
    otherPath: "reputation/other.md",
    write: (s) => s.reputation.upsert(reputationRecord("bob")),
    writeOther: (s) => s.reputation.upsert(reputationRecord("other")),
  },
  projects: {
    path: "projects/alpha.md",
    otherPath: "projects/other.md",
    write: (s) => s.projects.upsert(projectRecord("alpha")),
    writeOther: (s) => s.projects.upsert(projectRecord("other")),
  },
  tasks: {
    path: "projects/alpha/tasks/t1.md",
    otherPath: "projects/alpha/tasks/other.md",
    write: (s) => s.tasks.upsert(taskRecord("alpha", "t1")),
    writeOther: (s) => s.tasks.upsert(taskRecord("alpha", "other")),
  },
  swarms: {
    path: "swarms/hive.md",
    otherPath: "swarms/other.md",
    write: (s) => s.swarms.upsert(swarmRecord("hive")),
    writeOther: (s) => s.swarms.upsert(swarmRecord("other")),
  },
};

const record = (slug: string, type: string, prefix: string, extra: Record<string, unknown> = {}) => ({
  slug,
  frontmatter: fm<never>({ type, id: `${prefix}:${slug}`, ...extra }),
  body: "new",
  updatedAt: NOW,
});
const orgRecord = (slug: string) =>
  record(slug, "organization", "org", { kind: "org", status: "active" });
const artifactRecord = (slug: string) => record(slug, "knowledge-artifact", "artifact", { version: 1 });
const contractRecord = (slug: string) =>
  record(slug, "delegation-contract", "contract", {
    status: "active",
    delegator: "did:awp:a",
    delegate: "did:awp:b",
    delegateSlug: "b",
  });
const reputationRecord = (slug: string) =>
  record(slug, "reputation-profile", "reputation", { agentDid: "did:awp:b" });
const projectRecord = (slug: string) => record(slug, "project", "project", { status: "active" });
const swarmRecord = (slug: string) => record(slug, "swarm", "swarm", { status: "active" });
const taskRecord = (projectSlug: string, taskSlug: string) => ({
  projectSlug,
  taskSlug,
  frontmatter: fm<never>({ type: "task", id: `task:${projectSlug}/${taskSlug}`, status: "pending" }),
  body: "new",
  updatedAt: NOW,
});

describe("a file with unparseable frontmatter is reported and never overwritten", () => {
  for (const [name, section] of Object.entries(SECTIONS)) {
    describe(name, () => {
      it("is listed in summary.skipped with a reason", async () => {
        const ws = await makeWorkspace();
        await put(ws, section.path, BROKEN);

        const summary = await importSummary(ws);
        expect(summary.skipped).toEqual([{ path: section.path, reason: expect.any(String) }]);
        expect(summary.skipped[0].reason.length).toBeGreaterThan(0);
      });

      it("a write to its key fails, names the file and the reason, and leaves it byte-identical", async () => {
        const ws = await makeWorkspace();
        await put(ws, section.path, BROKEN);
        const { reason } = (await importSummary(ws)).skipped[0];

        const attempt = withWorkspaceStore(ws, (store) => section.write(store), { mutate: true });
        await expect(attempt).rejects.toThrow(section.path);
        await expect(attempt).rejects.toThrow(reason);
        expect(await readFile(join(ws, section.path), "utf-8")).toBe(BROKEN);
      });

      it("a write to another key in the section succeeds and leaves it byte-identical", async () => {
        const ws = await makeWorkspace();
        await put(ws, section.path, BROKEN);

        await withWorkspaceStore(ws, (store) => section.writeOther(store), { mutate: true });
        expect(await readFile(join(ws, section.otherPath), "utf-8")).toContain("new");
        expect(await readFile(join(ws, section.path), "utf-8")).toBe(BROKEN);
      });
    });
  }

  it("refuses the write when only that section is loaded", async () => {
    const ws = await makeWorkspace();
    await put(ws, "memory/2026-06-01.md", BROKEN);

    await expect(
      withWorkspaceStore(ws, (store) => SECTIONS.memory.write(store), {
        mutate: true,
        sections: ["memory"],
      })
    ).rejects.toThrow("memory/2026-06-01.md");
    expect(await readFile(join(ws, "memory/2026-06-01.md"), "utf-8")).toBe(BROKEN);
  });

  it("refuses the whole session, so nothing else from it is written either", async () => {
    const ws = await makeWorkspace();
    await put(ws, "artifacts/foo.md", BROKEN);

    await expect(
      withWorkspaceStore(
        ws,
        async (store) => {
          await store.artifacts.upsert(artifactRecord("other"));
          await store.artifacts.upsert(artifactRecord("foo"));
        },
        { mutate: true }
      )
    ).rejects.toThrow("artifacts/foo.md");
    await expect(readFile(join(ws, "artifacts/other.md"), "utf-8")).rejects.toThrow(/ENOENT/);
  });
});

describe("files that parse but cannot be loaded are reported and never overwritten", () => {
  const WRONG_TYPE: [string, string, Section["write"]][] = [
    ["organizations/acme.md", "organization", SECTIONS.orgs.write],
    ["artifacts/foo.md", "knowledge-artifact", SECTIONS.artifacts.write],
    ["contracts/deal.md", "delegation-contract", SECTIONS.contracts.write],
    ["reputation/bob.md", "reputation-profile", SECTIONS.reputation.write],
    ["projects/alpha.md", "project", SECTIONS.projects.write],
    ["projects/alpha/tasks/t1.md", "task", SECTIONS.tasks.write],
    ["swarms/hive.md", "swarm", SECTIONS.swarms.write],
  ];

  for (const [path, type, write] of WRONG_TYPE) {
    it(`${path}: no frontmatter, or another type, is skipped with the expected type as reason`, async () => {
      for (const [content, notRecord] of [
        ["Just notes, no frontmatter.\n", true],
        ["", true],
        ["---\ntype: something-else\n---\nNotes.\n", false],
        ["---\ntitle: no type\n---\nNotes.\n", false],
        ["---\n---\nEmpty frontmatter.\n", false],
      ] as const) {
        const ws = await makeWorkspace();
        await put(ws, path, content);

        const summary = await importSummary(ws);
        expect(summary.skipped).toEqual([
          { path, reason: expect.stringContaining(type), ...(notRecord ? { notRecord: true } : {}) },
        ]);

        await expect(
          withWorkspaceStore(ws, (store) => write(store), { mutate: true })
        ).rejects.toThrow(path);
        expect(await readFile(join(ws, path), "utf-8")).toBe(content);
      }
    });
  }

  for (const [dir, type, write] of [
    ["artifacts", "knowledge-artifact", (s: SocietyStore) => s.artifacts.upsert(artifactRecord("bbb"))],
    ["organizations", "organization", (s: SocietyStore) => s.orgs.upsert(orgRecord("bbb"))],
    ["contracts", "delegation-contract", (s: SocietyStore) => s.contracts.upsert(contractRecord("bbb"))],
  ] as const) {
    it(`${dir}: a second file with the same frontmatter id is skipped, named, and not overwritten`, async () => {
      const ws = await makeWorkspace();
      const second = doc(type, "shared:id", "title: second\n");
      await put(ws, `${dir}/aaa.md`, doc(type, "shared:id", "title: first\n"));
      await put(ws, `${dir}/bbb.md`, second);

      const summary = await importSummary(ws);
      expect(summary.skipped).toEqual([
        { path: `${dir}/bbb.md`, reason: expect.stringMatching(/duplicate id/) },
      ]);

      await expect(withWorkspaceStore(ws, (store) => write(store), { mutate: true })).rejects.toThrow(
        `${dir}/bbb.md`
      );
      expect(await readFile(join(ws, dir, "bbb.md"), "utf-8")).toBe(second);
    });
  }

  it("a contract without its required fields is skipped with a readable reason", async () => {
    const ws = await makeWorkspace();
    const content = "---\ntype: delegation-contract\n---\n\nNotes.\n";
    await put(ws, "contracts/deal.md", content);

    const summary = await importSummary(ws);
    expect(summary.skipped).toEqual([
      { path: "contracts/deal.md", reason: expect.stringMatching(/required frontmatter/) },
    ]);
    await expect(
      withWorkspaceStore(ws, (store) => SECTIONS.contracts.write(store), { mutate: true })
    ).rejects.toThrow("contracts/deal.md");
    expect(await readFile(join(ws, "contracts/deal.md"), "utf-8")).toBe(content);
  });

  it("a society.json that cannot be loaded is not replaced by a new society with that id", async () => {
    const ws = await makeWorkspace();
    const bad = JSON.stringify({ id: "soc-1", manifestoId: null, createdAt: { not: "a string" } });
    await put(ws, "societies/soc-1/society.json", bad);
    expect((await importSummary(ws)).skipped.map((s) => s.path)).toEqual([
      "societies/soc-1/society.json",
    ]);

    await expect(
      withWorkspaceStore(
        ws,
        (store) =>
          store.societies.upsert({
            id: "soc-1",
            manifestoId: "m",
            createdAt: NOW,
            status: "active",
            agents: [],
            currentCycle: 0,
          }),
        { mutate: true }
      )
    ).rejects.toThrow("societies/soc-1/society.json");
    expect(await readFile(join(ws, "societies/soc-1/society.json"), "utf-8")).toBe(bad);
  });
});

describe("sidecar metadata of a skipped file survives writes to its section", () => {
  it("keeps the artifact-meta.json entry of an unreadable artifact", async () => {
    const ws = await makeWorkspace();
    await put(ws, "artifacts/foo.md", BROKEN);
    await put(
      ws,
      ".awp/store/artifact-meta.json",
      JSON.stringify({ foo: { retracted: true, retractedReason: "wrong" }, gone: { scope: "x" } })
    );

    await withWorkspaceStore(
      ws,
      (store) => store.artifacts.upsert({ ...artifactRecord("other"), scope: "team" }),
      { mutate: true }
    );

    const meta = JSON.parse(await readFile(join(ws, ".awp/store/artifact-meta.json"), "utf-8"));
    expect(meta.foo).toEqual({ retracted: true, retractedReason: "wrong" });
    expect(meta.other).toEqual({ scope: "team" });
    expect(meta.gone).toBeUndefined();
  });
});

describe("frontmatter that does not start at the first byte still loads", () => {
  for (const [label, prefix] of [
    ["one blank line", "\n"],
    ["a BOM and a blank line", "\uFEFF\n"],
    ["CRLF blank lines", "\r\n\r\n"],
  ]) {
    it(`an artifact preceded by ${label} is imported, and a rewrite keeps its body and frontmatter`, async () => {
      const ws = await makeWorkspace();
      await put(
        ws,
        "artifacts/foo.md",
        `${prefix}---\ntype: knowledge-artifact\nid: "artifact:foo"\ntitle: Kept title\nversion: 7\n---\n\nKept body.\n`
      );

      const summary = await importSummary(ws);
      expect(summary.skipped).toEqual([]);
      expect(summary.artifacts).toBe(1);

      await withWorkspaceStore(
        ws,
        async (store) => {
          const existing = await store.artifacts.get("foo");
          if (!existing) throw new Error("artifact foo was not imported");
          expect(existing.frontmatter.version).toBe(7);
          await store.artifacts.upsert({ ...existing, body: `${existing.body}Added.\n` });
        },
        { mutate: true }
      );

      const raw = await readFile(join(ws, "artifacts/foo.md"), "utf-8");
      expect(raw.startsWith("---\n")).toBe(true);
      expect(raw.match(/^---$/gm)).toHaveLength(2);
      expect(raw).toContain("title: Kept title");
      expect(raw).toContain("version: 7");
      expect(raw).toContain("\nKept body.\nAdded.\n");
    });
  }
});

describe("a healthy workspace reports nothing", () => {
  it("skipped is empty when every file loads, and when optional files are absent", async () => {
    const ws = await makeWorkspace();
    await put(ws, "IDENTITY.md", "---\ntype: identity\n---\n\n# Identity\n");
    await put(ws, "memory/2026-06-01.md", "No frontmatter at all is a valid memory file.\n");
    await put(ws, "artifacts/foo.md", doc("knowledge-artifact", "artifact:foo"));
    await put(ws, "projects/alpha.md", doc("project", "project:alpha"));
    await put(ws, "projects/alpha/tasks/t1.md", doc("task", "task:alpha/t1"));

    const summary = await importSummary(ws);
    expect(summary.skipped).toEqual([]);
    expect(summary.documents).toBe(2);
  });
});

describe("content that cannot be decoded without loss is skipped, not rewritten", () => {
  const head = 'type: knowledge-artifact\nid: "artifact:foo"\ntitle: Foo\nversion: 2\n';
  const enc = (text: string) => new TextEncoder().encode(text);
  const LOSSY: [string, Uint8Array, RegExp][] = [
    ["a NUL byte in the body", enc(`---\n${head}---\n\nbefore\0after and a long tail\n`), /NUL/],
    [
      "Latin-1 bytes",
      Uint8Array.from([...enc(`---\n${head}---\n\ncaf`), 0xe9, 0x0a]),
      /UTF-8/,
    ],
    ["binary content", Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0d]), /UTF-8|NUL/],
  ];

  for (const [label, bytes, reason] of LOSSY) {
    it(`an artifact with ${label} is skipped, protected, and survives an unrelated write`, async () => {
      const ws = await makeWorkspace();
      await put(ws, "artifacts/foo.md", bytes);

      expect((await importSummary(ws)).skipped).toEqual([
        { path: "artifacts/foo.md", reason: expect.stringMatching(reason) },
      ]);

      await withWorkspaceStore(ws, (store) => store.artifacts.upsert(artifactRecord("unrelated")), {
        mutate: true,
      });
      expect(Buffer.from(bytes).equals(await readFile(join(ws, "artifacts/foo.md")))).toBe(true);

      await expect(
        withWorkspaceStore(ws, (store) => store.artifacts.upsert(artifactRecord("foo")), {
          mutate: true,
        })
      ).rejects.toThrow("artifacts/foo.md");
      expect(Buffer.from(bytes).equals(await readFile(join(ws, "artifacts/foo.md")))).toBe(true);
    });
  }

  it("a binary memory file is not rewritten by a write to its key", async () => {
    const ws = await makeWorkspace();
    const bytes = LOSSY[2][1];
    await put(ws, "memory/2026-06-01.md", bytes);

    await expect(
      withWorkspaceStore(ws, (store) => SECTIONS.memory.write(store), { mutate: true })
    ).rejects.toThrow("memory/2026-06-01.md");
    expect(Buffer.from(bytes).equals(await readFile(join(ws, "memory/2026-06-01.md")))).toBe(true);
  });

  it("valid UTF-8 with multi-byte characters and a BOM still loads and keeps its text", async () => {
    const ws = await makeWorkspace();
    await put(ws, "artifacts/foo.md", enc(`\uFEFF---\n${head}---\n\nGrüße, 日本語, 🎉\n`));

    expect((await importSummary(ws)).skipped).toEqual([]);
    await withWorkspaceStore(
      ws,
      async (store) => {
        const existing = await store.artifacts.get("foo");
        if (!existing) throw new Error("artifact foo was not imported");
        await store.artifacts.upsert(existing);
      },
      { mutate: true }
    );
    expect(await readFile(join(ws, "artifacts/foo.md"), "utf-8")).toContain("\nGrüße, 日本語, 🎉\n");
  });
});

describe("a dangling symlink is an existing entry", () => {
  it("is skipped with a reason and not replaced by a write to its slug", async () => {
    const ws = await makeWorkspace();
    await mkdir(join(ws, "artifacts"), { recursive: true });
    await symlink(join(ws, "nowhere", "target.md"), join(ws, "artifacts", "linked.md"));

    expect((await importSummary(ws)).skipped).toEqual([
      { path: "artifacts/linked.md", reason: expect.stringMatching(/dangling symbolic link/) },
    ]);
    await expect(
      withWorkspaceStore(ws, (store) => store.artifacts.upsert(artifactRecord("linked")), {
        mutate: true,
      })
    ).rejects.toThrow("artifacts/linked.md");
    expect((await lstat(join(ws, "artifacts", "linked.md"))).isSymbolicLink()).toBe(true);
  });

  it("a dangling root document symlink is skipped; a missing optional document is not", async () => {
    const ws = await makeWorkspace();
    await symlink(join(ws, "nowhere.md"), join(ws, "TOOLS.md"));
    expect((await importSummary(ws)).skipped.map((f) => f.path)).toEqual(["TOOLS.md"]);
  });
});

describe("a document key never replaces a file that is not that document", () => {
  const write = (ws: string, key: string) =>
    withWorkspaceStore(
      ws,
      (store) =>
        store.documents.upsert({
          key,
          docType: "document",
          frontmatter: { type: "document" },
          body: "new",
          updatedAt: NOW,
        }),
      { mutate: true, sections: ["documents"] }
    );

  const TAKEN: [string, string][] = [
    ["artifacts/broken.md", BROKEN],
    ["artifacts/healthy.md", doc("knowledge-artifact", "artifact:healthy")],
    ["contracts/deal.md", doc("delegation-contract", "contract:deal")],
    ["projects/alpha/tasks/t1.md", doc("task", "task:alpha/t1")],
    ["README.md", "# Readme\n"],
    ["notes/kept.md", "Hand-written notes.\n"],
    ["notes/binary.md", '---\nawp: "1.0.0"\n---\nbefore\0after\n'],
    ["artifacts/doc-like.md", '---\nawp: "1.0.0"\ntype: document\n---\nIn a record directory.\n'],
    [".awp/store/artifact-meta.json", "{}\n"],
    [".git/hooks/pre-commit", "#!/bin/sh\n"],
  ];

  for (const [key, content] of TAKEN) {
    it(`refuses ${key} and leaves it byte-identical`, async () => {
      const ws = await makeWorkspace();
      await put(ws, key, content);

      await expect(write(ws, key)).rejects.toThrow(key);
      expect(await readFile(join(ws, key), "utf-8")).toBe(content);
    });
  }

  it("refuses keys under .awp/ and .git/ even when the path is free", async () => {
    const ws = await makeWorkspace();
    for (const key of [".awp/store/new.json", ".git/hooks/post-commit", ".AWP/x.md"]) {
      await expect(write(ws, key)).rejects.toThrow(/tool state/);
    }
    await expect(readFile(join(ws, ".git/hooks/post-commit"))).rejects.toThrow(/ENOENT/);
  });

  it("writes a new document, then updates it and an existing root document", async () => {
    const ws = await makeWorkspace();
    await put(ws, "IDENTITY.md", "---\ntype: identity\nname: Original\n---\n\n# Identity\n");

    await write(ws, "notes/today.md");
    expect(await readFile(join(ws, "notes/today.md"), "utf-8")).toContain("new");

    // A free-form document with AWP frontmatter (POLICY.md, earlier notes) can be rewritten
    await put(ws, "POLICY.md", '---\nawp: "1.0.0"\ntype: governance-policy\n---\n\nold policy\n');
    await write(ws, "POLICY.md");
    expect(await readFile(join(ws, "POLICY.md"), "utf-8")).toContain("new");

    await write(ws, "IDENTITY.md");
    expect(await readFile(join(ws, "IDENTITY.md"), "utf-8")).toContain("new");
  });

  it("a new memory day and an existing one are written as before", async () => {
    const ws = await makeWorkspace();
    await put(ws, "memory/2026-06-01.md", "---\ntype: memory-daily\n---\nold\n");
    for (const key of ["memory/2026-06-01.md", "memory/2026-06-02.md"]) {
      await withWorkspaceStore(ws, (store) => store.documents.upsert(memoryDoc(key)), {
        mutate: true,
        sections: ["memory"],
      });
      expect(await readFile(join(ws, key), "utf-8")).toContain("new");
    }
  });
});

describe("text between two rules in a file without frontmatter is kept", () => {
  it("a memory write keeps every line of a day file that opens with a fenced paragraph", async () => {
    const ws = await makeWorkspace();
    const original = "\n---\nShopping list and private notes\nsecond line\n---\n\nrest of my notes\n";
    await put(ws, "memory/2026-06-01.md", original);

    await withWorkspaceStore(
      ws,
      async (store) => {
        const existing = await store.documents.get("memory/2026-06-01.md");
        if (!existing) throw new Error("memory file was not imported");
        await store.documents.upsert({
          ...existing,
          frontmatter: { ...existing.frontmatter, type: "memory-daily" },
          body: `${existing.body}- appended\n`,
        });
      },
      { mutate: true, sections: ["memory"] }
    );

    const after = await readFile(join(ws, "memory/2026-06-01.md"), "utf-8");
    expect(after).toContain(`${original}- appended\n`);
  });
});
