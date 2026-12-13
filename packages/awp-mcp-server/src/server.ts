/**
 * Role-filtered AWP MCP Server factory.
 *
 * Supports four institutional role surfaces:
 * - `worker`: minimal 8-tool execution surface (prevents 65-tool prompt bloat & blocks org/constitution tampering)
 * - `arbiter`: read/audit, contract evaluation, reputation, and experiment comparison surface
 * - `accountable`: team-lead coordination surface (worker + contracts, tasks, projects, swarm, escalation)
 * - `admin`: full AWP toolset (default for backward compatibility)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AWP_VERSION } from "@agent-workspace/core";
import { registerArtifactTools } from "./tools/artifact.js";
import { registerConfigTools } from "./tools/config.js";
import { registerContractTools } from "./tools/contract.js";
import { registerExperimentTools } from "./tools/experiment.js";
import { registerIdentityTools } from "./tools/identity.js";
import { registerMemoryTools } from "./tools/memory.js";
import { registerOrganizationTools } from "./tools/organization.js";
import { registerProjectTools } from "./tools/project.js";
import { registerReputationTools } from "./tools/reputation.js";
import { registerStatusTools } from "./tools/status.js";
import { registerSwarmTools } from "./tools/swarm.js";
import { registerSyncTools } from "./tools/sync.js";
import { registerTaskTools } from "./tools/task.js";

/** Supported MCP server access roles for role-filtered toolsets. */
export type McpRole = "worker" | "arbiter" | "accountable" | "admin";

/** Valid MCP role strings. */
export const VALID_MCP_ROLES: readonly McpRole[] = [
  "worker",
  "arbiter",
  "accountable",
  "admin",
] as const;

/**
 * Exact tool allowlists per role (`null` for `"admin"` means unrestricted).
 */
export const ROLE_TOOL_ALLOWLISTS: Record<McpRole, ReadonlySet<string> | null> = {
  worker: new Set([
    "awp_workspace_status",
    "awp_artifact_read",
    "awp_artifact_write",
    "awp_artifact_list",
    "awp_contract_list",
    "awp_task_list",
    "awp_task_update",
    "awp_read_memory",
  ]),
  arbiter: new Set([
    "awp_workspace_status",
    "awp_artifact_read",
    "awp_artifact_list",
    "awp_artifact_search",
    "awp_contract_list",
    "awp_contract_evaluate",
    "awp_reputation_query",
    "awp_reputation_signal",
    "awp_experiment_list",
    "awp_experiment_show",
    "awp_experiment_compare",
    "awp_experiment_metrics",
    "awp_org_tree",
    "awp_org_show",
    "awp_org_budget_report",
  ]),
  accountable: new Set([
    "awp_workspace_status",
    "awp_artifact_read",
    "awp_artifact_write",
    "awp_artifact_list",
    "awp_artifact_search",
    "awp_artifact_merge",
    "awp_contract_create",
    "awp_contract_evaluate",
    "awp_contract_list",
    "awp_project_create",
    "awp_project_list",
    "awp_project_status",
    "awp_task_create",
    "awp_task_update",
    "awp_task_list",
    "awp_task_graph",
    "awp_reputation_query",
    "awp_reputation_signal",
    "awp_read_memory",
    "awp_write_memory",
    "awp_swarm_list",
    "awp_swarm_show",
    "awp_swarm_assign",
    "awp_org_list",
    "awp_org_show",
    "awp_org_tree",
    "awp_org_escalate",
    "awp_org_budget_report",
  ]),
  admin: null,
};

/** Options for `createAwpMcpServer`. */
export interface CreateAwpMcpServerOptions {
  /** Institutional role filtering exposed MCP tools (default: `"admin"`) */
  role?: McpRole;
  /** Optional custom server name */
  name?: string;
}

/**
 * Parse and validate an MCP role string, throwing on unknown values.
 */
export function parseMcpRole(raw?: string): McpRole {
  if (!raw) return "admin";
  const normalized = raw.trim().toLowerCase() as McpRole;
  if ((VALID_MCP_ROLES as readonly string[]).includes(normalized)) {
    return normalized;
  }
  throw new Error(
    `Invalid MCP role "${raw}". Expected one of: ${VALID_MCP_ROLES.join(", ")}`
  );
}

/**
 * Create a configured AWP `McpServer` whose registered tools are filtered
 * according to the requested institutional `role`.
 */
export function createAwpMcpServer(options?: CreateAwpMcpServerOptions): {
  server: McpServer;
  role: McpRole;
  registeredTools: string[];
} {
  const role = options?.role ?? "admin";
  const allowlist = ROLE_TOOL_ALLOWLISTS[role];
  const registeredTools: string[] = [];

  const server = new McpServer({
    name: options?.name ?? (role === "admin" ? "awp-workspace" : `awp-workspace-${role}`),
    version: AWP_VERSION,
  });

  // Wrap registerTool to enforce exact role-filtered toolsets deterministically
  const originalRegisterTool = server.registerTool.bind(server);
  const filteredServer = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (toolName: string, ...rest: unknown[]) => {
          if (allowlist && !allowlist.has(toolName)) {
            return undefined;
          }
          registeredTools.push(toolName);
          return (originalRegisterTool as (...args: unknown[]) => unknown)(toolName, ...rest);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  registerIdentityTools(filteredServer);
  registerMemoryTools(filteredServer);
  registerArtifactTools(filteredServer);
  registerStatusTools(filteredServer);
  registerReputationTools(filteredServer);
  registerContractTools(filteredServer);
  registerProjectTools(filteredServer);
  registerTaskTools(filteredServer);
  registerConfigTools(filteredServer);
  registerSwarmTools(filteredServer);
  registerOrganizationTools(filteredServer);
  registerSyncTools(filteredServer);
  registerExperimentTools(filteredServer);

  return { server, role, registeredTools };
}
