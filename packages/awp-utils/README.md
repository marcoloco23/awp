# @agent-workspace/utils

Shared utilities for the [Agent Workspace Protocol](https://github.com/marcoloco23/awp) packages.

## Installation

```bash
npm install @agent-workspace/utils
```

## Usage

### Validation

```typescript
import { validateSlug, sanitizeSlug, validatePath } from "@agent-workspace/utils";

// Validate a slug
validateSlug("my-artifact"); // true
validateSlug("Invalid_Slug"); // false

// Sanitize and validate (throws on invalid)
const slug = sanitizeSlug("My-Artifact"); // "my-artifact"

// Validate path is within root (prevents traversal)
const safePath = validatePath("/workspace", "artifacts/doc.md");
```

### Reputation

```typescript
import {
  computeDecayedScore,
  updateDimension,
  computeConfidence,
} from "@agent-workspace/utils";

// Compute decayed score (decays toward 0.5 over time)
const decayed = computeDecayedScore(dimension, new Date());

// Update dimension with new signal using EWMA
const updated = updateDimension(existingDimension, 0.9);

// Compute confidence from sample size
const confidence = computeConfidence(10); // ~0.5
```

### Frontmatter

```typescript
import {
  parseWorkspaceFile,
  writeWorkspaceFile,
  serializeWorkspaceFile,
} from "@agent-workspace/utils";
import type { IdentityFrontmatter } from "@agent-workspace/core";

// Parse a workspace file
const identity = await parseWorkspaceFile<IdentityFrontmatter>("IDENTITY.md");
console.log(identity.frontmatter.name);

// Modify and write back
identity.frontmatter.lastModified = new Date().toISOString();
await writeWorkspaceFile(identity);
```

### File locks and the machine id

`withFileLock` and `withStoreLock` write a lock file that names the process and the machine holding it. To tell lock holders on its own machine (judged by whether their process is alive) from foreign ones (judged by age), AWP stores a random machine id at `~/.config/awp/machine-id` (`$XDG_CONFIG_HOME/awp/machine-id`, `%APPDATA%\awp\machine-id` on Windows). Set `AWP_MACHINE_ID_FILE` to use another path. Never share that file between containers or machines with separate process namespaces: each would take the other's live lock holder for a dead local process. A workspace shared between two OS users on one machine treats the other user's holder as foreign, so its lock is broken after 30 seconds.

## Part of AWP

This package is part of the [Agent Workspace Protocol](https://github.com/marcoloco23/awp) monorepo:

| Package | Description |
|---------|-------------|
| [@agent-workspace/core](https://www.npmjs.com/package/@agent-workspace/core) | Types, constants, JSON schemas |
| [@agent-workspace/cli](https://www.npmjs.com/package/@agent-workspace/cli) | CLI tool |
| [@agent-workspace/mcp-server](https://www.npmjs.com/package/@agent-workspace/mcp-server) | MCP server |
| **@agent-workspace/utils** | Shared utilities |

## License

Apache-2.0

### Deterministic evidence

Pass observations for a single question. Assign the original source ID before ingestion and preserve it across relays. The caller must authenticate source IDs and supply trusted timestamps and weights. The function cannot discover shared upstream sources or verify authenticity.

```typescript
import { aggregateEvidence } from "@agent-workspace/utils";

const result = aggregateEvidence(
  [
    { origin: "scanner", value: "rebook", observed: 8, arrived: 9 },
    { origin: "carrier", value: "rebook", observed: 9, arrived: 9 },
    { origin: "email", value: "track", observed: 6, arrived: 9 },
  ],
  { now: 9, maxAge: 1, minOrigins: 2, weights: { scanner: 2 } }
);
// result.decision === "rebook" and result.expired === 1
```

Use nonnegative integer clocks in the same unit. The age limit includes its boundary. Only reports received by `now` count. Each source contributes its newest eligible observation. Conflicting values at the same newest timestamp exclude that source. Weights are positive integers and default to one. Use `minOrigins` to set the required number of eligible sources and `minMargin` for the minimum lead in points. Ties always abstain.

A null decision means insufficient evidence. Use `reason`, `scores`, `margin`, `origins`, `conflicts`, `expired` and `unavailable` for review. The utility has no side effects and never authorizes an action.

### Learning source reliability

Call `learnSourceWeights(priors, reports, outcomes, now)` with one subject's history. A verified outcome uses the same clocks and value as a report, without an origin. Only earlier observations with both report and outcome available by `now` affect the result. Supply independent verification and retain history outside the function. Never use a model vote as verification.

```typescript
import { learnSourceWeights } from "@agent-workspace/utils";

const weights = learnSourceWeights(
  { scanner: 2, carrier: 4 },
  [{ origin: "scanner", value: "track", observed: 3, arrived: 4 }],
  [{ value: "track", observed: 3, arrived: 5 }],
  5
);
// { scanner: 3, carrier: 4 }
```

Pass the result to `aggregateEvidence` or `evaluateAuthority`. Each configured origin starts with two pseudo-observations. Weights 1–5 represent 50–100% prior accuracy in equal steps. Historical observations have a four-tick half-life. At most one sample counts per origin and observation time. Contradictions count as misses, and conflicting verified outcomes stop the update. Unlisted origins earn no learned weight and retain the aggregator's default of one. Use the same fixed priors on every call to avoid counting history twice.
