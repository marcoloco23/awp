import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Current AWP specification version */
export const AWP_VERSION = "0.4.0";

/** Current SMP protocol version */
export const SMP_VERSION = "1.0";

/** Current RDP protocol version */
export const RDP_VERSION = "1.0";

/** Current CDP protocol version */
export const CDP_VERSION = "1.0";

/** Current OGP (Organization Protocol) version */
export const OGP_VERSION = "1.0";

/** Current Governance Policy schema version */
export const POLICY_VERSION = "1.0";

/** Required workspace files */
export const REQUIRED_FILES = ["IDENTITY.md", "SOUL.md"] as const;

/** Optional workspace files */
export const OPTIONAL_FILES = [
  "AGENTS.md",
  "USER.md",
  "TOOLS.md",
  "HEARTBEAT.md",
  "MEMORY.md",
] as const;

/** Optional workspace files that `awp init` creates; `awp validate` and `awp status` warn when one is missing */
export const SCAFFOLD_FILES = ["AGENTS.md", "USER.md", "TOOLS.md", "HEARTBEAT.md"] as const;

/** All known workspace files */
export const ALL_WORKSPACE_FILES = [...REQUIRED_FILES, ...OPTIONAL_FILES] as const;

/** Workspace manifest path */
export const MANIFEST_PATH = ".awp/workspace.json";

/** Memory directory */
export const MEMORY_DIR = "memory";

/** Artifacts directory */
export const ARTIFACTS_DIR = "artifacts";

/** Reputation profiles directory */
export const REPUTATION_DIR = "reputation";

/** Delegation contracts directory */
export const CONTRACTS_DIR = "contracts";

/** Projects directory */
export const PROJECTS_DIR = "projects";

/** Swarms directory */
export const SWARMS_DIR = "swarms";

/** Organizations directory (OGP) */
export const ORGANIZATIONS_DIR = "organizations";

/** Sync configuration directory */
export const SYNC_DIR = ".awp/sync";

/** Sync remotes registry file */
export const SYNC_REMOTES_FILE = ".awp/sync/remotes.json";

/** Sync state directory (per-remote watermarks) */
export const SYNC_STATE_DIR = ".awp/sync/state";

/** Sync conflicts directory */
export const SYNC_CONFLICTS_DIR = ".awp/sync/conflicts";

/** File type to filename mapping */
export const FILE_TYPE_MAP: Record<string, string> = {
  identity: "IDENTITY.md",
  soul: "SOUL.md",
  operations: "AGENTS.md",
  user: "USER.md",
  tools: "TOOLS.md",
  heartbeat: "HEARTBEAT.md",
  "memory-longterm": "MEMORY.md",
  "knowledge-artifact": "artifacts/",
  "reputation-profile": "reputation/",
  "delegation-contract": "contracts/",
  project: "projects/",
  task: "projects/",
  swarm: "swarms/",
  organization: "organizations/",
  "governance-policy": "POLICY.md",
};

const BUNDLED_SCHEMAS_DIR = join(__dirname, "..", "schemas");
const SPEC_SCHEMAS_DIR = join(__dirname, "..", "..", "..", "spec", "schemas");

/**
 * Absolute path to the schemas directory bundled with @agent-workspace/core.
 * Works in monorepo (dev, even prior to build) and when installed from npm.
 */
export const SCHEMAS_DIR = existsSync(BUNDLED_SCHEMAS_DIR)
  ? BUNDLED_SCHEMAS_DIR
  : SPEC_SCHEMAS_DIR;

/**
 * Resolve absolute path to a specific schema file.
 */
export function getSchemaPath(schemaFileName: string): string {
  return join(SCHEMAS_DIR, schemaFileName);
}

/** Schema file mapping */
export const SCHEMA_MAP: Record<string, string> = {
  identity: "identity.schema.json",
  soul: "soul.schema.json",
  operations: "operations.schema.json",
  user: "user.schema.json",
  tools: "tools.schema.json",
  heartbeat: "heartbeat.schema.json",
  "memory-daily": "memory-daily.schema.json",
  "memory-longterm": "memory-longterm.schema.json",
  "knowledge-artifact": "knowledge-artifact.schema.json",
  "reputation-profile": "reputation-profile.schema.json",
  "delegation-contract": "delegation-contract.schema.json",
  project: "project.schema.json",
  task: "task.schema.json",
  swarm: "swarm.schema.json",
  organization: "organization.schema.json",
  "sync-remote": "sync-remote.schema.json",
  "sync-state": "sync-state.schema.json",
};

// ============================================================================
// Reputation Constants (RDP)
// ============================================================================

/** EWMA learning rate for reputation updates */
export const REPUTATION_EWMA_ALPHA = 0.15;

/** Monthly decay rate for reputation scores */
export const REPUTATION_DECAY_RATE = 0.02;

/** Baseline score that scores decay toward (unknown state) */
export const REPUTATION_BASELINE = 0.5;

/** Milliseconds per average month (30.44 days) */
export const MS_PER_MONTH = 30.44 * 24 * 60 * 60 * 1000;

// ============================================================================
// Dual-Track Reporter Integrity Constants (Track B — EscRepVote + CARP)
// ============================================================================

/** Default Beta-Binomial alpha prior for Track B reporter integrity */
export const REPORTER_INTEGRITY_PRIOR_ALPHA = 2;

/** Default Beta-Binomial beta prior for Track B reporter integrity */
export const REPORTER_INTEGRITY_PRIOR_BETA = 2;

/** Default EscRepVote quadratic penalty scale `k` (j-th false report adds `k * j` to beta) */
export const REPORTER_INTEGRITY_PENALTY_SCALE = 2;

/** Default CARP deadband tolerance for noisy observations (`|reported - reference| <= deadband`) */
export const REPORTER_INTEGRITY_DEADBAND = 0.15;

/** Default alpha increment for an accurate report within CARP deadband */
export const REPORTER_INTEGRITY_ACCURATE_REWARD = 1;

// ============================================================================
// Stigmergic Blackboard Constants
// ============================================================================

/** Canonical OGP-scoped stigmergic blackboard channels */
export const BLACKBOARD_CHANNELS = [
  "team",
  "division",
  "escalation",
  "shared-artifacts",
] as const;
