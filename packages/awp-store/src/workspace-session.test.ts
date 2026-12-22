import { AsyncResource } from "node:async_hooks";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openSocietyStore, withWorkspaceStore } from "./workspace-session.js";
import type { SocietyStore } from "./types.js";

const KEY = "memory/2026-06-01.md";

let dir: string;
let url: string;
let savedUrl: string | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "awp-session-"));
  url = `sqlite://${join(dir, "live.db")}`;
  savedUrl = process.env.AWP_STORE_URL;
  process.env.AWP_STORE_URL = url;
});

afterEach(async () => {
  if (savedUrl === undefined) delete process.env.AWP_STORE_URL;
  else process.env.AWP_STORE_URL = savedUrl;
  await rm(dir, { recursive: true, force: true });
});

/** Read the entry list, wait, write it back with one more entry: lost unless serialized */
async function appendEntry(store: SocietyStore, entry: string, pauseMs = 0): Promise<void> {
  const existing = await store.documents.get(KEY);
  const entries = [...((existing?.frontmatter.entries as string[] | undefined) ?? []), entry];
  if (pauseMs) await sleep(pauseMs);
  await store.documents.upsert({
    key: KEY,
    docType: "memory-daily",
    frontmatter: { entries },
    body: "",
    updatedAt: new Date().toISOString(),
  });
}

async function readEntries(): Promise<string[]> {
  const doc = await withWorkspaceStore(dir, (store) => store.documents.get(KEY));
  return ((doc?.frontmatter.entries as string[] | undefined) ?? []).sort();
}

describe("withWorkspaceStore on a live SQLite database (AWP_STORE_URL)", () => {
  it("keeps every update when sessions of one process read, wait and write", async () => {
    const names = Array.from({ length: 10 }, (_, i) => `entry-${i}`);
    await Promise.all(
      names.map((name) =>
        withWorkspaceStore(dir, (store) => appendEntry(store, name, 5), { mutate: true })
      )
    );
    expect(await readEntries()).toEqual(names.sort());
  });

  it("keeps every update when separate processes read, wait and write", async () => {
    // The workers load the built package, as the CLI and the MCP server do
    const script = join(dir, "worker.mjs");
    await writeFile(
      script,
      `
      const { withWorkspaceStore } = await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
      const [, , root, worker] = process.argv;
      for (let i = 0; i < 5; i++) {
        await withWorkspaceStore(
          root,
          async (store) => {
            const existing = await store.documents.get(${JSON.stringify(KEY)});
            const entries = [...(existing?.frontmatter.entries ?? []), "w" + worker + "-" + i];
            await new Promise((r) => setTimeout(r, 2));
            await store.documents.upsert({
              key: ${JSON.stringify(KEY)},
              docType: "memory-daily",
              frontmatter: { entries },
              body: "",
              updatedAt: new Date().toISOString(),
            });
          },
          { mutate: true }
        );
      }
      `,
      "utf-8"
    );
    await (await openSocietyStore({ url })).close();

    const failures: string[] = [];
    await Promise.all(
      Array.from({ length: 12 }, async (_, worker) => {
        const child = spawn(process.execPath, ["--no-warnings", script, dir, String(worker)], {
          env: { ...process.env, AWP_STORE_URL: url },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        const [code] = await once(child, "exit");
        if (code !== 0) failures.push(stderr.trim().split("\n").slice(0, 6).join("\n"));
      })
    );

    expect(failures).toEqual([]);
    const expected = Array.from({ length: 12 }, (_, w) =>
      Array.from({ length: 5 }, (_, i) => `w${w}-${i}`)
    ).flat();
    expect(await readEntries()).toEqual(expected.sort());
  }, 60_000);

  it("rolls back everything a failed session wrote", async () => {
    await withWorkspaceStore(dir, (store) => appendEntry(store, "kept"), { mutate: true });
    await expect(
      withWorkspaceStore(
        dir,
        async (store) => {
          await appendEntry(store, "lost");
          throw new Error("session failed");
        },
        { mutate: true }
      )
    ).rejects.toThrow("session failed");
    expect(await readEntries()).toEqual(["kept"]);
  });

  it("lets a nested session join the open one instead of waiting for it", async () => {
    await withWorkspaceStore(
      dir,
      async (store) => {
        await appendEntry(store, "outer");
        // A read nested in the session sees what the session wrote so far
        const seen = await withWorkspaceStore(dir, (inner) => inner.documents.get(KEY));
        expect(seen?.frontmatter.entries).toEqual(["outer"]);
        await withWorkspaceStore(dir, (inner) => appendEntry(inner, "inner"), { mutate: true });
      },
      { mutate: true }
    );
    expect(await readEntries()).toEqual(["inner", "outer"]);
  }, 4000);

  it("does not let work that outlives a session join its finished transaction", async () => {
    let later!: () => Promise<void>;
    await withWorkspaceStore(
      dir,
      async (store) => {
        await appendEntry(store, "first");
        // Bound inside the session, run after it: carries the session's async context
        later = AsyncResource.bind(() =>
          withWorkspaceStore(dir, (inner) => appendEntry(inner, "later"), { mutate: true })
        );
      },
      { mutate: true }
    );
    await later();
    expect(await readEntries()).toEqual(["first", "later"]);
  });

  it("runs a mutating session on a passed-in store as one transaction, nested calls included", async () => {
    const store = await openSocietyStore({ url });
    try {
      await expect(
        withWorkspaceStore(
          dir,
          async (tx) => {
            await appendEntry(tx, "outer");
            await withWorkspaceStore(dir, (inner) => appendEntry(inner, "inner"), {
              store,
              mutate: true,
            });
            throw new Error("session failed");
          },
          { store, mutate: true }
        )
      ).rejects.toThrow("session failed");
      expect(await store.documents.get(KEY)).toBeNull();
    } finally {
      await store.close();
    }
  });

  it("opens a database 20 processes are opening at the same moment", async () => {
    const script = join(dir, "open.mjs");
    await writeFile(
      script,
      `
      const { openSocietyStore } = await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
      const [, , url, startAt] = process.argv;
      await new Promise((r) => setTimeout(r, Math.max(0, Number(startAt) - Date.now())));
      for (let i = 0; i < 20; i++) await (await openSocietyStore({ url })).close();
      `,
      "utf-8"
    );
    const startAt = String(Date.now() + 400);
    const errors: string[] = [];
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        const child = spawn(process.execPath, ["--no-warnings", script, url, startAt], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        const [code] = await once(child, "exit");
        if (code !== 0) errors.push(/database is locked/.exec(stderr)?.[0] ?? stderr.slice(0, 300));
      })
    );
    expect(errors).toEqual([]);
  }, 60_000);
});
