/**
 * Sync writes and store sessions (CLI, MCP) exclude each other: both hold the
 * workspace's `.awp/store.sync` lock while they write.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { stringifyDocument, withStoreLock } from "@agent-workspace/utils";

import { addRemote } from "./remote-registry.js";
import { SyncEngine } from "./sync-engine.js";
import { resolveConflict, stashConflict } from "./conflict-resolver.js";
import { importSignals } from "./operations/signal-sync.js";

let wsA: string;
let wsB: string;

async function makeWorkspace(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `awp-sync-lock-${name}-`));
  await mkdir(join(dir, ".awp"), { recursive: true });
  await mkdir(join(dir, "artifacts"), { recursive: true });
  await mkdir(join(dir, "reputation"), { recursive: true });
  await writeFile(
    join(dir, ".awp", "workspace.json"),
    JSON.stringify({
      awp: "1.0.0",
      name,
      id: `urn:awp:workspace:${name}`,
      agent: { did: `did:awp:${name}`, identityFile: "IDENTITY.md" },
    })
  );
  return dir;
}

function artifactDoc(slug: string, body: string, version = 1): string {
  const now = new Date().toISOString();
  return stringifyDocument(body, {
    awp: "1.0.0",
    smp: "1.0.0",
    type: "knowledge-artifact",
    id: `artifact:${slug}`,
    title: slug,
    authors: ["did:awp:author"],
    version,
    created: now,
    lastModified: now,
    provenance: [],
  });
}

/**
 * Hold the store lock of `workspace` the way a session in another process does: a
 * lock file that names a live process and another owner. Returns the release.
 */
async function holdStoreLockElsewhere(workspace: string): Promise<() => Promise<void>> {
  const lockPath = join(workspace, ".awp", "store.sync.lock");
  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: "a-store-session-in-another-process",
      createdAt: new Date().toISOString(),
    })
  );
  return () => rm(lockPath);
}

/** Start `write`, check it has not happened while the lock is held, release, check it happens */
async function expectBlockedUntilReleased(
  workspace: string,
  write: () => Promise<unknown>,
  happened: () => boolean | Promise<boolean>
): Promise<void> {
  const release = await holdStoreLockElsewhere(workspace);
  let settled = false;
  const pending = write().finally(() => (settled = true));
  try {
    await sleep(400);
    expect(settled, "the write finished while the store lock was held").toBe(false);
    expect(await happened(), "the write landed while the store lock was held").toBe(false);
  } finally {
    await release();
  }
  await pending;
  expect(await happened()).toBe(true);
}

beforeEach(async () => {
  wsA = await makeWorkspace("a");
  wsB = await makeWorkspace("b");
});

afterEach(async () => {
  await rm(wsA, { recursive: true, force: true });
  await rm(wsB, { recursive: true, force: true });
});

describe("sync takes the workspace store lock", () => {
  it("pull waits for a store session and imports once it is over", async () => {
    await writeFile(join(wsB, "artifacts", "alpha.md"), artifactDoc("alpha", "remote body"));
    await addRemote(wsA, "peer", { url: wsB, transport: "local-fs" });

    await expectBlockedUntilReleased(
      wsA,
      () => new SyncEngine(wsA).pull("peer"),
      () => existsSync(join(wsA, "artifacts", "alpha.md"))
    );
  });

  it("pull waits before it merges into an existing artifact", async () => {
    await writeFile(join(wsB, "artifacts", "alpha.md"), artifactDoc("alpha", "first body"));
    await addRemote(wsA, "peer", { url: wsB, transport: "local-fs" });
    const engine = new SyncEngine(wsA);
    await engine.pull("peer");
    // Both sides move on from the synced version
    await writeFile(join(wsA, "artifacts", "alpha.md"), artifactDoc("alpha", "local body", 3));
    await writeFile(join(wsB, "artifacts", "alpha.md"), artifactDoc("alpha", "remote body", 2));
    const [entry] = await engine.diff("peer", "pull");
    expect(entry?.action).toBe("merge");

    await expectBlockedUntilReleased(
      wsA,
      () => engine.pull("peer"),
      async () =>
        (await readFile(join(wsA, "artifacts", "alpha.md"), "utf-8")).includes("remote body")
    );
  });

  it("push waits for a store session of the workspace it writes into", async () => {
    await writeFile(join(wsA, "artifacts", "alpha.md"), artifactDoc("alpha", "local body"));
    await addRemote(wsA, "peer", { url: wsB, transport: "local-fs" });

    await expectBlockedUntilReleased(
      wsB,
      () => new SyncEngine(wsA).push("peer"),
      () => existsSync(join(wsB, "artifacts", "alpha.md"))
    );
  });

  it("resolving a conflict with the remote copy waits for a store session", async () => {
    await writeFile(join(wsA, "artifacts", "alpha.md"), artifactDoc("alpha", "local body"));
    await stashConflict(
      wsA,
      "alpha",
      "peer",
      1,
      2,
      artifactDoc("alpha", "remote body"),
      "additive",
      "test"
    );

    await expectBlockedUntilReleased(
      wsA,
      () => resolveConflict(wsA, "alpha", "remote"),
      async () =>
        (await readFile(join(wsA, "artifacts", "alpha.md"), "utf-8")).includes("remote body")
    );
  });

  it("a signal import waits for a store session", async () => {
    const batch = {
      sourceWorkspace: "b",
      sourceAgentDid: "did:awp:b",
      exportedAt: new Date().toISOString(),
      signals: [
        {
          subjectDid: "did:awp:subj",
          subjectName: "subj",
          signal: {
            source: "did:awp:b",
            dimension: "reliability",
            score: 0.9,
            timestamp: new Date().toISOString(),
          },
        },
      ],
    };

    await expectBlockedUntilReleased(
      wsA,
      () => importSignals(wsA, batch),
      () => existsSync(join(wsA, "reputation", "did-awp-subj.md"))
    );
  });

  it("sync called from inside a store-lock holder re-enters instead of deadlocking", async () => {
    await writeFile(join(wsB, "artifacts", "alpha.md"), artifactDoc("alpha", "remote body"));
    await addRemote(wsA, "peer", { url: wsB, transport: "local-fs" });

    const result = await withStoreLock(wsA, () => new SyncEngine(wsA).pull("peer"), {
      timeout: 2000,
    });
    expect(result.imported).toEqual(["alpha"]);
  });
});
