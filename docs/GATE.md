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

## Not covered

- Other harnesses, such as Codex and Cursor. Only Claude Code `PreToolUse` hooks are read.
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
