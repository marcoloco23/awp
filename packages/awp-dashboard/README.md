# @agent-workspace/dashboard

Monitor agent workspaces, replay fleet experiments and review live requests. This dashboard can write decisions. Run it in a trusted environment. The local operator label is not authenticated reviewer identity.

## Human oversight

Open `/approvals` to compare matching requests from different actors. The queue groups identical serialized arguments, tool, capability, organization, approver, escalation path, reason and expiry. Irreversible actions always appear separately. Inspect the full arguments and actor before deciding. Each decision writes one request ID through the policy engine.

The dashboard has no login. It decides **on behalf of** the request's designated approver, or of the first escalation step when the approver is the requesting agent, and it cannot tell who clicked. Each such decision is stored and logged with `decidedVia: "dashboard"`. The policy engine rejects a decision from anyone outside the approver and escalation path, and from the requesting agent; a request routed only to its requester is shown as not decidable. `POST /api/approvals` trusts a `decisionBy` it is sent, so keep the dashboard in a trusted environment.

An approval authorizes one execution of the exact call and is then marked `consumed`.

Open `/observatory?view=weights` for the [source reliability study](../../examples/experiments/learning.md). The observatory only reads snapshots. Its isolated study queue is separate from the active workspace.

## Features

- **Overview** — Agent identity, health warnings, workspace metrics, active tasks
- **Projects** — Project list with progress bars, detail pages with task views
- **Reputation** — Agent roster with score gauges, profile pages with radar charts
- **Artifacts** — Knowledge browser with confidence bars, detail with provenance timelines
- **Contracts** — Delegation contracts with evaluation scores
- **Memory** — Daily log timeline with long-term memory
- **Experiments** — Society experiment viewer with cycle metrics and agent comparisons

## Usage

```bash
# Set the workspace path
export AWP_WORKSPACE=/path/to/your/workspace

# Run the dashboard
npm run dev --workspace=packages/awp-dashboard
# or, from a workspace, the production server: awp dashboard

# Opens at http://127.0.0.1:3000
```

### Access

The dashboard approves and denies requests, so it is for this machine only:

- `awp dashboard` runs the production server (`next start`, building first when there is no build or the sources are newer) on `127.0.0.1`; `awp dashboard --dev` runs `next dev` instead. `npm run dev` / `npm run start` also listen on `127.0.0.1`.
- `awp dashboard --host <addr>` binds elsewhere, sets `AWP_DASHBOARD_EXPOSED=1` and prints a warning. The Host and Origin checks below are not authentication: anyone who can reach that address can read the ledger and decide approvals. If you start Next yourself on a network address, set `AWP_DASHBOARD_EXPOSED=1` too.
- Every request must carry a `Host` of `localhost`, `127.x.x.x` or `[::1]` (any port), or a name listed in `AWP_DASHBOARD_ALLOWED_HOSTS`. Others get 403, which stops DNS rebinding. The list takes exact names, `name` or `name:port`; there are no wildcards.
- A change (POST, PUT, PATCH, DELETE) is taken only from the dashboard's own pages: its `Origin` must match the `Host`, or, without an `Origin`, `Sec-Fetch-Site` must be `same-origin`. A request with neither header, such as curl, is taken only on a loopback `Host`, and never with `AWP_DASHBOARD_EXPOSED=1`. The body must be `application/json` (415 otherwise), so a form on another site cannot post one.
- The checks run in `src/middleware.ts` for every page and route and again in each route that changes state, all through `src/lib/request-guard.ts`. The client's socket address is not checked: Next does not expose it to route handlers or middleware.

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `AWP_STORE_URL` | Live approval store connection (SQLite or PostgreSQL) | Workspace files |
| `AWP_WORKSPACE` | Path to the AWP workspace to display | Current directory |
| `AWP_FLEET_DIR` | Fleet workspace the Gate section reads | `~/.awp/fleet` |
| `AWP_DASHBOARD_ALLOWED_HOSTS` | Host names besides localhost the dashboard answers to, comma separated (`name` or `name:port`, exact, no wildcards) | none |
| `AWP_DASHBOARD_EXPOSED` | `1` when the server listens on a network address: changes then need the dashboard's own Origin | set by `awp dashboard --host` |

## Pages

| Route | Description |
|-------|-------------|
| `/` | Overview dashboard with identity, projects, tasks |
| `/gate` | What the shadow gate saw, its health and the ledger's integrity; also `/gate/breakdowns`, `/gate/what-if`, `/gate/approvals` |
| `/projects` | Project list |
| `/projects/[slug]` | Project detail with tasks |
| `/reputation` | Agent reputation list |
| `/reputation/[slug]` | Agent profile with radar chart |
| `/artifacts` | Knowledge artifact list |
| `/artifacts/[slug]` | Artifact detail with provenance |
| `/contracts` | Delegation contract list |
| `/memory` | Memory log viewer |
| `/experiments` | Society experiment list |
| `/experiments/[societyId]` | Society detail |
| `/experiments/[societyId]/[experimentId]` | Experiment results |

## Development

```bash
# Install dependencies
npm install

# Run in development mode
npm run dev --workspace=packages/awp-dashboard

# Build for production
npm run build --workspace=packages/awp-dashboard

# Run tests
npm test --workspace=packages/awp-dashboard
```

## Tech Stack

- **Next.js 15** — App Router
- **React 19** — UI
- **Recharts** — Charts and visualizations
- **Framer Motion** — Animations
- **Vitest** — Testing

## Note

This package is private and not published to npm. It's designed to be run locally within the AWP monorepo.
