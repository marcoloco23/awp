import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addRemote, removeRemote, listRemotes, getRemote } from "./remote-registry.js";

let testDir: string;

beforeEach(async () => {
  testDir = await mkdtemp(join(tmpdir(), "awp-sync-registry-test-"));
  // Create .awp/sync directory
  await mkdir(join(testDir, ".awp", "sync"), { recursive: true });
});

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true });
});

describe("addRemote", () => {
  it("adds a remote to the registry", async () => {
    await addRemote(testDir, "origin", {
      url: "/tmp/other-workspace",
      transport: "local-fs",
    });

    const remotes = await listRemotes(testDir);
    expect(remotes["origin"]).toBeDefined();
    expect(remotes["origin"].url).toBe("/tmp/other-workspace");
    expect(remotes["origin"].transport).toBe("local-fs");
    expect(remotes["origin"].added).toBeDefined();
  });

  it("rejects duplicate remote names", async () => {
    await addRemote(testDir, "origin", {
      url: "/tmp/workspace-a",
      transport: "local-fs",
    });

    await expect(
      addRemote(testDir, "origin", {
        url: "/tmp/workspace-b",
        transport: "local-fs",
      })
    ).rejects.toThrow(/already exists/);
  });

  it("supports git-remote transport", async () => {
    await addRemote(testDir, "upstream", {
      url: "https://github.com/test/repo.git",
      transport: "git-remote",
    });

    const remote = await getRemote(testDir, "upstream");
    expect(remote?.transport).toBe("git-remote");
  });
});

describe("removeRemote", () => {
  it("removes an existing remote", async () => {
    await addRemote(testDir, "origin", {
      url: "/tmp/workspace",
      transport: "local-fs",
    });

    await removeRemote(testDir, "origin");
    const remotes = await listRemotes(testDir);
    expect(remotes["origin"]).toBeUndefined();
  });

  it("throws when removing non-existent remote", async () => {
    await expect(removeRemote(testDir, "nonexistent")).rejects.toThrow(/not found/);
  });
});

describe("listRemotes", () => {
  it("returns empty object when no remotes configured", async () => {
    const remotes = await listRemotes(testDir);
    expect(remotes).toEqual({});
  });

  it("lists multiple remotes", async () => {
    await addRemote(testDir, "origin", {
      url: "/tmp/a",
      transport: "local-fs",
    });
    await addRemote(testDir, "upstream", {
      url: "/tmp/b",
      transport: "local-fs",
    });

    const remotes = await listRemotes(testDir);
    expect(Object.keys(remotes)).toHaveLength(2);
    expect(remotes["origin"]).toBeDefined();
    expect(remotes["upstream"]).toBeDefined();
  });
});

describe("getRemote", () => {
  it("returns undefined for non-existent remote", async () => {
    const remote = await getRemote(testDir, "nonexistent");
    expect(remote).toBeUndefined();
  });

  it("returns the remote configuration", async () => {
    await addRemote(testDir, "origin", {
      url: "/tmp/workspace",
      transport: "local-fs",
    });

    const remote = await getRemote(testDir, "origin");
    expect(remote?.url).toBe("/tmp/workspace");
  });
});

describe("remote name validation", () => {
  const unsafeNames = ["../../E", "../../../../X", "/abs", "a/b", "a\\b", "..", ".", "", " origin", ".hidden"];

  it("addRemote rejects names that are not a single safe path segment", async () => {
    for (const name of unsafeNames) {
      await expect(
        addRemote(testDir, name, { url: "/tmp/other-workspace", transport: "local-fs" })
      ).rejects.toThrow(/Invalid remote name/);
    }
    expect(await listRemotes(testDir)).toEqual({});
  });

  it("accepts ordinary remote names", async () => {
    for (const name of ["origin", "team-a", "team_b", "backup.2026", "Upstream1"]) {
      await addRemote(testDir, name, { url: "/tmp/other-workspace", transport: "local-fs" });
    }
    expect(Object.keys(await listRemotes(testDir))).toHaveLength(5);
  });
});

describe("remote names that shadow Object.prototype members", () => {
  it("treats constructor / toString / hasOwnProperty as ordinary, initially absent names", async () => {
    for (const name of ["constructor", "toString", "hasOwnProperty"]) {
      expect(await getRemote(testDir, name)).toBeUndefined();
      await expect(removeRemote(testDir, name)).rejects.toThrow(/not found/);
      await addRemote(testDir, name, { url: "/tmp/other-workspace", transport: "local-fs" });
      expect((await getRemote(testDir, name))?.url).toBe("/tmp/other-workspace");
    }
    expect(Object.keys(await listRemotes(testDir)).sort()).toEqual([
      "constructor",
      "hasOwnProperty",
      "toString",
    ]);
    await removeRemote(testDir, "constructor");
    expect(await getRemote(testDir, "constructor")).toBeUndefined();
  });

  it("keeps a __proto__ entry from an existing registry as an ordinary remote", async () => {
    expect(await getRemote(testDir, "__proto__")).toBeUndefined();
    const entry = { url: "/tmp/proto-ws", transport: "local-fs", added: "2026-01-01T00:00:00.000Z", lastSync: null };
    await writeFile(
      join(testDir, ".awp", "sync", "remotes.json"),
      `{"version":1,"remotes":{"__proto__":${JSON.stringify(entry)},"origin":${JSON.stringify(entry)}}}`
    );

    expect(Object.keys(await listRemotes(testDir)).sort()).toEqual(["__proto__", "origin"]);
    expect((await getRemote(testDir, "__proto__"))?.url).toBe("/tmp/proto-ws");

    // A write to another remote must not drop it.
    await addRemote(testDir, "second", { url: "/tmp/other-workspace", transport: "local-fs" });
    expect((await getRemote(testDir, "__proto__"))?.url).toBe("/tmp/proto-ws");

    await removeRemote(testDir, "__proto__");
    expect(await getRemote(testDir, "__proto__")).toBeUndefined();
    expect(Object.keys(await listRemotes(testDir)).sort()).toEqual(["origin", "second"]);
  });
});
