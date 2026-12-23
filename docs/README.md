# AWP documentation

## Start here

- [Workspace setup](QUICKSTART.md) covers the CLI, validation and dashboard.
- [Harness integration](HARNESS.md) explains how a runtime uses workspace state.
- [Gate](GATE.md) records what the policy engine would decide for the tool calls of Claude Code sessions, and can stop a risky call until a person approves it.
- [Evidence aggregation](../packages/awp-utils/README.md#deterministic-evidence) covers source identity, clocks and abstention.

## Fleet research

| Question | Study |
|---|---|
| When does peer pressure override private evidence? | [Peer learning](../examples/experiments/peer-learning.md) |
| Do repeated checks improve outcomes? | [Adaptive governance](../examples/experiments/fleet.md) |
| How quickly do teams recover from a change? | [Recovery and shared sources](../examples/experiments/recovery.md) |
| How do delayed and unreliable reports affect decisions? | [Operations](../examples/experiments/operations.md) |
| Which decisions need human approval? | [Adaptive authority](../examples/experiments/authority.md) |
| Can learning reduce human workload safely? | [Reliability and grouped review](../examples/experiments/learning.md) |

Use the [governance manifesto](MANIFESTO.md) and [alternative templates](../templates/manifestos/) to configure society experiments.

## Packages

| Component | Responsibility |
|---|---|
| [Core](../packages/awp-core/) and [utilities](../packages/awp-utils/) | Types, validation, provenance and evidence |
| [Agent](../packages/awp-agent/) | Worker runtime, policy enforcement and experiments |
| [Store](../packages/awp-store/) and [sync](../packages/awp-sync/) | Persistence and workspace synchronization |
| [CLI](../packages/awp-cli/) and [MCP server](../packages/awp-mcp-server/) | Human and tool access |
| [Dashboard](../packages/awp-dashboard/) | Oversight, approvals and the fleet observatory |

## Specifications

[Workspace](../spec/awp-spec.md) · [Knowledge](../spec/smp/smp-spec.md) · [Delegation](../spec/rdp/rdp-spec.md) · [Coordination](../spec/cdp/cdp-spec.md) · [Governance](../spec/ogp/ogp-spec.md) · [Experiments](../spec/experiment/experiment-spec.md)
