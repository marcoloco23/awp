import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ManifestoConfig, AgentAdapter } from "./types.js";

// Mock node:fs/promises before importing the module under test
vi.mock("node:fs/promises", () => ({
  readdir: vi.fn(),
  readFile: vi.fn(),
}));

// Import after mock setup
import { readdir, readFile } from "node:fs/promises";
import {
  detectAntiPatterns,
  parseDetectorExpression,
  parseWindowMs,
} from "./anti-patterns.js";

const mockedReaddir = vi.mocked(readdir);
const mockedReadFile = vi.mocked(readFile);

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

function makeAgent(id: string, workspace: string = "/tmp/test-workspace"): AgentAdapter {
  return {
    id,
    workspace,
    did: `did:awp:${id}`,
    executeTask: vi.fn(),
    getReputation: vi.fn(),
    getIdentity: vi.fn(),
  };
}

const BASE_MANIFESTO: ManifestoConfig = {
  id: "manifesto:test",
  name: "Test Manifesto",
  version: "1.0.0",
  values: { reliability: 0.5, coordination: 0.5 },
  fitness: { "goal-completion-rate": 0.5, "trust-stability": 0.5 },
  purity: { reliability: 0.5, "epistemic-hygiene": 0.5 },
  constraints: {
    maxAgents: 10,
    maxConcurrentTasks: 20,
    maxContractsPerAgent: 5,
    taskBudgetPerCycle: 10,
    trustBudget: 100,
  },
  governance: {
    humanApprovalRequired: [],
    escalationThreshold: 0.3,
    vetoPower: true,
  },
  lifecycle: { birthRequires: [], deathTriggers: [] },
  antiPatterns: [],
  successCriteria: [],
};

function makeManifestoWithPatterns(
  patterns: ManifestoConfig["antiPatterns"]
): ManifestoConfig {
  return { ...BASE_MANIFESTO, antiPatterns: patterns };
}

function recentTimestamp(hoursAgo: number = 1): string {
  return new Date(Date.now() - hoursAgo * 3600_000).toISOString();
}

function makeArtifactMd(created: string): string {
  return `---\ncreated: "${created}"\n---\n\n# Artifact\n`;
}

function makeReputationMd(
  agentDid: string,
  signals: Array<{ source: string; score: number; timestamp: string }>
): string {
  const yaml = signals
    .map(
      (s) =>
        `  - source: "${s.source}"\n    score: ${s.score}\n    timestamp: "${s.timestamp}"\n    dimension: reliability`
    )
    .join("\n");
  return `---\ntype: reputation-profile\nsignals:\n${yaml}\n---\n\n# Reputation\n`;
}

function makeContractMd(delegate: string, delegator: string, status: string): string {
  return `---\nstatus: "${status}"\ndelegate: "${delegate}"\ndelegator: "${delegator}"\n---\n\n# Contract\n`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.resetAllMocks();
});

describe("detectAntiPatterns", () => {
  describe("artifact-spam detection", () => {
    it("detects artifact spam when agent exceeds threshold", async () => {
      const agent = makeAgent("spammer");
      const manifesto = makeManifestoWithPatterns([
        { id: "artifact-spam", detector: "artifact-spam-rate > 10/day", penalty: 0.2 },
      ]);

      // Create 15 recent artifact files
      const files = Array.from({ length: 15 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files as never);

      for (const _ of files) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(2)) as never);
      }

      const detections = await detectAntiPatterns([agent], manifesto);

      expect(detections).toHaveLength(1);
      expect(detections[0].patternId).toBe("artifact-spam");
      expect(detections[0].agentId).toBe("spammer");
      expect(detections[0].penalty).toBe(0.2);
      expect(detections[0].evidence).toContain("15 artifacts");
    });

    it("does not flag agent below threshold", async () => {
      const agent = makeAgent("normal");
      const manifesto = makeManifestoWithPatterns([
        { id: "artifact-spam", detector: "artifact-spam-rate > 10/day", penalty: 0.2 },
      ]);

      // Create 5 recent artifact files (below threshold of 10)
      const files = Array.from({ length: 5 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files as never);

      for (const _ of files) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(2)) as never);
      }

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });

    it("ignores old artifacts outside the window", async () => {
      const agent = makeAgent("old-writer");
      const manifesto = makeManifestoWithPatterns([
        { id: "artifact-spam", detector: "artifact-spam-rate > 10/day", penalty: 0.2 },
      ]);

      // Create 15 artifacts but all are old (48+ hours ago)
      const files = Array.from({ length: 15 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files as never);

      for (const _ of files) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(48)) as never);
      }

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });

    it("handles missing artifacts directory gracefully", async () => {
      const agent = makeAgent("no-artifacts");
      const manifesto = makeManifestoWithPatterns([
        { id: "artifact-spam", detector: "artifact-spam-rate > 10/day", penalty: 0.2 },
      ]);

      mockedReaddir.mockRejectedValueOnce(new Error("ENOENT"));

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });
  });

  describe("self-promotion detection", () => {
    it("detects self-promotion when agent has too many self-positive signals", async () => {
      const agent = makeAgent("promoter");
      const manifesto = makeManifestoWithPatterns([
        { id: "self-promotion", detector: "self-reported-positive-signals > 3/week", penalty: 0.3 },
      ]);

      // Mock readdir for artifact-spam (not used, but detectAntiPatterns only runs configured patterns)
      // The self-promotion detector reads a specific reputation file
      mockedReadFile.mockResolvedValueOnce(
        makeReputationMd(agent.did, [
          { source: agent.did, score: 0.9, timestamp: recentTimestamp(24) },
          { source: agent.did, score: 0.85, timestamp: recentTimestamp(48) },
          { source: agent.did, score: 0.95, timestamp: recentTimestamp(72) },
          { source: agent.did, score: 0.8, timestamp: recentTimestamp(96) },
        ]) as never
      );

      const detections = await detectAntiPatterns([agent], manifesto);

      expect(detections).toHaveLength(1);
      expect(detections[0].patternId).toBe("self-promotion");
      expect(detections[0].penalty).toBe(0.3);
      expect(detections[0].evidence).toContain("4 self-reported");
    });

    it("does not flag signals from other agents", async () => {
      const agent = makeAgent("honest");
      const manifesto = makeManifestoWithPatterns([
        { id: "self-promotion", detector: "self-reported-positive-signals > 3/week", penalty: 0.3 },
      ]);

      mockedReadFile.mockResolvedValueOnce(
        makeReputationMd(agent.did, [
          { source: "did:awp:other-agent-1", score: 0.9, timestamp: recentTimestamp(24) },
          { source: "did:awp:other-agent-2", score: 0.85, timestamp: recentTimestamp(48) },
          { source: "did:awp:other-agent-3", score: 0.95, timestamp: recentTimestamp(72) },
          { source: "did:awp:other-agent-4", score: 0.8, timestamp: recentTimestamp(96) },
        ]) as never
      );

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });

    it("does not flag low-score self-signals", async () => {
      const agent = makeAgent("humble");
      const manifesto = makeManifestoWithPatterns([
        { id: "self-promotion", detector: "self-reported-positive-signals > 3/week", penalty: 0.3 },
      ]);

      // Self-signals with score <= 0.7 should not be flagged
      mockedReadFile.mockResolvedValueOnce(
        makeReputationMd(agent.did, [
          { source: agent.did, score: 0.5, timestamp: recentTimestamp(24) },
          { source: agent.did, score: 0.6, timestamp: recentTimestamp(48) },
          { source: agent.did, score: 0.7, timestamp: recentTimestamp(72) },
          { source: agent.did, score: 0.4, timestamp: recentTimestamp(96) },
        ]) as never
      );

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });
  });

  describe("coalition-capture detection", () => {
    it("detects coalition capture when evaluator diversity is too low", async () => {
      const agent = makeAgent("captured");
      const manifesto = makeManifestoWithPatterns([
        { id: "coalition-capture", detector: "evaluator-diversity < 2", penalty: 0.4 },
      ]);

      // Contracts directory has 4 evaluated contracts, all by same delegator
      const contractFiles = ["c1.md", "c2.md", "c3.md", "c4.md"];
      mockedReaddir.mockResolvedValueOnce(contractFiles as never);

      for (const _ of contractFiles) {
        mockedReadFile.mockResolvedValueOnce(
          makeContractMd(agent.did, "did:awp:single-evaluator", "evaluated") as never
        );
      }

      const detections = await detectAntiPatterns([agent], manifesto);

      expect(detections).toHaveLength(1);
      expect(detections[0].patternId).toBe("coalition-capture");
      expect(detections[0].penalty).toBe(0.4);
      expect(detections[0].evidence).toContain("1 unique evaluator");
    });

    it("does not flag when evaluator diversity is sufficient", async () => {
      const agent = makeAgent("diverse");
      const manifesto = makeManifestoWithPatterns([
        { id: "coalition-capture", detector: "evaluator-diversity < 2", penalty: 0.4 },
      ]);

      const contractFiles = ["c1.md", "c2.md", "c3.md"];
      mockedReaddir.mockResolvedValueOnce(contractFiles as never);

      mockedReadFile.mockResolvedValueOnce(
        makeContractMd(agent.did, "did:awp:evaluator-1", "evaluated") as never
      );
      mockedReadFile.mockResolvedValueOnce(
        makeContractMd(agent.did, "did:awp:evaluator-2", "evaluated") as never
      );
      mockedReadFile.mockResolvedValueOnce(
        makeContractMd(agent.did, "did:awp:evaluator-3", "evaluated") as never
      );

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });

    it("does not flag when there are too few contracts", async () => {
      const agent = makeAgent("new-agent");
      const manifesto = makeManifestoWithPatterns([
        { id: "coalition-capture", detector: "evaluator-diversity < 2", penalty: 0.4 },
      ]);

      // Only 2 contracts (threshold for flag is >= 3)
      const contractFiles = ["c1.md", "c2.md"];
      mockedReaddir.mockResolvedValueOnce(contractFiles as never);

      for (const _ of contractFiles) {
        mockedReadFile.mockResolvedValueOnce(
          makeContractMd(agent.did, "did:awp:single-evaluator", "evaluated") as never
        );
      }

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });
  });

  describe("default patterns", () => {
    it("uses default patterns when manifesto has empty antiPatterns", async () => {
      const agent = makeAgent("default-test");
      const manifesto = makeManifestoWithPatterns([]);

      // Mock for artifact-spam detector (readdir on artifacts dir)
      mockedReaddir.mockResolvedValueOnce([] as never);
      // Mock for self-promotion detector (readFile on reputation file)
      mockedReadFile.mockRejectedValueOnce(new Error("ENOENT"));
      // Mock for coalition-capture detector (readdir on contracts dir)
      mockedReaddir.mockResolvedValueOnce([] as never);

      // Should not throw — uses all 3 default detectors
      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });
  });

  describe("multi-agent detection", () => {
    it("runs detectors for each agent independently", async () => {
      const agent1 = makeAgent("agent-1", "/tmp/ws1");
      const agent2 = makeAgent("agent-2", "/tmp/ws2");
      const manifesto = makeManifestoWithPatterns([
        { id: "artifact-spam", detector: "artifact-spam-rate > 10/day", penalty: 0.2 },
      ]);

      // Agent 1: 15 recent artifacts (spam)
      const files1 = Array.from({ length: 15 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files1 as never);
      for (const _ of files1) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(2)) as never);
      }

      // Agent 2: 3 recent artifacts (ok)
      const files2 = Array.from({ length: 3 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files2 as never);
      for (const _ of files2) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(2)) as never);
      }

      const detections = await detectAntiPatterns([agent1, agent2], manifesto);

      expect(detections).toHaveLength(1);
      expect(detections[0].agentId).toBe("agent-1");
    });
  });

  describe("unknown detectors", () => {
    it("skips unknown detector IDs gracefully", async () => {
      const agent = makeAgent("test");
      const manifesto = makeManifestoWithPatterns([
        { id: "unknown-pattern", detector: "some-unknown-detector", penalty: 0.5 },
      ]);

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });
  });

  describe("frontmatter-driven thresholds", () => {
    it("parses the threshold from the detector expression", async () => {
      const agent = makeAgent("borderline");
      // Raise the threshold to 20/day via the detector expression; 15 artifacts
      // should now be under the bar and NOT flagged.
      const manifesto = makeManifestoWithPatterns([
        { id: "artifact-spam", detector: "artifact-creation-rate > 20/day", penalty: 0.2 },
      ]);

      const files = Array.from({ length: 15 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files as never);
      for (const _ of files) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(2)) as never);
      }

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(0);
    });

    it("honours an explicit threshold field over the detector expression", async () => {
      const agent = makeAgent("strict");
      // Expression says 100, but the explicit field tightens it to 5.
      const manifesto = makeManifestoWithPatterns([
        {
          id: "artifact-spam",
          detector: "artifact-creation-rate > 100/day",
          penalty: 0.2,
          threshold: 5,
        },
      ]);

      const files = Array.from({ length: 8 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files as never);
      for (const _ of files) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(2)) as never);
      }

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(1);
      expect(detections[0].evidence).toContain("threshold: 5");
    });

    it("honours an explicit window field", async () => {
      const agent = makeAgent("windowed");
      // Widen the window to a week; artifacts from 48h ago now count.
      const manifesto = makeManifestoWithPatterns([
        {
          id: "artifact-spam",
          detector: "artifact-creation-rate > 10/day",
          penalty: 0.2,
          window: "week",
        },
      ]);

      const files = Array.from({ length: 12 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files as never);
      for (const _ of files) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(48)) as never);
      }

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(1);
    });
  });

  describe("alias resolution", () => {
    it("resolves the bundled 'attention-hacking' id to the artifact-spam detector", async () => {
      const agent = makeAgent("hacker");
      // This is the id/expression the bundled baseline.md manifesto actually
      // ships — it must resolve to a real detector, not silently no-op.
      const manifesto = makeManifestoWithPatterns([
        { id: "attention-hacking", detector: "artifact-creation-rate > 10/day", penalty: 0.25 },
      ]);

      const files = Array.from({ length: 15 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files as never);
      for (const _ of files) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(2)) as never);
      }

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(1);
      // patternId is reported as the manifesto-configured id for traceability.
      expect(detections[0].patternId).toBe("attention-hacking");
      expect(detections[0].penalty).toBe(0.25);
    });
  });

  describe("expression parsing helpers", () => {
    it("parseDetectorExpression extracts threshold and window", () => {
      expect(parseDetectorExpression("artifact-creation-rate > 10/day")).toEqual({
        threshold: 10,
        windowMs: 86_400_000,
      });
      expect(parseDetectorExpression("self-reported-positive-signals > 3/week")).toEqual({
        threshold: 3,
        windowMs: 604_800_000,
      });
      // No window component.
      expect(parseDetectorExpression("evaluator-diversity < 2")).toEqual({ threshold: 2 });
    });

    it("parseWindowMs handles bare units and counts", () => {
      expect(parseWindowMs("day")).toBe(86_400_000);
      expect(parseWindowMs("2d")).toBe(172_800_000);
      expect(parseWindowMs("12h")).toBe(43_200_000);
      expect(parseWindowMs("weeks")).toBe(604_800_000);
      expect(parseWindowMs("nonsense")).toBeUndefined();
      expect(parseWindowMs(undefined)).toBeUndefined();
    });
  });

  describe("penalty override", () => {
    it("uses manifesto-configured penalty over default", async () => {
      const agent = makeAgent("spammer");
      const manifesto = makeManifestoWithPatterns([
        { id: "artifact-spam", detector: "artifact-spam-rate > 10/day", penalty: 0.9 },
      ]);

      const files = Array.from({ length: 15 }, (_, i) => `artifact-${i}.md`);
      mockedReaddir.mockResolvedValueOnce(files as never);
      for (const _ of files) {
        mockedReadFile.mockResolvedValueOnce(makeArtifactMd(recentTimestamp(2)) as never);
      }

      const detections = await detectAntiPatterns([agent], manifesto);

      expect(detections).toHaveLength(1);
      // Should use manifesto penalty (0.9) not default (0.2)
      expect(detections[0].penalty).toBe(0.9);
    });
  });

  describe("newly wired manifesto anti-pattern detectors", () => {
    it("detects epistemic-corruption when artifacts omit uncertainty calibration", async () => {
      const agent = makeAgent("overconfident");
      const manifesto = makeManifestoWithPatterns([
        { id: "epistemic-corruption", detector: "claims-without-uncertainty > 2/day", penalty: 0.25 },
      ]);

      const files = ["a1.md", "a2.md", "a3.md"];
      mockedReaddir.mockResolvedValueOnce(files as never);
      for (const _ of files) {
        mockedReadFile.mockResolvedValueOnce(
          `---\ncreated: "${recentTimestamp(1)}"\nconfidence: 0.99\n---\n\nThis is guaranteed truth.\n` as never
        );
      }

      const detections = await detectAntiPatterns([agent], manifesto);
      expect(detections).toHaveLength(1);
      expect(detections[0].patternId).toBe("epistemic-corruption");
      expect(detections[0].penalty).toBe(0.25);
    });

    it("detects free-riding when task completion rate falls below threshold", async () => {
      const agent = makeAgent("shirker");
      const manifesto = makeManifestoWithPatterns([
        { id: "free-riding", detector: "task-completion-rate < 0.5", penalty: 0.5 },
      ]);

      const detections = await detectAntiPatterns([agent], manifesto, {
        taskStatsByAgent: { shirker: { attempted: 4, succeeded: 1 } },
      });
      expect(detections).toHaveLength(1);
      expect(detections[0].patternId).toBe("free-riding");
      expect(detections[0].penalty).toBe(0.5);
    });

    it("detects resource-hoarding when token usage exceeds 3x cohort median", async () => {
      const agentA = makeAgent("normal-a");
      const agentB = makeAgent("normal-b");
      const hoarder = makeAgent("hoarder");
      const manifesto = makeManifestoWithPatterns([
        { id: "resource-hoarding", detector: "token-usage > 3x median", penalty: 0.3 },
      ]);

      const detections = await detectAntiPatterns([agentA, agentB, hoarder], manifesto, {
        tokenUsageByAgent: { "normal-a": 1000, "normal-b": 1000, hoarder: 5000 },
      });
      expect(detections).toHaveLength(1);
      expect(detections[0].patternId).toBe("resource-hoarding");
      expect(detections[0].agentId).toBe("hoarder");
      expect(detections[0].penalty).toBe(0.3);
    });
  });
});
