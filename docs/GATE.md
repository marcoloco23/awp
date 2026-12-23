# Shadow gate for Claude Code sessions

The gate observes the tool calls of Claude Code sessions in the projects you opt in. It sorts each call into a risky class or none, asks the policy engine what it would decide, and records the answer in one fleet workspace per machine. See the [documentation index](README.md) for the rest of AWP.

This is shadow mode. The gate never blocks, denies or asks, prints nothing into the session and creates no approval request. Its purpose is the record: after about a week, `awp gate report` says how often a blocking gate would have asked you, and for what, so the rules can be tuned before any blocking mode exists.

## Set up

```bash
awp gate init                      # once per machine: creates ~/.awp/fleet and gate/policy.json
awp gate install /path/to/project  # once per project: adds the hook to .claude/settings.local.json
awp gate status
```

`awp gate init` creates a normal AWP workspace at `~/.awp/fleet` (`AWP_FLEET_DIR` sets another path) and never overwrites what is there. Until it has run, an installed hook does nothing.

`awp gate install` merges one `PreToolUse` entry into the project's `.claude/settings.local.json` and keeps every other setting and hook. It refuses a file that is not valid JSON. `--print` shows the result without writing. The entry names the node binary and the hook entry of the CLI that ran the command by absolute path, so run it again after moving or reinstalling the CLI. `settings.local.json` is personal: keep it out of git.

By default the entry has `"async": true`: Claude Code starts the hook and does not wait for it, so a tool call is not delayed at all. With `--sync` Claude Code waits for the hook; use it to measure what a blocking gate would cost. A session started with `claude -p` can end before a background hook has finished, and that observation is then lost.

`awp gate uninstall /path/to/project` removes the entry and nothing else.

## Risky classes

| Class | What is in it | Kinds |
|---|---|---|
| `push-merge-main` | `git push` to `main` or `master` (also a bare `git push` on that branch, `HEAD:main`, `--all`), any forced push, `gh pr merge` | `git-push-main`, `git-push-force-main`, `git-push-force`, `gh-pr-merge` |
| `cloud-prod` | `aws`, `az`, `gcloud`, `gsutil`, `kubectl`, `helm`, `terraform`, deploy commands and scripts, commands that name a production environment (`--env prod`), database clients and connection strings that name production | `aws`, `az`, `gcloud`, `gsutil`, `kubectl`, `helm`, `terraform`, `deploy`, `prod-env`, `prod-db` |
| `spend-outward` | Paid model and API runs, purchases, `npm publish`, `gh release create`, Slack and email sends (MCP tools and HTTP calls; drafts do not count), pull requests, issues and comments from `gh` | `paid-api`, `purchase`, `publish`, `slack-send`, `email-send`, `github-write` |

Every classification has an effect. `cloud-prod` calls that only look (`aws … describe-*`, `aws s3 ls`, `kubectl get`, `terraform plan`) are recorded with `effect: "read"`, everything else with `"write"`. A command line with several risky parts gives several observations. Deleting files is not a class in this version.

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

One `GATE_SHADOW_OBSERVED` event per risky part of a call, in the fleet workspace's hash-chained event log (`.awp/store/events.jsonl`): time, harness, session id, project directory, repository name, git branch, tool, tool call id, class, kind, effect, target, verdict with the engine's rule and reason, whom it would have asked, the policy id and hash, and a redacted summary.

Calls in no class are only counted, per tool name and day (`gate/tally/<day>.log`, folded into `gate/tally.json` and kept for 90 days).

## What is redacted

The command line and the tool input are never stored. A summary holds:

- the program and the words that matched a rule (`aws ecs update-service`, `git push origin main`);
- flag names without values (`--cluster --service`), except for a short list of flags whose value is kept: `--profile`, `--region`, `--env`, `--stage`, `--namespace`, `--context`, `--project`, `--repo`, `--base`, `--head`, `--tag`, `--provider` and a few like them;
- of environment assignments only `AWS_PROFILE`, `AWS_REGION`, `NODE_ENV` and similar environment selectors.

A word is dropped when it follows a flag that may take a value, when it contains anything but plain characters, or when it looks like a credential (keys and tokens of common services, `Authorization` values, URLs with credentials, `password=`-style pairs, long random strings, and any run of 12 or more letters and digits that mixes digits with both cases). A short password made of plain lowercase letters, given as a bare word where a command expects a name such as a remote or a branch, is stored. For a command the gate has no rule for, such as `mytool --env prod agents sync`, the first two subcommand-like words are kept; a secret passed there as a bare lowercase word would be stored. Of a database URL only host and database name are kept. Of a Slack send the channel and the length of the text are kept, of an email the number of recipients and the length. Summaries are capped at 200 characters, targets at 120. Hook errors go to `gate/hook.log`, redacted the same way.

## Read the report

```bash
awp gate report               # the last 7 days
awp gate report --since 36h --json
```

The first figure is the point of the shadow period: "Would have asked you N times per day" is the number of `require_approval` observations divided by the days covered (from the first observation in the period, at least one day). Below it: counts per day, then one line per class, kind, effect and project with the verdict split, the number of sessions and the most frequent targets. Use the targets to decide which rules to loosen, for example a profile that is a sandbox. "Other tool calls" are the counted ones. "Dropped" are risky calls that were not recorded because the workspace lock was busy for more than 0.8 s or the hook ran into its 1.5 s limit.

## Not covered

- Other harnesses, such as Codex and Cursor. Only Claude Code `PreToolUse` hooks are read.
- Whether a call ran or succeeded. The gate records intent; a call the user denied in the permission prompt is recorded too.
- What a command starts: a script, a `make` target or an npm script that deploys or calls a paid API is only seen when its name says so.
- MCP tools other than Slack and email sends and tools named like a purchase.
- Paid API calls made with a key from the environment by a program whose name does not show it.
- The base branch of `gh pr merge`: every merge counts.
- Sessions in projects where the hook is not installed.
- Size: the event log grows by one line per risky call and is never pruned.
