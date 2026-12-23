import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyEventChain } from "./event-hash.js";
import type { AgentRecord, ApprovalRecord, EventRecord } from "./types.js";
import { appendWorkspaceEvents, withWorkspaceStore } from "./workspace-session.js";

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
  const approvals = JSON.parse(await readFile(store("approvals.json"), "utf-8")) as ApprovalRecord[];
  const agents = JSON.parse(await readFile(store("agents.json"), "utf-8").catch(() => "[]")) as AgentRecord[];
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

  it("finishes the commit also when other writers appended to the log after it", async () => {
    expect(await killedSession("approvals.json")).toBe("SIGKILL");
    await appendWorkspaceEvents(root, [{ type: "LATER", actorDid: "did:awp:hook", payload: {} }]);
    expect(await stateAfterRecovery()).toMatchObject({ status: "approved", decided: 1 });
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
    await withWorkspaceStore(root, async () => undefined, { mutate: true, sections: ["approvals"] });
    const approvals = JSON.parse(await readFile(store("approvals.json"), "utf-8")) as ApprovalRecord[];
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

  it("refuses a commit record that would write outside the files a session writes", async () => {
    await mkdir(store(), { recursive: true });
    const lines = (await readFile(store("events.jsonl"), "utf-8")).trimEnd().split("\n");
    const { seq, eventHash } = JSON.parse(lines[lines.length - 1]) as EventRecord;
    await writeFile(
      store("commit.json"),
      JSON.stringify({
        lastEvent: { seq, eventHash },
        write: [{ in: "workspace", path: ".git/hooks/post-checkout", content: "echo pwned" }],
        delete: [],
      })
    );
    await expect(
      withWorkspaceStore(root, async () => undefined, { mutate: true, sections: ["approvals"] })
    ).rejects.toThrow(/commit\.json/);
    await expect(readFile(join(root, ".git", "hooks", "post-checkout"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
