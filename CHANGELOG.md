# Changelog

All notable changes to the `@agent-workspace/*` packages. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions here are package versions; the format version in workspace files is separate ([Versioning](spec/awp-spec.md#13-versioning)).

## 0.12.0 — unreleased

### Upgrade notes

- `awp --version` prints the package version, then the format version: `0.12.0 (format 0.4.0)`. The first word stays a plain version. The MCP server's `serverInfo.version` and the `version` of `GET /health` are the package version too; `/health` names the format version in `formatVersion`. Before, all three said `0.4.0`. `AWP_VERSION` is still the format version.
- New slugs are at most 100 characters (`MAX_SLUG_LENGTH` in `@agent-workspace/utils`), in the CLI create commands, the MCP tools and the agent tools alike. The longest file name AWP builds from a slug, a lock helper of a sync conflict file, is 75 bytes longer than the slug, and file names are limited to 255 bytes. Records that already have a longer name can still be read and updated.
- Agent document tools (`awp_document_write`, `awp_workspace_write` and the constitution write tools) refuse a path with any segment that starts with `.` (`.env`, `.github/`, `.claude/`, at any depth), a control character or a leading drive letter (`C:/x.md`), a target that is a symbolic link, and a path that a symbolic link leads outside the workspace or into a dot-directory. There is no allowlist. Such a call fails with `Refusing to write "<path>": …` and writes nothing. A write through a symbolic link inside the workspace lands at the resolved path, and the constitution rule applies to that path as well as to the path as given.
- What the agent write rule does not protect: files that instruct agents or tools, such as `TOOLS.md`, `USER.md`, `CLAUDE.md` or `README.md`, stay writable by worker agents. `AGENTS.md`, `IDENTITY.md`, `SOUL.md`, `HEARTBEAT.md`, `POLICY.md`, `schedules/` and `organizations/` are protected for worker agents only; the human owner may write them. See the agent package's README.
- A workspace session (every record tool and command) refuses to write a record whose folder, such as `artifacts/`, `contracts/`, `reputation/` or `projects/<p>/tasks/`, is a symbolic link leading outside the workspace: `Refusing to write <path>: its folder is a symbolic link that leads outside the workspace.` A folder linked to another place inside the workspace still works.
- `awp init` also creates `AGENTS.md`, `TOOLS.md` and `HEARTBEAT.md`, and keeps them when they exist. When one of `AGENTS.md`, `USER.md`, `TOOLS.md` and `HEARTBEAT.md` is missing, `awp validate` prints `[INFO] <file> — optional file not present`, and `awp status` prints `[INFO] Optional files not present: …` (`health.notes` in `--json`, `notes` in the MCP tool `awp_workspace_status`). None of this is a warning: the health, `ok` and the exit code stay as they were.
- `awp task graph` and `awp_task_graph` resolve a bare slug in `blockedBy` to the task of that slug in the same project, so existing projects can show more edges, other `blocked` tasks and a longer `criticalPath`. Entries that name no task are listed under `unresolved` (and as warnings in the text output) instead of being dropped.
- `awp sync` treats a file without frontmatter in `artifacts/` as not readable: it is never pushed, and a pull never writes over it. `awp sync push` results, and the MCP `awp_sync_push` result, include `refused`. A push compares against every remote artifact, also with a slug pattern.
- `awp sync pull` and `push` exit with code 2 when they refused a file, and their summary line counts the refused files (`Pulled 3 artifact(s) from "peer", 1 refused.`). `pull-signals` and `push-signals` exit with 2 when a reputation file could not be read or a subject's signals were held back. 0 means everything synced, 1 that the sync failed.
- Signal sync no longer stops when a reputation file cannot be read. The readable profiles are synced; each unreadable file, on either side, is listed (`Unreadable: <path> — <reason>`), and the watermark of that direction then stays where it was, so the file's signals are synced once it is fixed. Signals already present are skipped, so nothing is imported twice. A subject with no readable profile gets none created while any profile cannot be read, or where the new file would replace one; its signals are listed as held back. A plain-text file without frontmatter in `reputation/`, such as a README, is skipped with a note. In `@agent-workspace/sync`, `SyncEngine.pullSignals` and `pushSignals` and `importSignals` return a `SignalSyncResult` (`imported`, `unreadable`, `heldBack`, `notRecords`) instead of a number, and a batch from `exportSignals` lists `unreadable` and `notRecords`.
- An agent that makes the same approval-gated call again while a request for it is pending gets that request back instead of a new one, when the org, capability, irreversibility, approver and escalation path are the same too. A call in another context opens a request of its own.
- An approval authorizes a call only in the org, with the capability and with the irreversibility it was requested for, besides the actor, tool and arguments it was already bound to. Before, an approval granted in one org could be used for the same call in another org, with another capability or as an irreversible call. Approvals created by 0.11.0 stay usable in the context they were requested in: their records already hold the org, capability and irreversibility, and nothing about them needs migrating.
- For an approved call, the approval's `policy_decision` allow is recorded after the budget's, and not at all when the budget refuses the call or a concurrent call used the approval first. `APPROVAL_CONSUMED` now comes before the budget's `policy_decision`: the approval is checked, the call charged and the approval consumed in one write transaction.
- Frontmatter ends at the first `---` line of its own at column 0 whose block is a YAML mapping, so a value such as `title: a ---`, an indented `---` in a block scalar or a `- ---` list item no longer ends it early. Where no such block exists, the rule before 0.12 applies (it also ended at an indented `---` or at `---` after text on a line), so every file that was a record before is still one. A file whose frontmatter ended at an indented `---` and whose body has a later `---` line can read differently if the text in between is valid YAML: that text now belongs to the frontmatter.
- `@agent-workspace/store` depends on `@types/pg`, because its published types import `pg`. Before, a TypeScript project with `skipLibCheck: false` failed to compile without installing it.
- `awp_contract_create` refuses a new contract whose `delegateSlug` is not a valid slug. Existing contracts stay readable.
- Published packages no longer contain source maps. They pointed to `src/`, which is not published; stack traces now point into `dist/`.
- `PolicyEngine.decideApproval` refuses a pending request whose `expiresAt` is at or before the engine's time, or is not a valid date: it throws `ApprovalExpiredError`, new in `@agent-workspace/agent`, and writes nothing, on every store. Who decides is checked first, so a refused decider is still logged. Before, the decision was recorded, although no call could use an expired approval. Catch `ApprovalExpiredError` where you call `decideApproval` (the dashboard answers 409).
- A mutating `withWorkspaceStore` session on a Markdown workspace appends the events it logs to `.awp/store/events.jsonl` instead of writing the whole log again, and loads the log only when it reads events (`events.list`, `events.verifyChain`; `events.latest` needs only the last line). A session that only logs, such as an approval decision, therefore checks the log's last event and not the lines above it: like `appendWorkspaceEvents`, it continues after an intact last event. An edit further up is reported, at its seq, by the readers of the chain: the store's `events.verifyChain()` and `verifyEventChain`, a session that reads events (it fails), and the chain check of the dashboard's Gate section. No CLI command verifies the chain today. A session whose commit finds that the end of the log changed while it was open throws `MarkdownConflictError` and writes nothing; the dashboard answers such a decision with 409 and "The event log changed on disk while deciding; nothing was written. Try again." `openMarkdownSession` behaves the same on a `SqliteStore`; its `imported.events` is then 0.
- A store session on a Markdown workspace that logs events now appends them before it writes its files, so the log is never behind them. Until every file is written, `.awp/store/commit.json` holds what is left of the commit: each file's new content, the SHA-256 of what the file held when the commit started (or `absent`), and the absolute societies folder of the session. The next writing session on the workspace finishes the commit when its events are in the log, and drops it when they never got there. Until then a session that only reads can see the files one step behind the log; `awp status` and `awp validate` print a `[WARN]` line, the dashboard's Human oversight and Gate approvals pages a note, and `interruptedCommitPending(root)` (new in `@agent-workspace/store`) tells other readers. A session that logs nothing writes its files as before.
- Finishing an interrupted commit stops, and every writing session on the workspace fails, until the cause is resolved, when: a file of the commit holds neither what the commit found nor what it writes (changed meanwhile by a writer outside any session, such as `awp sync pull`; nothing of the commit is written and the error names the file and the three hashes), the commit wrote into another societies folder than the session's, a file cannot be written or read, or `commit.json` names a file a session does not write (a path with a segment that starts with a dot, other than the manifest and the JSON files in `.awp/store/`, or a segment with `\`, `:` or a control character). Each error says what the record is, which file failed and why, and how to resolve it: fix the cause and the next writing session finishes the commit, or move `commit.json` away to give its writes up, leaving those files behind the log. A session that would log events while writing a file with such a name refuses before writing anything. When a file fails in the commit that logged the events, the error says that the rest is recorded and finished by the next writing session.
- The commit record and the appended events are flushed to disk (fsync; the record's folder too, where the platform allows) before any file of the commit is written. A decision on a 20,000-event log took about 20 ms instead of 9 ms on a macOS development machine. The order is guaranteed for a process that is killed or crashes. On power loss the record and the events are on disk before any file is written, except that on macOS fsync does not empty the drive's own cache; the files and the removal of the record are not flushed, so a file written just before the power went can be lost after the record was removed, and it then stays one step behind the log. The record holds the full new content of every file, JSON-escaped: 5.18 MB of this repository's Markdown in one file gave a 5.35 MB record, a 5.16 MB artifact in review 5.64 MB.

### Added

- A shadow gate for Claude Code sessions: `awp gate init`, `install`, `uninstall`, `status`, `report`, `check` and `hook`. In the projects where it is installed, a `PreToolUse` hook sorts every tool call into a risky class (`push-merge-main`, `cloud-prod`, `spend-outward`) or none, asks the policy engine what it would decide, and records one `GATE_SHADOW_OBSERVED` event per risky call in a fleet workspace at `~/.awp/fleet` (`AWP_FLEET_DIR`). It never blocks, prints nothing and creates no approval request. Commands and tool inputs are not stored, only a redacted summary. See [docs/GATE.md](docs/GATE.md).
- Enforce mode for the gate, off by default. `awp gate mode <class> enforce` switches a class from recording to stopping: a call in it that the policy wants approved is denied with a message for the agent until a person approves it, and the approval is used up by one call. Needs an approver key (`awp gate key init`) and the synchronous hook (`awp gate install --enforce`). New commands: `awp gate mode`, `key`, `sign`, `approvals`, `approve` (`--scope once|session|repo`, `--minutes`), `deny`, `revoke`. Existing installs and every class stay in shadow until the owner changes a mode. See [docs/GATE.md](docs/GATE.md#enforce-mode).
- Approvals of the gate are signed. `awp gate approve` asks for a passphrase and signs a grant with an Ed25519 key that is stored encrypted (scrypt, AES-256-GCM); the hook accepts an approval only with a valid signature over the approval id, call digest, scope and validity period. A decision written into the store without one is ignored and reported. The fleet policy is signed the same way.
- A fourth gate class, `gate-tamper`, enforced whenever another class is: it denies calls that would approve a request, change a mode, or write to the fleet workspace, the built CLI or a Claude Code settings file from inside a session, and names what it matched. Text that only mentions those things (commit messages, PR bodies), git commands that do not change the files they name, read-only gate commands, gate variables for commands that start no session, and removing the built CLI are left alone. It is pattern matching and has known gaps, listed in the threat model in docs/GATE.md.
- An approval request of the gate keeps a redacted rendering of the whole command line (`args.fullSummary`, `args.otherParts` in `awp gate approvals --json`), and `awp gate approvals` and `approve` show it: the approval lets the whole line run, not only the part the gate recognised. `approve` asks again at a terminal when the line holds more than that part.
- The enforcing hook stops, while anything is enforced, a call it cannot check: a command line over 256 KB, hook input over 32 MB or not JSON, and more than 50 parts in enforced classes. A missing fleet workspace is a failure under each class's `onError`, counted and reported by `awp gate status`, not a reason to do nothing.
- `awp gate mode <class> enforce --project <dir>` writes the entry into the signed fleet policy (it asks for the passphrase, in both directions) and covers every checkout of the project's repository. A project's own `.awp/gate.json` can still add classes.
- The gate's hook asks the event log as well as the files: a grant the log records as used, revoked or run out is refused, a signed policy older than the newest signed one is refused, and a trusted key that is gone or swapped after one was pinned stops every risky call. The log is a file of the same user; rewriting it consistently defeats this (see the threat model).
- Grants for a session hold only in the repository they were given in. For a `git push`, the digest and a grant include where the push goes (push URL with `pushurl` and `insteadOf`, and push refspecs).
- `awp gate deny` holds for the same call by the same session for `deniedTtlMinutes` (default 60) without a new request. `awp gate revoke` takes an approval id too and withdraws an unused approval, listed as `revoked`; one that ran out unused is listed as `expired`.
- `awp gate key init` needs a passphrase of at least 12 characters and refuses trivial ones. `awp gate status` warns when the system trust file is not root-owned, and with `report` goes on past a damaged line in the event log once an approver key exists. `gate.notify.command` is read only from a policy whose signature verifies.
- `awp gate report` adds a replay of the shadow observations under enforce: asks per class, how many a session or repo grant of 15 or 60 minutes would have covered, and an estimate of blocked time (in `--json` with `--enforce`; plain `--json` keeps its shape). `awp gate status` shows the mode per class, waiting requests, grants in force, fail-opens and the last tamper attempt.
- `@agent-workspace/utils/gate-digest` (`callDigest`, `canonicalCommand`), `@agent-workspace/utils/gate-tamper` (`classifyTamper`) and `@agent-workspace/utils/gate-approval` (approver key, grants, policy signature).
- `appendWorkspaceEvents` takes `{ repairTornTail: true }`: a last line of the event log that a crash cut off is moved to `events.jsonl.torn-<time>` and the append continues the chain, instead of refusing the log for good. Without the option nothing changes.
- `classifyToolCall`, `gatePolicyAction`, `redactText` and `DEFAULT_FLEET_POLICY` in `@agent-workspace/utils`, also importable as `@agent-workspace/utils/gate` without loading the rest of the package.
- `appendWorkspaceEvents` in `@agent-workspace/store`: appends to the event log of a Markdown workspace under the workspace lock without loading the workspace, at a cost that does not grow with the log.
- `@agent-workspace/agent/policy-engine` as an import path for the policy engine alone.
- `isPastExpiry` in `@agent-workspace/agent`: the engine's expiry rule (at or before now, or not a valid date), which the dashboard's Gate approvals queue now uses too.
- `interruptedCommitPending` in `@agent-workspace/store`: whether a commit record is waiting for the next writing session.
- A `LICENSE` file (Apache-2.0) in the repository and in every published package, and READMEs for `@agent-workspace/store` and `@agent-workspace/sync`.
- `resolveDependencies` and the `unresolved` field of `analyzeGraph` in `@agent-workspace/utils`.
- A Gate section in the dashboard (`/gate`): how often the gate would have asked per day, activity by class and verdict, breakdowns by class, project, session and target with CSV and JSON export, a what-if panel for rules and grant lengths, the ledger's chain check and an approvals queue for enforce mode. It reads the fleet workspace (`AWP_FLEET_DIR`) and never writes the policy.
- The dashboard listens on 127.0.0.1: `awp dashboard` runs the production server (building it when needed; `--dev` for `next dev`), and `--host <addr>` binds elsewhere with a warning and `AWP_DASHBOARD_EXPOSED=1`. It answers only to a loopback `Host` or one in `AWP_DASHBOARD_ALLOWED_HOSTS`, takes approve and deny only as JSON from its own pages (same `Origin`), and refuses requests past their expiry.

### Changed

- `awp task graph` and `awp_task_graph` give the whole critical path, first task first: every task of the longest dependency chain.
- `npm run build` links `node_modules/.bin/awp` and `awp-mcp-server`, so the commands in the quick start work in a fresh clone. npm links a workspace's bins only when their files exist at install time.
- The parse5 package in the dashboard's development dependencies is 8.1.1, for a denial-of-service advisory (GHSA-wp8c-jm64-5g84).

### Fixed

- `awp sync push` no longer writes over a remote artifact that cannot be read: invalid UTF-8, a NUL byte, frontmatter that does not parse or is missing, or a dangling symlink. It is reported as refused, with the reason, and the rest of the push continues.
- `awp sync pull` no longer writes over a local artifact without frontmatter, also one that was synced before. It is reported as refused.
- On a case-insensitive filesystem, `awp sync pull` and `push` no longer replace an artifact whose name differs only by case from the one they write. Such an artifact is reported as refused.
- `awp sync pull-signals` and `push-signals` keep a watermark each (`signals.pulledThrough` and `signals.pushedThrough` in `.awp/sync/<remote>.json`). Before, they shared one, so a pull moved it past signals that had not been pushed yet: a signal logged before a pull was never pushed. A state file of 0.11 starts both at its `lastSyncedTimestamp`, which is still written, as the earlier of the two, for older versions.
- A signal sync no longer rewrites a reputation profile it imports nothing into: the file, `lastUpdated` included, stays byte-identical, and a profile that already holds every signal of the batch is not read a second time.
- `awp sync pull-signals` and `push-signals` report a reputation profile on either side that cannot be read and keep that direction's watermark, so its signals are synced once it is fixed. Before, its signals were skipped and never synced later, a profile with invalid UTF-8 was rewritten with replacement characters, or a second profile was created for the same agent.
- The MCP tool `awp_contract_evaluate` returns an error and writes nothing when the delegate's reputation profile cannot be read, as `awp contract evaluate` does, also when the profile's name differs from `delegateSlug` only by case. That comparison ignores case on every filesystem, like the store's case-collision rule, so on a case-sensitive one an unreadable `Bob.md` also stops the evaluation for delegate `bob` until it is fixed or renamed. Before, the contract was marked evaluated and the signal was lost.
- Frontmatter no longer ends early at a YAML value such as `title: a ---`, an indented `---` in a block scalar or a `- ---` list item. All 76 Markdown files in the repository parse as before, and of 42 edge cases none that was a record stops being one.
- Agent document writes to `memory/<date>.md` are written to disk. Before, the tool reported success and wrote nothing.
- `awp society pause`, `resume` and `archive` load, check and write the society under a lock, so several resumes of one paused society no longer all succeed, and a resume racing an archive no longer brings the archived society back.
- `awp task graph` and `awp_task_graph` no longer drop dependency edges written as bare slugs, which `awp task create --blocked-by` stores as given. The critical path was then a single task.
- The monastic manifesto template uses a death-trigger action its schema allows (`rate-limit` instead of `probation`). The template test now checks each template manifesto against the schema as well.
- `awp init` refuses a `.awp/workspace.json` that is JSON but not a manifest, and a dangling symbolic link where it would create a file, with a one-line error. Before, it went on and reported the link as kept.
- A decision on an approval request no longer holds the workspace lock while the whole event log is read, verified and written again. On a fleet workspace with 20,000 events, where 20 gate hooks at a time recorded 200 observations while 10 decisions were made, 120 and 141 observations were dropped in two runs: each decision held the lock for 0.5 to 2.9 s, and a hook waits 0.8 s at most. Now all 200 are recorded in each of three runs, and a decision takes 0.01 to 0.32 s, lock wait included. Any other store session that logs events on a Markdown workspace appends them the same way.
- The policy engine no longer records a decision on an approval request past its expiry; before, only the dashboard refused one. A pending request whose expiry is not a valid date can no longer be decided either, and an approved one no longer authorizes a call: before, the comparison with an invalid date never counted it as expired.
- A store session killed after it wrote its files and before it appended its events, such as an approval decision, no longer leaves the approval decided without an `APPROVAL_DECIDED` event, for good: a retry was refused as already decided. See the upgrade note on `.awp/store/commit.json`.
- The dashboard answers a decision whose session found the event log changed on disk with 409 instead of 500.
- The dashboard's Gate approvals queue shows a pending request whose expiry is not a valid date as expired. Before, it showed it as open while deciding it answered 409.
- A tool call that loses the race for an approval is no longer charged a tool call, no longer told the budget is exhausted, no longer recorded as allowed by the approval check, and no longer opens a pending request of its own: concurrent losers wait on one. Of 16 concurrent calls on one approval with 5 tool calls left, 11 were refused for the budget although one call ran. (#24)
- On PostgreSQL, concurrent identical approval-gated calls open one pending request: the lookup and the creation run in a write transaction.
- The reason `awp task graph` gives for a `blockedBy` entry that names a task in another project says so, instead of calling the task missing.

### Security

- Agent document tools can no longer create or replace dotfiles or files in dot-directories (`.env`, `.github/workflows/*`, `.claude/settings.json`, `.git/hooks/*`, `.awp/*`), write through a symbolic link that points outside the workspace or into a dot-directory, or replace a symbolic link.
- `awp society pause|resume|archive` and `awp experiment run` no longer follow the `path` in `society.json`: they always write `<societies>/<id>/society.json`, so a planted `path` can neither point outside the societies directory nor at another society's folder. A society id that is not a single path segment, or a `society.json` that names another society, is refused.
- Agent document tools apply the constitution rule to the path a write resolves to, so a symbolic link inside the workspace (`self → .`, `sched → schedules/`) no longer lets a worker write `schedules/` or `organizations/`.
- Record tools no longer write through a record folder that is a symbolic link leading outside the workspace.
- An approval granted for one org, capability or irreversibility can no longer authorize the same call in another.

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
