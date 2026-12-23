/**
 * `awp society pause|resume|archive`: a status change stays inside the societies
 * directory whatever the society file says, and is one locked load-check-write, so
 * parallel changes from one or several processes never lose or skip a transition.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { SocietyManager } from "./society.js";
import type { SocietyConfig } from "./types.js";

let base: string;
let root: string;
let outside: string;

function society(id: string, overrides: Partial<SocietyConfig> = {}): SocietyConfig {
  return {
    id,
    manifestoId: "manifesto:test",
    path: join(root, id),
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "active",
    agents: [],
    currentCycle: 0,
    ...overrides,
  };
}

async function plant(dir: string, config: SocietyConfig): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "society.json"), JSON.stringify(config, null, 2) + "\n");
}

async function statusOf(id: string): Promise<string> {
  return (JSON.parse(await readFile(join(root, id, "society.json"), "utf-8")) as SocietyConfig).status;
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "awp-society-status-"));
  root = join(base, "societies");
  outside = join(base, "outside");
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("a planted path in society.json", () => {
  const changes: [string, SocietyConfig["status"], SocietyConfig["status"]][] = [
    ["pauseSociety", "active", "paused"],
    ["resumeSociety", "paused", "active"],
    ["archiveSociety", "active", "archived"],
  ];

  for (const [method, from, to] of changes) {
    it(`${method} writes inside the societies directory, never at the planted path`, async () => {
      await writeFile(join(outside, "society.json"), "outside, must stay\n");
      await plant(join(root, "s1"), society("s1", { status: from, path: outside }));

      const manager = new SocietyManager(root);
      await manager[method as "pauseSociety"]("s1");

      expect(await readFile(join(outside, "society.json"), "utf-8")).toBe("outside, must stay\n");
      expect(await readdir(outside)).toEqual(["society.json"]);
      expect(await statusOf("s1")).toBe(to);
    });
  }

  it("a relative planted path is not followed either", async () => {
    await plant(join(root, "s1"), society("s1", { path: relative(process.cwd(), outside) }));
    await new SocietyManager(root).pauseSociety("s1");
    expect(await readdir(outside)).toEqual([]);
    expect(await statusOf("s1")).toBe("paused");
  });

  it("a planted path naming another society's folder writes neither that society nor its file", async () => {
    await plant(join(root, "b"), society("b", { status: "paused" }));
    const bBefore = await readFile(join(root, "b", "society.json"), "utf-8");
    await plant(join(root, "a"), society("a", { path: join(root, "b") }));
    const manager = new SocietyManager(root);
    await manager.pauseSociety("a");
    expect(await readFile(join(root, "b", "society.json"), "utf-8")).toBe(bBefore);
    expect(await statusOf("a")).toBe("paused");

    // updateSociety too: it writes <societies>/<id>/society.json, whatever `path` says
    await manager.updateSociety(society("a", { path: join(root, "b"), status: "archived" }));
    expect(await readFile(join(root, "b", "society.json"), "utf-8")).toBe(bBefore);
    expect(await statusOf("a")).toBe("archived");
  });

  it("refuses a society file that names another society", async () => {
    await plant(join(root, "other"), society("other"));
    await plant(join(root, "s1"), society("other"));
    await expect(new SocietyManager(root).pauseSociety("s1")).rejects.toThrow(/s1/);
    expect(await statusOf("other")).toBe("active");
    expect(await statusOf("s1")).toBe("active");
  });

  it("refuses an id that is not a single path segment", async () => {
    await plant(join(base, "x"), society("x", { path: join(base, "x") }));
    const before = await readFile(join(base, "x", "society.json"), "utf-8");
    await expect(new SocietyManager(root).pauseSociety("../x")).rejects.toThrow(/society id/);
    expect(await readFile(join(base, "x", "society.json"), "utf-8")).toBe(before);
  });
});

describe("parallel status changes", () => {
  it("lets exactly one of several parallel resumes succeed", async () => {
    await plant(join(root, "s1"), society("s1", { status: "paused" }));
    const manager = new SocietyManager(root);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => manager.resumeSociety("s1"))
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await statusOf("s1")).toBe("active");
  });

  it("never brings an archived society back with a racing resume", async () => {
    const manager = new SocietyManager(root);
    for (let round = 0; round < 10; round++) {
      const id = `s${round}`;
      await plant(join(root, id), society(id, { status: "paused" }));
      await Promise.allSettled([manager.resumeSociety(id), manager.archiveSociety(id)]);
      expect(await statusOf(id)).toBe("archived");
    }
  });

  it("lets exactly one of several processes resume each paused society", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `s${i}`);
    for (const id of ids) await plant(join(root, id), society(id, { status: "paused" }));
    // The workers load the built package, as the CLI does
    const script = join(base, "worker.mjs");
    await writeFile(
      script,
      `
      const { SocietyManager } = await import(${JSON.stringify(new URL("../dist/society.js", import.meta.url).href)});
      const [, , root, startAt, ...ids] = process.argv;
      const manager = new SocietyManager(root);
      const resumed = [];
      // Start together, so the workers overlap
      await new Promise((r) => setTimeout(r, Math.max(0, Number(startAt) - Date.now())));
      for (const id of ids) {
        try {
          await manager.resumeSociety(id);
          resumed.push(id);
        } catch (err) {
          if (!/Can only resume paused/.test(err.message)) throw err;
        }
      }
      process.stdout.write(JSON.stringify(resumed));
      `,
      "utf-8"
    );

    const startAt = String(Date.now() + 1500);
    const outputs = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const child = spawn(process.execPath, ["--no-warnings", script, root, startAt, ...ids], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        const [code] = await once(child, "exit");
        expect(code, stderr).toBe(0);
        return JSON.parse(stdout) as string[];
      })
    );

    expect(outputs.flat().sort()).toEqual([...ids].sort());
    for (const id of ids) expect(await statusOf(id)).toBe("active");
  }, 60_000);
});
