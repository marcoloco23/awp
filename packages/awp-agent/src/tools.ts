/**
 * AWP tools in OpenAI function calling format with deterministic tool-layer
 * PolicyEngine enforcement.
 *
 * All constitution immutability checks, action-level HitL approvals, propagation
 * circuit breakers, and tool-call budget debits are enforced here at the tool
 * boundary rather than via LLM prompts.
 */

import { lstat, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { AWP_VERSION, MEMORY_DIR, SMP_VERSION } from "@agent-workspace/core";
import type { ArtifactFrontmatter } from "@agent-workspace/core";
import { withWorkspaceStore, type ContractStatus } from "@agent-workspace/store";
import {
  assertPathSegment,
  assertRelativeKey,
  assertSlug,
  getAgentDid,
  isConstitutionPath,
  stripUndefined,
} from "@agent-workspace/utils";
import type { PolicyDecision, PolicyEngine } from "./policy-engine.js";
import type { ToolDefinition } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Tool Execution Context & Result
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Optional deterministic governance context passed into `executeToolCall`.
 */
export interface ToolExecutionContext {
  /** Active `PolicyEngine` enforcing budgets, constitution lock, propagation, and HitL */
  policyEngine?: PolicyEngine;
  /** Calling actor DID (defaults to workspace agent DID) */
  actorDid?: string;
  /** OGP organization slug for nested budget & capability resolution */
  orgSlug?: string;
  /** Principal class requesting mutation (defaults to `"agent"`) */
  principalType?: "agent" | "human_owner";
  /** Passed `rule_patch` proposal ID when amending constitution via supermajority */
  rulePatchProposalId?: string;
  /** Existing HitL approval ID when resuming a paused irreversible/high-blast-radius action */
  approvalId?: string;
  /** Optional explicit capability identifier override for custom tools */
  capability?: string;
  /** Optional explicit irreversibility flag for custom tools */
  irreversible?: boolean;
  /** Optional action confidence (0.0-1.0) checked against escalation threshold */
  confidence?: number;
}

/**
 * Structured outcome returned by `executeToolCall`.
 */
export interface ToolExecutionResult {
  result: string;
  isError?: boolean;
  isComplete?: boolean;
  /** True when execution paused cleanly awaiting HitL approval */
  pausedForApproval?: boolean;
  /** Persisted pending approval ID when `pausedForApproval` is true */
  approvalId?: string;
  /** True when halted by an atomic OGP budget circuit breaker */
  budgetExceeded?: boolean;
  /** PolicyEngine decision that evaluated this invocation, when attached */
  policyDecision?: PolicyDecision;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool Definitions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Core AWP tools available to agents during task execution.
 * Subset of MCP tools most relevant for experiments.
 */
export const AWP_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "awp_artifact_read",
      description:
        "Read a knowledge artifact by slug. Returns metadata (title, version, confidence) and body content.",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Artifact slug (e.g., 'llm-context-research')",
          },
        },
        required: ["slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_artifact_write",
      description:
        "Create or update a knowledge artifact. If it exists, increments version. If new, creates it.",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Artifact slug (lowercase, hyphens only)",
          },
          title: {
            type: "string",
            description: "Title (required for new artifacts)",
          },
          content: {
            type: "string",
            description: "Markdown body content",
          },
          confidence: {
            type: "number",
            description: "Confidence score (0.0-1.0)",
          },
          message: {
            type: "string",
            description: "Commit message for provenance",
          },
        },
        required: ["slug", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_artifact_list",
      description: "List all knowledge artifacts in the workspace with metadata",
      parameters: {
        type: "object",
        properties: {
          tag: {
            type: "string",
            description: "Filter by tag (optional)",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_contract_accept",
      description: "Accept a delegation contract and mark it as in-progress",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Contract slug",
          },
        },
        required: ["slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_contract_complete",
      description: "Mark a contract as completed with output reference",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Contract slug",
          },
          outputSlug: {
            type: "string",
            description: "Slug of the output artifact",
          },
          message: {
            type: "string",
            description: "Completion message",
          },
        },
        required: ["slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "awp_reputation_query",
      description: "Query reputation profile for an agent",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Reputation profile slug",
          },
        },
        required: ["slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "task_complete",
      description:
        "Signal that the current task is complete. Call this when you have finished the work.",
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description: "Brief summary of what was accomplished",
          },
          outputSlug: {
            type: "string",
            description: "Slug of the main output artifact (if any)",
          },
        },
        required: ["summary"],
      },
    },
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Constitution & Policy Target Resolution
// ─────────────────────────────────────────────────────────────────────────────

const CONSTITUTION_TOOL_TARGETS: Record<string, string> = {
  awp_identity_write: "IDENTITY.md",
  awp_soul_write: "SOUL.md",
  awp_heartbeat_write: "HEARTBEAT.md",
  awp_policy_write: "POLICY.md",
};

function resolveTargetPath(name: string, args: Record<string, unknown>): string | undefined {
  if (name in CONSTITUTION_TOOL_TARGETS) {
    return CONSTITUTION_TOOL_TARGETS[name];
  }
  if (name === "awp_document_write" || name === "awp_workspace_write") {
    const key = (args.path ?? args.key ?? args.file) as string | undefined;
    return key;
  }
  if (name === "awp_artifact_write" && typeof args.slug === "string") {
    const slug = args.slug;
    if (slug.includes("..") || slug.includes("/") || slug.includes("\\")) {
      return slug;
    }
    return `artifacts/${slug}.md`;
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool Execution
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Execute a tool call and return the result.
 *
 * Enforces `PolicyEngine` rules deterministically at the tool layer when
 * `context.policyEngine` is supplied, and always guards against worker self-edits
 * to immutable constitution files (`IDENTITY.md`, `SOUL.md`, schedules, policy).
 */
export async function executeToolCall(
  workspace: string,
  name: string,
  args: Record<string, unknown>,
  context?: ToolExecutionContext
): Promise<ToolExecutionResult> {
  try {
    const targetPath = resolveTargetPath(name, args);
    // Where a document write lands once symbolic links are resolved: the rules below
    // apply to it as well as to the key as written
    const writeKey = DOCUMENT_WRITE_TOOLS.has(name)
      ? await assertAgentWritablePath(workspace, targetPath ?? String(args.path ?? args.key ?? ""))
      : undefined;
    const guardedPaths = [targetPath, writeKey].filter((p): p is string => Boolean(p));

    // Hard constitution guard even when no PolicyEngine instance was injected
    const constitutionPath = guardedPaths.find((p) => isConstitutionPath(p));
    if (!context?.policyEngine && constitutionPath && context?.principalType !== "human_owner") {
      return {
        result: `Policy denied: worker agents have read-only access to immutable constitution file "${constitutionPath}"`,
        isError: true,
      };
    }

    // Deterministic PolicyEngine gate (status, constitution, directory limit, HitL, budget)
    let policyDecision: PolicyDecision | undefined;
    if (context?.policyEngine) {
      const actorDid = context.actorDid ?? (await getAgentDid(workspace));
      const isDirectoryQuery = name === "awp_directory_query";

      // Message send uses dedicated propagation circuit breaker
      if (name === "awp_message_send") {
        const msgDecision = await context.policyEngine.evaluateMessageSend({
          actorDid,
          orgId: context.orgSlug ? `org:${context.orgSlug}` : undefined,
          channel: String(args.channel ?? "general"),
          recipientDid: typeof args.recipientDid === "string" ? args.recipientDid : undefined,
          body: String(args.body ?? ""),
          hopCount: typeof args.hopCount === "number" ? args.hopCount : 0,
          maxHops: typeof args.maxHops === "number" ? args.maxHops : undefined,
          originatorDid: typeof args.originatorDid === "string" ? args.originatorDid : undefined,
          delegationChain: Array.isArray(args.delegationChain)
            ? (args.delegationChain as string[])
            : undefined,
        });
        if (!msgDecision.allowed) {
          return {
            result: `Policy blocked message (${msgDecision.rule}): ${msgDecision.reason}`,
            isError: true,
            policyDecision: msgDecision,
          };
        }
        return {
          result: `Message sent on channel "${String(args.channel ?? "general")}"`,
          policyDecision: msgDecision,
        };
      }

      // The resolved path is checked against the constitution before the call is authorized
      if (writeKey && writeKey !== targetPath) {
        const resolvedCheck = await context.policyEngine.evaluateConstitutionWrite({
          actorDid,
          targetPath: writeKey,
          principalType: context.principalType,
          orgId: context.orgSlug ? `org:${context.orgSlug}` : undefined,
          rulePatchProposalId: context.rulePatchProposalId,
        });
        if (!resolvedCheck.allowed) {
          return {
            result: `Policy blocked tool "${name}" (${resolvedCheck.rule}): ${resolvedCheck.reason}`,
            isError: true,
            policyDecision: resolvedCheck,
          };
        }
      }

      policyDecision = await context.policyEngine.authorizeToolCall({
        actorDid,
        toolName: name,
        toolArgs: args,
        orgSlug: context.orgSlug,
        capability: context.capability,
        irreversible: context.irreversible,
        targetPath,
        principalType: context.principalType,
        rulePatchProposalId: context.rulePatchProposalId,
        approvalId: context.approvalId,
        confidence: context.confidence ?? (typeof args.confidence === "number" ? args.confidence : undefined),
        isDirectoryQuery,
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

    switch (name) {
      case "awp_artifact_read":
        return {
          ...(await executeArtifactRead(workspace, args.slug as string)),
          policyDecision,
        };

      case "awp_artifact_write":
        return {
          ...(await executeArtifactWrite(workspace, {
            slug: args.slug as string,
            title: args.title as string | undefined,
            content: args.content as string,
            confidence: args.confidence as number | undefined,
            message: args.message as string | undefined,
          })),
          policyDecision,
        };

      case "awp_artifact_list":
        return {
          ...(await executeArtifactList(workspace, args.tag as string | undefined)),
          policyDecision,
        };

      case "awp_contract_accept":
        return {
          ...(await executeContractAccept(workspace, args.slug as string)),
          policyDecision,
        };

      case "awp_contract_complete":
        return {
          ...(await executeContractComplete(workspace, {
            slug: args.slug as string,
            outputSlug: args.outputSlug as string | undefined,
            message: args.message as string | undefined,
          })),
          policyDecision,
        };

      case "awp_reputation_query":
        return {
          ...(await executeReputationQuery(workspace, args.slug as string)),
          policyDecision,
        };

      case "awp_document_write":
      case "awp_workspace_write":
      case "awp_identity_write":
      case "awp_soul_write":
      case "awp_heartbeat_write":
      case "awp_policy_write":
        return {
          ...(await executeDocumentWrite(
            workspace,
            targetPath ?? String(args.path ?? args.key ?? ""),
            writeKey ?? "",
            String(args.content ?? ""),
            (args.frontmatter as Record<string, unknown> | undefined) ?? undefined
          )),
          policyDecision,
        };

      case "awp_directory_query":
        return {
          result: JSON.stringify({ query: args.query ?? "", status: "ok" }),
          policyDecision,
        };

      case "task_complete":
        return {
          result: `Task complete: ${args.summary as string}`,
          isComplete: true,
          policyDecision,
        };

      default:
        return { result: `Unknown tool: ${name}`, isError: true, policyDecision };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { result: `Error executing ${name}: ${message}`, isError: true };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool Implementations (backed by @agent-workspace/store)
// ─────────────────────────────────────────────────────────────────────────────

async function lstatIfExists(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

const DOCUMENT_WRITE_TOOLS = new Set([
  "awp_document_write",
  "awp_workspace_write",
  "awp_identity_write",
  "awp_soul_write",
  "awp_heartbeat_write",
  "awp_policy_write",
]);

/**
 * The one rule for where the agent's document tools may write, checked before the
 * call is authorized and again under the workspace lock right before the write. The
 * key must be a relative path of safe segments (no `..`, no absolute path, no
 * backslash, no NUL or other control character, no drive letter such as `C:`); no
 * segment may start with "." (no dotfile or dot-directory at any depth: `.env`,
 * `.git/`, `.github/`, `.awp/`, `.claude/`); the target must not be a symbolic link;
 * and the deepest part of the path that exists must resolve, symbolic links followed,
 * to a place inside the workspace that is not under a dot-directory either. There is
 * no allowlist: nothing the agent legitimately writes through these tools has a dot
 * path. Returns the workspace-relative path the write lands at, symbolic links
 * resolved; key-based rules (the constitution files) apply to it too.
 */
async function assertAgentWritablePath(workspace: string, key: string): Promise<string> {
  const refuse = (why: string) => new Error(`Refusing to write ${JSON.stringify(key)}: ${why}`);
  assertRelativeKey(key, "document path");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw refuse("the path contains a control character.");
  }
  if (/^[A-Za-z]:/.test(key)) {
    throw refuse("the path starts with a drive letter.");
  }
  if (key.split("/").some((segment) => segment.startsWith("."))) {
    throw refuse("agents may not write dotfiles or into dot-directories.");
  }
  const target = join(workspace, key);
  let existing = target;
  let info = await lstatIfExists(existing);
  while (!info) {
    existing = dirname(existing);
    info = await lstatIfExists(existing);
  }
  if (existing === target && info.isSymbolicLink()) {
    throw refuse("the target is a symbolic link.");
  }
  const root = await realpath(workspace);
  let resolved: string;
  try {
    resolved = relative(root, await realpath(existing));
  } catch {
    throw refuse("part of the path is a symbolic link that cannot be resolved.");
  }
  if (isAbsolute(resolved) || resolved.split(sep).some((segment) => segment.startsWith("."))) {
    throw refuse("a symbolic link leads outside the workspace or into a dot-directory.");
  }
  const missing = relative(existing, target);
  return [...resolved.split(sep), ...(missing ? missing.split(sep) : [])]
    .filter((segment) => segment !== "")
    .join("/");
}

async function executeDocumentWrite(
  workspace: string,
  requestedKey: string,
  docKey: string,
  content: string,
  frontmatter?: Record<string, unknown>
): Promise<{ result: string; isError?: boolean }> {
  if (!docKey) {
    return { result: "Missing document path/key", isError: true };
  }
  const now = new Date().toISOString();
  await withWorkspaceStore(
    workspace,
    async (store) => {
      // The path was checked before the call was authorized; a link changed since is refused
      if ((await assertAgentWritablePath(workspace, requestedKey)) !== docKey) {
        throw new Error(
          `Refusing to write ${JSON.stringify(requestedKey)}: a symbolic link on its path changed while the call ran.`
        );
      }
      const existing = await store.documents.get(docKey);
      await store.documents.upsert({
        key: docKey,
        docType:
          (typeof frontmatter?.type === "string" ? frontmatter.type : undefined) ??
          existing?.docType ??
          "document",
        frontmatter: {
          ...(existing?.frontmatter ?? { awp: AWP_VERSION }),
          ...(frontmatter ?? {}),
          lastModified: now,
        },
        body: `\n${content}\n`,
        updatedAt: now,
      });
    },
    // A memory/ key belongs to the memory section; with "documents" alone it was never written
    { mutate: true, sections: [docKey.startsWith(`${MEMORY_DIR}/`) ? "memory" : "documents"] }
  );

  return { result: `Updated ${docKey}` };
}

async function executeArtifactRead(
  workspace: string,
  slug: string
): Promise<{ result: string; isError?: boolean }> {
  const rec = await withWorkspaceStore(
    workspace,
    (store) => store.artifacts.get(slug),
    { sections: ["artifacts"] }
  );
  if (!rec) {
    return { result: `Artifact "${slug}" not found.`, isError: true };
  }
  const data = rec.frontmatter;
  return {
    result: JSON.stringify(
      {
        frontmatter: {
          title: data.title,
          version: data.version,
          confidence: data.confidence,
          tags: data.tags,
          authors: data.authors,
          lastModified: data.lastModified,
        },
        body: rec.body.trim(),
      },
      null,
      2
    ),
  };
}

async function executeArtifactWrite(
  workspace: string,
  params: {
    slug: string;
    title?: string;
    content: string;
    confidence?: number;
    message?: string;
  }
): Promise<{ result: string; isError?: boolean }> {
  const { slug, title, content: bodyContent, confidence, message } = params;
  try {
    assertPathSegment(slug, "artifact slug");
  } catch (err) {
    return { result: (err as Error).message, isError: true };
  }
  const did = await getAgentDid(workspace);
  const now = new Date().toISOString();

  const outcome = await withWorkspaceStore(
    workspace,
    async (store) => {
      const existing = await store.artifacts.get(slug);
      if (!existing) {
        // New names must be schema slugs; existing (legacy) names stay updatable.
        try {
          assertSlug(slug, "artifact slug");
        } catch (err) {
          return { invalid: (err as Error).message };
        }
      }
      let nextVersion = 1;
      let created = false;
      let frontmatter: ArtifactFrontmatter;

      if (existing) {
        const fm = { ...existing.frontmatter };
        nextVersion = (fm.version || 1) + 1;
        fm.version = nextVersion;
        fm.lastModified = now;
        fm.modifiedBy = did;
        if (confidence !== undefined) fm.confidence = confidence;
        if (title) fm.title = title;

        const authors = [...(fm.authors ?? [])];
        if (!authors.includes(did)) authors.push(did);
        fm.authors = authors;

        const provenance = [...(fm.provenance ?? [])];
        provenance.push(
          stripUndefined({
            agent: did,
            action: "updated",
            timestamp: now,
            message,
            confidence,
          }) as NonNullable<ArtifactFrontmatter["provenance"]>[number]
        );
        fm.provenance = provenance;
        frontmatter = stripUndefined(fm) as ArtifactFrontmatter;
      } else {
        created = true;
        const artifactTitle =
          title ||
          slug
            .split("-")
            .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(" ");

        frontmatter = stripUndefined({
          awp: AWP_VERSION,
          smp: SMP_VERSION,
          type: "knowledge-artifact",
          id: `artifact:${slug}`,
          title: artifactTitle,
          authors: [did],
          version: 1,
          confidence,
          created: now,
          lastModified: now,
          modifiedBy: did,
          provenance: [
            stripUndefined({
              agent: did,
              action: "created",
              timestamp: now,
              message,
            }),
          ],
        }) as ArtifactFrontmatter;
      }

      await store.artifacts.upsert({
        slug,
        frontmatter,
        body: `\n${bodyContent}\n`,
        scope: existing?.scope,
        channel: existing?.channel,
        ttlExpiresAt: existing?.ttlExpiresAt,
        retracted: existing?.retracted,
        retractedReason: existing?.retractedReason,
        envelope: existing?.envelope,
        updatedAt: now,
      });

      return { isNew: created, version: nextVersion };
    },
    { mutate: true, sections: ["artifacts"] }
  );
  if (outcome.invalid !== undefined) return { result: outcome.invalid, isError: true };
  const { isNew, version } = outcome;

  return {
    result: `${isNew ? "Created" : "Updated"} artifacts/${slug}.md (version ${version})`,
  };
}

async function executeArtifactList(workspace: string, tag?: string): Promise<{ result: string }> {
  const records = await withWorkspaceStore(
    workspace,
    (store) => store.artifacts.list(tag ? { tag } : undefined),
    { sections: ["artifacts"] }
  );

  const artifacts = records.map((rec) => ({
    slug: rec.slug,
    title: rec.frontmatter.title,
    version: rec.frontmatter.version,
    confidence: rec.frontmatter.confidence,
  }));

  return { result: JSON.stringify({ artifacts }, null, 2) };
}

async function executeContractAccept(
  workspace: string,
  slug: string
): Promise<{ result: string; isError?: boolean }> {
  return withWorkspaceStore(
    workspace,
    async (store) => {
      const rec = await store.contracts.get(slug);
      if (!rec) {
        return { result: `Contract "${slug}" not found`, isError: true };
      }
      if (rec.frontmatter.status !== "active") {
        return {
          result: `Contract "${slug}" is not active (status: ${rec.frontmatter.status})`,
          isError: true,
        };
      }

      const now = new Date().toISOString();
      await store.contracts.upsert({
        ...rec,
        frontmatter: {
          ...rec.frontmatter,
          status: "in-progress" as ContractStatus,
          acceptedAt: now,
        },
        updatedAt: now,
      });
      return { result: `Accepted contract "${slug}" — now in-progress` };
    },
    { mutate: true, sections: ["contracts"] }
  );
}

async function executeContractComplete(
  workspace: string,
  params: { slug: string; outputSlug?: string; message?: string }
): Promise<{ result: string; isError?: boolean }> {
  const { slug, outputSlug, message } = params;
  return withWorkspaceStore(
    workspace,
    async (store) => {
      const rec = await store.contracts.get(slug);
      if (!rec) {
        return { result: `Contract "${slug}" not found`, isError: true };
      }

      const now = new Date().toISOString();
      await store.contracts.upsert({
        ...rec,
        frontmatter: {
          ...rec.frontmatter,
          status: "completed" as ContractStatus,
          completedAt: now,
          ...(outputSlug ? { outputSlug } : {}),
          ...(message ? { completionMessage: message } : {}),
        },
        updatedAt: now,
      });
      return { result: `Completed contract "${slug}"` };
    },
    { mutate: true, sections: ["contracts"] }
  );
}

async function executeReputationQuery(
  workspace: string,
  slug: string
): Promise<{ result: string; isError?: boolean }> {
  const rec = await withWorkspaceStore(
    workspace,
    (store) => store.reputation.get(slug),
    { sections: ["reputation"] }
  );
  if (!rec) {
    return { result: `Reputation profile "${slug}" not found`, isError: true };
  }

  return {
    result: JSON.stringify(
      {
        agentDid: rec.frontmatter.agentDid,
        agentName: rec.frontmatter.agentName,
        dimensions: rec.frontmatter.dimensions,
        lastUpdated: rec.frontmatter.lastUpdated,
      },
      null,
      2
    ),
  };
}
