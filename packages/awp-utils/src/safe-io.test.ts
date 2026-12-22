import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, writeFile, readdir, rm, mkdir, utimes } from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { createInterface } from "node:readline";
import {
  atomicWriteFile,
  withFileLock,
  withStoreLock,
  safeWriteJson,
  loadJsonFile,
  getMachineId,
} from "./safe-io.js";

let testDir: string;

// The machine id of these tests lives in a temp directory, not in the user's home
let idDir: string;
let savedIdFile: string | undefined;

beforeAll(() => {
  idDir = mkdtempSync(join(tmpdir(), "awp-machine-id-"));
  savedIdFile = process.env.AWP_MACHINE_ID_FILE;
  process.env.AWP_MACHINE_ID_FILE = join(idDir, "machine-id");
});

afterAll(() => {
  if (savedIdFile === undefined) delete process.env.AWP_MACHINE_ID_FILE;
  else process.env.AWP_MACHINE_ID_FILE = savedIdFile;
  rmSync(idDir, { recursive: true, force: true });
});

beforeEach(async () => {
  testDir = await mkdtemp(join(tmpdir(), "awp-safe-io-test-"));
});

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// atomicWriteFile
// ─────────────────────────────────────────────────────────────────────────────

describe("atomicWriteFile", () => {
  it("writes file content correctly", async () => {
    const filePath = join(testDir, "test.md");
    await atomicWriteFile(filePath, "hello world");
    const content = await readFile(filePath, "utf-8");
    expect(content).toBe("hello world");
  });

  it("creates parent directories", async () => {
    const filePath = join(testDir, "a", "b", "c", "test.md");
    await atomicWriteFile(filePath, "nested");
    const content = await readFile(filePath, "utf-8");
    expect(content).toBe("nested");
  });

  it("does not create .bak by default", async () => {
    const filePath = join(testDir, "test.md");
    await writeFile(filePath, "original", "utf-8");
    await atomicWriteFile(filePath, "updated");

    expect(await readFile(filePath, "utf-8")).toBe("updated");
    expect(existsSync(`${filePath}.bak`)).toBe(false);
  });

  it("creates .bak on overwrite when backup=true", async () => {
    const filePath = join(testDir, "test.md");
    await writeFile(filePath, "original", "utf-8");
    await atomicWriteFile(filePath, "updated", { backup: true });

    expect(await readFile(filePath, "utf-8")).toBe("updated");
    expect(await readFile(`${filePath}.bak`, "utf-8")).toBe("original");
  });

  it("rotates backups on repeated overwrites when backup=true", async () => {
    const filePath = join(testDir, "test.md");

    await writeFile(filePath, "v1", "utf-8");
    await atomicWriteFile(filePath, "v2", { backup: true });
    await atomicWriteFile(filePath, "v3", { backup: true });
    await atomicWriteFile(filePath, "v4", { backup: true });

    expect(await readFile(filePath, "utf-8")).toBe("v4");
    expect(await readFile(`${filePath}.bak`, "utf-8")).toBe("v3");
    expect(await readFile(`${filePath}.bak.1`, "utf-8")).toBe("v2");
    expect(await readFile(`${filePath}.bak.2`, "utf-8")).toBe("v1");
  });

  it("does not create backup when backup=false", async () => {
    const filePath = join(testDir, "test.md");
    await writeFile(filePath, "original", "utf-8");
    await atomicWriteFile(filePath, "updated", { backup: false });

    expect(await readFile(filePath, "utf-8")).toBe("updated");
    expect(existsSync(`${filePath}.bak`)).toBe(false);
  });

  it("does not leave temp files on success", async () => {
    const filePath = join(testDir, "test.md");
    await atomicWriteFile(filePath, "content");

    const files = await readdir(testDir);
    expect(files.filter((f) => f.includes(".tmp"))).toHaveLength(0);
  });

  it("respects maxBackups option", async () => {
    const filePath = join(testDir, "test.md");

    await writeFile(filePath, "v1", "utf-8");
    for (let i = 2; i <= 6; i++) {
      await atomicWriteFile(filePath, `v${i}`, { backup: true, maxBackups: 2 });
    }

    // Should only keep 2 backups: .bak and .bak.1
    expect(existsSync(`${filePath}.bak`)).toBe(true);
    expect(existsSync(`${filePath}.bak.1`)).toBe(true);
    // .bak.2 should not exist (maxBackups=2 means slots: .bak, .bak.1)
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// withFileLock
// ─────────────────────────────────────────────────────────────────────────────

describe("withFileLock", () => {
  it("acquires lock and runs callback", async () => {
    const filePath = join(testDir, "data.md");
    const result = await withFileLock(filePath, async () => {
      return 42;
    });
    expect(result).toBe(42);
  });

  it("cleans up lock file after callback", async () => {
    const filePath = join(testDir, "data.md");
    await withFileLock(filePath, async () => {});

    const files = await readdir(testDir);
    expect(files.filter((f) => f.includes(".lock"))).toHaveLength(0);
  });

  it("cleans up lock file after callback throws", async () => {
    const filePath = join(testDir, "data.md");
    await expect(
      withFileLock(filePath, async () => {
        throw new Error("test error");
      })
    ).rejects.toThrow("test error");

    const files = await readdir(testDir);
    expect(files.filter((f) => f.includes(".lock"))).toHaveLength(0);
  });

  it("serializes concurrent access", async () => {
    const filePath = join(testDir, "counter.txt");
    await writeFile(filePath, "0", "utf-8");

    // Run 5 concurrent increments
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        withFileLock(filePath, async () => {
          const val = parseInt(await readFile(filePath, "utf-8"), 10);
          await writeFile(filePath, String(val + 1), "utf-8");
          return val + 1;
        })
      )
    );

    // All increments should have serialized correctly
    const finalValue = await readFile(filePath, "utf-8");
    expect(parseInt(finalValue, 10)).toBe(5);
    // Results should contain all values 1-5
    expect(results.sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("strictly enforces mutual exclusion across concurrent same-process coroutines with async work", async () => {
    const filePath = join(testDir, "mutex.txt");
    await writeFile(filePath, "0", "utf-8");

    let activeHolders = 0;
    let maxConcurrentHolders = 0;

    await Promise.all(
      Array.from({ length: 8 }, () =>
        withFileLock(filePath, async () => {
          activeHolders++;
          maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
          const current = parseInt(await readFile(filePath, "utf-8"), 10);
          // Yield across timers so any broken re-entrant lock would overlap here
          await new Promise((r) => setTimeout(r, 15));
          await writeFile(filePath, String(current + 1), "utf-8");
          activeHolders--;
        })
      )
    );

    expect(maxConcurrentHolders).toBe(1);
    expect(parseInt(await readFile(filePath, "utf-8"), 10)).toBe(8);
  });

  it("does not unlink a lock file replaced by a different owner token", async () => {
    const filePath = join(testDir, "owner.txt");
    const lockPath = `${filePath}.lock`;
    const foreignPayload = JSON.stringify({
      pid: process.pid,
      token: "foreign-owner-token",
      createdAt: new Date().toISOString(),
    });

    await withFileLock(filePath, async () => {
      // Simulate another owner taking over the lock file
      await writeFile(lockPath, foreignPayload, "utf-8");
    });

    // Release must preserve the foreign owner's lock file
    expect(existsSync(lockPath)).toBe(true);
    const remaining = JSON.parse(await readFile(lockPath, "utf-8")) as { token?: string };
    expect(remaining.token).toBe("foreign-owner-token");
    await rm(lockPath, { force: true });
  });

  it("supports nested lock counting", async () => {
    const filePath = join(testDir, "data.md");
    const result = await withFileLock(filePath, async () => {
      // Nested lock on same file should not deadlock
      return withFileLock(filePath, async () => {
        return "nested ok";
      });
    });
    expect(result).toBe("nested ok");
  });

  it("times out if lock cannot be acquired", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;

    // Create a lock file from a "live" process (our own PID)
    await mkdir(testDir, { recursive: true });
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
      "utf-8"
    );

    // Should timeout since lock is held by a "live" process
    await expect(
      withFileLock(filePath, async () => {}, { timeout: 200 })
    ).rejects.toThrow(/timeout/i);

    // Clean up the lock file manually
    await rm(lockPath, { force: true });
  });

  it("detects stale locks from dead process", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;

    // Create a lock from a definitely-dead PID
    await mkdir(testDir, { recursive: true });
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 999999999, createdAt: new Date().toISOString() }),
      "utf-8"
    );

    // Should succeed because the PID is dead
    const result = await withFileLock(filePath, async () => "recovered");
    expect(result).toBe("recovered");
  });

  it("does not run the callback again when it fails with EEXIST", async () => {
    const filePath = join(testDir, "data.md");
    let runs = 0;
    await expect(
      withFileLock(filePath, async () => {
        runs++;
        throw Object.assign(new Error("file exists"), { code: "EEXIST" });
      })
    ).rejects.toThrow("file exists");
    expect(runs).toBe(1);
    expect(existsSync(`${filePath}.lock`)).toBe(false);
  });

  it("never breaks a live holder on this host, however old its lock is", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    const old = new Date(Date.now() - 2_000_000).toISOString();

    for (const host of [hostname(), undefined]) {
      await writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, host, createdAt: old }),
        "utf-8"
      );
      await expect(
        withFileLock(filePath, async () => {}, { timeout: 200, staleThreshold: 1 })
      ).rejects.toThrow(/timeout/i);
      expect(existsSync(lockPath)).toBe(true);
    }
    await rm(lockPath, { force: true });
  });

  it("waits for a live holder in another process and takes over once it is dead", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    try {
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: holder.pid,
          host: hostname(),
          createdAt: new Date(Date.now() - 2_000_000).toISOString(),
        }),
        "utf-8"
      );
      await expect(withFileLock(filePath, async () => {}, { timeout: 300 })).rejects.toThrow(
        new RegExp(`pid=${holder.pid}`)
      );
    } finally {
      holder.kill("SIGKILL");
      await once(holder, "exit");
    }
    expect(await withFileLock(filePath, async () => "recovered")).toBe("recovered");
  });

  // Signal 0 to pid 1 is refused with EPERM unless we are root or share its user
  const mayNotSignalPid1 = ((): boolean => {
    try {
      process.kill(1, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  })();

  it.skipIf(!mayNotSignalPid1)("treats a process it may not signal (EPERM) as alive", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;

    await writeFile(
      lockPath,
      JSON.stringify({ pid: 1, host: hostname(), createdAt: new Date().toISOString() }),
      "utf-8"
    );
    await expect(withFileLock(filePath, async () => {}, { timeout: 200 })).rejects.toThrow(
      /timeout.*pid=1 /i
    );
    expect(existsSync(lockPath)).toBe(true);
    await rm(lockPath, { force: true });
  });

  it("judges a lock from another host by its age, not by its pid", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    const foreign = (ageMs: number) =>
      JSON.stringify({
        pid: 999999999,
        host: "some-other-host.invalid",
        createdAt: new Date(Date.now() - ageMs).toISOString(),
      });

    await writeFile(lockPath, foreign(5_000), "utf-8");
    await expect(withFileLock(filePath, async () => {}, { timeout: 200 })).rejects.toThrow(
      /timeout/i
    );

    await writeFile(lockPath, foreign(31_000), "utf-8");
    expect(await withFileLock(filePath, async () => "recovered")).toBe("recovered");
  });

  it("breaks an unreadable lock only once it is old", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;

    await writeFile(lockPath, "{ not json", "utf-8");
    await expect(withFileLock(filePath, async () => {}, { timeout: 400 })).rejects.toThrow(
      /timeout/i
    );

    const past = new Date(Date.now() - 31_000);
    await utimes(lockPath, past, past);
    expect(await withFileLock(filePath, async () => "recovered")).toBe("recovered");
  });

  it("leaves the stale lock alone while another breaker holds the guard", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    const dead = JSON.stringify({ pid: 999999999, createdAt: new Date().toISOString() });

    await writeFile(lockPath, dead, "utf-8");
    await writeFile(`${lockPath}.break`, "{}", "utf-8");
    await expect(withFileLock(filePath, async () => {}, { timeout: 200 })).rejects.toThrow(
      /timeout/i
    );
    expect(await readFile(lockPath, "utf-8")).toBe(dead);

    // A guard left behind by a breaker that crashed long ago is cleared
    const past = new Date(Date.now() - 31_000);
    await utimes(`${lockPath}.break`, past, past);
    expect(await withFileLock(filePath, async () => "recovered")).toBe("recovered");
    expect(existsSync(`${lockPath}.break`)).toBe(false);
  });

  it("clears the guard of a breaker that died, at once", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    const dead = { pid: 999999999, host: hostname(), createdAt: new Date().toISOString() };

    await writeFile(lockPath, JSON.stringify(dead), "utf-8");
    await writeFile(`${lockPath}.break`, JSON.stringify(dead), "utf-8");
    expect(await withFileLock(filePath, async () => "recovered", { timeout: 2000 })).toBe(
      "recovered"
    );
    expect(existsSync(`${lockPath}.break`)).toBe(false);

    // The guard of a breaker that is alive stays, however old it is
    const live = { ...dead, pid: process.pid };
    await writeFile(lockPath, JSON.stringify(dead), "utf-8");
    await writeFile(`${lockPath}.break`, JSON.stringify(live), "utf-8");
    const past = new Date(Date.now() - 31_000);
    await utimes(`${lockPath}.break`, past, past);
    await expect(withFileLock(filePath, async () => {}, { timeout: 200 })).rejects.toThrow(
      /timeout/i
    );
    expect(existsSync(`${lockPath}.break`)).toBe(true);
  });

  it("removes the temp files of dead processes when it has to wait for the lock", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const temp = (name: string) => join(testDir, name);
    const old = new Date(Date.now() - 10_000);
    const leftovers = [
      `.data.md.lock.999999999.${uuid}.tmp`,
      `.data.md.lock.break.999999999.${uuid}.tmp`,
    ];
    const kept = [
      `.data.md.lock.${process.pid}.${uuid}.tmp`, // its process is alive
      `.data.md.lock.999999998.${uuid}.tmp`, // too recent to be sure
      `.other.md.lock.999999999.${uuid}.tmp`, // another lock's
      `data.md.999999999.${uuid}.tmp`, // not a lock temp file
    ];
    for (const name of [...leftovers, ...kept]) {
      await writeFile(temp(name), "{}", "utf-8");
      if (name !== kept[1]) await utimes(temp(name), old, old);
    }
    // Held by a live process for a moment, so that the caller has to wait
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: "x" }), "utf-8");
    setTimeout(() => void rm(lockPath, { force: true }), 100);

    await withFileLock(filePath, async () => {});
    expect(leftovers.filter((name) => existsSync(temp(name)))).toEqual([]);
    expect(kept.filter((name) => !existsSync(temp(name)))).toEqual([]);
  });

  it("writes a lock file that names pid, host, machine, token and creation time", async () => {
    const filePath = join(testDir, "data.md");
    await withFileLock(filePath, async () => {
      const payload = JSON.parse(await readFile(`${filePath}.lock`, "utf-8"));
      expect(payload).toEqual({
        pid: process.pid,
        host: hostname(),
        machine: getMachineId(),
        token: expect.any(String),
        createdAt: expect.any(String),
      });
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Machine identity
// ─────────────────────────────────────────────────────────────────────────────

describe("machine identity of a lock", () => {
  const useIdFile = (path: string): (() => void) => {
    const saved = process.env.AWP_MACHINE_ID_FILE;
    process.env.AWP_MACHINE_ID_FILE = path;
    return () => {
      process.env.AWP_MACHINE_ID_FILE = saved;
    };
  };

  it("is created once and read from its file afterwards", async () => {
    const restore = useIdFile(join(testDir, "config", "awp", "machine-id"));
    try {
      const id = getMachineId();
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect((await readFile(join(testDir, "config", "awp", "machine-id"), "utf-8")).trim()).toBe(
        id
      );
      expect(await readdir(join(testDir, "config", "awp"))).toEqual(["machine-id"]);
      expect(getMachineId()).toBe(id);
    } finally {
      restore();
    }
  });

  it("is the same for 12 processes that create it at the same moment", async () => {
    const idFile = join(testDir, "fresh", "machine-id");
    const script = join(testDir, "id.mjs");
    await writeFile(
      script,
      `
      const { getMachineId } = await import(${JSON.stringify(new URL("../dist/safe-io.js", import.meta.url).href)});
      await new Promise((r) => setTimeout(r, Math.max(0, Number(process.argv[2]) - Date.now())));
      console.log(getMachineId());
      `,
      "utf-8"
    );
    const startAt = String(Date.now() + 500);
    const ids = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const child = spawn(process.execPath, [script, startAt], {
          stdio: ["ignore", "pipe", "inherit"],
          env: { ...process.env, AWP_MACHINE_ID_FILE: idFile },
        });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        await once(child, "exit");
        return out.trim();
      })
    );
    const onDisk = (await readFile(idFile, "utf-8")).trim();
    expect(onDisk).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids).toEqual(Array(12).fill(onDisk));
    expect(await readdir(join(testDir, "fresh"))).toEqual(["machine-id"]);
  }, 30_000);

  it("falls back to the host name when the id cannot be stored", async () => {
    await writeFile(join(testDir, "a-file"), "", "utf-8");
    const restore = useIdFile(join(testDir, "a-file", "machine-id"));
    try {
      expect(getMachineId()).toBeUndefined();
      const filePath = join(testDir, "data.md");
      await withFileLock(filePath, async () => {
        const payload = JSON.parse(await readFile(`${filePath}.lock`, "utf-8"));
        expect(payload.host).toBe(hostname());
        expect("machine" in payload).toBe(false);
      });
    } finally {
      restore();
    }
  });

  it("treats an empty environment variable as unset, and never writes into the current directory", async () => {
    const home = join(testDir, "home");
    const cwd = join(testDir, "cwd");
    await mkdir(home);
    await mkdir(cwd);
    const script = join(testDir, "id-env.mjs");
    await writeFile(
      script,
      `
      const { getMachineId } = await import(${JSON.stringify(new URL("../dist/safe-io.js", import.meta.url).href)});
      console.log(getMachineId());
      `,
      "utf-8"
    );
    const child = spawn(process.execPath, [script], {
      cwd,
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: "",
        APPDATA: "",
        AWP_MACHINE_ID_FILE: "",
      },
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    await once(child, "exit");
    expect(await readdir(cwd)).toEqual([]);
    const stored =
      process.platform === "win32"
        ? join(home, "AppData", "Roaming", "awp", "machine-id")
        : join(home, ".config", "awp", "machine-id");
    expect((await readFile(stored, "utf-8")).trim()).toBe(out.trim());
    expect(out.trim()).toMatch(/^[0-9a-f-]{36}$/);
  }, 30_000);

  it("knows its own machine by the id, whatever the host name has become", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    const lock = (machine: string | undefined, host: string, pid: number) =>
      JSON.stringify({ pid, host, machine, createdAt: new Date().toISOString() });

    // Same machine under an earlier host name, holder dead: broken at once
    await writeFile(lockPath, lock(getMachineId(), "earlier-name.invalid", 999999999), "utf-8");
    expect(await withFileLock(filePath, async () => "recovered", { timeout: 2000 })).toBe(
      "recovered"
    );

    // Same machine under an earlier host name, holder alive: never broken
    await writeFile(lockPath, lock(getMachineId(), "earlier-name.invalid", process.pid), "utf-8");
    await expect(
      withFileLock(filePath, async () => {}, { timeout: 200, staleThreshold: 1 })
    ).rejects.toThrow(/timeout/i);

    // Another machine that happens to share the host name: its pid means nothing here
    await writeFile(lockPath, lock("another-machine-id", hostname(), 999999999), "utf-8");
    await expect(withFileLock(filePath, async () => {}, { timeout: 200 })).rejects.toThrow(
      /timeout/i
    );
    await rm(lockPath, { force: true });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Waiting in line
// ─────────────────────────────────────────────────────────────────────────────

describe("withFileLock queue", () => {
  /** A ticket as a waiter on another machine would have written it, `ageMs` ago */
  async function putTicket(
    lockPath: string,
    pid: number,
    deadline: number,
    ageMs = 1000
  ): Promise<string> {
    const pad = (ms: number) => String(ms).padStart(14, "0");
    const name = [pad(Date.now() - ageMs), pad(deadline), pid, "ffffffff", "abcd1234"].join(".");
    await mkdir(`${lockPath}.queue`, { recursive: true });
    await writeFile(join(`${lockPath}.queue`, name), "", "utf-8");
    return join(`${lockPath}.queue`, name);
  }

  it("does not take a free lock while an earlier waiter is in line", async () => {
    const filePath = join(testDir, "data.md");
    const ticket = await putTicket(`${filePath}.lock`, process.pid, Date.now() + 60_000);
    let ran = false;
    await expect(
      withFileLock(
        filePath,
        async () => {
          ran = true;
        },
        { timeout: 300 }
      )
    ).rejects.toThrow(/timeout/i);
    expect(ran).toBe(false);
    // The earlier ticket stays; the one of the caller that gave up is gone
    expect(await readdir(`${filePath}.lock.queue`)).toEqual([basename(ticket)]);
  });

  it("passes a waiter whose time to give up is long past", async () => {
    const filePath = join(testDir, "data.md");
    await putTicket(`${filePath}.lock`, process.pid, Date.now() - 5_000);
    expect(await withFileLock(filePath, async () => "ran", { timeout: 2000 })).toBe("ran");
    expect(existsSync(`${filePath}.lock.queue`)).toBe(false);
  });

  it("passes a ticket queued over a minute ago, whatever deadline it names", async () => {
    const filePath = join(testDir, "data.md");
    // Far-future deadline, another machine's tag: neither rule for its process applies
    await putTicket(`${filePath}.lock`, process.pid, Date.now() + 86_400_000 * 365, 63_000);
    const startedAt = Date.now();
    expect(await withFileLock(filePath, async () => "ran", { timeout: 5000 })).toBe("ran");
    expect(Date.now() - startedAt).toBeLessThan(400);
  });

  it("passes a first waiter that does not take a free lock", async () => {
    const filePath = join(testDir, "data.md");
    const queueDir = `${filePath}.lock.queue`;
    // Queued just now by a live process that never looks: a stopped or planted waiter
    const pad = (ms: number) => String(ms).padStart(14, "0");
    const idle = [
      pad(Date.now() - 50),
      pad(Date.now() + 60_000),
      process.pid,
      "ffffffff",
      "abcd1234",
    ].join(".");
    await mkdir(queueDir);
    await writeFile(join(queueDir, idle), "", "utf-8");

    const startedAt = Date.now();
    expect(await withFileLock(filePath, async () => "ran", { timeout: 5000 })).toBe("ran");
    const waited = Date.now() - startedAt;
    expect(waited).toBeGreaterThan(300); // a waiter that is merely slow keeps its turn
    expect(waited).toBeLessThan(2000);
    // Its ticket was moved out of the way, so the next caller does not wait again
    expect(existsSync(join(queueDir, idle))).toBe(false);
  });

  it("puts its ticket back when somebody removed it", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    const queueDir = `${lockPath}.queue`;
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: "x" }), "utf-8");
    const waiting = withFileLock(filePath, async () => "ran", { timeout: 10_000 });
    const tickets = async (): Promise<string[]> => readdir(queueDir).catch(() => []);
    const until = async (done: () => Promise<boolean>): Promise<void> => {
      for (let i = 0; i < 300 && !(await done()); i++) await new Promise((r) => setTimeout(r, 10));
    };
    await until(async () => (await tickets()).length === 1);
    const [mine] = await tickets();
    expect(mine).toBeDefined();

    await rm(queueDir, { recursive: true });
    await until(async () => (await tickets()).includes(mine));
    expect(await tickets()).toEqual([mine]);

    await rm(lockPath);
    expect(await waiting).toBe("ran");
  });

  it("says so when a file is where its queue directory should be", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: "x" }), "utf-8");
    await writeFile(`${lockPath}.queue`, "somebody's file", "utf-8");
    await expect(withFileLock(filePath, async () => {}, { timeout: 300 })).rejects.toThrow(
      /Cannot wait for the lock: .*data\.md\.lock\.queue is not a directory/
    );
    expect(await readFile(`${lockPath}.queue`, "utf-8")).toBe("somebody's file");
    await rm(lockPath);
  });

  it.skipIf(process.getuid?.() === 0)(
    "says so when its queue directory cannot be written",
    async () => {
      const filePath = join(testDir, "data.md");
      const lockPath = `${filePath}.lock`;
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: "x" }), "utf-8");
      await mkdir(`${lockPath}.queue`, { mode: 0o555 });
      try {
        await expect(withFileLock(filePath, async () => {}, { timeout: 300 })).rejects.toThrow(
          /Cannot wait for the lock: .*data\.md\.lock\.queue cannot be written \(EACCES\)/
        );
      } finally {
        await chmod(`${lockPath}.queue`, 0o755);
        await rm(lockPath);
      }
    }
  );

  it("passes a waiter of this machine whose process is dead", async () => {
    const filePath = join(testDir, "data.md");
    const lockPath = `${filePath}.lock`;
    // Learn this machine's tag from a ticket of our own: wait behind a held lock
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: "x" }), "utf-8");
    const waiting = withFileLock(filePath, async () => {}, { timeout: 5000 });
    let own: string[] = [];
    while (own.length === 0) {
      await new Promise((r) => setTimeout(r, 10));
      own = await readdir(`${lockPath}.queue`).catch(() => []);
    }
    const [queuedAt, deadline, pid, tag] = own[0].split(".");
    expect(Number(pid)).toBe(process.pid);
    expect(Number(deadline) - Number(queuedAt)).toBeGreaterThan(4000);
    await rm(lockPath);
    await waiting;
    expect(existsSync(`${lockPath}.queue`)).toBe(false);

    const dead = ["00000000000001", deadline, 999999999, tag, "abcd1234"].join(".");
    await mkdir(`${lockPath}.queue`);
    await writeFile(join(`${lockPath}.queue`, dead), "", "utf-8");
    expect(await withFileLock(filePath, async () => "ran", { timeout: 2000 })).toBe("ran");
    expect(existsSync(`${lockPath}.queue`)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// withFileLock across processes (workers load the built package)
// ─────────────────────────────────────────────────────────────────────────────

describe("withFileLock across processes", () => {
  const distUrl = new URL("../dist/index.js", import.meta.url).href;

  /**
   * A worker reads one job per stdin line (`<lock target> <start at, epoch ms>`), waits
   * for the start time, then enters the lock, holds it for `holdMs` and answers with
   * one line: "ok", "violation" (it met another holder inside) or "refused" (timeout).
   * Its lock timeout is a minute, so a slow machine makes a test slow, not red. Each
   * holder appends its label to `<target>.order`.
   */
  const workerSource = `
    import { createInterface } from "node:readline";
    import { appendFileSync, openSync, closeSync, rmSync, readFileSync, writeFileSync } from "node:fs";
    const { withFileLock } = await import(${JSON.stringify(distUrl)});
    const [holdMs, label] = process.argv.slice(2).map(Number);
    console.log("ready");
    for await (const line of createInterface({ input: process.stdin })) {
      const [target, startAt] = line.split(" ");
      await new Promise((r) => setTimeout(r, Math.max(0, Number(startAt) - Date.now())));
      let answer = "ok";
      try {
        await withFileLock(target, async () => {
          try {
            closeSync(openSync(target + ".inside", "wx"));
          } catch {
            answer = "violation";
            return;
          }
          const value = Number(readFileSync(target, "utf-8"));
          appendFileSync(target + ".order", label + " ");
          await new Promise((r) => setTimeout(r, holdMs));
          writeFileSync(target, String(value + 1));
          rmSync(target + ".inside");
        }, { timeout: 60_000 });
      } catch (err) {
        if (!/File lock timeout/.test(err.message)) throw err;
        answer = "refused";
      }
      console.log(answer);
    }
  `;

  interface Worker {
    ask(job: string): Promise<string>;
    stop(): void;
  }

  async function startWorkers(count: number, holdMs: number): Promise<Worker[]> {
    const script = join(testDir, "lock-worker.mjs");
    await writeFile(script, workerSource, "utf-8");
    const workers = Array.from({ length: count }, (_, label) => {
      const child = spawn(process.execPath, [script, String(holdMs), String(label)], {
        stdio: ["pipe", "pipe", "inherit"],
      });
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const nextLine = async (): Promise<string> => {
        const { value, done } = await lines.next();
        if (done) throw new Error("lock worker exited early");
        return value;
      };
      return {
        ready: nextLine(),
        ask(job: string) {
          child.stdin.write(`${job}\n`);
          return nextLine();
        },
        stop() {
          child.kill("SIGKILL");
        },
      };
    });
    // Jobs start once every worker is up, so start-up time is not time spent waiting for the lock
    try {
      await Promise.all(workers.map((w) => w.ready));
    } catch (err) {
      workers.forEach((w) => w.stop());
      throw err;
    }
    return workers;
  }

  it("never yields two holders when 8 processes race to break one dead lock", async () => {
    const workers = await startWorkers(8, 15);
    try {
      for (let round = 0; round < 40; round++) {
        const target = join(testDir, `race-${round}`);
        await writeFile(target, "0", "utf-8");
        await writeFile(
          `${target}.lock`,
          JSON.stringify({ pid: 999999999, host: hostname(), createdAt: new Date().toISOString() }),
          "utf-8"
        );
        const job = `${target} ${Date.now() + 30}`;
        const answers = await Promise.all(workers.map((w) => w.ask(job)));
        expect(answers, `round ${round}`).toEqual(Array(8).fill("ok"));
        expect(await readFile(target, "utf-8"), `round ${round}`).toBe("8");
      }
    } finally {
      workers.forEach((w) => w.stop());
    }
  }, 120_000);

  it("refuses no writer when 10 processes take the lock 5 times each for 30 ms", async () => {
    const target = join(testDir, "counter");
    await writeFile(target, "0", "utf-8");
    const workers = await startWorkers(10, 30);
    try {
      const answers = await Promise.all(
        workers.map(async (w) => {
          const mine: string[] = [];
          for (let i = 0; i < 5; i++) mine.push(await w.ask(`${target} 0`));
          return mine;
        })
      );
      expect(answers.flat().filter((a) => a !== "ok")).toEqual([]);
      expect(await readFile(target, "utf-8")).toBe("50");
    } finally {
      workers.forEach((w) => w.stop());
    }
  }, 120_000);

  it("hands the lock to waiting processes in the order they arrived", async () => {
    const target = join(testDir, "line");
    await writeFile(target, "0", "utf-8");
    // Held by this process until all six have queued up, 150 ms apart
    await writeFile(
      `${target}.lock`,
      JSON.stringify({ pid: process.pid, host: hostname(), createdAt: new Date().toISOString() }),
      "utf-8"
    );
    const workers = await startWorkers(6, 20);
    try {
      const startAt = Date.now() + 100;
      const answers = Promise.all(workers.map((w, i) => w.ask(`${target} ${startAt + i * 150}`)));
      await new Promise((r) => setTimeout(r, 100 + 6 * 150 + 300));
      await rm(`${target}.lock`);
      expect(await answers).toEqual(Array(6).fill("ok"));
      expect((await readFile(`${target}.order`, "utf-8")).trim()).toBe("0 1 2 3 4 5");
    } finally {
      workers.forEach((w) => w.stop());
    }
  }, 60_000);
});

describe("a stopped process at the head of the queue", () => {
  it("does not hold up the others, and takes its turn once it runs again", async () => {
    const target = join(testDir, "data.md");
    const lockPath = `${target}.lock`;
    const script = join(testDir, "stopped.mjs");
    await writeFile(
      script,
      `
      import { appendFileSync } from "node:fs";
      const { withFileLock } = await import(${JSON.stringify(new URL("../dist/safe-io.js", import.meta.url).href)});
      await withFileLock(process.argv[2], async () => {
        appendFileSync(process.argv[2] + ".log", "in " + Date.now() + "\\n");
      }, { timeout: 60_000 });
      `,
      "utf-8"
    );
    // The helper queues up behind a lock this process holds, then is stopped
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: "x" }), "utf-8");
    const child = spawn(process.execPath, [script, target], { stdio: "inherit" });
    try {
      for (let i = 0; i < 500 && !existsSync(`${lockPath}.queue`); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect((await readdir(`${lockPath}.queue`)).length).toBe(1);
      child.kill("SIGSTOP");
      await new Promise((r) => setTimeout(r, 100));
      await rm(lockPath);

      const waits: number[] = [];
      for (let i = 0; i < 3; i++) {
        const startedAt = Date.now();
        await withFileLock(target, async () => {}, { timeout: 8000 });
        waits.push(Date.now() - startedAt);
      }
      expect(Math.max(...waits)).toBeLessThan(1500);
      expect(waits[1]).toBeLessThan(300); // only the first caller pays for passing it

      // Woken up while the lock is held, it waits; released, it gets the lock
      let releasedAt = 0;
      await withFileLock(target, async () => {
        child.kill("SIGCONT");
        await new Promise((r) => setTimeout(r, 400));
        expect(existsSync(`${target}.log`)).toBe(false);
        releasedAt = Date.now();
      });
      const [code] = await once(child, "exit");
      expect(code).toBe(0);
      const enteredAt = Number((await readFile(`${target}.log`, "utf-8")).split(" ")[1]);
      expect(enteredAt).toBeGreaterThanOrEqual(releasedAt);
    } finally {
      child.kill("SIGKILL");
    }
  }, 60_000);
});

describe("withStoreLock", () => {
  it("holds the workspace's .awp/store.sync lock and re-enters in the same chain", async () => {
    const result = await withStoreLock(testDir, async () => {
      expect(existsSync(join(testDir, ".awp", "store.sync.lock"))).toBe(true);
      return withStoreLock(testDir, async () =>
        withFileLock(join(testDir, ".awp", "store.sync"), async () => "re-entered")
      );
    });
    expect(result).toBe("re-entered");
    expect(existsSync(join(testDir, ".awp", "store.sync.lock"))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// safeWriteJson
// ─────────────────────────────────────────────────────────────────────────────

describe("safeWriteJson", () => {
  it("writes valid JSON with formatting", async () => {
    const filePath = join(testDir, "data.json");
    await safeWriteJson(filePath, { key: "value", num: 42 });

    const raw = await readFile(filePath, "utf-8");
    expect(raw).toBe('{\n  "key": "value",\n  "num": 42\n}\n');
  });

  it("creates directories recursively", async () => {
    const filePath = join(testDir, "a", "b", "data.json");
    await safeWriteJson(filePath, { ok: true });

    const data = JSON.parse(await readFile(filePath, "utf-8"));
    expect(data).toEqual({ ok: true });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// loadJsonFile
// ─────────────────────────────────────────────────────────────────────────────

describe("loadJsonFile", () => {
  it("loads valid JSON", async () => {
    const filePath = join(testDir, "data.json");
    await writeFile(filePath, '{"key": "value"}', "utf-8");

    const data = await loadJsonFile<{ key: string }>(filePath);
    expect(data).toEqual({ key: "value" });
  });

  it("returns undefined for missing file", async () => {
    const data = await loadJsonFile(join(testDir, "nonexistent.json"));
    expect(data).toBeUndefined();
  });

  it("returns undefined for corrupt JSON", async () => {
    const filePath = join(testDir, "corrupt.json");
    await writeFile(filePath, "not valid json {{{", "utf-8");

    const data = await loadJsonFile(filePath);
    expect(data).toBeUndefined();
  });
});
