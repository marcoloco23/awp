# Changelog

All notable changes to the `@agent-workspace/*` packages. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions here are package versions; the format version in workspace files is separate ([Versioning](spec/awp-spec.md#13-versioning)).

## 0.12.0 — unreleased

### Added

- A shadow gate for Claude Code sessions: `awp gate init`, `install`, `uninstall`, `status`, `report`, `check` and `hook`. In the projects where it is installed, a `PreToolUse` hook sorts every tool call into a risky class (`push-merge-main`, `cloud-prod`, `spend-outward`) or none, asks the policy engine what it would decide, and records one `GATE_SHADOW_OBSERVED` event per risky call in a fleet workspace at `~/.awp/fleet` (`AWP_FLEET_DIR`). It never blocks, prints nothing and creates no approval request. Commands and tool inputs are not stored, only a redacted summary. See [docs/GATE.md](docs/GATE.md).
- Enforce mode for the gate, off by default. `awp gate mode <class> enforce` switches a class from recording to stopping: a call in it that the policy wants approved is denied with a message for the agent until a person approves it, and the approval is used up by one call. Needs an approver key (`awp gate key init`) and the synchronous hook (`awp gate install --enforce`). New commands: `awp gate mode`, `key`, `sign`, `approvals`, `approve` (`--scope once|session|repo`, `--minutes`), `deny`, `revoke`. Existing installs and every class stay in shadow until the owner changes a mode. See [docs/GATE.md](docs/GATE.md#enforce-mode).
- Approvals of the gate are signed. `awp gate approve` asks for a passphrase and signs a grant with an Ed25519 key that is stored encrypted (scrypt, AES-256-GCM); the hook accepts an approval only with a valid signature over the approval id, call digest, scope and validity period. A decision written into the store without one is ignored and reported. The fleet policy is signed the same way.
- A fourth gate class, `gate-tamper`, enforced whenever another class is: it denies calls that would approve a request, change a mode, or write to the fleet workspace, the built CLI or a Claude Code settings file from inside a session. It is pattern matching and has known gaps, listed in the threat model in docs/GATE.md.
- `awp gate report` adds a replay of the shadow observations under enforce: asks per class, how many a session or repo grant of 15 or 60 minutes would have covered, and an estimate of blocked time. `awp gate status` shows the mode per class, waiting requests, grants in force, fail-opens and the last tamper attempt.
- `@agent-workspace/utils/gate-digest` (`callDigest`, `canonicalCommand`), `@agent-workspace/utils/gate-tamper` (`classifyTamper`) and `@agent-workspace/utils/gate-approval` (approver key, grants, policy signature).
- `appendWorkspaceEvents` takes `{ repairTornTail: true }`: a last line of the event log that a crash cut off is moved to `events.jsonl.torn-<time>` and the append continues the chain, instead of refusing the log for good. Without the option nothing changes.
- `classifyToolCall`, `gatePolicyAction`, `redactText` and `DEFAULT_FLEET_POLICY` in `@agent-workspace/utils`, also importable as `@agent-workspace/utils/gate` without loading the rest of the package.
- `appendWorkspaceEvents` in `@agent-workspace/store`: appends to the event log of a Markdown workspace under the workspace lock without loading the workspace, at a cost that does not grow with the log.
- `@agent-workspace/agent/policy-engine` as an import path for the policy engine alone.
- A Gate section in the dashboard (`/gate`): how often the gate would have asked per day, activity by class and verdict, breakdowns by class, project, session and target with CSV and JSON export, a what-if panel for rules and grant lengths, the ledger's chain check and an approvals queue for enforce mode. It reads the fleet workspace (`AWP_FLEET_DIR`) and never writes the policy.
- The dashboard listens on 127.0.0.1: `awp dashboard` runs the production server (building it when needed; `--dev` for `next dev`), and `--host <addr>` binds elsewhere with a warning and `AWP_DASHBOARD_EXPOSED=1`. It answers only to a loopback `Host` or one in `AWP_DASHBOARD_ALLOWED_HOSTS`, takes approve and deny only as JSON from its own pages (same `Origin`), and refuses requests past their expiry.

## 0.11.0 — unreleased

### Upgrade notes

- Node.js 22.13 or later is required, because the store uses the built-in `node:sqlite` module. The packages on npm at 0.9.0 accepted Node.js 18.
- Upgrade all `@agent-workspace/*` packages together. They now depend on each other as `^0.11.0`, no longer on any version.
- Upgrade everything that writes to a workspace at the same time. Mixing 0.11 and older versions on one workspace is not safe: in a test with both, two processes sometimes held the lock at once. (#27)
- AWP stores a random machine id at `~/.config/awp/machine-id` (`$XDG_CONFIG_HOME/awp/machine-id`, or `%APPDATA%\awp\machine-id` on Windows) to recognise lock holders on the same machine. `AWP_MACHINE_ID_FILE` sets another path. Never share this file between containers or machines. (#27)
- `<lock>.queue/` and `<lock>.break` can appear next to a lock file. If the workspace is in git, add `*.queue/` and `*.break` to its ignore rules. (#27)
- If two OS users share a workspace, each treats the other's lock as coming from another machine and breaks it after 30 seconds, even if its process is still running. (#27)
- A command or tool call can now fail with `Cannot update <file>: …` when a file it has to write was edited, removed or created on disk in the meantime. Nothing is written; run it again. (#27)
- The default models of `@agent-workspace/agent` and `awp experiment` changed, which changes cost and behaviour: OpenAI from `gpt-4o-mini` to `gpt-6-luna`, Anthropic from `claude-sonnet-4-20250514` to `claude-3-5-haiku-latest`. Pass a model to keep the old one. (#10, #14)
- `@agent-workspace/agent` no longer exports `PRICING`, the price table per provider. Use `MODEL_PRICING`, which is keyed by model. (#10)
- The format version stays `0.4.0`. Existing workspace files need no migration.
- `awp init` no longer overwrites. In an existing workspace it adds what is missing and keeps every file that is there.
- `awp task create`, `awp project create` and `awp contract create` refuse a name that already exists, and a file that exists but cannot be read. `awp contract create` used to replace the contract.
- New names must match `^[a-z0-9][a-z0-9-]*$` in the MCP tools and agent tools too, not only in the CLI. Existing records with other names can still be read and updated. New sync remote names must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`.
- `awp validate` exits 1 when a workspace file cannot be loaded: broken YAML, missing required fields, a duplicate id, an unsafe name, a NUL byte or invalid UTF-8. It also checks `swarms/` now. Files without any frontmatter in a record directory only give a warning.
- A file with a NUL byte or invalid UTF-8 is refused: it is not loaded, and no command writes over it until it is fixed.
- `awp sync push-signals` needs an existing AWP workspace as its target.
- An approval allows one execution of the exact call. The same call needs a new approval afterwards.
- Only the designated approver or a member of the escalation path may decide an approval, never the requesting agent. Code that calls `decideApproval` must pass such a principal in `decisionBy`.
- Custom `SocietyStore` implementations must add `approvals.consume`. Without the optional `withWriteTransaction`, write sessions run in `withTransaction`, which has to prevent lost updates between processes itself. (#24, #27)

### Added

- `@agent-workspace/store`: one store interface for all workspace records, backed by SQLite, PostgreSQL or the Markdown workspace files, with a hash-chained event log. The CLI, MCP server, agent runtime and dashboard all use it; set `AWP_STORE_URL` to work on a live database. (#6)
- A governance policy schema and a policy engine that enforces budgets, message limits, spawn limits, protected files and human approval of irreversible actions. (#8)
- Shared blackboard channels, Ed25519-signed provenance for artifacts and messages, reporter integrity in reputation, and sampled peer juries for group decisions. (#9)
- An agent runtime for large fleets: a common provider interface for OpenAI, Anthropic and OpenAI-compatible endpoints, model routing by role, exact cost tracking, a rate-limited scheduler with resumable checkpoints, batch adapters, a replay cache and a simulator that makes no model calls. (#10)
- `awp run-experiment` runs a YAML experiment config without a UI and writes a manifest, results, events and traces. It comes with verifiable task suites, a red-team attack pack and a Dockerfile. (#11)
- The MCP server can run over Streamable HTTP and offer a reduced tool set per role (`worker`, `arbiter`, `accountable`, `admin`). (#11)
- OpenTelemetry traces for workflows, agents, tools and policy decisions, enabled by the `OTEL_*` environment variables. (#11)
- An approvals page in the dashboard, connected to the policy engine. (#11) Matching requests are grouped, and each decision still applies to one request. (#22) The dashboard is not published to npm: it, and `awp dashboard`, run from a repository checkout.
- Red-team runs against live models, with a required spend limit in USD that is checked before every call. (#13)
- A fleet observatory in the dashboard for following a fleet from team to single worker, over recorded or live studies. (#17, #18, #19)
- `aggregateEvidence` in `@agent-workspace/utils`: combines reports from several sources, counts relayed reports once, drops stale ones and abstains when evidence is weak or conflicting. (#20)
- An opt-in routing API that keeps an agent's proposal, binds a deterministic choice or waits for a person. (#21)
- Source weights that are learned from delayed, verified outcomes. (#22)
- Reproducible fleet studies with recorded data and audit scripts under `examples/experiments/`. (#14, #15, #16, #18, #19, #20, #21, #22)

### Changed

- Experiment checkpoints are stored per task and per cycle, so long runs no longer slow down with every completed task. (#12)
- Writing commands and tool calls on a Markdown workspace change only the files of the records they changed. Other files keep their content, including YAML comments. (#27)
- Processes that wait for the workspace lock get it in order of arrival, and a waiter that has died or stopped responding is passed. (#27)
- A manifesto controls the fleet size: a 100-worker run is no longer capped at 30 workers in enforced mode. (#14)
- The OpenAI and Anthropic SDKs were upgraded to version 7 and version 1. (#10)
- Atomic file writes no longer leave a backup copy by default. (#5)
- `awp init`, `awp identity generate` and the create commands say which files they kept or refused, in one line without a stack trace. (#23, #25)
- `awp validate`, `awp status` and the MCP status tool list files that could not be loaded, with path and reason. (#25, #26)
- A swarm without roles is valid. (#26)
- The dashboard records its decisions on behalf of the designated approver, marks them `decidedVia: "dashboard"` and shows requests it cannot decide. (#24)
- Published packages no longer contain compiled test files, and the MCP server no longer depends on `ajv` and `ajv-formats`, which it did not use.

### Fixed

- Experiment contracts are written to the agent they are assigned to, and accepting or completing one updates the real file. (#5)
- Frontmatter is parsed without a shared cache that could carry data from one file into another. (#5)
- Parallel writers in one process no longer enter the same file lock together. (#5)
- `awp init` in an existing workspace no longer resets the identity, soul, user and manifest files. `awp identity generate` never replaces a private key and restores the DID of an existing one. (#23)
- `awp task create` and `awp project create` no longer reset existing items. (#23)
- `awp task list`, `awp project show` and `awp status` no longer crash on malformed task ids. (#23)
- Approval decisions made in the dashboard are saved in workspaces without a database. (#24)
- A late decision can no longer overwrite an approval that is already decided or used, and parallel event writes on PostgreSQL no longer fail. (#24)
- On a case-insensitive filesystem, a new record no longer replaces one whose name differs only in case. (#25)
- A file that cannot be read is no longer treated as missing and overwritten by the next write, agent document write or sync pull. (#26)
- Frontmatter after a byte order mark or blank lines is recognised, and text between two rules that is not a YAML mapping is kept as text. (#26)
- CLI commands that change a Markdown workspace load, check and save under one lock, so parallel `awp` processes no longer overwrite each other's changes silently. (#28)
- With `AWP_STORE_URL`, a write session, including what it reads first, is one database transaction. Parallel writers no longer lose each other's updates, and a failed session leaves nothing behind. (#27)
- Edits made on disk while a command runs are much safer: files the command does not change are left alone, and a conflict in a file it has to write is reported as an error. Only an edit in the milliseconds between that check and the write, or to a document outside the root files and `memory/` before the command first uses it, can still be overwritten. (#27)
- The lock of a running process on the same machine is no longer broken because of its age, and several processes can no longer take over the same abandoned lock. (#27)
- `awp sync` takes the workspace lock for each write, so it no longer writes while another command or tool call holds the lock. (#27)
- Opening a SQLite store while another process writes no longer fails right away with `database is locked`. (#27)
- A contract is evaluated once, even when several processes try at the same time. (#28)

### Security

- Slugs, ids and remote names can no longer point outside their folder. Before, MCP tools, agent tools and sync could write files outside the workspace or replace `IDENTITY.md`. (#25)
- An approval can no longer be reused, and an agent can no longer approve its own request. (#24)
- `.awp/private-key.pem` is created with mode 0600, and the mode of an existing key is corrected when `awp identity generate` runs. (#23)
- Agent document tools can no longer write under `.awp/` or `.git/`. (#26)

## 0.10.0

Version set on 2026-02-01. Only `@agent-workspace/sync` was published to npm as 0.10.0; the other packages stayed at 0.9.0.

- Added statistical comparison of experiments (Welch's t-test, Mann-Whitney U) and detection of artifact spam, self-promotion and coalition capture.
- Added MCP tools to pull and push reputation signals, and a dashboard page for sync remotes and conflicts.
- Added the Organization Protocol (OGP): nested organizations with an accountable agent, capabilities, budgets and escalation paths, in the CLI, the MCP server and the dashboard. (#3)
