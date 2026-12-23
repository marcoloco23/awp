# Gate for Claude Code sessions

The gate observes the tool calls of Claude Code sessions in the projects you opt in. It sorts each call into a risky class or none, asks the policy engine what it would decide, and records the answer in one fleet workspace per machine. See the [documentation index](README.md) for the rest of AWP.

The default is shadow mode for every class. In shadow mode the gate never blocks, denies or asks, prints nothing into the session and creates no approval request. Its purpose is the record: after about a week, `awp gate report` says how often a blocking gate would have asked you, and for what, so the rules can be tuned before anything is blocked.

A class can be switched to [enforce mode](#enforce-mode). Then a call in that class that the policy wants approved is stopped until a person approves it with a passphrase. Nothing is enforced until you switch a class, and an install made before this existed keeps working unchanged.

## Set up

```bash
awp gate init                      # once per machine: creates ~/.awp/fleet and gate/policy.json
awp gate install /path/to/project  # once per project: adds the hook to .claude/settings.local.json
awp gate status
```

`awp gate init` creates a normal AWP workspace at `~/.awp/fleet` (`AWP_FLEET_DIR` sets another path) and never overwrites what is there. Until it has run, an installed hook does nothing.

`awp gate install` merges one `PreToolUse` entry into the project's `.claude/settings.local.json` and keeps every other setting and hook, the file's indentation, its mode, and whether it ends with a line end. If the file is a symlink, the file it points to is written and the link stays. It refuses, and changes nothing, when the file is not valid JSON, is read-only, or holds a whole number too large to be written back exactly. `--print` shows the result without writing. `settings.local.json` is personal: keep it out of git.

The entry names the node binary and the hook entry of the CLI that ran the command by absolute path:

```
[ -x '<node>' ] && [ -f '<entry>' ] && '<node>' '<entry>' >/dev/null 2>&1 || : # awp-shadow-gate
```

When one of the two files is gone (after a clean, a branch switch without a build, a change of the node version), the command does nothing, prints nothing and exits 0, so the session never sees a failing hook. Nothing is recorded then. `awp gate status` shows such a project as `installed but not running` with the missing path; build the CLI and run `awp gate install` again.

By default the entry has `"async": true`: Claude Code starts the hook and does not wait for it, so a tool call is not delayed at all. With `--sync` Claude Code waits for the hook; use it to measure what a blocking gate would cost. A session started with `claude -p` can end before a background hook has finished, and that observation is then lost.

`awp gate uninstall /path/to/project` removes the entry and nothing else.

## Risky classes

| Class | What is in it | Kinds |
|---|---|---|
| `push-merge-main` | `git push` to `main` or `master` (also a bare `git push` on that branch, `HEAD:main`, `--all`, `--mirror`), any forced push, `gh pr merge`, merges and writes to `refs/heads/main` through `gh api` (REST and GraphQL), MCP tools that merge a pull request or write files to `main` | `git-push-main`, `git-push-force-main`, `git-push-force`, `gh-pr-merge` |
| `cloud-prod` | `aws`, `az`, `gcloud`, `gsutil`, `kubectl`, `oc`, `helm`, `terraform`, deploy commands (`vercel --prod`, `fly deploy`, `git push heroku`, `supabase db push`, `prisma migrate deploy`, `argocd app sync` and others) and scripts, commands that name a production environment (`--env prod`, `-e prod`, `NODE_ENV=production node …`), database clients and connection strings that name production | `aws`, `az`, `gcloud`, `gsutil`, `kubectl`, `helm`, `terraform`, `deploy`, `prod-env`, `prod-db` |
| `spend-outward` | Paid model and API runs, purchases, package publishes (`npm publish`, `cargo publish`, `twine upload` and others), `gh release create`, Slack and email sends (MCP tools and HTTP calls; drafts do not count, sending a draft does), pull requests, issues, comments, secrets and deletions from `gh` | `paid-api`, `purchase`, `publish`, `slack-send`, `email-send`, `github-write` |

Every classification has an effect. `cloud-prod` calls that only look (`aws … describe-*`, `aws s3 ls`, `kubectl get`, `terraform plan`) are recorded with `effect: "read"`, everything else with `"write"`. `aws s3 cp` and `sync` are a read only when the last path is local. A command line with several risky parts gives several observations. Deleting files is not a class in this version.

The branch of a push is followed through the command line: `git checkout -b feature && git push` is not a push to main, `git checkout main && git push` is, also with `git -C <dir>` and after `cd "$(git rev-parse --show-toplevel)"`. When the branch cannot be known (`git checkout "$BRANCH" && git push`), the push is not counted as a push to main.

Text inside quotes, heredocs and comments never matches: `git commit -m "… git push origin main …"` and `grep 'gh pr merge'` are not risky. Arguments of programs that only print or search text (`echo`, `printf`, `grep`, `rg`, `cat`, `head`, `tail`, `ls` and similar) are not read at all. Commands inside `$(…)`, `bash -c '…'`, `eval`, and behind `sudo`, `env`, `npx`, `xargs` and similar wrappers are read.

Try a call without recording it:

```bash
awp gate check --tool Bash --command 'git push origin main'
awp gate check --tool mcp__slack__slack_send_message --input '{"channel_id":"C01","message":"hi"}'
```

## Verdict and policy

Each classification is handed to the policy engine as a tool action with `class`, `kind`, `effect`, `classKind` (`<class>/<kind>`), `classEffect` (`<class>/<effect>`) and `target` as its arguments, and the capability `gate:<class>`. The engine decides with the policy in `<fleet>/gate/policy.json`; the recorded verdict is the outcome it would enforce (`allow`, `require_approval`, `deny`). The gate always runs the engine in advisory mode, so no approval request is stored.

The default policy ([template](../templates/gate/fleet-policy.json)) uses `approvals.highBlastRadiusArgRules`:

| Verdict | Calls |
|---|---|
| `require_approval` | Pushes and forced pushes to main, `gh pr merge`; `cloud-prod` writes; paid runs, purchases, publishes, Slack and email sends |
| `allow`, recorded | `cloud-prod` reads; `github-write`; forced pushes to other branches |

Edit `gate/policy.json` to change this. Every observation carries the id and a hash of the policy that judged it.

## What is recorded

One `GATE_SHADOW_OBSERVED` event per risky part of a call, in the fleet workspace's hash-chained event log (`.awp/store/events.jsonl`): time, harness, session id, the full path of the project directory, repository name, git branch, tool name, tool call id, class, kind, effect, target, verdict with the engine's rule and reason, whom it would have asked, the policy id and hash, and a redacted summary.

Calls in no class are only counted, per tool name and day (`gate/tally/<day>.log`, folded into `gate/tally.json` and kept for 90 days).

Limits:

- Of one call at most 50 risky parts are recorded; the last event carries the number of further parts as `moreParts`.
- Of a command line the first 256 KB are read. A call whose whole input is over 32 MB is neither counted nor recorded.
- Tool names are cut to 120 characters, session and tool call ids to 64, and every character that is not a letter, digit, `_`, `.`, `:` or `-` becomes `_`.

The ledger is local and personal. It holds the full paths of your project directories and the names of repositories, branches, remotes, cloud profiles, services, clusters and Slack channels. Do not commit `~/.awp/fleet` to a repository and do not put it in a synced folder. To delete everything the gate has stored, uninstall the hook from every project (`awp gate status` lists them) and remove the directory: `rm -rf ~/.awp/fleet`. To start a new ledger and keep the policy, remove `.awp/store/events.jsonl`, `gate/tally`, `gate/tally.json` and `gate/hook.log` in it.

## What is redacted

The command line and the tool input are never stored. A summary and a target hold:

- the program and the words that matched a rule (`aws ecs update-service`, `git push origin main`);
- words in a slot where the command expects a name: the remote and the branch or refspec of `git push`, the leading words of `aws`, `az`, `gcloud`, `gh` and `kubectl` commands (service and operation, such as `ecs update-service`), the file name of a deploy script, the host and database name of a database URL, the host of an HTTP call to a known API. Bucket names and paths are not stored;
- flag names without values (`--cluster --service`), except for a short list of flags whose value is kept: `--profile`, `--region`, `--env`, `--stage`, `--namespace`, `--context`, `--project`, `--repo`, `--base`, `--head`, `--tag`, `--provider` and a few like them. So profile, project, cluster context and namespace names are stored;
- of environment assignments only `AWS_PROFILE`, `AWS_REGION`, `NODE_ENV` and similar environment selectors: a profile name as it is, the others only when the value is a known environment or region name;
- of a Slack send the channel and the length of the text, of an email the number of recipients and the length.

A word is dropped when it follows a flag that may take a value, when it contains anything but plain characters, or when it looks like a credential (keys and tokens of common services, `Authorization` values, `password=`-style pairs, long random strings, email addresses, and any run of 12 or more letters and digits that mixes digits with both cases). The user part of a URL is removed from every word, whatever it holds: of `https://<token>@github.com/acme/app.git` the stored text is `https://github.com/acme/app.git`. Query strings are removed too.

What this does not catch: a secret typed as a bare, plain-looking word in a name slot is stored. Examples are a short lowercase password given where `git push` expects a remote or a branch, as a leading word of an `aws`, `az`, `gcloud`, `gh` or `kubectl` command, or as the value of `--profile` or `AWS_PROFILE`. For a command the gate has no rule for, such as `mytool --env prod agents sync`, the first two subcommand-like words are kept, with the same caveat.

Summaries are capped at 200 characters, targets at 120. Hook errors go to `gate/hook.log`, redacted the same way.

## Read the report

```bash
awp gate report               # the last 7 days
awp gate report --since 36h --json
```

`--since` takes `1w`, `7d`, `36h`, `90m` or a date.

The first figure is the point of the shadow period: "Would have asked you N times per day" is the number of tool calls with at least one `require_approval` part, divided by the days covered (from the first observation in the period). A command line with three risky parts is one question, so it counts once; the line below gives the rate per risky part. With less than one full day of data the report gives the counts and no rate.

Below it: counts per day, then one line per class, kind, effect and project with the verdict split, the number of sessions and the most frequent targets. Use the targets to decide which rules to loosen, for example a profile that is a sandbox. "Other tool calls" are the counted ones.

Risky calls that were seen and not recorded are counted, in the report and in `awp gate status`:

| Line | Meaning |
|---|---|
| Dropped | The workspace lock was busy for more than 0.8 s, or the hook ran into its 1.5 s limit. |
| Lost observations | An error prevented the record. By cause: `policy` (`gate/policy.json` is missing, not valid, or the engine refused it), `log` (the event log could not be appended to), `store` (the workspace could not be read), `error` (anything else). `awp gate status` shows the last error. |
| Calls with more risky parts than are recorded | See the limits above. |

If a hook is stopped in the middle of a write, the last line of the event log is cut off. `report` and `status` skip that line and say so. The next recorded call moves it to `.awp/store/events.jsonl.torn-<time>` and continues the chain; status counts this as "Cut-off log lines set aside". A log with a damaged line anywhere else is not repaired: `report` and `status` exit with code 1 and name the line, and new observations are counted as lost.

## Enforce mode

Enforce mode stops a risky tool call until a person approves it. It is off until you switch a class on, and it needs three things: an approver key, a class set to `enforce`, and the enforcing hook in the project.

```bash
awp gate key init                          # once: asks for a passphrase, twice
awp gate install --enforce /path/to/project
awp gate mode push-merge-main enforce      # asks for the passphrase
awp gate status
```

To go back: `awp gate mode push-merge-main shadow` (asks for the passphrase), or `awp gate install /path/to/project` to put the shadow hook back, or `awp gate uninstall /path/to/project`.

### Modes

`awp gate mode` shows the mode of each class; `awp gate mode <class>[/<kind>] shadow|enforce` sets one. The modes are in the `gate` section of `gate/policy.json`:

```json
"gate": {
  "modes": { "push-merge-main": "enforce", "cloud-prod/terraform": "enforce" },
  "onError": { "push-merge-main": "deny" },
  "strategy": "queue",
  "waitSeconds": 0,
  "pendingTtlMinutes": 1440,
  "approvedTtlMinutes": 60,
  "notify": { "command": "…", "afterMinutes": 10 }
}
```

- A kind's own entry wins over its class's. What is not named is in shadow.
- The fourth class, `gate-tamper`, has no entry: it is enforced as soon as anything else is. See [Self-protection](#self-protection).
- A project can enforce more than the fleet, never less. `awp gate mode <class> enforce --project <dir>` writes `<dir>/.awp/gate.json`; a `shadow` entry in that file changes nothing. The file is not signed, so removing it only takes the project back to the fleet's modes.
- A value the gate does not know (a misspelt class, `"enforced"`) is an error, never a silent shadow.
- Every change of a mode is recorded as a `GATE_MODE_SET` event.

Once an approver key exists, `gate/policy.json` is signed (`gate/policy.sig.json`), and `awp gate mode` signs it again. After editing the file by hand, run `awp gate sign`. **While a key exists and the policy does not match its signature, the enforcing hook stops every risky call of every class**, with a message that says so. A damaged policy file must not be a way past the gate.

### The two hooks

| | `awp gate install` | `awp gate install --enforce` |
|---|---|---|
| Runs | in the background (`async`) | before the tool call; Claude Code waits |
| Can stop a call | never | in classes set to `enforce` |
| Cost per tool call | none | the time of the hook (see the PR for measurements) |
| When node or the CLI is gone | does nothing, silently | Claude Code shows a failed hook on every call; with `--strict` it blocks the call |

One enforcing hook serves both modes: a call with no part in an enforced class is handled exactly as the shadow hook handles it, and records the same events. The two installs stay separate because a synchronous hook delays every tool call and a background hook does not. A project that only records should not pay for that.

`awp gate status` marks a project `NOT ENFORCED HERE` when a class is enforced and the project has the shadow hook.

`--enforce` also adds a background `PostToolUse` and `PostToolUseFailure` entry, which the `ask` strategy needs. `--strict` sets `"onFailure": "block"` on the hook, so Claude Code blocks the call when the hook itself cannot start, crashes or times out. It needs Claude Code 2.1.295 or later, and a missing node binary then blocks every tool call in that project until you reinstall.

### What happens to a call

For a call with at least one part in an enforced class:

1. A part in `gate-tamper` is denied. No approval lifts it.
2. The policy engine gives each other part a verdict. `allow`: the call passes, recorded. `deny`: the call is denied with the rule's reason.
3. `require_approval`: the gate looks for a grant that covers the call, then for an approval of exactly this call by this session.
   - Found: the approval is used up (exactly one of several racing identical calls gets it) and the call passes.
   - Not found: one approval request is created and the call is stopped. Retrying the same call does not create a second request.

**What "this exact call" means.** An approval is given for a digest: SHA-256 over the harness, the repository (the `origin` URL without scheme, user and `.git`; the checkout path if there is none), the directory, the tool, the class, kind, effect and target of each part that needs approval, and a canonical form of the input. For `Bash` the canonical form is the command line with blanks collapsed, comments removed and quoting normalised, so `git push "origin" main` and `git  push origin 'main'` are one call. Nothing is expanded, and a quoted special character stays different from an unquoted one (`rm '*'` is not `rm *`). Any other word, flag, order or added command is another call. A command line with a heredoc is compared as it is. For other tools the whole input counts, with sorted keys. The description and timeout of a `Bash` call do not count.

An approval is for one call by one session. Another session that asks for the same push gets its own request.

**Strategies.** `gate.strategy` says what a stopped call looks like:

- `queue` (default): the call is denied with a message for the agent: what was blocked, the approval id, that a person has been asked, to continue with other work and retry the identical call later, and not to try another route. With `waitSeconds` (default 0, at most 45) the hook waits that long for a decision first, so a quick answer lets the call through without a retry. The session is blocked for that time on every such call.
- `ask`: the hook returns Claude Code's `ask` decision, and the person at the terminal gets Claude Code's own permission prompt with the gate's reason. If they allow it, the `PostToolUse` hook records the request as approved in the session and used. If they refuse, nothing is recorded and the request stays pending until it expires. In a `-p` run nobody can answer; Claude Code then denies the call and gives the agent the reason. A session in permission mode `dontAsk` or `bypassPermissions` gets `queue` instead.

The hook cannot tell an interactive session from a headless one: its input has the permission mode, a subagent id and no terminal flag. So the default is `queue` for all sessions.

**Expiry.** A request nobody decides expires after 24 hours (`pendingTtlMinutes`). An approval nobody uses expires after 1 hour (`approvedTtlMinutes`). Both are recorded (`GATE_APPROVAL_EXPIRED`). Expiry is noticed by the next hook run that needs approvals and by `awp gate approvals`, `approve`, `deny` and `status`; no process runs in between.

### Approving

```bash
awp gate approvals --pending
awp gate approve gate-1a2b3c4d                              # this call, once
awp gate approve gate-1a2b3c4d --scope session --minutes 15
awp gate approve gate-1a2b3c4d --scope repo --minutes 60
awp gate deny gate-1a2b3c4d --reason "not before the release"
awp gate revoke grant-5e6f7a8b
```

`approve` shows the request and asks for the passphrase at the terminal. It does not take the passphrase from an argument or the environment. `--passphrase-stdin` is for a program that asked the person itself. `deny` and `revoke` need no passphrase: they only make the gate stricter.

| Scope | What may run | Until |
|---|---|---|
| `once` (default) | the one call, by the session that asked, once | 1 hour after approval |
| `session` | every call of the same class, kind and target by that session | `--minutes`, at most 1440 |
| `repo` | every call of the same class, kind and target in that repository, by any session | `--minutes`, at most 1440 |

A session or repo grant is tied to the kind as well as the class and target, so a grant for `git push origin main` does not cover a forced push to main. It does not cover a call with several risky parts unless each part has its own grant; a request for such a call can only be approved once. Grants are events (`GATE_GRANT_ISSUED`, `GATE_GRANT_USED`, `GATE_GRANT_REVOKED`), and `awp gate status` and `awp gate approvals` list those in force with their uses.

Requests are ordinary approval records in the fleet workspace (`.awp/store/approvals.json`), so the dashboard's approvals page shows them when it is pointed at the fleet workspace. Each record has, in `toolArgs`: `class`, `kind`, `effect`, `target`, the redacted `summary`, `repo`, `repoId`, `projectDir`, `gitBranch`, `session`, `digest`, `policyRule`, `policyReason`, the policy id and hash, and `parts` when the call has several. A decision records who decided and through which channel (`decidedVia`). Only the request's designated approver or escalation path decides; the requesting session never does.

**A decision made in the dashboard today carries no signature, and the gate ignores it.** `awp gate approvals` shows such a record as `NOT SIGNED`. A program that approves for a person, such as the dashboard's server, has two ways to make a decision the gate accepts. Both take the passphrase the person typed, must receive it over a local or encrypted connection, and must not store it:

- Run `awp gate approve <id> [--scope session|repo --minutes N] --via dashboard --passphrase-stdin` with the passphrase on stdin. Exit code 0 means approved; otherwise 1 with the reason on stderr (`Wrong passphrase.`, not pending any more, not the trusted key). `awp gate deny <id> --via dashboard` needs no passphrase. `awp gate approvals --json` lists the records with the state of each signature.
- Call `decideGateApproval(fleetDir, approvalId, { status, scope, minutes, passphrase, decidedVia: "dashboard" })` in `packages/awp-cli/src/lib/gate-enforce.ts`, which is what the command does. The CLI package has no import path for it yet.

### Notification

There is no background service. Every run of the enforcing hook reads one small file (`gate/pending.json`), and if a request has been waiting longer than `notify.afterMinutes` (default 10) it starts `notify.command`, detached, and does not wait for it. The command runs once per request, and at most once a minute for all requests together. It gets `AWP_GATE_APPROVAL_ID`, `AWP_GATE_CLASS`, `AWP_GATE_TARGET`, `AWP_GATE_REPO`, `AWP_GATE_AGE_MINUTES`, `AWP_GATE_PENDING_COUNT` and `AWP_GATE_APPROVAL_IDS`, and never the command line. No command is set by default. Examples:

```json
"notify": { "command": "osascript -e 'display notification \"'\"$AWP_GATE_CLASS $AWP_GATE_TARGET\"'\" with title \"AWP gate: approval waiting\"'" }
"notify": { "command": "curl -fsS -d \"$AWP_GATE_CLASS in $AWP_GATE_REPO waits ($AWP_GATE_APPROVAL_ID)\" https://ntfy.sh/<your-topic>" }
```

Because the hook is what notices, nothing is sent while no session with the enforcing hook makes a tool call. The command is part of the signed policy.

### When the gate cannot decide

Each class has `onError`: what happens to an enforced call when the gate fails (the workspace lock is busy for 2.5 s, the approvals file or the event log is damaged, the hook runs out of its 5 s).

**The default is `allow` for `push-merge-main`, `cloud-prod` and `spend-outward`: a failing gate lets the call through.** That is the choice for a rollout, when a broken gate should not stop work. Set `"onError": { "<class>": "deny" }` once you trust it. `gate-tamper` defaults to `deny`.

No fail-open is silent. Each is counted per class without needing a lock (`gate/tally`), written to `gate/hook.log`, recorded as a `GATE_FAIL_OPEN` event when the log can be written, and shown in capitals by `awp gate status` and `awp gate report`. A stop for the same reason is a `GATE_FAIL_CLOSED`.

Three failures are not covered by `onError`:

- A policy that is missing, damaged or does not match its signature, while an approver key exists: every risky call is denied (see [Modes](#modes)).
- A hook that cannot start or is killed: Claude Code shows a failed hook and runs the call, unless the hook was installed with `--strict`.
- A cut-off last line of the event log: it is set aside and the gate goes on, as in shadow mode.

The hook prints nothing but the decision, always exits 0, and gives its answer within 5 s plus `waitSeconds`.

### Self-protection

While anything is enforced, the class `gate-tamper` is too. It denies, from inside a session:

- `awp gate approve`, `deny`, `revoke`, `mode <class> <mode>`, `install`, `uninstall`, `init`, `key init|rotate` and `sign`, under any program name and path, behind `npx`, `node <path>`, `sudo`, `env`, `bash -c`, `eval`, `xargs` and similar, and spelled inside inline code;
- writing, deleting, moving, linking, changing the mode of, or editing anything in the fleet workspace or the built CLI, any `.claude/settings*.json` in any project and in the home directory, managed settings, and a project's `.awp/gate.json`: through redirections, `tee`, `sed -i`, `cp`, `mv`, `rm`, `ln`, `chmod`, editors, `git checkout`, `dd`, `curl -o`, inline `python`/`node`/`ruby` code that names the path, and the `Write`, `Edit`, `MultiEdit` and `NotebookEdit` tools and MCP tools that write files or run commands. Paths are resolved through `..` and symlinks; removing a parent directory (`rm -rf ~/.awp`, `mv .claude x`) and patterns (`rm ~/.aw*`) count;
- running any command but a reader from inside those directories;
- setting `AWP_FLEET_DIR`, `AWP_MACHINE_ID_FILE` or an `AWP_GATE_*` variable in a command;
- starting `claude` with `--bare` or `disableAllHooks`.

Reading stays allowed: `awp gate status`, `report`, `approvals`, `mode` without a mode, `cat` and `jq` on the gate's files.

This is pattern matching over shell text and cannot be complete. The test suite holds a table of 197 attempts that are denied (172 command lines, 25 tool calls), 37 harmless calls that must pass, and 16 attempts that are known to get through. Not caught:

- a script, `make` target or npm script that does the damage, written earlier or in the same session;
- a path built at run time (`"$(echo ~/.aw)p/fleet"`, pieces joined in code, variables set elsewhere), encoded text, text piped into a shell;
- aliases and shell functions;
- removing the whole project directory;
- a hard link to a protected file made before enforce was on;
- `docker run -v`, `ssh localhost`, and any tool with its own file access that the gate has no rule for;
- a session started somewhere the hook is not installed.

A call the classifier cannot parse at all is denied, so input built to break the parser does not get through.

## Threat model

The gate governs a program that runs as you, with your rights. It cannot take those rights away. What follows is what it gives you anyway, and where it stops.

**A cooperative agent** (it follows what a blocked call tells it): every call in an enforced class that the policy wants approved waits for you, is tied to the exact command, and runs once per approval. This is the case the gate is built for, and here it holds without qualification, within what the classifier recognises (see [Not covered](#not-covered)).

**A careless agent** (it does not attack the gate, and it tries things: another spelling, a retry loop, a cleanup that happens to touch the gate's files): a different spelling of the same effect is a different digest and a new request, not a pass. Retries do not pile up requests. An accidental `rm -rf ~/.awp` or an edit of `.claude/settings.local.json` is denied. What it can do by accident is reach the same effect through a route the classifier has no rule for, such as a deploy script whose name says nothing. That is the limit of classification, in shadow and enforce alike.

**An agent that tries to get past the gate:**

| It tries | Result |
|---|---|
| Run `awp gate approve`, or change the mode | Denied by `gate-tamper`. If it gets past that rule: refused, because it does not have the passphrase. |
| Mark its request approved in `approvals.json` | Ignored: an approval counts only with a grant signed by the approver key. Recorded as `GATE_DECISION_IGNORED`, shown in `status`. |
| Copy a signed grant to another request, widen its scope, extend its time | Ignored: the signature covers the approval id, digest, scope, session or repository, class, kind, target and both times. |
| Edit `gate/policy.json` to shadow, or damage it | Every risky call is denied until a person signs the policy. |
| Brute-force the passphrase from `gate/approver-key.json` | Possible offline; the cost is scrypt (N=32768, r=8) per guess. Use a long passphrase. |
| Replace the approver key with its own (`approver-key.json`, `approver.json`, a new policy signature, its own grants) | **Works, if it gets past `gate-tamper`, unless the public key is in a system file** (below). |
| Remove the hook from `.claude/settings.local.json`, or delete the CLI | **Works, if it gets past `gate-tamper`.** Running sessions pick up the changed settings. |
| Do the risky thing through a route the classifier does not see | **Works.** See [Not covered](#not-covered). |

So against a determined agent the gate guarantees one thing by itself: **it cannot make an approval that the unchanged gate accepts.** It does not guarantee that the gate stays unchanged, because the gate's files belong to the same user the agent runs as.

Two steps take the gate's anchor out of the agent's reach. Both need root once:

```bash
sudo mkdir -p /etc/awp && sudo cp ~/.awp/fleet/gate/approver.json /etc/awp/gate-approver.json
```

With that file in place the hook trusts only the key in it. An agent that replaces the key in the fleet workspace gets every risky call denied instead of approved, because the policy no longer matches a signature of the trusted key. `awp gate status` says which file the key is trusted from. After `awp gate key rotate`, copy the file again.

The second step is to put the hook where the agent cannot remove it: Claude Code's managed settings. Hooks in managed settings cannot be switched off by `disableAllHooks` in user or project settings. Copy the `hooks` entry that `awp gate install --enforce --print <dir>` shows into the managed settings file, and install the CLI in a directory the user cannot write. This guide does not automate that.

**What the gate does not guarantee, ranked by how much it matters:**

1. **Calls the classifier does not recognise are not gated.** The gate stops what it can name. Everything in [Not covered](#not-covered) passes in enforce mode exactly as it is unseen in shadow mode. A push through a script, a deploy behind `make`, a paid API called from a program: not stopped.
2. **The hook can be removed by the user account**, and so by a session that gets around `gate-tamper`. Only managed settings prevent it.
3. **The trusted key can be replaced** the same way, unless it is in `/etc/awp/gate-approver.json`.
4. **By default a failing gate lets calls through** (`onError: allow`). An agent that can make the gate fail, for example by holding the workspace lock or damaging the approvals file from a script, gets a fail-open. It is recorded and shown; it is not prevented until you set `onError` to `deny`.
5. **An approval is for a command line, not for its effect.** `git push origin main` approved at 10:00 pushes whatever is committed when it runs, within the hour. The digest does not include the commit.
6. **The passphrase can be captured** by a session that can read your terminal or your keystrokes, and guessed offline if it is short.
7. **The `ask` strategy moves the decision to Claude Code's prompt**, without a signature. Whoever can answer that prompt can approve. A permission rule or mode that answers prompts for you answers this one too.
8. **A repo grant covers every session in that repository**, including ones started after it was given.
9. **Clock changes.** A grant is refused when it was issued more than 5 minutes in the future; setting the clock back by less extends it by that much.
10. **Approval records are never pruned**, and each hook run that needs them reads the whole file.

**The macOS Keychain was evaluated as the place for the key and is not used.** The goal was a key that `awp gate approve` can use only with you present (Touch ID or the login password), so that no passphrase is needed. The `security` command can store a secret with an empty trusted-application list (`add-generic-password -T ""`, verified from its help text), after which reading it asks for confirmation in a dialog. Not verified, on purpose, because it needs a person at the screen: what that dialog asks for, and whether its "Always Allow" button would let every later `security` call read the key silently, which would undo the point. Access control that requires user presence on every use (`kSecAccessControlUserPresence`) belongs to the data protection keychain, which is UNCONFIRMED to be reachable without a signed application with a keychain entitlement; the `security` command has no option for it. Until that is tested with a person present, the passphrase-encrypted key file is the mechanism. It works the same on Linux.

### Rollout

1. **A week of shadow.** `awp gate report`: the first section says how often you would have been asked. The section "If these classes had been enforced" says, per class, how many asks there would have been, how many of them a session or repo grant of 15 or 60 minutes would have covered, and an estimate of the time sessions would have waited (5 minutes per ask that no grant covers; your answer time will differ). Loosen rules for targets that do not need you, in `gate/policy.json`.
2. **Enforce one class in one project.** Pick the class with few asks and high stakes, usually `push-merge-main`. `awp gate key init`, `awp gate install --enforce <dir>`, `awp gate mode push-merge-main enforce --project <dir>`. Set a `notify.command`. Work for a few days. Watch `awp gate status` for FAIL-OPEN and for requests that wait long.
3. **Widen.** The same class for the fleet (`awp gate mode push-merge-main enforce`) and `--enforce` installs in the other projects; then the next class. Use session grants for a stretch of work with many identical calls.
4. **Harden when it has been quiet.** `"onError": { "<class>": "deny" }`, the key in `/etc/awp/gate-approver.json`, `--strict` installs.

## Not covered

- Other harnesses, such as Codex and Cursor. Only Claude Code `PreToolUse` hooks are read. The decision itself is harness-neutral (`decideGateCall` takes a normalized call and returns a decision); the Claude Code hook is an adapter around it.
- Whether a call ran or succeeded. The gate records intent; a call the user denied in the permission prompt is recorded too.
- What a command starts: a script, a `make` target or an npm script that deploys or calls a paid API is only seen when its name says so.
- Commands the gate cannot see as commands: text piped into a shell (`echo … | sh`, `sh <<< …`), shell aliases and functions (`gp`, `k`, `tf`), a program held in a variable or produced by a substitution, `trap` bodies, commands given to `find -exec`, `parallel`, `tmux`, `osascript`, `docker run` or `docker exec`, and subprocesses started from inline code (`python -c`, `node -e`).
- Remote hosts: `ssh`, `scp`, `rsync` and `ansible` are not a class, whatever the host is called.
- `git push` when the branch's upstream is `main` under another local name. With git's default `push.default` (`simple`) such a push is refused by git; with `push.default=upstream` it would reach main unseen. Pushes through `hub`, `jj` and `git subtree push` are not read either.
- The base branch of `gh pr merge`: every merge counts.
- Production named only by a compose file, a docker context, `DOCKER_HOST`, or a database host without "prod" in it. Bare `vercel` (a preview deploy), `vercel rm`, `wrangler d1` and the Atlas CLI.
- Tools the gate has no rule for, among them `np`, `brew bump-formula-pr`, `promptfoo`, `codex`, and a package started under another name than its command (`npx aws-cdk@2 deploy`).
- Paid API calls made with a key from the environment by a program whose name does not show it, a model named only in a flag, and SMS, payment or mail sends from libraries (`smtplib`) or CLIs the gate has no rule for (`twilio`, `slack`). A webhook URL held in a variable.
- MCP tools other than: Slack and email sends, pull request merges and file writes to `main`, and tools named like a purchase. MCP tools that deploy, change a database or charge money are counted as other calls.
- Sessions in projects where the hook is not installed, or where its entry is gone (see `awp gate status`).
- Size: the event log grows by one line per risky part and is never pruned.

## Dashboard

The dashboard (`packages/awp-dashboard`) has a Gate section at `/gate` that reads the fleet workspace (`AWP_FLEET_DIR`, else `~/.awp/fleet`) and never creates it: the headline is the same asks per day as `awp gate report`, with activity over time, breakdowns by class, project, session and target (CSV and JSON export), the hook's health, a check of the event log's hash chain, and a what-if panel that recomputes the asks for other rules and grant lengths and shows a policy to copy without writing it. Its approvals queue stays empty in shadow mode. Because the dashboard decides approvals, it listens on 127.0.0.1 (`awp dashboard`, which runs the production server, and the package's `dev` and `start` scripts). `awp dashboard --host <addr>` binds elsewhere with a warning and sets `AWP_DASHBOARD_EXPOSED=1` (set it yourself when you start Next on a network address): its checks are not authentication, and anyone who can reach the address can read the ledger and decide approvals. It answers only requests whose `Host` is `localhost`, `127.x.x.x` or `[::1]` or an exact name in `AWP_DASHBOARD_ALLOWED_HOSTS` (against DNS rebinding), and takes a change only as JSON from its own pages (`Origin`, else `Sec-Fetch-Site: same-origin`; a request with neither, such as curl, only on a loopback Host and never when exposed).
