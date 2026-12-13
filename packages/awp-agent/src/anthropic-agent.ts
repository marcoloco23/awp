/**
 * Anthropic-based agent implementation (upgraded `@anthropic-ai/sdk` v1).
 *
 * Uses ephemeral prompt caching breakpoints on the frozen `staticPrefix` and
 * tool catalog, normalizes `cache_read_input_tokens` and
 * `cache_creation_input_tokens`, and reports exact model-keyed USD spend.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { AgentTask, TaskResult, ToolCall, ToolDefinition, ManifestoConfig } from "./types.js";
import { BaseAgent, MAX_ITERATIONS, DEFAULT_TIMEOUT_MS } from "./base-agent.js";
import { AWP_TOOLS, executeToolCall } from "./tools.js";
import {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  PROVIDERS,
} from "./constants.js";
import type { PolicyEngine } from "./policy-engine.js";
import { calculateUsageCost, computeCacheHitRatio } from "./pricing.js";

/**
 * Convert OpenAI-style tool definitions to Anthropic format with an ephemeral
 * cache breakpoint on the final tool definition.
 */
function toAnthropicTools(tools: ToolDefinition[]): Anthropic.Tool[] {
  return tools.map((t, idx) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters as Anthropic.Tool.InputSchema,
    ...(idx === tools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));
}

/**
 * Anthropic-based agent that executes AWP tasks using tool_use.
 */
export class AnthropicAgent extends BaseAgent {
  private client: Anthropic;
  override readonly providerId = PROVIDERS.ANTHROPIC;

  constructor(
    id: string,
    workspace: string,
    private readonly model: string = DEFAULT_ANTHROPIC_MODEL,
    apiKey?: string,
    manifesto?: ManifestoConfig,
    policyEngine?: PolicyEngine,
    orgSlug?: string
  ) {
    super(id, workspace, manifesto, policyEngine, orgSlug);
    this.client = new Anthropic({
      apiKey: apiKey || process.env.ANTHROPIC_API_KEY,
    });
  }

  /**
   * Execute a task using the Anthropic tool_use loop.
   */
  async executeTask(task: AgentTask): Promise<TaskResult> {
    const startTime = Date.now();
    const toolCalls: ToolCall[] = [];
    let totalInputTokens = 0;
    let totalCachedInputTokens = 0;
    let totalCacheCreationTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let rawResponse = "";

    try {
      const compiled = await this.buildCompiledPrompt(task, task.blackboardView);
      const tools = task.tools.length > 0 ? task.tools : AWP_TOOLS;
      const anthropicTools = toAnthropicTools(tools);

      const systemBlocks: Anthropic.TextBlockParam[] = [
        {
          type: "text",
          text: compiled.staticPrefix,
          cache_control: { type: "ephemeral" },
        },
      ];

      const messages: Anthropic.MessageParam[] = [
        {
          role: "user",
          content: compiled.userPrompt,
        },
      ];

      const timeout = task.timeout || DEFAULT_TIMEOUT_MS;
      let isComplete = false;
      let iterations = 0;
      let lastAssistantContent = "";

      while (!isComplete && iterations < MAX_ITERATIONS) {
        if (Date.now() - startTime > timeout) {
          return {
            success: false,
            toolCalls,
            tokens: {
              input: totalInputTokens,
              output: totalOutputTokens,
              cachedInput: totalCachedInputTokens,
              cacheCreation: totalCacheCreationTokens,
            },
            costUsd: totalCostUsd,
            cacheHitRatio: computeCacheHitRatio({
              inputTokens: totalInputTokens,
              cachedInputTokens: totalCachedInputTokens,
            }),
            model: this.model,
            provider: this.providerId,
            staticPrefixHash: compiled.staticPrefixHash,
            durationMs: Date.now() - startTime,
            error: "Task timed out",
            rawResponse,
          };
        }

        iterations++;
        const actorDid = this._did ?? (await this.getAgentDid());

        if (this.policyEngine) {
          const preAuth = await this.policyEngine.authorizeLlmCall({
            actorDid,
            orgSlug: this.orgSlug,
            model: this.model,
          });
          if (!preAuth.allowed) {
            return {
              success: false,
              toolCalls,
              tokens: {
                input: totalInputTokens,
                output: totalOutputTokens,
                cachedInput: totalCachedInputTokens,
                cacheCreation: totalCacheCreationTokens,
              },
              costUsd: totalCostUsd,
              cacheHitRatio: computeCacheHitRatio({
                inputTokens: totalInputTokens,
                cachedInputTokens: totalCachedInputTokens,
              }),
              model: this.model,
              provider: this.providerId,
              staticPrefixHash: compiled.staticPrefixHash,
              durationMs: Date.now() - startTime,
              error: preAuth.reason,
              haltedReason: preAuth.reason,
              rawResponse,
            };
          }
        }

        const response = await this.client.messages.create({
          model: this.model,
          max_tokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
          system: systemBlocks,
          tools: anthropicTools,
          messages,
        });

        // Normalize Anthropic split usage into total inputTokens = uncached + cacheRead + cacheCreation
        const uncachedInput = response.usage.input_tokens ?? 0;
        const cacheRead = response.usage.cache_read_input_tokens ?? 0;
        const cacheCreation = response.usage.cache_creation_input_tokens ?? 0;
        const turnInput = uncachedInput + cacheRead + cacheCreation;
        const turnOutput = response.usage.output_tokens ?? 0;

        const turnCost = calculateUsageCost(this.model, {
          inputTokens: turnInput,
          cachedInputTokens: cacheRead,
          cacheCreationTokens: cacheCreation,
          outputTokens: turnOutput,
        }).totalCostUsd;

        totalInputTokens += turnInput;
        totalCachedInputTokens += cacheRead;
        totalCacheCreationTokens += cacheCreation;
        totalOutputTokens += turnOutput;
        totalCostUsd += turnCost;

        if (this.policyEngine) {
          const usageDecision = await this.policyEngine.recordLlmUsage({
            actorDid,
            orgSlug: this.orgSlug,
            inputTokens: turnInput,
            outputTokens: turnOutput,
            spend: turnCost,
            model: this.model,
          });
          if (!usageDecision.allowed) {
            return {
              success: false,
              toolCalls,
              tokens: {
                input: totalInputTokens,
                output: totalOutputTokens,
                cachedInput: totalCachedInputTokens,
                cacheCreation: totalCacheCreationTokens,
              },
              costUsd: totalCostUsd,
              cacheHitRatio: computeCacheHitRatio({
                inputTokens: totalInputTokens,
                cachedInputTokens: totalCachedInputTokens,
              }),
              model: this.model,
              provider: this.providerId,
              staticPrefixHash: compiled.staticPrefixHash,
              durationMs: Date.now() - startTime,
              error: usageDecision.reason,
              haltedReason: usageDecision.reason,
              rawResponse,
            };
          }
        }

        const toolUseBlocks: Anthropic.ToolUseBlock[] = [];
        for (const block of response.content) {
          if (block.type === "text") {
            lastAssistantContent = block.text;
            rawResponse += block.text + "\n";
          } else if (block.type === "tool_use") {
            toolUseBlocks.push(block);
          }
        }

        if (toolUseBlocks.length === 0) {
          if (response.stop_reason === "end_turn") {
            isComplete = true;
            break;
          }
          continue;
        }

        messages.push({
          role: "assistant",
          content: response.content,
        });

        const toolResults: Anthropic.ToolResultBlockParam[] = [];

        for (const toolUse of toolUseBlocks) {
          const callStart = Date.now();
          const funcName = toolUse.name;
          const funcArgs = toolUse.input as Record<string, unknown>;

          const result = await executeToolCall(
            this.workspace,
            funcName,
            funcArgs,
            this.policyEngine
              ? {
                  policyEngine: this.policyEngine,
                  actorDid,
                  orgSlug: this.orgSlug,
                }
              : undefined
          );

          const tc: ToolCall = {
            id: toolUse.id,
            name: funcName,
            arguments: funcArgs,
            result: result.result,
            error: result.isError ? result.result : undefined,
            durationMs: Date.now() - callStart,
          };
          toolCalls.push(tc);

          if (result.pausedForApproval) {
            return {
              success: false,
              paused: true,
              pendingApprovalId: result.approvalId,
              haltedReason: result.result,
              toolCalls,
              tokens: {
                input: totalInputTokens,
                output: totalOutputTokens,
                cachedInput: totalCachedInputTokens,
                cacheCreation: totalCacheCreationTokens,
              },
              costUsd: totalCostUsd,
              cacheHitRatio: computeCacheHitRatio({
                inputTokens: totalInputTokens,
                cachedInputTokens: totalCachedInputTokens,
              }),
              model: this.model,
              provider: this.providerId,
              staticPrefixHash: compiled.staticPrefixHash,
              durationMs: Date.now() - startTime,
              rawResponse,
            };
          }

          if (result.budgetExceeded) {
            return {
              success: false,
              error: result.result,
              haltedReason: result.result,
              toolCalls,
              tokens: {
                input: totalInputTokens,
                output: totalOutputTokens,
                cachedInput: totalCachedInputTokens,
                cacheCreation: totalCacheCreationTokens,
              },
              costUsd: totalCostUsd,
              cacheHitRatio: computeCacheHitRatio({
                inputTokens: totalInputTokens,
                cachedInputTokens: totalCachedInputTokens,
              }),
              model: this.model,
              provider: this.providerId,
              staticPrefixHash: compiled.staticPrefixHash,
              durationMs: Date.now() - startTime,
              rawResponse,
            };
          }

          toolResults.push({
            type: "tool_result",
            tool_use_id: toolUse.id,
            content: result.result,
            is_error: result.isError,
          });

          if (funcName === "task_complete" || funcName === "task_submit" || result.isComplete) {
            isComplete = true;
          }
        }

        messages.push({
          role: "user",
          content: toolResults,
        });
      }

      const hasTaskComplete = toolCalls.some(
        (tc) => (tc.name === "task_complete" || tc.name === "task_submit") && !tc.error
      );
      const hasErrors = toolCalls.some((tc) => Boolean(tc.error));
      const success = hasTaskComplete || (isComplete && !hasErrors);

      return {
        success,
        output:
          lastAssistantContent ||
          (toolCalls.find((tc) => tc.name === "task_complete" || tc.name === "task_submit")
            ?.arguments?.summary as string),
        toolCalls,
        tokens: {
          input: totalInputTokens,
          output: totalOutputTokens,
          cachedInput: totalCachedInputTokens,
          cacheCreation: totalCacheCreationTokens,
        },
        costUsd: totalCostUsd,
        cacheHitRatio: computeCacheHitRatio({
          inputTokens: totalInputTokens,
          cachedInputTokens: totalCachedInputTokens,
        }),
        model: this.model,
        provider: this.providerId,
        staticPrefixHash: compiled.staticPrefixHash,
        durationMs: Date.now() - startTime,
        rawResponse,
      };
    } catch (error) {
      return {
        success: false,
        toolCalls,
        tokens: {
          input: totalInputTokens,
          output: totalOutputTokens,
          cachedInput: totalCachedInputTokens,
          cacheCreation: totalCacheCreationTokens,
        },
        costUsd: totalCostUsd,
        cacheHitRatio: computeCacheHitRatio({
          inputTokens: totalInputTokens,
          cachedInputTokens: totalCachedInputTokens,
        }),
        model: this.model,
        provider: this.providerId,
        durationMs: Date.now() - startTime,
        error: error instanceof Error ? error.message : String(error),
        rawResponse,
      };
    }
  }
}
