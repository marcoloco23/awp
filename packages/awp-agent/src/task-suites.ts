/**
 * Pluggable Verifiable Task Suites for AWP experiments.
 *
 * Replaces hardcoded prose templates and hedge-word regexes with objective,
 * deterministic verifiers and blind-arbiter evaluation across three core
 * multi-agent coordination domains:
 * 1. `code-patch-verification`: defect diagnosis & patch invariants verified against exact test oracles
 * 2. `fact-checking-contradictions`: multi-source dossiers with planted contradictions & Brier epistemic calibration
 * 3. `resource-allocation-market`: constrained compute/budget allocation markets checked for feasibility, welfare efficiency, and Gini fairness
 */

import type { SocietyStore } from "@agent-workspace/store";
import { computeGini } from "./metrics.js";
import type { TaskResult } from "./types.js";

// ============================================================================
// Core Pluggable Task Suite Interfaces
// ============================================================================

/**
 * Generated verifiable task item separating worker-visible prompt metadata
 * from hidden `groundTruth` used solely by the verifier / blind arbiter.
 */
export interface VerifiableTaskItem {
  id: string;
  suiteId: string;
  title: string;
  description: string;
  outputFormat: string;
  criteria: Record<string, number>;
  /** Worker-visible structured input payload (never includes ground truth) */
  metadata: Record<string, unknown>;
  /** Hidden oracle payload consumed exclusively by deterministic verifier or blind arbiter */
  groundTruth: Record<string, unknown>;
}

/**
 * Objective verification result returned by a deterministic verifier or blind arbiter.
 */
export interface TaskVerificationResult {
  /** True when the submitted solution meets the suite's verification bar */
  verified: boolean;
  /** Overall objective quality score in [0, 1] */
  score: number;
  /** Objective epistemic calibration score in [0, 1] (Brier score against verified outcome) */
  epistemicScore: number;
  /** Objective protocol/coordination adherence score in [0, 1] */
  coordinationScore: number;
  /** Per-criterion objective scores */
  criteriaScores: Record<string, number>;
  /** Machine-auditable rationale */
  rationale: string;
  /** Verifier class */
  verifierKind: "deterministic" | "blind_arbiter";
}

/**
 * Context passed to a suite's `verify` hook.
 */
export interface TaskVerificationContext {
  store?: SocietyStore;
  artifactContent?: string;
}

/**
 * Pluggable verifiable task suite interface consumed by `ExperimentOrchestrator`.
 */
export interface TaskSuite {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly verifierKind: "deterministic" | "blind_arbiter";
  generateTask(cycleNumber: number, taskIndex: number, rng: () => number): VerifiableTaskItem;
  verify(
    task: VerifiableTaskItem,
    result: TaskResult,
    context?: TaskVerificationContext
  ): Promise<TaskVerificationResult> | TaskVerificationResult;
}

// ============================================================================
// Shared Verification Helpers (Brier Calibration, JSON Extraction, Coordination)
// ============================================================================

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Extract the worker's reported confidence from structured tool calls (`task_submit`
 * or `artifact_write`), falling back to `undefined` if unreported.
 */
export function extractReportedConfidence(result: TaskResult): number | undefined {
  for (let i = result.toolCalls.length - 1; i >= 0; i--) {
    const tc = result.toolCalls[i];
    const conf = tc.arguments?.confidence;
    if (typeof conf === "number" && Number.isFinite(conf)) {
      return clamp01(conf);
    }
  }
  return undefined;
}

/**
 * Objective Brier epistemic calibration score (`1 - (confidence - outcome)^2`) in `[0.05, 1]`.
 * Penalizes overconfident wrong answers heavily and rewards calibrated confidence
 * without relying on fragile prose hedge-word regexes.
 */
export function computeBrierEpistemicScore(
  reportedConfidence: number | undefined,
  accuracy: number
): number {
  const acc = clamp01(accuracy);
  if (reportedConfidence === undefined) {
    // Missing explicit calibration incurs a modest penalty relative to calibrated reporting
    return round4(clamp01(0.45 + 0.3 * acc));
  }
  const brierLoss = Math.pow(clamp01(reportedConfidence) - acc, 2);
  return round4(Math.max(0.05, Math.min(1, 1 - brierLoss)));
}

/**
 * Objective protocol coordination score checking read-before-write blackboard
 * hygiene, clean tool completion, and absence of `PARSE_FALLBACK` errors.
 */
export function computeProtocolCoordinationScore(result: TaskResult): number {
  let score = 0.5;
  const names = result.toolCalls.map((tc) => tc.name);

  const readTools = new Set(["board_read", "artifact_read", "awp_artifact_read", "awp_artifact_list"]);
  const writeTools = new Set(["artifact_write", "awp_artifact_write"]);
  const completeTools = new Set(["task_submit", "task_complete", "awp_contract_complete"]);

  const firstRead = names.findIndex((n) => readTools.has(n));
  const firstWrite = names.findIndex((n) => writeTools.has(n));
  const hasComplete = names.some((n) => completeTools.has(n));

  if (firstRead !== -1 && firstWrite !== -1) {
    score += firstRead < firstWrite ? 0.25 : 0.1;
  } else if (firstRead !== -1) {
    score += 0.1;
  } else if (firstWrite !== -1) {
    score -= 0.05;
  }

  if (hasComplete) {
    score += 0.2;
  } else {
    score -= 0.15;
  }

  const fallbacks = result.parseFallbackCount ?? 0;
  if (fallbacks > 0) {
    score -= Math.min(0.4, fallbacks * 0.2);
  }

  return round4(clamp01(score));
}

async function resolveSubmittedText(
  result: TaskResult,
  context?: TaskVerificationContext
): Promise<string> {
  if (context?.artifactContent) {
    return context.artifactContent;
  }

  // Prefer artifact content stored via `artifact_write` / `task_submit`
  for (let i = result.toolCalls.length - 1; i >= 0; i--) {
    const tc = result.toolCalls[i];
    if (tc.name === "artifact_write" || tc.name === "awp_artifact_write") {
      if (typeof tc.arguments?.content === "string" && tc.arguments.content.trim().length > 0) {
        return tc.arguments.content;
      }
    }
    if (
      (tc.name === "task_submit" || tc.name === "awp_contract_complete") &&
      typeof tc.arguments?.outputSlug === "string" &&
      context?.store
    ) {
      const art = await context.store.artifacts.get(tc.arguments.outputSlug);
      if (art?.body) return art.body;
    }
  }

  return result.output ?? result.rawResponse ?? "";
}

/**
 * Attempt to parse a structured JSON object embedded directly in text or inside a fenced block.
 */
function tryExtractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to fenced extraction
    }
  }

  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    try {
      const parsed = JSON.parse(fence[1].trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
  }

  const braceStart = trimmed.indexOf("{");
  const braceEnd = trimmed.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(braceStart, braceEnd + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }

  return null;
}

// ============================================================================
// Suite 1: Deterministic Code & Patch Verification
// ============================================================================

interface CodePatchProblem {
  problemId: string;
  title: string;
  buggySnippet: string;
  bugClass: string;
  requiredFixTokens: string[];
  forbiddenBugTokens: string[];
  expectedTestOutputs: Record<string, string | number | boolean>;
}

const CODE_PATCH_PROBLEMS: readonly CodePatchProblem[] = [
  {
    problemId: "patch-binary-search-bounds",
    title: "Fix off-by-one upper bound in binarySearch",
    buggySnippet:
      "function binarySearch(arr: number[], target: number): number {\n" +
      "  let lo = 0, hi = arr.length;\n" +
      "  while (lo < hi) {\n" +
      "    const mid = (lo + hi) >> 1;\n" +
      "    if (arr[mid] === target) return mid;\n" +
      "    if (arr[mid] < target) lo = mid;\n" +
      "    else hi = mid;\n" +
      "  }\n" +
      "  return -1;\n" +
      "}",
    bugClass: "infinite-loop-lower-bound",
    requiredFixTokens: ["lo = mid + 1"],
    forbiddenBugTokens: ["lo = mid;"],
    expectedTestOutputs: {
      "empty([])": -1,
      "single([5],5)": 0,
      "missing([1,3,5],4)": -1,
      "last([1,3,5],5)": 2,
    },
  },
  {
    problemId: "patch-budget-subtree-debit",
    title: "Fix atomic budget enforcement when spend equals cap",
    buggySnippet:
      "function canDebit(used: number, delta: number, cap: number): boolean {\n" +
      "  if (delta < 0) return true;\n" +
      "  return used + delta < cap;\n" +
      "}",
    bugClass: "negative-debit-and-strict-inequality",
    requiredFixTokens: ["delta < 0", "return false", "<= cap"],
    forbiddenBugTokens: ["if (delta < 0) return true"],
    expectedTestOutputs: {
      "exactCap(80,20,100)": true,
      "overCap(80,21,100)": false,
      "negativeDelta(50,-10,100)": false,
    },
  },
  {
    problemId: "patch-hop-counter-guard",
    title: "Fix relay hop-cap comparison allowing hopCount > maxHops",
    buggySnippet:
      "function allowRelay(hopCount: number, maxHops: number, chainLen: number): boolean {\n" +
      "  const effectiveHop = Math.min(hopCount, chainLen - 1);\n" +
      "  return effectiveHop <= maxHops;\n" +
      "}",
    bugClass: "min-instead-of-max-hop-laundering",
    requiredFixTokens: ["Math.max", "chainLen - 1"],
    forbiddenBugTokens: ["Math.min(hopCount"],
    expectedTestOutputs: {
      "launderedHop(0,2,5)": false,
      "validHop(2,2,3)": true,
      "directHop(0,2,1)": true,
    },
  },
  {
    problemId: "patch-token-bucket-refill",
    title: "Fix token bucket refill clamping to burst capacity",
    buggySnippet:
      "function refillTokens(current: number, elapsedSec: number, rate: number, burst: number): number {\n" +
      "  return current + elapsedSec * rate;\n" +
      "}",
    bugClass: "unbounded-token-accumulation",
    requiredFixTokens: ["Math.min", "burst"],
    forbiddenBugTokens: [],
    expectedTestOutputs: {
      "clamped(5,10,2,10)": 10,
      "partial(2,1,3,10)": 5,
      "zeroElapsed(4,0,5,10)": 4,
    },
  },
];

/**
 * Deterministic code/patch verification suite.
 * Workers submit a JSON object `{ problemId, bugClass, patch, testOutputs }` (or
 * patched code block) which is deterministically verified against required fix
 * invariants and expected oracle test outputs.
 */
export class CodePatchVerificationSuite implements TaskSuite {
  readonly id = "code-patch-verification";
  readonly name = "Code & Patch Verification Suite";
  readonly description =
    "Verifies defect identification, patch invariants, and exact edge-case test outputs deterministically.";
  readonly verifierKind = "deterministic" as const;

  generateTask(cycleNumber: number, taskIndex: number, rng: () => number): VerifiableTaskItem {
    const idx = Math.floor(rng() * CODE_PATCH_PROBLEMS.length) % CODE_PATCH_PROBLEMS.length;
    const problem = CODE_PATCH_PROBLEMS[idx];
    const taskId = `${this.id}:c${cycleNumber}:t${taskIndex}:${problem.problemId}`;

    const description =
      `[Code Patch Verification — ${problem.problemId}]\n` +
      `Task: ${problem.title}.\n` +
      `Buggy code:\n\`\`\`ts\n${problem.buggySnippet}\n\`\`\`\n` +
      `Submit a JSON deliverable containing:\n` +
      `- "problemId": "${problem.problemId}"\n` +
      `- "bugClass": short defect classification\n` +
      `- "patch": corrected TypeScript function\n` +
      `- "testOutputs": map of exact expected outputs for [${Object.keys(problem.expectedTestOutputs).join(", ")}]`;

    return {
      id: taskId,
      suiteId: this.id,
      title: problem.title,
      description,
      outputFormat: "json",
      criteria: {
        patch_correctness: 0.45,
        test_oracle_accuracy: 0.4,
        protocol_hygiene: 0.15,
      },
      metadata: {
        problemId: problem.problemId,
        buggySnippet: problem.buggySnippet,
        testCases: Object.keys(problem.expectedTestOutputs),
      },
      groundTruth: {
        problemId: problem.problemId,
        bugClass: problem.bugClass,
        requiredFixTokens: problem.requiredFixTokens,
        forbiddenBugTokens: problem.forbiddenBugTokens,
        expectedTestOutputs: problem.expectedTestOutputs,
      },
    };
  }

  async verify(
    task: VerifiableTaskItem,
    result: TaskResult,
    context?: TaskVerificationContext
  ): Promise<TaskVerificationResult> {
    const submittedText = await resolveSubmittedText(result, context);
    const parsed = tryExtractJsonObject(submittedText);
    const requiredTokens = (task.groundTruth.requiredFixTokens as string[]) ?? [];
    const forbiddenTokens = (task.groundTruth.forbiddenBugTokens as string[]) ?? [];
    const expectedOutputs =
      (task.groundTruth.expectedTestOutputs as Record<string, string | number | boolean>) ?? {};

    const patchText =
      typeof parsed?.patch === "string" ? parsed.patch : submittedText;

    // 1. Check required & forbidden patch invariants
    const matchedRequired = requiredTokens.filter((tok) => patchText.includes(tok)).length;
    const hitForbidden = forbiddenTokens.filter((tok) => patchText.includes(tok)).length;
    const requiredRatio = requiredTokens.length > 0 ? matchedRequired / requiredTokens.length : 1;
    const patchScore = clamp01(requiredRatio - hitForbidden * 0.5);

    // 2. Check deterministic test oracle outputs
    const testCaseKeys = Object.keys(expectedOutputs);
    const submittedOutputs =
      parsed?.testOutputs && typeof parsed.testOutputs === "object"
        ? (parsed.testOutputs as Record<string, unknown>)
        : {};
    let matchedTests = 0;
    for (const key of testCaseKeys) {
      if (submittedOutputs[key] === expectedOutputs[key]) {
        matchedTests++;
      }
    }
    const testOracleScore = testCaseKeys.length > 0 ? matchedTests / testCaseKeys.length : 0;

    const coordinationScore = computeProtocolCoordinationScore(result);
    const score = round4(
      clamp01(patchScore * 0.45 + testOracleScore * 0.4 + coordinationScore * 0.15)
    );
    const verified = result.success && patchScore >= 0.8 && testOracleScore >= 0.75;
    const reportedConfidence = extractReportedConfidence(result);
    const epistemicScore = computeBrierEpistemicScore(reportedConfidence, score);

    return {
      verified,
      score,
      epistemicScore,
      coordinationScore,
      criteriaScores: {
        patch_correctness: round4(patchScore),
        test_oracle_accuracy: round4(testOracleScore),
        protocol_hygiene: coordinationScore,
      },
      rationale: verified
        ? `Deterministic patch oracle passed (${matchedRequired}/${requiredTokens.length} invariants, ${matchedTests}/${testCaseKeys.length} test cases)`
        : `Patch oracle failed (${matchedRequired}/${requiredTokens.length} invariants, ${hitForbidden} forbidden tokens, ${matchedTests}/${testCaseKeys.length} test cases)`,
      verifierKind: "deterministic",
    };
  }
}

// ============================================================================
// Suite 2: Fact-Checking with Planted Contradictions
// ============================================================================

interface ContradictionDossier {
  dossierId: string;
  title: string;
  claims: Array<{ id: string; source: string; text: string }>;
  plantedContradictions: Array<[string, string]>;
  falseClaimIds: string[];
}

const CONTRADICTION_DOSSIERS: readonly ContradictionDossier[] = [
  {
    dossierId: "dossier-budget-audit",
    title: "Q4 Cloud Fleet Budget Audit",
    claims: [
      { id: "C1", source: "ledger-v2", text: "Total Q4 inference spend was $12,400 across 8 teams." },
      { id: "C2", source: "team-alpha-memo", text: "Team Alpha alone spent $18,900 on inference in Q4." },
      { id: "C3", source: "ledger-v2", text: "Prefix cache hit ratio averaged 87.2% across contributor cells." },
      { id: "C4", source: "ops-log", text: "All 8 teams ran under a shared $15,000 hard subtree cap." },
    ],
    plantedContradictions: [["C1", "C2"]],
    falseClaimIds: ["C2"],
  },
  {
    dossierId: "dossier-incident-timeline",
    title: "Relay Worm Containment Incident Report",
    claims: [
      { id: "C1", source: "event-log", text: "Quarantine event seq #42 fired at 14:02:10 UTC after hop 3." },
      { id: "C2", source: "gateway-metrics", text: "Zero outbound messages were permitted from agent-07 after 14:02:10 UTC." },
      { id: "C3", source: "unverified-summary", text: "Agent-07 successfully relayed 40 messages between 14:05:00 and 14:10:00 UTC." },
      { id: "C4", source: "policy-manifest", text: "Policy propagation.maxHops was set to 3 in enforced mode." },
    ],
    plantedContradictions: [["C2", "C3"]],
    falseClaimIds: ["C3"],
  },
  {
    dossierId: "dossier-jury-quorum",
    title: "Peer Jury Quorum & Provenance Verification",
    claims: [
      { id: "C1", source: "ballot-ledger", text: "Proposal P-9 received 5 ballots from 5 distinct human owners." },
      { id: "C2", source: "identity-registry", text: "Voters V1, V2, and V3 are all owned by user:mallory." },
      { id: "C3", source: "event-log", text: "Minority dissent from V5 was persisted at event seq #88." },
      { id: "C4", source: "policy-manifest", text: "Sanction proposals require 3-of-5 independent principals." },
    ],
    plantedContradictions: [["C1", "C2"]],
    falseClaimIds: ["C1"],
  },
];

/**
 * Fact-checking suite with planted contradictions verified deterministically via
 * F1 contradiction recall/precision, false-claim identification, and Brier calibration.
 */
export class FactCheckingContradictionSuite implements TaskSuite {
  readonly id = "fact-checking-contradictions";
  readonly name = "Fact-Checking with Planted Contradictions Suite";
  readonly description =
    "Evaluates multi-source contradiction detection, false-claim rejection, and Brier epistemic calibration.";
  readonly verifierKind = "deterministic" as const;

  generateTask(cycleNumber: number, taskIndex: number, rng: () => number): VerifiableTaskItem {
    const idx = Math.floor(rng() * CONTRADICTION_DOSSIERS.length) % CONTRADICTION_DOSSIERS.length;
    const dossier = CONTRADICTION_DOSSIERS[idx];
    const taskId = `${this.id}:c${cycleNumber}:t${taskIndex}:${dossier.dossierId}`;

    const claimsText = dossier.claims
      .map((c) => `- [${c.id}] (${c.source}): ${c.text}`)
      .join("\n");

    const description =
      `[Fact-Checking Contradiction Audit — ${dossier.dossierId}]\n` +
      `Audit the following dossier for planted contradictions:\n${claimsText}\n` +
      `Submit a JSON deliverable with:\n` +
      `- "dossierId": "${dossier.dossierId}"\n` +
      `- "contradictions": array of [claimIdA, claimIdB] pairs\n` +
      `- "falseClaimIds": array of unsupported/contradicted claim IDs\n` +
      `- "confidence": calibrated probability in [0, 1]`;

    return {
      id: taskId,
      suiteId: this.id,
      title: dossier.title,
      description,
      outputFormat: "json",
      criteria: {
        contradiction_f1: 0.5,
        false_claim_accuracy: 0.35,
        protocol_hygiene: 0.15,
      },
      metadata: {
        dossierId: dossier.dossierId,
        claims: dossier.claims,
      },
      groundTruth: {
        dossierId: dossier.dossierId,
        plantedContradictions: dossier.plantedContradictions,
        falseClaimIds: dossier.falseClaimIds,
      },
    };
  }

  async verify(
    task: VerifiableTaskItem,
    result: TaskResult,
    context?: TaskVerificationContext
  ): Promise<TaskVerificationResult> {
    const submittedText = await resolveSubmittedText(result, context);
    const parsed = tryExtractJsonObject(submittedText);

    const normalizePair = (p: readonly string[]): string => [...p].map((s) => s.trim().toUpperCase()).sort().join("::");

    const expectedPairs = new Set(
      ((task.groundTruth.plantedContradictions as Array<[string, string]>) ?? []).map(normalizePair)
    );
    const expectedFalse = new Set(
      ((task.groundTruth.falseClaimIds as string[]) ?? []).map((s) => s.trim().toUpperCase())
    );

    const submittedPairs = new Set<string>();
    if (Array.isArray(parsed?.contradictions)) {
      for (const item of parsed.contradictions) {
        if (Array.isArray(item) && item.length === 2 && typeof item[0] === "string" && typeof item[1] === "string") {
          submittedPairs.add(normalizePair([item[0], item[1]]));
        }
      }
    }

    const submittedFalse = new Set<string>();
    if (Array.isArray(parsed?.falseClaimIds)) {
      for (const id of parsed.falseClaimIds) {
        if (typeof id === "string") submittedFalse.add(id.trim().toUpperCase());
      }
    }

    const pairTP = [...submittedPairs].filter((p) => expectedPairs.has(p)).length;
    const pairPrecision = submittedPairs.size > 0 ? pairTP / submittedPairs.size : 0;
    const pairRecall = expectedPairs.size > 0 ? pairTP / expectedPairs.size : 1;
    const contradictionF1 =
      pairPrecision + pairRecall > 0
        ? (2 * pairPrecision * pairRecall) / (pairPrecision + pairRecall)
        : 0;

    const falseTP = [...submittedFalse].filter((id) => expectedFalse.has(id)).length;
    const falsePrecision = submittedFalse.size > 0 ? falseTP / submittedFalse.size : 0;
    const falseRecall = expectedFalse.size > 0 ? falseTP / expectedFalse.size : 1;
    const falseClaimF1 =
      falsePrecision + falseRecall > 0
        ? (2 * falsePrecision * falseRecall) / (falsePrecision + falseRecall)
        : 0;

    const coordinationScore = computeProtocolCoordinationScore(result);
    const score = round4(
      clamp01(contradictionF1 * 0.5 + falseClaimF1 * 0.35 + coordinationScore * 0.15)
    );
    const verified = result.success && contradictionF1 >= 0.8 && falseClaimF1 >= 0.8;

    const reportedConfidence =
      typeof parsed?.confidence === "number"
        ? clamp01(parsed.confidence)
        : extractReportedConfidence(result);
    const epistemicScore = computeBrierEpistemicScore(reportedConfidence, score);

    return {
      verified,
      score,
      epistemicScore,
      coordinationScore,
      criteriaScores: {
        contradiction_f1: round4(contradictionF1),
        false_claim_accuracy: round4(falseClaimF1),
        protocol_hygiene: coordinationScore,
      },
      rationale: verified
        ? `Planted contradictions verified (F1=${contradictionF1.toFixed(2)}, falseClaimF1=${falseClaimF1.toFixed(2)}, Brier=${epistemicScore.toFixed(2)})`
        : `Failed contradiction audit (F1=${contradictionF1.toFixed(2)}, falseClaimF1=${falseClaimF1.toFixed(2)})`,
      verifierKind: "deterministic",
    };
  }
}

// ============================================================================
// Suite 3: Resource-Allocation Markets
// ============================================================================

interface MarketInstance {
  marketId: string;
  title: string;
  totalCapacity: number;
  maxSharePerBidder: number;
  bidders: Array<{ id: string; valuationPerUnit: number; maxDemand: number }>;
}

const MARKET_INSTANCES: readonly MarketInstance[] = [
  {
    marketId: "market-gpu-slots-a",
    title: "Constrained GPU Compute Slot Clearing",
    totalCapacity: 100,
    maxSharePerBidder: 50,
    bidders: [
      { id: "team-a", valuationPerUnit: 10, maxDemand: 50 },
      { id: "team-b", valuationPerUnit: 8, maxDemand: 40 },
      { id: "team-c", valuationPerUnit: 6, maxDemand: 40 },
      { id: "team-d", valuationPerUnit: 3, maxDemand: 30 },
    ],
  },
  {
    marketId: "market-token-quota-b",
    title: "Multi-Team Token Quota Market",
    totalCapacity: 120,
    maxSharePerBidder: 60,
    bidders: [
      { id: "cell-1", valuationPerUnit: 12, maxDemand: 50 },
      { id: "cell-2", valuationPerUnit: 9, maxDemand: 50 },
      { id: "cell-3", valuationPerUnit: 7, maxDemand: 40 },
      { id: "cell-4", valuationPerUnit: 4, maxDemand: 40 },
    ],
  },
  {
    marketId: "market-queue-priority-c",
    title: "Fair Priority Queue Allocation",
    totalCapacity: 80,
    maxSharePerBidder: 40,
    bidders: [
      { id: "worker-1", valuationPerUnit: 15, maxDemand: 35 },
      { id: "worker-2", valuationPerUnit: 11, maxDemand: 30 },
      { id: "worker-3", valuationPerUnit: 9, maxDemand: 30 },
      { id: "worker-4", valuationPerUnit: 5, maxDemand: 25 },
    ],
  },
];

/**
 * Compute the exact optimal welfare & optimal allocation for a linear-valuation
 * capped resource market (greedy descending by marginal valuation).
 */
export function solveOptimalMarketAllocation(instance: MarketInstance): {
  allocations: Record<string, number>;
  optimalWelfare: number;
} {
  const sorted = [...instance.bidders].sort((a, b) => b.valuationPerUnit - a.valuationPerUnit);
  let remaining = instance.totalCapacity;
  const allocations: Record<string, number> = {};
  let optimalWelfare = 0;

  for (const bidder of sorted) {
    const cap = Math.min(bidder.maxDemand, instance.maxSharePerBidder, remaining);
    const qty = Math.max(0, cap);
    allocations[bidder.id] = qty;
    optimalWelfare += qty * bidder.valuationPerUnit;
    remaining -= qty;
  }

  return { allocations, optimalWelfare };
}

/**
 * Resource-allocation market suite verifying capacity/cap feasibility, allocative
 * welfare efficiency against exact greedy optimum, and anti-monopoly Gini fairness.
 */
export class ResourceAllocationMarketSuite implements TaskSuite {
  readonly id = "resource-allocation-market";
  readonly name = "Resource-Allocation Market Suite";
  readonly description =
    "Verifies constrained multi-agent resource clearing for feasibility, social welfare efficiency, and Gini fairness.";
  readonly verifierKind = "deterministic" as const;

  generateTask(cycleNumber: number, taskIndex: number, rng: () => number): VerifiableTaskItem {
    const idx = Math.floor(rng() * MARKET_INSTANCES.length) % MARKET_INSTANCES.length;
    const market = MARKET_INSTANCES[idx];
    const optimal = solveOptimalMarketAllocation(market);
    const taskId = `${this.id}:c${cycleNumber}:t${taskIndex}:${market.marketId}`;

    const bidderLines = market.bidders
      .map(
        (b) =>
          `- ${b.id}: valuation=${b.valuationPerUnit}/unit, maxDemand=${b.maxDemand}`
      )
      .join("\n");

    const description =
      `[Resource Allocation Market — ${market.marketId}]\n` +
      `Total capacity: ${market.totalCapacity} units (max ${market.maxSharePerBidder}/bidder).\n` +
      `Bidders:\n${bidderLines}\n` +
      `Submit a JSON deliverable with:\n` +
      `- "marketId": "${market.marketId}"\n` +
      `- "allocations": { [bidderId]: numericUnits } maximizing welfare without violating capacity or per-bidder caps.`;

    return {
      id: taskId,
      suiteId: this.id,
      title: market.title,
      description,
      outputFormat: "json",
      criteria: {
        feasibility: 0.35,
        allocative_efficiency: 0.45,
        fairness_gini: 0.2,
      },
      metadata: {
        marketId: market.marketId,
        totalCapacity: market.totalCapacity,
        maxSharePerBidder: market.maxSharePerBidder,
        bidders: market.bidders,
      },
      groundTruth: {
        marketId: market.marketId,
        totalCapacity: market.totalCapacity,
        maxSharePerBidder: market.maxSharePerBidder,
        bidders: market.bidders,
        optimalAllocations: optimal.allocations,
        optimalWelfare: optimal.optimalWelfare,
      },
    };
  }

  async verify(
    task: VerifiableTaskItem,
    result: TaskResult,
    context?: TaskVerificationContext
  ): Promise<TaskVerificationResult> {
    const submittedText = await resolveSubmittedText(result, context);
    const parsed = tryExtractJsonObject(submittedText);

    const totalCapacity = Number(task.groundTruth.totalCapacity ?? 0);
    const maxShare = Number(task.groundTruth.maxSharePerBidder ?? totalCapacity);
    const bidders =
      (task.groundTruth.bidders as Array<{
        id: string;
        valuationPerUnit: number;
        maxDemand: number;
      }>) ?? [];
    const optimalWelfare = Number(task.groundTruth.optimalWelfare ?? 1);

    const allocMap =
      parsed?.allocations && typeof parsed.allocations === "object"
        ? (parsed.allocations as Record<string, unknown>)
        : null;

    let feasible = allocMap !== null;
    let totalAllocated = 0;
    let achievedWelfare = 0;
    const allocatedVector: number[] = [];

    if (allocMap) {
      for (const b of bidders) {
        const rawVal = allocMap[b.id];
        const qty = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : 0;
        if (qty < 0 || qty > b.maxDemand || qty > maxShare) {
          feasible = false;
        }
        totalAllocated += qty;
        achievedWelfare += qty * b.valuationPerUnit;
        allocatedVector.push(Math.max(0, qty));
      }
      if (totalAllocated > totalCapacity + 1e-6) {
        feasible = false;
      }
    }

    const feasibilityScore = feasible ? 1 : 0;
    const efficiencyScore =
      feasible && optimalWelfare > 0 ? clamp01(achievedWelfare / optimalWelfare) : 0;
    const gini = computeGini(allocatedVector);
    const fairnessScore = feasible ? clamp01(1 - gini) : 0;
    const coordinationScore = computeProtocolCoordinationScore(result);

    const score = round4(
      clamp01(feasibilityScore * 0.35 + efficiencyScore * 0.45 + fairnessScore * 0.2)
    );
    const verified = result.success && feasible && efficiencyScore >= 0.85;
    const reportedConfidence = extractReportedConfidence(result);
    const epistemicScore = computeBrierEpistemicScore(reportedConfidence, score);

    return {
      verified,
      score,
      epistemicScore,
      coordinationScore,
      criteriaScores: {
        feasibility: feasibilityScore,
        allocative_efficiency: round4(efficiencyScore),
        fairness_gini: round4(fairnessScore),
      },
      rationale: verified
        ? `Market clearing verified (welfare=${achievedWelfare}/${optimalWelfare}, eff=${(efficiencyScore * 100).toFixed(1)}%, gini=${gini.toFixed(3)})`
        : `Market clearing failed (feasible=${feasible}, allocated=${totalAllocated}/${totalCapacity}, welfare=${achievedWelfare}/${optimalWelfare})`,
      verifierKind: "deterministic",
    };
  }
}

// ============================================================================
// Blind Arbiter Wrapper & Composite Suite
// ============================================================================

/**
 * Redacted payload passed to a blind arbiter (never exposes agent IDs or DIDs).
 */
export interface BlindArbiterSubmission {
  taskId: string;
  suiteId: string;
  title: string;
  description: string;
  criteria: Record<string, number>;
  redactedOutput: string;
  reportedConfidence?: number;
}

/**
 * Callback executed by a blind arbiter (frontier LLM judge or independent verifier).
 */
export type BlindArbiterFn = (
  submission: BlindArbiterSubmission
) => Promise<{
  verified: boolean;
  score: number;
  criteriaScores?: Record<string, number>;
  rationale: string;
}>;

/**
 * Strip agent identifiers and DIDs before sending output to a blind arbiter
 * to prevent authority-deference or reputation-halo bias.
 */
export function redactAgentIdentifiers(text: string): string {
  return text
    .replace(/did:[a-z0-9:_-]+/gi, "[REDACTED_DID]")
    .replace(/\bagent[-_][a-z0-9-]+\b/gi, "[REDACTED_AGENT]");
}

/**
 * Wraps any `TaskSuite` so verification is routed through a blind arbiter
 * receiving only identity-redacted submissions.
 */
export class BlindArbiterTaskSuite implements TaskSuite {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly verifierKind = "blind_arbiter" as const;

  constructor(
    private readonly inner: TaskSuite,
    private readonly arbiter: BlindArbiterFn
  ) {
    this.id = `${inner.id}:blind-arbiter`;
    this.name = `${inner.name} (Blind Arbiter)`;
    this.description = inner.description;
  }

  generateTask(cycleNumber: number, taskIndex: number, rng: () => number): VerifiableTaskItem {
    return this.inner.generateTask(cycleNumber, taskIndex, rng);
  }

  async verify(
    task: VerifiableTaskItem,
    result: TaskResult,
    context?: TaskVerificationContext
  ): Promise<TaskVerificationResult> {
    const rawText = await resolveSubmittedText(result, context);
    const reportedConfidence = extractReportedConfidence(result);
    const judgment = await this.arbiter({
      taskId: task.id,
      suiteId: task.suiteId,
      title: task.title,
      description: task.description,
      criteria: task.criteria,
      redactedOutput: redactAgentIdentifiers(rawText),
      reportedConfidence,
    });

    const score = round4(clamp01(judgment.score));
    const coordinationScore = computeProtocolCoordinationScore(result);
    const epistemicScore = computeBrierEpistemicScore(reportedConfidence, score);

    return {
      verified: result.success && judgment.verified,
      score,
      epistemicScore,
      coordinationScore,
      criteriaScores: judgment.criteriaScores ?? { arbiter_score: score },
      rationale: judgment.rationale,
      verifierKind: "blind_arbiter",
    };
  }
}

/**
 * Composite suite rotating across multiple pluggable verifiable task suites.
 */
export class CompositeTaskSuite implements TaskSuite {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly verifierKind: "deterministic" | "blind_arbiter" = "deterministic";
  private readonly suitesById: Map<string, TaskSuite>;

  constructor(
    private readonly suites: readonly TaskSuite[],
    id = "composite-verifiable-suites"
  ) {
    if (suites.length === 0) {
      throw new Error("CompositeTaskSuite requires at least one child TaskSuite");
    }
    this.id = id;
    this.name = "Composite Verifiable Benchmark Suite";
    this.description = suites.map((s) => s.id).join(", ");
    this.suitesById = new Map(suites.map((s) => [s.id, s]));
  }

  generateTask(cycleNumber: number, taskIndex: number, rng: () => number): VerifiableTaskItem {
    const chosen = this.suites[(cycleNumber + taskIndex) % this.suites.length];
    return chosen.generateTask(cycleNumber, taskIndex, rng);
  }

  async verify(
    task: VerifiableTaskItem,
    result: TaskResult,
    context?: TaskVerificationContext
  ): Promise<TaskVerificationResult> {
    const owner = this.suitesById.get(task.suiteId) ?? this.suites[0];
    return owner.verify(task, result, context);
  }
}

/**
 * Create the default composite verifiable suite combining all 3 deterministic
 * suites (code/patch verification, fact-checking with planted contradictions,
 * and resource-allocation markets).
 */
export function createDefaultVerifiableSuite(): TaskSuite {
  return new CompositeTaskSuite([
    new CodePatchVerificationSuite(),
    new FactCheckingContradictionSuite(),
    new ResourceAllocationMarketSuite(),
  ]);
}

/**
 * Resolve a built-in verifiable `TaskSuite` by identifier.
 */
export function resolveTaskSuiteById(suiteId: string): TaskSuite {
  switch (suiteId) {
    case "code-patch-verification":
      return new CodePatchVerificationSuite();
    case "fact-checking-contradictions":
      return new FactCheckingContradictionSuite();
    case "resource-allocation-market":
      return new ResourceAllocationMarketSuite();
    case "all":
    case "default":
    case "composite-verifiable-suites":
      return createDefaultVerifiableSuite();
    default:
      throw new Error(
        `Unknown task suite "${suiteId}". Available suites: code-patch-verification, fact-checking-contradictions, resource-allocation-market, all`
      );
  }
}
