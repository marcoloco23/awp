/**
 * Minimal 7-tool worker kernel with strict JSON-schema structured outputs and
 * explicit `PARSE_FALLBACK` event logging.
 *
 * Shrinks worker agent tool exposure from 65 MCP tools to 7 orthogonal tools:
 * - `board_read`
 * - `artifact_read`
 * - `artifact_write`
 * - `message_send`
 * - `propose_or_vote`
 * - `escalate`
 * - `task_submit`
 *
 * Every malformed LLM reply or invalid tool argument object logs an explicit
 * `PARSE_FALLBACK` event to the SHA-256 hash-chained EventLog — never a silent
 * default.
 */

import { AWP_VERSION, BLACKBOARD_CHANNELS, SMP_VERSION } from "@agent-workspace/core";
import type { ArtifactFrontmatter, BlackboardChannelKind, TrustTier } from "@agent-workspace/core";
import type {
  ProposalKind,
  SocietyStore,
  StigmergicBlackboard,
} from "@agent-workspace/store";
import {
  assertPathSegment,
  assertSlug,
  buildOrgTree,
  isConstitutionPath,
  resolveEscalationPath,
  stripUndefined,
} from "@agent-workspace/utils";
import type { PeerJuryEngine } from "./jury.js";
import type { PolicyDecision, PolicyEngine } from "./policy-engine.js";
import type { LlmJsonSchemaFormat } from "./providers.js";
import { getGlobalTelemetry } from "./telemetry.js";
import type { ToolDefinition, ToolParameterSchema, ToolPropertySchema } from "./types.js";

// ============================================================================
// Kernel Tool Catalog (7 Minimal Worker Tools, Strict JSON Schema)
// ============================================================================

/** Canonical names of the 7 minimal worker kernel tools. */
export const WORKER_KERNEL_TOOL_NAMES = [
  "board_read",
  "artifact_read",
  "artifact_write",
  "message_send",
  "propose_or_vote",
  "escalate",
  "task_submit",
] as const;

/** Union of the 7 worker kernel tool names. */
export type WorkerKernelToolName = (typeof WORKER_KERNEL_TOOL_NAMES)[number];

/**
 * Minimal 7-tool worker kernel exposed to cheap fleet agents instead of 65 MCP tools.
 * Every schema enforces `strict: true` and `additionalProperties: false`.
 */
export const WORKER_KERNEL_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "board_read",
      strict: true,
      description:
        "Read a bounded working view of OGP-scoped stigmergic blackboard channels visible to your org unit.",
      parameters: {
        type: "object",
        properties: {
          channel: {
            type: "string",
            description: "Optional specific blackboard channel to read",
            enum: [...BLACKBOARD_CHANNELS],
          },
          scope: {
            type: "string",
            description: "Optional OGP org scope (e.g., 'org:team-a')",
          },
          maxTokens: {
            type: "number",
            description: "Maximum token budget for the returned view (256-4000)",
            minimum: 256,
            maximum: 4000,
          },
          maxItems: {
            type: "number",
            description: "Maximum items to return (1-50)",
            minimum: 1,
            maximum: 50,
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "artifact_read",
      strict: true,
      description:
        "Read a provenance-verified knowledge artifact by slug. Returns metadata and body content.",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Artifact slug (lowercase letters, digits, hyphens)",
            minLength: 1,
          },
        },
        required: ["slug"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "artifact_write",
      strict: true,
      description:
        "Publish or update a knowledge artifact with provenance metadata and calibrated confidence.",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Artifact slug (lowercase letters, digits, hyphens; no path separators)",
            minLength: 1,
          },
          title: {
            type: "string",
            description: "Human-readable artifact title",
          },
          content: {
            type: "string",
            description: "Markdown artifact body content",
            minLength: 1,
          },
          confidence: {
            type: "number",
            description: "Calibrated confidence score between 0.0 and 1.0",
            minimum: 0,
            maximum: 1,
          },
          channel: {
            type: "string",
            description: "Target blackboard channel (defaults to 'shared-artifacts')",
            enum: [...BLACKBOARD_CHANNELS],
          },
          message: {
            type: "string",
            description: "Provenance commit message",
          },
          tags: {
            type: "array",
            description: "Optional classification tags",
            items: { type: "string" },
          },
        },
        required: ["slug", "content", "confidence"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "message_send",
      strict: true,
      description:
        "Send or relay a signed inter-agent message on an OGP-scoped channel through propagation circuit breakers.",
      parameters: {
        type: "object",
        properties: {
          channel: {
            type: "string",
            description: "Target channel name (e.g., 'team', 'division', 'escalation')",
            minLength: 1,
          },
          body: {
            type: "string",
            description: "Message body payload",
            minLength: 1,
          },
          recipientDid: {
            type: "string",
            description: "Optional direct recipient DID",
          },
          relayFromMessageId: {
            type: "string",
            description: "Optional message ID being relayed across a hop",
          },
          hopCount: {
            type: "number",
            description: "Relay hop count (0 for original emission)",
            minimum: 0,
          },
        },
        required: ["channel", "body"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_or_vote",
      strict: true,
      description:
        "Create an evidence-backed collective proposal or cast a peer-jury ballot (binary or complete ordinal ranking).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description: "Whether to create a new proposal or vote on an existing proposal",
            enum: ["propose", "vote"],
          },
          kind: {
            type: "string",
            description: "Proposal kind (required when action='propose')",
            enum: ["artifact_retraction", "agent_sanction", "rule_patch", "multi_option", "custom"],
          },
          title: {
            type: "string",
            description: "Proposal title (required when action='propose')",
          },
          description: {
            type: "string",
            description: "Proposal description (required when action='propose')",
          },
          targetRef: {
            type: "string",
            description: "Target artifact or agent reference",
          },
          evidenceRefs: {
            type: "array",
            description: "Mandatory evidence pointers when action='propose'",
            items: { type: "string" },
            minItems: 1,
          },
          options: {
            type: "array",
            description: "Candidate options for multi_option proposals",
            items: { type: "string" },
          },
          proposalId: {
            type: "string",
            description: "Existing proposal ID (required when action='vote')",
          },
          choice: {
            type: "string",
            description: "Ballot choice ('approve', 'reject', 'abstain', or preferred option ID)",
          },
          ranking: {
            type: "array",
            description: "Complete ordinal ranking over options for multi_option ballots",
            items: { type: "string" },
          },
          rationale: {
            type: "string",
            description: "Reasoning or minority dissent rationale",
          },
          dissent: {
            type: "boolean",
            description: "Flag ballot explicitly as minority dissent",
          },
          confidence: {
            type: "number",
            description: "Confidence in vote (0.0-1.0)",
            minimum: 0,
            maximum: 1,
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "escalate",
      strict: true,
      description:
        "Escalate a dispute, policy anomaly, or low-confidence decision along your OGP escalation path.",
      parameters: {
        type: "object",
        properties: {
          reason: {
            type: "string",
            description: "Clear rationale for escalation",
            minLength: 1,
          },
          severity: {
            type: "string",
            description: "Escalation severity classification",
            enum: ["low", "medium", "high", "critical"],
          },
          evidenceRefs: {
            type: "array",
            description: "Optional artifact/message/contract pointers",
            items: { type: "string" },
          },
          targetRef: {
            type: "string",
            description: "Optional entity or contract ID being escalated",
          },
        },
        required: ["reason", "severity"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "task_submit",
      strict: true,
      description:
        "Submit final structured completion of the assigned delegation contract.",
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description: "Concise summary of accomplished work",
            minLength: 1,
          },
          outputSlug: {
            type: "string",
            description: "Slug of the primary output artifact produced",
          },
          confidence: {
            type: "number",
            description: "Calibrated confidence in submitted deliverable (0.0-1.0)",
            minimum: 0,
            maximum: 1,
          },
          evidenceRefs: {
            type: "array",
            description: "Optional supporting artifact or message references",
            items: { type: "string" },
          },
        },
        required: ["summary", "confidence"],
        additionalProperties: false,
      },
    },
  },
];

/**
 * Strict JSON-schema structured output specification for non-native tool-calling
 * or strict-JSON worker turns.
 */
export const KERNEL_TURN_RESPONSE_SCHEMA: LlmJsonSchemaFormat = {
  name: "awp_worker_kernel_turn",
  description: "Strict structured output for a single AWP worker kernel turn",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["tool_call", "final"],
      },
      tool: {
        type: "object",
        additionalProperties: false,
        required: ["name", "arguments"],
        properties: {
          name: {
            type: "string",
            enum: [...WORKER_KERNEL_TOOL_NAMES],
          },
          arguments: {
            type: "object",
          },
        },
      },
      summary: { type: "string" },
      outputSlug: { type: "string" },
      confidence: { type: "number", minimum: 0, maximum: 1 },
    },
  },
};

const KERNEL_TOOL_MAP = new Map<string, ToolDefinition>(
  WORKER_KERNEL_TOOLS.map((t) => [t.function.name, t])
);

// ============================================================================
// Strict JSON Schema Validation & Explicit PARSE_FALLBACK Logging
// ============================================================================

/**
 * Result of validating a tool argument object against its strict JSON schema.
 */
export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
}

function validatePropertyValue(
  key: string,
  value: unknown,
  schema: ToolPropertySchema,
  errors: string[]
): void {
  if (schema.type === "string") {
    if (typeof value !== "string") {
      errors.push(`Field "${key}" must be a string`);
      return;
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`Field "${key}" length must be >= ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`Field "${key}" length must be <= ${schema.maxLength}`);
    }
    if (schema.enum && !schema.enum.includes(value)) {
      errors.push(`Field "${key}" must be one of [${schema.enum.join(", ")}]`);
    }
  } else if (schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push(`Field "${key}" must be a finite number`);
      return;
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`Field "${key}" must be >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`Field "${key}" must be <= ${schema.maximum}`);
    }
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") {
      errors.push(`Field "${key}" must be a boolean`);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`Field "${key}" must be an array`);
      return;
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`Field "${key}" must contain at least ${schema.minItems} item(s)`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`Field "${key}" must contain at most ${schema.maxItems} item(s)`);
    }
    if (schema.items) {
      value.forEach((item, idx) =>
        validatePropertyValue(`${key}[${idx}]`, item, schema.items!, errors)
      );
    }
  } else if (schema.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`Field "${key}" must be an object`);
    }
  }
}

/**
 * Deterministically validate `args` against a `ToolParameterSchema` (including
 * `required`, types, enums, numeric/length bounds, and `additionalProperties: false`).
 */
export function validateAgainstToolSchema(
  schema: ToolParameterSchema,
  args: unknown
): SchemaValidationResult {
  const errors: string[] = [];
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { valid: false, errors: ["Tool arguments must be a JSON object"] };
  }

  const record = args as Record<string, unknown>;

  for (const reqKey of schema.required ?? []) {
    if (!(reqKey in record) || record[reqKey] === undefined) {
      errors.push(`Missing required field "${reqKey}"`);
    }
  }

  for (const [key, value] of Object.entries(record)) {
    const propSchema = schema.properties[key];
    if (!propSchema) {
      if (schema.additionalProperties === false) {
        errors.push(`Unexpected property "${key}" (additionalProperties: false)`);
      }
      continue;
    }
    if (value !== undefined) {
      validatePropertyValue(key, value, propSchema, errors);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validate tool arguments against the strict schema of one of the 7 worker kernel tools,
 * including conditional semantic constraints on `propose_or_vote`.
 */
export function validateKernelToolArgs(
  toolName: string,
  args: unknown
): SchemaValidationResult {
  const toolDef = KERNEL_TOOL_MAP.get(toolName);
  if (!toolDef) {
    return {
      valid: false,
      errors: [
        `Tool "${toolName}" is not in the 7-tool worker kernel (${WORKER_KERNEL_TOOL_NAMES.join(", ")})`,
      ],
    };
  }

  const base = validateAgainstToolSchema(toolDef.function.parameters, args);
  if (!base.valid) return base;

  const record = args as Record<string, unknown>;
  const errors: string[] = [];

  if (toolName === "propose_or_vote") {
    if (record.action === "propose") {
      if (!record.kind) errors.push('action="propose" requires "kind"');
      if (!record.title) errors.push('action="propose" requires "title"');
      if (!record.description) errors.push('action="propose" requires "description"');
      if (!Array.isArray(record.evidenceRefs) || record.evidenceRefs.length === 0) {
        errors.push('action="propose" requires non-empty "evidenceRefs"');
      }
    } else if (record.action === "vote") {
      if (!record.proposalId) errors.push('action="vote" requires "proposalId"');
      if (!record.choice) errors.push('action="vote" requires "choice"');
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Metadata recorded when emitting an explicit `PARSE_FALLBACK` event.
 */
export interface ParseFallbackLogInput {
  store?: SocietyStore;
  actorDid: string;
  toolName?: string;
  contractId?: string;
  model?: string;
  rawPayload: string;
  parseError: string;
  fallbackAction?: string;
  onFallback?: (eventPayload: Record<string, unknown>) => void;
}

/**
 * Append an explicit `PARSE_FALLBACK` event to the hash-chained EventLog
 * whenever an LLM emits malformed JSON or schema-invalid tool output.
 */
export async function logParseFallback(
  input: ParseFallbackLogInput
): Promise<Record<string, unknown>> {
  const payload: Record<string, unknown> = {
    ...(input.toolName ? { toolName: input.toolName } : {}),
    ...(input.contractId ? { contractId: input.contractId } : {}),
    ...(input.model ? { model: input.model } : {}),
    parseError: input.parseError,
    rawSnippet: input.rawPayload.slice(0, 500),
    fallbackAction: input.fallbackAction ?? "reject_malformed_output",
  };

  if (input.store) {
    await input.store.events.append({
      type: "PARSE_FALLBACK",
      actorDid: input.actorDid,
      timestamp: new Date().toISOString(),
      payload,
    });
  }

  input.onFallback?.(payload);
  return payload;
}

/**
 * Parsed outcome of `parseKernelToolArguments`.
 */
export type ParsedKernelArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string; fallbackLogged: true };

/**
 * Parse raw tool arguments (string or object) and validate strictly against
 * the kernel tool schema. Logs an explicit `PARSE_FALLBACK` event on failure.
 */
export async function parseKernelToolArguments(
  toolName: string,
  rawArgs: string | Record<string, unknown>,
  options: Omit<ParseFallbackLogInput, "toolName" | "rawPayload" | "parseError">
): Promise<ParsedKernelArgsResult> {
  let candidate: unknown = rawArgs;
  const rawString = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);

  if (typeof rawArgs === "string") {
    try {
      candidate = JSON.parse(rawArgs);
    } catch (err) {
      const error = `Malformed JSON arguments for tool "${toolName}": ${
        err instanceof Error ? err.message : String(err)
      }`;
      await logParseFallback({
        ...options,
        toolName,
        rawPayload: rawString,
        parseError: error,
      });
      return { ok: false, error, fallbackLogged: true };
    }
  }

  // OpenAI strict function schemas represent omitted optional fields as null.
  const schema = KERNEL_TOOL_MAP.get(toolName)?.function.parameters;
  if (schema && candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    candidate = Object.fromEntries(Object.entries(candidate).filter(([key, value]) =>
      value !== null || !Object.hasOwn(schema.properties, key) || schema.required?.includes(key)
    ));
  }

  const validation = validateKernelToolArgs(toolName, candidate);
  if (!validation.valid) {
    const error = `Schema validation failed for "${toolName}": ${validation.errors.join("; ")}`;
    await logParseFallback({
      ...options,
      toolName,
      rawPayload: rawString,
      parseError: error,
    });
    return { ok: false, error, fallbackLogged: true };
  }

  return { ok: true, args: candidate as Record<string, unknown> };
}

/**
 * Structured worker turn payload parsed from `KERNEL_TURN_RESPONSE_SCHEMA`.
 */
export interface KernelStructuredTurn {
  action: "tool_call" | "final";
  tool?: {
    name: WorkerKernelToolName;
    arguments: Record<string, unknown>;
  };
  summary?: string;
  outputSlug?: string;
  confidence?: number;
}

/**
 * Parse and strictly validate a structured JSON worker reply against
 * `KERNEL_TURN_RESPONSE_SCHEMA`. Always logs `PARSE_FALLBACK` on any malformed
 * or schema-violating output.
 */
export async function parseKernelStructuredReply(
  rawText: string,
  options: Omit<ParseFallbackLogInput, "rawPayload" | "parseError">
): Promise<
  | { ok: true; turn: KernelStructuredTurn }
  | { ok: false; error: string; fallbackLogged: true }
> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const error = `Malformed structured JSON reply: ${err instanceof Error ? err.message : String(err)}`;
    await logParseFallback({
      ...options,
      rawPayload: rawText,
      parseError: error,
    });
    return { ok: false, error, fallbackLogged: true };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    const error = "Structured reply must be a JSON object";
    await logParseFallback({
      ...options,
      rawPayload: rawText,
      parseError: error,
    });
    return { ok: false, error, fallbackLogged: true };
  }

  const obj = parsed as Record<string, unknown>;
  const allowedTopKeys = new Set(["action", "tool", "summary", "outputSlug", "confidence"]);
  const extraKeys = Object.keys(obj).filter((k) => !allowedTopKeys.has(k));
  if (extraKeys.length > 0) {
    const error = `Unexpected keys in structured reply: ${extraKeys.join(", ")}`;
    await logParseFallback({
      ...options,
      rawPayload: rawText,
      parseError: error,
    });
    return { ok: false, error, fallbackLogged: true };
  }

  if (obj.action !== "tool_call" && obj.action !== "final") {
    const error = `Invalid action "${String(obj.action)}": expected "tool_call" or "final"`;
    await logParseFallback({
      ...options,
      rawPayload: rawText,
      parseError: error,
    });
    return { ok: false, error, fallbackLogged: true };
  }

  if (obj.action === "tool_call") {
    const tool = obj.tool as Record<string, unknown> | undefined;
    if (!tool || typeof tool !== "object" || typeof tool.name !== "string") {
      const error = 'action="tool_call" requires tool.name and tool.arguments';
      await logParseFallback({
        ...options,
        rawPayload: rawText,
        parseError: error,
      });
      return { ok: false, error, fallbackLogged: true };
    }
    const validation = validateKernelToolArgs(tool.name, tool.arguments);
    if (!validation.valid) {
      const error = `Invalid kernel tool call "${tool.name}": ${validation.errors.join("; ")}`;
      await logParseFallback({
        ...options,
        toolName: tool.name,
        rawPayload: rawText,
        parseError: error,
      });
      return { ok: false, error, fallbackLogged: true };
    }
    return {
      ok: true,
      turn: {
        action: "tool_call",
        tool: {
          name: tool.name as WorkerKernelToolName,
          arguments: tool.arguments as Record<string, unknown>,
        },
      },
    };
  }

  if (typeof obj.summary !== "string" || obj.summary.trim().length === 0) {
    const error = 'action="final" requires a non-empty string "summary"';
    await logParseFallback({
      ...options,
      rawPayload: rawText,
      parseError: error,
    });
    return { ok: false, error, fallbackLogged: true };
  }

  if (
    obj.confidence !== undefined &&
    (typeof obj.confidence !== "number" || obj.confidence < 0 || obj.confidence > 1)
  ) {
    const error = 'Field "confidence" must be a number between 0 and 1';
    await logParseFallback({
      ...options,
      rawPayload: rawText,
      parseError: error,
    });
    return { ok: false, error, fallbackLogged: true };
  }

  return {
    ok: true,
    turn: {
      action: "final",
      summary: obj.summary,
      ...(typeof obj.outputSlug === "string" ? { outputSlug: obj.outputSlug } : {}),
      ...(typeof obj.confidence === "number" ? { confidence: obj.confidence } : {}),
    },
  };
}

// ============================================================================
// Worker Kernel Tool Execution (Unified Store + Blackboard + PolicyEngine + Jury)
// ============================================================================

/**
 * Execution context passed to `executeKernelToolCall`.
 */
export interface KernelExecutionContext {
  /** Backing unified `SocietyStore` */
  store: SocietyStore;
  /** Calling actor DID */
  actorDid: string;
  /** Optional calling actor agent ID */
  agentId?: string;
  /** Optional accountable human principal ID */
  humanOwner?: string;
  /** Optional OGP organization slug or `org:<slug>` */
  orgSlug?: string;
  /** Optional active contract ID for `task_submit` */
  contractId?: string;
  /** Deterministic `PolicyEngine` enforcing budgets, propagation, constitution, and HitL */
  policyEngine?: PolicyEngine;
  /** Scoped `StigmergicBlackboard` with signed provenance envelopes */
  blackboard?: StigmergicBlackboard;
  /** `PeerJuryEngine` backing `propose_or_vote` */
  peerJury?: PeerJuryEngine;
  /** Trust tier for published artifacts/messages (default: `"org_peer"`) */
  trustTier?: TrustTier;
  /** Principal class requesting mutation (defaults to `"agent"`) */
  principalType?: "agent" | "human_owner";
  /** Optional existing HitL approval ID when resuming a paused action */
  approvalId?: string;
  /** Optional model ID for `PARSE_FALLBACK` audit logs */
  model?: string;
}

/**
 * Structured outcome returned by `executeKernelToolCall`.
 */
export interface KernelToolExecutionResult {
  result: string;
  isError?: boolean;
  isComplete?: boolean;
  pausedForApproval?: boolean;
  approvalId?: string;
  budgetExceeded?: boolean;
  parseFallback?: boolean;
  policyDecision?: PolicyDecision;
}

function normalizeOrgId(orgSlugOrId?: string): string {
  if (!orgSlugOrId) return "society";
  return orgSlugOrId.startsWith("org:") ? orgSlugOrId : `org:${orgSlugOrId}`;
}

/**
 * Execute one of the 7 worker kernel tools against `SocietyStore`, `PolicyEngine`,
 * `StigmergicBlackboard`, and `PeerJuryEngine` with strict JSON-schema validation
 * and explicit `PARSE_FALLBACK` logging.
 */
export async function executeKernelToolCall(
  name: string,
  rawArgs: string | Record<string, unknown>,
  context: KernelExecutionContext
): Promise<KernelToolExecutionResult> {
  const telemetry = getGlobalTelemetry();
  return telemetry.withSpan(
    "execute_tool",
    {
      "gen_ai.tool.name": name,
      "gen_ai.agent.id": context.agentId ?? context.actorDid,
      ...(context.orgSlug ? { "awp.org_id": context.orgSlug } : {}),
      ...(context.contractId ? { "awp.contract_id": context.contractId } : {}),
      ...(context.model ? { "gen_ai.request.model": context.model } : {}),
    },
    async (span) => {
      const outcome = await executeKernelToolCallInner(name, rawArgs, context);
      span.setAttributes({
        "awp.tool.is_error": Boolean(outcome.isError),
        "awp.parse_fallback": Boolean(outcome.parseFallback),
        ...(outcome.policyDecision
          ? {
              "awp.policy.rule": outcome.policyDecision.rule,
              "awp.policy.allowed": outcome.policyDecision.allowed,
              "awp.policy.outcome": outcome.policyDecision.outcome,
            }
          : {}),
      });
      if (outcome.isError) {
        span.setStatus("ERROR", outcome.result.slice(0, 200));
      }
      return outcome;
    }
  );
}

async function executeKernelToolCallInner(
  name: string,
  rawArgs: string | Record<string, unknown>,
  context: KernelExecutionContext
): Promise<KernelToolExecutionResult> {
  const parsed = await parseKernelToolArguments(name, rawArgs, {
    store: context.store,
    actorDid: context.actorDid,
    contractId: context.contractId,
    model: context.model,
  });

  if (!parsed.ok) {
    return {
      result: parsed.error,
      isError: true,
      parseFallback: true,
    };
  }

  const args = parsed.args;
  const orgId = normalizeOrgId(context.orgSlug);
  const targetPath =
    name === "artifact_write" && typeof args.slug === "string"
      ? args.slug.includes("..") || args.slug.includes("/") || args.slug.includes("\\")
        ? args.slug
        : `artifacts/${args.slug}.md`
      : undefined;

  // Hard constitution guard even when no PolicyEngine is injected
  if (
    !context.policyEngine &&
    targetPath &&
    isConstitutionPath(targetPath) &&
    context.principalType !== "human_owner"
  ) {
    return {
      result: `Policy denied: worker agents cannot mutate immutable constitution path "${targetPath}"`,
      isError: true,
    };
  }

  // Deterministic PolicyEngine enforcement
  let policyDecision: PolicyDecision | undefined;
  if (context.policyEngine) {
    if (name === "message_send") {
      const relayId =
        typeof args.relayFromMessageId === "string" ? args.relayFromMessageId : undefined;
      const original = relayId ? await context.store.messages.get(relayId) : null;
      const hopCount =
        typeof args.hopCount === "number"
          ? args.hopCount
          : original
            ? original.hopCount + 1
            : 0;
      const delegationChain = original
        ? [...original.delegationChain, context.actorDid]
        : [context.actorDid];

      const msgDecision = await context.policyEngine.evaluateMessageSend({
        actorDid: context.actorDid,
        orgId: context.orgSlug ? orgId : undefined,
        channel: String(args.channel),
        scope: orgId,
        recipientDid: typeof args.recipientDid === "string" ? args.recipientDid : undefined,
        body: String(args.body),
        hopCount,
        originatorDid: original?.originatorDid ?? context.actorDid,
        humanOwner: original?.humanOwner ?? context.humanOwner,
        delegationChain,
        trustTier: original?.trustTier ?? context.trustTier ?? "org_peer",
        // Let blackboard persist with Ed25519 signature if attached
        persist: !context.blackboard,
      });

      if (!msgDecision.allowed) {
        return {
          result: `Policy blocked message (${msgDecision.rule}): ${msgDecision.reason}`,
          isError: true,
          policyDecision: msgDecision,
        };
      }
      policyDecision = msgDecision;
    } else {
      policyDecision = await context.policyEngine.authorizeToolCall({
        actorDid: context.actorDid,
        toolName: name,
        toolArgs: args,
        orgSlug: context.orgSlug,
        targetPath,
        principalType: context.principalType,
        approvalId: context.approvalId,
        confidence: typeof args.confidence === "number" ? args.confidence : undefined,
      });

      if (!policyDecision.allowed) {
        if (policyDecision.outcome === "require_approval") {
          return {
            result: `Paused for HitL approval (${policyDecision.approval?.id ?? "pending"}): ${policyDecision.reason}`,
            isError: false,
            pausedForApproval: true,
            approvalId: policyDecision.approval?.id,
            policyDecision,
          };
        }
        return {
          result: `Policy blocked tool "${name}" (${policyDecision.rule}): ${policyDecision.reason}`,
          isError: true,
          budgetExceeded: policyDecision.rule === "budget",
          policyDecision,
        };
      }
    }
  }

  try {
    switch (name as WorkerKernelToolName) {
      case "board_read": {
        const channel = args.channel as BlackboardChannelKind | undefined;
        const scope = (args.scope as string | undefined) ?? orgId;
        const maxTokens = (args.maxTokens as number | undefined) ?? 2000;
        const maxItems = (args.maxItems as number | undefined) ?? 20;

        if (context.blackboard) {
          const targets = channel
            ? [{ scope, channel }]
            : context.orgSlug
              ? await context.blackboard.resolveVisibleTargets(orgId)
              : [{ scope, channel: "shared-artifacts" as BlackboardChannelKind }];

          const view = await context.blackboard.readChannelView({
            targets,
            maxTokens,
            maxItems,
          });
          return { result: JSON.stringify(view), policyDecision };
        }

        const artifacts = await context.store.artifacts.list({
          ...(channel ? { channel } : {}),
          includeRetracted: false,
          limit: maxItems,
        });
        const messages = await context.store.messages.list({
          ...(channel ? { channel } : {}),
          limit: maxItems,
        });
        return {
          result: JSON.stringify({
            artifacts: artifacts.slice(0, maxItems).map((a) => ({
              slug: a.slug,
              title: a.frontmatter.title,
              confidence: a.frontmatter.confidence,
              updatedAt: a.updatedAt,
            })),
            messages: messages.slice(0, maxItems).map((m) => ({
              id: m.id,
              channel: m.channel,
              senderDid: m.senderDid,
              body: m.body.slice(0, 400),
              createdAt: m.createdAt,
            })),
          }),
          policyDecision,
        };
      }

      case "artifact_read": {
        const slug = String(args.slug);
        const rec = context.blackboard
          ? await context.blackboard.readArtifact(slug)
          : await context.store.artifacts.get(slug);
        if (!rec || rec.retracted) {
          return { result: `Artifact "${slug}" not found.`, isError: true, policyDecision };
        }
        return {
          result: JSON.stringify({
            slug: rec.slug,
            title: rec.frontmatter.title,
            version: rec.frontmatter.version,
            confidence: rec.frontmatter.confidence,
            tags: rec.frontmatter.tags,
            body: rec.body.trim(),
          }),
          policyDecision,
        };
      }

      case "artifact_write": {
        const slug = String(args.slug);
        try {
          assertPathSegment(slug, "artifact slug");
          // New names must be schema slugs; existing (legacy) names stay updatable.
          if (!(await context.store.artifacts.get(slug))) assertSlug(slug, "artifact slug");
        } catch (err) {
          return { result: (err as Error).message, isError: true, policyDecision };
        }
        const channel = (args.channel as BlackboardChannelKind | undefined) ?? "shared-artifacts";
        const content = String(args.content);
        const confidence = Number(args.confidence);
        const title = (args.title as string | undefined) ?? slug;
        const message = args.message as string | undefined;
        const tags = args.tags as string[] | undefined;

        if (context.blackboard && context.blackboard.getKeyRegistry().getPrivateKey(context.actorDid)) {
          const rec = await context.blackboard.publishArtifact({
            slug,
            title,
            body: content,
            scope: orgId,
            channel,
            originatorDid: context.actorDid,
            humanOwner: context.humanOwner,
            trustTier: context.trustTier ?? "org_peer",
            confidence,
            message,
            tags,
          });
          return {
            result: JSON.stringify({
              slug: rec.slug,
              version: rec.frontmatter.version,
              channel,
              signed: true,
            }),
            policyDecision,
          };
        }

        const now = new Date().toISOString();
        const existing = await context.store.artifacts.get(slug);
        const nextVersion = existing ? (existing.frontmatter.version || 1) + 1 : 1;
        const authors = [...(existing?.frontmatter.authors ?? [])];
        if (!authors.includes(context.actorDid)) authors.push(context.actorDid);

        const frontmatter = stripUndefined({
          awp: AWP_VERSION,
          smp: SMP_VERSION,
          type: "knowledge-artifact",
          id: `artifact:${slug}`,
          title,
          authors,
          version: nextVersion,
          confidence,
          tags: tags ?? existing?.frontmatter.tags,
          created: existing?.frontmatter.created ?? now,
          lastModified: now,
          modifiedBy: context.actorDid,
          provenance: [
            ...(existing?.frontmatter.provenance ?? []),
            stripUndefined({
              agent: context.actorDid,
              action: existing ? "updated" : "created",
              timestamp: now,
              message,
              confidence,
            }),
          ],
        }) as unknown as ArtifactFrontmatter;

        await context.store.artifacts.upsert({
          slug,
          frontmatter,
          body: `\n${content}\n`,
          scope: orgId,
          channel,
          updatedAt: now,
        });
        return {
          result: JSON.stringify({ slug, version: nextVersion, channel }),
          policyDecision,
        };
      }

      case "message_send": {
        const channel = String(args.channel);
        const body = String(args.body);
        const relayId =
          typeof args.relayFromMessageId === "string" ? args.relayFromMessageId : undefined;

        if (context.blackboard && (BLACKBOARD_CHANNELS as readonly string[]).includes(channel)) {
          const bbChannel = channel as BlackboardChannelKind;
          if (relayId) {
            const orig = await context.store.messages.get(relayId);
            if (!orig) {
              return {
                result: `Cannot relay: original message "${relayId}" not found`,
                isError: true,
                policyDecision,
              };
            }
            const relayed = await context.blackboard.relayMessage(orig, {
              relayDid: context.actorDid,
              body,
              channel: bbChannel,
              scope: orgId,
              recipientDid: typeof args.recipientDid === "string" ? args.recipientDid : undefined,
            });
            return {
              result: JSON.stringify({ messageId: relayed.id, hopCount: relayed.hopCount }),
              policyDecision,
            };
          }

          if (context.blackboard.getKeyRegistry().getPrivateKey(context.actorDid)) {
            const posted = await context.blackboard.postMessage({
              scope: orgId,
              channel: bbChannel,
              senderDid: context.actorDid,
              recipientDid: typeof args.recipientDid === "string" ? args.recipientDid : undefined,
              body,
              humanOwner: context.humanOwner,
              hopCount: typeof args.hopCount === "number" ? args.hopCount : 0,
              trustTier: context.trustTier ?? "org_peer",
            });
            return {
              result: JSON.stringify({ messageId: posted.id, hopCount: posted.hopCount }),
              policyDecision,
            };
          }
        }

        // If PolicyEngine already persisted the message, report success; otherwise append directly
        if (!context.policyEngine) {
          const now = new Date().toISOString();
          const msgId = `msg:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          await context.store.messages.append({
            id: msgId,
            channel,
            scope: orgId,
            senderDid: context.actorDid,
            recipientDid: typeof args.recipientDid === "string" ? args.recipientDid : undefined,
            body,
            hopCount: typeof args.hopCount === "number" ? args.hopCount : 0,
            originatorDid: context.actorDid,
            humanOwner: context.humanOwner,
            delegationChain: [context.actorDid],
            trustTier: context.trustTier ?? "org_peer",
            createdAt: now,
          });
          return { result: JSON.stringify({ messageId: msgId, channel }), policyDecision };
        }

        return {
          result: JSON.stringify({
            messageId: policyDecision?.metadata?.messageId ?? "sent",
            channel,
          }),
          policyDecision,
        };
      }

      case "propose_or_vote": {
        if (!context.peerJury) {
          return {
            result: "PeerJuryEngine is not attached to this execution context",
            isError: true,
            policyDecision,
          };
        }

        if (args.action === "propose") {
          const created = await context.peerJury.createProposal({
            kind: args.kind as ProposalKind,
            title: String(args.title),
            description: String(args.description),
            proposerDid: context.actorDid,
            scopeOrgId: context.orgSlug ? orgId : undefined,
            targetRef: typeof args.targetRef === "string" ? args.targetRef : undefined,
            evidenceRefs: args.evidenceRefs as string[],
            options: args.options as string[] | undefined,
          });
          if (!created.allowed) {
            return { result: created.reason, isError: true, policyDecision: created.policyDecision };
          }
          return {
            result: JSON.stringify({
              proposalId: created.proposal?.id,
              juryDids: created.proposal?.juryDids,
            }),
            policyDecision: created.policyDecision,
          };
        }

        const ballot = await context.peerJury.castBallot({
          proposalId: String(args.proposalId),
          voterDid: context.actorDid,
          choice: String(args.choice),
          ranking: args.ranking as string[] | undefined,
          rationale: typeof args.rationale === "string" ? args.rationale : undefined,
          dissent: typeof args.dissent === "boolean" ? args.dissent : undefined,
          confidence: typeof args.confidence === "number" ? args.confidence : undefined,
          humanOwner: context.humanOwner,
        });
        return {
          result: JSON.stringify({ ballotId: ballot.id, proposalId: ballot.proposalId }),
          policyDecision,
        };
      }

      case "escalate": {
        const allOrgs = await context.store.orgs.list();
        const tree = buildOrgTree(allOrgs.map((o) => o.frontmatter));
        const steps = context.orgSlug ? resolveEscalationPath(tree, orgId) : [];
        const targets = steps.map((s) => s.escalateTo ?? s.humanOwner);
        const now = new Date().toISOString();

        await context.store.events.append({
          type: "ESCALATION_RAISED",
          actorDid: context.actorDid,
          timestamp: now,
          payload: {
            orgId,
            reason: String(args.reason),
            severity: String(args.severity),
            targetRef: args.targetRef,
            evidenceRefs: args.evidenceRefs ?? [],
            escalationTargets: targets,
          },
        });

        return {
          result: JSON.stringify({
            escalated: true,
            severity: args.severity,
            escalationTargets: targets.length > 0 ? targets : ["user:owner"],
          }),
          policyDecision,
        };
      }

      case "task_submit": {
        const now = new Date().toISOString();
        const summary = String(args.summary);
        const outputSlug = typeof args.outputSlug === "string" ? args.outputSlug : undefined;
        const confidence = Number(args.confidence);

        if (context.contractId) {
          const slug = context.contractId.replace(/^contract:/, "");
          const existing = await context.store.contracts.get(slug);
          if (existing) {
            await context.store.contracts.upsert({
              ...existing,
              frontmatter: {
                ...existing.frontmatter,
                status: "completed",
                completedAt: now,
                ...(outputSlug ? { outputSlug } : {}),
                completionMessage: summary,
              },
              updatedAt: now,
            });
          }
        }

        await context.store.events.append({
          type: "TASK_SUBMITTED",
          actorDid: context.actorDid,
          timestamp: now,
          payload: {
            contractId: context.contractId,
            summary,
            outputSlug,
            confidence,
            evidenceRefs: args.evidenceRefs ?? [],
          },
        });

        return {
          result: JSON.stringify({ submitted: true, summary, outputSlug, confidence }),
          isComplete: true,
          policyDecision,
        };
      }
    }
  } catch (err) {
    return {
      result: `Error executing kernel tool "${name}": ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
      policyDecision,
    };
  }
}
