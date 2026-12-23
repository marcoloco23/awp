# AWP · Agent Workspace Protocol

AWP helps teams decide **when agents can act, when evidence should override a proposal, and when a person needs to intervene**. It combines a versioned workspace, a policy engine, an auditable decision store and a dashboard for following fleets over time.

[Get started](docs/QUICKSTART.md) · [Documentation](docs/README.md) · [Protocol](spec/awp-spec.md) · [Research](examples/experiments/learning.md)

## Explore 100 agents locally

Use Node.js 22.13 or later and npm from the repository root. The recorded experiments run without an API key.

```sh
npm ci
npm run build
npm run start -w packages/awp-dashboard -- --hostname 127.0.0.1
```

[Open the fleet observatory](http://127.0.0.1:3000/observatory?view=weights&seed=101&cycle=10&id=20). In round 10, previously dependable sources become unreliable. Compare errors and review demand before and after the change. Select a source weight to inspect a round, then follow a worker’s peer links to trace its decision.

![Source reliability and review workload in the AWP observatory](docs/observatory/learning1440dark.png)

The experiment uses real Luna responses on simulated tasks. AWP updates source weights from delayed, verified outcomes. The [study report](examples/experiments/learning.md) separates wrong automated actions, pending decisions and repeated review context. It includes the data and replay commands.

## Govern a workspace

| Goal | Start here |
| --- | --- |
| Define roles and coordinate work | [Workspace setup](docs/QUICKSTART.md), [projects](spec/cdp/cdp-spec.md) and [delegation](spec/rdp/rdp-spec.md) |
| Integrate a runtime | [Harness guide](docs/HARNESS.md) and [authority routing](packages/awp-agent/README.md#adaptive-authority) |
| Reconcile reports from independent sources | [Evidence aggregation](packages/awp-utils/README.md#deterministic-evidence) and [source reliability](packages/awp-utils/README.md#learning-source-reliability) |
| Review matching requests together | [Dashboard configuration](packages/awp-dashboard/README.md#human-oversight) and [live approvals](http://127.0.0.1:3000/approvals) |

The approvals page writes to the configured store. Each decision applies to one request. Keep the dashboard in a trusted environment. The observatory reads local study snapshots and archives separately from the live approval queue.

## Verify changes

```sh
npm run typecheck
npm run lint
npm test
npm test -w packages/awp-dashboard
node examples/experiments/audit-authority.mjs examples/experiments/learning.json
```

Explore the [research index](docs/README.md#fleet-research) for peer influence, recovery and adaptive governance experiments. Running new model studies incurs API charges.

## License

Copyright AWP contributors. Licensed under the [Apache License 2.0](LICENSE).
