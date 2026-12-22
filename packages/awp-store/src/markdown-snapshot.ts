import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ALL_WORKSPACE_FILES,
  ARTIFACTS_DIR,
  CONTRACTS_DIR,
  MANIFEST_PATH,
  MEMORY_DIR,
  ORGANIZATIONS_DIR,
  PROJECTS_DIR,
  REPUTATION_DIR,
  SWARMS_DIR,
} from "@agent-workspace/core";
import type {
  ArtifactFrontmatter,
  OrganizationFrontmatter,
  ProjectFrontmatter,
  ReputationProfileFrontmatter,
  SwarmFrontmatter,
  TaskFrontmatter,
  WorkspaceManifest,
} from "@agent-workspace/core";
import {
  assertPathSegment,
  assertRelativeKey,
  assertSlug,
  atomicWriteFile,
  loadJsonFile,
  parseDocument,
  safeWriteJson,
  stringifyDocument,
} from "@agent-workspace/utils";
import { verifyEventChain } from "./event-hash.js";
import type {
  AgentRecord,
  ApprovalRecord,
  ArtifactRecord,
  BallotRecord,
  ContractFrontmatterRecord,
  ContractRecord,
  EventRecord,
  ExperimentRecord,
  MessageRecord,
  OrgRecord,
  ProjectRecord,
  ProposalRecord,
  ReporterIntegrityState,
  ReputationRecord,
  SocietyRecord,
  SocietyStore,
  SwarmRecord,
  TaskRecord,
  WorkspaceDocRecord,
} from "./types.js";

/**
 * Named entity sections supported by selective snapshot import/export.
 */
export type SnapshotSection =
  | "manifest"
  | "documents"
  | "memory"
  | "orgs"
  | "agents"
  | "artifacts"
  | "messages"
  | "contracts"
  | "reputation"
  | "proposals"
  | "ballots"
  | "approvals"
  | "projects"
  | "tasks"
  | "swarms"
  | "societies"
  | "experiments"
  | "events";

const ALL_SECTIONS: ReadonlySet<SnapshotSection> = new Set<SnapshotSection>([
  "manifest",
  "documents",
  "memory",
  "orgs",
  "agents",
  "artifacts",
  "messages",
  "contracts",
  "reputation",
  "proposals",
  "ballots",
  "approvals",
  "projects",
  "tasks",
  "swarms",
  "societies",
  "experiments",
  "events",
]);

/**
 * Options for `exportMarkdown` and `importMarkdown`.
 */
export interface MarkdownSnapshotOptions {
  /** Optional subset of sections to include (defaults to all sections) */
  sections?: SnapshotSection[];
  /** Custom societies root directory (defaults to `<workspaceRoot>/societies`) */
  societiesRoot?: string;
}

/**
 * Summary counts returned by `exportMarkdown` and `importMarkdown`.
 */
export interface SnapshotSummary {
  manifest: boolean;
  documents: number;
  orgs: number;
  agents: number;
  artifacts: number;
  messages: number;
  contracts: number;
  reputation: number;
  proposals: number;
  ballots: number;
  approvals: number;
  projects: number;
  tasks: number;
  swarms: number;
  societies: number;
  experiments: number;
  events: number;
}

const STORE_META_DIR = ".awp/store";

function sectionEnabled(sections: ReadonlySet<SnapshotSection>, name: SnapshotSection): boolean {
  return sections.has(name);
}

async function listMdFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir);
    return entries.filter((f) => f.endsWith(".md")).sort();
  } catch {
    return [];
  }
}

/**
 * Build `<dir>/<slug>.md`, refusing any slug that is not a plain schema slug so a
 * stored record can never make a write land outside its folder.
 */
function slugFilePath(dir: string, slug: string, label: string): string {
  assertSlug(slug, label);
  return join(dir, `${slug}.md`);
}

function resolveSections(options?: MarkdownSnapshotOptions): ReadonlySet<SnapshotSection> {
  if (!options?.sections || options.sections.length === 0) {
    return ALL_SECTIONS;
  }
  return new Set(options.sections);
}

/**
 * Export state from a `SocietyStore` into canonical AWP Markdown+YAML frontmatter
 * workspace directories for Git review, human inspection, and backward compatibility.
 *
 * Uses `atomicWriteFile` for every file write.
 */
export async function exportMarkdown(
  store: SocietyStore,
  targetDir: string,
  options?: MarkdownSnapshotOptions
): Promise<SnapshotSummary> {
  const sections = resolveSections(options);
  const societiesDir = options?.societiesRoot ?? join(targetDir, "societies");
  const metaDir = join(targetDir, STORE_META_DIR);
  const summary: SnapshotSummary = {
    manifest: false,
    documents: 0,
    orgs: 0,
    agents: 0,
    artifacts: 0,
    messages: 0,
    contracts: 0,
    reputation: 0,
    proposals: 0,
    ballots: 0,
    approvals: 0,
    projects: 0,
    tasks: 0,
    swarms: 0,
    societies: 0,
    experiments: 0,
    events: 0,
  };

  await mkdir(targetDir, { recursive: true });

  // Manifest
  if (sectionEnabled(sections, "manifest")) {
    const manifest = await store.getManifest();
    if (manifest) {
      await safeWriteJson(join(targetDir, MANIFEST_PATH), manifest);
      summary.manifest = true;
    }
  }

  // Workspace root documents & daily memory logs
  if (sectionEnabled(sections, "documents") || sectionEnabled(sections, "memory")) {
    const docs = await store.documents.list();
    for (const doc of docs) {
      const isMemory = doc.key.startsWith(`${MEMORY_DIR}/`);
      if (isMemory && !sectionEnabled(sections, "memory")) continue;
      if (!isMemory && !sectionEnabled(sections, "documents")) continue;
      assertRelativeKey(doc.key, "document key");
      const outPath = join(targetDir, doc.key);
      await atomicWriteFile(outPath, stringifyDocument(doc.body, doc.frontmatter));
      summary.documents += 1;
    }
  }

  // Organizations (OGP)
  if (sectionEnabled(sections, "orgs")) {
    const orgs = await store.orgs.list();
    const orgMeta: Record<string, { policy?: Record<string, unknown>; updatedAt: string }> = {};
    for (const org of orgs) {
      const outPath = slugFilePath(join(targetDir, ORGANIZATIONS_DIR), org.slug, "organization slug");
      await atomicWriteFile(
        outPath,
        stringifyDocument(org.body, org.frontmatter as unknown as Record<string, unknown>)
      );
      if (org.policy) {
        orgMeta[org.slug] = { policy: org.policy, updatedAt: org.updatedAt };
      }
      summary.orgs += 1;
    }
    if (Object.keys(orgMeta).length > 0) {
      await safeWriteJson(join(metaDir, "org-meta.json"), orgMeta);
    }
  }

  // Artifacts (SMP + provenance blackboard metadata)
  if (sectionEnabled(sections, "artifacts")) {
    const artifacts = await store.artifacts.list({ includeRetracted: true });
    const artifactMeta: Record<
      string,
      Pick<
        ArtifactRecord,
        "scope" | "channel" | "ttlExpiresAt" | "retracted" | "retractedReason" | "envelope"
      >
    > = {};
    for (const art of artifacts) {
      const outPath = slugFilePath(join(targetDir, ARTIFACTS_DIR), art.slug, "artifact slug");
      await atomicWriteFile(
        outPath,
        stringifyDocument(art.body, art.frontmatter as unknown as Record<string, unknown>)
      );
      if (
        art.scope !== undefined ||
        art.channel !== undefined ||
        art.ttlExpiresAt !== undefined ||
        art.retracted !== undefined ||
        art.retractedReason !== undefined ||
        art.envelope !== undefined
      ) {
        artifactMeta[art.slug] = {
          ...(art.scope !== undefined ? { scope: art.scope } : {}),
          ...(art.channel !== undefined ? { channel: art.channel } : {}),
          ...(art.ttlExpiresAt !== undefined ? { ttlExpiresAt: art.ttlExpiresAt } : {}),
          ...(art.retracted !== undefined ? { retracted: art.retracted } : {}),
          ...(art.retractedReason !== undefined ? { retractedReason: art.retractedReason } : {}),
          ...(art.envelope !== undefined ? { envelope: art.envelope } : {}),
        };
      }
      summary.artifacts += 1;
    }
    if (Object.keys(artifactMeta).length > 0) {
      await safeWriteJson(join(metaDir, "artifact-meta.json"), artifactMeta);
    }
  }

  // Contracts (RDP)
  if (sectionEnabled(sections, "contracts")) {
    const contracts = await store.contracts.list();
    const contractMeta: Record<string, { societyId?: string }> = {};
    for (const contract of contracts) {
      const outPath = slugFilePath(join(targetDir, CONTRACTS_DIR), contract.slug, "contract slug");
      await atomicWriteFile(
        outPath,
        stringifyDocument(contract.body, contract.frontmatter as unknown as Record<string, unknown>)
      );
      if (contract.societyId) {
        contractMeta[contract.slug] = { societyId: contract.societyId };
      }
      summary.contracts += 1;
    }
    if (Object.keys(contractMeta).length > 0) {
      await safeWriteJson(join(metaDir, "contract-meta.json"), contractMeta);
    }
  }

  // Reputation profiles (RDP + optional Track B integrity)
  if (sectionEnabled(sections, "reputation")) {
    const profiles = await store.reputation.list();
    const repMeta: Record<string, { integrity: ReporterIntegrityState }> = {};
    for (const profile of profiles) {
      const outPath = slugFilePath(join(targetDir, REPUTATION_DIR), profile.slug, "reputation slug");
      await atomicWriteFile(
        outPath,
        stringifyDocument(profile.body, profile.frontmatter as unknown as Record<string, unknown>)
      );
      const integrity =
        profile.reporterIntegrity ?? profile.integrity ?? profile.frontmatter.reporterIntegrity;
      if (integrity) {
        repMeta[profile.slug] = { integrity };
      }
      summary.reputation += 1;
    }
    if (Object.keys(repMeta).length > 0) {
      await safeWriteJson(join(metaDir, "reputation-meta.json"), repMeta);
    }
  }

  // Projects (CDP)
  if (sectionEnabled(sections, "projects")) {
    const projects = await store.projects.list();
    for (const project of projects) {
      const outPath = slugFilePath(join(targetDir, PROJECTS_DIR), project.slug, "project slug");
      await atomicWriteFile(
        outPath,
        stringifyDocument(project.body, project.frontmatter as unknown as Record<string, unknown>)
      );
      summary.projects += 1;
    }
  }

  // Tasks (CDP)
  if (sectionEnabled(sections, "tasks")) {
    const tasks = await store.tasks.list();
    for (const task of tasks) {
      assertSlug(task.projectSlug, "project slug");
      const taskPath = slugFilePath(
        join(targetDir, PROJECTS_DIR, task.projectSlug, "tasks"),
        task.taskSlug,
        "task slug"
      );
      await atomicWriteFile(
        taskPath,
        stringifyDocument(task.body, task.frontmatter as unknown as Record<string, unknown>)
      );
      summary.tasks += 1;
    }
  }

  // Swarms (CDP)
  if (sectionEnabled(sections, "swarms")) {
    const swarms = await store.swarms.list();
    for (const swarm of swarms) {
      const outPath = slugFilePath(join(targetDir, SWARMS_DIR), swarm.slug, "swarm slug");
      await atomicWriteFile(
        outPath,
        stringifyDocument(swarm.body, swarm.frontmatter as unknown as Record<string, unknown>)
      );
      summary.swarms += 1;
    }
  }

  // Societies & Experiments
  if (sectionEnabled(sections, "societies")) {
    const societies = await store.societies.list();
    for (const soc of societies) {
      assertPathSegment(soc.id, "society id");
      const socDir = soc.path ?? join(societiesDir, soc.id);
      await safeWriteJson(join(socDir, "society.json"), soc);
      summary.societies += 1;
    }
  }
  if (sectionEnabled(sections, "experiments")) {
    const societiesById = new Map((await store.societies.list()).map((s) => [s.id, s]));
    const experiments = await store.experiments.list();
    for (const exp of experiments) {
      assertPathSegment(exp.societyId, "society id");
      assertPathSegment(exp.experimentId, "experiment id");
      const soc = societiesById.get(exp.societyId);
      const socDir = soc?.path ?? join(societiesDir, exp.societyId);
      const metricsPath = join(socDir, "metrics", `${exp.experimentId}.json`);
      await safeWriteJson(metricsPath, exp.data);
      summary.experiments += 1;
    }
  }

  // Extended governance entities (agents, messages, proposals, ballots, approvals, events)
  if (sectionEnabled(sections, "agents")) {
    const agents = await store.agents.list();
    if (agents.length > 0) {
      await safeWriteJson(join(metaDir, "agents.json"), agents);
      summary.agents = agents.length;
    }
  }

  if (sectionEnabled(sections, "messages")) {
    const messages = await store.messages.list();
    if (messages.length > 0) {
      await safeWriteJson(join(metaDir, "messages.json"), messages);
      summary.messages = messages.length;
    }
  }

  if (sectionEnabled(sections, "proposals")) {
    const proposals = await store.proposals.list();
    if (proposals.length > 0) {
      await safeWriteJson(join(metaDir, "proposals.json"), proposals);
      summary.proposals = proposals.length;
    }
  }

  if (sectionEnabled(sections, "ballots")) {
    const proposals = await store.proposals.list();
    const allBallots: BallotRecord[] = [];
    for (const p of proposals) {
      const list = await store.ballots.listByProposal(p.id);
      allBallots.push(...list);
    }
    if (allBallots.length > 0) {
      await safeWriteJson(join(metaDir, "ballots.json"), allBallots);
      summary.ballots = allBallots.length;
    }
  }

  if (sectionEnabled(sections, "approvals")) {
    const approvals = await store.approvals.list();
    if (approvals.length > 0) {
      await safeWriteJson(join(metaDir, "approvals.json"), approvals);
      summary.approvals = approvals.length;
    }
  }

  if (sectionEnabled(sections, "events")) {
    const events = await store.events.list();
    if (events.length > 0) {
      const jsonl = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
      await atomicWriteFile(join(metaDir, "events.jsonl"), jsonl);
      summary.events = events.length;
    }
  }

  return summary;
}

/**
 * Import a canonical AWP Markdown+YAML frontmatter workspace directory into a
 * `SocietyStore`, preserving all entities and verifying hash-chained event logs.
 */
export async function importMarkdown(
  sourceDir: string,
  store: SocietyStore,
  options?: MarkdownSnapshotOptions
): Promise<SnapshotSummary> {
  const sections = resolveSections(options);
  const societiesDir = options?.societiesRoot ?? join(sourceDir, "societies");
  const metaDir = join(sourceDir, STORE_META_DIR);
  const nowIso = new Date().toISOString();

  const summary: SnapshotSummary = {
    manifest: false,
    documents: 0,
    orgs: 0,
    agents: 0,
    artifacts: 0,
    messages: 0,
    contracts: 0,
    reputation: 0,
    proposals: 0,
    ballots: 0,
    approvals: 0,
    projects: 0,
    tasks: 0,
    swarms: 0,
    societies: 0,
    experiments: 0,
    events: 0,
  };

  // Manifest
  if (sectionEnabled(sections, "manifest")) {
    const manifest = await loadJsonFile<WorkspaceManifest>(join(sourceDir, MANIFEST_PATH));
    if (manifest) {
      await store.setManifest(manifest);
      summary.manifest = true;
    }
  }

  // Root workspace documents (IDENTITY.md, SOUL.md, USER.md, AGENTS.md, TOOLS.md, HEARTBEAT.md, MEMORY.md)
  if (sectionEnabled(sections, "documents")) {
    for (const filename of ALL_WORKSPACE_FILES) {
      try {
        const raw = await readFile(join(sourceDir, filename), "utf-8");
        const { data, content } = parseDocument(raw);
        const doc: WorkspaceDocRecord = {
          key: filename,
          docType: typeof data.type === "string" ? data.type : "document",
          frontmatter: data,
          body: content,
          updatedAt: typeof data.lastModified === "string" ? data.lastModified : nowIso,
        };
        await store.documents.upsert(doc);
        summary.documents += 1;
      } catch {
        // Optional or missing file
      }
    }
  }

  // Daily memory logs (memory/*.md)
  if (sectionEnabled(sections, "memory")) {
    const memDir = join(sourceDir, MEMORY_DIR);
    for (const file of await listMdFiles(memDir)) {
      try {
        const raw = await readFile(join(memDir, file), "utf-8");
        const { data, content } = parseDocument(raw);
        const doc: WorkspaceDocRecord = {
          key: `${MEMORY_DIR}/${file}`,
          docType: typeof data.type === "string" ? data.type : "memory-daily",
          frontmatter: data,
          body: content,
          updatedAt: typeof data.lastModified === "string" ? data.lastModified : nowIso,
        };
        await store.documents.upsert(doc);
        summary.documents += 1;
      } catch {
        // Skip unparseable memory file
      }
    }
  }

  // Organizations
  if (sectionEnabled(sections, "orgs")) {
    const orgMeta =
      (await loadJsonFile<Record<string, { policy?: Record<string, unknown>; updatedAt?: string }>>(
        join(metaDir, "org-meta.json")
      )) ?? {};
    const orgsDir = join(sourceDir, ORGANIZATIONS_DIR);
    for (const file of await listMdFiles(orgsDir)) {
      try {
        const raw = await readFile(join(orgsDir, file), "utf-8");
        const { data, content } = parseDocument(raw);
        if (data.type !== "organization") continue;
        const slug = file.replace(/\.md$/, "");
        const fm = data as unknown as OrganizationFrontmatter;
        const record: OrgRecord = {
          slug,
          frontmatter: fm,
          body: content,
          ...(orgMeta[slug]?.policy ? { policy: orgMeta[slug].policy } : {}),
          updatedAt: orgMeta[slug]?.updatedAt ?? fm.lastModified ?? fm.created ?? nowIso,
        };
        await store.orgs.upsert(record);
        summary.orgs += 1;
      } catch {
        // Skip unparseable org file
      }
    }
  }

  // Artifacts
  if (sectionEnabled(sections, "artifacts")) {
    const artMeta =
      (await loadJsonFile<
        Record<
          string,
          Pick<
            ArtifactRecord,
            "scope" | "channel" | "ttlExpiresAt" | "retracted" | "retractedReason" | "envelope"
          >
        >
      >(join(metaDir, "artifact-meta.json"))) ?? {};
    const artDir = join(sourceDir, ARTIFACTS_DIR);
    for (const file of await listMdFiles(artDir)) {
      try {
        const raw = await readFile(join(artDir, file), "utf-8");
        const { data, content } = parseDocument(raw);
        if (data.type !== "knowledge-artifact") continue;
        const slug = file.replace(/\.md$/, "");
        const fm = data as unknown as ArtifactFrontmatter;
        const meta = artMeta[slug] ?? {};
        const record: ArtifactRecord = {
          slug,
          frontmatter: fm,
          body: content,
          ...(meta.scope !== undefined ? { scope: meta.scope } : {}),
          ...(meta.channel !== undefined ? { channel: meta.channel } : {}),
          ...(meta.ttlExpiresAt !== undefined ? { ttlExpiresAt: meta.ttlExpiresAt } : {}),
          ...(meta.retracted !== undefined ? { retracted: meta.retracted } : {}),
          ...(meta.retractedReason !== undefined ? { retractedReason: meta.retractedReason } : {}),
          ...(meta.envelope !== undefined ? { envelope: meta.envelope } : {}),
          updatedAt: fm.lastModified ?? fm.created ?? nowIso,
        };
        await store.artifacts.upsert(record);
        summary.artifacts += 1;
      } catch {
        // Skip unparseable artifact file
      }
    }
  }

  // Contracts
  if (sectionEnabled(sections, "contracts")) {
    const contractMeta =
      (await loadJsonFile<Record<string, { societyId?: string }>>(
        join(metaDir, "contract-meta.json")
      )) ?? {};
    const conDir = join(sourceDir, CONTRACTS_DIR);
    for (const file of await listMdFiles(conDir)) {
      try {
        const raw = await readFile(join(conDir, file), "utf-8");
        const { data, content } = parseDocument(raw);
        if (data.type !== "delegation-contract") continue;
        const slug = file.replace(/\.md$/, "");
        const fm = data as unknown as ContractFrontmatterRecord;
        const record: ContractRecord = {
          slug,
          frontmatter: fm,
          body: content,
          ...(contractMeta[slug]?.societyId ? { societyId: contractMeta[slug].societyId } : {}),
          updatedAt: fm.lastModified ?? fm.created ?? nowIso,
        };
        await store.contracts.upsert(record);
        summary.contracts += 1;
      } catch {
        // Skip unparseable contract file
      }
    }
  }

  // Reputation profiles
  if (sectionEnabled(sections, "reputation")) {
    const repMeta =
      (await loadJsonFile<Record<string, { integrity?: ReporterIntegrityState }>>(
        join(metaDir, "reputation-meta.json")
      )) ?? {};
    const repDir = join(sourceDir, REPUTATION_DIR);
    for (const file of await listMdFiles(repDir)) {
      try {
        const raw = await readFile(join(repDir, file), "utf-8");
        const { data, content } = parseDocument(raw);
        if (data.type !== "reputation-profile") continue;
        const slug = file.replace(/\.md$/, "");
        const fm = data as unknown as ReputationProfileFrontmatter;
        const resolvedIntegrity = repMeta[slug]?.integrity ?? fm.reporterIntegrity;
        const record: ReputationRecord = {
          slug,
          frontmatter: fm,
          body: content,
          ...(resolvedIntegrity
            ? { integrity: resolvedIntegrity, reporterIntegrity: resolvedIntegrity }
            : {}),
          updatedAt: fm.lastUpdated ?? fm.lastModified ?? nowIso,
        };
        await store.reputation.upsert(record);
        summary.reputation += 1;
      } catch {
        // Skip unparseable reputation profile
      }
    }
  }

  // Projects & Tasks
  if (sectionEnabled(sections, "projects") || sectionEnabled(sections, "tasks")) {
    const projDir = join(sourceDir, PROJECTS_DIR);
    const projectSlugs = new Set<string>();

    for (const file of await listMdFiles(projDir)) {
      try {
        const raw = await readFile(join(projDir, file), "utf-8");
        const { data, content } = parseDocument(raw);
        if (data.type !== "project") continue;
        const slug = file.replace(/\.md$/, "");
        projectSlugs.add(slug);
        if (sectionEnabled(sections, "projects")) {
          const fm = data as unknown as ProjectFrontmatter;
          const record: ProjectRecord = {
            slug,
            frontmatter: fm,
            body: content,
            updatedAt: fm.lastModified ?? fm.created ?? nowIso,
          };
          await store.projects.upsert(record);
          summary.projects += 1;
        }
      } catch {
        // Skip unparseable project
      }
    }

    if (sectionEnabled(sections, "tasks")) {
      // Also discover task directories even if parent project file wasn't listed
      try {
        const dirEntries = await readdir(projDir, { withFileTypes: true });
        for (const entry of dirEntries) {
          if (entry.isDirectory()) projectSlugs.add(entry.name);
        }
      } catch {
        // No projects dir
      }

      for (const projectSlug of projectSlugs) {
        const taskDir = join(projDir, projectSlug, "tasks");
        for (const file of await listMdFiles(taskDir)) {
          try {
            const raw = await readFile(join(taskDir, file), "utf-8");
            const { data, content } = parseDocument(raw);
            if (data.type !== "task") continue;
            const taskSlug = file.replace(/\.md$/, "");
            const fm = data as unknown as TaskFrontmatter;
            const record: TaskRecord = {
              projectSlug,
              taskSlug,
              frontmatter: fm,
              body: content,
              updatedAt: fm.lastModified ?? fm.created ?? nowIso,
            };
            await store.tasks.upsert(record);
            summary.tasks += 1;
          } catch {
            // Skip unparseable task
          }
        }
      }
    }
  }

  // Swarms
  if (sectionEnabled(sections, "swarms")) {
    const swarmsDir = join(sourceDir, SWARMS_DIR);
    for (const file of await listMdFiles(swarmsDir)) {
      try {
        const raw = await readFile(join(swarmsDir, file), "utf-8");
        const { data, content } = parseDocument(raw);
        if (data.type !== "swarm") continue;
        const slug = file.replace(/\.md$/, "");
        const fm = data as unknown as SwarmFrontmatter;
        const record: SwarmRecord = {
          slug,
          frontmatter: fm,
          body: content,
          updatedAt: fm.lastModified ?? fm.created ?? nowIso,
        };
        await store.swarms.upsert(record);
        summary.swarms += 1;
      } catch {
        // Skip unparseable swarm
      }
    }
  }

  // Societies & Experiments
  if (sectionEnabled(sections, "societies") || sectionEnabled(sections, "experiments")) {
    try {
      const entries = await readdir(societiesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const socDir = join(societiesDir, entry.name);

        if (sectionEnabled(sections, "societies")) {
          const config = await loadJsonFile<SocietyRecord>(join(socDir, "society.json"));
          if (config) {
            await store.societies.upsert(config);
            summary.societies += 1;
          }
        }

        if (sectionEnabled(sections, "experiments")) {
          const metricsDir = join(socDir, "metrics");
          try {
            const metricFiles = (await readdir(metricsDir)).filter((f) => f.endsWith(".json")).sort();
            for (const mf of metricFiles) {
              const expData = await loadJsonFile<Record<string, unknown>>(join(metricsDir, mf));
              if (!expData || typeof expData.experimentId !== "string") continue;
              const record: ExperimentRecord = {
                experimentId: expData.experimentId,
                societyId:
                  typeof expData.societyId === "string" ? expData.societyId : entry.name,
                manifestoId:
                  typeof expData.manifestoId === "string" ? expData.manifestoId : "unknown",
                startedAt:
                  typeof expData.startedAt === "string" ? expData.startedAt : nowIso,
                endedAt: typeof expData.endedAt === "string" ? expData.endedAt : nowIso,
                totalCycles: typeof expData.totalCycles === "number" ? expData.totalCycles : 0,
                data: expData,
              };
              await store.experiments.upsert(record);
              summary.experiments += 1;
            }
          } catch {
            // No metrics dir
          }
        }
      }
    } catch {
      // No societies directory
    }
  }

  // Extended governance entities
  if (sectionEnabled(sections, "agents")) {
    const agents = await loadJsonFile<AgentRecord[]>(join(metaDir, "agents.json"));
    if (Array.isArray(agents)) {
      for (const agent of agents) {
        await store.agents.upsert(agent);
        summary.agents += 1;
      }
    }
  }

  if (sectionEnabled(sections, "messages")) {
    const messages = await loadJsonFile<MessageRecord[]>(join(metaDir, "messages.json"));
    if (Array.isArray(messages)) {
      for (const msg of messages) {
        await store.messages.append(msg);
        summary.messages += 1;
      }
    }
  }

  if (sectionEnabled(sections, "proposals")) {
    const proposals = await loadJsonFile<ProposalRecord[]>(join(metaDir, "proposals.json"));
    if (Array.isArray(proposals)) {
      for (const prop of proposals) {
        await store.proposals.upsert(prop);
        summary.proposals += 1;
      }
    }
  }

  if (sectionEnabled(sections, "ballots")) {
    const ballots = await loadJsonFile<BallotRecord[]>(join(metaDir, "ballots.json"));
    if (Array.isArray(ballots)) {
      for (const ballot of ballots) {
        await store.ballots.cast(ballot);
        summary.ballots += 1;
      }
    }
  }

  if (sectionEnabled(sections, "approvals")) {
    const approvals = await loadJsonFile<ApprovalRecord[]>(join(metaDir, "approvals.json"));
    if (Array.isArray(approvals)) {
      for (const approval of approvals) {
        await store.approvals.create(approval);
        summary.approvals += 1;
      }
    }
  }

  if (sectionEnabled(sections, "events")) {
    try {
      const raw = await readFile(join(metaDir, "events.jsonl"), "utf-8");
      const lines = raw
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const parsedEvents = lines.map((line) => JSON.parse(line) as EventRecord);
      if (parsedEvents.length > 0) {
        const verification = verifyEventChain(parsedEvents);
        if (!verification.valid) {
          throw new Error(
            `EventLog integrity check failed during Markdown import: ${verification.reason}`
          );
        }
        const appended = await store.events.appendBatch(
          parsedEvents.map((e) => ({
            type: e.type,
            actorDid: e.actorDid,
            payload: e.payload,
            timestamp: e.timestamp,
          }))
        );
        summary.events = appended.length;
      }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
    }
  }

  return summary;
}

/**
 * Convenience class wrapper for lossless Markdown snapshot export/import.
 */
export class MarkdownSnapshotIO {
  /**
   * Export a `SocietyStore` to a canonical AWP Markdown+YAML workspace directory.
   */
  async exportMarkdown(
    store: SocietyStore,
    targetDir: string,
    options?: MarkdownSnapshotOptions
  ): Promise<SnapshotSummary> {
    return exportMarkdown(store, targetDir, options);
  }

  /**
   * Import a canonical AWP Markdown+YAML workspace directory into a `SocietyStore`.
   */
  async importMarkdown(
    sourceDir: string,
    store: SocietyStore,
    options?: MarkdownSnapshotOptions
  ): Promise<SnapshotSummary> {
    return importMarkdown(sourceDir, store, options);
  }
}
