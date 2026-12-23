import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyEventChain } from "./event-hash.js";
import { MarkdownConflictError, type SnapshotSection } from "./markdown-snapshot.js";
import type { ApprovalRecord, EventRecord, SocietyStore } from "./types.js";
import { appendWorkspaceEvents, withWorkspaceStore } from "./workspace-session.js";

let root: string;
const logPath = (): string => join(root, ".awp", "store", "events.jsonl");
const event = (n: number) => ({ type: "TEST_EVENT", actorDid: "did:awp:test", payload: { n } });

async function logOnDisk(): Promise<EventRecord[]> {
  const text = await readFile(logPath(), "utf-8");
  return text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as EventRecord);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "awp-append-events-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("appendWorkspaceEvents", () => {
  it("starts a log that a store session reads and verifies", async () => {
    const [first, second] = await appendWorkspaceEvents(root, [event(1), event(2)]);
    expect([first.seq, second.seq]).toEqual([1, 2]);
    expect(second.prevHash).toBe(first.eventHash);

    const listed = await withWorkspaceStore(root, (store) => store.events.list(), {
      sections: ["events"],
    });
    expect(listed).toEqual([first, second]);
  });

  it("continues the chain of a log that store sessions wrote, and sessions continue it afterwards", async () => {
    const session = (n: number): Promise<EventRecord> =>
      withWorkspaceStore(root, (store) => store.events.append(event(n)), {
        mutate: true,
        sections: ["events"],
      });
    await session(1);
    await appendWorkspaceEvents(root, [event(2)]);
    await session(3);
    await appendWorkspaceEvents(root, [event(4), event(5)]);

    const events = await logOnDisk();
    expect(events.map((e) => e.payload.n)).toEqual([1, 2, 3, 4, 5]);
    expect(verifyEventChain(events)).toMatchObject({ valid: true, checkedCount: 5 });
    const verified = await withWorkspaceStore(root, (store) => store.events.verifyChain(), {
      sections: ["events"],
    });
    expect(verified.valid).toBe(true);
  });

  it("keeps the chain when many callers append at once", async () => {
    await Promise.all(
      Array.from({ length: 40 }, (_, n) => appendWorkspaceEvents(root, [event(n)]))
    );
    const events = await logOnDisk();
    expect(verifyEventChain(events)).toMatchObject({ valid: true, checkedCount: 40 });
    expect(events.map((e) => e.payload.n as number).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 40 }, (_, n) => n)
    );
  });

  it("reads a last line that is longer than its first read window", async () => {
    await appendWorkspaceEvents(root, [{ ...event(1), payload: { text: "x".repeat(200_000) } }]);
    const [next] = await appendWorkspaceEvents(root, [event(2)]);
    expect(next.seq).toBe(2);
    expect(verifyEventChain(await logOnDisk()).valid).toBe(true);
  });

  it.each<[string, (path: string) => Promise<void>]>([
    [
      "is cut off",
      (path) => appendFile(path, '{"seq":2,"timestamp":"2026-01-01T00:00:00.000Z","ty'),
    ],
    ["has no line end", async (path) => writeFile(path, (await readFile(path, "utf-8")).trimEnd())],
    [
      "was edited",
      async (path) => writeFile(path, (await readFile(path, "utf-8")).replace('"n":1', '"n":7')),
    ],
  ])("refuses to append when the last line %s", async (_name, damage) => {
    await appendWorkspaceEvents(root, [event(1)]);
    await damage(logPath());
    const before = await readFile(logPath(), "utf-8");
    await expect(appendWorkspaceEvents(root, [event(2)])).rejects.toThrow(
      /last line is not an intact event/
    );
    expect(await readFile(logPath(), "utf-8")).toBe(before);
  });

  describe("with repairTornTail", () => {
    const CUT = '{"seq":3,"timestamp":"2026-01-01T00:00:00.000Z","ty';
    const tornFiles = async (): Promise<string[]> =>
      (await readdir(join(root, ".awp", "store"))).filter((n) => n.includes(".torn-"));

    it("sets a cut-off last line aside, continues the chain after the last whole event, and says so", async () => {
      await appendWorkspaceEvents(root, [event(1), event(2)]);
      await appendFile(logPath(), CUT);
      const repaired: string[] = [];
      const [next] = await appendWorkspaceEvents(root, [event(3)], undefined, {
        repairTornTail: true,
        onRepair: (savedTo) => repaired.push(savedTo),
      });
      expect(next.seq).toBe(3);
      const log = await logOnDisk();
      expect(log.map((e) => e.payload.n)).toEqual([1, 2, 3]);
      expect(verifyEventChain(log).valid).toBe(true);
      const saved = await tornFiles();
      expect(saved).toHaveLength(1);
      expect(repaired).toEqual([join(root, ".awp", "store", saved[0])]);
      expect(await readFile(repaired[0], "utf-8")).toBe(CUT);
      // A store session reads and verifies the repaired log
      const count = await withWorkspaceStore(
        root,
        async (store) => (await store.events.list()).length
      );
      expect(count).toBe(3);
    });

    it("repairs a log whose only line is cut off", async () => {
      await mkdir(join(root, ".awp", "store"), { recursive: true });
      await writeFile(logPath(), CUT);
      const [first] = await appendWorkspaceEvents(root, [event(1)], undefined, {
        repairTornTail: true,
      });
      expect(first.seq).toBe(1);
      expect(verifyEventChain(await logOnDisk()).valid).toBe(true);
      expect(await tornFiles()).toHaveLength(1);
    });

    it("completes a whole last event that only lacks its line end, and loses nothing", async () => {
      await appendWorkspaceEvents(root, [event(1)]);
      await writeFile(logPath(), (await readFile(logPath(), "utf-8")).trimEnd());
      await appendWorkspaceEvents(root, [event(2)], undefined, { repairTornTail: true });
      const log = await logOnDisk();
      expect(log.map((e) => e.payload.n)).toEqual([1, 2]);
      expect(verifyEventChain(log).valid).toBe(true);
      expect(await tornFiles()).toEqual([]);
    });

    it("still refuses a last line that was edited: that is not a crash", async () => {
      await appendWorkspaceEvents(root, [event(1)]);
      await writeFile(logPath(), (await readFile(logPath(), "utf-8")).replace('"n":1', '"n":7'));
      const before = await readFile(logPath(), "utf-8");
      await expect(
        appendWorkspaceEvents(root, [event(2)], undefined, { repairTornTail: true })
      ).rejects.toThrow(/last line is not an intact event/);
      expect(await readFile(logPath(), "utf-8")).toBe(before);
      expect(await tornFiles()).toEqual([]);
    });

    it("refuses when the event in front of the cut-off line is damaged too", async () => {
      await appendWorkspaceEvents(root, [event(1)]);
      await writeFile(
        logPath(),
        (await readFile(logPath(), "utf-8")).replace('"n":1', '"n":7') + CUT
      );
      await expect(
        appendWorkspaceEvents(root, [event(2)], undefined, { repairTornTail: true })
      ).rejects.toThrow(/last line is not an intact event/);
    });
  });

  it("gives up with a lock timeout when another process keeps the workspace lock, and writes nothing", async () => {
    // A lock file of a live process on this machine (this one) is never stale
    await mkdir(join(root, ".awp"), { recursive: true });
    await writeFile(
      join(root, ".awp", "store.sync.lock"),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        token: "held-elsewhere",
        createdAt: new Date().toISOString(),
      })
    );
    await expect(appendWorkspaceEvents(root, [event(1)], { timeout: 100 })).rejects.toThrow(
      /^File lock timeout/
    );
    await expect(readFile(logPath(), "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes nothing for an empty list", async () => {
    expect(await appendWorkspaceEvents(root, [])).toEqual([]);
    await expect(readFile(logPath(), "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("events logged in a store session on a Markdown workspace", () => {
  const session = <T>(fn: (store: SocietyStore) => Promise<T>, sections?: SnapshotSection[]) =>
    withWorkspaceStore(root, fn, { mutate: true, sections, ignoreEnvStore: true });
  const numbers = (events: EventRecord[]): unknown[] => events.map((e) => e.payload.n);
  const approval: ApprovalRecord = {
    id: "approval:1",
    status: "pending",
    actorDid: "did:awp:test",
    capability: "deploy",
    toolName: "deploy",
    toolArgs: {},
    irreversible: false,
    approver: "user:owner",
    escalationPath: ["user:owner"],
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  it("are appended to the end of the log, which is never rewritten", async () => {
    await appendWorkspaceEvents(root, [event(1), event(2)]);
    const before = await readFile(logPath(), "utf-8");
    const { ino } = await stat(logPath());
    await session((store) => store.events.append(event(3)), ["approvals", "events"]);
    await session((store) => store.events.appendBatch([event(4), event(5)]));
    await session(async (store) => void (await store.events.list()), ["events"]);

    expect((await stat(logPath())).ino).toBe(ino);
    expect((await readFile(logPath(), "utf-8")).startsWith(before)).toBe(true);
    const log = await logOnDisk();
    expect(numbers(log)).toEqual([1, 2, 3, 4, 5]);
    expect(verifyEventChain(log)).toMatchObject({ valid: true, checkedCount: 5 });
  });

  it("come after the rest of the log when the session reads it, also after logging first", async () => {
    await appendWorkspaceEvents(root, [event(1), event(2)]);
    const seen = await session(async (store) => {
      await store.events.append(event(3));
      const listed = numbers(await store.events.list());
      const next = await store.events.append(event(4));
      return {
        listed,
        next: next.seq,
        latest: (await store.events.latest())?.seq,
        range: numbers(await store.events.list({ fromSeq: 2, toSeq: 3 })),
        chain: await store.events.verifyChain(),
      };
    });
    expect(seen).toMatchObject({
      listed: [1, 2, 3],
      next: 4,
      latest: 4,
      range: [2, 3],
      chain: { valid: true, checkedCount: 4 },
    });
    expect(numbers(await logOnDisk())).toEqual([1, 2, 3, 4]);
  });

  it("are read with the whole log again after a read in a transaction that was rolled back", async () => {
    await appendWorkspaceEvents(root, [event(1), event(2)]);
    const listed = await session(async (store) => {
      await store
        .withTransaction(async (tx) => {
          await tx.events.list();
          throw new Error("rolled back");
        })
        .catch(() => undefined);
      return numbers(await store.events.list());
    });
    expect(listed).toEqual([1, 2]);
  });

  it("are not written, and nothing else is, when the end of the log changed while the session was open", async () => {
    await appendWorkspaceEvents(root, [event(1)]);
    await expect(
      session(async (store) => {
        await store.approvals.create(approval);
        await store.events.append(event(2));
        // A writer that did not wait for the workspace lock (this session holds it)
        await appendWorkspaceEvents(root, [event(9)]);
      }, ["approvals", "events"])
    ).rejects.toThrow(MarkdownConflictError);
    expect(numbers(await logOnDisk())).toEqual([1, 9]);
    await expect(readFile(join(root, ".awp", "store", "approvals.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("are not written, and nothing else is, when the session reads a log that grew while it was open", async () => {
    await appendWorkspaceEvents(root, [event(1), event(2)]);
    await expect(
      session(async (store) => {
        await store.approvals.create(approval);
        await store.events.append(event(3));
        // A writer that did not wait for the workspace lock (this session holds it)
        await appendWorkspaceEvents(root, [event(9)]);
        await store.events.list();
      }, ["approvals", "events"])
    ).rejects.toThrow(MarkdownConflictError);
    expect(numbers(await logOnDisk())).toEqual([1, 2, 9]);
    await expect(readFile(join(root, ".awp", "store", "approvals.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("complete a whole last event that lacks its line end", async () => {
    await appendWorkspaceEvents(root, [event(1)]);
    await writeFile(logPath(), (await readFile(logPath(), "utf-8")).trimEnd());
    await session((store) => store.events.append(event(2)), ["events"]);
    const log = await logOnDisk();
    expect(numbers(log)).toEqual([1, 2]);
    expect(verifyEventChain(log).valid).toBe(true);
  });

  it("are refused, and nothing is written, after a last line that is cut off", async () => {
    await appendWorkspaceEvents(root, [event(1)]);
    await appendFile(logPath(), '{"seq":2,"timestamp":"2026-01-01T00:00:00.000Z","ty');
    const before = await readFile(logPath(), "utf-8");
    await expect(session((store) => store.events.append(event(2)), ["events"])).rejects.toThrow();
    expect(await readFile(logPath(), "utf-8")).toBe(before);
  });

  it("follow an intact last event without reading the log, while a session that reads it checks the chain", async () => {
    await appendWorkspaceEvents(root, [event(1), event(2), event(3)]);
    const lines = (await readFile(logPath(), "utf-8")).split("\n");
    lines[1] = lines[1].replace('"n":2', '"n":7');
    await writeFile(logPath(), lines.join("\n"));
    await expect(session((store) => store.events.list(), ["events"])).rejects.toThrow(
      /EventLog integrity check failed/
    );
    // As appendWorkspaceEvents does: the edit stays visible to every reader of the chain
    await session((store) => store.events.append(event(4)), ["events"]);
    const log = await logOnDisk();
    expect(numbers(log)).toEqual([1, 7, 3, 4]);
    expect(verifyEventChain(log)).toMatchObject({ valid: false, firstBrokenSeq: 2 });
  });
});
