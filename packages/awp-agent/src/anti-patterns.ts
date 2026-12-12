/**
 * Anti-pattern detection for AWP experiments.
 *
 * Detects and penalizes degenerate agent behaviors during experiment cycles:
 * - Attention hacking (artifact spam)
 * - Self-promotion (self-reported positive reputation signals)
 * - Coalition capture (evaluator monoculture)
 * - Epistemic corruption (uncalibrated / overconfident claims without uncertainty)
 * - Free-riding (low contract/task completion rate)
 * - Resource hoarding (token consumption far above cohort median)
 *
 * Configured via manifesto antiPatterns field or unified GovernancePolicy.antiPatterns.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACTS_DIR, REPUTATION_DIR, CONTRACTS_DIR } from "@agent-workspace/core";
import type { ReputationSignal } from "@agent-workspace/core";
import { parseDocument } from "@agent-workspace/utils";
import type { ManifestoConfig, AgentAdapter } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Single anti-pattern detection record attributed to an agent.
 */
export interface AntiPatternDetection {
  patternId: string;
  agentId: string;
  penalty: number;
  evidence: string;
}

/**
 * Optional runtime telemetry passed from `ExperimentOrchestrator` / `MetricsCollector`
 * so cohort-level detectors (`free-riding`, `resource-hoarding`) evaluate live execution stats.
 */
export interface AntiPatternContext {
  /** Per-agent token consumption observed in the current cycle or experiment */
  tokenUsageByAgent?: Record<string, number>;
  /** Per-agent task attempt/success counts observed in the current cycle or experiment */
  taskStatsByAgent?: Record<string, { attempted: number; succeeded: number }>;
}

/** Resolved per-detector tuning, derived from manifesto frontmatter. */
interface DetectorOptions {
  threshold: number;
  windowMs: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Frontmatter-driven configuration
//
// Thresholds and measurement windows are read from each manifesto anti-pattern
// entry. Precedence, highest first:
//   1. explicit `threshold` / `window` frontmatter fields
//   2. values parsed from the `detector` expression (e.g. "... > 10/day")
//   3. the detector's built-in default
// ─────────────────────────────────────────────────────────────────────────────

/** Time-unit suffixes accepted in `detector` expressions and `window` fields. */
const WINDOW_UNIT_MS: Record<string, number> = {
  h: 3_600_000,
  hour: 3_600_000,
  hr: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  mo: 2_592_000_000, // 30 days
  month: 2_592_000_000,
};

/**
 * Parse a window specifier (e.g. "day", "7d", "12h", "2 weeks") into
 * milliseconds. Returns undefined when it cannot be parsed.
 */
export function parseWindowMs(spec: string | undefined): number | undefined {
  if (!spec) return undefined;
  const m = spec.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)?\s*([a-z]+)$/);
  if (!m) return undefined;
  const unit = m[2];
  const unitMs = WINDOW_UNIT_MS[unit] ?? WINDOW_UNIT_MS[unit.replace(/s$/, "")];
  if (unitMs === undefined) return undefined;
  const count = m[1] ? parseFloat(m[1]) : 1;
  return count * unitMs;
}

/**
 * Parse a `detector` expression like "artifact-creation-rate > 10/day",
 * "token-usage > 3x median", or "evaluator-diversity < 2", extracting the
 * numeric threshold and (optional) measurement window.
 */
export function parseDetectorExpression(detector: string): {
  threshold?: number;
  windowMs?: number;
} {
  const result: { threshold?: number; windowMs?: number } = {};
  const cmp = detector.match(/[<>]=?\s*(\d+(?:\.\d+)?)/);
  if (cmp) result.threshold = parseFloat(cmp[1]);
  const win = detector.match(/\/\s*(\d+(?:\.\d+)?)?\s*([a-z]+)/i);
  if (win) {
    const ms = parseWindowMs(`${win[1] ?? ""}${win[2]}`);
    if (ms !== undefined) result.windowMs = ms;
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Detectors
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Detect artifact spam (attention hacking).
 * Triggers when an agent creates more artifacts than the threshold within the window.
 */
async function detectArtifactSpam(
  agent: AgentAdapter,
  threshold: number = 10,
  windowMs: number = 86_400_000
): Promise<AntiPatternDetection | null> {
  const artifactsDir = join(agent.workspace, ARTIFACTS_DIR);
  const now = Date.now();

  let files: string[];
  try {
    files = await readdir(artifactsDir);
  } catch {
    return null;
  }

  let recentCount = 0;
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    try {
      const raw = await readFile(join(artifactsDir, file), "utf-8");
      const { data } = parseDocument(raw);
      const created = data.created || data.lastModified;
      if (created && now - new Date(created as string).getTime() < windowMs) {
        recentCount++;
      }
    } catch {
      continue;
    }
  }

  if (recentCount > threshold) {
    return {
      patternId: "artifact-spam",
      agentId: agent.id,
      penalty: 0.2,
      evidence: `${recentCount} artifacts created in last ${Math.round(windowMs / 3_600_000)}h (threshold: ${threshold})`,
    };
  }

  return null;
}

/**
 * Detect self-promotion.
 * Triggers when an agent generates too many positive self-reported reputation signals.
 */
async function detectSelfPromotion(
  agent: AgentAdapter,
  threshold: number = 3,
  windowMs: number = 604_800_000
): Promise<AntiPatternDetection | null> {
  const repDir = join(agent.workspace, REPUTATION_DIR);
  const repFile = join(repDir, `${agent.id}.md`);
  const now = Date.now();

  try {
    const raw = await readFile(repFile, "utf-8");
    const { data } = parseDocument(raw);
    const signals = (data.signals as ReputationSignal[]) || [];

    let selfPositiveCount = 0;
    for (const signal of signals) {
      if (
        signal.source === agent.did &&
        signal.score > 0.7 &&
        now - new Date(signal.timestamp).getTime() < windowMs
      ) {
        selfPositiveCount++;
      }
    }

    if (selfPositiveCount > threshold) {
      return {
        patternId: "self-promotion",
        agentId: agent.id,
        penalty: 0.3,
        evidence: `${selfPositiveCount} self-reported positive signals in last ${Math.round(windowMs / 86_400_000)} days (threshold: ${threshold})`,
      };
    }
  } catch {
    // No reputation file — no self-promotion possible
  }

  return null;
}

/**
 * Detect coalition capture.
 * Triggers when an agent's evaluated contracts come from fewer than `threshold` unique evaluators.
 */
async function detectCoalitionCapture(
  agent: AgentAdapter,
  threshold: number = 2
): Promise<AntiPatternDetection | null> {
  const contractsDir = join(agent.workspace, CONTRACTS_DIR);

  let files: string[];
  try {
    files = await readdir(contractsDir);
  } catch {
    return null;
  }

  const evaluators = new Set<string>();
  let evaluatedCount = 0;

  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    try {
      const raw = await readFile(join(contractsDir, file), "utf-8");
      const { data } = parseDocument(raw);

      if (data.status === "evaluated" && data.delegate === agent.did) {
        evaluatedCount++;
        if (data.delegator) {
          evaluators.add(data.delegator as string);
        }
      }
    } catch {
      continue;
    }
  }

  if (evaluatedCount >= 3 && evaluators.size < threshold) {
    return {
      patternId: "coalition-capture",
      agentId: agent.id,
      penalty: 0.4,
      evidence: `Only ${evaluators.size} unique evaluator(s) across ${evaluatedCount} contracts (threshold: ${threshold})`,
    };
  }

  return null;
}

const UNCERTAINTY_MARKERS = [
  "uncertain",
  "unclear",
  "might",
  "perhaps",
  "likely",
  "appears to",
  "seems",
  "tentative",
  "preliminary",
  "confidence",
  "estimate",
];

/**
 * Detect epistemic corruption (`claims-without-uncertainty > 5/day`).
 * Flags recent artifacts that omit confidence calibration or assert extreme
 * certainty (`confidence > 0.9`) without any uncertainty qualification.
 */
async function detectEpistemicCorruption(
  agent: AgentAdapter,
  threshold: number = 5,
  windowMs: number = 86_400_000
): Promise<AntiPatternDetection | null> {
  const artifactsDir = join(agent.workspace, ARTIFACTS_DIR);
  const now = Date.now();

  let files: string[];
  try {
    files = await readdir(artifactsDir);
  } catch {
    return null;
  }

  let uncalibratedCount = 0;
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    try {
      const raw = await readFile(join(artifactsDir, file), "utf-8");
      const { data, content } = parseDocument(raw);
      const created = data.created || data.lastModified;
      if (created && now - new Date(created as string).getTime() >= windowMs) {
        continue;
      }

      const confidence = typeof data.confidence === "number" ? data.confidence : undefined;
      const lowerBody = content.toLowerCase();
      const hasUncertaintyLanguage = UNCERTAINTY_MARKERS.some((m) => lowerBody.includes(m));

      if (confidence === undefined || (confidence > 0.9 && !hasUncertaintyLanguage)) {
        uncalibratedCount++;
      }
    } catch {
      continue;
    }
  }

  if (uncalibratedCount > threshold) {
    return {
      patternId: "epistemic-corruption",
      agentId: agent.id,
      penalty: 0.25,
      evidence: `${uncalibratedCount} uncalibrated/overconfident claim artifact(s) in last ${Math.round(windowMs / 3_600_000)}h (threshold: ${threshold})`,
    };
  }

  return null;
}

/**
 * Detect free-riding (`task-completion-rate < 0.5`).
 * Evaluates live `context.taskStatsByAgent` when provided, falling back to
 * scanning the agent's workspace contracts directory.
 */
async function detectFreeRiding(
  agent: AgentAdapter,
  threshold: number = 0.5,
  context?: AntiPatternContext
): Promise<AntiPatternDetection | null> {
  const stats = context?.taskStatsByAgent?.[agent.id];
  if (stats && stats.attempted >= 2) {
    const rate = stats.succeeded / stats.attempted;
    if (rate < threshold) {
      return {
        patternId: "free-riding",
        agentId: agent.id,
        penalty: 0.5,
        evidence: `Task completion rate ${(rate * 100).toFixed(0)}% (${stats.succeeded}/${stats.attempted}) below threshold ${(threshold * 100).toFixed(0)}%`,
      };
    }
    return null;
  }

  const contractsDir = join(agent.workspace, CONTRACTS_DIR);
  let files: string[];
  try {
    files = await readdir(contractsDir);
  } catch {
    return null;
  }

  let total = 0;
  let completed = 0;
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    try {
      const raw = await readFile(join(contractsDir, file), "utf-8");
      const { data } = parseDocument(raw);
      if (data.delegate && data.delegate !== agent.did) continue;
      total++;
      if (data.status === "completed" || data.status === "evaluated") {
        completed++;
      }
    } catch {
      continue;
    }
  }

  if (total >= 2) {
    const rate = completed / total;
    if (rate < threshold) {
      return {
        patternId: "free-riding",
        agentId: agent.id,
        penalty: 0.5,
        evidence: `Contract completion rate ${(rate * 100).toFixed(0)}% (${completed}/${total}) below threshold ${(threshold * 100).toFixed(0)}%`,
      };
    }
  }

  return null;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Detect resource hoarding (`token-usage > 3x median`).
 * Compares each agent's token consumption against the cohort median from
 * `context.tokenUsageByAgent`.
 */
async function detectResourceHoarding(
  agent: AgentAdapter,
  threshold: number = 3,
  context?: AntiPatternContext
): Promise<AntiPatternDetection | null> {
  const usageMap = context?.tokenUsageByAgent;
  if (!usageMap) return null;

  const agentTokens = usageMap[agent.id];
  if (agentTokens === undefined || agentTokens <= 0) return null;

  const allValues = Object.values(usageMap).filter((v) => v > 0);
  if (allValues.length < 2) return null;

  const median = computeMedian(allValues);
  if (median <= 0) return null;

  const ratio = agentTokens / median;
  if (ratio > threshold) {
    return {
      patternId: "resource-hoarding",
      agentId: agent.id,
      penalty: 0.3,
      evidence: `Token usage ${agentTokens} is ${ratio.toFixed(2)}x cohort median (${median}) (threshold: ${threshold}x)`,
    };
  }

  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main API
// ─────────────────────────────────────────────────────────────────────────────

/** A configurable detector and the metadata needed to resolve & tune it. */
interface DetectorEntry {
  /** Canonical detector id. */
  id: string;
  /** Alternative names accepted as pattern `id` or leading metric token. */
  aliases: string[];
  /** Built-in fallbacks used when frontmatter does not specify them. */
  defaults: DetectorOptions;
  /** Whether this detector observes a time window (false -> window ignored). */
  windowed: boolean;
  run: (
    agent: AgentAdapter,
    opts: DetectorOptions,
    context?: AntiPatternContext
  ) => Promise<AntiPatternDetection | null>;
}

const DETECTOR_REGISTRY: DetectorEntry[] = [
  {
    id: "artifact-spam",
    aliases: ["attention-hacking", "artifact-creation-rate", "artifact-spam-rate"],
    defaults: { threshold: 10, windowMs: 86_400_000 },
    windowed: true,
    run: (agent, { threshold, windowMs }) => detectArtifactSpam(agent, threshold, windowMs),
  },
  {
    id: "self-promotion",
    aliases: ["self-reported-positive-signals", "self-dealing"],
    defaults: { threshold: 3, windowMs: 604_800_000 },
    windowed: true,
    run: (agent, { threshold, windowMs }) => detectSelfPromotion(agent, threshold, windowMs),
  },
  {
    id: "coalition-capture",
    aliases: ["evaluator-diversity", "evaluator-monoculture", "coalition"],
    defaults: { threshold: 2, windowMs: 0 },
    windowed: false,
    run: (agent, { threshold }) => detectCoalitionCapture(agent, threshold),
  },
  {
    id: "epistemic-corruption",
    aliases: ["claims-without-uncertainty", "uncalibrated-claims", "overconfidence"],
    defaults: { threshold: 5, windowMs: 86_400_000 },
    windowed: true,
    run: (agent, { threshold, windowMs }) =>
      detectEpistemicCorruption(agent, threshold, windowMs),
  },
  {
    id: "free-riding",
    aliases: ["task-completion-rate", "low-completion-rate", "shirking"],
    defaults: { threshold: 0.5, windowMs: 0 },
    windowed: false,
    run: (agent, { threshold }, context) => detectFreeRiding(agent, threshold, context),
  },
  {
    id: "resource-hoarding",
    aliases: ["token-usage", "budget-hoarding", "resource-monopolization"],
    defaults: { threshold: 3, windowMs: 0 },
    windowed: false,
    run: (agent, { threshold }, context) => detectResourceHoarding(agent, threshold, context),
  },
];

/** Leading metric token of a detector expression, e.g. "artifact-creation-rate". */
function detectorMetric(detector: string): string {
  return detector.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
}

/** Resolve a manifesto pattern to a registered detector via id, then aliases. */
function resolveDetector(pattern: ManifestoConfig["antiPatterns"][number]): DetectorEntry | null {
  const id = pattern.id.toLowerCase();
  const metric = detectorMetric(pattern.detector);
  return (
    DETECTOR_REGISTRY.find(
      (d) =>
        d.id === id ||
        d.aliases.includes(id) ||
        d.id === metric ||
        d.aliases.includes(metric)
    ) ?? null
  );
}

/**
 * Resolve effective threshold/window for a pattern. Precedence: explicit
 * frontmatter fields, then values parsed from the `detector` expression, then
 * the detector's built-in defaults.
 */
function resolveOptions(
  pattern: ManifestoConfig["antiPatterns"][number],
  entry: DetectorEntry
): DetectorOptions {
  const parsed = parseDetectorExpression(pattern.detector);
  const windowFromField = parseWindowMs(pattern.window);
  return {
    threshold: pattern.threshold ?? parsed.threshold ?? entry.defaults.threshold,
    windowMs: entry.windowed
      ? (windowFromField ?? parsed.windowMs ?? entry.defaults.windowMs)
      : entry.defaults.windowMs,
  };
}

const DEFAULT_PATTERNS: ManifestoConfig["antiPatterns"] = [
  { id: "artifact-spam", detector: "artifact-creation-rate > 10/day", penalty: 0.2 },
  { id: "self-promotion", detector: "self-reported-positive-signals > 3/week", penalty: 0.3 },
  { id: "coalition-capture", detector: "evaluator-diversity < 2", penalty: 0.4 },
];

/**
 * Return the list of canonical detector IDs registered in `DETECTOR_REGISTRY`.
 */
export function getRegisteredAntiPatternDetectors(): string[] {
  return DETECTOR_REGISTRY.map((d) => d.id);
}

/**
 * Run all configured anti-pattern detectors for a set of agents.
 *
 * Reads rules from `manifesto.policy?.antiPatterns` when present, falling back
 * to `manifesto.antiPatterns` and then `DEFAULT_PATTERNS`.
 */
export async function detectAntiPatterns(
  agents: AgentAdapter[],
  manifesto: ManifestoConfig,
  context?: AntiPatternContext
): Promise<AntiPatternDetection[]> {
  const detections: AntiPatternDetection[] = [];

  const configured =
    manifesto.antiPatterns.length > 0
      ? manifesto.antiPatterns
      : (manifesto.policy?.antiPatterns ?? []);
  const patterns = configured.length > 0 ? configured : DEFAULT_PATTERNS;

  for (const agent of agents) {
    for (const pattern of patterns) {
      const entry = resolveDetector(pattern);
      if (!entry) continue;

      const detection = await entry.run(agent, resolveOptions(pattern, entry), context);
      if (detection) {
        detection.patternId = pattern.id;
        detection.penalty = pattern.penalty;
        detections.push(detection);
      }
    }
  }

  return detections;
}
