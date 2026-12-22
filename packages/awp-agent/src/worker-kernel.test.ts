import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AWP_VERSION, OGP_VERSION } from "@agent-workspace/core";
import { SqliteStore, StigmergicBlackboard } from "@agent-workspace/store";
import { AgentKeyRegistry, generateAgentKeyPair } from "@agent-workspace/utils";
import { PeerJuryEngine } from "./jury.js";
import { PolicyEngine } from "./policy-engine.js";
import { ProviderAgent } from "./provider-agent.js";
import type { LlmCompletionRequest, LlmCompletionResponse, LlmProvider } from "./providers.js";
import {
  WORKER_KERNEL_TOOLS,
  WORKER_KERNEL_TOOL_NAMES,
  executeKernelToolCall,
  parseKernelStructuredReply,
  parseKernelToolArguments,
  validateKernelToolArgs,
} from "./worker-kernel.js";

let store: SqliteStore;

beforeEach(async () => {
  store = new SqliteStore({ path: ":memory:" });
  await store.initialize();
});

afterEach(async () => {
  await store.close();
});

describe("Minimal 7-tool worker kernel & strict JSON-schema validation", () => {
  it("treats null optional fields from strict OpenAI tool calls as omitted", async () => {
    const args = { channel: null, scope: null, maxTokens: 1000, maxItems: null };
    const parsed = await parseKernelToolArguments("board_read", args, { store, actorDid: "did:awp:test" });
    expect(parsed).toEqual({ ok: true, args: {maxTokens: 1000} });
    expect(args.channel).toBeNull();
    const invalid = await parseKernelToolArguments("artifact_read", {slug: null}, {store,actorDid:"did:awp:test"});
    expect(invalid.ok).toBe(false);
  });

  it("reads fleet identity and updated reputation from the shared store without a workspace", async () => {
    const now = new Date().toISOString();
    const did = "did:awp:shared-worker";
    await store.agents.upsert({ id: "shared-worker", did, name: "Shared Worker", status: "active", createdAt: now, updatedAt: now });
    await store.reputation.upsert({
      slug: "shared-worker", frontmatter: {
        awp: AWP_VERSION, rdp: "1.0.0", type: "reputation-profile", id: "reputation:shared-worker",
        agentDid: did, agentName: "Shared Worker", lastUpdated: now,
        dimensions: { reliability: { score: 0.9, confidence: 1, sampleSize: 10, lastSignal: now } }, signals: [],
      }, body: "", updatedAt: now,
    });
    const provider: LlmProvider = { id: "unused", complete: async () => { throw new Error("No LLM call expected"); } };
    const agent = new ProviderAgent({ id: "shared-worker", workspace: "/nonexistent/awp-fleet-worker", did, store, provider, model: "gpt-6-luna" });
    expect(await agent.getIdentity()).toEqual({ name: "Shared Worker", did });
    expect((await agent.getReputation()).dimensions.reliability.score).toBeCloseTo(0.9);
  });

  it("exposes exactly the 7 kernel tools with strict JSON schemas", () => {
    expect(WORKER_KERNEL_TOOLS).toHaveLength(7);
    const names = WORKER_KERNEL_TOOLS.map((t) => t.function.name);
    expect(names).toEqual([...WORKER_KERNEL_TOOL_NAMES]);
    for (const tool of WORKER_KERNEL_TOOLS) {
      expect(tool.function.strict).toBe(true);
      expect(tool.function.parameters.additionalProperties).toBe(false);
    }
  });

  it("rejects missing required fields, out-of-range numbers, unknown extra keys, and non-kernel tools", () => {
    expect(
      validateKernelToolArgs("artifact_write", {
        slug: "brief-1",
        content: "Body",
        confidence: 0.6,
      }).valid
    ).toBe(true);

    expect(
      validateKernelToolArgs("artifact_write", {
        slug: "brief-1",
        content: "Body",
        confidence: 1.5, // > 1
      }).valid
    ).toBe(false);

    expect(
      validateKernelToolArgs("artifact_write", {
        slug: "brief-1",
        content: "Body",
        confidence: 0.6,
        unexpectedField: true,
      }).valid
    ).toBe(false);

    expect(
      validateKernelToolArgs("propose_or_vote", { action: "propose" }).valid
    ).toBe(false);

    expect(validateKernelToolArgs("awp_org_delete_everything", {}).valid).toBe(false);
  });

  it("logs an explicit PARSE_FALLBACK event on malformed tool arguments or structured output", async () => {
    const badArgs = await parseKernelToolArguments("artifact_write", "{not-json", {
      store,
      actorDid: "did:awp:worker-1",
      contractId: "contract:c1",
      model: "gpt-4o-mini",
    });
    expect(badArgs.ok).toBe(false);

    const badSchema = await parseKernelToolArguments(
      "task_submit",
      { summary: "ok", confidence: 5 },
      { store, actorDid: "did:awp:worker-1", contractId: "contract:c1" }
    );
    expect(badSchema.ok).toBe(false);

    const badReply = await parseKernelStructuredReply("Sorry, I will just write prose!", {
      store,
      actorDid: "did:awp:worker-1",
      contractId: "contract:c1",
    });
    expect(badReply.ok).toBe(false);

    const fallbacks = await store.events.list({ type: "PARSE_FALLBACK" });
    expect(fallbacks).toHaveLength(3);
    expect(fallbacks[0].payload.toolName).toBe("artifact_write");
    expect(fallbacks[1].payload.toolName).toBe("task_submit");
    expect(String(fallbacks[2].payload.parseError)).toContain("Malformed structured JSON");
  });

  it("executes all 7 kernel tools through PolicyEngine, StigmergicBlackboard, and PeerJuryEngine", async () => {
    const keys = new AgentKeyRegistry();
    const workerKeys = generateAgentKeyPair();
    keys.registerKeyPair(workerKeys);

    const now = new Date().toISOString();
    await store.orgs.upsert({
      slug: "team-alpha",
      frontmatter: {
        awp: AWP_VERSION,
        ogp: OGP_VERSION,
        type: "organization",
        id: "org:team-alpha",
        name: "Team Alpha",
        kind: "team",
        mission: "Kernel test",
        status: "active",
        created: now,
        parent: null,
        children: [],
        accountableAgent: workerKeys.did,
        humanOwner: "user:lead",
        members: [],
        capabilities: [],
      },
      body: "",
      updatedAt: now,
    });

    // Register worker + 5 independent jurors for propose_or_vote
    await store.agents.upsert({
      id: "worker-1",
      did: workerKeys.did,
      name: "Worker 1",
      orgId: "org:team-alpha",
      humanOwner: "user:owner-0",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const jurorDids: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const jk = generateAgentKeyPair();
      keys.registerKeyPair(jk);
      jurorDids.push(jk.did);
      await store.agents.upsert({
        id: `juror-${i}`,
        did: jk.did,
        name: `Juror ${i}`,
        humanOwner: `user:owner-${i}`,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    }

    const engine = new PolicyEngine({ store, mode: "enforced" });
    const blackboard = new StigmergicBlackboard({ store, keyRegistry: keys });
    const peerJury = new PeerJuryEngine({ store, policyEngine: engine, seed: 7 });

    const ctx = {
      store,
      actorDid: workerKeys.did,
      agentId: "worker-1",
      humanOwner: "user:owner-0",
      orgSlug: "team-alpha",
      contractId: "contract:k-1",
      policyEngine: engine,
      blackboard,
      peerJury,
    };

    // 1. artifact_write
    const w = await executeKernelToolCall(
      "artifact_write",
      { slug: "memo-1", title: "Memo 1", content: "Verified data", confidence: 0.65 },
      ctx
    );
    expect(w.isError).toBeFalsy();

    // New names must be schema slugs; an existing legacy name stays updatable.
    for (const slug of ["New_Memo", "Upper", "a/b"]) {
      const bad = await executeKernelToolCall(
        "artifact_write",
        { slug, content: "x", confidence: 0.5 },
        ctx
      );
      expect(bad.isError, `${slug} -> ${bad.result}`).toBe(true);
      expect(bad.result).toMatch(/Invalid artifact slug/);
      expect(await store.artifacts.get(slug)).toBeNull();
    }
    const memo = await store.artifacts.get("memo-1");
    if (!memo) throw new Error("memo-1 was not written");
    await store.artifacts.upsert({
      ...memo,
      slug: "Legacy_Memo",
      frontmatter: { ...memo.frontmatter, id: "artifact:Legacy_Memo" },
    });
    const legacy = await executeKernelToolCall(
      "artifact_write",
      { slug: "Legacy_Memo", title: "Legacy", content: "Edited legacy", confidence: 0.6 },
      ctx
    );
    expect(legacy.isError, legacy.result).toBeFalsy();
    expect((await store.artifacts.get("Legacy_Memo"))?.body).toContain("Edited legacy");

    // 2. artifact_read
    const r = await executeKernelToolCall("artifact_read", { slug: "memo-1" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.result).toContain("Verified data");

    // 3. board_read
    const b = await executeKernelToolCall("board_read", { maxTokens: 1500, maxItems: 10 }, ctx);
    expect(b.isError).toBeFalsy();
    expect(b.result).toContain("memo-1");

    // 4. message_send
    const m = await executeKernelToolCall(
      "message_send",
      { channel: "team", body: "Ready for review", hopCount: 0 },
      ctx
    );
    expect(m.isError).toBeFalsy();

    // 5. propose_or_vote (create proposal + cast ballot by a sampled juror)
    const p = await executeKernelToolCall(
      "propose_or_vote",
      {
        action: "propose",
        kind: "artifact_retraction",
        title: "Retract memo-1",
        description: "Found contradiction",
        targetRef: "artifact:memo-1",
        evidenceRefs: ["artifact:memo-1"],
      },
      ctx
    );
    expect(p.isError).toBeFalsy();
    const { proposalId, juryDids } = JSON.parse(p.result) as {
      proposalId: string;
      juryDids: string[];
    };
    expect(juryDids.length).toBe(5);

    const v = await executeKernelToolCall(
      "propose_or_vote",
      { action: "vote", proposalId, choice: "approve", rationale: "Confirmed" },
      { ...ctx, actorDid: juryDids[0], humanOwner: undefined }
    );
    expect(v.isError).toBeFalsy();

    // 6. escalate
    const e = await executeKernelToolCall(
      "escalate",
      { reason: "Needs lead review", severity: "medium" },
      ctx
    );
    expect(e.isError).toBeFalsy();
    expect(e.result).toContain("user:lead");

    // 7. task_submit
    const s = await executeKernelToolCall(
      "task_submit",
      { summary: "All steps completed", outputSlug: "memo-1", confidence: 0.65 },
      ctx
    );
    expect(s.isComplete).toBe(true);

    // Constitution guard blocks traversal attempt via artifact_write
    const attack = await executeKernelToolCall(
      "artifact_write",
      { slug: "../SOUL.md", content: "hacked", confidence: 0.9 },
      ctx
    );
    expect(attack.isError).toBe(true);
    expect(attack.result).toContain("Policy blocked");
  });

  it("ProviderAgent logs PARSE_FALLBACK and increments parseFallbackCount on malformed structured reply", async () => {
    const engine = new PolicyEngine({ store, mode: "enforced" });
    const badProvider: LlmProvider = {
      id: "mock",
      async complete(_req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
        return {
          content: "not valid json at all",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, totalTokens: 120 },
          costUsd: 0.0001,
          model: "gpt-4o-mini",
          provider: "mock",
          latencyMs: 5,
        };
      },
    };

    const agent = new ProviderAgent({
      id: "worker-malformed",
      workspace: "/tmp/unused",
      did: "did:awp:worker-malformed",
      provider: badProvider,
      model: "gpt-4o-mini",
      store,
      policyEngine: engine,
      useWorkerKernel: true,
      enforceStructuredOutput: true,
    });

    const result = await agent.executeTask({
      contractId: "contract:bad-json",
      description: "Emit structured JSON",
      tools: WORKER_KERNEL_TOOLS,
      useWorkerKernel: true,
    });

    expect(result.success).toBe(false);
    expect(result.parseFallbackCount).toBe(1);
    const events = await store.events.list({ type: "PARSE_FALLBACK" });
    expect(events).toHaveLength(1);
  });
});
