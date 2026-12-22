/**
 * The queue directory of a lock is removed by the last waiter to leave. A waiter
 * that arrives at that moment sees its mkdir or its ticket write fail with ENOENT
 * and must try again (seen on CI, where it turned a lock acquisition into an error).
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const faults = { mkdir: 0, writeFile: 0 };

function enoent(syscall: string, path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOENT: no such file or directory, ${syscall} '${path}'`), {
    code: "ENOENT",
    syscall,
    path,
  });
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const mkdir = (async (path: unknown, ...rest: unknown[]) => {
    if (String(path).endsWith(".queue") && faults.mkdir > 0) {
      faults.mkdir -= 1;
      throw enoent("mkdir", String(path));
    }
    return (actual.mkdir as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.mkdir;
  const writeFile = (async (path: unknown, ...rest: unknown[]) => {
    if (String(path).includes(".queue") && faults.writeFile > 0) {
      faults.writeFile -= 1;
      throw enoent("open", String(path));
    }
    return (actual.writeFile as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.writeFile;
  return { ...actual, mkdir, writeFile, default: { ...actual, mkdir, writeFile } };
});

const { withFileLock } = await import("./safe-io.js");

let testDir: string;
let savedIdFile: string | undefined;

beforeEach(async () => {
  testDir = await mkdtemp(join(tmpdir(), "awp-queue-faults-"));
  savedIdFile = process.env.AWP_MACHINE_ID_FILE;
  process.env.AWP_MACHINE_ID_FILE = join(testDir, "machine-id");
  faults.mkdir = 0;
  faults.writeFile = 0;
});

afterEach(async () => {
  if (savedIdFile === undefined) delete process.env.AWP_MACHINE_ID_FILE;
  else process.env.AWP_MACHINE_ID_FILE = savedIdFile;
  await rm(testDir, { recursive: true, force: true });
});

describe("queueing for a lock while its queue directory vanishes", () => {
  for (const call of ["mkdir", "writeFile"] as const) {
    it(`tries again when ${call} fails with ENOENT`, async () => {
      const filePath = join(testDir, "data.md");
      const lockPath = `${filePath}.lock`;
      // Held by a live process for a moment, so that the caller has to queue
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: "x" }), "utf-8");
      setTimeout(() => void rm(lockPath, { force: true }), 150);
      faults[call] = 3;
      expect(await withFileLock(filePath, async () => "ran", { timeout: 5000 })).toBe("ran");
      expect(faults[call]).toBe(0);
    });
  }
});
