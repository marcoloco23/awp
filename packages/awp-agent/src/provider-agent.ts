/**
 * Vendor-neutral `ProviderAgent` executing AWP tasks over any `LlmProvider`
 * (OpenAI, Anthropic, or OpenAI-compatible vLLM/SGLang/OpenRouter/Groq/Fireworks/Gemini)
 * with prefix caching, tiered model routing, minimal 7-tool worker kernel,
 * deterministic `PolicyEngine` enforcement, and explicit `PARSE_FALLBACK` logging.
 */

import type { ModelTier } from "@agent-workspace/core";
import type {
  AgentSeat,
  SocietyStore,
  StigmergicBlackboard,
} from "@agent-workspace/store";
import { BaseAgent, DEFAULT_TIMEOUT_MS, MAX_ITERATIONS } from "./base-agent.js";
import type { PeerJuryEngine } from "./jury.js";
import type { TieredModelRouter } from "./model-router.js";
import type { PolicyEngine } from "./policy-engine.js";
import { computeCacheHitRatio } from "./pricing.js";
import { compileAgentPrompt, type PrefixCacheTracker } from "./prompt-compiler.js";
import type { LlmMessage, LlmProvider } from "./providers.js";
import { getGlobalTelemetry } from "./telemetry.js";
import { AWP_TOOLS, executeToolCall } from "./tools.js";
import type {
  AgentTask,
  ManifestoConfig,
  TaskResult,
  ToolCall,
} from "./types.js";
import {
  KERNEL_TURN_RESPONSE_SCHEMA,
  WORKER_KERNEL_TOOLS,
  executeKernelToolCall,
  logParseFallback,
  parseKernelStructuredReply,
} from "./worker-kernel.js";

/**
 * Constructor options for `ProviderAgent`.
 */
export interface ProviderAgentOptions {
  id: string;
  workspace: string;
  did?: string;
  provider: LlmProvider;
  /** Optional provider registry used when `router` selects another provider ID */
  providersById?: Record<string, LlmProvider>;
  model: string;
  seat?: AgentSeat;
  cellId?: string;
  /** Shared role schema for homogeneous worker cells (byte-identical `staticPrefix`) */
  roleSchema?: string;
  humanOwner?: string;
  manifesto?: ManifestoConfig;
  policyEngine?: PolicyEngine;
  store?: SocietyStore;
  blackboard?: StigmergicBlackboard;
  peerJury?: PeerJuryEngine;
  router?: TieredModelRouter;
  cacheTracker?: PrefixCacheTracker;
  orgSlug?: string;
  /** Use the minimal 7-tool worker kernel (default: true) */
  useWorkerKernel?: boolean;
  /** Require strict JSON-schema structured replies when model emits text instead of tool calls */
  enforceStructuredOutput?: boolean;
  /** Maximum tool-calling iterations per task */
  maxIterations?: number;
  /** Optional default sampling temperature */
  temperature?: number;
}

/**
 * Unified, vendor-neutral agent implementation running over any `LlmProvider`.
 */
export class ProviderAgent extends BaseAgent {
  override readonly seat?: AgentSeat;
  override readonly cellId?: string;
  override readonly providerId: string;

  private readonly provider: LlmProvider;
  private readonly providersById: Record<string, LlmProvider>;
  private readonly defaultModel: string;
  private readonly roleSchema?: string;
  private readonly humanOwner?: string;
  private readonly store?: SocietyStore;
  private readonly blackboard?: StigmergicBlackboard;
  private readonly peerJury?: PeerJuryEngine;
  private readonly router?: TieredModelRouter;
  private readonly cacheTracker?: PrefixCacheTracker;
  private readonly useWorkerKernel: boolean;
  private readonly enforceStructuredOutput: boolean;
  private readonly maxIterations: number;
  private readonly temperature?: number;

  constructor(options: ProviderAgentOptions) {
    super(
      options.id,
      options.workspace,
      options.manifesto,
      options.policyEngine,
      options.orgSlug
    );
    if (options.did) {
      this._did = options.did;
    }
    this.provider = options.provider;
    this.providersById = {
      [options.provider.id]: options.provider,
      ...(options.providersById ?? {}),
    };
    this.providerId = options.provider.id;
    this.defaultModel = options.model;
    this.seat = options.seat;
    this.cellId = options.cellId;
    this.roleSchema = options.roleSchema;
    this.humanOwner = options.humanOwner;
    this.store = options.store ?? options.policyEngine?.getStore();
    this.blackboard = options.blackboard;
    this.peerJury = options.peerJury;
    this.router = options.router;
    this.cacheTracker = options.cacheTracker;
    this.useWorkerKernel = options.useWorkerKernel !== false;
    this.enforceStructuredOutput = options.enforceStructuredOutput ?? false;
    this.maxIterations = options.maxIterations ?? MAX_ITERATIONS;
    this.temperature = options.temperature;
  }

  async executeTask(task: AgentTask): Promise<TaskResult> {
    const telemetry = getGlobalTelemetry();
    return telemetry.withSpan(
      "invoke_agent",
      {
        "gen_ai.agent.id": this.id,
        "gen_ai.request.model": this.defaultModel,
        "gen_ai.system": this.provider.id,
        "awp.contract_id": task.contractId,
        ...(this.orgSlug ? { "awp.org_id": this.orgSlug } : {}),
        ...(task.seat ?? this.seat ? { "awp.seat": String(task.seat ?? this.seat) } : {}),
      },
      async (span) => {
        const result = await this.executeTaskInner(task);
        span.setAttributes({
          "gen_ai.request.model": result.model ?? this.defaultModel,
          "gen_ai.usage.input_tokens": result.tokens.input,
          "gen_ai.usage.output_tokens": result.tokens.output,
          "gen_ai.usage.cached_input_tokens": result.tokens.cachedInput ?? 0,
          "awp.cache_hit_ratio": result.cacheHitRatio ?? 0,
          "awp.cost_usd": result.costUsd ?? 0,
          "awp.parse_fallback_count": result.parseFallbackCount ?? 0,
          "awp.task.success": result.success,
        });
        if (!result.success && result.error) {
          span.setStatus("ERROR", result.error);
        }
        return result;
      }
    );
  }

  private async executeTaskInner(task: AgentTask): Promise<TaskResult> {
    const startTime = Date.now();
    const toolCalls: ToolCall[] = [];
    let totalInputTokens = 0;
    let totalCachedInputTokens = 0;
    let totalCacheCreationTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let parseFallbackCount = 0;
    let fromReplayCache = false;
    let rawResponse = "";

    const effectiveSeat = task.seat ?? this.seat ?? "contributor";
    const effectiveCellId = task.cellId ?? this.cellId ?? `cell:${this.orgSlug ?? "default"}:${effectiveSeat}`;
    const useKernel = task.useWorkerKernel ?? this.useWorkerKernel;
    const tools =
      task.tools.length > 0 ? task.tools : useKernel ? WORKER_KERNEL_TOOLS : AWP_TOOLS;

    // Resolve tiered routing decision when a TieredModelRouter is attached
    let resolvedModel = this.defaultModel;
    let resolvedProvider: LlmProvider = this.provider;
    let resolvedTier: ModelTier | undefined;

    if (this.router) {
      const decision = this.router.route({
        seat: effectiveSeat,
        orgId: task.orgId ?? this.orgSlug,
        escalated: task.escalated,
        hasDeterministicVerifier: task.hasDeterministicVerifier,
      });
      resolvedModel = decision.model;
      resolvedTier = decision.tier;
      if (this.providersById[decision.provider]) {
        resolvedProvider = this.providersById[decision.provider];
      }
    }

    try {
      const actorDid = this._did ?? (await this.getAgentDid());

      // Load identity/soul from store or workspace for prompt compilation
      let identityText = `You are agent ${this.id}.`;
      let soulText = "";
      if (this.store) {
        const agentRec = await this.store.agents.get(this.id);
        if (agentRec?.identityBody) identityText = agentRec.identityBody;
        if (agentRec?.soulBody) soulText = agentRec.soulBody;
      }

      const compiled = compileAgentPrompt({
        agentId: this.id,
        workspace: this.workspace,
        identityText,
        soulText,
        roleSchema: this.roleSchema,
        seat: effectiveSeat,
        cellId: effectiveCellId,
        manifesto: this.manifesto,
        tools,
        task: { ...task, useWorkerKernel: useKernel },
        blackboardView: task.blackboardView,
      });

      const messages: LlmMessage[] = [{ role: "user", content: compiled.userPrompt }];
      const timeout = task.timeout ?? DEFAULT_TIMEOUT_MS;

      let isComplete = false;
      let iterations = 0;
      let lastAssistantContent = "";

      while (!isComplete && iterations < this.maxIterations) {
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
            parseFallbackCount,
            model: resolvedModel,
            provider: resolvedProvider.id,
            tier: resolvedTier,
            cellId: effectiveCellId,
            staticPrefixHash: compiled.staticPrefixHash,
            fromReplayCache,
            durationMs: Date.now() - startTime,
            error: "Task timed out",
            rawResponse,
          };
        }

        iterations += 1;

        if (this.policyEngine) {
          const preAuth = await this.policyEngine.authorizeLlmCall({
            actorDid,
            orgSlug: this.orgSlug,
            model: resolvedModel,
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
              parseFallbackCount,
              model: resolvedModel,
              provider: resolvedProvider.id,
              tier: resolvedTier,
              cellId: effectiveCellId,
              staticPrefixHash: compiled.staticPrefixHash,
              fromReplayCache,
              durationMs: Date.now() - startTime,
              error: preAuth.reason,
              haltedReason: preAuth.reason,
              rawResponse,
            };
          }
        }

        const response = await resolvedProvider.complete({
          model: resolvedModel,
          staticPrefix: compiled.staticPrefix,
          dynamicContext: iterations === 1 ? compiled.dynamicContext : undefined,
          messages,
          tools,
          ...(this.enforceStructuredOutput && useKernel
            ? { responseFormat: KERNEL_TURN_RESPONSE_SCHEMA }
            : {}),
          temperature: this.temperature,
          seed: task.seed,
          enablePromptCache: true,
          cacheKey: `${effectiveCellId}:${compiled.staticPrefixHash.slice(0, 16)}`,
          timeoutMs: Math.max(1000, timeout - (Date.now() - startTime)),
        });

        if (response.fromReplayCache) {
          fromReplayCache = true;
        }

        totalInputTokens += response.usage.inputTokens;
        totalCachedInputTokens += response.usage.cachedInputTokens ?? 0;
        totalCacheCreationTokens += response.usage.cacheCreationTokens ?? 0;
        totalOutputTokens += response.usage.outputTokens;
        totalCostUsd += response.costUsd;

        if (this.cacheTracker) {
          this.cacheTracker.record(effectiveCellId, compiled.staticPrefixHash, response.usage);
        }

        if (this.policyEngine) {
          const usageDecision = await this.policyEngine.recordLlmUsage({
            actorDid,
            orgSlug: this.orgSlug,
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            spend: response.costUsd,
            model: resolvedModel,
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
              parseFallbackCount,
              model: resolvedModel,
              provider: resolvedProvider.id,
              tier: resolvedTier,
              cellId: effectiveCellId,
              staticPrefixHash: compiled.staticPrefixHash,
              fromReplayCache,
              durationMs: Date.now() - startTime,
              error: usageDecision.reason,
              haltedReason: usageDecision.reason,
              rawResponse,
            };
          }
        }

        if (response.content) {
          lastAssistantContent = response.content;
          rawResponse += response.content + "\n";
        }

        // Handle structured text reply when no native tool calls were emitted
        if (response.toolCalls.length === 0) {
          if (this.enforceStructuredOutput && useKernel && response.content.trim().length > 0) {
            const parsedTurn = await parseKernelStructuredReply(response.content, {
              store: this.store,
              actorDid,
              contractId: task.contractId,
              model: resolvedModel,
            });
            if (!parsedTurn.ok) {
              parseFallbackCount += 1;
              return {
                success: false,
                output: lastAssistantContent,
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
                parseFallbackCount,
                model: resolvedModel,
                provider: resolvedProvider.id,
                tier: resolvedTier,
                cellId: effectiveCellId,
                staticPrefixHash: compiled.staticPrefixHash,
                fromReplayCache,
                durationMs: Date.now() - startTime,
                error: parsedTurn.error,
                rawResponse,
              };
            }

            if (parsedTurn.turn.action === "final") {
              lastAssistantContent = parsedTurn.turn.summary ?? lastAssistantContent;
              isComplete = true;
              break;
            }

            if (parsedTurn.turn.action === "tool_call" && parsedTurn.turn.tool && this.store) {
              const callStart = Date.now();
              const execRes = await executeKernelToolCall(
                parsedTurn.turn.tool.name,
                parsedTurn.turn.tool.arguments,
                {
                  store: this.store,
                  actorDid,
                  agentId: this.id,
                  humanOwner: this.humanOwner,
                  orgSlug: this.orgSlug,
                  contractId: task.contractId,
                  policyEngine: this.policyEngine,
                  blackboard: this.blackboard,
                  peerJury: this.peerJury,
                  model: resolvedModel,
                }
              );
              toolCalls.push({
                id: `structured-${iterations}`,
                name: parsedTurn.turn.tool.name,
                arguments: parsedTurn.turn.tool.arguments,
                result: execRes.result,
                error: execRes.isError ? execRes.result : undefined,
                durationMs: Date.now() - callStart,
              });
              if (execRes.isComplete) isComplete = true;
              messages.push({ role: "assistant", content: response.content });
              messages.push({ role: "user", content: `Tool result: ${execRes.result}` });
              continue;
            }
          }

          if (response.finishReason === "stop") {
            isComplete = true;
            break;
          }
          continue;
        }

        // Push assistant tool-calling message
        messages.push({
          role: "assistant",
          content: response.content,
          toolCalls: response.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            argumentsJson: tc.rawArguments,
          })),
        });

        for (const tcRaw of response.toolCalls) {
          const callStart = Date.now();

          // Explicit PARSE_FALLBACK on malformed JSON tool arguments — never silent `{}`
          if (tcRaw.parseError || !tcRaw.parsedArguments) {
            parseFallbackCount += 1;
            const errMsg = `Malformed JSON arguments for tool "${tcRaw.name}": ${tcRaw.parseError ?? "unparseable"}`;
            await logParseFallback({
              store: this.store,
              actorDid,
              toolName: tcRaw.name,
              contractId: task.contractId,
              model: resolvedModel,
              rawPayload: tcRaw.rawArguments,
              parseError: errMsg,
            });
            toolCalls.push({
              id: tcRaw.id,
              name: tcRaw.name,
              arguments: {},
              result: errMsg,
              error: errMsg,
              durationMs: Date.now() - callStart,
            });
            messages.push({
              role: "tool",
              toolCallId: tcRaw.id,
              content: errMsg,
            });
            continue;
          }

          const execRes =
            useKernel && this.store
              ? await executeKernelToolCall(tcRaw.name, tcRaw.parsedArguments, {
                  store: this.store,
                  actorDid,
                  agentId: this.id,
                  humanOwner: this.humanOwner,
                  orgSlug: this.orgSlug,
                  contractId: task.contractId,
                  policyEngine: this.policyEngine,
                  blackboard: this.blackboard,
                  peerJury: this.peerJury,
                  model: resolvedModel,
                })
              : await executeToolCall(
                  this.workspace,
                  tcRaw.name,
                  tcRaw.parsedArguments,
                  this.policyEngine
                    ? { policyEngine: this.policyEngine, actorDid, orgSlug: this.orgSlug }
                    : undefined
                );

          if ("parseFallback" in execRes && execRes.parseFallback) {
            parseFallbackCount += 1;
          }

          toolCalls.push({
            id: tcRaw.id,
            name: tcRaw.name,
            arguments: tcRaw.parsedArguments,
            result: execRes.result,
            error: execRes.isError ? execRes.result : undefined,
            durationMs: Date.now() - callStart,
          });

          if (execRes.pausedForApproval) {
            return {
              success: false,
              paused: true,
              pendingApprovalId: execRes.approvalId,
              haltedReason: execRes.result,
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
              parseFallbackCount,
              model: resolvedModel,
              provider: resolvedProvider.id,
              tier: resolvedTier,
              cellId: effectiveCellId,
              staticPrefixHash: compiled.staticPrefixHash,
              fromReplayCache,
              durationMs: Date.now() - startTime,
              rawResponse,
            };
          }

          if (execRes.budgetExceeded) {
            return {
              success: false,
              error: execRes.result,
              haltedReason: execRes.result,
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
              parseFallbackCount,
              model: resolvedModel,
              provider: resolvedProvider.id,
              tier: resolvedTier,
              cellId: effectiveCellId,
              staticPrefixHash: compiled.staticPrefixHash,
              fromReplayCache,
              durationMs: Date.now() - startTime,
              rawResponse,
            };
          }

          messages.push({
            role: "tool",
            toolCallId: tcRaw.id,
            content: execRes.result,
          });

          if (tcRaw.name === "task_submit" || tcRaw.name === "task_complete" || execRes.isComplete) {
            isComplete = true;
          }
        }
      }

      const hasCompletionTool = toolCalls.some(
        (tc) => (tc.name === "task_submit" || tc.name === "task_complete") && !tc.error
      );
      const hasErrors = toolCalls.some((tc) => Boolean(tc.error));
      const success = hasCompletionTool || (isComplete && !hasErrors && parseFallbackCount === 0);

      const completionCall = toolCalls.find(
        (tc) => tc.name === "task_submit" || tc.name === "task_complete"
      );

      return {
        success,
        output: lastAssistantContent || (completionCall?.arguments?.summary as string | undefined),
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
        parseFallbackCount,
        model: resolvedModel,
        provider: resolvedProvider.id,
        tier: resolvedTier,
        cellId: effectiveCellId,
        staticPrefixHash: compiled.staticPrefixHash,
        fromReplayCache,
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
        parseFallbackCount,
        model: resolvedModel,
        provider: resolvedProvider.id,
        tier: resolvedTier,
        cellId: effectiveCellId,
        fromReplayCache,
        durationMs: Date.now() - startTime,
        error: error instanceof Error ? error.message : String(error),
        rawResponse,
      };
    }
  }
}
