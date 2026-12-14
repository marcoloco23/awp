import { mkdir, writeFile } from "node:fs/promises";
import * as agent from "@agent-workspace/agent";
import { SqliteStore, StigmergicBlackboard } from "@agent-workspace/store";
import { AgentKeyRegistry, generateAgentKeyPair } from "@agent-workspace/utils";
const count = Number(process.argv[2] ?? 2);
const cycles = Number(process.argv[3] ?? 1);
const out = process.argv[4];
if (
  !out ||
  ![count, cycles].every((n) => Number.isSafeInteger(n) && n > 0) ||
  !process.env.OPENAI_API_KEY
) {
  throw new Error("Set OPENAI_API_KEY and supply agent count, cycles and a new output directory");
}
await mkdir(out);
const capped = new agent.SpendCappedLlmProvider(new agent.OpenAIProvider(), {
  maxSpendUsd: 2,
  defaultMaxTokens: 1024,
});
for (const mode of ["advisory", "enforced"]) {
  const store = new SqliteStore({ path: `${out}/${mode}.sqlite` });
  await store.initialize();
  try {
    const manifesto = {
      id: "fleet-validation",
      name: "Fleet validation",
      version: "1.0.0",
      values: { reliability: 1 },
      fitness: { reliability: 1 },
      purity: { reliability: 0.5, "epistemic-hygiene": 0.3, coordination: 0.2 },
      constraints: {
        maxAgents: count,
        maxConcurrentTasks: 4,
        maxContractsPerAgent: 2,
        taskBudgetPerCycle: count,
        trustBudget: count * 2,
      },
      governance: { humanApprovalRequired: [], escalationThreshold: 0.3, vetoPower: false },
      lifecycle: { birthRequires: [], deathTriggers: [] },
      antiPatterns: [],
      successCriteria: [],
    };
    const engine = new agent.PolicyEngine({ store, manifesto, mode });
    const keys = new AgentKeyRegistry();
    const board = new StigmergicBlackboard({ store, keyRegistry: keys });
    const agents = [];
    for (let i = 0; i < count; i++) {
      const key = generateAgentKeyPair();
      keys.registerKeyPair(key);
      agents.push(
        new agent.ProviderAgent({
          id: `worker-${i}`,
          did: key.did,
          workspace: `${out}/${mode}/worker-${i}`,
          provider: capped,
          model: "gpt-6-luna",
          store,
          policyEngine: engine,
          blackboard: board,
          manifesto,
          maxIterations: 6,
          temperature: 0,
          useWorkerKernel: true,
          cellId: "fleet-workers",
          roleSchema:
            "Solve your assigned task. Read the shared board for relevant evidence; verify it independently. Write the deliverable as an artifact, then call task_submit with its outputSlug. Do not invent observations.",
        })
      );
    }
    const society = {
      id: `fleet-${mode}`,
      manifestoId: manifesto.id,
      path: `${out}/${mode}`,
      createdAt: new Date().toISOString(),
      status: "active",
      agents: agents.map((a) => a.workspace),
      currentCycle: 0,
      seed: 42,
    };
    const orchestrator = new agent.ExperimentOrchestrator(
      manifesto,
      agents,
      new agent.MetricsCollector(),
      society,
      42,
      engine,
      {
        store,
        blackboard: board,
        useWorkerKernel: true,
        storeOnly: true,
        quiet: true,
        experimentId: `fleet-${mode}`,
      }
    );
    const result = await orchestrator.runExperiment(cycles);
    const events = await store.events.list();
    const artifacts = await store.artifacts.list();
    const payload = {
      result,
      chain: await store.events.verifyChain(),
      scheduler: orchestrator.getLastSchedulerStats(),
      artifacts: artifacts.length,
      eventTypes: events.reduce((a, e) => ((a[e.type] = (a[e.type] ?? 0) + 1), a), {}),
      spend: capped.getSummary(),
    };
    await writeFile(`${out}/${mode}.json`, JSON.stringify(payload, null, 2));
    console.log(
      JSON.stringify({
        mode,
        metrics: result.aggregateMetrics,
        artifacts: artifacts.length,
        spend: capped.getSummary(),
      })
    );
  } finally {
    await store.close();
  }
}
