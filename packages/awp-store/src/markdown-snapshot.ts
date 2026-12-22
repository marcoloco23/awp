import { mkdir, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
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
  atomicWriteFile,
  loadJsonFile,
  parseDocument,
  safeWriteJson,
  stringifyDocument,
  UnsafeNameError,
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
  /**
   * Files `importMarkdown` found but could not import because their name (or the id
   * they declare) is not a safe path segment. Always empty for `exportMarkdown`.
   */
  skipped: SkippedFile[];
}

/**
 * A workspace file that `importMarkdown` left out, with the reason.
 */
export interface SkippedFile {
  /** Path relative to the workspace root (or absolute, under a custom societies root) */
  path: string;
  reason: string;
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
 * Build `<dir>/<slug>.md`, refusing any slug that is not a single safe path segment
 * so a stored record can never make a write land outside its folder.
 */
function slugFilePath(dir: string, slug: string, label: string): string {
  assertPathSegment(slug, label);
  return join(dir, `${slug}.md`);
}

/**
 * Directory a society is exported to. A record's `path` is honoured only when it
 * lies inside `societiesDir`; anything else falls back to `<societiesDir>/<id>`,
 * so a stored or planted `path` cannot redirect writes elsewhere.
 */
function societyExportDir(societiesDir: string, id: string, path?: string): string {
  assertPathSegment(id, "society id");
  if (path) {
    const rel = relative(resolve(societiesDir), resolve(path));
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
      return resolve(path);
    }
  }
  return join(societiesDir, id);
}

/**
 * Refuse to create a file or directory whose name differs only by case from one
 * that is already in `dir` (or from another name in the same batch). On a
 * case-insensitive filesystem such a write would silently replace the other file.
 * Names are compared directly, so the result does not depend on the filesystem.
 */
async function assertNoCaseCollision(dir: string, names: string[], label: string): Promise<void> {
  let existing: string[] = [];
  try {
    existing = await readdir(dir);
  } catch {
    // Directory does not exist yet — only the batch can collide with itself
  }
  const exact = new Set(existing);
  const byLower = new Map(existing.map((name) => [name.toLowerCase(), name]));
  for (const name of names) {
    if (exact.has(name)) continue;
    const other = byLower.get(name.toLowerCase());
    if (other !== undefined) {
      throw new Error(
        `Cannot create "${name}" (${label}): "${other}" already exists in ${dir} and differs only by case.`
      );
    }
    exact.add(name);
    byLower.set(name.toLowerCase(), name);
  }
}

/**
 * Check every record file `exportMarkdown` is about to write, before anything is
 * written: each name must be a safe path segment and must not collide by case.
 */
async function assertExportNamesSafe(
  store: SocietyStore,
  targetDir: string,
  sections: ReadonlySet<SnapshotSection>
): Promise<Map<string, string>> {
  /** Project slug -> name of the directory under projects/ its tasks are written to */
  const taskDirs = new Map<string, string>();
  const flat: [SnapshotSection, string, string, () => Promise<{ slug: string }[]>][] = [
    ["orgs", ORGANIZATIONS_DIR, "organization slug", () => store.orgs.list()],
    ["artifacts", ARTIFACTS_DIR, "artifact slug", () => store.artifacts.list({ includeRetracted: true })],
    ["contracts", CONTRACTS_DIR, "contract slug", () => store.contracts.list()],
    ["reputation", REPUTATION_DIR, "reputation slug", () => store.reputation.list()],
    ["projects", PROJECTS_DIR, "project slug", () => store.projects.list()],
    ["swarms", SWARMS_DIR, "swarm slug", () => store.swarms.list()],
  ];
  for (const [section, dir, label, list] of flat) {
    if (!sectionEnabled(sections, section)) continue;
    const slugs = (await list()).map((record) => record.slug);
    slugs.forEach((slug) => assertPathSegment(slug, label));
    await assertNoCaseCollision(
      join(targetDir, dir),
      slugs.map((slug) => `${slug}.md`),
      label
    );
  }

  if (sectionEnabled(sections, "tasks")) {
    const byProject = new Map<string, string[]>();
    for (const task of await store.tasks.list()) {
      assertPathSegment(task.projectSlug, "project slug");
      assertPathSegment(task.taskSlug, "task slug");
      byProject.set(task.projectSlug, [...(byProject.get(task.projectSlug) ?? []), task.taskSlug]);
    }
    // A project's tasks may already live in a directory whose name differs from the
    // project slug only by case (projects/alpha.md + projects/Alpha/). That existing
    // pairing is kept; only a directory that belongs to a different project collides.
    const projectsDir = join(targetDir, PROJECTS_DIR);
    const existingDirs = await listDirNames(projectsDir);
    const knownSlugs = new Set([
      ...byProject.keys(),
      ...(await store.projects.list()).map((project) => project.slug),
    ]);
    for (const projectSlug of byProject.keys()) {
      const paired = pairedName(projectSlug, existingDirs, knownSlugs);
      taskDirs.set(projectSlug, paired ?? projectSlug);
    }
    await assertNoCaseCollision(projectsDir, [...taskDirs.values()], "project slug");
    for (const [projectSlug, taskSlugs] of byProject) {
      await assertNoCaseCollision(
        join(projectsDir, taskDirs.get(projectSlug) ?? projectSlug, "tasks"),
        taskSlugs.map((slug) => `${slug}.md`),
        "task slug"
      );
    }
  }
  return taskDirs;
}

async function listDirNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * Find the one name in `candidates` that differs from `name` only by case and is not
 * claimed by anything in `claimed`. Returns undefined when `name` is itself a
 * candidate, or when there is no such single unclaimed counterpart.
 */
function pairedName(
  name: string,
  candidates: string[],
  claimed: ReadonlySet<string>
): string | undefined {
  if (candidates.includes(name)) return undefined;
  const variants = candidates.filter(
    (candidate) => candidate.toLowerCase() === name.toLowerCase() && !claimed.has(candidate)
  );
  return variants.length === 1 ? variants[0] : undefined;
}

/**
 * Record a file that was left out of an import because of its name. Other failures
 * (unreadable or unparseable files) keep being skipped silently, as before.
 */
function noteSkipped(summary: SnapshotSummary, path: string, err: unknown): void {
  if (err instanceof UnsafeNameError) {
    summary.skipped.push({ path, reason: err.message });
  }
}

/**
 * Load a sidecar metadata file as a null-prototype map, so a record named like an
 * `Object.prototype` member ("__proto__", "constructor") is an ordinary key.
 */
async function loadMetaMap<T>(path: string): Promise<Record<string, T>> {
  return Object.assign(Object.create(null), await loadJsonFile<Record<string, T>>(path));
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
    skipped: [],
  };

  const taskDirs = await assertExportNamesSafe(store, targetDir, sections);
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
    const orgMeta: Record<string, { policy?: Record<string, unknown>; updatedAt: string }> =
      Object.create(null);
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
    > = Object.create(null);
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
    const contractMeta: Record<string, { societyId?: string }> = Object.create(null);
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
    const repMeta: Record<string, { integrity: ReporterIntegrityState }> = Object.create(null);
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
      assertPathSegment(task.projectSlug, "project slug");
      const taskPath = slugFilePath(
        join(targetDir, PROJECTS_DIR, taskDirs.get(task.projectSlug) ?? task.projectSlug, "tasks"),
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
      const socDir = societyExportDir(societiesDir, soc.id, soc.path);
      await safeWriteJson(join(socDir, "society.json"), soc);
      summary.societies += 1;
    }
  }
  if (sectionEnabled(sections, "experiments")) {
    const societiesById = new Map((await store.societies.list()).map((s) => [s.id, s]));
    const experiments = await store.experiments.list();
    for (const exp of experiments) {
      assertPathSegment(exp.experimentId, "experiment id");
      const soc = societiesById.get(exp.societyId);
      const socDir = societyExportDir(societiesDir, exp.societyId, soc?.path);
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
    skipped: [],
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
      } catch (err) {
        // Skip unparseable memory file; an unsafe name is reported, not hidden
        noteSkipped(summary, `${MEMORY_DIR}/${file}`, err);
      }
    }
  }

  // Organizations
  if (sectionEnabled(sections, "orgs")) {
    const orgMeta = await loadMetaMap<{ policy?: Record<string, unknown>; updatedAt?: string }>(
      join(metaDir, "org-meta.json")
    );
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
      } catch (err) {
        // Skip unparseable org file; an unsafe name is reported, not hidden
        noteSkipped(summary, `${ORGANIZATIONS_DIR}/${file}`, err);
      }
    }
  }

  // Artifacts
  if (sectionEnabled(sections, "artifacts")) {
    const artMeta = await loadMetaMap<
      Pick<
        ArtifactRecord,
        "scope" | "channel" | "ttlExpiresAt" | "retracted" | "retractedReason" | "envelope"
      >
    >(join(metaDir, "artifact-meta.json"));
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
      } catch (err) {
        // Skip unparseable artifact file; an unsafe name is reported, not hidden
        noteSkipped(summary, `${ARTIFACTS_DIR}/${file}`, err);
      }
    }
  }

  // Contracts
  if (sectionEnabled(sections, "contracts")) {
    const contractMeta = await loadMetaMap<{ societyId?: string }>(
      join(metaDir, "contract-meta.json")
    );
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
      } catch (err) {
        // Skip unparseable contract file; an unsafe name is reported, not hidden
        noteSkipped(summary, `${CONTRACTS_DIR}/${file}`, err);
      }
    }
  }

  // Reputation profiles
  if (sectionEnabled(sections, "reputation")) {
    const repMeta = await loadMetaMap<{ integrity?: ReporterIntegrityState }>(
      join(metaDir, "reputation-meta.json")
    );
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
      } catch (err) {
        // Skip unparseable reputation profile; an unsafe name is reported, not hidden
        noteSkipped(summary, `${REPUTATION_DIR}/${file}`, err);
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
      } catch (err) {
        // Skip unparseable project; an unsafe name is reported, not hidden
        noteSkipped(summary, `${PROJECTS_DIR}/${file}`, err);
      }
    }

    if (sectionEnabled(sections, "tasks")) {
      // Task directories are discovered from the directory listing (also when the parent
      // project file is missing). A directory that differs only by case from a project
      // file's slug (projects/alpha.md + projects/Alpha/) belongs to that project, so
      // its tasks are imported once, under the project's slug.
      const taskDirNames = await listDirNames(projDir);
      const dirNameSet = new Set(taskDirNames);
      const fileSlugs = [...projectSlugs];

      for (const dirName of taskDirNames) {
        const projectSlug = projectSlugs.has(dirName)
          ? dirName
          : (pairedName(dirName, fileSlugs, dirNameSet) ?? dirName);
        const taskDir = join(projDir, dirName, "tasks");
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
          } catch (err) {
            // Skip unparseable task; an unsafe name is reported, not hidden
            noteSkipped(summary, `${PROJECTS_DIR}/${dirName}/tasks/${file}`, err);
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
      } catch (err) {
        // Skip unparseable swarm; an unsafe name is reported, not hidden
        noteSkipped(summary, `${SWARMS_DIR}/${file}`, err);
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

        const relSocDir = options?.societiesRoot ? socDir : `societies/${entry.name}`;

        if (sectionEnabled(sections, "societies")) {
          const config = await loadJsonFile<SocietyRecord>(join(socDir, "society.json"));
          if (config) {
            try {
              await store.societies.upsert(config);
              summary.societies += 1;
            } catch (err) {
              // One bad society must not hide the ones after it, whatever went wrong
              summary.skipped.push({
                path: `${relSocDir}/society.json`,
                reason: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }

        if (sectionEnabled(sections, "experiments")) {
          const metricsDir = join(socDir, "metrics");
          let metricFiles: string[] = [];
          try {
            metricFiles = (await readdir(metricsDir)).filter((f) => f.endsWith(".json")).sort();
          } catch {
            // No metrics dir
          }
          for (const mf of metricFiles) {
            const expData = await loadJsonFile<Record<string, unknown>>(join(metricsDir, mf));
            if (!expData || typeof expData.experimentId !== "string") continue;
            const record: ExperimentRecord = {
              experimentId: expData.experimentId,
              societyId: typeof expData.societyId === "string" ? expData.societyId : entry.name,
              manifestoId:
                typeof expData.manifestoId === "string" ? expData.manifestoId : "unknown",
              startedAt: typeof expData.startedAt === "string" ? expData.startedAt : nowIso,
              endedAt: typeof expData.endedAt === "string" ? expData.endedAt : nowIso,
              totalCycles: typeof expData.totalCycles === "number" ? expData.totalCycles : 0,
              data: expData,
            };
            try {
              await store.experiments.upsert(record);
              summary.experiments += 1;
            } catch (err) {
              // One bad metrics file must not hide the ones after it, whatever went wrong
              summary.skipped.push({
                path: `${relSocDir}/metrics/${mf}`,
                reason: err instanceof Error ? err.message : String(err),
              });
            }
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
