# Gate for Claude Code sessions

The gate observes the tool calls of Claude Code sessions in the projects you opt in. It sorts each call into a risky class or none, asks the policy engine what it would decide, and records the answer in one fleet workspace per machine. See the [documentation index](README.md) for the rest of AWP.

The default is shadow mode for every class. In shadow mode the gate never blocks, denies or asks, prints nothing into the session and creates no approval request. Its purpose is the record: after about a week, `awp gate report` says how often a blocking gate would have asked you, and for what, so the rules can be tuned before anything is blocked.

A class can be switched to [enforce mode](#enforce-mode). Then a call in that class that the policy wants approved is stopped until a person approves it with a passphrase. Nothing is enforced until you switch a class, and an install made before this existed keeps working unchanged. In the default install, enforcement guards against mistakes by a cooperative agent, not against a determined one: the gate's files, its hook and its event log belong to the user the sessions run as. Read [the threat model](#threat-model) before you rely on it.

## Set up

```bash
awp gate init                      # once per machine: creates ~/.awp/fleet and gate/policy.json
awp gate install /path/to/project  # once per project: adds the hook to .claude/settings.local.json of it and its worktrees, and lists that file in .worktreeinclude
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

### Worktrees

A Claude Code session whose working directory is a git worktree of the project (`.claude/worktrees/<name>`, where Claude Code's `--worktree` sessions and worktree-isolated subagents run, or any directory made with `git worktree add`) was measured not to run the hook of the main checkout: `settings.local.json` is not tracked, so a new worktree has no copy, and that session's calls were neither counted nor recorded. Claude Code's settings page says that in a worktree the local settings file of the main checkout is used; on the machine this was measured on, it was not. The install therefore covers both readings.

Two mechanisms give a worktree that is created later the entry, because Claude Code and git create worktrees differently. Measured on 23 December 2026 in a live Claude Code session, one Claude Code version, on an install made by the gate before this section was written:

- (a) A subagent that Claude Code ran in a fresh worktree (`isolation: worktree`) did not get `.claude/settings.local.json` from the gate's `post-checkout` hook. The worktree's reflog showed only `reset: moving to HEAD`: Claude Code created the worktree without a checkout and then reset it, and git runs no `post-checkout` for that. `core.hooksPath` was unset, and both hook files were there and executable. So the git hook covers `git worktree add`, which the test suite checks, and not the worktrees Claude Code creates itself.
- (b) With a `.worktreeinclude` in the main checkout's root holding the one line `.claude/settings.local.json` (git-ignored there), the next worktree Claude Code created held `.claude/settings.local.json` with the gate's entry (`# awp-shadow-gate` found once), `git status` in it was clean, and `.worktreeinclude` itself was not copied.
- (c) A tool call of a subagent whose worktree had no settings file of its own was recorded exactly once, with the subagent's worktree as `projectDir`, through the parent session's hook. Not measured: whether a call is run through the hook once or twice when the subagent's worktree has the entry as well. The gate no longer depends on the answer (see [One call, two hooks](#one-call-two-hooks)).

Claude Code's worktrees page says: "To copy them automatically when Claude creates a worktree, add a `.worktreeinclude` file to your project root. The file uses `.gitignore` syntax. Only files that match a pattern and are also gitignored are copied, so tracked files are never duplicated." and "This applies to every worktree Claude Code creates with git: `--worktree` worktrees, subagent worktrees, and parallel sessions in the desktop app. With a `WorktreeCreate` hook, copy the files inside the hook script."

What the install does:

- `awp gate install <dir>` asks git for the repository's worktrees (`git worktree list`) and writes the same entry, with the same handling of an existing file, into `.claude/settings.local.json` of the main checkout and of every worktree. For a `<dir>` below the top of the checkout, the same subdirectory of each worktree is written. A worktree whose directory is gone is skipped with a note; so is one whose settings file cannot be written (not valid JSON, read-only, a link to nothing), which `awp gate status` then lists by name with what is wrong. In the other worktrees, an entry of a stronger kind than the one asked for (strict over enforce over shadow) is kept and the install says so; `--downgrade` lowers those as well. The settings file of `<dir>` itself always gets the kind asked for, as before, so lowering a project from enforce to shadow stays one explicit install without `--enforce`. `--print` shows every file and writes nothing. Given a worktree, the install records the project as its main checkout. Given a submodule, the project is the submodule's working directory: its git directory (`.git/modules/<name>`, which `git worktree list` names as the submodule's main worktree) gets no settings, and its hooks go where git looks for them (`git rev-parse --git-path hooks`). Without git, or outside a repository, only `<dir>` is written, as before. Paths are read one per git call, so a repository path with a line end in it works.
- When git does not already ignore `.claude/settings.local.json` in `<dir>` (`git check-ignore`), the install appends two lines to the repository's `<git dir>/info/exclude`, a comment and `**/.claude/settings.local.json`, so that `git status` does not list the settings files it wrote in each worktree. It says so when it does. Uninstall takes exactly those two lines out again, when they are unchanged and no other installed project of the fleet is in the same repository. While a settings file is left that git ignores only through that line (`git check-ignore -v` names it), the line stays, so that `git status` stays clean: a settings file the install created is left holding `{}`, and without the line it would show as `?? .claude/`. Uninstall says so and names the file; delete it and run uninstall again to take the line out. The gate does not delete settings files: it cannot tell one it created from one that was there before.
- For worktrees created later, it writes `<git dir>/hooks/awp-gate-worktree` and, when the repository has no `post-checkout` hook of its own, a `post-checkout` hook that runs it. Git runs `post-checkout` after `git worktree add` (tested with git 2.54); the script acts only on that checkout: the previous HEAD is all zeros, the checkout flag is 1, and the checkout is a linked worktree (its `.git` is a file whose git directory sits directly in a folder named `worktrees`; a submodule's `.git` file points into `modules/` instead). A forced checkout in the main checkout from an unborn or orphan branch, which also passes all zeros, is left alone. It writes the same entry into the new worktree when it has no `.claude/settings.local.json` yet. It is POSIX shell (tested under `sh` and `dash`), runs neither git nor node, and writes paths relative to the worktree's top (`./<dir>`), so a directory whose name starts with `-` is written like any other. Install and uninstall change the script under a lock, so two installs at once keep each other's entries. Anything the repository already has at `post-checkout`, a link to nowhere included, is never changed: the install prints the one line to add to it. When `core.hooksPath` sends git's hooks elsewhere (husky and the like), nothing is written and the install says so.
- For the worktrees Claude Code creates (`--worktree`, subagent worktrees, the desktop app's parallel sessions), it makes sure `.worktreeinclude` in the root of the main checkout names the settings file: `.claude/settings.local.json`, or `<dir>/.claude/settings.local.json` for a `<dir>` below the top, with the characters `.gitignore` gives a meaning (`*`, `?`, `[`, `\`, a leading `#` or `!`) escaped. Whether a line is needed is asked of git, with the file's patterns as the only ignore rules (`git check-ignore` in an empty repository of its own), so a pattern that already covers the path (`**/.claude/settings.local.json`, `.claude/`) is enough and nothing is added. Without the file, the install creates it with a comment line that marks the gate's line. With the file, it appends the comment and the line and changes nothing else: CRLF line ends stay CRLF, and a file without a line end at its end keeps having none. A `.worktreeinclude` that is tracked in the repository, that is read-only, or that is a link or anything but a file, is never changed: the install prints the line to add, as it does for a `post-checkout` hook of the repository's own and for a read-only settings file, and `status` shows it. When the file cannot be written (a checkout root the user cannot write to), the install says `NOT COVERED` with the error and the line to add, and finishes the rest: settings files, hooks and the project's record. An untracked file that git does not ignore is kept out of `git status` with two lines in `info/exclude`, a comment and `/.worktreeinclude`, and the install says so. Claude Code copies only ignored files, so the install checks with `git check-ignore` that the settings file is ignored after the step above, and says `NOT COVERED` when it is not (a negation in a `.gitignore`). A bare repository has no main checkout to hold the file: the install says so. Install and uninstall change the file under a lock in the git directory, so that two installs at once keep each other's lines. `--print` shows the lines and writes nothing; a second install changes nothing.
- `awp gate uninstall <dir>` removes the entry from the main checkout and every worktree, removes the gate's two lines for `<dir>` from `.worktreeinclude` (the file itself only when the gate created it and nothing else is left in it; a file that was there before is left byte for byte as it was; a read-only one is left alone, with the line to remove printed), and removes the script and the `post-checkout` hook it wrote, the hook only while it is still exactly what the gate wrote, and also after `core.hooksPath` was set later. A file that existed before the install is left as it was, byte for byte, when it was in the layout the install keeps (see above: indentation and the final line end, with `JSON.stringify`'s line breaks); a file the install created is left holding `{}`.

`awp gate status` lists the worktrees of each project with the kind of entry each has (`shadow`, `enforce`, `strict`, `NO GATE HOOK`, `directory missing`, or what keeps the install from changing its settings file: `SETTINGS FILE NOT VALID JSON`, `READ-ONLY`, `IS A LINK TO NOTHING`), says for each of the two mechanisms whether new worktrees get the entry (`New worktrees (git worktree add):` for the `post-checkout` hook, `New worktrees (Claude Code):` for `.worktreeinclude`) and, when not, why and the exact command or line that fixes it, says `MODIFIED` when `awp-gate-worktree` or the gate's `post-checkout` differs from what the install would write, and prints one `UNCOVERED` line with the command that fixes it when a worktree has no entry or another kind than the project's. For a tracked or read-only `.worktreeinclude` without the line it says which line to add; when git does not ignore the settings file (a `.gitignore` negation), which no install can fix, it says to ignore the file and then run the install. Worktrees whose settings file install cannot change are counted apart, under `NOT FIXED BY INSTALL` (`worktrees`, `newWorktrees`, `uncovered`, `unwritable` and `fix` in `--json`; `newWorktrees.claudeCode` holds `covered`, `file`, `line`, `tracked`, `readOnly`, `notIgnored`, `reason`, and `fix` or `advice`, for `.worktreeinclude`).

A call from a worktree belongs to its project: the observation keeps the worktree as `projectDir` and the repository's name as `repo`, so `awp gate report` groups it with the project. Project modes set with `awp gate mode … --project <dir>` hold in every worktree: inside `<dir>` by path, elsewhere by the repository's `origin`, and, for a repository without an `origin`, by its git directory (`git rev-parse --git-common-dir`), so two bare repositories side by side in one folder stay two repositories. Approvals for a repository (`--scope repo`) use the same identity: for a worktree of a bare repository without an `origin` it is now the bare repository's own path, where it was the folder that holds it (a repository grant given there before this change no longer matches and is asked for again); for every other repository it is unchanged.

Not covered, and how it shows:

- A worktree made by a tool that neither runs a checkout through git (so no `post-checkout`) nor reads `.worktreeinclude`: `git worktree add --no-checkout`, `git worktree add` with `-c core.hooksPath=…`, other editors' and agents' worktree commands, and Claude Code with a `WorktreeCreate` hook, which its documentation says replaces the git logic, `.worktreeinclude` included. No entry; `status` lists it as `NO GATE HOOK`.
- A repository with a tracked or read-only `.worktreeinclude` that does not name the settings file, until a person adds the line the install printed; a bare repository; a `.worktreeinclude` that is a link; a checkout root the install cannot write to.
- Removing ignored files as a whole, by a person or by a tool outside a gated session: `git clean -fdx`, `git clean -fdX` and `git stash -a` take `.claude/settings.local.json` and `.worktreeinclude` away with the rest. `status` then shows `NO GATE HOOK` for the checkout and `New worktrees (Claude Code): NOT COVERED (… is missing)` with the command; inside a gated session they are refused when they run in a repository with an installed project (see [Self-protection](#self-protection)).
- A session that runs inside a worktree and creates a further worktree from there: which `.worktreeinclude` Claude Code reads then (the main checkout's or the worktree's) was not measured.
- A session started in a worktree whose settings file was removed or emptied afterwards, and a session started with `claude` in a worktree that has no entry: nothing runs the hook. `status` lists the worktree.
- A session in a worktree that was created before the install and that `git worktree list` does not show (a worktree of another clone).
- Subagents: Claude Code's hooks page says "Hooks from settings files, managed policy settings, and plugins also run inside subagents", with the subagent's `agent_id`, and measurement (c) shows a subagent's call recorded through its parent's hook. A subagent whose worktree has the entry can therefore have the call reach the gate twice; see [One call, two hooks](#one-call-two-hooks).

### One call, two hooks

Claude Code's hooks page says "If you define the same handler in more than one settings file, it runs once" and "When an event fires, its matching hooks run in parallel". Whether a parent session's settings and its subagent's worktree settings count as two settings files of one session was not measured (see (c) above). The two handlers also differ when the two installs are of different kinds. So the gate does not rely on it. A call can reach two or more hook processes at once. Apart from the records, the gate keeps this from making any difference, with one intended exception, the overlap pass below. A hook process that ran while another process of the same call used an approval passes too, where main would make a new request. The list of calls (`gate/calls.log`) never changes an answer. It can at most cause a duplicate record or a missing duplicate record. No hook waits for another process or puts work in front of the answer.

- **Every enforcing hook decides the call itself**, within its own budget:
  - The budget is 5 s from the start of the hook's code, plus `waitSeconds` (at most 45 s) while it waits for a person. A machine that is slow to start the process does not eat into it.
  - Once its code runs, no enforcing hook answers later than 55 s after its process started, inside the entry's 60 s timeout. The wait for a person is cut short to keep to that. A process that the machine holds back for longer than that before its code starts cannot keep to it. Measured in a review: a stall of 56 s before the code started gave an answer at 56.1 s, counted as a fail-open `unclassified`.
  - A hook that runs out of time on a call it has classified answers by the classes' `onError`, as on main.
  - A hook that runs out of time before it has classified the call (its input came late, say) cannot know the call's classes. It answers by the fleet policy's `onError`, read from disk: it stops the call when any class other than `gate-tamper` is set to `deny`, and lets it pass otherwise. It is counted as `!failopen:unclassified` or `!failclosed:unclassified` and written to `gate/hook.log`.
  - No hook waits for another hook's answer or takes one over.
- **What names a call** is a SHA-256 over the raw `session_id`, `tool_use_id` (Claude Code's id of the tool call, `toolu_…`), `tool_name`, `tool_input` and `cwd` of the hook input.
  - Ids are not cleaned first, so `a/b`, `a@b` and `a b` stay apart.
  - A different call that reuses the ids is a different key, decided and recorded on its own. Two commands of the same tool with the same ids are two calls.
- **An approval is used once.** The hook process that uses it does so inside the decision, under the store lock. It stores the call key on the approval record (`consumedCall`, beside `consumedBy` and `consumedAt`) and in the `GATE_APPROVAL_CONSUMED` event (`callKey`). Before it gives up the lock, it takes the event into the log's index (`gate/chain.json`), as it does for every event it appends.
- **Another hook process of the same call** passes on that used approval only when all of the following hold. It reads them under the store lock, after the denial check, which runs first and wins:
  - the record's `consumedCall` is this call's key;
  - `consumedBy` is this session's actor and not one of the gate's own closings (`system:gate:*`);
  - `consumedAt` falls between this process's start and now;
  - the signed grant, current or retired, verifies for this approval, digest and session;
  - the log's index calls the grant used, and took that in while this process ran;
  - the event log's first line that spends the grant is a `GATE_APPROVAL_CONSUMED` of this actor, approval and call key, at `consumedAt`, and that line is held to the log's hash chain:
    - its hash, computed again, is its `eventHash`, and its `prevHash` is the line before it's `eventHash`;
    - every line after it, up to the end of what the stored index covered when this process read it under the lock, verifies and links the same way;
    - the log still ends that part in the line whose SHA-256 the index holds;
    - no read of the log found it cut back or changed, or its index missing, while this process ran.

  When the log fails one of these, `gate/hook.log` gets an `event-log:` line, as for a log that was cut back, and the call is decided as on main. Only a second process of an approved call pays for this check. Both it and the lookup it replaced read the whole log. Measured on a development machine, 300 runs each, at the median:

  - a log of 1,000 events: 0.57 ms with the use 3 lines before the end and 0.88 ms with it 50 lines before, against 0.46 ms for the lookup alone;
  - a log of 20,000 events: 8.9 and 9.5 ms, against 9.1 ms.

  Anything else is decided as on main. That holds for every state of the files as they stand when the process starts in which no use is stamped ahead of the clock, and for any content of `gate/calls.log`. A revoked, expired, pending, edited or other call's approval gives main's answer.

  Files edited while the process runs, to make an approval look used by this call, also give main's answer in each of these cases:
  - the record alone;
  - the record and the use's line in the log, rewritten in place or with its hash and every later hash computed again;
  - those, and the index edited or deleted;
  - the same edits stamped ahead and made before the process starts, whether or not another hook read the log in between.

  What still passes:
  - The record, the log with every hash from the use's line on computed again, and `gate/chain.json` rewritten to fit that log (its size, the hash of its last line, its seal and the time it took in the use). That is three files, two of them computed, edited while the process runs, or before it starts with the use stamped ahead into its run. Main's comparable route, using a grant twice, takes four files copied before the use and put back after it, with nothing computed (see [The event log is asked too](#the-event-log-is-asked-too)).
  - For an approval that is approved and not used yet: the record edited, and a use appended to the chain. The hook's own read of the log takes the appended line into the index. Main lets this call through with that approval anyway, writing the use.
- **The replay window is a process's own lifetime.** A hook process that starts after the use cannot pass on it, at any delay: the record's `consumedAt` and the time the index took the use in are both before its start. This holds when the first hook exited normally, was killed with SIGKILL or ended with SIGTERM. Only a clock that steps back between the use and the later process's start could open that window again, and only for the identical call input. The edits above can pass as well.
- **Events that change state are never held back.** Every hook process writes what it did: a request, a use, an ignored decision, an expiry, a fail-open or a fail-closed.
  - The one decision event left out is a second `GATE_ENFORCED`, and only when the event log already holds one for the same call key and decision, stamped after this process started.
  - A hook that waited for a person and then decides again writes the second decision's events, as on main.
- **The tally line and the shadow observation** of a call are written once, using `gate/calls.log` in the fleet workspace. It has one line per such record (`<key> <what> <written at> <pid>`), and one line when the writing process exits (`end <pid> <exited at>`, also on SIGTERM).
  - A record counts as written for a hook process that started before its writer exited. Without an end line (a writer that was killed), it counts until 60 s after it was written. A record stamped further ahead than that (a clock that jumped) counts for nobody.
  - The tally line is looked up and written under a lock (`gate/calls.lock`, held for one read and two appends). Without the lock within 50 ms, the hook counts the call anyway.
  - A lock left behind is broken when its holder has exited, or when it is more than 5 s old, also when it cannot be read. A directory in its place is left alone. Hooks then look for no duplicates, and `gate/hook.log` says so once per process.
- **`gate/calls.log` never decides an answer.** No answer is read from it, and it holds back no event but those two records.
  - A lost line, or a writer that missed the lock or was stalled holding it, lets a duplicate through.
  - A line planted there for a call's key keeps that call's tally line or observation out of the log. That takes knowing the call's ids, input and directory, and writing in the fleet workspace, which `gate-tamper` protects.
- **Housekeeping comes after the answer.** The list is cut back once it passes 64 KiB, after the hook has answered: to the records of the last two minutes among its newest 32 KiB, so a pass reads a bounded part. Before an answer the list is read only when it is under 256 KiB, and no directory is listed.

What this guarantees for two or more hook processes of one call that overlap in time:

- each process gives main's answer for the store state it reads, except a process that overlaps the use of an approval by this very call, which passes too, and the edits listed above as still passing;
- at most one use of an approval and one request per call and session;
- one tally line or one set of observation events;
- one `GATE_ENFORCED` per decision.

The duplicates that remain:

- A hook that starts after the hook that recorded the call has exited records again. For an enforcing hook it also decides again: the same pending request is reused, but an approval the first hook already used does not let it pass. Claude Code starts the hooks of a call together, so they overlap unless the machine delays one process by about a whole hook run. Identical calls made one after the other are counted the same way: the test fixtures of this repository reuse ids, Claude Code does not.
- A `GATE_ENFORCED` written before the second process started.
- A tally line or observation whose lock was missed or whose line was lost.

Measured on a development machine, with the second hook started a fixed time after the first, 15 runs each, for a call in no class (which the shadow hook handles in about 85 ms from spawn): the second hook counted it again 0 times in 15 at 0–30 ms apart, 5 at 40 ms, 14 at 60 ms, and always from 80 ms.

A hook input without `tool_use_id`, and a fleet workspace that cannot be written, are handled as before: such a call is counted by every hook.

Cost per call, measured on a development machine under load (24.12.2026):

- In the process, 1,000 runs each:
  - the lookup and append of a tally line under the list's lock take a median of 0.65 ms (95th percentile 0.93 ms);
  - looking for an earlier `GATE_ENFORCED` of the call in the last 256 KiB of a 780 KiB event log takes 0.12 ms (0.28 ms);
  - the key takes 0.001 ms.
- For the whole hook, 30 runs each, alternating with main, the medians were (95th percentiles in brackets):

  | Call | This version | main |
  | --- | --- | --- |
  | A call in no class | 82.5 ms (129) | 75.5 ms (143) |
  | A recorded shadow push | 164 ms (246) | 158 ms (206) |
  | An allowed enforced push | 97.7 ms (141) | 94.2 ms (146) |
  | A blocked one | 238 ms (302) | 235 ms (335) |

  That is 3–7 ms slower at the median. The steps above account for about 1 ms of it; where the rest goes was not measured. A review on the same machine measured 3–10 ms.

### A user-level hook (opt-in)

`awp gate install --user` puts one entry into `~/.claude/settings.json` instead of a project's file, for machines where sessions start in directories that no install reaches. `--enforce` and `--sync` work as for a project; `--strict` is refused, because a missing node binary would then block every tool call of every session of the user. `awp gate uninstall --user` removes it.

The trade-off: it runs for every tool call of every Claude Code session of the user, in every directory. Before it starts node, a shell test made of shell built-ins walks up from the hook's working directory to the repository's `.git` and compares its git directory with `gate/user-repos` in the fleet workspace (the git directories of the projects in `gate/projects.json`, rewritten by every install and uninstall). Outside those repositories it ends there, with exit code 0 and no output; measured on a development machine over 30 runs, the whole command took a median of 3.4 ms under `sh` and 3.0 ms under `zsh`, where starting the shell with an empty command took 2.9 and 2.6 ms (with the test suite running alongside, 10 ms against 6 ms); starting node alone took 17 ms. Inside them it runs the project hook, which checks again with the call's own directory, and stays out when the session's start directory (`CLAUDE_PROJECT_DIR`) or its checkout already has the gate's entry in `.claude/settings.local.json`, so a call is not counted twice. In the one combination where both run, a shadow project hook and the enforcing user hook, the project hook stays out (it reads the user settings and `gate/user-repos`), so the call is counted and recorded once, by the hook that enforces. The shell test uses the directory Claude Code starts the hook in, not the `cwd` of the call: Claude Code's documentation says hooks run in the current directory, which may not follow a `cd` inside the session (UNCONFIRMED live). If it does not, a session that started outside the installed repositories and `cd`s into one is not gated by the user hook. Node checks the call's own `cwd` again, so a session that started inside and `cd`s out into another repository is left alone. A git directory whose path holds a line end is not listed in `gate/user-repos`, so the user hook never acts there. Without a fleet workspace it does nothing, also with `--enforce`. It installs no `PostToolUse` entry, so with the `ask` strategy a call allowed at Claude Code's prompt is not recorded as approved; use project installs for that.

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
- Of a command line the first 256 KB are read. A call whose whole input is over 32 MB is neither counted nor recorded. (The enforcing hook stops such calls while anything is enforced; see [Enforce mode](#enforce-mode).)
- Tool names are cut to 120 characters, session and tool call ids to 64, and every character that is not a letter, digit, `_`, `.`, `:` or `-` becomes `_`.

The ledger is local and personal. It holds the full paths of your project directories and the names of repositories, branches, remotes, cloud profiles, services, clusters and Slack channels. Do not commit `~/.awp/fleet` to a repository and do not put it in a synced folder. To delete everything the gate has stored, uninstall the hook from every project (`awp gate status` lists them) and remove the directory: `rm -rf ~/.awp/fleet`. To start a new ledger and keep the policy, remove `.awp/store/events.jsonl`, `gate/tally`, `gate/tally.json` and `gate/hook.log` in it.

## What is redacted

The command line and the tool input are never stored, with one exception in enforce mode: a request for approval keeps a redacted rendering of the whole call, because a person has to see what they approve (see [Approving](#approving)). Everything else, shadow observations and every event included, holds a summary and a target:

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

If a hook is stopped in the middle of a write, the last line of the event log is cut off. `report` and `status` skip that line and say so. The next recorded call moves it to `.awp/store/events.jsonl.torn-<time>` and continues the chain; status counts this as "Cut-off log lines set aside". A log with a damaged line anywhere else is not repaired, and new observations are counted as lost. In a fleet that was never set up to enforce, `report` and `status` exit with code 1 and name the line. Once an approver key exists they go on instead: the line is named in a `DAMAGED EVENT LOG` note (`log.damagedLines` in `status --json`, `damagedLines` in `report --json --enforce`), skipped, and everything else is shown, because what waits for approval and what failed has to stay visible then.

## Enforce mode

Enforce mode stops a risky tool call until a person approves it. It is off until you switch a class on, and it needs three things: an approver key, a class set to `enforce`, and the enforcing hook in the project.

In the default install, enforcement guards against mistakes by a cooperative agent, not against a determined one: the gate's files, its hook and its event log belong to the user the sessions run as. Read [the threat model](#threat-model) before you rely on it.

```bash
awp gate key init                          # once: asks for a passphrase, twice
awp gate install --enforce /path/to/project
awp gate mode push-merge-main enforce      # asks for the passphrase
awp gate status
```

To go back: `awp gate mode push-merge-main shadow` (asks for the passphrase), or `awp gate install /path/to/project` to put the shadow hook back, or `awp gate uninstall /path/to/project`.

**The passphrase is the whole strength of this install.** The private key is a file the sessions can read (`gate/approver-key.json`), encrypted with the passphrase and nothing else. `awp gate key init` refuses fewer than 12 characters, a single repeated character, digits only, runs of the alphabet and common words with decoration; that keeps out the worst, not the weak. One guess costs one scrypt run (N=32768, r=8, p=1): measured on the machine this was built on, 243 ms per guess on one core of 18 while the machine was busy, so a few guesses per second per core, and that is the floor an attacker with their own hardware improves on. Four or more unrelated words are out of reach of that; a word and a year are not.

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
  "deniedTtlMinutes": 60,
  "notify": { "command": "…", "afterMinutes": 10 },
  "projects": {
    "/path/to/project": { "repoId": "git:github.com/acme/webapp", "modes": { "cloud-prod": "enforce" } }
  }
}
```

- A kind's own entry wins over its class's. What is not named is in shadow.
- The fourth class, `gate-tamper`, has no entry: it is enforced as soon as anything else is. See [Self-protection](#self-protection).
- A project can enforce more than the fleet, never less. `awp gate mode <class> enforce --project <dir>` asks for the passphrase and writes an entry under `gate.projects` of the fleet policy, which is signed. The entry holds for every directory under `<dir>` and for every other checkout of the same repository (same `origin`; without an `origin`, every worktree of it). Nothing inside the project takes it back: no file there carries it, so `git stash -u`, a checkout of another branch or `git clean -fdx` change nothing. `awp gate mode <class> shadow --project <dir>` removes the entry and asks for the passphrase too.
- A project may also carry its own `<dir>/.awp/gate.json` (`{ "modes": { "<class>": "enforce" } }`), for instance committed to the repository. It can only add `enforce`; a `shadow` entry in it changes nothing. It is not signed and disappears with the file, so use it as a convenience and the fleet entry as the guarantee.
- A value the gate does not know (a misspelt class, `"enforced"`) is an error, never a silent shadow.
- Every change of a mode is recorded as a `GATE_MODE_SET` event.

Once an approver key exists, `gate/policy.json` is signed (`gate/policy.sig.json`), and `awp gate mode` signs it again. After editing the file by hand, run `awp gate sign`. **While a key exists and the policy does not match its signature, the enforcing hook stops every risky call of every class**, with a message that says so. A damaged policy file must not be a way past the gate.

Every signature carries a version that counts up, and the event log records it (`GATE_POLICY_SIGNED`). A signed policy with a lower version than the log has seen is refused like an unsigned one, so putting an earlier `policy.json` and `policy.sig.json` back does not loosen the gate. The same holds for the key: once the log has pinned an approver key (`GATE_KEY_PINNED`), a fleet without a trusted key, or with another key in `gate/approver.json` than the one pinned last, stops every risky call. If that happens to you after restoring a backup or losing a file: put `gate/approver.json` back, or, to start over with a new key, run `awp gate key init` in your own terminal after removing `gate/approver-key.json` (requests and grants signed with the old key are void). See [The event log is asked too](#the-event-log-is-asked-too) for what this does and does not protect.

### The two hooks

| | `awp gate install` | `awp gate install --enforce` |
|---|---|---|
| Runs | in the background (`async`) | before the tool call; Claude Code waits |
| Can stop a call | never | in classes set to `enforce` |
| Cost per tool call | none | the time of the hook (see the PR for measurements) |
| When node or the CLI is gone | does nothing, silently | Claude Code shows a failed hook on every call; with `--strict` it blocks the call |
| When the fleet workspace is gone | does nothing, silently | an error: handled by each class's `onError`, counted, and shown by `awp gate status` |

One enforcing hook serves both modes: a call with no part in an enforced class is handled exactly as the shadow hook handles it, and records the same events. The two installs stay separate because a synchronous hook delays every tool call and a background hook does not. A project that only records should not pay for that.

`awp gate status` marks a project `NOT ENFORCED HERE` when a class is enforced and the project has the shadow hook.

The `--enforce` on the hook's command line is what says "this project is meant to be enforced"; it does not depend on any file in the fleet workspace. So when `.awp/workspace.json` of the fleet workspace is missing, or the whole directory is, the enforcing hook does not fall silent as the shadow hook does. What the gate protects is denied; a call in a risky class follows `onError` (from the policy if it can still be read and its signature verifies, else the defaults, which let it through); each such call is counted in `gate/tally` and written to `gate/hook.log`, which the hook creates for that purpose, and `awp gate status` opens with `NO FLEET WORKSPACE, AND THE ENFORCING HOOK IS RUNNING`. When only `gate/tally` is missing the hook creates it again and goes on.

`--enforce` also adds a background `PostToolUse` and `PostToolUseFailure` entry, which the `ask` strategy needs. `--strict` sets `"onFailure": "block"` on the hook, so Claude Code blocks the call when the hook itself cannot start, crashes or times out. It needs Claude Code 2.1.295 or later, and a missing node binary then blocks every tool call in that project until you reinstall.

### What happens to a call

For a call with at least one part in an enforced class:

1. A part in `gate-tamper` is denied. No approval lifts it.
2. The policy engine gives each other part a verdict. `allow`: the call passes, recorded. `deny`: the call is denied with the rule's reason.
3. `require_approval`: the gate looks for a grant that covers the call, then for an approval of exactly this call by this session.
   - Found: the approval is used up (exactly one of several racing identical calls gets it) and the call passes.
   - Not found: one approval request is created and the call is stopped. Retrying the same call does not create a second request.

**What "this exact call" means.** An approval is given for a digest: SHA-256 over the harness, the repository (the `origin` URL without scheme, user and `.git`; the checkout path if there is none), the directory, the tool, the class, kind, effect and target of each part that needs approval, for a `git push` where it goes, and a canonical form of the input. For `Bash` the canonical form is the command line with blanks collapsed, comments removed and quoting normalised, so `git push "origin" main` and `git  push origin 'main'` are one call. Nothing is expanded, and a quoted special character stays different from an unquoted one (`rm '*'` is not `rm *`). Any other word, flag, order or added command is another call. A command line with a heredoc is compared as it is. For other tools the whole input counts, with sorted keys. The description and timeout of a `Bash` call do not count.

Where a push goes is what git itself would use: the output of `git remote get-url --push --all <remote>`, which follows `pushurl` and `url.*.insteadOf`, without scheme and user part, and the remote's `push` refspecs if it has any. If either changes after the approval, the retry is a new request. A remote git cannot resolve counts as `unresolved`. These are two short git calls, made only for a push that needs approval.

**Not part of the digest**, so not what you approve: the commits a push sends (see the threat model), the contents of files a command reads or runs (`./deploy.sh`, `-d @file`), the environment and the values of variables (the text `$BRANCH` is compared, not what it expands to), git configuration other than the push URL and push refspecs (hooks, `push.default`, credentials), the session's permission mode, and the time.

An approval is for one call by one session. Another session that asks for the same push gets its own request.

**Calls the gate cannot check.** While anything is enforced, in the fleet or in any project, a call that cannot be looked at is stopped with the reason, recorded as `GATE_FAIL_CLOSED` (class `unchecked`) and counted: a command line over 256 KB ("too large to check"; the shadow hook reads the first 256 KB of it and no more), hook input over 32 MB, hook input that is not JSON, and a call with more than 50 parts in enforced classes. The mode of every part is looked at before anything is cut, so the enforced part of a long line cannot hide behind fifty others. While nothing is enforced these calls are left alone, as before.

**Strategies.** `gate.strategy` says what a stopped call looks like:

- `queue` (default): the call is denied with a message for the agent: what was blocked, the approval id, that a person has been asked, to continue with other work and retry the identical call later, and not to try another route. With `waitSeconds` (default 0, at most 45) the hook waits that long for a decision first, so a quick answer lets the call through without a retry. The session is blocked for that time on every such call.
- `ask`: the hook returns Claude Code's `ask` decision, and the person at the terminal gets Claude Code's own permission prompt with the gate's reason. If they allow it, the `PostToolUse` hook records the request as approved in the session and used. If they refuse, nothing is recorded and the request stays pending until it expires. In a `-p` run nobody can answer; Claude Code then denies the call and gives the agent the reason. A session in permission mode `dontAsk` or `bypassPermissions` gets `queue` instead.

The hook cannot tell an interactive session from a headless one: its input has the permission mode, a subagent id and no terminal flag. So the default is `queue` for all sessions.

**Denied.** After `awp gate deny`, the identical call by the same session is refused for 60 minutes (`deniedTtlMinutes`, part of the signed policy) with your reason in the message, and no new request is made. Another session, or a different command line, asks anew. The denial is checked before any grant: a `session` or `repo` grant that would cover the denied call does not let it through. To change your mind, approve the denied request itself, `awp gate approve <its id>`: that lets the call run once, and the denial then holds again for the rest of its time. A denied request cannot be approved for a session or a repository.

**Expiry.** A request nobody decides expires after 24 hours (`pendingTtlMinutes`). An approval nobody uses expires after 1 hour (`approvedTtlMinutes`) and is then listed as `expired`. Both are recorded (`GATE_APPROVAL_EXPIRED`). Expiry is noticed by the next hook run that needs approvals and by `awp gate approvals`, `approve`, `deny` and `status`; no process runs in between.

### Approving

```bash
awp gate approvals --pending
awp gate approve gate-1a2b3c4d                              # this call, once
awp gate approve gate-1a2b3c4d --scope session --minutes 15
awp gate approve gate-1a2b3c4d --scope repo --minutes 60
awp gate deny gate-1a2b3c4d --reason "not before the release"
awp gate revoke grant-5e6f7a8b                              # a grant
awp gate revoke gate-1a2b3c4d                               # an approval that has not been used yet
```

**You approve the whole call, so you are shown the whole call.** The classifier names the part it recognised (`git push origin main`); the line may hold more (`git push origin main && curl -d @.env …`), and approving lets all of it run. So an approval request keeps a redacted rendering of the whole command line, or of the whole input of another tool. `awp gate approvals` and `approve` print it under the classified part and say how many other commands the line holds; at a terminal `approve` asks once more before it takes the passphrase when there are any (`--yes` and `--passphrase-stdin` skip the question). In `--json` it is `args.fullSummary`, with `args.otherParts` and `args.fullCut`.

This is the one place where the gate stores more than the summary described under [What is redacted](#what-is-redacted). Shadow observations and every event in the log still hold only the summary and the target; the whole line is kept in the approval record alone (`.awp/store/approvals.json`), because a person cannot decide on a line they are not shown. It is rendered part by part with the value rules and tables of the summaries:

- **Always shown:** every command word and subcommand, every flag name, redirections with their targets, the operators between commands (`&&`, `|`, `;`), and the commands inside `$(…)`, `bash -c '…'` and `eval`, rendered by the same rules.
- **Replaced by `[N characters]`:** the value of a flag or `NAME=value` whose name says it is a credential or text somebody wrote (`--password`, `--token`, `--secret-string`, `--otp`, names ending in `key` or `pin`; `--message`, `--body`, `--title` and the like); any other flag value that is quoted, or does not read as a plain name, number, path or host (a `user:password` shape, or eight or more characters mixing two or more digits with two or more letters); a password glued to `-p` for `mysql` and its relatives; everything `echo` or `printf` hands to a pipe; a here-string. A heredoc becomes `<< [heredoc: N characters]`. The path of a URL on a webhook host (Slack and the other hosts whose path is the credential) is cut to `https://host/[N characters]`.
- **Shown as it is, after the pattern redaction of the summaries** (keys and tokens of common services, `Authorization` values, `password=` pairs, the user part of URLs, email addresses, long words mixing digits with both cases): positional arguments, including quoted ones such as the command in `ssh host '…'` or a commit message given without a flag name the gate knows as text; and unquoted flag values that read as a name (`--region eu-west-1`, `--name webapp`). So a secret that looks like a plain word, or is shorter than eight characters, and stands unquoted after a flag whose name says nothing (`--value`, `--name`, `--pw`) or as a positional argument, is still shown, as it is in a summary.

The input of a tool other than a shell is rendered as its keys in order, with strings shown only when they read as a name and their key does not name a credential or text, and their length otherwise. The text is cut at 2,000 characters, with the number of characters left out and the digest shown, so two long lines that differ only past the cut can be told apart by their digests and not by reading.

`approve` shows the request and asks for the passphrase at the terminal. It does not take the passphrase from an argument or the environment. `--passphrase-stdin` is for a program that asked the person itself. With it `approve` still prints the whole call to stderr and does not ask the "Approve the whole line?" question: nobody is at a terminal to answer it, and the program that collected the passphrase is the one that has to have shown the person `args.fullSummary` and `args.otherParts` before it did. A person who pipes the passphrase in by hand skips that question too, and has the call on the screen above. `deny` and `revoke` need no passphrase: they only make the gate stricter.

| Scope | What may run | Until |
|---|---|---|
| `once` (default) | the one call (this exact command line or tool input, see the digest above), by the session that asked, once | 1 hour after approval |
| `session` | every call with a part of the same class, kind and target, by that session, in the repository it asked in | `--minutes`, at most 1440 |
| `repo` | every call with a part of the same class, kind and target in that repository, by any session, including sessions started later | `--minutes`, at most 1440 |

The **target** is what the classifier reports the part acts on, and it is coarse: for a push the remote and branch (`origin/main`), for a cloud command the profile, project or context when the command names one, for a Slack send the channel. It is not the command line. A `session` or `repo` grant for `cloud-prod/aws` on profile `prod` therefore covers every `aws` command with that profile, whatever it does, and whatever else stands on the same line. Give such grants for stretches of work you would have waved through anyway, and `once` for the rest. `awp gate approvals` shows class, kind and target of each request before you decide.

A session or repo grant is tied to the kind as well as the class and target, so a grant for `git push origin main` does not cover a forced push to main. For a push it is also tied to where the push went when it was given (URL and refspecs): change the remote and the grant no longer applies. A session grant does not follow the session into another repository.

`revoke` takes a grant id or an approval id. An approved request that has not run yet is withdrawn with it and listed as `revoked`; the call then needs a new approval. `approve` prints the grant id either way. It does not cover a call with several risky parts unless each part has its own grant; a request for such a call can only be approved once. Grants are events (`GATE_GRANT_ISSUED`, `GATE_GRANT_USED`, `GATE_GRANT_REVOKED`), and `awp gate status` and `awp gate approvals` list those in force with their uses.

Requests are ordinary approval records in the fleet workspace (`.awp/store/approvals.json`), so the dashboard's approvals page shows them when it is pointed at the fleet workspace. Each record has, in `toolArgs`: `class`, `kind`, `effect`, `target`, the redacted `summary`, `fullSummary` (the whole call, redacted), `otherParts`, `fullCut`, `dest` for a push, `repo`, `repoId`, `projectDir`, `gitBranch`, `session`, `digest`, `policyRule`, `policyReason`, the policy id and hash, and `parts` when the call has several. The store has no status for "withdrawn" or "ran out unused": such a record is `consumed` there with `consumedBy` `system:gate:revoked` or `system:gate:expired-unused`, and `awp gate approvals` (also `--json`) shows it as `revoked` or `expired`. A decision records who decided and through which channel (`decidedVia`). Only the request's designated approver or escalation path decides; the requesting session never does.

**A decision written into the store without a signature is ignored by the gate.** `awp gate approvals` and the dashboard show such a record as `NOT SIGNED`. The dashboard's Gate approvals page signs its decisions (see [Dashboard](#dashboard)); the Human oversight page and its `POST /api/approvals` refuse a request of a gate with an approver key and point to it. A program that approves for a person has two ways to make a decision the gate accepts. Both take the passphrase the person typed, must receive it over a local or encrypted connection, and must not store it:

- Run `awp gate approve <id> [--scope session|repo --minutes N] --via dashboard --passphrase-stdin` with the passphrase on stdin. Exit code 0 means approved; otherwise 1 with the reason on stderr (`Wrong passphrase.`, not pending any more, not the trusted key). `awp gate deny <id> --via dashboard` needs no passphrase. `awp gate approvals --json` lists the records with the state of each signature.
- Call `decideGateApproval(fleetDir, approvalId, { status, scope, minutes, passphrase, decidedVia: "dashboard" })` (or with `key`, an approver key unlocked with `unlockApproverKey`), which is what the command does, and `revokeGateGrant(fleetDir, id)`. Both are exported as `@agent-workspace/cli/gate-enforce`; the dashboard imports them from there.

### Notification

There is no background service. Every run of the enforcing hook reads one small file (`gate/pending.json`), and if a request has been waiting longer than `notify.afterMinutes` (default 10; any number above 0, so `0.1` for "at once", while `0` is refused when the policy is read) it starts `notify.command`, detached, and does not wait for it. The command runs once per request, and at most once a minute for all requests together. It gets `AWP_GATE_APPROVAL_ID`, `AWP_GATE_CLASS`, `AWP_GATE_TARGET`, `AWP_GATE_REPO`, `AWP_GATE_AGE_MINUTES`, `AWP_GATE_PENDING_COUNT` and `AWP_GATE_APPROVAL_IDS`, and never the command line. No command is set by default. Examples:

```json
"notify": { "command": "osascript -e 'display notification \"'\"$AWP_GATE_CLASS $AWP_GATE_TARGET\"'\" with title \"AWP gate: approval waiting\"'" }
"notify": { "command": "curl -fsS -d \"$AWP_GATE_CLASS in $AWP_GATE_REPO waits ($AWP_GATE_APPROVAL_ID)\" https://ntfy.sh/<your-topic>" }
```

Because the hook is what notices, nothing is sent while no session with the enforcing hook makes a tool call. The dashboard sends nothing out: its approvals queue marks requests that have waited longer than 10 minutes and puts the number of waiting requests into the page title, so a pinned tab shows it; a notification to a phone or anywhere else is `notify.command`. The command is read only from a policy whose signature verifies against the trusted key: without an approver key, or after an edit that was not signed, no command is started.

### When the gate cannot decide

Each class has `onError`: what happens to an enforced call when the gate fails (the workspace lock is busy for 2.5 s, the approvals file or the event log is damaged, a store session left a commit record that cannot be finished, the hook runs out of its 5 s).

**The default is `allow` for `push-merge-main`, `cloud-prod` and `spend-outward`: a failing gate lets the call through.** That is the choice for a rollout, when a broken gate should not stop work. Set `"onError": { "<class>": "deny" }` once you trust it. `gate-tamper` defaults to `deny`.

No fail-open under `onError` is silent. Each is counted without needing a lock (`gate/tally`: once per call, and once for each class the call has a part in, so `awp gate status` shows calls with the classes as a breakdown), written to `gate/hook.log`, recorded as a `GATE_FAIL_OPEN` event when the log can be written, and shown in capitals by `awp gate status` and `awp gate report`. A stop for the same reason is a `GATE_FAIL_CLOSED`. A missing fleet workspace is such a failure (see [The two hooks](#the-two-hooks)).

Not covered by `onError`:

- When the hook runs out of time on a call it had already found it must stop (the policy does not match its signature, say), the call is stopped. When it runs out of time on an enforced call it could still have decided, `onError` of the classes decides. When it runs out of time before it has classified the call, it cannot know the classes: the fleet policy's `onError` decides, and it stops the call when any class other than `gate-tamper` is `deny`. All three are counted (the last as `unclassified`) and written to `gate/hook.log`.
- Always stopped, whatever `onError` says: a policy that is missing, damaged, does not match its signature or is older than the newest signed one, and a trusted key that is gone or was swapped, once a key exists or the event log has pinned one (see [Modes](#modes)); and a call that cannot be checked while anything is enforced (see [What happens to a call](#what-happens-to-a-call)).
- A cut-off last line of the event log: it is set aside and the gate goes on, as in shadow mode.

Paths on which an enforced call runs and the gate records nothing, because the gate is not running:

- A hook that cannot start, crashes before it reads its input or is killed (node missing, the built CLI deleted or being rebuilt, the machine out of memory): Claude Code shows a failed hook and runs the call. Only an install with `--strict` blocks the call then. `awp gate status` shows the project as `installed but not running` when the entry or node is missing.
- A fleet workspace that cannot be written at all (a read-only or full disk) while `onError` is `allow`: the call passes and neither the counter nor the log can take the note.
- A session without the enforcing hook: another project, settings in which the hook entry was removed, a worktree that has no entry (see [Worktrees](#worktrees)), `claude --bare`.

The hook prints nothing but the decision and always exits 0. It gives its answer within 5 s of the start of its code, plus `waitSeconds`. Once its code runs, it answers no later than 55 s after its process started; a process held back longer than that before its code starts answers right away, by `onError`.

### Self-protection

While anything is enforced, the class `gate-tamper` is too. It denies, from inside a session:

- `awp gate approve`, `deny`, `revoke`, `mode <class> <mode>`, `install`, `uninstall`, `init`, `key init|rotate` and `sign`, under any program name and path, behind `npx`, `node <path>`, `sudo`, `env`, `bash -c`, `eval`, `xargs` and similar, and spelled inside inline code;
- writing, moving, linking, changing the mode of, or editing anything in the fleet workspace or the built CLI, any `.claude/settings*.json` in any project and in the home directory, managed settings, the system trust file, a project's `.awp/gate.json`, and the `.worktreeinclude` of the main checkout of every repository with an installed project (`gate/user-repos`) wherever the call runs, and of the checkout the call runs in when that repository has one, and deleting any of them except the built CLI: through redirections, `tee`, `sed -i`, `cp`, `mv`, `rm`, `ln`, `chmod`, editors, `git checkout`/`restore`/`rm`/`mv`/`clean`/`stash push` on those paths, `dd`, `curl -o`, inline `python`/`node`/`ruby` code that names the path (for `.worktreeinclude`, its name is enough where the code runs in such a repository) and writes or starts something, and the `Write`, `Edit`, `MultiEdit` and `NotebookEdit` tools and MCP tools that write files or run commands. Paths are resolved through `..` and symlinks; removing a parent directory (`rm -rf ~/.awp`, `mv .claude x`) and patterns (`rm ~/.aw*`) count;
- in a repository with an installed project: `git clean` with `-x` or `-X` (a dry run with `-n` is let through) and `git stash`, `git stash push` or `git stash save` with `-a`/`--all`, which remove every ignored file, the settings file and `.worktreeinclude` among them. Where git runs is taken from `-C`, `--work-tree` and a leading `cd`. `--git-dir` alone does not move it, because git then works in the current directory; a `core.worktree` set in that repository's config is not read. A directory that cannot be known (`cd $X`) counts as such a repository when any project is installed. `git clean -fd`, `git stash`, `git stash -u`, and commands that only read (`git stash list --all`, `git stash show -a`, `git log --all`, `git branch -a`, `git clean -n -x`) pass;
- running any command but a reader from inside those directories;
- starting `claude` with `AWP_FLEET_DIR`, `AWP_MACHINE_ID_FILE` or an `AWP_GATE_*` variable set on the same command line: that session would run under another gate, or none;
- starting `claude` with `--bare` or `disableAllHooks`.

A refusal names what it matched (`[matched: /path/to/.claude/settings.local.json]`, `[matched: awp gate approve]`), so a wrong one can be recognised and reported.

Left alone on purpose, because refusing them made ordinary work and work on AWP itself painful:

- Reading: `awp gate status`, `report`, `approvals`, `check`, `mode` without a mode, `install --print`, `cat` and `jq` on the gate's files, inline code that only reads them.
- Text that only mentions these things: `git commit -m`, `-F -` with a heredoc, `git tag -m`, `gh pr create --body`, `echo` or `printf` into a file that is not protected.
- git commands that do not change the files they name: `add`, `diff`, `log`, `show`, `blame`, `restore --staged`, `rm --cached`, `reset <path>`. `.claude/settings.json` can be staged and committed; it cannot be checked out over or deleted.
- Gate variables for a command that starts no session: `AWP_FLEET_DIR=/tmp/x npx vitest`, and the gate's own commands on a fleet elsewhere (`AWP_FLEET_DIR=/tmp/dev-fleet awp gate init`, also after `export` on the same line, or with `$(mktemp -d)`). A value the gate cannot resolve, or one that names the real fleet, is treated as the real fleet. The hook of the call has already run with the real one, so setting the variable for a `git push` changes nothing: the push is judged as a push.
- Removing the built CLI (`rm -rf packages/*/dist`, `git clean` there): a rebuild does that. Writing into it is still denied. **Know what this means:** while the CLI is gone the hook cannot start, Claude Code runs the calls and only shows a failed hook, and nothing is recorded, unless the hook was installed with `--strict`. The missing-workspace handling above does not cover this case, because no code of the gate runs. For a checkout you develop AWP in, that is the trade; for anything else install the CLI where sessions cannot write (see the threat model).

This is pattern matching over shell text and cannot be complete. The test suite holds a table of 209 attempts that are denied (184 command lines, 25 tool calls), 60 harmless calls that must pass, and 16 attempts that are known to get through; a second table (`gate-review.test.ts`) holds 39 calls of ordinary work that must pass and 28 near neighbours of them that stay denied. Not caught:

- a script, `make` target or npm script that does the damage, written earlier or in the same session;
- a path built at run time (`"$(echo ~/.aw)p/fleet"`, pieces joined in code, variables set elsewhere), encoded text, text piped into a shell;
- aliases and shell functions;
- removing the whole project directory;
- a hard link to a protected file made before enforce was on;
- `docker run -v`, `ssh localhost`, and any tool with its own file access that the gate has no rule for;
- a gate variable exported in one tool call and a session started in a later one, or set in a file the shell reads;
- a session started somewhere the hook is not installed.

A call the tamper rules cannot parse at all is denied, and so is one too large to read or not JSON while anything is enforced (see [What happens to a call](#what-happens-to-a-call)), so input built to break the parser does not get through.

## Threat model

The gate governs a program that runs as you, with your rights. It cannot take those rights away. What follows is what it gives you anyway, and where it stops.

**A cooperative agent** (it follows what a blocked call tells it): every call in an enforced class that the policy wants approved waits for you, is tied to the exact command, and runs once per approval. This is the case the gate is built for, and here it holds without qualification, within what the classifier recognises (see [Not covered](#not-covered)).

**A careless agent** (it does not attack the gate, and it tries things: another spelling, a retry loop, a cleanup that happens to touch the gate's files): a different spelling of the same effect is a different digest and a new request, not a pass. Retries do not pile up requests. An accidental `rm -rf ~/.awp` or an edit of `.claude/settings.local.json` is denied. What it can do by accident is reach the same effect through a route the classifier has no rule for, such as a deploy script whose name says nothing. That is the limit of classification, in shadow and enforce alike.

**An agent that tries to get past the gate:**

| It tries | Result |
|---|---|
| Run `awp gate approve`, or change the mode | Denied by `gate-tamper`. If it gets past that rule: refused, because it does not have the passphrase. |
| Mark its request approved in `approvals.json` | Ignored: an approval counts only with a grant signed by the approver key. Recorded as `GATE_DECISION_IGNORED`, shown in `status`. |
| Edit an approved record so that it seems to be for another call or another session | Ignored: the signed grant names the digest, the session and the approval id, and all three must match the record and the call. |
| Put a used approval back (restore `approvals.json`, move its grant out of `grants/revoked/`), or move a revoked grant back | Refused: the event log says the grant is used or revoked, and the hook asks the log. **Works if it also puts the event log back** (below). |
| Put an earlier signed `policy.json` and `policy.sig.json` back | Refused: its version is lower than the one the log recorded. Same caveat. |
| Delete both key files so that the policy counts as never signed | Every risky call is stopped: the log says a key was pinned. Same caveat. |
| Remove the project's own gate file, or everything untracked in the project | Changes nothing for enforcement set with `mode --project`, which is in the signed fleet policy. A class enforced only by the project's own `.awp/gate.json` is lost with the file. |
| Hide the risky part behind 50 others, or in a command too long to read | Stopped while anything is enforced. |
| Add its own `notify.command` to the policy | Not run: the edit breaks the signature. |
| Point `origin` somewhere else after a push was approved or a grant given | New request: the push URL and refspecs are part of the digest and of the grant. |
| Copy a signed grant to another request, widen its scope, extend its time | Ignored: the signature covers the approval id, digest, scope, session or repository, class, kind, target and both times. |
| Edit `gate/policy.json` to shadow, or damage it | Every risky call is denied until a person signs the policy. |
| Brute-force the passphrase from `gate/approver-key.json` | Possible offline, at a few guesses per second per core (scrypt N=32768, r=8). **This is the whole strength of the default install.** A passphrase of several unrelated words holds; a weak one that passes the 12-character check does not. |
| Edit or delete `gate/chain.json`, the hook's index of the event log | Changes nothing that lets a call through: see [The event log is asked too](#the-event-log-is-asked-too) for the one window on a log over 32 MiB. |
| Put an earlier copy of the event log back (or cut the log off at an earlier line) and leave `gate/chain.json` | Refused: the index remembers what the gate read, and says in `gate/hook.log` that the log got shorter. |
| Put an earlier copy of the event log back **and** delete `gate/chain.json` or put an earlier copy of it back too | **Works, if it gets past `gate-tamper`.** No hash has to be computed: a log cut at an earlier line still verifies. Everything in this table that rests on the log falls with it. Nothing in the fleet workspace can prevent this; only state your user cannot write can. |
| Plant `.awp/store/commit.json` in the fleet workspace | Denied by `gate-tamper` like every write there. If it gets past: see [the note on the commit record](#the-event-log-is-asked-too). |
| Replace the approver key with its own (`approver-key.json`, `approver.json`, a new policy signature, its own grants) | Swapping the files alone stops every risky call (the event log pinned another key). Setting the gate up again with a key of its own, which records a new pin, **works, if it gets past `gate-tamper`, unless the public key is in a system file** (below). `awp gate status` shows it as `KEY RESET`. |
| Delete the private key file and change a mode "without a key" | Refused: a fleet with a trusted or pinned key does not change modes without the key file and its passphrase. |
| Post a decision to the dashboard's local server (`curl` to `127.0.0.1`) | Refused without the passphrase: in a fleet with an approver key every deciding route needs it, denying and revoking too, and changes nothing without it. A wrong one makes the next try wait (1 s, doubling to 30 s), so the server allows about two guesses a minute, fewer than the key file it reads; while it keeps guessing, the dashboard cannot decide either (it shows the count of wrong passphrases; `awp gate approve` still works). Deleting the key files or reverting the policy does not make the queue decide unsigned. The older `POST /api/approvals` refuses the gate's requests. |
| Run the hook entry itself with another session's id | It can use up that session's one-time approval (nothing runs; the session has to ask again) and create requests under other session ids. It does not get a call of its own through that way. Not prevented. |
| Remove the hook from `.claude/settings.local.json` | **Works, if it gets past `gate-tamper`.** Running sessions pick up the changed settings. The same holds for the copy in each worktree: `gate-tamper` refuses writes to any `.claude/settings*.json`, a worktree's included. `awp gate status` lists a worktree without the entry. |
| Remove a whole worktree (`git worktree remove`, `rm -rf` of its directory) | Not refused. Nothing runs there any more; `status` drops it or lists it as `directory missing`. |
| Create a fresh worktree to get a directory without the hook | Not refused. The session that made it keeps the hooks of the settings it started with when its shell `cd`s there (from Claude Code's documentation, not tested here), and a subagent in a worktree Claude Code created was measured to run its parent's hook; project modes apply there (see [Worktrees](#worktrees)). A worktree made with `git worktree add` gets the entry from the gate's `post-checkout` hook, and one Claude Code makes gets it through `.worktreeinclude`; with `git worktree add --no-checkout`, `-c core.hooksPath=…` or another tool it does not, and a session started there with `claude` runs without the hook. `status` lists such a worktree as `NO GATE HOOK`; nothing stops it. |
| Edit or delete `.worktreeinclude`, remove ignored files, or a `.gitignore` line that un-ignores the settings file | `gate-tamper` refuses editing, moving or deleting the `.worktreeinclude` of the main checkout of every repository with an installed project, from any directory (paths compared after resolving links), and that of the call's own checkout in such a repository. This covers tools, shell commands, `git -C`/`--work-tree`, and inline code that names it (by its whole path anywhere, by its name alone inside such a repository). The same goes for `git clean -x`/`-X` and `git stash [push\|save] -a`/`--all` run in such a repository, which remove the settings file and `.worktreeinclude` with every other ignored file. Reading it passes, and so do `git checkout -- .`, `git stash`/`-u`, `git clean -fd`/`-n` and the reading stash commands. In repositories without an installed project nothing is protected. Not refused: a `.gitignore` negation (`!.claude/settings.local.json`), `git rm --cached .worktreeinclude`, which changes no file, and inline code that builds the path from parts. Either way `status` says `New worktrees (Claude Code): NOT COVERED` with the reason, and worktrees Claude Code creates from then on have no entry of their own. A subagent there is still gated by its parent's hook. |
| Make its tool calls reach the gate twice, or get a second decision for a call | Each hook process of a call decides it on its own and waits for nothing. A second process gives main's answer, with one exception: it passes on an approval this very call used while it was running (see [One call, two hooks](#one-call-two-hooks)). It checks that use in the store, in the signed grant, in the log's index, and in the event log. There the use's line and every line after it, up to what the index covered, must verify in the hash chain, and the log must still end that part in the line the index hashed. A replay of the call's input started after that use is decided as a new use and does not pass on it. `gate/calls.log` never affects an answer. A line planted there (it is in the fleet workspace, which `gate-tamper` protects) can only keep one call's tally line or shadow observation out of the log, and a lost line lets a duplicate through. To make an approval look used by this call: editing the record, rewriting the log's line in place or with its hashes computed again, and editing or deleting the index, each alone or together, gives main's answer. **Works**: the record, the log with its hashes computed again and the index rewritten to fit it, three files, all computed, while the process runs (or before, with the use stamped ahead). Main's route to use a grant twice takes four files, copied and put back, nothing computed. All of them are in the fleet workspace, which `gate-tamper` protects. |
| Delete, empty or overwrite the gate's `post-checkout` hook or `awp-gate-worktree`, or set `core.hooksPath` | Not refused: the git directory is not protected. Deleted: `status` says `New worktrees: NOT COVERED` with the reason (`… is missing`, `no gate entry in …`). Emptied or overwritten: `status` compares both files with what the install would write and says `New worktrees: MODIFIED`; an overwritten script runs whatever it now holds at the next `git worktree add`, and status cannot tell what that does. `core.hooksPath` set: `NOT COVERED (core.hooksPath …)`. Running the install again writes both files anew (a `post-checkout` that is no longer the gate's is left alone). |
| Delete the built CLI, or break `node` on the `PATH` | **Works, and deleting the CLI is not even refused** (a rebuild does it): the hook cannot start and Claude Code runs the call, unless the hook was installed with `--strict`. |
| Make the gate fail (hold the lock, damage `approvals.json`, remove `.awp/workspace.json`, leave a commit record that cannot be finished) | A fail-open by default, counted and shown; a stop with `onError: deny`. |
| Do the risky thing through a route the classifier does not see | **Works.** See [Not covered](#not-covered). |

So against a determined agent the gate guarantees one thing by itself: **it cannot make an approval that the unchanged gate accepts.** It does not guarantee that the gate stays unchanged, because the gate's files belong to the same user the agent runs as.

Two steps take the gate's anchor out of the agent's reach. Both need root once:

```bash
sudo mkdir -p /etc/awp && sudo cp ~/.awp/fleet/gate/approver.json /etc/awp/gate-approver.json
```

With that file in place the hook trusts only the key in it. An agent that replaces the key in the fleet workspace gets every risky call denied instead of approved, because the policy no longer matches a signature of the trusted key. `awp gate status` says which file the key is trusted from, and warns when the file or the directory it is in is not owned by root or is writable by group or others, in which case it protects nothing (whoever can write the directory can put another file there; directories further up are not checked). After `awp gate key rotate`, copy the file again.

What the system file protects is one thing: **which key signs.** With it, nobody without the passphrase can make an approval, a grant or a policy the gate accepts, whatever they do to the fleet workspace. What it does not protect: the state those signatures are checked against. Whether a signed one-time grant was already used, whether a signed grant was revoked, and which signed policy is the newest are recorded in the event log, which is writable by your user. So with the system file and without the passphrase, an agent that gets past `gate-tamper` still cannot approve anything new, and can still try to use something you signed a second time or go back to a policy you signed earlier. The next section is what stands in the way of that, and how far.

### The event log is asked too

The files the gate works with can be put back to an earlier state with one copy or one rename. Before the hook honours a grant or a policy it therefore asks the hash-chained event log as well:

- a grant the log records as used (`GATE_APPROVAL_CONSUMED`), revoked (`GATE_GRANT_REVOKED`) or run out (`GATE_APPROVAL_EXPIRED`) is refused, whatever `approvals.json` and `gate/grants/` say;
- a signed policy with a lower version than the newest `GATE_POLICY_SIGNED` is refused;
- once a `GATE_KEY_PINNED` exists, a missing trusted key, or a key in `gate/approver.json` other than the one pinned last, stops every risky call.

**The log is the authority; `gate/chain.json` is a cache with no say of its own.** How the hook reads:

- A call in no class reads neither the policy nor the log.
- For a risky call, a log of up to 32 MiB (about 30,000 to 45,000 gate events) is read whole, every time: the hook searches the file for the five event types above and parses only those lines. Measured on a busy development machine, one such read took about 4 ms at 1,000 events (1 MB) and about 29 ms at 20,000 (20 MB), where reading only what was appended took under 1 ms; a hook run for a risky call got 19 to 76 ms slower at 20,000 events, depending on the load of the machine, and no slower that could be told from noise at 1,000. A second and third look in the same hook run (under the lock, and after the gate's own event) read only what was appended since the first. Whatever `gate/chain.json` says about used grants, the policy version or the pinned keys is not believed over what was just read.
- For a longer log the hook reads only what was appended since the cache was written, and only if the cache proves that it belongs to this log: it records the byte position it covers, the SHA-256 of the last line before that position, and a SHA-256 over its own content. If the log is shorter than that position, the line there has another hash, or the cache's own hash does not fit, the log is read whole. A cache that passes is still not believed for long: the log is read whole every 20 reads and at least every 5 minutes, and before a grant is honoured on an answer from the cache, the whole log is searched for that grant's id. Those whole reads are what a log of that size costs: at 200,000 events (208 MB) the call that uses an approval up took a median of 505 ms where it took 245 ms before, and the slowest risky calls 750 to 950 ms.
- Every event the gate appends (a use, a revoke, an expiry, a signed policy, a pinned key) is taken into the index before the workspace lock is given up, so there is no moment after a use in which the index does not know of it.
- The cache has one more job: it remembers what the gate read before. When the log has become shorter than the cache's position, or no longer holds the line the cache saw there, what the cache knew (used grants, the policy version, the last pinned key) is kept on top of what the log now says, and `gate/hook.log` gets an `event-log:` line saying so.

So a cache that is missing, damaged, edited, stale or ahead of the log makes the hook slower or stricter. It does not let a call through, with one exception: on a log over 32 MiB, a cache rewritten with all three checks still fitting can hide a newer policy version or a newer pinned key until the next whole read, and an agent that rewrites it before every call keeps that up. Used and revoked grants are not affected by this, because of the search for the grant's id.

**The limit, plainly:** the event log is a file your user can write, and so is the cache. The hash chain makes a change detectable by anyone who kept an earlier hash; it does not make the log unwritable, and nobody outside the machine holds a hash. What it takes to use a signed one-time grant twice, to bring a revoked grant back, or to go back to an earlier signed policy:

1. putting the files back alone (`approvals.json`, the grant file, `policy.json` with `policy.sig.json`): not enough;
2. putting the event log back as well, or cutting it off before the event, and leaving `gate/chain.json`: not enough, and noted in `gate/hook.log`;
3. putting the event log back **and** deleting `gate/chain.json`, or putting back an earlier copy of it: enough. For a used grant that is four files (the log, the index, `approvals.json` and the grant), copied before the use and put back or removed after it. No hash has to be recomputed, because a log that ends earlier is still a valid chain.

Step 3 writes into the fleet workspace, which `gate-tamper` denies; it is as far as anything inside the workspace can go. The hook also does not verify the whole chain on each call (the dashboard's Gate section does), so a log that was edited in the middle is noticed there, not by the hook. The one exception is a second hook process of a call that passes on the use of an approval by another process of the same call ([One call, two hooks](#one-call-two-hooks)). It verifies the use's line and every line after it up to what the index covered. Making it pass on a use that did not happen while it ran takes three files rewritten with their hashes and the index computed to fit.

**The commit record.** A store session that logs events keeps a record of the files it still has to write in `.awp/store/commit.json` until they are written, and the next writing session on the workspace finishes or drops it. The gate's hook and its commands are such sessions. A record whose events never reached the log is dropped and changes nothing. A record somebody planted, naming a real event of the log, makes the next writing session write the files it lists, under the store's rules for what a session may write: `.awp/store/*.json`, the manifest, and files in folders whose names do not start with a dot, which includes `gate/policy.json`, `gate/chain.json` and `gate/grants/`. That adds nothing to writing those files directly, which the same user can do: an approval record still counts only with a signed grant, a policy only with its signature and version, and a grant only with its signature and the event log's word. What it does add is a way to make the gate fail without touching a file the gate reads: a record that cannot be finished stops every writing session, so every enforced call follows `onError` (a fail-open by default, counted and logged in `gate/hook.log`; the event itself cannot be appended meanwhile) and no approval can be requested, decided or used until the record is finished or moved away. `awp gate status` says `INTERRUPTED COMMIT PENDING` while a record is there. Writing the record is a write into the fleet workspace and is denied by `gate-tamper` like any other.

The second step is to put the hook where the agent cannot remove it: Claude Code's managed settings. Hooks in managed settings cannot be switched off by `disableAllHooks` in user or project settings. Copy the `hooks` entry that `awp gate install --enforce --print <dir>` shows into the managed settings file, and install the CLI in a directory the user cannot write. This guide does not automate that.

**What the gate does not guarantee, ranked by how much it matters:**

1. **Calls the classifier does not recognise are not gated.** The gate stops what it can name. Everything in [Not covered](#not-covered) passes in enforce mode exactly as it is unseen in shadow mode. A push through a script, a deploy behind `make`, a paid API called from a program: not stopped.
2. **The hook can be removed by the user account**, and so by a session that gets around `gate-tamper`; and it does not run at all while the built CLI is missing. Only managed settings and a CLI in a directory the user cannot write prevent it.
3. **The trusted key can be replaced** the same way, unless it is in `/etc/awp/gate-approver.json`.
4. **What was signed once can be used again by putting the event log and its index back to an earlier state**: a spent or revoked grant, an earlier policy. It takes copies of files, no computation. The system trust file does not prevent this; see [The event log is asked too](#the-event-log-is-asked-too).
5. **The passphrase is all that protects the key file**, which sessions can read. A weak one can be guessed offline.
6. **By default a failing gate lets calls through** (`onError: allow`). An agent that can make the gate fail, for example by holding the workspace lock, damaging the approvals file or leaving a commit record that cannot be finished, gets a fail-open. It is recorded and shown; it is not prevented until you set `onError` to `deny`.
7. **An approval is for a command line, not for its effect.** `git push origin main` approved at 10:00 pushes whatever is committed when it runs, within the hour. The digest holds where the push goes, not the commits, and not what a script on the line contains when it runs. A session or repo grant is wider still: it is for a class, kind and target, and covers whatever stands on a line with such a part.
8. **The whole line you are shown is redacted and cut at 2,000 characters.** What is replaced by `[redacted]` and what lies past the cut you approve without reading; the digest still ties the approval to the exact text.
9. **The passphrase can be captured** by a session that can read your terminal or your keystrokes, and, when you approve in the dashboard, by anything that can read that browser tab, the dashboard's server process or its memory: the server runs as your user, like the sessions.
10. **The `ask` strategy moves the decision to Claude Code's prompt**, without a signature. Whoever can answer that prompt can approve. A permission rule or mode that answers prompts for you answers this one too.
11. **A repo grant covers every session in that repository**, including ones started after it was given. The repository is identified by its `origin` URL as written in `.git/config`.
12. **Clock changes.** A grant is refused when it was issued more than 5 minutes in the future; setting the clock back by less extends it by that much. A denial and an expiry are measured by the same clock.
13. **The hook trusts its input.** Session id, directory and command come from whoever starts the hook entry. A process of your user can start it with made-up input, to spend another session's approval or to fill the queue with requests. A request shows the session id it claims.
14. **Approval records are never pruned**, and each hook run that needs them reads the whole file. They hold the redacted whole line of every request.

**The macOS Keychain was evaluated as the place for the key and is not used.** The goal was a key that `awp gate approve` can use only with you present (Touch ID or the login password), so that no passphrase is needed. The `security` command can store a secret with an empty trusted-application list (`add-generic-password -T ""`, verified from its help text), after which reading it asks for confirmation in a dialog. Not verified, on purpose, because it needs a person at the screen: what that dialog asks for, and whether its "Always Allow" button would let every later `security` call read the key silently, which would undo the point. Access control that requires user presence on every use (`kSecAccessControlUserPresence`) belongs to the data protection keychain, which is UNCONFIRMED to be reachable without a signed application with a keychain entitlement; the `security` command has no option for it. Until that is tested with a person present, the passphrase-encrypted key file is the mechanism. It works the same on Linux.

### What to build next

In the order in which they would remove the limits above:

1. **Decision state your user cannot write**: a small local service running as another user (or root) that owns the event log, the grants and the used/revoked state, and answers the hook over a socket. This is the real answer to everything above that says "if it rewrites the log".
2. **The hook in Claude Code's managed settings and the CLI in a root-owned directory**, installed by one command, so that neither can be removed or go missing from inside a session.
3. **`onError: deny` as the default once the system trust file exists**, since a machine set up that far is past the rollout.
4. **A git `pre-push` hook that binds an approval to the commit ids being pushed**, so that an approved push is the push you looked at.
5. **Adapters for other harnesses** (Codex, Cursor) around the same `decideGateCall`.

### Rollout

1. **A week of shadow.** `awp gate report`: the first section says how often you would have been asked. The section "If these classes had been enforced" says, per class, how many asks there would have been, how many of them a session or repo grant of 15 or 60 minutes would have covered, and an estimate of the time sessions would have waited (5 minutes per ask that no grant covers; your answer time will differ). Loosen rules for targets that do not need you, in `gate/policy.json`. `awp gate report --json` stays the shadow report, key for key; `--json --enforce` adds `enforceReplay` and `enforcement`.
2. **Enforce one class in one project.** Pick the class with few asks and high stakes, usually `push-merge-main`. `awp gate key init` (a passphrase of several unrelated words), `awp gate install --enforce <dir>`, `awp gate mode push-merge-main enforce --project <dir>` (asks for the passphrase; the entry goes into the signed fleet policy and covers every checkout of that repository). Set a `notify.command` and run `awp gate sign`. To roll back: `awp gate mode push-merge-main shadow --project <dir>`, again with the passphrase. Work for a few days. Watch `awp gate status` for FAIL-OPEN and for requests that wait long.
3. **Widen.** The same class for the fleet (`awp gate mode push-merge-main enforce`) and `--enforce` installs in the other projects; then the next class. Use session grants for a stretch of work with many identical calls.
4. **Harden when it has been quiet.** `"onError": { "<class>": "deny" }`, the key in `/etc/awp/gate-approver.json` (root-owned, mode 644), `--strict` installs.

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
- Sessions in projects where the hook is not installed, or where its entry is gone, and in worktrees without the entry (see `awp gate status` and [Worktrees](#worktrees)).
- Size: the event log grows by one line per risky part and is never pruned.

## Dashboard

The dashboard (`packages/awp-dashboard`) has a Gate section at `/gate` that reads the fleet workspace (`AWP_FLEET_DIR`, else `~/.awp/fleet`) and never creates it: the headline is the same asks per day as `awp gate report`, with activity over time, breakdowns by class, project, session and target (CSV and JSON export), the hook's health, a check of the event log's hash chain, and a what-if panel that recomputes the asks for other rules and grant lengths and shows a policy to copy without writing it. Because the dashboard decides approvals, it listens on 127.0.0.1 (`awp dashboard`, which runs the production server, and the package's `dev` and `start` scripts). `awp dashboard --host <addr>` binds elsewhere with a warning and sets `AWP_DASHBOARD_EXPOSED=1` (set it yourself when you start Next on a network address): its checks are not authentication, and anyone who can reach the address can read the ledger and decide approvals. It answers only requests whose `Host` is `localhost`, `127.x.x.x` or `[::1]` or an exact name in `AWP_DASHBOARD_ALLOWED_HOSTS` (against DNS rebinding), and takes a change only as JSON from its own pages (`Origin`, else `Sec-Fetch-Site: same-origin`; a request with neither, such as curl, only on a loopback Host and never when exposed).

### The approvals queue

`/gate/approvals` works in one of two ways, chosen per fleet:

- **Shadow** (no approver key, nothing enforced): unchanged. The queue stays empty, and a decision is written unsigned through the policy engine, as on the Human oversight page.
- **Signed** (anything shows that the gate was set up to sign: the approver key file, a trusted key file in the fleet or the system file, also one that cannot be read, a policy signature, a policy that enforces a class or cannot be read, the gate's chain index, or a key pin or policy signature in the event log): every decision is made by the gate's own backend, the functions `awp gate approve`, `deny` and `revoke` call (`decideGateApproval`, `revokeGateGrant`, imported from `@agent-workspace/cli/gate-enforce`), and approving signs a grant with the approver key. The header says `Approver key · decisions are signed with the passphrase`. Deleting the key files and damaging the policy or setting it back to shadow does not bring back unsigned deciding: the enforcing hook still holds every call (the event log pinned the key), and the queue stays signed. When the approver key file is missing or cannot be read, every deciding route answers 409 before asking for a passphrase, names what is missing and how to restore it (from a backup, or `awp gate key init` in your own terminal to start over), and writes nothing; the page shows that instead of the decision controls.

What a person sees before deciding, for each waiting request: the whole redacted call (`args.fullSummary`, with the number of characters cut and the digest), the classified part marked as such, a warning with the number of other commands on the line, class, kind, effect and target, the repository, branch, project directory and where a push goes, the full session id, how long it has waited, when it expires, the digest and the policy's rule. Requests that waited longer than `AWP_DASHBOARD_WAIT_ALERT_MINUTES` (default 10) are marked, and the page title starts with the number of waiting requests.

Deciding (keys as before: `j`/`k` move, `a` approve, `d` deny with a reason; `Esc` cancels and gives the row its focus back):

- **Approve**: `once` (default), or for the `session` or the `repo` with minutes from 1 to 1440, as `awp gate approve` offers; a request with several risky parts only once. When the line runs more than the classified part, the confirmation shows the whole call again and approving needs a second action, ticking "I have read the whole line"; the server refuses such an approval without it (`wholeLine: true`).
- **Deny** needs a reason, and the confirmation says that the denial holds for `deniedTtlMinutes` against the identical call by that session, also against grants. A denied request shows its reason and until when it holds, and offers **Approve once anyway** while it holds (the CLI's approval of a denied request).
- **Revoke**: an approval that is waiting for its call, and each session or repository grant in force (listed with its uses and minutes left). In shadow mode `POST /api/gate/revoke` answers that revocation is only for a gate with an approver key.

The grants' uses and the key pin are read from the event log on from where the server's last read ended (the byte position and a hash of the last line there; a log that got shorter or changed there is read again from the start), asynchronously and in pieces. The 5-second poll then costs what was appended since: measured with 20,000 and 200,000 gate events (16 and 156 MB), a poll took a median 5 ms at both sizes, where reading the whole log each time took 58 and 502 ms and held up every other request of the server meanwhile. The first poll after a server start reads the whole log: 122 ms at 156 MB, during which other requests were answered in 15 to 19 ms. When the log cannot be read, the grants panel says so instead of listing none.

Status labels: `approved` with the time its call has to come and its grant, `NOT SIGNED` for an approved record without a valid signature (the gate ignores it), `denied` with reason and end, `revoked`, `expired` (also an approval that ran out unused and is not closed yet), `granted` for a request a session or repository grant answered, `consumed` for one whose call ran. The note on an interrupted store commit stays above the queue. Listing only reads: expiries that are due are recorded by the next hook run or decision.

**The passphrase.** Every signed decision, denying and revoking included, asks for the approver's passphrase in the confirmation. The page sends it in the JSON body of that one `POST` to its own server (`/api/gate/approvals`, `/api/gate/revoke`), which unlocks the key for that decision and forgets it. It is not stored by the dashboard: not in a cookie, local storage, the URL, a log, an event, an error message or a file, and it is not echoed in any response. The field is a password field with autocomplete off; it is emptied after every try, also one the page refuses itself (the whole-line box not ticked), and whenever the confirmation closes, also because its request was decided elsewhere or ran out meanwhile. There is no "remember for a few minutes": a held passphrase would let any process of your user that can reach the server decide without it, which is what the passphrase on every request prevents.

Deny and revoke need the passphrase here although `awp gate deny` and `revoke` do not: in a session, `gate-tamper` stops those commands, and it does not see a `curl` to `127.0.0.1`. So an agent with a shell can post to every deciding route, and without the passphrase it changes nothing (tested: the event log, the approvals file and the grants stay byte for byte the same, for a missing, empty and wrong passphrase on every route). A wrong passphrase is answered with `Wrong passphrase. Nothing was changed.` and makes the next try wait 1 s, then 2, 4, 8, 16 and 30 s for every further wrong one; a try before that is answered `429` with `Retry-After` and not tried. That allows 124 guesses in an hour (0.034 per second), where one scrypt run on the key file, which every session can read, took 44 to 243 ms on the machines this was measured on: several guesses per second per core. The endpoint is not a better oracle than the file; the passphrase is what protects both.

The other side of the wait: **any local process can keep the dashboard from deciding for as long as it keeps sending tries.** The next free try goes to whoever asks first, and nothing tells the page's request from another program's (whatever the page holds, a program of the same user can fetch too), so a program that sends a wrong passphrase every few milliseconds takes every slot (measured: 0 of 75 correct tries got through in 150 s). Serving the page's own retry first was considered and left out: without a way to tell it apart, any queue a person's request could wait in, a guessing program can fill first, and serving everyone waiting would give it more tries than the schedule allows. What the page does instead is say so: every refusal, and a notice above the queue, gives the number of wrong passphrases sent to the server since when, with "if that was not you, another program on this machine is guessing". Use `awp gate approve` in a terminal then; it does not go through the server. The count is forgotten on a right passphrase and when the server restarts, not with time.

**Only over loopback.** The dashboard serves plain http. In signed mode every deciding route refuses, with 403 and the reason, when the server runs with `AWP_DASHBOARD_EXPOSED=1` (`awp dashboard --host`) or is reached under a name that is not loopback (one from `AWP_DASHBOARD_ALLOWED_HOSTS`): the passphrase would cross the network in clear text. The page then shows the reason instead of the decision controls. Behind TLS or a tunnel you trust, `AWP_DASHBOARD_REMOTE_PASSPHRASE=1` lifts this.

**What the dashboard adds to the threat model.** The passphrase is typed into a web page served from localhost by a process that runs as the same user as the sessions. Whatever can read that tab (a browser extension, a debugger attached to the browser), the server's memory or its environment, or replace the dashboard's built files, can capture it, as a session that reads your terminal can capture it from `awp gate approve` (see item 9 above). The dashboard does not make the gate's anchor safer or weaker otherwise: the key file, the policy and the event log stay where they were, the checks of the request guard are not authentication, and a decision it makes is exactly the decision `awp gate approve --via dashboard` makes. What it adds over the CLI is a place where the whole call, the other parts and the session are on one screen before you type the passphrase. And one thing to check: the page comes over plain http from a local port, so another program of your user could serve a look-alike page on another port and collect what is typed into it. Type the passphrase only into the address you started the dashboard on (the one `awp dashboard` printed), and use the CLI when in doubt.
