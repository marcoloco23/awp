/**
 * MCP tool handler tests — call each registered handler directly via a fake
 * McpServer that captures the callbacks. Exercises the real tool code paths
 * against a temp workspace, without spawning the stdio process.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, writeFile, rm, access, cp, mkdtemp, readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { stringifyDocument } from "@agent-workspace/utils";
import { openSocietyStore } from "@agent-workspace/store";

import { registerIdentityTools } from "./identity.js";
import { registerMemoryTools } from "./memory.js";
import { registerArtifactTools } from "./artifact.js";
import { registerStatusTools } from "./status.js";
import { registerReputationTools } from "./reputation.js";
import { registerContractTools } from "./contract.js";
import { registerProjectTools } from "./project.js";
import { registerTaskTools } from "./task.js";
import { registerConfigTools } from "./config.js";
import { registerSwarmTools } from "./swarm.js";
import { registerOrganizationTools } from "./organization.js";
import { registerSyncTools } from "./sync.js";
import { registerExperimentTools } from "./experiment.js";

// ---------------------------------------------------------------------------
// Fake McpServer that captures handlers
// ---------------------------------------------------------------------------

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function createFakeServer(): { handlers: Map<string, Handler>; server: { registerTool: (name: string, meta: unknown, handler: Handler) => void } } {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    server: {
      registerTool: (name: string, _meta: unknown, handler: Handler) => {
        handlers.set(name, handler);
      },
    },
  };
}

async function call(handlers: Map<string, Handler>, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`No handler registered: ${name}`);
  const result = (await handler(args)) as { content?: Array<{ type: string; text: string }>; isError?: boolean };
  const text = result.content?.[0]?.text ?? "";
  return { text, isError: result.isError === true };
}

// ---------------------------------------------------------------------------
// Workspace fixture
// ---------------------------------------------------------------------------

async function makeWorkspace(): Promise<string> {
  const dir = join(tmpdir(), `awp-mcp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(dir, ".awp"), { recursive: true });
  await writeFile(
    join(dir, ".awp", "workspace.json"),
    JSON.stringify({
      awp: "1.0.0",
      name: "t",
      id: "urn:awp:workspace:t",
      agent: { did: "did:awp:test-agent", identityFile: "IDENTITY.md" },
    }),
  );
  await writeFile(
    join(dir, "IDENTITY.md"),
    stringifyDocument("\n# Identity\n", {
      awp: "1.0.0",
      type: "identity",
      name: "Test Agent",
      creature: "test-bot",
      did: "did:awp:test-agent",
    }),
  );
  await writeFile(
    join(dir, "SOUL.md"),
    stringifyDocument("\n# Soul\n", { awp: "1.0.0", type: "soul", values: ["accuracy"] }),
  );
  await writeFile(
    join(dir, "USER.md"),
    stringifyDocument("\n# User\n", { awp: "1.0.0", type: "user", name: "Test User" }),
  );
  return dir;
}

let WS: string;
beforeEach(async () => {
  WS = await makeWorkspace();
  vi.stubEnv("AWP_WORKSPACE", WS);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(WS, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Identity tools
// ---------------------------------------------------------------------------

describe("identity tools", () => {
  it("awp_read_identity / awp_read_soul / awp_read_user return content", async () => {
    const { handlers, server } = createFakeServer();
    registerIdentityTools(server as never);

    const id = await call(handlers, "awp_read_identity");
    expect(id.isError).toBe(false);
    expect(id.text).toContain("Test Agent");

    const soul = await call(handlers, "awp_read_soul");
    expect(soul.isError).toBe(false);
    expect(soul.text).toContain("accuracy");

    const user = await call(handlers, "awp_read_user");
    expect(user.isError).toBe(false);
    expect(user.text).toContain("Test User");
  });

  it("returns isError when files are missing", async () => {
    await rm(join(WS, "IDENTITY.md"));
    const { handlers, server } = createFakeServer();
    registerIdentityTools(server as never);
    const id = await call(handlers, "awp_read_identity");
    expect(id.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Memory tools
// ---------------------------------------------------------------------------

describe("memory tools", () => {
  it("awp_write_memory creates daily log, awp_read_memory returns it", async () => {
    const { handlers, server } = createFakeServer();
    registerMemoryTools(server as never);

    const write = await call(handlers, "awp_write_memory", { content: "first entry" });
    expect(write.isError).toBe(false);

    const read = await call(handlers, "awp_read_memory", { target: "recent" });
    expect(read.isError).toBe(false);
    expect(read.text).toContain("first entry");
  });

  it("awp_read_memory target=longterm reports missing gracefully", async () => {
    const { handlers, server } = createFakeServer();
    registerMemoryTools(server as never);
    const r = await call(handlers, "awp_read_memory", { target: "longterm" });
    expect(r.isError).toBe(false);
    expect(r.text.toLowerCase()).toContain("no long-term");
  });

  it("awp_read_memory target=longterm returns content when MEMORY.md exists", async () => {
    const { handlers, server } = createFakeServer();
    registerMemoryTools(server as never);
    await writeFile(
      join(WS, "MEMORY.md"),
      stringifyDocument("\n# Long-term\n\nPersistent.\n", {
        awp: "1.0.0",
        type: "memory-longterm",
        lastUpdated: new Date().toISOString(),
      }),
    );
    const r = await call(handlers, "awp_read_memory", { target: "longterm" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Persistent");
  });

  it("awp_read_memory target=recent reports missing dir gracefully", async () => {
    const { handlers, server } = createFakeServer();
    registerMemoryTools(server as never);
    // memory dir not created — should respond, not throw
    const r = await call(handlers, "awp_read_memory", { target: "recent" });
    expect(r.isError).toBe(false);
    expect(r.text.toLowerCase()).toContain("no");
  });

  it("awp_read_memory target=<specific date> returns the right file", async () => {
    const { handlers, server } = createFakeServer();
    registerMemoryTools(server as never);
    await call(handlers, "awp_write_memory", { content: "today's entry" });
    const today = new Date().toISOString().split("T")[0];
    const r = await call(handlers, "awp_read_memory", { target: today });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("today's entry");
  });
});

// ---------------------------------------------------------------------------
// Artifact tools
// ---------------------------------------------------------------------------

describe("artifact tools", () => {
  it("merge (additive) combines body and tags from source into target", async () => {
    const { handlers, server } = createFakeServer();
    registerArtifactTools(server as never);

    await call(handlers, "awp_artifact_write", {
      slug: "target",
      title: "Target",
      content: "Target body.",
      tags: ["base"],
    });
    await call(handlers, "awp_artifact_write", {
      slug: "source",
      title: "Source",
      content: "Source body.",
      tags: ["extra"],
    });
    const result = await call(handlers, "awp_artifact_merge", {
      targetSlug: "target",
      sourceSlug: "source",
      strategy: "additive",
      message: "Merged source",
    });
    expect(result.isError).toBe(false);

    const read = JSON.parse((await call(handlers, "awp_artifact_read", { slug: "target" })).text);
    expect(read.body).toContain("Source body.");
    expect(read.frontmatter.tags).toContain("base");
    expect(read.frontmatter.tags).toContain("extra");
    expect(read.frontmatter.version).toBeGreaterThan(1);
  });

  it("merge rejects unknown strategy", async () => {
    const { handlers, server } = createFakeServer();
    registerArtifactTools(server as never);
    await call(handlers, "awp_artifact_write", { slug: "t", title: "T", content: "T" });
    await call(handlers, "awp_artifact_write", { slug: "s", title: "S", content: "S" });
    const result = await call(handlers, "awp_artifact_merge", {
      targetSlug: "t",
      sourceSlug: "s",
      strategy: "bogus",
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Unknown strategy");
  });

  it("merge returns isError when target or source missing", async () => {
    const { handlers, server } = createFakeServer();
    registerArtifactTools(server as never);
    const noTarget = await call(handlers, "awp_artifact_merge", {
      targetSlug: "missing-target",
      sourceSlug: "anything",
    });
    expect(noTarget.isError).toBe(true);

    await call(handlers, "awp_artifact_write", { slug: "exists", title: "X", content: "X" });
    const noSource = await call(handlers, "awp_artifact_merge", {
      targetSlug: "exists",
      sourceSlug: "missing-source",
    });
    expect(noSource.isError).toBe(true);
  });

  it("refuses a new slug over 100 characters but keeps updating an existing one", async () => {
    const { handlers, server } = createFakeServer();
    registerArtifactTools(server as never);
    const long = "x".repeat(101);

    const refused = await call(handlers, "awp_artifact_write", {
      slug: long,
      title: "Too long",
      content: "Body.",
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("at most 100 characters");
    await expect(access(join(WS, "artifacts", `${long}.md`))).rejects.toThrow();

    // A record that already has a longer name (written before the cap) stays writable
    const legacy = "y".repeat(150);
    await call(handlers, "awp_artifact_write", { slug: "seed", title: "Seed", content: "Seed." });
    const seed = await readFile(join(WS, "artifacts", "seed.md"), "utf-8");
    await writeFile(
      join(WS, "artifacts", `${legacy}.md`),
      seed.replace("artifact:seed", `artifact:${legacy}`)
    );
    const updated = await call(handlers, "awp_artifact_write", {
      slug: legacy,
      title: "Legacy",
      content: "Updated.",
    });
    expect(updated.isError).toBe(false);
    expect(await readFile(join(WS, "artifacts", `${legacy}.md`), "utf-8")).toContain("Updated.");
  });

  it("write + list + read + search round-trip", async () => {
    const { handlers, server } = createFakeServer();
    registerArtifactTools(server as never);

    const write = await call(handlers, "awp_artifact_write", {
      slug: "research-x",
      title: "Research X",
      content: "Body of research.",
      confidence: 0.8,
      tags: ["a"],
    });
    expect(write.isError).toBe(false);
    await access(join(WS, "artifacts", "research-x.md"));

    const list = await call(handlers, "awp_artifact_list");
    expect(list.text).toContain("research-x");

    const read = await call(handlers, "awp_artifact_read", { slug: "research-x" });
    expect(read.text).toContain("Research X");

    const search = await call(handlers, "awp_artifact_search", { query: "Research" });
    expect(search.text).toContain("research-x");
  });
});

// ---------------------------------------------------------------------------
// Status tool
// ---------------------------------------------------------------------------

describe("status tool", () => {
  it("awp_workspace_status returns workspace summary JSON", async () => {
    const { handlers, server } = createFakeServer();
    registerStatusTools(server as never);
    const r = await call(handlers, "awp_workspace_status");
    expect(r.isError).toBe(false);
    expect(r.text.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Reputation tools
// ---------------------------------------------------------------------------

describe("reputation tools", () => {
  it("signal + query", async () => {
    const { handlers, server } = createFakeServer();
    registerReputationTools(server as never);

    const sig = await call(handlers, "awp_reputation_signal", {
      slug: "ext",
      agentDid: "did:awp:ext",
      agentName: "Ext",
      dimension: "reliability",
      score: 0.8,
    });
    expect(sig.isError).toBe(false);

    const q = await call(handlers, "awp_reputation_query", { slug: "ext" });
    expect(q.text).toContain("Ext");
  });
});

// ---------------------------------------------------------------------------
// Contract tools
// ---------------------------------------------------------------------------

describe("contract tools", () => {
  it("create + list + evaluate", async () => {
    const { handlers, server } = createFakeServer();
    registerContractTools(server as never);
    registerReputationTools(server as never);

    // Need a reputation profile for the delegate (for evaluate)
    await call(handlers, "awp_reputation_signal", {
      slug: "ext",
      agentDid: "did:awp:ext",
      agentName: "Ext",
      dimension: "reliability",
      score: 0.7,
    });

    const create = await call(handlers, "awp_contract_create", {
      slug: "research",
      delegate: "did:awp:ext",
      delegateSlug: "ext",
      description: "Do research",
    });
    expect(create.isError).toBe(false);

    const list = await call(handlers, "awp_contract_list");
    expect(list.text).toContain("research");

    const ev = await call(handlers, "awp_contract_evaluate", {
      slug: "research",
      scores: { completeness: 0.9, accuracy: 0.85, clarity: 0.8, timeliness: 1.0 },
    });
    expect(ev.isError).toBe(false);
  });

  it("evaluate fails as a whole when the delegate's profile is unreadable", async () => {
    const { handlers, server } = createFakeServer();
    registerContractTools(server as never);
    const create = await call(handlers, "awp_contract_create", {
      slug: "job",
      delegate: "did:awp:bob",
      delegateSlug: "bob",
      description: "Job",
    });
    expect(create.isError).toBe(false);
    const broken = '---\ntype: [unclosed\nid: "no end quote\n---\n\nHand-written notes.\n';
    await mkdir(join(WS, "reputation"), { recursive: true });
    await writeFile(join(WS, "reputation", "bob.md"), broken);
    const contractBefore = await readFile(join(WS, "contracts", "job.md"), "utf-8");
    const scores = { completeness: 0.9, accuracy: 0.9, clarity: 0.9, timeliness: 0.9 };

    const ev = await call(handlers, "awp_contract_evaluate", { slug: "job", scores });
    expect(ev.isError).toBe(true);
    expect(ev.text).toMatch(/Refusing to overwrite reputation\/bob\.md.*could not be read/);
    expect(await readFile(join(WS, "contracts", "job.md"), "utf-8")).toBe(contractBefore);
    expect(await readFile(join(WS, "reputation", "bob.md"), "utf-8")).toBe(broken);

    // Without the unreadable file the evaluation goes through as before
    await rm(join(WS, "reputation", "bob.md"));
    const ok = await call(handlers, "awp_contract_evaluate", { slug: "job", scores });
    expect(ok.isError).toBe(false);
    expect(ok.text).toContain("Evaluated contracts/job.md");
  });

  it("evaluate also fails when the unreadable profile differs from delegateSlug only in case", async () => {
    const { handlers, server } = createFakeServer();
    registerContractTools(server as never);
    await call(handlers, "awp_contract_create", {
      slug: "job",
      delegate: "did:awp:bob",
      delegateSlug: "bob",
      description: "Job",
    });
    // A contract written before delegate slugs were checked
    const path = join(WS, "contracts", "job.md");
    await writeFile(path, (await readFile(path, "utf-8")).replace("delegateSlug: bob", "delegateSlug: Bob"));
    await mkdir(join(WS, "reputation"), { recursive: true });
    await writeFile(join(WS, "reputation", "bob.md"), '---\ntype: [unclosed\n---\n\nnotes\n');
    const contractBefore = await readFile(path, "utf-8");

    const ev = await call(handlers, "awp_contract_evaluate", {
      slug: "job",
      scores: { completeness: 0.9, accuracy: 0.9, clarity: 0.9, timeliness: 0.9 },
    });
    expect(ev.isError).toBe(true);
    expect(ev.text).toMatch(/reputation\/bob\.md.*could not be read/);
    expect(await readFile(path, "utf-8")).toBe(contractBefore);
  });

  it("create refuses a new delegateSlug that is not a valid slug", async () => {
    const { handlers, server } = createFakeServer();
    registerContractTools(server as never);
    for (const delegateSlug of ["Bob", "../escape", "a/b", "x".repeat(101)]) {
      const r = await call(handlers, "awp_contract_create", {
        slug: "job",
        delegate: "did:awp:bob",
        delegateSlug,
        description: "Job",
      });
      expect(r.isError, delegateSlug).toBe(true);
      expect(r.text).toMatch(/delegate slug/);
    }
    expect(existsSync(join(WS, "contracts", "job.md"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Project + Task tools
// ---------------------------------------------------------------------------

describe("project + task tools", () => {
  it("project create + list + status, task create + update + list + graph", async () => {
    const { handlers, server } = createFakeServer();
    registerProjectTools(server as never);
    registerTaskTools(server as never);

    const proj = await call(handlers, "awp_project_create", { slug: "p1", title: "Project 1" });
    expect(proj.isError).toBe(false);

    const list = await call(handlers, "awp_project_list");
    expect(list.text).toContain("p1");

    const status = await call(handlers, "awp_project_status", { slug: "p1" });
    expect(status.isError).toBe(false);

    const tc = await call(handlers, "awp_task_create", {
      projectSlug: "p1",
      taskSlug: "t1",
      title: "Task 1",
    });
    expect(tc.isError).toBe(false);

    const tu = await call(handlers, "awp_task_update", {
      projectSlug: "p1",
      taskSlug: "t1",
      status: "in-progress",
    });
    expect(tu.isError).toBe(false);

    const tl = await call(handlers, "awp_task_list", { projectSlug: "p1" });
    expect(tl.text).toContain("Task 1");

    const tg = await call(handlers, "awp_task_graph", { projectSlug: "p1" });
    expect(tg.isError).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Config tools
// ---------------------------------------------------------------------------

describe("config tools", () => {
  it("returns null content gracefully when optional files are missing", async () => {
    const { handlers, server } = createFakeServer();
    registerConfigTools(server as never);

    const hb = await call(handlers, "awp_read_heartbeat");
    // Heartbeat is optional — handler should report missing without crashing
    expect(typeof hb.text).toBe("string");

    const tools = await call(handlers, "awp_read_tools");
    expect(typeof tools.text).toBe("string");

    const agents = await call(handlers, "awp_read_agents");
    expect(typeof agents.text).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// Swarm tools
// ---------------------------------------------------------------------------

describe("swarm tools", () => {
  it("create + show + list", async () => {
    const { handlers, server } = createFakeServer();
    registerSwarmTools(server as never);

    const c = await call(handlers, "awp_swarm_create", {
      slug: "team",
      name: "Team",
      goal: "Goal",
    });
    expect(c.isError).toBe(false);

    const list = await call(handlers, "awp_swarm_list");
    expect(list.text).toContain("team");

    const show = await call(handlers, "awp_swarm_show", { slug: "team" });
    expect(show.isError).toBe(false);
  });

  it("role_add + assign + update lifecycle", async () => {
    const { handlers, server } = createFakeServer();
    registerSwarmTools(server as never);

    await call(handlers, "awp_swarm_create", { slug: "rt", name: "RT", goal: "x" });

    const add = await call(handlers, "awp_swarm_role_add", {
      slug: "rt",
      roleName: "researcher",
      count: 1,
      minReputation: { reliability: 0.5 },
    });
    expect(add.isError).toBe(false);
    expect(add.text).toContain("researcher");

    // Cannot add the same role twice
    const dup = await call(handlers, "awp_swarm_role_add", {
      slug: "rt",
      roleName: "researcher",
      count: 1,
    });
    expect(dup.isError).toBe(true);

    const assign = await call(handlers, "awp_swarm_assign", {
      slug: "rt",
      role: "researcher",
      agentDid: "did:awp:alice",
      agentSlug: "alice",
    });
    expect(assign.isError).toBe(false);
    // Auto-transitions to active when fully staffed
    expect(assign.text).toMatch(/active|recruiting/);

    // Same agent again → already assigned
    const again = await call(handlers, "awp_swarm_assign", {
      slug: "rt",
      role: "researcher",
      agentDid: "did:awp:alice",
      agentSlug: "alice",
    });
    expect(again.isError).toBe(true);

    const upd = await call(handlers, "awp_swarm_update", {
      slug: "rt",
      status: "completed",
    });
    expect(upd.isError).toBe(false);
    expect(upd.text).toContain("completed");
  });

  it("recruit returns candidates without auto, auto-assigns with auto=true", async () => {
    const { handlers, server } = createFakeServer();
    registerSwarmTools(server as never);
    registerReputationTools(server as never);

    // Create a qualified candidate
    await call(handlers, "awp_reputation_signal", {
      slug: "alice",
      agentDid: "did:awp:alice",
      agentName: "Alice",
      dimension: "reliability",
      score: 0.95,
    });

    await call(handlers, "awp_swarm_create", { slug: "rt", name: "RT", goal: "x" });
    await call(handlers, "awp_swarm_role_add", {
      slug: "rt",
      roleName: "researcher",
      count: 1,
      minReputation: { reliability: 0.5 },
    });

    // Without auto — list candidates
    const candidates = await call(handlers, "awp_swarm_recruit", { slug: "rt", auto: false });
    expect(candidates.isError).toBe(false);
    expect(candidates.text).toContain("alice");

    // With auto — actually assign
    const auto = await call(handlers, "awp_swarm_recruit", { slug: "rt", auto: true });
    expect(auto.isError).toBe(false);
    const parsed = JSON.parse(auto.text);
    expect(parsed.recruited).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Organization tools (OGP)
// ---------------------------------------------------------------------------

describe("organization tools", () => {
  async function buildChart(handlers: Map<string, Handler>): Promise<void> {
    await call(handlers, "awp_org_create", {
      slug: "acme",
      name: "Acme",
      kind: "org",
      mission: "Ship reliable software",
      humanOwner: "user:marc",
      accountableAgent: "did:awp:ceo",
    });
    await call(handlers, "awp_org_create", {
      slug: "engineering",
      kind: "division",
      mission: "Build the product",
      parent: "acme",
    });
    await call(handlers, "awp_org_create", {
      slug: "platform-team",
      kind: "team",
      mission: "Own the platform",
      parent: "engineering",
    });
  }

  it("builds a 3-tier org chart: create + list + tree", async () => {
    const { handlers, server } = createFakeServer();
    registerOrganizationTools(server as never);

    await buildChart(handlers);

    const list = await call(handlers, "awp_org_list");
    expect(JSON.parse(list.text).organizations).toHaveLength(3);

    const tree = await call(handlers, "awp_org_tree");
    expect(tree.isError).toBe(false);
    const parsed = JSON.parse(tree.text);
    expect(parsed.tree.id).toBe("org:acme");
    expect(parsed.tree.children[0].id).toBe("org:engineering");
    expect(parsed.tree.children[0].children[0].id).toBe("org:platform-team");
  });

  it("inherits capabilities down the tree", async () => {
    const { handlers, server } = createFakeServer();
    registerOrganizationTools(server as never);
    await buildChart(handlers);

    const grant = await call(handlers, "awp_org_capability_grant", {
      slug: "acme",
      name: "deploy:production",
      irreversible: true,
      requiresApproval: true,
    });
    expect(grant.isError).toBe(false);

    const resolved = await call(handlers, "awp_org_capability_resolve", {
      slug: "platform-team",
    });
    expect(resolved.isError).toBe(false);
    const caps = JSON.parse(resolved.text).effective as Array<Record<string, unknown>>;
    const deploy = caps.find((c) => c.name === "deploy:production");
    expect(deploy?.inherited).toBe(true);
    expect(deploy?.source).toBe("org:acme");
  });

  it("revokes a granted capability and errors on an unknown one", async () => {
    const { handlers, server } = createFakeServer();
    registerOrganizationTools(server as never);
    await buildChart(handlers);

    await call(handlers, "awp_org_capability_grant", {
      slug: "acme",
      name: "deploy:production",
      irreversible: true,
      requiresApproval: true,
    });

    const revoke = await call(handlers, "awp_org_capability_revoke", {
      slug: "acme",
      name: "deploy:production",
    });
    expect(revoke.isError).toBe(false);

    // It is gone from the effective set after revocation.
    const resolved = await call(handlers, "awp_org_capability_resolve", { slug: "acme" });
    const caps = JSON.parse(resolved.text).effective as Array<Record<string, unknown>>;
    expect(caps.find((c) => c.name === "deploy:production")).toBeUndefined();

    // Revoking a capability that isn't granted is an error.
    const missing = await call(handlers, "awp_org_capability_revoke", {
      slug: "acme",
      name: "deploy:production",
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("not granted");
  });

  it("rejects an irreversible capability without approval", async () => {
    const { handlers, server } = createFakeServer();
    registerOrganizationTools(server as never);
    await buildChart(handlers);

    const bad = await call(handlers, "awp_org_capability_grant", {
      slug: "acme",
      name: "delete:data",
      irreversible: true,
      requiresApproval: false,
    });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("requiresApproval");
  });

  it("resolves the escalation path up to the accountable human owner", async () => {
    const { handlers, server } = createFakeServer();
    registerOrganizationTools(server as never);
    await buildChart(handlers);

    const esc = await call(handlers, "awp_org_escalate", { slug: "platform-team" });
    expect(esc.isError).toBe(false);
    const parsed = JSON.parse(esc.text);
    expect(parsed.path.map((s: { orgId: string }) => s.orgId)).toEqual([
      "org:platform-team",
      "org:engineering",
      "org:acme",
    ]);
    expect(parsed.path[2].humanOwner).toBe("user:marc");
  });

  it("member add, budget set + report, and structural validation", async () => {
    const { handlers, server } = createFakeServer();
    registerOrganizationTools(server as never);
    await buildChart(handlers);

    const member = await call(handlers, "awp_org_member_add", {
      slug: "platform-team",
      did: "did:awp:alice",
      role: "lead",
      repSlug: "alice",
      minReputation: { reliability: 0.6 },
    });
    expect(member.isError).toBe(false);

    const budget = await call(handlers, "awp_org_budget_set", {
      slug: "acme",
      tokens: 1000,
      period: "monthly",
    });
    expect(budget.isError).toBe(false);

    const report = await call(handlers, "awp_org_budget_report", { slug: "acme" });
    expect(report.isError).toBe(false);
    expect(JSON.parse(report.text).rollups.length).toBe(3);

    const validate = await call(handlers, "awp_org_validate");
    expect(validate.isError).toBe(false);
    expect(JSON.parse(validate.text).errors).toEqual([]);
  });

  it("authority / escalation / KPI setters and budget-consumption rollup", async () => {
    const { handlers, server } = createFakeServer();
    registerOrganizationTools(server as never);
    await buildChart(handlers);

    const auth = await call(handlers, "awp_org_authority_set", {
      slug: "acme",
      canSpawnKinds: ["division"],
      maxChildren: 5,
      canRecruit: true,
    });
    expect(auth.isError).toBe(false);
    expect(JSON.parse(auth.text).spawnAuthority.canSpawnKinds).toEqual(["division"]);

    const esc = await call(handlers, "awp_org_escalation_set", {
      slug: "engineering",
      escalateTo: "user:vp",
      vetoPower: true,
    });
    expect(esc.isError).toBe(false);

    // escalateTo on engineering short-circuits the path from the team.
    const path = JSON.parse(
      (await call(handlers, "awp_org_escalate", { slug: "platform-team" })).text,
    );
    expect(path.path.map((s: { orgId: string }) => s.orgId)).toEqual([
      "org:platform-team",
      "org:engineering",
    ]);

    const kpi = await call(handlers, "awp_org_kpi_set", {
      slug: "acme",
      name: "ship-rate",
      target: 5,
      current: 6,
      direction: "higher-is-better",
    });
    expect(kpi.isError).toBe(false);

    await call(handlers, "awp_org_budget_set", { slug: "acme", tokens: 1000 });
    await call(handlers, "awp_org_budget_set", { slug: "engineering", consumedTokens: 600 });
    await call(handlers, "awp_org_budget_set", { slug: "platform-team", consumedTokens: 500 });

    const report = JSON.parse(
      (await call(handlers, "awp_org_budget_report", { slug: "acme" })).text,
    );
    const acmeRollup = report.rollups.find(
      (r: { orgId: string }) => r.orgId === "org:acme",
    );
    expect(acmeRollup.subtreeConsumption.tokens).toBe(1100);
    expect(acmeRollup.overBudget).toBe(true);
    expect(acmeRollup.exceededLines).toEqual(["tokens"]);

    const validate = await call(handlers, "awp_org_validate");
    expect(JSON.parse(validate.text).errors).toEqual([]);
  });

  it("show returns error for a missing organization", async () => {
    const { handlers, server } = createFakeServer();
    registerOrganizationTools(server as never);
    const show = await call(handlers, "awp_org_show", { slug: "nope" });
    expect(show.isError).toBe(true);
  });

  it("tree does not recurse infinitely on a malformed cyclic chart", async () => {
    const { handlers, server } = createFakeServer();
    registerOrganizationTools(server as never);

    const orgsDir = join(WS, "organizations");
    await mkdir(orgsDir, { recursive: true });
    for (const [slug, parent] of [
      ["a", "org:b"],
      ["b", "org:a"],
    ]) {
      await writeFile(
        join(orgsDir, `${slug}.md`),
        stringifyDocument("\n# x\n", {
          awp: "0.4.0",
          ogp: "1.0",
          type: "organization",
          id: `org:${slug}`,
          name: slug,
          kind: "team",
          mission: "x",
          status: "active",
          created: new Date().toISOString(),
          parent,
          children: [],
          accountableAgent: "did:awp:x",
          humanOwner: "user:x",
          members: [],
          capabilities: [],
        }),
      );
    }

    // Must return rather than stack-overflow.
    const tree = await call(handlers, "awp_org_tree", { slug: "a" });
    expect(tree.isError).toBe(false);
    const validate = await call(handlers, "awp_org_validate");
    expect(JSON.parse(validate.text).errors.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Sync tools
// ---------------------------------------------------------------------------

describe("sync tools", () => {
  it("remote add + list + remove", async () => {
    const target = join(tmpdir(), `awp-mcp-rem-${Date.now()}`);
    await mkdir(target, { recursive: true });

    try {
      const { handlers, server } = createFakeServer();
      registerSyncTools(server as never);

      const add = await call(handlers, "awp_sync_remote_add", {
        name: "origin",
        url: target,
        transport: "local-fs",
      });
      expect(add.isError).toBe(false);

      const list = await call(handlers, "awp_sync_remote_list");
      expect(list.text).toContain("origin");

      const rem = await call(handlers, "awp_sync_remote_remove", { name: "origin" });
      expect(rem.isError).toBe(false);
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });

  it("pull + diff + status + conflicts work end-to-end", async () => {
    // Build a remote workspace (peer) with an artifact
    const peer = join(tmpdir(), `awp-mcp-peer-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(peer, ".awp"), { recursive: true });
    await mkdir(join(peer, "artifacts"), { recursive: true });
    await writeFile(
      join(peer, ".awp", "workspace.json"),
      JSON.stringify({ awp: "1.0.0", name: "peer", id: "urn:awp:workspace:peer", agent: { did: "did:awp:peer" } }),
    );
    const now = new Date().toISOString();
    await writeFile(
      join(peer, "artifacts", "shared.md"),
      stringifyDocument("\nremote body\n", {
        awp: "1.0.0",
        smp: "1.0.0",
        type: "knowledge-artifact",
        id: "artifact:shared",
        title: "Shared",
        authors: ["did:awp:peer"],
        version: 1,
        created: now,
        lastModified: now,
        modifiedBy: "did:awp:peer",
        provenance: [],
      }),
    );

    try {
      const { handlers, server } = createFakeServer();
      registerSyncTools(server as never);

      await call(handlers, "awp_sync_remote_add", {
        name: "peer",
        url: peer,
        transport: "local-fs",
      });

      // diff (pull direction) should surface the remote artifact as an import
      const diff = await call(handlers, "awp_sync_diff", { remote: "peer", direction: "pull" });
      expect(diff.isError).toBe(false);
      expect(diff.text).toContain("shared");

      // dry-run pull
      const dryRun = await call(handlers, "awp_sync_pull", { remote: "peer", dryRun: true });
      expect(dryRun.isError).toBe(false);

      // real pull
      const pull = await call(handlers, "awp_sync_pull", { remote: "peer" });
      expect(pull.isError).toBe(false);
      const pullResult = JSON.parse(pull.text);
      expect(pullResult.imported).toContain("shared");
      await access(join(WS, "artifacts", "shared.md"));

      // push back (no-op since same artifacts, but should not error)
      const push = await call(handlers, "awp_sync_push", { remote: "peer", dryRun: true });
      expect(push.isError).toBe(false);

      // status
      const status = await call(handlers, "awp_sync_status", { remote: "peer" });
      expect(status.isError).toBe(false);
      const parsed = JSON.parse(status.text);
      expect(parsed.remotes[0].name).toBe("peer");
      expect(parsed.remotes[0].trackedArtifacts).toBeGreaterThan(0);

      // conflicts (none expected)
      const conflicts = await call(handlers, "awp_sync_conflicts");
      expect(conflicts.isError).toBe(false);
      expect(JSON.parse(conflicts.text).conflicts).toEqual([]);
    } finally {
      await rm(peer, { recursive: true, force: true });
    }
  });

  it("resolve rejects when no conflict exists for the slug", async () => {
    const { handlers, server } = createFakeServer();
    registerSyncTools(server as never);
    // resolveConflict throws if no conflict file exists. Confirm the handler
    // surfaces the underlying error rather than silently succeeding.
    await expect(
      call(handlers, "awp_sync_resolve", { slug: "no-such", mode: "local" }),
    ).rejects.toThrow(/No conflict/);
  });

  it("pull_signals imports reputation signals", async () => {
    const peer = join(tmpdir(), `awp-mcp-peer-sig-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(peer, ".awp"), { recursive: true });
    await mkdir(join(peer, "reputation"), { recursive: true });
    await writeFile(
      join(peer, ".awp", "workspace.json"),
      JSON.stringify({ awp: "1.0.0", name: "peer", id: "urn:awp:workspace:peer", agent: { did: "did:awp:peer" } }),
    );
    const now = new Date().toISOString();
    await writeFile(
      join(peer, "reputation", "bob.md"),
      stringifyDocument("\nBob.\n", {
        awp: "1.0.0",
        rdp: "1.0.0",
        type: "reputation-profile",
        id: "reputation:bob",
        agentDid: "did:awp:bob",
        agentName: "Bob",
        lastUpdated: now,
        dimensions: {},
        signals: [
          { source: "did:awp:peer", dimension: "reliability", score: 0.9, timestamp: now },
        ],
      }),
    );

    try {
      const { handlers, server } = createFakeServer();
      registerSyncTools(server as never);

      await call(handlers, "awp_sync_remote_add", {
        name: "peer",
        url: peer,
        transport: "local-fs",
      });

      const result = await call(handlers, "awp_sync_pull_signals", {
        remote: "peer",
        since: "1900-01-01T00:00:00Z",
      });
      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.text);
      expect(parsed.imported).toBeGreaterThan(0);
    } finally {
      await rm(peer, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Experiment tools
// ---------------------------------------------------------------------------

describe("experiment tools", () => {
  async function seedExperiment(societyId: string, expId: string, overrides: Record<string, unknown> = {}) {
    const societiesRoot = join(WS, "societies", societyId, "metrics");
    await mkdir(societiesRoot, { recursive: true });
    const cycles = Array.from({ length: 3 }, (_, i) => ({
      cycleNumber: i,
      startedAt: new Date(Date.now() - (3 - i) * 1000).toISOString(),
      endedAt: new Date(Date.now() - (3 - i) * 1000 + 500).toISOString(),
      contractsCreated: [`contract:${i}`],
      tasksExecuted: [],
      reputationChanges: [],
      metrics: {
        tasksAttempted: 10,
        tasksSucceeded: 8,
        tasksFailed: 2,
        successRate: 0.8 + i * 0.05,
        totalTokens: 1000 + i * 100,
        totalDurationMs: 5000,
        avgTaskDurationMs: 500,
        antiPatternsDetected: [],
      },
    }));
    const experiment = {
      experimentId: expId,
      manifestoId: "manifesto:test",
      societyId,
      startedAt: cycles[0].startedAt,
      endedAt: cycles[cycles.length - 1].endedAt,
      totalCycles: cycles.length,
      cycles,
      finalReputations: {},
      aggregateMetrics: {
        totalTasks: 30,
        totalSuccesses: 24,
        totalFailures: 6,
        overallSuccessRate: 0.8,
        totalTokens: 3300,
        totalDurationMs: 15000,
        avgCycleDurationMs: 5000,
      },
      successCriteriaResults: [
        { criterionId: "success-rate", met: true, actualValue: 0.8, threshold: 0.5 },
      ],
      ...overrides,
    };
    await writeFile(join(societiesRoot, `${expId}.json`), JSON.stringify(experiment, null, 2));
  }

  it("list + show + metrics for a seeded experiment", async () => {
    await seedExperiment("soc-a", "exp-1");

    const { handlers, server } = createFakeServer();
    registerExperimentTools(server as never);

    const list = await call(handlers, "awp_experiment_list", { societyId: "soc-a" });
    expect(list.isError).toBe(false);
    const parsed = JSON.parse(list.text);
    expect(parsed.experiments).toHaveLength(1);
    expect(parsed.experiments[0].experimentId).toBe("exp-1");

    const show = await call(handlers, "awp_experiment_show", {
      societyId: "soc-a",
      experimentId: "exp-1",
      cycleDetail: true,
    });
    expect(show.isError).toBe(false);
    expect(show.text).toContain("exp-1");

    const metrics = await call(handlers, "awp_experiment_metrics", {
      societyId: "soc-a",
      experimentId: "exp-1",
      metric: "success-rate",
    });
    expect(metrics.isError).toBe(false);
    const out = JSON.parse(metrics.text);
    expect(out.perCycle).toHaveLength(3);
    expect(out.stats.mean).toBeGreaterThan(0.7);
  });

  it("show returns error for missing experiment", async () => {
    const { handlers, server } = createFakeServer();
    registerExperimentTools(server as never);
    const show = await call(handlers, "awp_experiment_show", {
      societyId: "nope",
      experimentId: "nope",
    });
    expect(show.isError).toBe(true);
  });

  it("compare returns statistical comparison for two experiments", async () => {
    await seedExperiment("soc-a", "exp-1");
    await seedExperiment("soc-b", "exp-2", { manifestoId: "manifesto:other" });

    const { handlers, server } = createFakeServer();
    registerExperimentTools(server as never);

    const cmp = await call(handlers, "awp_experiment_compare", {
      societyA: "soc-a",
      experimentA: "exp-1",
      societyB: "soc-b",
      experimentB: "exp-2",
      test: "t-test",
    });
    expect(cmp.isError).toBe(false);
    const parsed = JSON.parse(cmp.text);
    expect(parsed.experimentA).toBe("exp-1");
    expect(parsed.experimentB).toBe("exp-2");
    expect(parsed.metrics).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Path traversal via caller-supplied slugs and names
// ---------------------------------------------------------------------------

describe("path-unsafe slugs and names are refused", () => {
  let OUTER: string;
  let NESTED: string;

  /** Every file under `dir` (relative path -> content), ignoring lock files. */
  async function snapshotTree(dir: string, root = dir): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        Object.assign(out, await snapshotTree(full, root));
      } else if (!entry.name.endsWith(".lock") && !entry.name.endsWith(".sync")) {
        out[relative(root, full)] = await readFile(full, "utf-8");
      }
    }
    return out;
  }

  function registerAll(): Map<string, Handler> {
    const { handlers, server } = createFakeServer();
    registerMemoryTools(server as never);
    registerArtifactTools(server as never);
    registerReputationTools(server as never);
    registerContractTools(server as never);
    registerProjectTools(server as never);
    registerTaskTools(server as never);
    registerSwarmTools(server as never);
    registerOrganizationTools(server as never);
    registerSyncTools(server as never);
    registerExperimentTools(server as never);
    return handlers;
  }

  // Nest the workspace two levels deep so "../../x" still lands inside OUTER,
  // where the test can see it (and clean it up).
  beforeEach(async () => {
    OUTER = await mkdtemp(join(tmpdir(), "awp-mcp-traversal-"));
    NESTED = join(OUTER, "inner", "ws");
    await cp(WS, NESTED, { recursive: true });
    vi.stubEnv("AWP_WORKSPACE", NESTED);
  });
  afterEach(async () => {
    await rm(OUTER, { recursive: true, force: true });
  });

  const BAD_SLUGS = ["../../escape", "../IDENTITY", "/abs/escape", "nested/slug", "..", "Not_A_Slug"];

  const WRITES: Record<string, (bad: string) => [string, Record<string, unknown>]> = {
    artifact: (bad) => ["awp_artifact_write", { slug: bad, title: "x", content: "pwn" }],
    project: (bad) => ["awp_project_create", { slug: bad }],
    "task slug": (bad) => ["awp_task_create", { projectSlug: "p1", taskSlug: bad }],
    "task project slug": (bad) => ["awp_task_create", { projectSlug: bad, taskSlug: "t1" }],
    swarm: (bad) => ["awp_swarm_create", { slug: bad, name: "x", goal: "g" }],
    org: (bad) => ["awp_org_create", { slug: bad, kind: "org", mission: "m" }],
    contract: (bad) => [
      "awp_contract_create",
      { slug: bad, delegate: "did:awp:x", delegateSlug: "x", description: "d" },
    ],
    reputation: (bad) => [
      "awp_reputation_signal",
      { slug: bad, dimension: "reliability", score: 0.5, agentDid: "did:awp:x", agentName: "x" },
    ],
    "sync remote name": (bad) => ["awp_sync_remote_add", { name: bad, url: "/tmp/nowhere" }],
    "sync resolve slug": (bad) => ["awp_sync_resolve", { slug: bad, mode: "remote" }],
  };

  for (const [label, makeCall] of Object.entries(WRITES)) {
    it(`${label}: returns a tool error and writes nothing`, async () => {
      const handlers = registerAll();
      const created = await call(handlers, "awp_project_create", { slug: "p1" });
      expect(created.isError).toBe(false);
      const before = await snapshotTree(OUTER);

      for (const bad of BAD_SLUGS) {
        // Remote names and conflict slugs are not schema slugs: mixed case and "_" are
        // allowed there (legacy artifact names can be in conflict).
        if (label.startsWith("sync ") && bad === "Not_A_Slug") continue;
        const [tool, args] = makeCall(bad);
        const res = await call(handlers, tool, args);
        expect(res.isError, `${tool} ${JSON.stringify(bad)} -> ${res.text}`).toBe(true);
        // A task's project must already exist, so a bad project slug is simply "not found".
        expect(res.text).toMatch(label === "task project slug" ? /not found/i : /invalid/i);
        expect(await snapshotTree(OUTER)).toEqual(before);
      }
    });
  }

  it("a pull through a traversal remote name writes no state file outside", async () => {
    const handlers = registerAll();
    const remote = await makeWorkspace();
    try {
      const before = await snapshotTree(OUTER);
      const add = await call(handlers, "awp_sync_remote_add", {
        name: "../../../../ESCREMOTE",
        url: remote,
        transport: "local-fs",
      });
      expect(add.isError).toBe(true);
      await expect(
        call(handlers, "awp_sync_pull", { remote: "../../../../ESCREMOTE" }),
      ).rejects.toThrow();
      expect(await snapshotTree(OUTER)).toEqual(before);
    } finally {
      await rm(remote, { recursive: true, force: true });
    }
  });

  it("reads with a traversal slug report not-found and expose no outside file", async () => {
    const handlers = registerAll();
    const before = await snapshotTree(OUTER);

    const art = await call(handlers, "awp_artifact_read", { slug: "../IDENTITY" });
    expect(art.isError).toBe(true);
    expect(art.text).toContain("not found");
    expect(art.text).not.toContain("Test Agent");

    const mem = await call(handlers, "awp_read_memory", { target: "../SOUL" });
    expect(mem.text).toContain("No memory entry");
    expect(mem.text).not.toContain("accuracy");

    const exp = await call(handlers, "awp_experiment_show", {
      societyId: "../..",
      experimentId: "../../x",
    });
    expect(exp.isError).toBe(true);

    expect(await snapshotTree(OUTER)).toEqual(before);
  });

  it("valid slugs keep working", async () => {
    const handlers = registerAll();
    const art = await call(handlers, "awp_artifact_write", {
      slug: "llm-context-research",
      content: "ok",
    });
    expect(art.isError).toBe(false);
    await access(join(NESTED, "artifacts", "llm-context-research.md"));
    const remote = await call(handlers, "awp_sync_remote_add", { name: "origin", url: "/tmp/x" });
    expect(remote.isError).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Legacy (non-slug) names of existing records keep working
// ---------------------------------------------------------------------------

describe("existing records with legacy names", () => {
  function registerAll(): Map<string, Handler> {
    const { handlers, server } = createFakeServer();
    registerArtifactTools(server as never);
    registerReputationTools(server as never);
    registerContractTools(server as never);
    registerProjectTools(server as never);
    registerTaskTools(server as never);
    return handlers;
  }

  async function seed(dir: string, name: string, fm: Record<string, unknown>, body = "body"): Promise<void> {
    await mkdir(join(WS, dir), { recursive: true });
    await writeFile(join(WS, dir, `${name}.md`), stringifyDocument(`\n${body}\n`, { awp: "1.0.0", ...fm }));
  }
  const artifactFm = (slug: string) => ({
    smp: "1.0.0",
    type: "knowledge-artifact",
    id: `artifact:${slug}`,
    title: slug,
    authors: ["did:awp:test-agent"],
    version: 1,
    created: "2026-01-01T00:00:00.000Z",
    provenance: [],
  });

  it("list, read, update and merge an artifact named Legacy_Art", async () => {
    await seed("artifacts", "Legacy_Art", artifactFm("Legacy_Art"), "PRECIOUS");
    await seed("artifacts", "other-art", artifactFm("other-art"), "OTHER");
    const handlers = registerAll();

    expect((await call(handlers, "awp_artifact_list")).text).toContain("Legacy_Art");
    expect((await call(handlers, "awp_artifact_read", { slug: "Legacy_Art" })).text).toContain("PRECIOUS");

    const upd = await call(handlers, "awp_artifact_write", { slug: "Legacy_Art", content: "EDITED" });
    expect(upd.isError).toBe(false);
    expect(upd.text).toContain("Updated artifacts/Legacy_Art.md (version 2)");

    const merged = await call(handlers, "awp_artifact_merge", {
      targetSlug: "Legacy_Art",
      sourceSlug: "other-art",
    });
    expect(merged.isError, merged.text).toBe(false);
    expect(await readFile(join(WS, "artifacts", "Legacy_Art.md"), "utf-8")).toContain("OTHER");
  });

  it("signal an existing profile My_Agent, add a task under My_Project, rewrite contract Old_Contract", async () => {
    await seed("reputation", "My_Agent", {
      rdp: "1.0.0",
      type: "reputation-profile",
      id: "reputation:My_Agent",
      agentDid: "did:awp:m",
      agentName: "M",
      lastUpdated: "2026-01-01T00:00:00.000Z",
      dimensions: {},
      signals: [],
    });
    await seed("projects", "My_Project", {
      cdp: "1.0.0",
      type: "project",
      id: "project:My_Project",
      title: "Legacy",
      status: "active",
      owner: "did:awp:test-agent",
      created: "2026-01-01T00:00:00.000Z",
      members: [],
      taskCount: 0,
      completedCount: 0,
    });
    await seed("contracts", "Old_Contract", {
      rdp: "1.0.0",
      type: "delegation-contract",
      id: "contract:Old_Contract",
      status: "active",
      delegator: "did:awp:test-agent",
      delegate: "did:awp:m",
      delegateSlug: "My_Agent",
      created: "2026-01-01T00:00:00.000Z",
      task: { description: "d" },
      evaluation: { criteria: { reliability: 1 }, result: null },
    });
    const handlers = registerAll();

    const sig = await call(handlers, "awp_reputation_signal", {
      slug: "My_Agent",
      dimension: "reliability",
      score: 0.9,
    });
    expect(sig.isError, sig.text).toBe(false);
    expect(sig.text).toContain("Updated reputation/My_Agent.md");

    const task = await call(handlers, "awp_task_create", { projectSlug: "My_Project", taskSlug: "t-1" });
    expect(task.isError, task.text).toBe(false);
    await access(join(WS, "projects", "My_Project", "tasks", "t-1.md"));

    const contract = await call(handlers, "awp_contract_create", {
      slug: "Old_Contract",
      delegate: "did:awp:m",
      delegateSlug: "My_Agent",
      description: "again",
    });
    expect(contract.isError, contract.text).toBe(false);

    // New names are still held to the schema pattern.
    for (const [tool, args] of [
      ["awp_artifact_write", { slug: "New_Art", content: "x" }],
      ["awp_task_create", { projectSlug: "My_Project", taskSlug: "New_Task" }],
      ["awp_contract_create", { slug: "New_C", delegate: "did:awp:m", delegateSlug: "My_Agent", description: "d" }],
      ["awp_reputation_signal", { slug: "New_Agent", dimension: "reliability", score: 0.5, agentDid: "did:awp:n", agentName: "N" }],
    ] as const) {
      const res = await call(handlers, tool, args);
      expect(res.isError, `${tool} -> ${res.text}`).toBe(true);
      expect(res.text).toMatch(/invalid/i);
    }
  });

  it("refuses to create my-caps next to My-Caps.md instead of replacing it (F5)", async () => {
    await seed("artifacts", "My-Caps", artifactFm("My-Caps"), "ORIGINAL");
    const original = await readFile(join(WS, "artifacts", "My-Caps.md"), "utf-8");
    const handlers = registerAll();

    await expect(
      call(handlers, "awp_artifact_write", { slug: "my-caps", title: "new", content: "REPLACEMENT" }),
    ).rejects.toThrow(/differs only by case/);
    expect(await readFile(join(WS, "artifacts", "My-Caps.md"), "utf-8")).toBe(original);
  });

  it("live-store mode: a legacy record stays writable and mergeable (F1)", async () => {
    const dbDir = await mkdtemp(join(tmpdir(), "awp-mcp-live-"));
    const url = `sqlite://${join(dbDir, "live.db")}`;
    try {
      const store = await openSocietyStore({ url });
      for (const slug of ["Legacy_Art", "other-art"]) {
        await store.artifacts.upsert({
          slug,
          frontmatter: { awp: "1.0.0", ...artifactFm(slug) } as never,
          body: `\n${slug} body\n`,
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
      }
      await store.close();
      vi.stubEnv("AWP_STORE_URL", url);
      const handlers = registerAll();

      const upd = await call(handlers, "awp_artifact_write", { slug: "Legacy_Art", content: "EDITED" });
      expect(upd.isError, upd.text).toBe(false);
      const merged = await call(handlers, "awp_artifact_merge", {
        targetSlug: "Legacy_Art",
        sourceSlug: "other-art",
      });
      expect(merged.isError, merged.text).toBe(false);
      const read = await call(handlers, "awp_artifact_read", { slug: "Legacy_Art" });
      expect(read.text).toContain("EDITED");
      expect(read.text).toContain("other-art body");
    } finally {
      vi.unstubAllEnvs();
      await rm(dbDir, { recursive: true, force: true });
    }
  });
});
