import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MarkdownConflictError,
  UnreadableFileError,
  type SnapshotSection,
} from "./markdown-snapshot.js";
import type { ApprovalRecord, ArtifactRecord, SocietyStore } from "./types.js";
import { withWorkspaceStore } from "./workspace-session.js";

const NOW = "2026-06-01T00:00:00.000Z";

/** An artifact file as a person would write it: comments, own key order, own quoting */
const handWritten = (slug: string): string => `---
# reviewed by hand, keep this comment
type: knowledge-artifact
title: "${slug} title"   # trailing comment
id: 'artifact:${slug}'
awp: "0.4.0"
smp: "1.0"
authors: [ "did:awp:agent-a" ]
version: 1
created: ${NOW}
provenance: []
---

# ${slug}

Body of ${slug}.
`;

function artifact(slug: string, title = `${slug} title`): ArtifactRecord {
  return {
    slug,
    frontmatter: {
      awp: "0.4.0",
      smp: "1.0",
      type: "knowledge-artifact",
      id: `artifact:${slug}`,
      title,
      authors: ["did:awp:agent-a"],
      version: 1,
      created: NOW,
      lastModified: NOW,
      provenance: [],
    },
    body: `\n# ${slug}\n`,
    updatedAt: NOW,
  };
}

const approval = (id: string): ApprovalRecord => ({
  id,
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

let root: string;
const at = (...parts: string[]): string => join(root, ...parts);
const read = (...parts: string[]): Promise<string> => readFile(at(...parts), "utf-8");
const fingerprint = async (...parts: string[]): Promise<string> => {
  const info = await stat(at(...parts), { bigint: true });
  return `${info.ino}:${info.mtimeNs}:${await read(...parts)}`;
};

function mutate<T>(
  fn: (store: SocietyStore) => Promise<T>,
  sections: SnapshotSection[] = ["artifacts"]
): Promise<T> {
  return withWorkspaceStore(root, fn, { mutate: true, sections, ignoreEnvStore: true });
}

async function loaded(store: SocietyStore, slug: string): Promise<ArtifactRecord> {
  const record = await store.artifacts.get(slug);
  if (!record) throw new Error(`artifact ${slug} was not imported`);
  return record;
}

const retitle = (slug: string, title: string) => async (store: SocietyStore) => {
  const existing = await loaded(store, slug);
  await store.artifacts.upsert({
    ...existing,
    frontmatter: { ...existing.frontmatter, title },
  });
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "awp-changed-only-"));
  await mkdir(at("artifacts"), { recursive: true });
  await mkdir(at(".awp", "store"), { recursive: true });
  for (const slug of ["alpha", "beta", "gamma"]) {
    await writeFile(at("artifacts", `${slug}.md`), handWritten(slug), "utf-8");
  }
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("a mutating Markdown session writes only what it changed", () => {
  it("leaves the files of untouched records byte-identical, comments included", async () => {
    const before = {
      beta: await fingerprint("artifacts", "beta.md"),
      gamma: await fingerprint("artifacts", "gamma.md"),
    };

    await mutate(retitle("alpha", "Alpha, retitled"));

    expect(await read("artifacts", "alpha.md")).toContain("Alpha, retitled");
    expect(await fingerprint("artifacts", "beta.md")).toBe(before.beta);
    expect(await fingerprint("artifacts", "gamma.md")).toBe(before.gamma);
    expect(await read("artifacts", "beta.md")).toContain("# reviewed by hand, keep this comment");
  });

  it("writes nothing at all when the session changed nothing", async () => {
    const before = await fingerprint("artifacts", "alpha.md");
    await mutate(async (store) => {
      await store.artifacts.upsert(await loaded(store, "alpha"));
    });
    expect(await fingerprint("artifacts", "alpha.md")).toBe(before);
    expect(existsSync(at(".awp", "store", "artifact-meta.json"))).toBe(false);
  });

  it("keeps an edit made to an untouched file while the session was open", async () => {
    await mutate(async (store) => {
      await retitle("alpha", "Alpha, retitled")(store);
      await appendFile(at("artifacts", "beta.md"), "appended by hand\n", "utf-8");
    });
    expect(await read("artifacts", "beta.md")).toBe(`${handWritten("beta")}appended by hand\n`);
    expect(await read("artifacts", "alpha.md")).toContain("Alpha, retitled");
  });

  it("fails the session, and writes nothing, when a file it changed was edited meanwhile", async () => {
    const session = mutate(async (store) => {
      await retitle("gamma", "Gamma, retitled")(store);
      await retitle("alpha", "Alpha, retitled")(store);
      await appendFile(at("artifacts", "alpha.md"), "appended by hand\n", "utf-8");
    });
    await expect(session).rejects.toThrow(MarkdownConflictError);
    await expect(session).rejects.toThrow(
      /artifacts[\\/]alpha\.md: the file was changed on disk while the session was open/
    );
    expect(await read("artifacts", "alpha.md")).toBe(`${handWritten("alpha")}appended by hand\n`);
    expect(await read("artifacts", "gamma.md")).toBe(handWritten("gamma"));
  });

  it("fails when a file it changed was removed meanwhile", async () => {
    await expect(
      mutate(async (store) => {
        await retitle("alpha", "Alpha, retitled")(store);
        await rm(at("artifacts", "alpha.md"));
      })
    ).rejects.toThrow(/alpha\.md: the file was removed from disk/);
    expect(existsSync(at("artifacts", "alpha.md"))).toBe(false);
  });

  it("deletes the file of a deleted record and of no other", async () => {
    await mutate(async (store) => {
      expect(await store.artifacts.delete("beta")).toBe(true);
    });
    expect(existsSync(at("artifacts", "beta.md"))).toBe(false);
    expect(await read("artifacts", "alpha.md")).toBe(handWritten("alpha"));
    expect(await read("artifacts", "gamma.md")).toBe(handWritten("gamma"));
  });

  it("refuses to delete a file that was edited meanwhile", async () => {
    await expect(
      mutate(async (store) => {
        await store.artifacts.delete("beta");
        await appendFile(at("artifacts", "beta.md"), "appended by hand\n", "utf-8");
      })
    ).rejects.toThrow(/beta\.md: the record was deleted, but its file was changed on disk/);
    expect(await read("artifacts", "beta.md")).toContain("appended by hand");
  });

  it("never writes or deletes a file the import could not load", async () => {
    const unreadable = "---\ntitle: [unclosed\n---\nkeep me\n";
    const otherType = "---\ntype: note\n---\nkeep me too\n";
    await writeFile(at("artifacts", "broken.md"), unreadable, "utf-8");
    await writeFile(at("artifacts", "note.md"), otherType, "utf-8");

    // A session that does not go near them leaves them alone
    await mutate(retitle("alpha", "Alpha, retitled"));
    expect(await read("artifacts", "broken.md")).toBe(unreadable);
    expect(await read("artifacts", "note.md")).toBe(otherType);

    // A session that creates a record of that name is refused, not allowed to replace them
    for (const slug of ["broken", "note"]) {
      await expect(mutate((store) => store.artifacts.upsert(artifact(slug)))).rejects.toThrow(
        new RegExp(`Refusing to overwrite artifacts/${slug}\\.md: the file exists but could not be read`)
      );
    }
    expect(await read("artifacts", "broken.md")).toBe(unreadable);
    expect(await read("artifacts", "note.md")).toBe(otherType);
  });

  it("refuses to write onto a file the import reported as skipped", async () => {
    const incomplete = JSON.stringify({ id: "odd" });
    await mkdir(at("societies", "odd"), { recursive: true });
    await writeFile(at("societies", "odd", "society.json"), incomplete, "utf-8");

    await expect(
      mutate(
        (store) =>
          store.societies.upsert({
            id: "odd",
            manifestoId: "m",
            createdAt: NOW,
            status: "active",
            agents: [],
            currentCycle: 0,
          }),
        ["societies"]
      )
    ).rejects.toThrow(/Refusing to overwrite societies\/odd\/society\.json: the file exists but could not be read \(/);
    expect(await read("societies", "odd", "society.json")).toBe(incomplete);
  });

  it("refuses a new record whose file appeared while the session was open", async () => {
    await expect(
      mutate(async (store) => {
        await store.artifacts.upsert(artifact("delta"));
        await writeFile(at("artifacts", "delta.md"), handWritten("delta"), "utf-8");
      })
    ).rejects.toThrow(/delta\.md: the file was created on disk while the session was open/);
    expect(await read("artifacts", "delta.md")).toBe(handWritten("delta"));
  });

  it("creates the file of a new record", async () => {
    await mutate((store) => store.artifacts.upsert(artifact("delta")));
    expect(await read("artifacts", "delta.md")).toContain("id: artifact:delta");
  });
});

describe("sidecar metadata under .awp/store", () => {
  const metaPath = (): string => at(".awp", "store", "artifact-meta.json");
  const readMeta = async (): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(metaPath(), "utf-8"));

  beforeEach(async () => {
    await writeFile(
      metaPath(),
      JSON.stringify({
        alpha: { scope: "society" },
        beta: { scope: "team", channel: "ops" },
        "not-loaded": { scope: "private" },
      }),
      "utf-8"
    );
  });

  it("is left byte-identical when no record's metadata changed", async () => {
    const before = await fingerprint(".awp", "store", "artifact-meta.json");
    await mutate(retitle("alpha", "Alpha, retitled"));
    expect(await fingerprint(".awp", "store", "artifact-meta.json")).toBe(before);
  });

  it("merges only the changed keys into what is on disk", async () => {
    await mutate(async (store) => {
      const alpha = await loaded(store, "alpha");
      await store.artifacts.upsert({ ...alpha, retracted: true, retractedReason: "superseded" });
      await store.artifacts.delete("beta");
      // Another writer adds an entry while the session is open
      await writeFile(
        metaPath(),
        JSON.stringify({ ...(await readMeta()), gamma: { channel: "by-hand" } }),
        "utf-8"
      );
    });
    expect(await readMeta()).toEqual({
      alpha: { scope: "society", retracted: true, retractedReason: "superseded" },
      gamma: { channel: "by-hand" },
    });
    // "not-loaded" names no record and no file: a rewrite drops it, as a full export does
  });

  it("refuses to merge into a metadata file that cannot be parsed", async () => {
    await writeFile(metaPath(), "{ not json", "utf-8");
    await expect(
      mutate(async (store) => {
        const alpha = await loaded(store, "alpha");
        await store.artifacts.upsert({ ...alpha, scope: "team" });
      })
    ).rejects.toThrow(/artifact-meta\.json: the file exists but could not be read \(it is not a JSON object/);
    expect(await readFile(metaPath(), "utf-8")).toBe("{ not json");
    expect(await read("artifacts", "alpha.md")).toBe(handWritten("alpha"));
  });
});

describe("collections kept as one file under .awp/store", () => {
  const approvalsPath = (): string => at(".awp", "store", "approvals.json");

  it("leaves the file byte-identical unless the collection changed", async () => {
    const compact = JSON.stringify([approval("appr-1")]);
    await writeFile(approvalsPath(), compact, "utf-8");

    await mutate(retitle("alpha", "Alpha, retitled"), ["artifacts", "approvals"]);
    expect(await readFile(approvalsPath(), "utf-8")).toBe(compact);

    await mutate((store) => store.approvals.create(approval("appr-2")), ["approvals"]);
    const ids = JSON.parse(await readFile(approvalsPath(), "utf-8")).map(
      (a: ApprovalRecord) => a.id
    );
    expect(ids.sort()).toEqual(["appr-1", "appr-2"]);
  });

  it("replaces an empty collection file, but not one it could not read", async () => {
    await writeFile(approvalsPath(), "[]\n", "utf-8");
    await mutate((store) => store.approvals.create(approval("appr-1")), ["approvals"]);
    expect(JSON.parse(await readFile(approvalsPath(), "utf-8"))).toHaveLength(1);

    await writeFile(approvalsPath(), "[ not json", "utf-8");
    await expect(
      mutate((store) => store.approvals.create(approval("appr-2")), ["approvals"])
    ).rejects.toThrow(/approvals\.json: the file exists but could not be read \(it could not be loaded\)/);
    expect(await readFile(approvalsPath(), "utf-8")).toBe("[ not json");
  });
});
