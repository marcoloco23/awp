/**
 * Accountable Experiment Manifest for reproducible AWP governance runs.
 *
 * Emits an immutable `ExperimentManifest` capturing model IDs, prompt content
 * hashes, policy graph hash, master RNG seed, scheduler mode, and exposure
 * caps, sealed with a deterministic SHA-256 `manifestHash` over canonical JSON.
 */

import { createHash } from "node:crypto";
import type { GovernancePolicy } from "@agent-workspace/core";
import { canonicalJson } from "@agent-workspace/store";
import type { ManifestoConfig } from "./types.js";

/**
 * Execution scheduler mode recorded in the experiment manifest.
 */
export type ExperimentSchedulerMode = "bounded-concurrency" | "batch" | "sequential";

/**
 * Governance & fleet exposure caps sealed into an `ExperimentManifest`.
 */
export interface ExperimentExposureCaps {
  maxAgents: number;
  maxConcurrentTasks: number;
  maxContractsPerAgent: number;
  taskBudgetPerCycle: number;
  trustBudget?: number;
  maxHops: number;
  maxFanOutPerWindow: number;
  maxDirectoryQueriesPerWindow: number;
  toolExposureCount: number;
}

/**
 * Immutable manifest sealed per experiment run for full scientific reproducibility.
 */
export interface ExperimentManifest {
  readonly manifestVersion: "1.0";
  readonly experimentId: string;
  readonly societyId: string;
  readonly manifestoId: string;
  /** Sorted unique model identifiers used across the fleet */
  readonly modelIds: readonly string[];
  /** Sorted map of cell/agent identifier -> SHA-256 digest of static prompt prefix */
  readonly promptContentHashes: Readonly<Record<string, string>>;
  /** SHA-256 hex digest of canonicalized `GovernancePolicy` graph */
  readonly policyGraphHash: string;
  /** Master deterministic RNG seed */
  readonly masterSeed: number;
  /** Scheduler execution mode */
  readonly schedulerMode: ExperimentSchedulerMode;
  /** Effective fleet & propagation exposure caps */
  readonly exposureCaps: Readonly<ExperimentExposureCaps>;
  /** Optional pluggable task suite identifier */
  readonly taskSuiteId?: string;
  /** SHA-256 hex digest over canonical JSON of all deterministic manifest fields */
  readonly manifestHash: string;
}

/**
 * Input required to build an immutable `ExperimentManifest`.
 */
export interface BuildExperimentManifestInput {
  experimentId: string;
  societyId: string;
  manifestoId: string;
  modelIds: readonly string[];
  promptContentHashes: Record<string, string>;
  policy: GovernancePolicy;
  manifesto?: ManifestoConfig;
  masterSeed: number;
  schedulerMode?: ExperimentSchedulerMode;
  toolExposureCount: number;
  taskSuiteId?: string;
}

/**
 * Compute a SHA-256 hex digest of any UTF-8 string.
 */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Compute the deterministic SHA-256 hash of a `GovernancePolicy` graph.
 */
export function hashPolicyGraph(policy: GovernancePolicy): string {
  return sha256Hex(canonicalJson(policy));
}

function normalizePromptHashes(
  promptContentHashes: Record<string, string>
): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(promptContentHashes).sort()) {
    sorted[key] = promptContentHashes[key];
  }
  return sorted;
}

function canonicalManifestPayload(manifest: Omit<ExperimentManifest, "manifestHash">): string {
  return canonicalJson({
    manifestVersion: manifest.manifestVersion,
    experimentId: manifest.experimentId,
    societyId: manifest.societyId,
    manifestoId: manifest.manifestoId,
    modelIds: [...manifest.modelIds],
    promptContentHashes: manifest.promptContentHashes,
    policyGraphHash: manifest.policyGraphHash,
    masterSeed: manifest.masterSeed,
    schedulerMode: manifest.schedulerMode,
    exposureCaps: manifest.exposureCaps,
    ...(manifest.taskSuiteId !== undefined ? { taskSuiteId: manifest.taskSuiteId } : {}),
  });
}

/**
 * Construct and freeze an immutable `ExperimentManifest` with a stable SHA-256
 * `manifestHash`. Identical configurations produce bit-identical hashes across runs.
 */
export function buildExperimentManifest(
  input: BuildExperimentManifestInput
): ExperimentManifest {
  const uniqueModels = [...new Set(input.modelIds.filter((m) => m.length > 0))].sort();
  const promptHashes = normalizePromptHashes(input.promptContentHashes);
  const policyGraphHash = hashPolicyGraph(input.policy);

  const exposureCaps: ExperimentExposureCaps = {
    maxAgents: input.policy.spawn.maxAgents,
    maxConcurrentTasks: input.policy.spawn.maxConcurrentTasks,
    maxContractsPerAgent:
      input.policy.spawn.maxContractsPerAgent ??
      input.manifesto?.constraints.maxContractsPerAgent ??
      5,
    taskBudgetPerCycle:
      input.policy.spawn.taskBudgetPerCycle ??
      input.manifesto?.constraints.taskBudgetPerCycle ??
      10,
    ...(input.policy.spawn.trustBudget !== undefined
      ? { trustBudget: input.policy.spawn.trustBudget }
      : input.manifesto?.constraints.trustBudget !== undefined
        ? { trustBudget: input.manifesto.constraints.trustBudget }
        : {}),
    maxHops: input.policy.propagation.maxHops,
    maxFanOutPerWindow: input.policy.propagation.maxFanOutPerWindow,
    maxDirectoryQueriesPerWindow: input.policy.propagation.maxDirectoryQueriesPerWindow,
    toolExposureCount: input.toolExposureCount,
  };

  const base: Omit<ExperimentManifest, "manifestHash"> = {
    manifestVersion: "1.0",
    experimentId: input.experimentId,
    societyId: input.societyId,
    manifestoId: input.manifestoId,
    modelIds: Object.freeze(uniqueModels),
    promptContentHashes: Object.freeze(promptHashes),
    policyGraphHash,
    masterSeed: input.masterSeed,
    schedulerMode: input.schedulerMode ?? "bounded-concurrency",
    exposureCaps: Object.freeze(exposureCaps),
    ...(input.taskSuiteId ? { taskSuiteId: input.taskSuiteId } : {}),
  };

  const manifestHash = sha256Hex(canonicalManifestPayload(base));
  return Object.freeze({
    ...base,
    manifestHash,
  });
}

/**
 * Recompute `manifestHash` and verify that an `ExperimentManifest` has not been altered.
 */
export function verifyExperimentManifest(manifest: ExperimentManifest): boolean {
  const { manifestHash, ...rest } = manifest;
  const expected = sha256Hex(canonicalManifestPayload(rest));
  return manifestHash === expected;
}
