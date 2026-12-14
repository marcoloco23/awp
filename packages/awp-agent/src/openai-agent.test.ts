import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringifyDocument } from "@agent-workspace/utils";

// ---------------------------------------------------------------------------
// Mock OpenAI SDK before importing the agent
// ---------------------------------------------------------------------------

const createMock = vi.fn();

vi.mock("openai", () => {
  return {
    default: class MockOpenAI {
      chat = { completions: { create: createMock } };
      constructor(_opts: { apiKey?: string } = {}) {}
    },
  };
});

import { AWP_VERSION, OGP_VERSION } from "@agent-workspace/core";
import { SqliteStore } from "@agent-workspace/store";
import { OpenAIAgent } from "./openai-agent.js";
import { PolicyEngine } from "./policy-engine.js";
import { AWP_TOOLS } from "./tools.js";

async function makeWorkspace(): Promise<string> {
  const dir = join(tmpdir(), `awp-oa-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(dir, ".awp"), { recursive: true });
  await writeFile(
    join(dir, ".awp", "workspace.json"),
    JSON.stringify({
      awp: "1.0.0",
      name: "t",
      id: "urn:awp:workspace:t",
      agent: { did: "did:awp:openai-agent", identityFile: "IDENTITY.md" },
    }),
  );
  await writeFile(
    join(dir, "IDENTITY.md"),
    stringifyDocument("\n# Bot\n", { awp: "1.0.0", type: "identity", name: "Bot", did: "did:awp:openai-agent" }),
  );
  return dir;
}

let ws: string;
beforeEach(async () => {
  ws = await makeWorkspace();
  createMock.mockReset();
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

describe("OpenAIAgent.executeTask", () => {
  it("uses bounded Luna tool calls and forwards the remaining task timeout", async () => {
    createMock.mockResolvedValueOnce({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Done" } }],
      usage: { prompt_tokens: 100, completion_tokens: 5 },
    });
    const result = await new OpenAIAgent("a", ws, undefined, "test-key").executeTask({
      contractId: "contract:test", description: "Finish", tools: AWP_TOOLS, timeout: 5000,
    });
    expect(result.success).toBe(true);
    expect(createMock.mock.calls[0][0]).toMatchObject({ model: "gpt-6-luna", reasoning_effort: "none", max_completion_tokens: 4096 });
    expect(createMock.mock.calls[0][1].timeout).toBeGreaterThan(0);
    expect(createMock.mock.calls[0][1].timeout).toBeLessThanOrEqual(5000);
  });

  it("completes when the model calls task_complete", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "calling task_complete",
            tool_calls: [
              {
                id: "tc1",
                type: "function",
                function: {
                  name: "task_complete",
                  arguments: JSON.stringify({ summary: "all done" }),
                },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    const agent = new OpenAIAgent("a", ws, "gpt-test", "sk-fake");
    const result = await agent.executeTask({
      contractId: "contract:test",
      description: "Do the thing",
      tools: AWP_TOOLS,
    });

    expect(result.success).toBe(true);
    expect(result.tokens.input).toBe(100);
    expect(result.tokens.output).toBe(50);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe("task_complete");
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("stops naturally on finish_reason=stop with no tool calls", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        { finish_reason: "stop", message: { role: "assistant", content: "fine without tools" } },
      ],
      usage: { prompt_tokens: 50, completion_tokens: 25 },
    });

    const agent = new OpenAIAgent("a", ws, "gpt-test", "sk-fake");
    const result = await agent.executeTask({
      contractId: "contract:t",
      description: "trivial",
      tools: AWP_TOOLS,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("fine without tools");
  });

  it("captures errors from the OpenAI client", async () => {
    createMock.mockRejectedValueOnce(new Error("OpenAI is down"));
    const agent = new OpenAIAgent("a", ws, "gpt-test", "sk-fake");
    const result = await agent.executeTask({
      contractId: "contract:t",
      description: "x",
      tools: AWP_TOOLS,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("OpenAI is down");
  });

  it("passes tools to the OpenAI API call", async () => {
    createMock.mockResolvedValueOnce({
      choices: [
        { finish_reason: "stop", message: { role: "assistant", content: "ok" } },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const agent = new OpenAIAgent("a", ws, "gpt-test", "sk-fake");
    await agent.executeTask({
      contractId: "contract:t",
      description: "x",
      tools: AWP_TOOLS,
    });
    const callArgs = createMock.mock.calls[0][0];
    expect(callArgs.model).toBe("gpt-test");
    expect(Array.isArray(callArgs.tools)).toBe(true);
    expect(callArgs.tools.length).toBeGreaterThan(0);
  });

  it("halts cleanly on BUDGET_EXCEEDED when PolicyEngine is attached", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      await store.orgs.upsert({
        slug: "team-budget",
        frontmatter: {
          awp: AWP_VERSION,
          ogp: OGP_VERSION,
          type: "organization",
          id: "org:team-budget",
          name: "Team Budget",
          kind: "team",
          mission: "Budget test",
          status: "active",
          created: "2026-01-01T00:00:00.000Z",
          parent: null,
          children: [],
          accountableAgent: "did:awp:openai-agent",
          humanOwner: "user:marc",
          members: [],
          capabilities: [],
          budget: { currency: "USD", allocation: { tokens: 100 }, consumption: {} },
        },
        body: "",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });

      const engine = new PolicyEngine({ store, mode: "enforced" });
      createMock.mockResolvedValueOnce({
        choices: [
          { finish_reason: "stop", message: { role: "assistant", content: "too expensive" } },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 50 },
      });

      const agent = new OpenAIAgent("a", ws, "gpt-test", "sk-fake", undefined, engine, "team-budget");
      const result = await agent.executeTask({
        contractId: "contract:budget",
        description: "Spend too many tokens",
        tools: AWP_TOOLS,
      });

      expect(result.success).toBe(false);
      expect(result.haltedReason).toContain("Budget exceeded");
      const events = await store.events.list({ type: "BUDGET_EXCEEDED" });
      expect(events).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it("pauses cleanly with pendingApprovalId on high-blast-radius tool call", async () => {
    const store = new SqliteStore({ path: ":memory:" });
    await store.initialize();
    try {
      const engine = new PolicyEngine({
        store,
        mode: "enforced",
        policy: {
          approvals: {
            highBlastRadiusTools: ["awp_artifact_write"],
          },
        },
      });

      createMock.mockResolvedValueOnce({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "tc-hitl",
                  type: "function",
                  function: {
                    name: "awp_artifact_write",
                    arguments: JSON.stringify({ slug: "prod-release", content: "ship it" }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 40, completion_tokens: 20 },
      });

      const agent = new OpenAIAgent("a", ws, "gpt-test", "sk-fake", undefined, engine);
      const result = await agent.executeTask({
        contractId: "contract:hitl",
        description: "Write production artifact",
        tools: AWP_TOOLS,
      });

      expect(result.success).toBe(false);
      expect(result.paused).toBe(true);
      expect(result.pendingApprovalId).toBeDefined();
      const approval = await store.approvals.get(result.pendingApprovalId!);
      expect(approval?.status).toBe("pending");
      expect(approval?.toolArgs).toEqual({ slug: "prod-release", content: "ship it" });
    } finally {
      await store.close();
    }
  });
});
