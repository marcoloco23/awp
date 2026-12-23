import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, writeFile, rm, realpath, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { requireWorkspaceRoot, mutateWorkspace, fail, skipWrite } from "./cli-utils.js";

async function makeWorkspace(): Promise<string> {
  const dir = join(tmpdir(), `awp-cli-cu-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(dir, ".awp"), { recursive: true });
  await writeFile(
    join(dir, ".awp", "workspace.json"),
    JSON.stringify({ awp: "1.0.0", name: "t", id: "urn:awp:workspace:t" })
  );
  return dir;
}

describe("requireWorkspaceRoot", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = process.cwd();
  });
  afterEach(() => {
    process.chdir(cwd);
  });

  it("returns the workspace root when inside one", async () => {
    const root = await makeWorkspace();
    const realRoot = await realpath(root);
    process.chdir(realRoot);
    try {
      expect(await requireWorkspaceRoot()).toBe(realRoot);
    } finally {
      process.chdir(cwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exits when no workspace found", async () => {
    const empty = join(tmpdir(), `awp-empty-${Date.now()}`);
    await mkdir(empty, { recursive: true });
    process.chdir(empty);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit called");
    }) as never);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(requireWorkspaceRoot()).rejects.toThrow("process.exit called");
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
      process.chdir(cwd);
      await rm(empty, { recursive: true, force: true });
    }
  });
});

describe("mutateWorkspace", () => {
  let root: string;
  beforeEach(async () => {
    root = await makeWorkspace();
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const swarm = {
    slug: "s",
    frontmatter: {
      awp: "1.0.0",
      cdp: "1.0",
      type: "swarm" as const,
      id: "swarm:s",
      name: "S",
      goal: "g",
      status: "recruiting" as const,
      created: "2026-01-01T00:00:00.000Z",
      roles: [],
    },
    body: "# S\n",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  /** Files under the workspace, without workspace.json: what a session wrote or left behind. */
  async function written(): Promise<string[]> {
    const files = await readdir(root, { recursive: true, withFileTypes: true });
    return files.filter((f) => f.isFile() && f.name !== "workspace.json").map((f) => f.name);
  }

  it("writes what the callback saved and returns its result", async () => {
    const result = await mutateWorkspace(root, ["swarms"], async (store) => {
      await store.swarms.upsert(swarm);
      return 7;
    });
    expect(result).toBe(7);
    expect(await written()).toEqual(["s.md"]);
  });

  it("skipWrite returns its value, writes nothing and releases the lock", async () => {
    const result = await mutateWorkspace(
      root,
      ["swarms"],
      async (store): Promise<number | null> => {
        await store.swarms.upsert(swarm);
        skipWrite(null);
      }
    );
    expect(result).toBeNull();
    expect(await written()).toEqual([]);
  });

  it("fail prints the message, exits 1, writes nothing and releases the lock", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit called");
    }) as never);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        mutateWorkspace(root, ["swarms"], async (store) => {
          await store.swarms.upsert(swarm);
          fail("nope");
        })
      ).rejects.toThrow("process.exit called");
      expect(errSpy).toHaveBeenCalledWith("nope");
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(await written()).toEqual([]);
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("passes other errors on", async () => {
    await expect(
      mutateWorkspace(root, ["swarms"], async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(await written()).toEqual([]);
  });
});
