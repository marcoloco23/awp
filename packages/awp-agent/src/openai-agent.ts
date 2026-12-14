/**
 * OpenAI-based agent implementation (upgraded `openai` v7 SDK).
 *
 * Supports custom OpenAI-compatible `baseURL`, exact model-keyed USD spend
 * accounting (`calculateUsageCost`), prompt caching (`staticPrefix` +
 * `prompt_cache_key`), and explicit `PARSE_FALLBACK` logging on malformed tool JSON.
 */

import OpenAI from "openai";
import type { AgentTask, TaskResult, ToolCall, ManifestoConfig } from "./types.js";
import { BaseAgent, MAX_ITERATIONS, DEFAULT_TIMEOUT_MS } from "./base-agent.js";
import { AWP_TOOLS, executeToolCall } from "./tools.js";
import { DEFAULT_OPENAI_MODEL, PROVIDERS } from "./constants.js";
import type { PolicyEngine } from "./policy-engine.js";
import { calculateUsageCost, computeCacheHitRatio } from "./pricing.js";
import { openAICompletionOptions, toOpenAIStrictSchema, tryParseToolArguments } from "./providers.js";
import { logParseFallback } from "./worker-kernel.js";

/**
 * OpenAI-based agent that executes AWP tasks using function calling.
 */
export class OpenAIAgent extends BaseAgent {
  private client: OpenAI;
  override readonly providerId = PROVIDERS.OPENAI;

  constructor(
    id: string,
    workspace: string,
    private readonly model: string = DEFAULT_OPENAI_MODEL,
    apiKey?: string,
    manifesto?: ManifestoConfig,
    policyEngine?: PolicyEngine,
    orgSlug?: string,
    baseURL?: string
  ) {
    super(id, workspace, manifesto, policyEngine, orgSlug);
    this.client = new OpenAI({
      apiKey: apiKey || process.env.OPENAI_API_KEY,
      ...(baseURL ? { baseURL } : {}),
      maxRetries: 0,
    });
  }

  /**
   * Execute a task using the OpenAI function calling loop.
   */
  async executeTask(task: AgentTask): Promise<TaskResult> {
    const startTime = Date.now();
    const toolCalls: ToolCall[] = [];
    let totalInputTokens = 0;
    let totalCachedInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let parseFallbackCount = 0;
    let rawResponse = "";

    try {
      const compiled = await this.buildCompiledPrompt(task, task.blackboardView);
      const tools = task.tools.length > 0 ? task.tools : AWP_TOOLS;
      const openaiTools = tools.map((t) => ({
        type: "function" as const,
        function: {
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.strict ? toOpenAIStrictSchema(t.function.parameters) : t.function.parameters,
          ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
        },
      }));

      // Keep byte-stable staticPrefix in system message for OpenAI prefix caching
      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
        { role: "system", content: compiled.staticPrefix },
        {
          role: "user",
          content: compiled.userPrompt,
        },
      ];

      const timeout = task.timeout || DEFAULT_TIMEOUT_MS;
      let isComplete = false;
      let iterations = 0;
      let lastAssistantContent = "";
      const cacheKey = `${task.cellId ?? this.orgSlug ?? "default"}:${compiled.staticPrefixHash.slice(0, 16)}`;

      while (!isComplete && iterations < MAX_ITERATIONS) {
        if (Date.now() - startTime > timeout) {
          return {
            success: false,
            toolCalls,
            tokens: {
              input: totalInputTokens,
              output: totalOutputTokens,
              cachedInput: totalCachedInputTokens,
            },
            costUsd: totalCostUsd,
            cacheHitRatio: computeCacheHitRatio({
              inputTokens: totalInputTokens,
              cachedInputTokens: totalCachedInputTokens,
            }),
            parseFallbackCount,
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
              },
              costUsd: totalCostUsd,
              cacheHitRatio: computeCacheHitRatio({
                inputTokens: totalInputTokens,
                cachedInputTokens: totalCachedInputTokens,
              }),
              parseFallbackCount,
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

        const response = await this.client.chat.completions.create({
          ...openAICompletionOptions(this.model, { maxTokens: 4096 }),
          model: this.model,
          messages,
          tools: openaiTools,
          tool_choice: "auto",
          prompt_cache_key: cacheKey,
          ...(task.seed !== undefined ? { seed: task.seed } : {}),
        }, { timeout: Math.max(1, timeout - (Date.now() - startTime)) });

        const choice = response.choices[0];
        if (!choice) {
          throw new Error("OpenAI returned empty choices array");
        }
        const message = choice.message;

        // Track exact input, cachedInput, and output tokens & model-keyed USD spend
        const turnInput = response.usage?.prompt_tokens ?? 0;
        const turnCached = response.usage?.prompt_tokens_details?.cached_tokens ?? 0;
        const turnOutput = response.usage?.completion_tokens ?? 0;
        const turnCost = calculateUsageCost(this.model, {
          inputTokens: turnInput,
          cachedInputTokens: turnCached,
          cacheCreationTokens: response.usage?.prompt_tokens_details?.cache_write_tokens ?? 0,
          outputTokens: turnOutput,
        }).totalCostUsd;

        totalInputTokens += turnInput;
        totalCachedInputTokens += turnCached;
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
              },
              costUsd: totalCostUsd,
              cacheHitRatio: computeCacheHitRatio({
                inputTokens: totalInputTokens,
                cachedInputTokens: totalCachedInputTokens,
              }),
              parseFallbackCount,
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

        if (message.content) {
          lastAssistantContent = message.content;
          rawResponse += message.content + "\n";
        }

        if (!message.tool_calls || message.tool_calls.length === 0) {
          if (choice.finish_reason === "stop") {
            isComplete = true;
            break;
          }
          continue;
        }

        messages.push(message);

        for (const toolCall of message.tool_calls) {
          if (toolCall.type !== "function") continue;

          const callStart = Date.now();
          const funcName = toolCall.function.name;
          const rawArgs = toolCall.function.arguments ?? "";
          const { parsed: funcArgs, error: parseError } = tryParseToolArguments(rawArgs);

          if (parseError || !funcArgs) {
            parseFallbackCount += 1;
            const errMsg = `Malformed JSON arguments for tool "${funcName}": ${parseError ?? "unparseable"}`;
            await logParseFallback({
              store: this.policyEngine?.getStore(),
              actorDid,
              toolName: funcName,
              contractId: task.contractId,
              model: this.model,
              rawPayload: rawArgs,
              parseError: errMsg,
            });
            toolCalls.push({
              id: toolCall.id,
              name: funcName,
              arguments: {},
              result: errMsg,
              error: errMsg,
              durationMs: Date.now() - callStart,
            });
            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: errMsg,
            });
            continue;
          }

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
            id: toolCall.id,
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
              },
              costUsd: totalCostUsd,
              cacheHitRatio: computeCacheHitRatio({
                inputTokens: totalInputTokens,
                cachedInputTokens: totalCachedInputTokens,
              }),
              parseFallbackCount,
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
              },
              costUsd: totalCostUsd,
              cacheHitRatio: computeCacheHitRatio({
                inputTokens: totalInputTokens,
                cachedInputTokens: totalCachedInputTokens,
              }),
              parseFallbackCount,
              model: this.model,
              provider: this.providerId,
              staticPrefixHash: compiled.staticPrefixHash,
              durationMs: Date.now() - startTime,
              rawResponse,
            };
          }

          messages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: result.result,
          });

          if (funcName === "task_complete" || funcName === "task_submit" || result.isComplete) {
            isComplete = true;
          }
        }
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
        },
        costUsd: totalCostUsd,
        cacheHitRatio: computeCacheHitRatio({
          inputTokens: totalInputTokens,
          cachedInputTokens: totalCachedInputTokens,
        }),
        parseFallbackCount,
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
        },
        costUsd: totalCostUsd,
        cacheHitRatio: computeCacheHitRatio({
          inputTokens: totalInputTokens,
          cachedInputTokens: totalCachedInputTokens,
        }),
        parseFallbackCount,
        model: this.model,
        provider: this.providerId,
        durationMs: Date.now() - startTime,
        error: error instanceof Error ? error.message : String(error),
        rawResponse,
      };
    }
  }
}
