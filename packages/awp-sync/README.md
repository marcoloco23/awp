# @agent-workspace/sync

Workspace-to-workspace sync for the [Agent Workspace Protocol](https://github.com/marcoloco23/awp). It pulls and pushes knowledge artifacts and reputation signals between AWP workspaces, keeps watermarks per remote, and stashes conflicts instead of overwriting them. `awp sync` in `@agent-workspace/cli` is built on it.

Transports: `local-fs` (another workspace on this machine or a mounted drive) and `git-remote`.

## Installation

```bash
npm install @agent-workspace/sync
```

Node.js 22.13 or later is required.

## Usage

```js
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncEngine, addRemote } from "@agent-workspace/sync";

// Two workspaces with the layout `awp init` creates (only what sync reads)
const base = mkdtempSync(join(tmpdir(), "awp-sync-"));
const [mine, team] = ["mine", "team"].map((name) => {
  const root = join(base, name);
  mkdirSync(join(root, ".awp"), { recursive: true });
  mkdirSync(join(root, "artifacts"));
  const manifest = { awp: "0.4.0", id: `urn:awp:workspace:${name}`, name, agent: { identityFile: "IDENTITY.md" } };
  writeFileSync(join(root, ".awp", "workspace.json"), JSON.stringify(manifest));
  return root;
});

// One knowledge artifact in the team workspace (JSON is valid YAML frontmatter)
const did = "did:example:team", t = "2026-01-01T00:00:00Z";
const artifact = { awp: "0.4.0", smp: "1.0", type: "knowledge-artifact", id: "artifact:findings", title: "Findings", authors: [did], version: 1, created: t, lastModified: t, modifiedBy: did, provenance: [{ agent: did, action: "created", timestamp: t }] };
writeFileSync(join(team, "artifacts", "findings.md"), `---\n${JSON.stringify(artifact)}\n---\n# Findings\n`);

// Register the team workspace as a remote of mine, then pull its artifacts
await addRemote(mine, "team", { url: team, transport: "local-fs" });
const result = await new SyncEngine(mine).pull("team");
console.log(result.imported); // [ 'findings' ]
rmSync(base, { recursive: true, force: true });
```

`engine.push(remote)` sends local artifacts the other way, `engine.diff(remote, "pull")` shows what a pull would do, and `listConflicts` / `resolveConflict` handle artifacts both sides changed. A file on either side that is not a readable record, or whose name differs only by case from one on the other side, is reported under `refused` and left as it is.

`engine.pullSignals(remote)` and `engine.pushSignals(remote)` sync reputation signals. Each direction keeps its own watermark. A reputation file that cannot be read, on either side, is reported under `unreadable` and the other profiles sync; that direction's watermark then stays where it was, so its signals follow once it is fixed (signals already present are skipped). A plain-text file without frontmatter is listed under `notRecords` and skipped.

In the CLI, `awp sync pull|push|pull-signals|push-signals` exit with code 2 when they ran but refused a file or could not read one, 0 when everything synced, and 1 when the sync failed.

## License

Apache-2.0
