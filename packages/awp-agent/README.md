# @agent-workspace/agent

Agent runtime for AWP experiments — a framework-agnostic adapter pattern with OpenAI and Anthropic implementations.

## Overview

This package provides the agent runtime infrastructure for running AWP experiments. It uses an adapter pattern that allows different LLM backends (OpenAI, Anthropic, or custom) to be swapped while maintaining the same experiment orchestration logic.

## Quick Start

```bash
# Install
npm install @agent-workspace/agent

# Set API key
export OPENAI_API_KEY=sk-xxx
# Or for Anthropic:
export ANTHROPIC_API_KEY=sk-ant-xxx
```

```typescript
import { 
  OpenAIAgent, 
  AnthropicAgent,
  ExperimentOrchestrator, 
  SocietyManager,
  MetricsCollector,
  parseManifesto 
} from '@agent-workspace/agent';

// Parse manifesto
const manifesto = await parseManifesto('./MANIFESTO.md');

// Create society
const manager = new SocietyManager('./societies');
const society = await manager.createSociety('test-001', manifesto.id, 3);

// Create agents
const agents = society.agents.map((workspace, i) => 
  new OpenAIAgent(`agent-${i + 1}`, workspace, 'gpt-6-luna')
);

// Initialize agents
for (const agent of agents) {
  await agent.getIdentity();
}

// Run experiment
const metrics = new MetricsCollector();
const orchestrator = new ExperimentOrchestrator(manifesto, agents, metrics, society);
const results = await orchestrator.runExperiment(5); // 5 cycles

console.log(`Success rate: ${(results.aggregateMetrics.overallSuccessRate * 100).toFixed(1)}%`);
```

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Experiment Orchestrator                   │
│         (creates contracts, runs cycles, collects metrics)  │
└─────────────────────────┬───────────────────────────────────┘
                          │
          ┌───────────────┼───────────────┐
          ▼               ▼               ▼
    ┌───────────┐   ┌───────────┐   ┌───────────┐
    │  OpenAI   │   │ Anthropic │   │  Custom   │
    │   Agent   │   │   Agent   │   │  (yours)  │
    └─────┬─────┘   └─────┬─────┘   └─────┬─────┘
          │               │               │
          └───────────────┼───────────────┘
                          ▼
                ┌───────────────────┐
                │   AWP Tools       │
                │   (7 operations)  │
                └───────────────────┘
```

## Agent Implementations

### OpenAIAgent

Uses OpenAI's function calling with models like `gpt-6-luna`, `gpt-6.3-astra`, etc.

```typescript
import { OpenAIAgent } from '@agent-workspace/agent';

const agent = new OpenAIAgent(
  'agent-01',           // id
  './workspace',        // workspace path
  'gpt-6-luna',        // model (optional)
  process.env.OPENAI_API_KEY // apiKey (optional)
);
```

### AnthropicAgent

Uses Anthropic's tool_use with models like `claude-sonnet-4-20250514`, `claude-3-haiku`, etc.

```typescript
import { AnthropicAgent } from '@agent-workspace/agent';

const agent = new AnthropicAgent(
  'agent-01',           // id
  './workspace',        // workspace path
  'claude-sonnet-4-20250514', // model (optional)
  process.env.ANTHROPIC_API_KEY // apiKey (optional)
);
```

### Custom Agents

Implement the `AgentAdapter` interface or extend `BaseAgent`:

```typescript
import { BaseAgent, AgentTask, TaskResult } from '@agent-workspace/agent';

class MyCustomAgent extends BaseAgent {
  async executeTask(task: AgentTask): Promise<TaskResult> {
    const systemPrompt = await this.buildSystemPrompt(task);
    // ... your LLM integration
  }
}
```

See [AGENT_ADAPTER.md](./AGENT_ADAPTER.md) for full documentation.

## Core Interfaces

### AgentAdapter

```typescript
interface AgentAdapter {
  readonly id: string;
  readonly workspace: string;
  readonly did: string;
  
  executeTask(task: AgentTask): Promise<TaskResult>;
  getReputation(): Promise<AgentReputation>;
  getIdentity(): Promise<{ name: string; did: string; role?: string }>;
}
```

### AgentTask

```typescript
interface AgentTask {
  contractId: string;
  description: string;
  tools: ToolDefinition[];
  timeout?: number;
  outputFormat?: string;
  outputSlug?: string;
}
```

### TaskResult

```typescript
interface TaskResult {
  success: boolean;
  output?: string;
  toolCalls: ToolCall[];
  tokens: { input: number; output: number };
  durationMs: number;
  error?: string;
  rawResponse?: string;
}
```

## Available Tools

Agents have access to 7 AWP operations:

| Tool | Description |
|------|-------------|
| `awp_artifact_read` | Read a knowledge artifact |
| `awp_artifact_write` | Write/update an artifact |
| `awp_artifact_list` | List all artifacts |
| `awp_contract_accept` | Accept a delegation contract |
| `awp_contract_complete` | Mark contract complete |
| `awp_reputation_query` | Query agent reputation |
| `task_complete` | Signal task completion |

### Where document writes may land

`executeToolCall` also runs the document write tools a host may expose (`awp_document_write`, `awp_workspace_write`, `awp_identity_write`, `awp_soul_write`, `awp_heartbeat_write`, `awp_policy_write`). Their path must be relative and stay inside the workspace once symbolic links are resolved; it may not name a dotfile or dot-directory at any depth (`.env`, `.git/`, `.github/`, `.awp/`, `.claude/`), contain a control character or start with a drive letter, and the file itself may not be a symbolic link. The write lands at the resolved path. Record folders such as `artifacts/` that are symbolic links leading outside the workspace are refused for every record tool.

For worker agents (any caller that is not the human owner), the constitution files are read-only as well: `IDENTITY.md`, `SOUL.md`, `HEARTBEAT.md`, `AGENTS.md`, `POLICY.md`, `MANIFESTO.md`, `manifesto.json`, `*.policy.md`, `*.policy.json`, and everything under `schedules/` and `organizations/`, checked on the path as given and on the resolved path.

Known limit: other files that instruct agents or tools stay writable by workers, for example `TOOLS.md`, `USER.md`, `CLAUDE.md`, `README.md` or a `package.json` (written as a Markdown document with frontmatter). A host that lets other agents or programs act on such files must not expose the document write tools to workers, or must add the files to the policy's immutable list.

## CLI Integration

The `awp` CLI provides experiment commands:

```bash
# Create a society
awp experiment society create --manifesto MANIFESTO.md --agents 3

# Run experiment with OpenAI (default)
awp experiment run -s <society-id> -c 5 -m MANIFESTO.md

# Run with Anthropic
awp experiment run -s <society-id> -c 5 -m MANIFESTO.md --provider anthropic

# List societies
awp experiment list

# Show results
awp experiment show <society-id>
```

## Environment Variables

| Variable | Description | Required For |
|----------|-------------|--------------|
| `OPENAI_API_KEY` | OpenAI API key | OpenAIAgent |
| `ANTHROPIC_API_KEY` | Anthropic API key | AnthropicAgent |

## Exports

```typescript
// Types
export * from './types';

// Base class
export { BaseAgent, MAX_ITERATIONS, DEFAULT_TIMEOUT_MS } from './base-agent';

// Agent implementations
export { OpenAIAgent } from './openai-agent';
export { AnthropicAgent } from './anthropic-agent';

// Tools
export { AWP_TOOLS, executeToolCall } from './tools';

// Orchestration
export { ExperimentOrchestrator } from './orchestrator';
export { MetricsCollector } from './metrics';
export { SocietyManager, parseManifesto } from './society';
```

## License

Apache-2.0

## Adaptive authority

Use `evaluateAuthority` before dispatching a categorical action. The caller supplies authenticated observations, a permitted action vocabulary, policy and weights. Keep these inputs outside model control. `now`, observation time and arrival time use integer rounds.

```ts
import { evaluateAuthority, PolicyEngine } from "@agent-workspace/agent";

// store is an initialized SocietyStore.
const engine = new PolicyEngine({ store, mode: "enforced" });
const input = {
  proposal: "track",
  policy: "adaptive" as const,
  weights: { carrier: 4, scanner: 3, dispatch: 2 },
  now: 5,
  reports: [
    { origin: "carrier", value: "rebook", observed: 5, arrived: 5 },
    { origin: "scanner", value: "rebook", observed: 5, arrived: 5 },
    { origin: "dispatch", value: "rebook", observed: 4, arrived: 5 },
  ],
};
const request = {
  actorDid: "did:awp:worker",
  toolName: "shipment.classify",
  toolArgs: { shipmentId: "demo-42", revision: 5 },
};
const decision = await evaluateAuthority(engine, input, ["track", "rebook"], request);
// With no additional gates, evidence selects "rebook".
```

The function binds the selected value to `toolArgs.action` and runs the existing action approval checks. It does not execute the tool. A null action means stop. If pending, persist the approval ID. After an authorized human decides through the normal approval workflow, retry with the same request and approval ID. A changed action, actor or argument cannot use that approval. A denied or expired request stays blocked. Use a unique case revision to distinguish requests. All other capability, budget and execution checks remain the host's responsibility.

`requireHuman: true` on the input sends the original proposal to review. `routeAuthority` alone is a pure selection function for analysis and has no approval or execution authority. See the [experiment protocol](../../examples/experiments/authority.md) for rule thresholds and tradeoffs.
