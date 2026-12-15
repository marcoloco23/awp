# AWP · Agent Workspace Protocol

AWP helps people coordinate agent fleets and investigate their decisions. A workspace records who can act, what evidence they used, and which work needs human approval. The dashboard lets you follow a fleet over time and inspect individual decisions.

[Quick start](docs/QUICKSTART.md) · [Protocol](spec/awp-spec.md) · [Governance](spec/ogp/ogp-spec.md) · [Study results](examples/experiments/operations.md)

## Explore a fleet locally

Use Node.js 22 and npm from the repository root. The recorded studies require no API key.

```sh
npm ci
npm run build
npm run start -w packages/awp-dashboard
```

Open the [evidence study](http://localhost:3000/observatory?view=evidence&seed=81&cycle=4&id=30). Select a round to compare ten workers with AWP’s recommendation. Follow a peer link to inspect the earlier decision the worker saw.

![Checkout incident review in the AWP observatory](docs/observatory/evidence1440dark.png)

The studies use real model responses to simulated tasks. The observatory can follow a local study runner or replay its archived results. The dashboard does not automatically collect events from unrelated agents.

## Govern a workspace

- **Define responsibilities.** Store identities, constraints and approval rules in versioned files. [Create a workspace](docs/QUICKSTART.md).
- **Coordinate work.** Assign tasks, track dependencies and delegate through [contracts](spec/rdp/rdp-spec.md) and [projects](spec/cdp/cdp-spec.md).
- **Check evidence.** Count each original source once, filter late reports and abstain on conflicting evidence. [Use the aggregation API](packages/awp-utils/README.md#deterministic-evidence).
- **Inspect outcomes.** Compare [peer influence](examples/experiments/peer-learning.md), [adaptive checks](examples/experiments/fleet.md), [recovery after a change](examples/experiments/recovery.md) and [repeated operational changes](examples/experiments/operations.md).

## Develop

```sh
npm run typecheck
npm run lint
npm test
npm test -w packages/awp-dashboard
node examples/experiments/audit-operations.mjs
```

See the [documentation index](docs/README.md) for packages, specifications and live experiments. Running live studies uses paid model calls.

Licensed under Apache-2.0.
