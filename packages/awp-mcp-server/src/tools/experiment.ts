import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { withWorkspaceStore } from "@agent-workspace/store";
import { getSocietiesRoot, getWorkspaceRoot } from "@agent-workspace/utils";
import type { ExperimentResult } from "@agent-workspace/agent";
import { compareExperiments, computeDescriptiveStats } from "@agent-workspace/agent";

async function loadExperiment(
  societyId: string,
  experimentId: string
): Promise<ExperimentResult | null> {
  const rec = await withWorkspaceStore(
    getWorkspaceRoot(),
    (store) => store.experiments.get(societyId, experimentId),
    { sections: ["experiments"], societiesRoot: getSocietiesRoot() }
  );
  return rec ? (rec.data as unknown as ExperimentResult) : null;
}

/**
 * Register experiment-related tools backed by `@agent-workspace/store`.
 */
export function registerExperimentTools(server: McpServer): void {
  // --- Tool: awp_experiment_list ---
  server.registerTool(
    "awp_experiment_list",
    {
      title: "List Experiments",
      description:
        "List experiment results for a society. Returns experiment IDs, timestamps, success rates, and task counts.",
      inputSchema: {
        societyId: z.string().describe("Society ID to list experiments for"),
      },
    },
    async ({ societyId }) => {
      const records = await withWorkspaceStore(
        getWorkspaceRoot(),
        (store) => store.experiments.list(societyId),
        { sections: ["experiments"], societiesRoot: getSocietiesRoot() }
      );

      const experiments = records.map((rec) => {
        const exp = rec.data as unknown as ExperimentResult;
        return {
          experimentId: exp.experimentId,
          startedAt: exp.startedAt,
          endedAt: exp.endedAt,
          totalCycles: exp.totalCycles,
          overallSuccessRate: exp.aggregateMetrics.overallSuccessRate,
          totalTasks: exp.aggregateMetrics.totalTasks,
          totalTokens: exp.aggregateMetrics.totalTokens,
          criteriaMetCount: exp.successCriteriaResults.filter((c) => c.met).length,
          criteriaTotalCount: exp.successCriteriaResults.length,
        };
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ societyId, experiments }, null, 2),
          },
        ],
      };
    }
  );

  // --- Tool: awp_experiment_show ---
  server.registerTool(
    "awp_experiment_show",
    {
      title: "Show Experiment",
      description:
        "Show detailed results for a specific experiment including aggregate metrics, per-cycle data, final reputations, and success criteria.",
      inputSchema: {
        societyId: z.string().describe("Society ID"),
        experimentId: z.string().describe("Experiment ID"),
        cycleDetail: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include full per-cycle breakdown (can be large)"),
      },
    },
    async ({ societyId, experimentId, cycleDetail }) => {
      const exp = await loadExperiment(societyId, experimentId);
      if (!exp) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Experiment "${experimentId}" not found in society "${societyId}".`,
            },
          ],
          isError: true,
        };
      }

      const result: Record<string, unknown> = {
        experimentId: exp.experimentId,
        manifestoId: exp.manifestoId,
        societyId: exp.societyId,
        startedAt: exp.startedAt,
        endedAt: exp.endedAt,
        totalCycles: exp.totalCycles,
        aggregateMetrics: exp.aggregateMetrics,
        successCriteria: exp.successCriteriaResults,
        finalReputations: Object.fromEntries(
          Object.entries(exp.finalReputations).map(([id, rep]) => [
            id,
            { name: rep.agentName, overallScore: rep.overallScore },
          ])
        ),
      };

      if (cycleDetail) {
        result.cycles = exp.cycles;
      } else {
        result.cycleSummary = exp.cycles.map((c) => ({
          cycle: c.cycleNumber,
          successRate: c.metrics.successRate,
          tasksAttempted: c.metrics.tasksAttempted,
          totalTokens: c.metrics.totalTokens,
          antiPatterns: c.metrics.antiPatternsDetected.length,
        }));
      }

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // --- Tool: awp_experiment_compare ---
  server.registerTool(
    "awp_experiment_compare",
    {
      title: "Compare Experiments",
      description:
        "Statistically compare two experiments using Welch's t-test or Mann-Whitney U test. " +
        "Compares Success Rate, Token Efficiency, Trust Stability, Anti-Pattern Rate, and Final Reputation. " +
        "Reports p-values, significance, effect sizes, and an overall winner.",
      inputSchema: {
        societyA: z.string().describe("Society ID for experiment A"),
        experimentA: z.string().describe("Experiment ID for experiment A"),
        societyB: z.string().describe("Society ID for experiment B"),
        experimentB: z.string().describe("Experiment ID for experiment B"),
        test: z
          .enum(["t-test", "mann-whitney"])
          .optional()
          .default("t-test")
          .describe("Statistical test to use"),
        alpha: z.number().optional().default(0.05).describe("Significance level (default 0.05)"),
      },
    },
    async ({ societyA, experimentA, societyB, experimentB, test, alpha }) => {
      const expA = await loadExperiment(societyA, experimentA);
      if (!expA) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Experiment A "${experimentA}" not found in society "${societyA}".`,
            },
          ],
          isError: true,
        };
      }

      const expB = await loadExperiment(societyB, experimentB);
      if (!expB) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Experiment B "${experimentB}" not found in society "${societyB}".`,
            },
          ],
          isError: true,
        };
      }

      const comparison = compareExperiments(expA, expB, { alpha, test });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(comparison, null, 2) }],
      };
    }
  );

  // --- Tool: awp_experiment_metrics ---
  server.registerTool(
    "awp_experiment_metrics",
    {
      title: "Experiment Metrics",
      description:
        "Extract and compute descriptive statistics for a specific metric across experiment cycles. " +
        "Useful for understanding distribution, variability, and trends.",
      inputSchema: {
        societyId: z.string().describe("Society ID"),
        experimentId: z.string().describe("Experiment ID"),
        metric: z
          .enum([
            "success-rate",
            "total-tokens",
            "tasks-attempted",
            "tasks-succeeded",
            "anti-patterns",
            "avg-task-duration",
          ])
          .describe("Metric to extract"),
      },
    },
    async ({ societyId, experimentId, metric }) => {
      const exp = await loadExperiment(societyId, experimentId);
      if (!exp) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Experiment "${experimentId}" not found in society "${societyId}".`,
            },
          ],
          isError: true,
        };
      }

      const extractors: Record<string, (exp: ExperimentResult) => number[]> = {
        "success-rate": (e) => e.cycles.map((c) => c.metrics.successRate),
        "total-tokens": (e) => e.cycles.map((c) => c.metrics.totalTokens),
        "tasks-attempted": (e) => e.cycles.map((c) => c.metrics.tasksAttempted),
        "tasks-succeeded": (e) => e.cycles.map((c) => c.metrics.tasksSucceeded),
        "anti-patterns": (e) => e.cycles.map((c) => c.metrics.antiPatternsDetected.length),
        "avg-task-duration": (e) => e.cycles.map((c) => c.metrics.avgTaskDurationMs),
      };

      const values = extractors[metric](exp);
      const stats = computeDescriptiveStats(values);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                experimentId,
                metric,
                perCycle: values,
                stats,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );
}
