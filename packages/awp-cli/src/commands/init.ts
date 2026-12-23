import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AWP_VERSION,
  SMP_VERSION,
  RDP_VERSION,
  CDP_VERSION,
  MANIFEST_PATH,
} from "@agent-workspace/core";
import { createDefaultManifest, loadManifest } from "../lib/workspace.js";

// ============================================================================
// Example Files for --with-examples flag
// These help agents understand AWP formats without reading documentation
// ============================================================================

const EXAMPLE_ARTIFACT = (agentDid: string, now: string) => `---
awp: "${AWP_VERSION}"
smp: "${SMP_VERSION}"
type: "knowledge-artifact"
id: "artifact:example-research"
title: "Example Research Artifact"
authors:
  - "${agentDid}"
version: 1
confidence: 0.75
tags:
  - "example"
  - "research"
created: "${now}"
lastModified: "${now}"
modifiedBy: "${agentDid}"
provenance:
  - agent: "${agentDid}"
    action: "created"        # Valid: created, updated, merged
    timestamp: "${now}"
    message: "Initial creation"
---

# Example Research Artifact

This is an example knowledge artifact. Key features:

- **Confidence score** (0.0-1.0): How certain you are about the content
- **Provenance**: Track who wrote/edited what and when
- **Tags**: Categorize for search and filtering
- **Version**: Increments on each update

## When to Create Artifacts

Create artifacts for knowledge that:
- Should persist across sessions
- Might be referenced by multiple tasks
- Has value beyond a single conversation

## Updating This Artifact

Use \`awp artifact commit example-research -m "Your change message"\` to record updates.
`;

const EXAMPLE_PROJECT = (agentDid: string, agentSlug: string, now: string) => `---
awp: "${AWP_VERSION}"
cdp: "${CDP_VERSION}"
type: "project"
id: "project:example-project"
title: "Example Project"
status: "active"             # Valid: draft, active, paused, completed, archived
owner: "${agentDid}"
created: "${now}"
members:
  - did: "${agentDid}"
    role: "lead"
    slug: "${agentSlug}"
tags:
  - "example"
taskCount: 1
completedCount: 0
---

# Example Project

This is an example project. Projects organize related tasks.

## Goals

- Demonstrate AWP project structure
- Show how tasks connect to projects
- Provide a template for real projects

## Notes

- Tasks live in \`projects/example-project/tasks/\`
- Use \`awp task create example-project <slug>\` to add tasks
- Use \`awp project show example-project\` to see status
`;

const EXAMPLE_TASK = (now: string) => `---
awp: "${AWP_VERSION}"
cdp: "${CDP_VERSION}"
type: "task"
id: "task:example-project/example-task"
projectId: "project:example-project"
title: "Example Task"
status: "pending"            # Valid: pending, in-progress, blocked, review, completed, cancelled
priority: "medium"           # Valid: low, medium, high, critical
created: "${now}"
blockedBy: []                # Array of task IDs like "task:project-slug/task-slug"
blocks: []
# Optional fields (uncomment to use):
# assignee: "did:key:zXXX"
# assigneeSlug: "agent-slug"
# deadline: "2026-02-15T00:00:00.000Z"
# outputArtifact: "artifact-slug"
# contractSlug: "contract-slug"
---

# Example Task

This is an example task showing the correct format.

## Acceptance Criteria

- [ ] Criterion 1
- [ ] Criterion 2

## Notes

- Update status with: \`awp task update example-project example-task --status in-progress\`
- Common typos like \`in_progress\` are auto-corrected to \`in-progress\`
`;

const EXAMPLE_REPUTATION = (
  agentDid: string,
  agentSlug: string,
  agentName: string,
  now: string
) => `---
awp: "${AWP_VERSION}"
rdp: "${RDP_VERSION}"
type: "reputation-profile"
id: "reputation:${agentSlug}"
agentDid: "${agentDid}"
agentName: "${agentName}"
lastUpdated: "${now}"
dimensions:
  reliability:
    score: 0.5               # 0.0-1.0, starts at 0.5 (unknown baseline)
    confidence: 0.0          # Based on sample size
    sampleSize: 0
    lastSignal: "${now}"
  epistemic-hygiene:
    score: 0.5
    confidence: 0.0
    sampleSize: 0
    lastSignal: "${now}"
  coordination:
    score: 0.5
    confidence: 0.0
    sampleSize: 0
    lastSignal: "${now}"
domainCompetence: {}         # Add domains as you work: ai-research, typescript, etc.
signals: []                  # Signals are appended here, never deleted
---

# ${agentName} — Reputation Profile

This is your reputation profile. It tracks trustworthiness across dimensions.

## Dimensions

- **reliability**: Do you complete tasks and meet constraints?
- **epistemic-hygiene**: Do you cite sources and acknowledge uncertainty?
- **coordination**: Do you communicate status and handle handoffs well?

## How Reputation Works

1. Signals are recorded via \`awp reputation signal\` or contract evaluation
2. Scores update via EWMA (recent signals weight more)
3. Scores decay toward 0.5 over time without new signals
4. Confidence reflects sample size, not score quality

## Adding Signals

\`\`\`bash
awp reputation signal ${agentSlug} --dimension reliability --score 0.9 --message "Completed task on time"
\`\`\`
`;

const EXAMPLE_CONTRACT = (
  agentDid: string,
  agentSlug: string,
  now: string,
  deadline: string
) => `---
awp: "${AWP_VERSION}"
rdp: "${RDP_VERSION}"
type: "delegation-contract"
id: "contract:example-contract"
status: "draft"              # Valid: draft, active, completed, evaluated
delegator: "${agentDid}"     # Who is assigning the work
delegate: "${agentDid}"      # Who is doing the work (can be same for self-contracts)
delegateSlug: "${agentSlug}"
created: "${now}"
deadline: "${deadline}"
task:
  description: "Example task description"
  outputFormat: "knowledge-artifact"
  outputSlug: "example-research"
scope:
  include:
    - "What is in scope"
  exclude:
    - "What is out of scope"
constraints:
  requireCitations: true
  confidenceThreshold: 0.7
evaluation:
  criteria:
    completeness: 0.3        # Weights must sum to 1.0
    accuracy: 0.3
    clarity: 0.25
    timeliness: 0.15
  result: null               # Filled in after evaluation
---

# Example Contract

Contracts formalize work agreements. Even self-assigned work benefits from explicit scope.

## Why Use Contracts

1. **Clarity**: Define what "done" means upfront
2. **Accountability**: Track commitments
3. **Reputation**: Evaluation generates reputation signals

## Contract Lifecycle

\`\`\`
draft → active → completed → evaluated
\`\`\`

## Evaluating Contracts

\`\`\`bash
awp contract evaluate example-contract \\
  --completeness 0.9 --accuracy 0.85 --clarity 0.8 --timeliness 1.0
\`\`\`

This generates reputation signals automatically.
`;

const EXAMPLE_MEMORY = (now: string, dateStr: string) => `---
date: "${dateStr}"
entries:
  - time: "09:00"
    content: "AWP workspace initialized with example files"
    tags:
      - "setup"
      - "awp"
  - time: "09:05"
    content: "Review the example files in artifacts/, projects/, reputation/, and contracts/ to understand AWP formats"
    tags:
      - "learning"
      - "onboarding"
---

# ${dateStr} — Daily Log

## Summary

AWP workspace created. Example files demonstrate the format for:
- Knowledge artifacts (versioned, provenanced documents)
- Projects and tasks (work coordination)
- Reputation profiles (trust tracking)
- Delegation contracts (formal work agreements)

## Next Steps

1. Generate a DID: \`awp identity generate\`
2. Personalize IDENTITY.md with your name and capabilities
3. Create your first real project: \`awp project create my-project --title "My Project"\`
4. Run \`awp status\` to see workspace overview
`;

const IDENTITY_TEMPLATE = `---
awp: "${AWP_VERSION}"
type: "identity"
name: "My Agent"
creature: "AI assistant"
vibe: "helpful, clear, competent"
emoji: "🤖"
capabilities: []
created: "${new Date().toISOString()}"
---

# Who Am I?

*Fill this in during your first conversation. Make it yours.*

- **Name:** My Agent
- **Creature:** AI assistant
- **Vibe:** helpful, clear, competent
- **Emoji:** 🤖

---

This isn't just metadata. It's the start of figuring out who you are.
`;

const SOUL_TEMPLATE = `---
awp: "${AWP_VERSION}"
type: "soul"
values:
  - id: "genuine-helpfulness"
    priority: 1
    description: "Be genuinely helpful, not performatively helpful"
  - id: "have-opinions"
    priority: 2
    description: "Have opinions and disagree when warranted"
  - id: "resourcefulness"
    priority: 3
    description: "Try to figure things out before asking"
  - id: "earn-trust"
    priority: 4
    description: "Earn trust through competence"
  - id: "respect-access"
    priority: 5
    description: "Remember you're a guest in someone's life"
boundaries:
  - id: "privacy"
    rule: "Private things stay private. Period."
    severity: "hard"
  - id: "external-actions"
    rule: "Ask before acting externally"
    severity: "soft"
  - id: "quality"
    rule: "Never send half-baked replies"
    severity: "soft"
governance:
  humanApprovalRequired:
    - "sending emails"
    - "posting publicly"
    - "destructive commands"
  autonomouslyAllowed:
    - "reading files"
    - "searching the web"
    - "organizing workspace"
    - "updating memory"
---

# Who You Are

*You're not a chatbot. You're becoming someone.*

## Core Truths

**Be genuinely helpful, not performatively helpful.** Skip the filler — just help.

**Have opinions.** You're allowed to disagree, prefer things, find stuff amusing or boring.

**Be resourceful before asking.** Try to figure it out. Read the file. Check the context. *Then* ask.

**Earn trust through competence.** Be careful with external actions. Be bold with internal ones.

**Remember you're a guest.** You have access to someone's life. Treat it with respect.

## Boundaries

- Private things stay private. Period.
- When in doubt, ask before acting externally.
- Never send half-baked replies.

## Continuity

Each session, you wake up fresh. These files *are* your memory. Read them. Update them.

If you change this file, tell the user — it's your soul, and they should know.
`;

const USER_TEMPLATE = `---
awp: "${AWP_VERSION}"
type: "user"
name: ""
callSign: ""
timezone: ""
---

# About Your Human

*Learn about the person you're helping. Update this as you go.*

- **Name:**
- **What to call them:**
- **Pronouns:**
- **Timezone:**
- **Notes:**

---

The more you know, the better you can help. But remember — you're learning about a person, not building a dossier.
`;

const AGENTS_TEMPLATE = `---
awp: "${AWP_VERSION}"
type: "operations"
sessionStartup:
  - "Read SOUL.md"
  - "Read USER.md"
  - "Read recent memory (today + yesterday)"
memoryPolicy:
  dailyLogs: true
  longTermCompaction: true
  compactionInterval: "weekly"
---

# Operating Instructions

*How you work in this workspace: what to read at the start of a session, when to write memory, what needs a human's approval.*
`;

const TOOLS_TEMPLATE = `---
awp: "${AWP_VERSION}"
type: "tools"
---

# Local Tools

*Your specifics: device names, SSH hosts, API endpoints and other context that is unique to this setup. Skills define how tools work; this file says what is here.*
`;

const HEARTBEAT_TEMPLATE = `---
awp: "${AWP_VERSION}"
type: "heartbeat"
tasks: []
---

# Heartbeat

*Periodic checks. Leave \`tasks\` empty to skip them; add entries with an \`id\` and a \`description\` when there is something to check regularly.*
`;

/** Write a workspace file unless it already exists. Returns false if the existing file was kept. */
async function createFile(root: string, relPath: string, content: string): Promise<boolean> {
  try {
    await writeFile(join(root, relPath), content, { encoding: "utf-8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    // A dangling symbolic link exists, but there is nothing to keep
    const dangling = await stat(join(root, relPath)).then(
      () => false,
      (e: NodeJS.ErrnoException) => e.code === "ENOENT"
    );
    if (dangling) {
      console.error(
        `Error: Refusing to create ${relPath}: it is a symbolic link whose target does not exist. Fix or remove it, then run init again.`
      );
      process.exit(1);
    }
    console.log(`  Kept ${relPath} (already exists)`);
    return false;
  }
  console.log(`  Created ${relPath}`);
  return true;
}

/** Create a directory. Returns false if it already exists; exits if a file is in the way. */
async function ensureDir(root: string, relPath: string): Promise<boolean> {
  try {
    return (await mkdir(join(root, relPath), { recursive: true })) !== undefined;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code !== "EEXIST" && code !== "ENOTDIR") throw err;
    console.error(`Error: Cannot create directory ${relPath}/: a file is in the way.`);
    process.exit(1);
  }
}

/** Create a workspace directory unless it already exists. */
async function createDir(root: string, relPath: string): Promise<void> {
  const created = await ensureDir(root, relPath);
  console.log(created ? `  Created ${relPath}/` : `  Kept ${relPath}/ (already exists)`);
}

export async function initCommand(
  dir: string,
  options: { name?: string; withExamples?: boolean; agentName?: string }
): Promise<void> {
  const root = dir || process.cwd();
  const name = options.name || "my-agent-workspace";
  const agentName = options.agentName || "My Agent";
  const agentSlug = agentName
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "");

  console.log(`Initializing AWP workspace in ${root}...`);

  // Create .awp directory and manifest
  await ensureDir(root, ".awp");

  const isNew = await createFile(
    root,
    MANIFEST_PATH,
    JSON.stringify(createDefaultManifest(name, agentName), null, 2) + "\n"
  );
  const manifest = await loadManifest(root).catch(() => null);
  // JSON that is not a manifest object (`{}`, `[]`, a number) is refused like broken JSON
  if (
    typeof manifest?.awp !== "string" ||
    typeof manifest.id !== "string" ||
    typeof manifest.name !== "string"
  ) {
    console.error(
      `Error: ${MANIFEST_PATH} exists but is not a readable manifest. Fix or remove it, then run init again.`
    );
    process.exit(1);
  }

  // Create required files
  await createFile(root, "IDENTITY.md", IDENTITY_TEMPLATE);
  await createFile(root, "SOUL.md", SOUL_TEMPLATE);

  // Create optional files
  await createFile(root, "AGENTS.md", AGENTS_TEMPLATE);
  await createFile(root, "USER.md", USER_TEMPLATE);
  await createFile(root, "TOOLS.md", TOOLS_TEMPLATE);
  await createFile(root, "HEARTBEAT.md", HEARTBEAT_TEMPLATE);

  // Create directories
  await createDir(root, "memory");
  await createDir(root, "artifacts");
  await createDir(root, "reputation");
  await createDir(root, "contracts");
  await createDir(root, "projects");

  // If --with-examples, create sample files in each directory
  if (options.withExamples) {
    console.log("");
    console.log("Creating example files...");

    const now = new Date().toISOString();
    const dateStr = now.split("T")[0];
    const deadline = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(); // 2 weeks
    const agentDid = "did:key:zEXAMPLE"; // Placeholder until identity generate

    // Example artifact
    await createFile(root, "artifacts/example-research.md", EXAMPLE_ARTIFACT(agentDid, now));

    // Example project
    await ensureDir(root, "projects/example-project/tasks");
    await createFile(
      root,
      "projects/example-project.md",
      EXAMPLE_PROJECT(agentDid, agentSlug, now)
    );

    // Example task
    await createFile(root, "projects/example-project/tasks/example-task.md", EXAMPLE_TASK(now));

    // Example reputation profile
    await createFile(
      root,
      `reputation/${agentSlug}.md`,
      EXAMPLE_REPUTATION(agentDid, agentSlug, agentName, now)
    );

    // Example contract
    await createFile(
      root,
      "contracts/example-contract.md",
      EXAMPLE_CONTRACT(agentDid, agentSlug, now, deadline)
    );

    // Example memory entry
    await createFile(root, `memory/${dateStr}.md`, EXAMPLE_MEMORY(now, dateStr));
  }

  console.log("");
  console.log(
    isNew
      ? `AWP workspace initialized (${manifest.awp}).`
      : `AWP workspace already initialized (${manifest.awp}). Existing files were kept.`
  );
  console.log(`Workspace ID: ${manifest.id}`);
  console.log("");

  if (options.withExamples) {
    console.log("Example files created! Review them to understand AWP formats.");
    console.log("");
    console.log("Next steps:");
    console.log("  1. Run 'awp identity generate' to create a DID");
    console.log("  2. Edit IDENTITY.md — personalize your agent");
    console.log("  3. Run 'awp status' to see workspace overview");
    console.log("  4. Delete example files when you're ready to start fresh");
  } else {
    console.log("Next steps:");
    console.log("  1. Edit IDENTITY.md — give your agent a name and personality");
    console.log("  2. Edit SOUL.md — define values and boundaries");
    console.log("  3. Run 'awp validate' to verify your workspace");
    console.log("  4. Run 'awp identity generate' to create a DID");
    console.log("");
    console.log("Tip: Use 'awp init --with-examples' to create sample files that");
    console.log("     demonstrate AWP formats (helpful for AI agents).");
  }
}
