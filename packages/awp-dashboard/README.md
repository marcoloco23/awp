# @agent-workspace/dashboard

Monitor agent workspaces, replay fleet experiments and review live requests. This dashboard can write decisions. Run it in a trusted environment. The local operator label is not authenticated reviewer identity.

## Human oversight

Open `/approvals` to compare matching requests from different actors. The queue groups identical serialized arguments, tool, capability, organization, approver, escalation path, reason and expiry. Irreversible actions always appear separately. Inspect the full arguments and actor before deciding. Each decision writes one request ID through the policy engine.

The dashboard has no login. It decides **on behalf of** the request's designated approver, or of the first escalation step when the approver is the requesting agent, and it cannot tell who clicked. Each such decision is stored and logged with `decidedVia: "dashboard"`. The policy engine rejects a decision from anyone outside the approver and escalation path, and from the requesting agent; a request routed only to its requester is shown as not decidable. `POST /api/approvals` trusts a `decisionBy` it is sent, so keep the dashboard in a trusted environment.

An approval authorizes one execution of the exact call and is then marked `consumed`.

## Gate approvals

`/gate/approvals` is the queue of the gate's approval requests (see [docs/GATE.md](../../docs/GATE.md#the-approvals-queue)). For a fleet without an approver key it works like the Human oversight page and stays empty. Once anything shows that the fleet was set up to sign (an approver or trusted key file, a policy signature, a policy that enforces a class or cannot be read, a key pin in the event log), every decision is signed by the gate's own backend (`decideGateApproval` and `revokeGateGrant` from `@agent-workspace/cli/gate-enforce`, the functions `awp gate approve`, `deny` and `revoke` use):

- Each request shows the whole redacted call, the classified part, how many other commands the line runs, class, kind, target, repository, branch, push destination, session, how long it waited, its expiry and digest. A line that runs more than the classified part needs a second, deliberate action ("I have read the whole line") before it can be approved; the server refuses it otherwise.
- Approve once, for the session or for the repository (1 to 1440 minutes); deny with a reason (it holds for the policy's `deniedTtlMinutes`, also against grants); approve a denied request once; revoke an approval that has not run and any session or repository grant.
- **Every one of these needs the approver's passphrase**, typed in the confirmation and sent in the body of that one POST (`/api/gate/approvals`, `/api/gate/revoke`). The server unlocks the key with it for that decision and keeps it nowhere: no cookie, storage, URL, log, event, error message or file, and it is never echoed. Without the right passphrase nothing is written or signed, so a process that posts to the local server changes nothing. After a wrong one the next try waits 1 s, doubling to 30 s (429 with `Retry-After` before then), about two guesses a minute. That also means **any local process can keep the dashboard from deciding for as long as it keeps sending wrong passphrases**: the page then shows how many were sent since when; use `awp gate approve` in a terminal. The count is forgotten on a right passphrase and when the server restarts, not with time. Without a usable approver key file the routes answer 409 with what is missing and write nothing.
- The page comes over plain http from a local port: type the passphrase only into the address `awp dashboard` printed. Another program of your user could serve a look-alike page on another port; use the CLI when in doubt.
- The grants' uses are read from the event log on from where the last poll stopped: a poll costs about 5 ms with 200,000 gate events (reading the whole log took about 500 ms).
- Requests waiting longer than `AWP_DASHBOARD_WAIT_ALERT_MINUTES` (default 10) are marked, and the page title starts with the number of waiting requests. The dashboard sends no notification itself; that is the policy's signed `notify.command`.
- `POST /api/approvals` (the Human oversight page) refuses requests of such a gate with 409: a decision there would carry no signature, and the gate ignores those.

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
- When the gate signs its approvals, its deciding routes also refuse (403, with the reason) on a server bound to a network address (`AWP_DASHBOARD_EXPOSED=1`) or reached under a name that is not loopback: the passphrase would cross the network in clear text over http. Set `AWP_DASHBOARD_REMOTE_PASSPHRASE=1` only behind TLS or a tunnel you trust.
- The checks run in `src/middleware.ts` for every page and route and again in each route that changes state, all through `src/lib/request-guard.ts`. The client's socket address is not checked: Next does not expose it to route handlers or middleware.

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `AWP_STORE_URL` | Live approval store connection (SQLite or PostgreSQL) | Workspace files |
| `AWP_WORKSPACE` | Path to the AWP workspace to display | Current directory |
| `AWP_FLEET_DIR` | Fleet workspace the Gate section reads | `~/.awp/fleet` |
| `AWP_DASHBOARD_ALLOWED_HOSTS` | Host names besides localhost the dashboard answers to, comma separated (`name` or `name:port`, exact, no wildcards) | none |
| `AWP_DASHBOARD_EXPOSED` | `1` when the server listens on a network address: changes then need the dashboard's own Origin, and the gate's signed decisions are refused | set by `awp dashboard --host` |
| `AWP_DASHBOARD_REMOTE_PASSPHRASE` | `1` to take the gate's signed decisions (with the passphrase) over a non-loopback connection, behind TLS or a trusted tunnel | off |
| `AWP_DASHBOARD_WAIT_ALERT_MINUTES` | Minutes after which a waiting gate request is marked | `10` |

## Pages

| Route | Description |
|-------|-------------|
| `/` | Overview dashboard with identity, projects, tasks |
| `/gate` | What the gate saw, its health and the ledger's integrity; also `/gate/breakdowns`, `/gate/what-if`, `/gate/approvals` (signed decisions once the fleet has an approver key) |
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
