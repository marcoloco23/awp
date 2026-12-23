# Notes for agent sessions working in this repository

## Housekeeping

Sessions clean up the disk space they use. Nobody else can do it safely: removing a worktree or scratch folder under a running agent breaks it.

- **Worktrees** (`.claude/worktrees/`, about 1 GB each with `node_modules` and `.turbo`): once a branch's pull request is merged or closed, the session that created the worktree removes it with `git worktree remove <path>` (never `--force`; it refuses a dirty tree, which is the check). Do not remove a worktree an agent is still running in, a locked one you did not create, or the worktree your own session is keyed to.
- **Scratch folders** (job or temp directories for reviews, measurements and packed tarballs): delete a round's folder when its pull request is merged or closed and the result is written down in the pull request. Builds from tarballs and synthetic workspaces are the large part; keep only scripts that the next round reruns.
- **When**: after every merge, and at the start of a session if `du -sh .claude/worktrees` shows more than about 5 GB that is no longer needed.
- **Never** delete what another session or a person created. Tell that session instead.

Test runs must not write to a real home directory: set `AWP_MACHINE_ID_FILE` and, for the gate, `AWP_FLEET_DIR` to temporary paths.
