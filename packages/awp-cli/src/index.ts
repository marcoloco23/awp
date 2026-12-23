#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { Command } from "commander";
import { AWP_VERSION } from "@agent-workspace/core";
import { initCommand } from "./commands/init.js";
import { validateCommand } from "./commands/validate.js";
import { inspectCommand } from "./commands/inspect.js";
import { identityGenerateCommand, identityExportCommand } from "./commands/identity.js";
import { memoryLogCommand, memorySearchCommand } from "./commands/memory.js";
import {
  artifactCreateCommand,
  artifactCommitCommand,
  artifactLogCommand,
  artifactListCommand,
  artifactSearchCommand,
  artifactMergeCommand,
} from "./commands/artifact.js";
import {
  reputationQueryCommand,
  reputationSignalCommand,
  reputationListCommand,
} from "./commands/reputation.js";
import {
  contractCreateCommand,
  contractListCommand,
  contractShowCommand,
  contractEvaluateCommand,
} from "./commands/contract.js";
import {
  projectCreateCommand,
  projectListCommand,
  projectShowCommand,
  projectCloseCommand,
} from "./commands/project.js";
import {
  taskCreateCommand,
  taskListCommand,
  taskUpdateCommand,
  taskShowCommand,
  taskGraphCommand,
} from "./commands/task.js";
import {
  swarmCreateCommand,
  swarmRoleAddCommand,
  swarmRecruitCommand,
  swarmShowCommand,
  swarmListCommand,
  swarmUpdateCommand,
} from "./commands/swarm.js";
import {
  orgCreateCommand,
  orgShowCommand,
  orgListCommand,
  orgTreeCommand,
  orgUpdateCommand,
  orgMemberAddCommand,
  orgMemberRemoveCommand,
  orgCapabilityGrantCommand,
  orgCapabilityRevokeCommand,
  orgCapabilityResolveCommand,
  orgBudgetSetCommand,
  orgBudgetReportCommand,
  orgAuthoritySetCommand,
  orgEscalationSetCommand,
  orgKpiSetCommand,
  orgEscalateCommand,
  orgValidateCommand,
} from "./commands/org.js";
import { statusCommand } from "./commands/status.js";
import {
  gateCheckCommand,
  gateHookCommand,
  gateInitCommand,
  gateInstallCommand,
  gateReportCommand,
  gateStatusCommand,
  gateUninstallCommand,
} from "./commands/gate.js";
import {
  gateApprovalsCommand,
  gateApproveCommand,
  gateDenyCommand,
  gateKeyCommand,
  gateModeCommand,
  gateRevokeCommand,
  gateSignCommand,
} from "./commands/gate-enforce.js";
import { dashboardCommand } from "./commands/dashboard.js";
import {
  experimentSocietyCreateCommand,
  experimentRunCommand,
  experimentCycleCommand,
  experimentListCommand,
  experimentShowCommand,
  experimentCompareCommand,
  societyPauseCommand,
  societyArchiveCommand,
  societyResumeCommand,
} from "./commands/experiment.js";
import { runExperimentCommand } from "./commands/run-experiment.js";
import {
  manifestoValidateCommand,
  manifestoShowCommand,
  manifestoDiffCommand,
} from "./commands/manifesto.js";
import {
  schemaListCommand,
  schemaShowCommand,
  schemaValuesCommand,
  schemaExampleCommand,
} from "./commands/schema.js";
import {
  syncRemoteAddCommand,
  syncRemoteListCommand,
  syncRemoteRemoveCommand,
  syncPullCommand,
  syncPushCommand,
  syncDiffCommand,
  syncStatusCommand,
  syncPullSignalsCommand,
  syncPushSignalsCommand,
  syncConflictsCommand,
  syncResolveCommand,
} from "./commands/sync.js";

const program = new Command();

// The package version comes from the package's own package.json, one level above src/ and dist/.
const { version: packageVersion } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
) as { version: string };

program
  .name("awp")
  .description("Agent Workspace Protocol — CLI tool")
  .version(`${packageVersion} (format ${AWP_VERSION})`);

// awp init [dir]
program
  .command("init")
  .description("Initialize a new AWP workspace")
  .argument("[dir]", "Directory to initialize (defaults to cwd)")
  .option("-n, --name <name>", "Workspace name", "my-agent-workspace")
  .option("--agent-name <name>", "Agent name for examples", "My Agent")
  .option("-e, --with-examples", "Create example files (recommended for AI agents)")
  .action(initCommand);

// awp validate
program
  .command("validate")
  .description("Validate the current AWP workspace")
  .option("--quick", "Only validate core files (skip content directories)")
  .action(validateCommand);

// awp inspect
program.command("inspect").description("Show workspace summary").action(inspectCommand);

// awp schema — Agent-friendly format discovery
const schema = program.command("schema").description("Discover AWP file formats (for agents)");

schema.command("list").description("List all available schema types").action(schemaListCommand);

schema
  .command("show")
  .description("Show schema for a specific type")
  .argument("<type>", "Schema type (e.g., task, project, knowledge-artifact)")
  .option("--json", "Output raw JSON schema")
  .action(schemaShowCommand);

schema
  .command("values")
  .description("Show all valid enum values (task status, priorities, etc.)")
  .option("--json", "Output as JSON (for machine parsing)")
  .action(schemaValuesCommand);

schema
  .command("example")
  .description("Show an example file for a type")
  .argument("<type>", "Schema type (e.g., task, project)")
  .action(schemaExampleCommand);

// awp identity
const identity = program.command("identity").description("Agent identity operations");

identity
  .command("generate")
  .description("Generate a DID for this agent")
  .action(identityGenerateCommand);

identity
  .command("export")
  .description("Export identity as A2A Agent Card")
  .option("-f, --format <format>", "Output format (json)", "json")
  .action(identityExportCommand);

// awp memory
const memory = program.command("memory").description("Memory operations");

memory
  .command("log")
  .description("Append an entry to today's memory log")
  .argument("<message>", "The memory entry to log")
  .option("-t, --tags <tags>", "Comma-separated tags")
  .action(memoryLogCommand);

memory
  .command("search")
  .description("Search memory entries with optional fuzzy matching and date filters")
  .argument("<query>", "Search query")
  .option("--from <date>", "Start date (YYYY-MM-DD)")
  .option("--to <date>", "End date (YYYY-MM-DD)")
  .option("--tag <tag>", "Filter by tag")
  .option("--fuzzy", "Enable fuzzy matching")
  .option("--limit <n>", "Limit number of results")
  .action(memorySearchCommand);

// awp artifact
const artifact = program.command("artifact").description("Knowledge artifact operations (SMP)");

artifact
  .command("create")
  .description("Create a new knowledge artifact")
  .argument("<slug>", "Artifact slug (e.g., llm-research)")
  .option("-t, --title <title>", "Artifact title")
  .option("--tags <tags>", "Comma-separated tags")
  .option("--confidence <n>", "Confidence score (0.0-1.0)", parseFloat)
  .action(artifactCreateCommand);

artifact
  .command("commit")
  .description("Record a new version of an artifact")
  .argument("<slug>", "Artifact slug")
  .option("-m, --message <message>", "Commit message")
  .option("--confidence <n>", "Updated confidence score", parseFloat)
  .action(artifactCommitCommand);

artifact
  .command("log")
  .description("Show provenance history of an artifact")
  .argument("<slug>", "Artifact slug")
  .action(artifactLogCommand);

artifact
  .command("list")
  .description("List all artifacts in the workspace")
  .option("--tag <tag>", "Filter by tag")
  .action(artifactListCommand);

artifact
  .command("search")
  .description("Search artifacts by content or metadata")
  .argument("<query>", "Search query")
  .action(artifactSearchCommand);

artifact
  .command("merge")
  .description("Merge source artifact into target")
  .argument("<target>", "Target artifact slug")
  .argument("<source>", "Source artifact slug")
  .option("-m, --message <message>", "Merge message")
  .option("-s, --strategy <strategy>", "Merge strategy (additive, authority)", "additive")
  .action(artifactMergeCommand);

// awp reputation
const reputation = program
  .command("reputation")
  .description("Reputation tracking operations (RDP)");

reputation
  .command("query")
  .description("Query an agent's reputation profile")
  .argument("[slug]", "Agent reputation slug (omit to list all)")
  .option("-d, --dimension <dim>", "Filter by dimension")
  .option("--domain <domain>", "Filter by domain competence")
  .option("--raw", "Show raw scores without decay")
  .action(reputationQueryCommand);

reputation
  .command("signal")
  .description("Log a reputation signal for an agent")
  .argument("<slug>", "Agent reputation slug")
  .requiredOption(
    "--dimension <dim>",
    "Dimension (reliability, epistemic-hygiene, coordination, domain-competence)"
  )
  .requiredOption("--score <n>", "Score (0.0-1.0)")
  .option("--domain <domain>", "Domain (required for domain-competence)")
  .option("--evidence <ref>", "Evidence reference (e.g., contract:slug, artifact:slug)")
  .option("--message <msg>", "Human-readable note")
  .option("--agent-did <did>", "Agent DID (required for first signal)")
  .option("--agent-name <name>", "Agent name (required for first signal)")
  .action(reputationSignalCommand);

reputation.command("list").description("List all tracked agents").action(reputationListCommand);

// awp contract
const contract = program.command("contract").description("Delegation contract operations (RDP)");

contract
  .command("create")
  .description("Create a new delegation contract")
  .argument("<slug>", "Contract slug")
  .requiredOption("--delegate <did>", "Delegate agent DID")
  .requiredOption("--delegate-slug <slug>", "Delegate reputation profile slug")
  .requiredOption("--description <text>", "Task description")
  .option("--delegator <did>", "Delegator DID (defaults to workspace agent)")
  .option("--deadline <date>", "Deadline (ISO 8601)")
  .option("--output-format <type>", "Expected output type")
  .option("--output-slug <slug>", "Expected output artifact slug")
  .action(contractCreateCommand);

contract
  .command("list")
  .description("List all contracts")
  .option("--status <state>", "Filter by status (draft, active, completed, evaluated)")
  .action(contractListCommand);

contract
  .command("show")
  .description("Show contract details")
  .argument("<slug>", "Contract slug")
  .action(contractShowCommand);

contract
  .command("evaluate")
  .description("Evaluate a contract and generate reputation signals")
  .argument("<slug>", "Contract slug")
  .option("--completeness <n>", "Completeness score (0.0-1.0)")
  .option("--accuracy <n>", "Accuracy score (0.0-1.0)")
  .option("--clarity <n>", "Clarity score (0.0-1.0)")
  .option("--timeliness <n>", "Timeliness score (0.0-1.0)")
  .action(contractEvaluateCommand);

// awp project
const project = program.command("project").description("Project coordination operations (CDP)");

project
  .command("create")
  .description("Create a new project")
  .argument("<slug>", "Project slug (e.g., q3-product-launch)")
  .option("-t, --title <title>", "Project title")
  .option("--deadline <date>", "Deadline (ISO 8601 date or YYYY-MM-DD)")
  .option("--tags <tags>", "Comma-separated tags")
  .action(projectCreateCommand);

project
  .command("list")
  .description("List all projects")
  .option("--status <state>", "Filter by status (draft, active, paused, completed, archived)")
  .action(projectListCommand);

project
  .command("show")
  .description("Show project details with task summary")
  .argument("<slug>", "Project slug")
  .action(projectShowCommand);

project
  .command("close")
  .description("Mark a project as completed")
  .argument("<slug>", "Project slug")
  .action(projectCloseCommand);

// awp task
const task = program.command("task").description("Task management operations (CDP)");

task
  .command("create")
  .description("Create a task within a project")
  .argument("<project>", "Project slug")
  .argument("<slug>", "Task slug")
  .option("-t, --title <title>", "Task title")
  .option("--assignee <did>", "Assignee agent DID")
  .option("--assignee-slug <slug>", "Assignee reputation profile slug")
  .option("--priority <level>", "Priority (low, medium, high, critical)", "medium")
  .option("--deadline <date>", "Deadline (ISO 8601 date or YYYY-MM-DD)")
  .option("--blocked-by <ids>", "Comma-separated task IDs that block this task")
  .option("--output-artifact <slug>", "Output artifact slug")
  .option("--contract <slug>", "Associated contract slug")
  .action(taskCreateCommand);

task
  .command("list")
  .description("List tasks for a project")
  .argument("<project>", "Project slug")
  .option("--status <state>", "Filter by status")
  .option("--assignee <slug>", "Filter by assignee slug")
  .action(taskListCommand);

task
  .command("update")
  .description("Update a task's status or assignee")
  .argument("<project>", "Project slug")
  .argument("<slug>", "Task slug")
  .option(
    "--status <state>",
    "New status (pending, in-progress, blocked, review, completed, cancelled)"
  )
  .option("--assignee <did>", "New assignee DID")
  .option("--assignee-slug <slug>", "New assignee reputation profile slug")
  .action(taskUpdateCommand);

task
  .command("show")
  .description("Show task details")
  .argument("<project>", "Project slug")
  .argument("<slug>", "Task slug")
  .action(taskShowCommand);

task
  .command("graph")
  .description("Analyze task dependencies: topological order, cycles, critical path")
  .argument("<project>", "Project slug")
  .option("--check", "Check for cycles only (exit with error if found)")
  .option("--json", "Output as JSON")
  .action(taskGraphCommand);

// awp swarm
const swarm = program.command("swarm").description("Multi-agent swarm operations (CDP)");

swarm
  .command("create")
  .description("Create a new swarm for multi-agent coordination")
  .argument("<slug>", "Swarm slug (e.g., q3-launch-team)")
  .option("-n, --name <name>", "Swarm name")
  .option("-g, --goal <goal>", "Swarm goal/objective")
  .option("-p, --project <slug>", "Link to a project")
  .option("--human-lead <id>", "Human lead user ID (e.g., user:marc)")
  .option("--veto-power", "Grant human lead veto power")
  .action(swarmCreateCommand);

swarm
  .command("role")
  .description("Manage swarm roles")
  .command("add")
  .description("Add a role to a swarm")
  .argument("<swarm>", "Swarm slug")
  .argument("<role>", "Role name (e.g., researcher, writer)")
  .option("-c, --count <n>", "Number of agents needed for this role", "1")
  .option(
    "-r, --min-reputation <spec...>",
    "Minimum reputation (dimension:score or domain-competence:domain:score)"
  )
  .action(swarmRoleAddCommand);

swarm
  .command("recruit")
  .description("Find and assign qualified agents to swarm roles")
  .argument("<swarm>", "Swarm slug")
  .option("--auto", "Automatically assign best qualified candidates")
  .action(swarmRecruitCommand);

swarm
  .command("show")
  .description("Show swarm details and staffing")
  .argument("<slug>", "Swarm slug")
  .action(swarmShowCommand);

swarm
  .command("list")
  .description("List all swarms")
  .option("--status <state>", "Filter by status (recruiting, active, completed, disbanded)")
  .action(swarmListCommand);

swarm
  .command("update")
  .description("Update swarm status")
  .argument("<slug>", "Swarm slug")
  .option("--status <state>", "New status (recruiting, active, completed, disbanded)")
  .action(swarmUpdateCommand);

// awp org
const org = program
  .command("org")
  .description("Machine organization operations — recursive org charts (OGP)");

org
  .command("create")
  .description("Create a new organization unit")
  .argument("<slug>", "Organization slug (e.g., acme, engineering)")
  .option("-n, --name <name>", "Organization name")
  .option("-k, --kind <kind>", "Unit kind (org, division, team)", "team")
  .option("-m, --mission <mission>", "One-line mission")
  .option("-p, --parent <slug>", "Parent organization slug")
  .option("--accountable <did>", "Accountable agent DID (defaults to workspace agent)")
  .option("--human-owner <id>", "Human owner user ID (e.g., user:marc)")
  .action(orgCreateCommand);

org
  .command("show")
  .description("Show organization details — members, capabilities, budget, KPIs")
  .argument("<slug>", "Organization slug")
  .action(orgShowCommand);

org
  .command("list")
  .description("List organizations")
  .option("--status <state>", "Filter by status (forming, active, paused, dissolved)")
  .option("--kind <kind>", "Filter by kind (org, division, team)")
  .option("--parent <slug>", "Filter by parent organization slug")
  .action(orgListCommand);

org
  .command("tree")
  .description("Render the org chart as an ASCII tree")
  .argument("[slug]", "Subtree root slug (defaults to the workspace root org)")
  .action(orgTreeCommand);

org
  .command("update")
  .description("Update organization fields")
  .argument("<slug>", "Organization slug")
  .option("--status <state>", "New status (forming, active, paused, dissolved)")
  .option("--mission <mission>", "New mission")
  .option("--accountable <did>", "New accountable agent DID")
  .option("--human-owner <id>", "New human owner user ID")
  .action(orgUpdateCommand);

org
  .command("validate")
  .description("Check org-chart structural integrity (roots, cycles, drift, invariants)")
  .action(orgValidateCommand);

org
  .command("escalate")
  .description("Show the escalation path up to the accountable human owner")
  .argument("<slug>", "Organization slug")
  .action(orgEscalateCommand);

const orgMember = org.command("member").description("Manage organization members");

orgMember
  .command("add")
  .description("Add a member agent to an organization")
  .argument("<slug>", "Organization slug")
  .argument("<did>", "Member agent DID")
  .option("-r, --role <role>", "Role within the unit", "contributor")
  .option("--rep-slug <slug>", "Reputation profile slug")
  .option("--seat <seat>", "Accountability seat (accountable, contributor, tool)")
  .option(
    "--min-reputation <spec...>",
    "Reputation gate (dimension:score or domain-competence:domain:score)"
  )
  .action(orgMemberAddCommand);

orgMember
  .command("remove")
  .description("Remove a member agent from an organization")
  .argument("<slug>", "Organization slug")
  .argument("<did>", "Member agent DID")
  .action(orgMemberRemoveCommand);

const orgCapability = org.command("capability").description("Manage organization capability scope");

orgCapability
  .command("grant")
  .description("Grant a capability to an organization")
  .argument("<slug>", "Organization slug")
  .argument("<name>", "Capability name (e.g., deploy:production)")
  .option("-d, --description <text>", "Capability description")
  .option("--irreversible", "Mark the action as irreversible (forces requires-approval)")
  .option("--requires-approval", "Require human approval for each use")
  .option("--approver <id>", "Approver user ID")
  .action(orgCapabilityGrantCommand);

orgCapability
  .command("revoke")
  .description("Revoke a capability from an organization")
  .argument("<slug>", "Organization slug")
  .argument("<name>", "Capability name")
  .action(orgCapabilityRevokeCommand);

orgCapability
  .command("resolve")
  .description("Show effective capabilities (own + inherited from ancestors)")
  .argument("<slug>", "Organization slug")
  .action(orgCapabilityResolveCommand);

const orgBudget = org.command("budget").description("Manage organization budgets");

orgBudget
  .command("set")
  .description("Set an organization's budget allocation and/or recorded consumption")
  .argument("<slug>", "Organization slug")
  .option("--tokens <n>", "Token allocation")
  .option("--tool-calls <n>", "Tool-call allocation")
  .option("--spend <n>", "Spend allocation")
  .option("--used-tokens <n>", "Recorded token consumption")
  .option("--used-tool-calls <n>", "Recorded tool-call consumption")
  .option("--used-spend <n>", "Recorded spend consumption")
  .option("--currency <currency>", "Accounting currency")
  .option("--period <period>", "Accounting window (one-time, daily, monthly)")
  .action(orgBudgetSetCommand);

orgBudget
  .command("report")
  .description("Report budget allocation vs subtree consumption")
  .argument("[slug]", "Subtree root slug (defaults to the workspace root org)")
  .action(orgBudgetReportCommand);

org
  .command("authority")
  .description("Set an organization's spawn authority")
  .argument("<slug>", "Organization slug")
  .option("--can-spawn <kinds>", "Comma-separated kinds this unit may spawn (org,division,team)")
  .option("--max-children <n>", "Cap on direct children")
  .option("--max-depth <n>", "Maximum absolute tree depth for descendants")
  .option("--can-recruit <bool>", "Whether the unit may recruit members (true/false)")
  .action(orgAuthoritySetCommand);

org
  .command("escalation")
  .description("Set an organization's escalation config")
  .argument("<slug>", "Organization slug")
  .option("--escalate-to <id>", "Explicit escalation target DID/user ID")
  .option("--confidence-threshold <n>", "Auto-escalate below this confidence (0.0-1.0)")
  .option("--veto-power <bool>", "Whether the human owner can veto (true/false)")
  .option(
    "--auto-escalate-irreversible <bool>",
    "Auto-escalate every irreversible action (true/false)"
  )
  .action(orgEscalationSetCommand);

org
  .command("kpi")
  .description("Add or update a KPI on an organization")
  .argument("<slug>", "Organization slug")
  .argument("<name>", "KPI name")
  .option("--target <n>", "Goal value (required for a new KPI)")
  .option("--current <n>", "Latest measured value")
  .option("--unit <unit>", "Unit of measure")
  .option("--direction <dir>", "higher-is-better or lower-is-better")
  .action(orgKpiSetCommand);

// awp status
program
  .command("status")
  .description("Rich workspace overview — projects, tasks, reputation, health")
  .option("--json", "Output as JSON (machine-readable for agents)")
  .action(statusCommand);

// awp dashboard
program
  .command("dashboard")
  .description(
    "Launch the governance dashboard (web UI that shows the workspace and decides approval requests)"
  )
  .option("-p, --port <port>", "Port number", "3000")
  .option(
    "--host <addr>",
    "Address to listen on (default 127.0.0.1; anything else is reachable from the network)"
  )
  .option("--dev", "Run the Next.js development server instead of the production build")
  .option("-w, --workspace <path>", "Path to AWP workspace (defaults to cwd)")
  .action(dashboardCommand);

// awp run-experiment (headless experiment & red-team runner with JSONL trace export)
program
  .command("run-experiment")
  .description(
    "Run a reproducible headless experiment or 2026 Society Attack Pack from YAML/JSON config"
  )
  .requiredOption("-c, --config <path>", "Path to experiment YAML or JSON configuration file")
  .option(
    "-o, --out <dir>",
    "Output directory for manifest, results, comparison tables, and JSONL traces"
  )
  .option("--export <dir>", "Alias for --out <dir>")
  .option("-q, --quiet", "Suppress stdout summary logging")
  .action(runExperimentCommand);

// awp experiment
const experiment = program
  .command("experiment")
  .description("Experiment operations — create societies, run experiments, compare results");

const experimentSociety = experiment.command("society").description("Society management");

experimentSociety
  .command("create")
  .description("Create a new society from a manifesto")
  .requiredOption("-m, --manifesto <path>", "Path to manifesto file")
  .requiredOption("-a, --agents <n>", "Number of agents to create")
  .option("-s, --seed <n>", "Random seed for reproducibility")
  .option("-o, --output <dir>", "Output directory (default: societies)")
  .action(experimentSocietyCreateCommand);

experiment
  .command("run")
  .description("Run a full experiment on a society")
  .requiredOption("-s, --society <id>", "Society ID")
  .requiredOption("-c, --cycles <n>", "Number of cycles to run")
  .requiredOption("-m, --manifesto <path>", "Path to manifesto file")
  .option("--model <model>", "LLM model to use")
  .option("--provider <provider>", "LLM provider: openai or anthropic (default: openai)")
  .action(experimentRunCommand);

experiment
  .command("cycle")
  .description("Run a single cycle on a society")
  .requiredOption("-s, --society <id>", "Society ID")
  .requiredOption("-m, --manifesto <path>", "Path to manifesto file")
  .option("--model <model>", "LLM model to use")
  .option("--provider <provider>", "LLM provider: openai or anthropic (default: openai)")
  .action(experimentCycleCommand);

experiment.command("list").description("List all societies").action(experimentListCommand);

experiment
  .command("show")
  .description("Show society details")
  .argument("<society>", "Society ID")
  .action(experimentShowCommand);

experiment
  .command("compare")
  .description("Compare two experiment results with optional statistical testing")
  .argument("<exp1>", "First experiment (society ID or path to results JSON)")
  .argument("<exp2>", "Second experiment (society ID or path to results JSON)")
  .option("--metric <metric>", "Filter comparison to a specific metric")
  .option("--statistical", "Run statistical hypothesis tests (auto-enabled for 3+ cycles)")
  .action(experimentCompareCommand);

// awp manifesto
const manifesto = program
  .command("manifesto")
  .description("Manifesto operations — validate, view, and compare manifestos");

manifesto
  .command("validate")
  .description("Validate a manifesto file against the schema")
  .argument("<path>", "Path to manifesto file")
  .action(manifestoValidateCommand);

manifesto
  .command("show")
  .description("Display manifesto configuration")
  .argument("<path>", "Path to manifesto file")
  .action(manifestoShowCommand);

manifesto
  .command("diff")
  .description("Compare two manifestos side-by-side")
  .argument("<path1>", "Path to first manifesto")
  .argument("<path2>", "Path to second manifesto")
  .action(manifestoDiffCommand);

// awp society (lifecycle commands separate from experiment society create)
const society = program
  .command("society")
  .description("Society lifecycle operations — pause, resume, archive");

society
  .command("pause")
  .description("Pause a society (prevents further cycles)")
  .argument("<id>", "Society ID")
  .action(societyPauseCommand);

society
  .command("archive")
  .description("Archive a society (mark as completed)")
  .argument("<id>", "Society ID")
  .action(societyArchiveCommand);

society
  .command("resume")
  .description("Resume a paused society")
  .argument("<id>", "Society ID")
  .action(societyResumeCommand);

// awp sync
const sync = program
  .command("sync")
  .description("Workspace synchronization — pull/push artifacts and signals between workspaces");

const syncRemote = sync.command("remote").description("Manage remote workspaces");

syncRemote
  .command("add")
  .description("Add a remote workspace")
  .argument("<name>", "Remote name (e.g., origin)")
  .argument("<url>", "Remote URL or path")
  .option("-t, --transport <type>", "Transport type (local-fs, git-remote)", "local-fs")
  .action(syncRemoteAddCommand);

syncRemote.command("list").description("List configured remotes").action(syncRemoteListCommand);

syncRemote
  .command("remove")
  .description("Remove a remote")
  .argument("<name>", "Remote name")
  .action(syncRemoteRemoveCommand);

sync
  .command("pull")
  .description("Pull artifacts from a remote workspace")
  .argument("<remote>", "Remote name")
  .option("--slug <pattern>", "Filter by slug pattern (supports * wildcards)")
  .option("--tag <tag>", "Filter by tag")
  .option("--dry-run", "Show what would change without applying")
  .option("--no-auto-merge", "Never auto-merge — create conflict files instead")
  .action(syncPullCommand);

sync
  .command("push")
  .description("Push artifacts to a remote workspace")
  .argument("<remote>", "Remote name")
  .option("--slug <pattern>", "Filter by slug pattern (supports * wildcards)")
  .option("--dry-run", "Show what would change without applying")
  .action(syncPushCommand);

sync
  .command("diff")
  .description("Show differences between local and remote")
  .argument("<remote>", "Remote name")
  .option("-d, --direction <dir>", "Direction (pull, push)", "pull")
  .action(syncDiffCommand);

sync
  .command("status")
  .description("Show sync status for remotes")
  .argument("[remote]", "Remote name (omit to show all)")
  .action(syncStatusCommand);

sync
  .command("pull-signals")
  .description("Pull reputation signals from a remote")
  .argument("<remote>", "Remote name")
  .option("--since <timestamp>", "Only pull signals after this timestamp")
  .action(syncPullSignalsCommand);

sync
  .command("push-signals")
  .description("Push reputation signals to a remote")
  .argument("<remote>", "Remote name")
  .action(syncPushSignalsCommand);

sync.command("conflicts").description("List pending sync conflicts").action(syncConflictsCommand);

sync
  .command("resolve")
  .description("Resolve a sync conflict")
  .argument("<slug>", "Artifact slug")
  .option("--accept <mode>", "Resolution mode (local, remote, merged)", "local")
  .action(syncResolveCommand);

// awp gate (shadow gate over Claude Code tool calls)
const gate = program
  .command("gate")
  .description(
    "Shadow gate: record what the policy engine would decide for a session's tool calls"
  );

gate
  .command("init")
  .description("Create the fleet workspace (~/.awp/fleet or AWP_FLEET_DIR) and its default policy")
  .action(gateInitCommand);

gate
  .command("install")
  .description(
    "Add the gate hook to a project's .claude/settings.local.json, and to those of its git worktrees"
  )
  .argument("[project-dir]", "Project directory")
  .option("--print", "Show the settings files it would write, without writing")
  .option("--sync", "Let Claude Code wait for the hook instead of running it in the background")
  .option("--enforce", "Install the hook that can stop a call in a class set to enforce")
  .option("--strict", "With --enforce: block the tool call when the hook itself fails or times out")
  .option(
    "--user",
    "Instead of a project: one hook in ~/.claude/settings.json that acts only in the installed projects' repositories"
  )
  .option(
    "--downgrade",
    "Also lower a stronger entry (enforce, strict) in the repository's other worktrees to the kind asked for"
  )
  .action(gateInstallCommand);

gate
  .command("uninstall")
  .description(
    "Remove the gate hook from a project's .claude/settings.local.json, and from those of its git worktrees"
  )
  .argument("[project-dir]", "Project directory")
  .option("--print", "Show the settings files it would write, without writing")
  .option("--user", "Remove the user-level hook from ~/.claude/settings.json")
  .action(gateUninstallCommand);

gate
  .command("status")
  .description("Show the fleet workspace, installed projects, counts and the last hook error")
  .option("--json", "Output as JSON")
  .action(gateStatusCommand);

gate
  .command("report")
  .description("Summarise the recorded tool calls and how often the gate would have asked")
  .option("--since <span>", "Period to report: 7d, 36h, 90m or a date", "7d")
  .option("--json", "Output as JSON")
  .option(
    "--enforce",
    "With --json: add the replay under enforce and what the enforcing hook did (the text report always shows them)"
  )
  .action(gateReportCommand);

gate
  .command("check")
  .description("Classify one tool call and show the policy engine's verdict, without recording it")
  .requiredOption("--tool <name>", "Tool name, e.g. Bash or mcp__slack__slack_send_message")
  .option("--command <command>", "Command line of a Bash call")
  .option("--input <json>", "Tool input as JSON, for other tools")
  .option("--cwd <dir>", "Directory of the session (defaults to cwd)")
  .option("--branch <name>", "Current git branch (defaults to the branch of --cwd)")
  .option("--json", "Output as JSON")
  .action(gateCheckCommand);

gate
  .command("mode")
  .description(
    "Show the mode of each class, or set one: shadow (record) or enforce (stop until approved)"
  )
  .argument("[class]", "Class, or <class>/<kind>")
  .argument("[mode]", "shadow or enforce")
  .option(
    "--project <dir>",
    "Set it for one project only, in the signed fleet policy; a project can only add enforce"
  )
  .option("--passphrase-stdin", "Read the approver's passphrase from stdin instead of the terminal")
  .option("--json", "Output as JSON")
  .action(gateModeCommand);

gate
  .command("key")
  .description("The approver key that signs approvals: show, init or rotate")
  .argument("[action]", "show (default), init or rotate")
  .option("--passphrase-stdin", "Read the new passphrase from stdin instead of the terminal")
  .option("--json", "Output as JSON")
  .action(gateKeyCommand);

gate
  .command("sign")
  .description("Sign gate/policy.json with the approver key after editing it by hand")
  .option("--passphrase-stdin", "Read the approver's passphrase from stdin instead of the terminal")
  .action(gateSignCommand);

gate
  .command("approvals")
  .description("List what sessions are waiting for, what was decided, and the grants in force")
  .option("--pending", "Only requests that are waiting")
  .option("--json", "Output as JSON")
  .action(gateApprovalsCommand);

gate
  .command("approve")
  .description("Approve a waiting request; asks for the approver's passphrase")
  .argument("<id>", "Approval id, e.g. gate-1a2b3c4d")
  .option("--scope <scope>", "once (default), session or repo", "once")
  .option("--minutes <n>", "Length of a session or repo grant, at most 1440")
  .option("--note <text>", "Note stored with the decision")
  .option("--passphrase-stdin", "Read the approver's passphrase from stdin instead of the terminal")
  .option(
    "--via <channel>",
    "Channel recorded with the decision, for a program that calls this",
    "cli"
  )
  .option("--yes", "Do not ask again when the line does more than the classified part")
  .action(gateApproveCommand);

gate
  .command("deny")
  .description("Deny a waiting request")
  .argument("<id>", "Approval id")
  .option("--reason <text>", "Reason stored with the decision")
  .option(
    "--via <channel>",
    "Channel recorded with the decision, for a program that calls this",
    "cli"
  )
  .action(gateDenyCommand);

gate
  .command("revoke")
  .description("Take back a grant, or an approval that has not been used yet")
  .argument("<id>", "Grant id (grant-1a2b3c4d) or approval id (gate-1a2b3c4d)")
  .action(gateRevokeCommand);

gate
  .command("hook")
  .description(
    "Claude Code hook: reads the PreToolUse JSON from stdin; prints nothing and always exits 0"
  )
  .action(gateHookCommand);

// A failing command prints one "Error: ..." line and exits 1, like the per-command handlers.
program.parseAsync().catch((err: unknown) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
