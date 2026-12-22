import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { PolicyEngine } from "@agent-workspace/agent";
import { AWP_VERSION, OGP_VERSION } from "@agent-workspace/core";
import type {
  OrgBudget,
  OrgCapability,
  OrgEscalation,
  OrgKind,
  OrgKPI,
  OrgMember,
  OrgSpawnAuthority,
  OrganizationFrontmatter,
} from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import {
  assertSlug,
  getWorkspaceRoot,
  buildOrgTree,
  resolveCapabilities,
  rollupBudget,
  resolveEscalationPath,
  resolveApprover,
  canSpawnChild,
  getDescendants,
  getOrgSummary,
  validateOrgStructure,
} from "@agent-workspace/utils";

function ok(text: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text" as const, text }] };
}

function err(text: string): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  return { content: [{ type: "text" as const, text }], isError: true };
}

interface OrgTreeJson {
  id: string;
  name: string;
  kind: string;
  status: string;
  children: OrgTreeJson[];
}

function toTreeJson(
  tree: ReturnType<typeof buildOrgTree>,
  orgId: string,
  visited: Set<string> = new Set()
): OrgTreeJson | null {
  const org = tree.byId.get(orgId);
  if (!org || visited.has(orgId)) return null;
  visited.add(orgId);
  return {
    id: org.id,
    name: org.name,
    kind: org.kind,
    status: org.status,
    children: (tree.childrenOf.get(orgId) ?? [])
      .map((childId) => toTreeJson(tree, childId, visited))
      .filter((c): c is OrgTreeJson => c !== null),
  };
}
import { invalidInput } from "./input-guard.js";

/**
 * Register organization (OGP) tools backed by `@agent-workspace/store`.
 */
export function registerOrganizationTools(server: McpServer): void {
  // --- awp_org_create ---
  server.registerTool(
    "awp_org_create",
    {
      title: "Create Organization",
      description: "Create a new organization unit in the recursive machine org chart (OGP).",
      inputSchema: {
        slug: z.string().describe("Organization slug (e.g., 'acme', 'engineering')"),
        name: z.string().optional().describe("Organization name"),
        kind: z.enum(["org", "division", "team"]).describe("Unit tier"),
        mission: z.string().describe("One-line mission of the unit"),
        parent: z.string().optional().describe("Parent organization slug"),
        accountableAgent: z
          .string()
          .optional()
          .describe("DID of the accountable agent (defaults to the workspace agent)"),
        humanOwner: z
          .string()
          .optional()
          .describe("User ID of the human owner (e.g., 'user:marc')"),
      },
    },
    async ({ slug, name, kind, mission, parent, accountableAgent, humanOwner }) => {
      const invalid = invalidInput(() => assertSlug(slug, "organization slug"));
      if (invalid) return invalid;
      const root = getWorkspaceRoot();
      const parentId = parent ? `org:${parent}` : null;

      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          if (await store.orgs.get(slug)) {
            return { error: `Organization "${slug}" already exists.` };
          }

          const warnings: string[] = [];
          const manifest = await store.getManifest();
          const defaultDid = manifest?.agent?.did ?? "did:awp:unknown";
          const existingOrgs = await store.orgs.list();
          if (parentId) {
            const tree = buildOrgTree(existingOrgs.map((o) => o.frontmatter));
            if (!tree.byId.has(parentId)) {
              return { error: `Parent organization "${parentId}" not found.` };
            }
            const policyMode =
              process.env.AWP_POLICY_MODE === "enforced" ? "enforced" : "advisory";
            const engine = new PolicyEngine({ store, mode: policyMode });
            const spawnDecision = await engine.evaluateSpawnOrg({
              actorDid: accountableAgent || defaultDid,
              parentOrgId: parentId,
              childKind: kind as OrgKind,
            });
            if (!spawnDecision.allowed) {
              return { error: `Policy blocked org spawn: ${spawnDecision.reason}` };
            }
            if (spawnDecision.advisoryOverride) {
              const check = canSpawnChild(tree, parentId, kind as OrgKind);
              warnings.push(...check.reasons);
            }
          }

          const now = new Date().toISOString();
          const orgName =
            name ||
            slug
              .split("-")
              .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1))
              .join(" ");

          const frontmatter: OrganizationFrontmatter = {
            awp: AWP_VERSION,
            ogp: OGP_VERSION,
            type: "organization",
            id: `org:${slug}`,
            name: orgName,
            kind,
            mission,
            status: "forming",
            created: now,
            parent: parentId,
            children: [],
            accountableAgent: accountableAgent || defaultDid,
            humanOwner: humanOwner || "user:owner",
            members: [],
            capabilities: [],
          };

          await store.orgs.upsert({
            slug,
            frontmatter,
            body: `\n# ${orgName}\n\n${mission}\n`,
            updatedAt: now,
          });

          if (parentId && parent) {
            const parentRecord = await store.orgs.get(parent);
            if (parentRecord) {
              const children = [...(parentRecord.frontmatter.children ?? [])];
              if (!children.includes(`org:${slug}`)) {
                children.push(`org:${slug}`);
                await store.orgs.upsert({
                  ...parentRecord,
                  frontmatter: { ...parentRecord.frontmatter, children },
                  updatedAt: now,
                });
              }
            } else {
              warnings.push(`Could not update parent "${parentId}" children[].`);
            }
          }

          return {
            payload: {
              created: `organizations/${slug}.md`,
              kind,
              status: "forming",
              spawnWarnings: warnings,
            },
          };
        },
        { mutate: true, sections: ["manifest", "orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(JSON.stringify(outcome.payload, null, 2));
    }
  );

  // --- awp_org_list ---
  server.registerTool(
    "awp_org_list",
    {
      title: "List Organizations",
      description: "List organization units with optional status and kind filters.",
      inputSchema: {
        status: z.string().optional().describe("Filter by status"),
        kind: z.string().optional().describe("Filter by kind (org, division, team)"),
      },
    },
    async ({ status, kind }) => {
      const root = getWorkspaceRoot();
      const orgs = await withWorkspaceStore(
        root,
        (store) =>
          store.orgs.list({
            ...(status ? { status: status as OrganizationFrontmatter["status"] } : {}),
            ...(kind ? { kind: kind as OrgKind } : {}),
          }),
        { sections: ["orgs"] }
      );

      return ok(
        JSON.stringify(
          {
            organizations: orgs.map((rec) => {
              const o = rec.frontmatter;
              return {
                id: o.id,
                name: o.name,
                kind: o.kind,
                status: o.status,
                parent: o.parent,
                children: o.children,
                memberCount: o.members?.length ?? 0,
              };
            }),
          },
          null,
          2
        )
      );
    }
  );

  // --- awp_org_show ---
  server.registerTool(
    "awp_org_show",
    {
      title: "Show Organization",
      description: "Show an organization unit with members, effective capabilities, and budget.",
      inputSchema: { slug: z.string().describe("Organization slug") },
    },
    async ({ slug }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return null;
          const allOrgs = await store.orgs.list();
          const tree = buildOrgTree(allOrgs.map((o) => o.frontmatter));
          const orgId = `org:${slug}`;
          return {
            frontmatter: rec.frontmatter,
            body: rec.body.trim(),
            effectiveCapabilities: resolveCapabilities(tree, orgId).effective,
            summary: getOrgSummary(tree, orgId),
          };
        },
        { sections: ["orgs"] }
      );

      if (!outcome) return err(`Organization "${slug}" not found.`);
      return ok(JSON.stringify(outcome, null, 2));
    }
  );

  // --- awp_org_tree ---
  server.registerTool(
    "awp_org_tree",
    {
      title: "Organization Tree",
      description: "Return the org chart as a nested tree, from the root or a given subtree.",
      inputSchema: {
        slug: z.string().optional().describe("Subtree root slug (defaults to the root org)"),
      },
    },
    async ({ slug }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) => store.orgs.list(),
        { sections: ["orgs"] }
      );
      if (records.length === 0) return ok(JSON.stringify({ tree: null }, null, 2));

      const tree = buildOrgTree(records.map((o) => o.frontmatter));
      const startId = slug ? `org:${slug}` : tree.root;
      if (!startId || !tree.byId.has(startId)) {
        return err(slug ? `Organization "${slug}" not found.` : "No root organization found.");
      }

      return ok(JSON.stringify({ tree: toTreeJson(tree, startId) }, null, 2));
    }
  );

  // --- awp_org_update ---
  server.registerTool(
    "awp_org_update",
    {
      title: "Update Organization",
      description: "Update an organization's status, mission, accountable agent, or human owner.",
      inputSchema: {
        slug: z.string().describe("Organization slug"),
        status: z.enum(["forming", "active", "paused", "dissolved"]).optional(),
        mission: z.string().optional(),
        accountableAgent: z.string().optional(),
        humanOwner: z.string().optional(),
      },
    },
    async ({ slug, status, mission, accountableAgent, humanOwner }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return { error: `Organization "${slug}" not found.` };

          const fm = { ...rec.frontmatter };
          const changes: string[] = [];
          if (status) {
            fm.status = status;
            changes.push(`status -> ${status}`);
          }
          if (mission) {
            fm.mission = mission;
            changes.push("mission updated");
          }
          if (accountableAgent) {
            fm.accountableAgent = accountableAgent;
            changes.push("accountableAgent updated");
          }
          if (humanOwner) {
            fm.humanOwner = humanOwner;
            changes.push("humanOwner updated");
          }

          if (changes.length === 0) return { message: "No changes specified." };

          await store.orgs.upsert({
            ...rec,
            frontmatter: fm,
            updatedAt: new Date().toISOString(),
          });
          return { message: `Updated organization "${slug}": ${changes.join(", ")}` };
        },
        { mutate: true, sections: ["orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(outcome.message!);
    }
  );

  // --- awp_org_member_add ---
  server.registerTool(
    "awp_org_member_add",
    {
      title: "Add Organization Member",
      description: "Add a member agent to an organization unit.",
      inputSchema: {
        slug: z.string().describe("Organization slug"),
        did: z.string().describe("Member agent DID"),
        role: z.string().describe("Role within the unit"),
        repSlug: z.string().describe("Reputation profile slug"),
        seat: z.enum(["accountable", "contributor", "tool"]).optional(),
        minReputation: z
          .record(z.string(), z.number())
          .optional()
          .describe("Map of dimension/domain to minimum score"),
      },
    },
    async ({ slug, did, role, repSlug, seat, minReputation }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return { error: `Organization "${slug}" not found.` };

          const members: OrgMember[] = [...(rec.frontmatter.members ?? [])];
          if (members.some((m) => m.did === did)) {
            return { error: `Agent "${did}" is already a member of "${slug}".` };
          }

          const member: OrgMember = { did, role, slug: repSlug };
          if (seat) member.seat = seat;
          if (minReputation && Object.keys(minReputation).length > 0) {
            member.minReputation = minReputation;
          }
          members.push(member);

          await store.orgs.upsert({
            ...rec,
            frontmatter: { ...rec.frontmatter, members },
            updatedAt: new Date().toISOString(),
          });
          return { message: `Added member ${repSlug} (${role}) to organization "${slug}"` };
        },
        { mutate: true, sections: ["orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(outcome.message!);
    }
  );

  // --- awp_org_member_remove ---
  server.registerTool(
    "awp_org_member_remove",
    {
      title: "Remove Organization Member",
      description: "Remove a member agent from an organization unit.",
      inputSchema: {
        slug: z.string().describe("Organization slug"),
        did: z.string().describe("Member agent DID"),
      },
    },
    async ({ slug, did }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return { error: `Organization "${slug}" not found.` };

          const members = rec.frontmatter.members ?? [];
          const filtered = members.filter((m) => m.did !== did);
          if (filtered.length === members.length) {
            return { error: `Agent "${did}" is not a member of "${slug}".` };
          }

          await store.orgs.upsert({
            ...rec,
            frontmatter: { ...rec.frontmatter, members: filtered },
            updatedAt: new Date().toISOString(),
          });
          return { message: `Removed member ${did} from organization "${slug}"` };
        },
        { mutate: true, sections: ["orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(outcome.message!);
    }
  );

  // --- awp_org_capability_grant ---
  server.registerTool(
    "awp_org_capability_grant",
    {
      title: "Grant Organization Capability",
      description:
        "Grant a capability to an organization. Irreversible capabilities MUST require approval.",
      inputSchema: {
        slug: z.string().describe("Organization slug"),
        name: z.string().describe("Capability name (e.g., 'deploy:production')"),
        description: z.string().optional(),
        irreversible: z.boolean().describe("Whether the action cannot be undone"),
        requiresApproval: z.boolean().describe("Whether a human must approve each use"),
        approver: z.string().optional().describe("Approver user ID"),
      },
    },
    async ({ slug, name, description, irreversible, requiresApproval, approver }) => {
      if (irreversible && !requiresApproval) {
        return err(
          `Capability "${name}" is irreversible — requiresApproval must be true. ` +
            `Irreversible actions cannot be granted without human approval.`
        );
      }

      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return { error: `Organization "${slug}" not found.` };

          const capabilities: OrgCapability[] = [...(rec.frontmatter.capabilities ?? [])];
          if (capabilities.some((c) => c.name === name)) {
            return { error: `Capability "${name}" is already granted to "${slug}".` };
          }

          const capability: OrgCapability = { name, irreversible, requiresApproval };
          if (description) capability.description = description;
          if (approver) capability.approver = approver;
          capabilities.push(capability);

          await store.orgs.upsert({
            ...rec,
            frontmatter: { ...rec.frontmatter, capabilities },
            updatedAt: new Date().toISOString(),
          });
          return { message: `Granted capability "${name}" to organization "${slug}"` };
        },
        { mutate: true, sections: ["orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(outcome.message!);
    }
  );

  // --- awp_org_capability_revoke ---
  server.registerTool(
    "awp_org_capability_revoke",
    {
      title: "Revoke Organization Capability",
      description: "Revoke a previously granted capability from an organization.",
      inputSchema: {
        slug: z.string().describe("Organization slug"),
        name: z.string().describe("Capability name to revoke"),
      },
    },
    async ({ slug, name }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return { error: `Organization "${slug}" not found.` };

          const capabilities = rec.frontmatter.capabilities ?? [];
          const remaining = capabilities.filter((c) => c.name !== name);
          if (remaining.length === capabilities.length) {
            return { error: `Capability "${name}" is not granted to "${slug}".` };
          }

          await store.orgs.upsert({
            ...rec,
            frontmatter: { ...rec.frontmatter, capabilities: remaining },
            updatedAt: new Date().toISOString(),
          });
          return { message: `Revoked capability "${name}" from organization "${slug}"` };
        },
        { mutate: true, sections: ["orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(outcome.message!);
    }
  );

  // --- awp_org_capability_resolve ---
  server.registerTool(
    "awp_org_capability_resolve",
    {
      title: "Resolve Organization Capabilities",
      description: "Show the effective capabilities of a unit (own + inherited from ancestors).",
      inputSchema: { slug: z.string().describe("Organization slug") },
    },
    async ({ slug }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) => store.orgs.list(),
        { sections: ["orgs"] }
      );
      const tree = buildOrgTree(records.map((o) => o.frontmatter));
      const orgId = `org:${slug}`;
      if (!tree.byId.has(orgId)) {
        return err(`Organization "${slug}" not found.`);
      }

      const { effective, sources } = resolveCapabilities(tree, orgId);
      return ok(
        JSON.stringify(
          {
            orgId,
            effective: effective.map((cap) => ({
              ...cap,
              source: sources.get(cap.name) ?? orgId,
            })),
          },
          null,
          2
        )
      );
    }
  );

  // --- awp_org_budget_set ---
  server.registerTool(
    "awp_org_budget_set",
    {
      title: "Set Organization Budget",
      description: "Set an organization's budget allocation and/or recorded consumption.",
      inputSchema: {
        slug: z.string().describe("Organization slug"),
        tokens: z.number().optional().describe("Token allocation"),
        toolCalls: z.number().optional().describe("Tool-call allocation"),
        spend: z.number().optional().describe("Spend allocation"),
        consumedTokens: z.number().optional().describe("Recorded token consumption"),
        consumedToolCalls: z.number().optional().describe("Recorded tool-call consumption"),
        consumedSpend: z.number().optional().describe("Recorded spend consumption"),
        currency: z.string().optional(),
        period: z.enum(["one-time", "daily", "monthly"]).optional(),
      },
    },
    async ({
      slug,
      tokens,
      toolCalls,
      spend,
      consumedTokens,
      consumedToolCalls,
      consumedSpend,
      currency,
      period,
    }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return { error: `Organization "${slug}" not found.` };

          const existing = rec.frontmatter.budget;
          const allocation: OrgBudget["allocation"] = {};
          if (tokens !== undefined) allocation.tokens = tokens;
          if (toolCalls !== undefined) allocation.toolCalls = toolCalls;
          if (spend !== undefined) allocation.spend = spend;

          const consumption: OrgBudget["consumption"] = {};
          if (consumedTokens !== undefined) consumption.tokens = consumedTokens;
          if (consumedToolCalls !== undefined) consumption.toolCalls = consumedToolCalls;
          if (consumedSpend !== undefined) consumption.spend = consumedSpend;

          const budget: OrgBudget = {
            currency: currency ?? existing?.currency ?? "tokens",
            allocation:
              Object.keys(allocation).length > 0 ? allocation : (existing?.allocation ?? {}),
            consumption:
              Object.keys(consumption).length > 0 ? consumption : (existing?.consumption ?? {}),
          };
          const resolvedPeriod = period ?? existing?.period;
          if (resolvedPeriod) budget.period = resolvedPeriod;

          await store.orgs.upsert({
            ...rec,
            frontmatter: { ...rec.frontmatter, budget },
            updatedAt: new Date().toISOString(),
          });
          return { payload: { updated: `organizations/${slug}.md`, budget } };
        },
        { mutate: true, sections: ["orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(JSON.stringify(outcome.payload, null, 2));
    }
  );

  // --- awp_org_authority_set ---
  server.registerTool(
    "awp_org_authority_set",
    {
      title: "Set Organization Spawn Authority",
      description: "Set what sub-units and recruitment an organization is authorized to create.",
      inputSchema: {
        slug: z.string().describe("Organization slug"),
        canSpawnKinds: z
          .array(z.enum(["org", "division", "team"]))
          .optional()
          .describe("Kinds this unit may spawn as children"),
        maxChildren: z.number().optional().describe("Cap on direct children"),
        maxDepth: z.number().optional().describe("Maximum absolute tree depth for descendants"),
        canRecruit: z.boolean().optional().describe("Whether the unit may recruit members"),
      },
    },
    async ({ slug, canSpawnKinds, maxChildren, maxDepth, canRecruit }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return { error: `Organization "${slug}" not found.` };

          const existing = rec.frontmatter.spawnAuthority;
          const authority: OrgSpawnAuthority = {
            canSpawnKinds: canSpawnKinds ?? existing?.canSpawnKinds ?? [],
          };
          const mc = maxChildren ?? existing?.maxChildren;
          if (mc !== undefined) authority.maxChildren = mc;
          const md = maxDepth ?? existing?.maxDepth;
          if (md !== undefined) authority.maxDepth = md;
          const cr = canRecruit ?? existing?.canRecruit;
          if (cr !== undefined) authority.canRecruit = cr;

          await store.orgs.upsert({
            ...rec,
            frontmatter: { ...rec.frontmatter, spawnAuthority: authority },
            updatedAt: new Date().toISOString(),
          });
          return {
            payload: { updated: `organizations/${slug}.md`, spawnAuthority: authority },
          };
        },
        { mutate: true, sections: ["orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(JSON.stringify(outcome.payload, null, 2));
    }
  );

  // --- awp_org_escalation_set ---
  server.registerTool(
    "awp_org_escalation_set",
    {
      title: "Set Organization Escalation Config",
      description: "Set an organization's approval / exception routing config.",
      inputSchema: {
        slug: z.string().describe("Organization slug"),
        escalateTo: z.string().optional().describe("Explicit escalation target DID/user ID"),
        confidenceThreshold: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Auto-escalate below this confidence"),
        vetoPower: z.boolean().optional().describe("Whether the human owner can veto"),
        autoEscalateIrreversible: z
          .boolean()
          .optional()
          .describe("Auto-escalate every irreversible action"),
      },
    },
    async ({ slug, escalateTo, confidenceThreshold, vetoPower, autoEscalateIrreversible }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return { error: `Organization "${slug}" not found.` };

          const escalation: OrgEscalation = { ...(rec.frontmatter.escalation ?? {}) };
          if (escalateTo !== undefined) escalation.escalateTo = escalateTo;
          if (confidenceThreshold !== undefined) {
            escalation.confidenceThreshold = confidenceThreshold;
          }
          if (vetoPower !== undefined) escalation.vetoPower = vetoPower;
          if (autoEscalateIrreversible !== undefined) {
            escalation.autoEscalateIrreversible = autoEscalateIrreversible;
          }

          await store.orgs.upsert({
            ...rec,
            frontmatter: { ...rec.frontmatter, escalation },
            updatedAt: new Date().toISOString(),
          });
          return { payload: { updated: `organizations/${slug}.md`, escalation } };
        },
        { mutate: true, sections: ["orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(JSON.stringify(outcome.payload, null, 2));
    }
  );

  // --- awp_org_kpi_set ---
  server.registerTool(
    "awp_org_kpi_set",
    {
      title: "Set Organization KPI",
      description: "Add or update a KPI on an organization unit.",
      inputSchema: {
        slug: z.string().describe("Organization slug"),
        name: z.string().describe("KPI name"),
        target: z.number().describe("Goal value"),
        current: z.number().optional().describe("Latest measured value"),
        unit: z.string().optional().describe("Unit of measure"),
        direction: z.enum(["higher-is-better", "lower-is-better"]).optional(),
      },
    },
    async ({ slug, name, target, current, unit, direction }) => {
      const root = getWorkspaceRoot();
      const outcome = await withWorkspaceStore(
        root,
        async (store) => {
          const rec = await store.orgs.get(slug);
          if (!rec) return { error: `Organization "${slug}" not found.` };

          const kpis = rec.frontmatter.kpis ?? [];
          const kpi: OrgKPI = { name, target };
          if (current !== undefined) kpi.current = current;
          if (unit !== undefined) kpi.unit = unit;
          if (direction !== undefined) kpi.direction = direction;

          const existed = kpis.some((k) => k.name === name);
          await store.orgs.upsert({
            ...rec,
            frontmatter: {
              ...rec.frontmatter,
              kpis: [...kpis.filter((k) => k.name !== name), kpi],
            },
            updatedAt: new Date().toISOString(),
          });
          return {
            message: `${existed ? "Updated" : "Added"} KPI "${name}" on organization "${slug}"`,
          };
        },
        { mutate: true, sections: ["orgs"] }
      );

      if ("error" in outcome && outcome.error) return err(outcome.error);
      return ok(outcome.message!);
    }
  );

  // --- awp_org_budget_report ---
  server.registerTool(
    "awp_org_budget_report",
    {
      title: "Organization Budget Report",
      description: "Report budget allocation vs subtree consumption for a unit and descendants.",
      inputSchema: {
        slug: z.string().optional().describe("Subtree root slug (defaults to the root org)"),
      },
    },
    async ({ slug }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) => store.orgs.list(),
        { sections: ["orgs"] }
      );
      if (records.length === 0) return ok(JSON.stringify({ rollups: [] }, null, 2));

      const tree = buildOrgTree(records.map((o) => o.frontmatter));
      const startId = slug ? `org:${slug}` : tree.root;
      if (!startId || !tree.byId.has(startId)) {
        return err(slug ? `Organization "${slug}" not found.` : "No root organization found.");
      }

      const ids = [startId, ...getDescendants(tree, startId).map((o) => o.id)];
      const rollups = ids.map((id) => rollupBudget(tree, id));
      return ok(JSON.stringify({ rollups }, null, 2));
    }
  );

  // --- awp_org_escalate ---
  server.registerTool(
    "awp_org_escalate",
    {
      title: "Resolve Organization Escalation Path",
      description: "Resolve the escalation path up to the accountable human owner.",
      inputSchema: { slug: z.string().describe("Organization slug") },
    },
    async ({ slug }) => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) => store.orgs.list(),
        { sections: ["orgs"] }
      );
      const tree = buildOrgTree(records.map((o) => o.frontmatter));
      const orgId = `org:${slug}`;
      if (!tree.byId.has(orgId)) {
        return err(`Organization "${slug}" not found.`);
      }

      return ok(
        JSON.stringify(
          {
            orgId,
            path: resolveEscalationPath(tree, orgId),
            approver: resolveApprover(tree, orgId),
          },
          null,
          2
        )
      );
    }
  );

  // --- awp_org_validate ---
  server.registerTool(
    "awp_org_validate",
    {
      title: "Validate Organization Structure",
      description:
        "Check org-chart structural integrity: single root, cycles, reference drift, invariants.",
      inputSchema: {},
    },
    async () => {
      const root = getWorkspaceRoot();
      const records = await withWorkspaceStore(
        root,
        (store) => store.orgs.list(),
        { sections: ["orgs"] }
      );
      const orgs = records.map((o) => o.frontmatter);
      const issues = validateOrgStructure(orgs);
      return ok(
        JSON.stringify(
          {
            unitCount: orgs.length,
            errors: issues.filter((i) => i.severity === "error"),
            warnings: issues.filter((i) => i.severity === "warning"),
          },
          null,
          2
        )
      );
    }
  );
}
