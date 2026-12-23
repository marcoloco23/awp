# @agent-workspace/store

The persistence layer of the [Agent Workspace Protocol](https://github.com/marcoloco23/awp). One `SocietyStore` interface covers every workspace record (artifacts, tasks, organizations, contracts, reputation, approvals, events), backed by:

- `SqliteStore`: a local SQLite file, through Node.js's built-in `node:sqlite`.
- `PostgresStore`: a shared PostgreSQL database.
- The Markdown workspace files themselves, through `withWorkspaceStore`, which loads a workspace, runs your callback and, with `{ mutate: true }`, writes back only the files of the records that changed, under the workspace lock. Events the callback logs are appended to the event log, which is loaded only if the callback reads events. They are appended before the files are written; if the process stops in between, the next writing session finishes the commit from `.awp/store/commit.json`, unless a file of it was changed meanwhile, which stops writing sessions until resolved (`interruptedCommitPending` tells readers a commit is waiting). The record and the events are flushed to disk first; the order is guaranteed for a killed process, and on power loss only up to the files themselves (see CHANGELOG 0.12.0). The record holds the new content of every file, about 3 to 9 % larger after JSON escaping.

Every store keeps a hash-chained event log that `events.verifyChain()` checks.

## Installation

```bash
npm install @agent-workspace/store
```

Node.js 22.13 or later is required.

## Usage

```js
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "@agent-workspace/store";

// A store in a SQLite file; `new SqliteStore({ path: ":memory:" })` keeps it in memory
const dir = mkdtempSync(join(tmpdir(), "awp-store-"));
const store = new SqliteStore({ path: join(dir, "awp.db") });
await store.initialize();

// Every event is chained to the one before it by its SHA-256 hash
for (const type of ["TASK_STARTED", "TASK_COMPLETED"]) {
  await store.events.append({
    type,
    actorDid: "did:example:agent",
    timestamp: new Date().toISOString(),
    payload: { task: "research" },
  });
}
console.log((await store.events.list()).map((e) => `${e.seq} ${e.type}`)); // [ '1 TASK_STARTED', '2 TASK_COMPLETED' ]
console.log((await store.events.verifyChain()).valid); // true
await store.close();
rmSync(dir, { recursive: true, force: true });
```

To work on a Markdown workspace instead, pass its root: `await withWorkspaceStore(root, (store) => store.artifacts.list())`. Set `AWP_STORE_URL` (`sqlite://…` or `postgres://…`) to make the same call use a live database.

## License

Apache-2.0
