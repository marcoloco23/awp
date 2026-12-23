import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyEventChain } from "./event-hash.js";
import { assertWriteContained, commitTarget } from "./markdown-snapshot.js";
import type { AgentRecord, ApprovalRecord, EventRecord } from "./types.js";
import { appendWorkspaceEvents, withWorkspaceStore } from "./workspace-session.js";
import { interruptedCommitPending } from "./index.js";

/**
 * A process killed in the middle of a store session's commit: the event log must
 * never be behind the files, and the next writing session finishes or drops the
 * commit as a whole.
 */

let root: string;
const store = (...parts: string[]): string => join(root, ".awp", "store", ...parts);
const pending: ApprovalRecord = {
  id: "approval:x",
  status: "pending",
  actorDid: "did:awp:worker",
  capability: "deploy",
  toolName: "deploy",
  toolArgs: {},
  irreversible: false,
  approver: "user:owner",
  escalationPath: ["user:owner"],
  createdAt: "2026-01-01T00:00:00.000Z",
};
const agent: AgentRecord = {
  id: "worker",
  did: "did:awp:worker",
  name: "worker",
  status: "quarantined",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "awp-commit-crash-"));
  await appendWorkspaceEvents(
    root,
    [1, 2, 3].map((n) => ({ type: "EARLIER", actorDid: "did:awp:test", payload: { n } }))
  );
  await withWorkspaceStore(root, (s) => s.approvals.create(pending), {
    mutate: true,
    sections: ["approvals"],
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Whether the commit record is still there */
const recordLeft = (): Promise<boolean> =>
  access(store("commit.json")).then(
    () => true,
    () => false
  );

/**
 * Run, in a process of its own, a session that quarantines an agent, approves the
 * request and logs the decision; the process kills itself with SIGKILL just before
 * the write named by `point`. Returns what the process printed.
 */
async function killedSession(point: "log" | "agents.json" | "approvals.json"): Promise<string> {
  const script = join(root, "..", `${root.split("/").pop()}-child.mjs`);
  await writeFile(
    script,
    `
    import fs from "node:fs";
    import fsp from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const [root, point] = process.argv.slice(2);
    const at = (path) => String(path).endsWith(point === "log" ? "events.jsonl" : point);
    const appendFileSync = fs.appendFileSync;
    fs.appendFileSync = function (path, ...rest) {
      if (at(path)) process.kill(process.pid, "SIGKILL");
      return appendFileSync.call(this, path, ...rest);
    };
    const rename = fsp.rename;
    fsp.rename = async function (from, to) {
      if (at(to)) process.kill(process.pid, "SIGKILL");
      return rename.call(this, from, to);
    };
    syncBuiltinESMExports();
    const { withWorkspaceStore } = await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
    await withWorkspaceStore(
      root,
      async (store) => {
        await store.agents.upsert(${JSON.stringify(agent)});
        const decided = await store.approvals.decide("approval:x", { status: "approved", decisionBy: "user:owner" });
        await store.events.append({ type: "APPROVAL_DECIDED", actorDid: "user:owner", payload: { approvalId: decided.id } });
      },
      { mutate: true, sections: ["agents", "approvals", "events"] }
    );
    console.log("finished");
    `,
    "utf-8"
  );
  try {
    const child = spawn(process.execPath, ["--no-warnings", script, root, point], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const [code, signal] = await once(child, "exit");
    return signal ?? `exit ${code}: ${out.trim()}`;
  } finally {
    await rm(script, { force: true });
  }
}

/** What the files and the log say, after the next writing session opened */
async function stateAfterRecovery(): Promise<{
  status: string | undefined;
  agent: string | undefined;
  decided: number;
  chainValid: boolean;
}> {
  await withWorkspaceStore(root, async () => undefined, {
    mutate: true,
    sections: ["agents", "approvals", "events"],
  });
  const approvals = JSON.parse(
    await readFile(store("approvals.json"), "utf-8")
  ) as ApprovalRecord[];
  const agents = JSON.parse(
    await readFile(store("agents.json"), "utf-8").catch(() => "[]")
  ) as AgentRecord[];
  const log = (await readFile(store("events.jsonl"), "utf-8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EventRecord);
  return {
    status: approvals.find((a) => a.id === pending.id)?.status,
    agent: agents.find((a) => a.id === agent.id)?.status,
    decided: log.filter((e) => e.type === "APPROVAL_DECIDED").length,
    chainValid: verifyEventChain(log).valid,
  };
}

describe("a store session killed while it commits", () => {
  it("before its events reach the log: nothing of the commit is kept, and the decision can be made again", async () => {
    expect(await killedSession("log")).toBe("SIGKILL");
    expect(await stateAfterRecovery()).toEqual({
      status: "pending",
      agent: undefined,
      decided: 0,
      chainValid: true,
    });
    expect(await recordLeft()).toBe(false);
    const retried = await withWorkspaceStore(
      root,
      (s) => s.approvals.decide(pending.id, { status: "approved", decisionBy: "user:owner" }),
      { mutate: true, sections: ["approvals"] }
    );
    expect(retried?.status).toBe("approved");
  });

  it.each(["agents.json", "approvals.json"] as const)(
    "after its events reached the log, before %s: the next writing session writes every file of the commit",
    async (point) => {
      expect(await killedSession(point)).toBe("SIGKILL");
      expect(await stateAfterRecovery()).toEqual({
        status: "approved",
        agent: "quarantined",
        decided: 1,
        chainValid: true,
      });
      expect(await recordLeft()).toBe(false);
      await expect(
        withWorkspaceStore(
          root,
          (s) => s.approvals.decide(pending.id, { status: "denied", decisionBy: "user:owner" }),
          { mutate: true, sections: ["approvals"] }
        )
      ).rejects.toThrow(/already approved/);
    }
  );

  it("is reported as pending until the next writing session finishes it", async () => {
    expect(await interruptedCommitPending(root)).toBe(false);
    expect(await killedSession("approvals.json")).toBe("SIGKILL");
    expect(await interruptedCommitPending(root)).toBe(true);
    await withWorkspaceStore(root, (s) => s.approvals.list(), { sections: ["approvals"] });
    expect(await interruptedCommitPending(root)).toBe(true);
    await stateAfterRecovery();
    expect(await interruptedCommitPending(root)).toBe(false);
  });

  it("finishes the commit also when other writers appended to the log after it", async () => {
    expect(await killedSession("approvals.json")).toBe("SIGKILL");
    await appendWorkspaceEvents(root, [{ type: "LATER", actorDid: "did:awp:hook", payload: {} }]);
    expect(await stateAfterRecovery()).toMatchObject({ status: "approved", decided: 1 });
  });

  it("writes nothing of the commit when one of its files was changed by a writer outside any session", async () => {
    expect(await killedSession("approvals.json")).toBe("SIGKILL");
    const direct = JSON.stringify([{ ...agent, status: "active", name: "written directly" }]);
    await writeFile(store("agents.json"), direct);
    const err = await withWorkspaceStore(root, async () => undefined, {
      mutate: true,
      sections: ["approvals"],
    }).catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(explainsRecord);
    expect(err?.message).toMatch(
      /agents\.json is [0-9a-f]{64}, the commit found absent and writes [0-9a-f]{64}/
    );
    expect(await readFile(store("agents.json"), "utf-8")).toBe(direct);
    const approvals = JSON.parse(
      await readFile(store("approvals.json"), "utf-8")
    ) as ApprovalRecord[];
    expect(approvals.find((a) => a.id === pending.id)?.status).toBe("pending");
    expect(await recordLeft()).toBe(true);

    // The file the commit found was absent: removing it lets the commit finish
    await rm(store("agents.json"));
    expect(await stateAfterRecovery()).toMatchObject({ status: "approved", agent: "quarantined" });
    expect(await recordLeft()).toBe(false);
  });

  it("refuses to finish a commit into another societies folder", async () => {
    const elsewhere = join(root, "..", `${root.split("/").pop()}-societies`);
    await plantRecord([{ in: "societies", path: "s1/society.json", content: "{}" }], {
      societiesRoot: elsewhere,
    });
    await expect(
      withWorkspaceStore(root, async () => undefined, { mutate: true, sections: ["approvals"] })
    ).rejects.toThrow(new RegExp(`societies folder[^]*${elsewhere}[^]*${join(root, "societies")}`));
    await expect(readdir(join(root, "societies"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await recordLeft()).toBe(true);
  });

  it("drops a commit whose last event is in the log only with another seq", async () => {
    const lines = (await readFile(store("events.jsonl"), "utf-8")).trimEnd().split("\n");
    const { seq, eventHash } = JSON.parse(lines[lines.length - 1]) as EventRecord;
    await plantRecord([{ in: "workspace", path: "artifacts/x.md", content: "x" }], {
      lastEvent: { seq: seq + 1, eventHash },
    });
    await withWorkspaceStore(root, async () => undefined, {
      mutate: true,
      sections: ["approvals"],
    });
    await expect(access(join(root, "artifacts", "x.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await recordLeft()).toBe(false);
  });

  it("drops a commit whose last event line in the log is not intact", async () => {
    await plantRecord([{ in: "workspace", path: "artifacts/x.md", content: "x" }]);
    const log = (await readFile(store("events.jsonl"), "utf-8")).trimEnd().split("\n");
    const last = JSON.parse(log[log.length - 1]) as EventRecord;
    log[log.length - 1] = JSON.stringify({ ...last, payload: { n: 99 } });
    await writeFile(store("events.jsonl"), log.join("\n") + "\n");
    await withWorkspaceStore(root, async () => undefined, {
      mutate: true,
      sections: ["approvals"],
    });
    await expect(access(join(root, "artifacts", "x.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await recordLeft()).toBe(false);
  });

  it("does not undo a later change once it finished a commit", async () => {
    const other = { ...pending, id: "approval:other" };
    await withWorkspaceStore(root, (s) => s.approvals.create(other), {
      mutate: true,
      sections: ["approvals"],
    });
    expect(await killedSession("approvals.json")).toBe("SIGKILL");
    expect(await stateAfterRecovery()).toMatchObject({ status: "approved" });
    await withWorkspaceStore(
      root,
      (s) => s.approvals.decide(other.id, { status: "denied", decisionBy: "user:owner" }),
      { mutate: true, sections: ["approvals"] }
    );
    await withWorkspaceStore(root, async () => undefined, {
      mutate: true,
      sections: ["approvals"],
    });
    const approvals = JSON.parse(
      await readFile(store("approvals.json"), "utf-8")
    ) as ApprovalRecord[];
    expect(approvals.find((a) => a.id === other.id)?.status).toBe("denied");
  });

  it("leaves no commit record behind after a commit that logged events", async () => {
    await withWorkspaceStore(
      root,
      async (s) => {
        await s.approvals.decide(pending.id, { status: "approved", decisionBy: "user:owner" });
        await s.events.append({ type: "APPROVAL_DECIDED", actorDid: "user:owner", payload: {} });
      },
      { mutate: true, sections: ["approvals", "events"] }
    );
    expect(await recordLeft()).toBe(false);
  });

  it.each([
    ".git/hooks/post-checkout",
    "a\\..\\..\\evil.md",
    "a\nb.md",
    "a\u0000b.md",
    "notes.md:hidden",
    "C:/evil.md",
  ])(
    "refuses a commit record that would write %j, which is not a file a session writes",
    async (path) => {
      await plantRecord([{ in: "workspace", path, content: "echo pwned" }]);
      await expect(
        withWorkspaceStore(root, async () => undefined, { mutate: true, sections: ["approvals"] })
      ).rejects.toThrow(/commit\.json: "[^]*" is not a file a store session writes/);
      await expect(readFile(join(root, ".git", "hooks", "post-checkout"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect((await readdir(root)).sort()).toEqual([".awp"]);
      expect(await recordLeft()).toBe(true);
    }
  );
});

const artifact = (slug: string, body: string) => ({
  slug,
  frontmatter: {
    awp: "0.4.0",
    smp: "1.0",
    type: "knowledge-artifact" as const,
    id: `artifact:${slug}`,
    title: slug,
    authors: [],
    version: 1,
    created: "2026-01-01T00:00:00.000Z",
    provenance: [],
  },
  body,
  updatedAt: "2026-01-01T00:00:00.000Z",
});

/** What every error about an interrupted commit has to say */
const explainsRecord = /commit\.json[^]*next writing session[^]*move/;

describe("a commit that logs events, on disk", () => {
  it("flushes the record before it appends, and the log before it writes the files", async () => {
    const script = join(root, "..", `${root.split("/").pop()}-order.mjs`);
    await writeFile(
      script,
      `
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const [root] = process.argv.slice(2);
      const order = [];
      const name = (path) => String(path).split(/[\\\\/]/).pop().replace(/\\.\\d+\\.[0-9a-f-]+\\.tmp$/, ".tmp");
      const probe = await fsp.open(process.argv[1], "r");
      const proto = Object.getPrototypeOf(probe);
      await probe.close();
      const sync = proto.sync;
      proto.sync = function () {
        order.push("sync " + this.awpName);
        return sync.call(this);
      };
      const open = fsp.open;
      fsp.open = async function (path, ...rest) {
        const handle = await open.call(this, path, ...rest);
        handle.awpName = name(path);
        return handle;
      };
      const appendFileSync = fs.appendFileSync;
      fs.appendFileSync = function (path, ...rest) {
        order.push("append " + name(path));
        return appendFileSync.call(this, path, ...rest);
      };
      const rename = fsp.rename;
      fsp.rename = async function (from, to) {
        order.push("rename " + name(to));
        return rename.call(this, from, to);
      };
      syncBuiltinESMExports();
      const { withWorkspaceStore } = await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
      await withWorkspaceStore(
        root,
        async (store) => {
          await store.approvals.decide("approval:x", { status: "approved", decisionBy: "user:owner" });
          await store.events.append({ type: "APPROVAL_DECIDED", actorDid: "user:owner", payload: {} });
        },
        { mutate: true, sections: ["approvals", "events"] }
      );
      console.log(JSON.stringify(order));
      `,
      "utf-8"
    );
    try {
      const child = spawn(process.execPath, ["--no-warnings", script, root], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      await once(child, "exit");
      const order = JSON.parse(out) as string[];
      const at = (step: string) => {
        expect(order).toContain(step);
        return order.indexOf(step);
      };
      expect(at("sync commit.json.tmp")).toBeLessThan(at("rename commit.json"));
      expect(at("rename commit.json")).toBeLessThan(at("sync store"));
      expect(at("sync store")).toBeLessThan(at("append events.jsonl"));
      expect(at("append events.jsonl")).toBeLessThan(at("sync events.jsonl"));
      expect(at("sync events.jsonl")).toBeLessThan(at("rename approvals.json"));
    } finally {
      await rm(script, { force: true });
    }
  });
});

describe("a commit that cannot be finished", () => {
  const unwritable = process.platform === "win32" || process.getuid?.() === 0;

  it("explains the commit record when a file of it cannot be written", async () => {
    await mkdir(join(root, "artifacts", "dir.md"), { recursive: true });
    await plantRecord([{ in: "workspace", path: "artifacts/dir.md", content: "x" }]);
    const err = await withWorkspaceStore(root, async () => undefined, {
      mutate: true,
      sections: ["approvals"],
    }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toMatch(explainsRecord);
    expect(err?.message).toContain("artifacts/dir.md");
    expect(err?.cause).toBeInstanceOf(Error);
    expect(await recordLeft()).toBe(true);
  });

  it.each([
    ["a folder that became a symbolic link", "artifacts/evil.md", true],
    ["a name too long for the file system", `artifacts/${"x".repeat(300)}.md`, false],
  ])("explains the commit record for %s", async (_case, path, link) => {
    const outside = await mkdtemp(join(tmpdir(), "awp-commit-outside-"));
    try {
      if (link) await symlink(outside, join(root, "artifacts"));
      await plantRecord([{ in: "workspace", path, content: "x" }]);
      await expect(
        withWorkspaceStore(root, async () => undefined, { mutate: true, sections: ["approvals"] })
      ).rejects.toThrow(explainsRecord);
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(unwritable)(
    "says the commit is recorded when one of its files fails after its events were logged",
    async () => {
      await withWorkspaceStore(root, (s) => s.artifacts.upsert(artifact("a", "\nfirst\n")), {
        mutate: true,
        sections: ["artifacts"],
      });
      await chmod(join(root, "artifacts"), 0o555);
      try {
        const err = await withWorkspaceStore(
          root,
          async (s) => {
            await s.artifacts.upsert(artifact("a", "\nsecond\n"));
            await s.events.append({
              type: "ARTIFACT_UPDATED",
              actorDid: "did:awp:test",
              payload: {},
            });
          },
          { mutate: true, sections: ["artifacts", "events"] }
        ).catch((e: unknown) => e as Error);
        expect(err?.message).toMatch(/artifacts\/a\.md[^]*commit\.json[^]*next writing session/);
        expect((err?.cause as NodeJS.ErrnoException | undefined)?.code).toBe("EACCES");
        expect(await readFile(store("events.jsonl"), "utf-8")).toContain("ARTIFACT_UPDATED");
      } finally {
        await chmod(join(root, "artifacts"), 0o755);
      }
      await withWorkspaceStore(root, async () => undefined, {
        mutate: true,
        sections: ["approvals"],
      });
      expect(await readFile(join(root, "artifacts", "a.md"), "utf-8")).toContain("second");
      expect(await recordLeft()).toBe(false);
    }
  );
});

/** Write a commit record whose last event is the log's last event */
async function plantRecord(write: object[], extra: Record<string, unknown> = {}): Promise<void> {
  await mkdir(store(), { recursive: true });
  const lines = (await readFile(store("events.jsonl"), "utf-8")).trimEnd().split("\n");
  const { seq, eventHash } = JSON.parse(lines[lines.length - 1]) as EventRecord;
  await writeFile(
    store("commit.json"),
    JSON.stringify({
      lastEvent: { seq, eventHash },
      societiesRoot: join(root, "societies"),
      write: write.map((file) => ({ before: "absent", ...file })),
      delete: [],
      ...extra,
    })
  );
}

describe("the files a commit record may name", () => {
  const roots = (paths = win32) => ({
    workspace: paths.join("C:\\", "ws"),
    societies: paths.join("C:\\", "ws", "societies"),
  });

  it.each([
    "a\\..\\..\\evil.md",
    "C:\\evil.md",
    "C:/evil.md",
    "notes.md:hidden",
    "a/\u0007.md",
    "../evil.md",
    "a//b.md",
  ])("refuses %j with Windows path rules", (path) => {
    const { workspace, societies } = roots();
    expect(() => commitTarget({ in: "workspace", path }, workspace, societies, win32)).toThrow(
      /is not a file a store session writes/
    );
  });

  it("joins a recorded path to its root with Windows path rules", () => {
    const { workspace, societies } = roots();
    expect(
      commitTarget({ in: "workspace", path: "artifacts/a.md" }, workspace, societies, win32)
    ).toBe("C:\\ws\\artifacts\\a.md");
    expect(
      commitTarget({ in: "societies", path: "s1/society.json" }, workspace, societies, win32)
    ).toBe("C:\\ws\\societies\\s1\\society.json");
  });

  it("refuses a write outside every root instead of letting it through", async () => {
    const roots: [string, string][] = [
      [join(root, "societies"), "the societies folder"],
      [root, "the workspace"],
    ];
    await expect(
      assertWriteContained(join(root, "..", "evil.md"), roots, "../evil.md")
    ).rejects.toThrow(/outside/);
    await expect(
      assertWriteContained(join(root, "artifacts", "a.md"), roots, "a.md")
    ).resolves.toBeUndefined();
  });
});
