import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import * as nodePath from "node:path";
import { dirname, isAbsolute, join, relative, resolve, sep, type PlatformPath } from "node:path";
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
  hasFrontmatter,
  loadJsonFile,
  parseDocument,
  readWorkspaceText,
  safeWriteJson,
  stringifyDocument,
  UnsafeNameError,
} from "@agent-workspace/utils";
import { computeEventHash, GENESIS_HASH, verifyEventChain } from "./event-hash.js";
import { SqliteStore } from "./sqlite-store.js";
import type {
  AgentRecord,
  ApprovalRecord,
  ArtifactRecord,
  BallotRecord,
  ContractFrontmatterRecord,
  ContractRecord,
  EventInput,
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
  /**
   * `exportMarkdown` only: files a preceding `importMarkdown` found but could not load
   * (its `summary.skipped`). The export refuses to write any of them and keeps their
   * sidecar metadata.
   */
  protectedFiles?: SkippedFile[];
  /**
   * `exportMarkdown` only: keys of the documents the session loaded. When given, a
   * document is written only to a path that is free or that one of these keys already
   * owns, so a document key can never replace another record's file or a stray file.
   */
  knownDocuments?: string[];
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
   * Files `importMarkdown` found on disk but could not load: unparseable frontmatter,
   * a missing or unexpected `type`, an id another file already uses, a name that is
   * not a safe path segment. Always empty for `exportMarkdown`.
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
  /**
   * True for a file in a record directory that has no frontmatter at all (a README, a
   * notes file): not a damaged record, just not a record. It is protected like the rest.
   */
  notRecord?: boolean;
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
 * Record a file that exists but was left out of an import, whatever the cause. Only a
 * path with no directory entry at all (an optional root document, or a file deleted
 * since the listing) is not a skip; a dangling symlink is an entry and is recorded.
 */
async function noteSkipped(
  summary: SnapshotSummary,
  sourceDir: string,
  path: string,
  err: unknown
): Promise<void> {
  if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
    if (!(await entryExists(resolve(sourceDir, path)))) return;
    summary.skipped.push({ path, reason: "dangling symbolic link: its target does not exist" });
    return;
  }
  if (err instanceof NotARecordError) {
    summary.skipped.push({ path, reason: err.message, notRecord: true });
    return;
  }
  if (err instanceof UnsafeNameError) {
    summary.skipped.push({ path, reason: err.message });
    return;
  }
  // First line only: a YAML error continues with a code excerpt after "...:"
  const text = err instanceof Error ? err.message : String(err);
  const message = text.split("\n")[0].replace(/:$/, "");
  const reason = /UNIQUE constraint failed|duplicate key/i.test(message)
    ? "duplicate id: another file already uses the id in its frontmatter"
    : /cannot be bound|NOT NULL constraint|null value in column/i.test(message)
      ? `required frontmatter fields are missing or have the wrong type (${message})`
      : message;
  summary.skipped.push({ path, reason });
}

/** Whether `path` has a directory entry, including a symlink whose target is gone. */
async function entryExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuse a write that lies outside every root, or whose folder, symbolic links
 * resolved, lies outside the root it belongs to (the workspace, or the societies root
 * for society files): a record directory such as `artifacts/` linked to another place
 * must not carry a write there. Checked on the deepest part of the path that exists;
 * what is created below it is new.
 */
export async function assertWriteContained(
  path: string,
  roots: [dir: string, name: string][],
  label: string
): Promise<void> {
  const within = (dir: string, p: string) => {
    const rel = relative(dir, p);
    return !rel.startsWith("..") && !isAbsolute(rel);
  };
  const [root, name] = roots.find(([dir]) => within(dir, path)) ?? [];
  if (!root) {
    throw new Error(
      `Refusing to write ${label}: it lies outside ${roots.map(([, n]) => n).join(" and ")}.`
    );
  }
  let existing = dirname(path);
  while (!(await entryExists(existing))) {
    if (existing === root || existing === dirname(existing)) return;
    existing = dirname(existing);
  }
  if (!within(root, existing)) return;
  const resolved = await realpath(existing).catch(() => {
    throw new Error(
      `Refusing to write ${label}: part of its path is a symbolic link that cannot be resolved.`
    );
  });
  if (!within(await realpath(root), resolved)) {
    throw new Error(
      `Refusing to write ${label}: its folder is a symbolic link that leads outside ${name}.`
    );
  }
}

/** A file in a record directory that has no frontmatter at all. */
class NotARecordError extends Error {}

/**
 * The error for a file in a record directory whose frontmatter does not declare the
 * type that directory holds, or that has no frontmatter at all.
 */
function unexpectedType(raw: string, data: Record<string, unknown>, expected: string): Error {
  if (!hasFrontmatter(raw)) {
    return new NotARecordError(`no frontmatter: not an AWP record (expected type "${expected}")`);
  }
  const found = typeof data.type === "string" ? `"${data.type}"` : "missing";
  return new Error(`frontmatter type is ${found}, expected "${expected}"`);
}

/**
 * Thrown when a session tries to write a file that exists but could not be read on
 * import: writing it would replace content nobody has seen.
 */
export class UnreadableFileError extends Error {
  constructor(
    readonly path: string,
    readonly reason: string
  ) {
    super(
      `Refusing to overwrite ${path}: the file exists but could not be read (${reason}). ` +
        "Fix or move the file, then try again."
    );
    this.name = "UnreadableFileError";
  }
}

/**
 * Refuse an export that would write any file the preceding import could not load.
 * A record can only sit at such a path because the session created it: the import
 * left that key empty. Runs before anything is written.
 */
async function assertProtectedFilesUntouched(
  store: SocietyStore,
  targetDir: string,
  societiesDir: string,
  sections: ReadonlySet<SnapshotSection>,
  taskDirs: ReadonlyMap<string, string>,
  protectedFiles: SkippedFile[]
): Promise<void> {
  if (protectedFiles.length === 0) return;
  const byPath = new Map(protectedFiles.map((file) => [resolve(targetDir, file.path), file]));
  const check = (...segments: string[]) => {
    const file = byPath.get(resolve(targetDir, ...segments));
    if (file) throw new UnreadableFileError(file.path, file.reason);
  };

  if (sectionEnabled(sections, "documents") || sectionEnabled(sections, "memory")) {
    for (const doc of await store.documents.list()) {
      const isMemory = doc.key.startsWith(`${MEMORY_DIR}/`);
      if (sectionEnabled(sections, isMemory ? "memory" : "documents")) check(doc.key);
    }
  }
  const flat: [SnapshotSection, string, () => Promise<{ slug: string }[]>][] = [
    ["orgs", ORGANIZATIONS_DIR, () => store.orgs.list()],
    ["artifacts", ARTIFACTS_DIR, () => store.artifacts.list({ includeRetracted: true })],
    ["contracts", CONTRACTS_DIR, () => store.contracts.list()],
    ["reputation", REPUTATION_DIR, () => store.reputation.list()],
    ["projects", PROJECTS_DIR, () => store.projects.list()],
    ["swarms", SWARMS_DIR, () => store.swarms.list()],
  ];
  for (const [section, dir, list] of flat) {
    if (!sectionEnabled(sections, section)) continue;
    for (const { slug } of await list()) check(dir, `${slug}.md`);
  }
  if (sectionEnabled(sections, "tasks")) {
    for (const task of await store.tasks.list()) {
      const dir = taskDirs.get(task.projectSlug) ?? task.projectSlug;
      check(PROJECTS_DIR, dir, "tasks", `${task.taskSlug}.md`);
    }
  }
  if (sectionEnabled(sections, "societies") || sectionEnabled(sections, "experiments")) {
    const societies = await store.societies.list();
    const societiesById = new Map(societies.map((s) => [s.id, s]));
    if (sectionEnabled(sections, "societies")) {
      for (const soc of societies) {
        check(societyExportDir(societiesDir, soc.id, soc.path), "society.json");
      }
    }
    if (sectionEnabled(sections, "experiments")) {
      for (const exp of await store.experiments.list()) {
        const soc = societiesById.get(exp.societyId);
        const socDir = societyExportDir(societiesDir, exp.societyId, soc?.path);
        check(socDir, "metrics", `${exp.experimentId}.json`);
      }
    }
  }
}

/** Top-level directories that hold tool state, never workspace documents. */
const RESERVED_DOCUMENT_DIRS = new Set([".awp", ".git"]);

/** Top-level directories whose files belong to a record section, not to documents. */
const RECORD_DIRS = new Set(
  [ARTIFACTS_DIR, CONTRACTS_DIR, REPUTATION_DIR, PROJECTS_DIR, ORGANIZATIONS_DIR, SWARMS_DIR].concat(
    "societies"
  )
);

/**
 * Whether the file at `path` is a free-form workspace document (POLICY.md, a notes
 * file an agent wrote earlier): readable text, outside the record directories, with
 * AWP frontmatter. A plain file without frontmatter is somebody's file, not a document.
 */
async function isDocumentFile(path: string, key: string): Promise<boolean> {
  if (RECORD_DIRS.has(key.split(/[\\/]/)[0].toLowerCase())) return false;
  try {
    const { data } = parseDocument(await readWorkspaceText(path));
    return typeof data.awp === "string";
  } catch {
    return false;
  }
}

/**
 * Refuse an export that would write a document over something that is not a document:
 * a key under `.awp/` or `.git/`, or (in a session, where `knownDocuments` says what
 * was loaded) a key whose path is taken by a file that the session did not load and
 * that is not a document either: another record's file, a stray file, anything
 * unreadable. A key whose path is free, a document the session loaded, and an existing
 * free-form document are written as before.
 */
async function assertDocumentTargetsFree(
  store: SocietyStore,
  targetDir: string,
  sections: ReadonlySet<SnapshotSection>,
  knownDocuments: string[] | undefined
): Promise<void> {
  if (!sectionEnabled(sections, "documents") && !sectionEnabled(sections, "memory")) return;
  const known = knownDocuments ? new Set(knownDocuments) : undefined;
  for (const doc of await store.documents.list()) {
    const isMemory = doc.key.startsWith(`${MEMORY_DIR}/`);
    if (!sectionEnabled(sections, isMemory ? "memory" : "documents")) continue;
    const top = doc.key.split(/[\\/]/)[0].toLowerCase();
    if (RESERVED_DOCUMENT_DIRS.has(top)) {
      throw new Error(
        `Refusing to write document "${doc.key}": ${top}/ holds tool state, not workspace documents.`
      );
    }
    if (!known || known.has(doc.key)) continue;
    const path = join(targetDir, doc.key);
    if ((await entryExists(path)) && !(await isDocumentFile(path, doc.key))) {
      throw new Error(
        `Refusing to overwrite ${doc.key}: the file exists and is not a workspace document. ` +
          "Use the command for that kind of record, or move the file, then try again."
      );
    }
  }
}

/**
 * Carry the sidecar metadata of protected files in `dir` over into `meta`, which is
 * about to replace the sidecar file at `metaPath`. Their records are not in the
 * store, so the entries would otherwise be dropped.
 */
async function keepProtectedMeta<T>(
  meta: Record<string, T>,
  metaPath: string,
  dir: string,
  protectedFiles: SkippedFile[]
): Promise<void> {
  const slugs = protectedFiles
    .filter((file) => file.path.startsWith(`${dir}/`) && file.path.endsWith(".md"))
    .map((file) => file.path.slice(dir.length + 1, -".md".length));
  if (slugs.length === 0) return;
  const existing = await loadMetaMap<T>(metaPath);
  for (const slug of slugs) {
    if (existing[slug] !== undefined && meta[slug] === undefined) meta[slug] = existing[slug];
  }
}

/**
 * Load a sidecar metadata file as a null-prototype map, so a record named like an
 * `Object.prototype` member ("__proto__", "constructor") is an ordinary key.
 */
async function loadMetaMap<T>(path: string): Promise<Record<string, T>> {
  return Object.assign(Object.create(null), await loadJsonFile<Record<string, T>>(path));
}

/** Options a Markdown session passes on to its import and plans */
interface SessionSnapshotOptions extends MarkdownSnapshotOptions {
  /** Leave the event log out: the session loads it only when read, and appends to it */
  withoutEvents?: boolean;
}

function resolveSections(options?: SessionSnapshotOptions): ReadonlySet<SnapshotSection> {
  const sections =
    !options?.sections || options.sections.length === 0 ? ALL_SECTIONS : new Set(options.sections);
  if (!options?.withoutEvents) return sections;
  return new Set([...sections].filter((section) => section !== "events"));
}

/**
 * Everything an export of `store` into `targetDir` writes, before any of it is written.
 */
interface ExportPlan {
  summary: SnapshotSummary;
  /** Whole files, in write order: absolute path -> content */
  files: Map<string, string>;
  /** Sidecar metadata maps under `.awp/store/`: absolute path -> entry per record slug */
  metaMaps: Map<string, Record<string, unknown>>;
  /** Per sidecar map: the slugs of all records of its section, with or without an entry */
  metaSlugs: Map<string, Set<string>>;
  /** The paths in `files` that hold workspace documents */
  documentPaths: Set<string>;
}

/** The text `safeWriteJson` writes for `data` */
function jsonText(data: unknown): string {
  return JSON.stringify(data, null, 2) + "\n";
}

async function planExport(
  store: SocietyStore,
  targetDir: string,
  options?: MarkdownSnapshotOptions
): Promise<ExportPlan> {
  const files = new Map<string, string>();
  const metaMaps = new Map<string, Record<string, unknown>>();
  const metaSlugs = new Map<string, Set<string>>();
  const documentPaths = new Set<string>();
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
  const kept = options?.protectedFiles ?? [];
  await assertProtectedFilesUntouched(store, targetDir, societiesDir, sections, taskDirs, kept);
  await assertDocumentTargetsFree(store, targetDir, sections, options?.knownDocuments);

  // Manifest
  if (sectionEnabled(sections, "manifest")) {
    const manifest = await store.getManifest();
    if (manifest) {
      files.set(join(targetDir, MANIFEST_PATH), jsonText(manifest));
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
      files.set(outPath, stringifyDocument(doc.body, doc.frontmatter));
      documentPaths.add(outPath);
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
      files.set(
        outPath,
        stringifyDocument(org.body, org.frontmatter as unknown as Record<string, unknown>)
      );
      if (org.policy) {
        orgMeta[org.slug] = { policy: org.policy, updatedAt: org.updatedAt };
      }
      summary.orgs += 1;
    }
    await keepProtectedMeta(orgMeta, join(metaDir, "org-meta.json"), ORGANIZATIONS_DIR, kept);
    metaMaps.set(join(metaDir, "org-meta.json"), orgMeta);
    metaSlugs.set(join(metaDir, "org-meta.json"), new Set(orgs.map((record) => record.slug)));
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
      files.set(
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
    await keepProtectedMeta(artifactMeta, join(metaDir, "artifact-meta.json"), ARTIFACTS_DIR, kept);
    metaMaps.set(join(metaDir, "artifact-meta.json"), artifactMeta);
    metaSlugs.set(join(metaDir, "artifact-meta.json"), new Set(artifacts.map((record) => record.slug)));
  }

  // Contracts (RDP)
  if (sectionEnabled(sections, "contracts")) {
    const contracts = await store.contracts.list();
    const contractMeta: Record<string, { societyId?: string }> = Object.create(null);
    for (const contract of contracts) {
      const outPath = slugFilePath(join(targetDir, CONTRACTS_DIR), contract.slug, "contract slug");
      files.set(
        outPath,
        stringifyDocument(contract.body, contract.frontmatter as unknown as Record<string, unknown>)
      );
      if (contract.societyId) {
        contractMeta[contract.slug] = { societyId: contract.societyId };
      }
      summary.contracts += 1;
    }
    await keepProtectedMeta(contractMeta, join(metaDir, "contract-meta.json"), CONTRACTS_DIR, kept);
    metaMaps.set(join(metaDir, "contract-meta.json"), contractMeta);
    metaSlugs.set(join(metaDir, "contract-meta.json"), new Set(contracts.map((record) => record.slug)));
  }

  // Reputation profiles (RDP + optional Track B integrity)
  if (sectionEnabled(sections, "reputation")) {
    const profiles = await store.reputation.list();
    const repMeta: Record<string, { integrity: ReporterIntegrityState }> = Object.create(null);
    for (const profile of profiles) {
      const outPath = slugFilePath(join(targetDir, REPUTATION_DIR), profile.slug, "reputation slug");
      files.set(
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
    await keepProtectedMeta(repMeta, join(metaDir, "reputation-meta.json"), REPUTATION_DIR, kept);
    metaMaps.set(join(metaDir, "reputation-meta.json"), repMeta);
    metaSlugs.set(join(metaDir, "reputation-meta.json"), new Set(profiles.map((record) => record.slug)));
  }

  // Projects (CDP)
  if (sectionEnabled(sections, "projects")) {
    const projects = await store.projects.list();
    for (const project of projects) {
      const outPath = slugFilePath(join(targetDir, PROJECTS_DIR), project.slug, "project slug");
      files.set(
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
      files.set(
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
      files.set(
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
      files.set(join(socDir, "society.json"), jsonText(soc));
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
      files.set(metricsPath, jsonText(exp.data));
      summary.experiments += 1;
    }
  }

  // Extended governance entities (agents, messages, proposals, ballots, approvals, events)
  if (sectionEnabled(sections, "agents")) {
    const agents = await store.agents.list();
    if (agents.length > 0) {
      files.set(join(metaDir, "agents.json"), jsonText(agents));
      summary.agents = agents.length;
    }
  }

  if (sectionEnabled(sections, "messages")) {
    const messages = await store.messages.list();
    if (messages.length > 0) {
      files.set(join(metaDir, "messages.json"), jsonText(messages));
      summary.messages = messages.length;
    }
  }

  if (sectionEnabled(sections, "proposals")) {
    const proposals = await store.proposals.list();
    if (proposals.length > 0) {
      files.set(join(metaDir, "proposals.json"), jsonText(proposals));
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
      files.set(join(metaDir, "ballots.json"), jsonText(allBallots));
      summary.ballots = allBallots.length;
    }
  }

  if (sectionEnabled(sections, "approvals")) {
    const approvals = await store.approvals.list();
    if (approvals.length > 0) {
      files.set(join(metaDir, "approvals.json"), jsonText(approvals));
      summary.approvals = approvals.length;
    }
  }

  if (sectionEnabled(sections, "events")) {
    const events = await store.events.list();
    if (events.length > 0) {
      const jsonl = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
      files.set(join(metaDir, "events.jsonl"), jsonl);
      summary.events = events.length;
    }
  }

  return { summary, files, metaMaps, metaSlugs, documentPaths };
}

/**
 * Export state from a `SocietyStore` into canonical AWP Markdown+YAML frontmatter
 * workspace directories for Git review, human inspection, and backward compatibility.
 *
 * Writes every record of the selected sections, using `atomicWriteFile` for every
 * file. To write back only what a session changed, use `openMarkdownSession`.
 */
export async function exportMarkdown(
  store: SocietyStore,
  targetDir: string,
  options?: MarkdownSnapshotOptions
): Promise<SnapshotSummary> {
  const plan = await planExport(store, targetDir, options);
  await mkdir(targetDir, { recursive: true });
  for (const [path, content] of plan.files) {
    await atomicWriteFile(path, content);
  }
  for (const [path, entries] of plan.metaMaps) {
    if (Object.keys(entries).length > 0) {
      await safeWriteJson(path, entries);
    }
  }
  return plan.summary;
}

/**
 * Thrown by `MarkdownSession.commit` when a file the session has to write or delete
 * changed on disk after the session first saw it. Nothing has been written.
 */
export class MarkdownConflictError extends Error {
  constructor(
    /** The file in question, relative to the workspace root where possible */
    public readonly path: string,
    reason: string
  ) {
    super(`Cannot update ${path}: ${reason} Nothing was written.`);
    this.name = "MarkdownConflictError";
  }
}

/**
 * A store loaded from a Markdown workspace that can write its changes back.
 */
export interface MarkdownSession {
  /** Summary of the import that opened the session */
  imported: SnapshotSummary;
  /**
   * Write what changed in the store since the import: the files of records that were
   * created or modified, minus the files of records that were deleted, and the events
   * the session logged, appended to the end of the event log before any file is
   * written (see `openMarkdownSession`). Every other file is left
   * exactly as it is on disk. Before writing anything it throws
   * `MarkdownConflictError` when one of those files, or the end of the event log,
   * changed on disk since the session first saw it, and `UnreadableFileError` when a
   * file the import could not load is in the way. Call it once, at the end of the
   * session.
   */
  commit(): Promise<{ written: string[]; deleted: string[] }>;
}

/** The content of a file reduced to a hash; undefined when there is no file */
type Fingerprint = string | undefined;

async function fingerprintOf(path: string): Promise<Fingerprint> {
  try {
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !(await entryExists(path))) return undefined;
    return `unreadable: ${code}`;
  }
}

/**
 * Fingerprint every file in `dir`, and in its subdirectories down to `depth` levels;
 * with `suffix`, only the files whose name ends in it.
 */
async function fingerprintDir(
  seen: Map<string, Fingerprint>,
  dir: string,
  depth: number,
  suffix = ""
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) await fingerprintDir(seen, path, depth - 1, suffix);
      continue;
    }
    if (entry.name.endsWith(suffix)) seen.set(path, await fingerprintOf(path));
  }
}

/**
 * Fingerprint the files the selected sections live in. Taken before the import reads
 * them: a file that changes at any later moment, even while it is being imported, no
 * longer matches, whatever its size and timestamps say.
 */
async function fingerprintSectionFiles(
  root: string,
  sections: ReadonlySet<SnapshotSection>,
  societiesDir: string
): Promise<Map<string, Fingerprint>> {
  const seen = new Map<string, Fingerprint>();
  // The workspace root can hold anything; the import reads only its Markdown files
  const dirs: [SnapshotSection, string, number, string?][] = [
    ["documents", ".", 0, ".md"],
    ["memory", MEMORY_DIR, 0],
    ["orgs", ORGANIZATIONS_DIR, 0],
    ["artifacts", ARTIFACTS_DIR, 0],
    ["contracts", CONTRACTS_DIR, 0],
    ["reputation", REPUTATION_DIR, 0],
    ["projects", PROJECTS_DIR, 0],
    ["tasks", PROJECTS_DIR, 2],
    ["swarms", SWARMS_DIR, 0],
  ];
  for (const [section, dir, depth, suffix] of dirs) {
    if (sectionEnabled(sections, section)) {
      await fingerprintDir(seen, join(root, dir), depth, suffix);
    }
  }
  // Under `.awp/` only the files of the selected sections: the event log and whatever
  // else is kept there can be large, and a session that does not load them must not read them
  const files: [SnapshotSection, string][] = [
    ["manifest", MANIFEST_PATH],
    ["orgs", join(STORE_META_DIR, "org-meta.json")],
    ["artifacts", join(STORE_META_DIR, "artifact-meta.json")],
    ["contracts", join(STORE_META_DIR, "contract-meta.json")],
    ["reputation", join(STORE_META_DIR, "reputation-meta.json")],
    ["agents", join(STORE_META_DIR, "agents.json")],
    ["messages", join(STORE_META_DIR, "messages.json")],
    ["proposals", join(STORE_META_DIR, "proposals.json")],
    ["ballots", join(STORE_META_DIR, "ballots.json")],
    ["approvals", join(STORE_META_DIR, "approvals.json")],
    ["events", join(STORE_META_DIR, "events.jsonl")],
  ];
  for (const [section, file] of files) {
    if (sectionEnabled(sections, section)) {
      seen.set(join(root, file), await fingerprintOf(join(root, file)));
    }
  }
  if (sectionEnabled(sections, "societies") || sectionEnabled(sections, "experiments")) {
    for (const name of await listDirNames(societiesDir)) {
      await fingerprintDir(seen, join(societiesDir, name), 0);
      await fingerprintDir(seen, join(societiesDir, name, "metrics"), 0);
    }
  }
  return seen;
}

/** An existing file that holds an empty collection: no record is lost by replacing it */
function isEmptyCollection(path: string, content: string): boolean {
  if (path.endsWith(".jsonl")) return content.trim() === "";
  if (!path.endsWith(".json")) return false;
  try {
    const parsed: unknown = JSON.parse(content);
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

/** Read a sidecar metadata map for a merge; unlike the import, refuse what cannot be parsed */
async function readMetaMapStrict(path: string, label: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null);
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UnreadableFileError(label, "it is not a JSON object, so nothing can be merged into it");
  }
  return Object.assign(Object.create(null), parsed);
}

/**
 * Import a Markdown workspace into `store` and remember what was loaded, so that
 * `commit()` can later write back only what changed in the store.
 *
 * The session does not lock anything: hold the workspace store lock around it
 * (`withWorkspaceStore` does). Files of records the session did not change are never
 * rewritten, so comments in them and edits made to them meanwhile survive. A file
 * the import could not load is never written or deleted.
 *
 * The import loads only the root documents and `memory/`. Any other document
 * (`POLICY.md`, `docs/plan.md`) is not in the store, so the session wraps
 * `store.documents` to fingerprint such a file the first time its key is read or
 * written; from then on it is watched for changes like a loaded one.
 *
 * The event log is never rewritten: `commit()` appends the events the session logged,
 * before it writes any file, and notes the files in `.awp/store/commit.json` until
 * they are written. Opening a session finishes such a commit when its events are in
 * the log, and drops it when they are not, so the files never get ahead of the log;
 * it throws when it cannot, and says why (see `finishInterruptedCommit`).
 * The record and the log are flushed to disk before the files are written, which
 * makes the order hold for a killed process; the files and the record's removal are
 * not flushed, so after a power loss a file can be behind the log.
 * On a `SqliteStore` with an intact last event the log is not loaded either until the
 * session reads it (`events.list`, `events.verifyChain`), so a session that only logs,
 * such as an approval decision, costs the same however long the log is; the summary in
 * `imported` then counts no events.
 */
export async function openMarkdownSession(
  store: SocietyStore,
  workspaceRoot: string,
  options?: MarkdownSnapshotOptions
): Promise<MarkdownSession> {
  const sections = resolveSections(options);
  const societiesDir = options?.societiesRoot ?? join(workspaceRoot, "societies");
  const label = (path: string): string => {
    const rel = relative(workspaceRoot, path);
    return rel.startsWith("..") || isAbsolute(rel) ? path : rel;
  };

  /** A path the commit writes, relative to the root it is in, with `/` between segments */
  const commitFile = async (path: string): Promise<CommitFile> => {
    const rel = relative(workspaceRoot, path);
    const inWorkspace = !rel.startsWith("..") && !isAbsolute(rel);
    return {
      in: inWorkspace ? "workspace" : "societies",
      path: (inWorkspace ? rel : relative(societiesDir, path)).split(sep).join("/"),
      before: await contentHash(path),
    };
  };
  const roots: [string, string][] = [
    // Societies first: the societies root may sit inside the workspace
    [societiesDir, "the societies folder"],
    [workspaceRoot, "the workspace"],
  ];
  const logPath = eventLogPath(workspaceRoot);
  await finishInterruptedCommit(workspaceRoot, societiesDir, roots, label);

  // The event log stays out of the plans: the session appends to it (see `commit`)
  const withoutEvents: SessionSnapshotOptions = { ...options, withoutEvents: true };
  const withEvents = sectionEnabled(sections, "events");
  const tail = withEvents ? await readLogTail(logPath) : undefined;
  // Otherwise the import loads the whole log, and throws for one that does not verify
  const lazyLog = tail !== undefined && store instanceof SqliteStore;

  const seen = await fingerprintSectionFiles(
    workspaceRoot,
    resolveSections(withoutEvents),
    societiesDir
  );
  const imported = await importMarkdown(workspaceRoot, store, lazyLog ? withoutEvents : options);
  // Both plans run the same guards with the same inputs: the files the import could
  // not load are protected, and only the documents it did load count as known
  const planOptions: SessionSnapshotOptions = {
    ...withoutEvents,
    protectedFiles: imported.skipped,
    knownDocuments: (await store.documents.list()).map((doc) => doc.key),
  };
  const baseline = await planExport(store, workspaceRoot, planOptions);
  // A record loaded from a place the walk above does not cover is fingerprinted now
  for (const path of baseline.files.keys()) {
    if (!seen.has(path)) seen.set(path, await fingerprintOf(path));
  }

  // The last event on disk when the session opened: its own events come after it
  const head = lazyLog ? tail.head : withEvents ? await store.events.latest() : null;
  const events = store.events;
  const listEvents = events.list;
  if (lazyLog && head) {
    insertVerifiedEvents(store, [head]);
    // The rest of the log is loaded at the first read, under the session's own events.
    // A read in a transaction that is rolled back loses the load, so look again each time.
    let loading = Promise.resolve();
    const loadLog = async (): Promise<void> => {
      if (head.seq === 1 || (await listEvents.call(events, { toSeq: 1 })).length > 0) return;
      const onDisk = await readEventLog(logPath);
      if (onDisk[onDisk.length - 1]?.eventHash !== head.eventHash) {
        throw new MarkdownConflictError(
          label(logPath),
          "the event log was changed on disk while the session was open."
        );
      }
      insertVerifiedEvents(store, onDisk.slice(0, -1));
    };
    events.list = async (filter) => {
      loading = loading.catch(() => undefined).then(loadLog);
      await loading;
      return listEvents.call(events, filter);
    };
  }

  if (sectionEnabled(sections, "documents") || sectionEnabled(sections, "memory")) {
    const documents = store.documents;
    const { get, upsert, delete: remove } = documents;
    const observe = async (key: unknown): Promise<void> => {
      if (typeof key !== "string" || isAbsolute(key)) return;
      const path = join(workspaceRoot, key);
      if (!seen.has(path)) seen.set(path, await fingerprintOf(path));
    };
    documents.get = async (key) => {
      await observe(key);
      return get.call(documents, key);
    };
    documents.upsert = async (record) => {
      await observe((record as { key?: unknown } | null)?.key);
      return upsert.call(documents, record);
    };
    documents.delete = async (key) => {
      await observe(key);
      return remove.call(documents, key);
    };
  }

  const commit = async (): Promise<{ written: string[]; deleted: string[] }> => {
    const current = await planExport(store, workspaceRoot, planOptions);

    // The events the session logged, appended where the log ended when it opened
    const logged = withEvents
      ? await listEvents.call(events, { fromSeq: (head?.seq ?? 0) + 1 })
      : [];
    if (logged.length > 0) {
      const now = await readLogTail(logPath);
      if (!now || now.head?.eventHash !== head?.eventHash || now.lead !== (tail?.lead ?? "")) {
        throw new MarkdownConflictError(
          label(logPath),
          "the event log was changed on disk while the session was open."
        );
      }
    }

    // Decide everything before the first write, so a refusal leaves the workspace untouched.
    // Each file to be replaced or removed is read here and compared by content.
    const writes: [string, string][] = [];
    for (const [path, content] of current.files) {
      const loaded = baseline.files.has(path);
      if (loaded && baseline.files.get(path) === content) continue;
      const now = await fingerprintOf(path);
      const onDisk =
        now === undefined ? undefined : await readFile(path, "utf-8").catch(() => undefined);
      if (onDisk === content) continue;
      if (now !== seen.get(path)) {
        throw new MarkdownConflictError(
          label(path),
          now === undefined
            ? "the file was removed from disk while the session was open."
            : seen.get(path) === undefined
              ? "the file was created on disk while the session was open."
              : "the file was changed on disk while the session was open."
        );
      }
      // Unchanged, but not loaded either: only a document that passed the plan's
      // document guard, or an empty collection, may be replaced
      if (
        !loaded &&
        now !== undefined &&
        !current.documentPaths.has(path) &&
        !(onDisk !== undefined && isEmptyCollection(path, onDisk))
      ) {
        throw new UnreadableFileError(label(path), "it could not be loaded");
      }
      writes.push([path, content]);
    }

    const deletes: string[] = [];
    for (const path of baseline.files.keys()) {
      if (current.files.has(path)) continue;
      const now = await fingerprintOf(path);
      if (now === undefined) continue;
      if (now !== seen.get(path)) {
        throw new MarkdownConflictError(
          label(path),
          "the record was deleted, but its file was changed on disk while the session was open."
        );
      }
      deletes.push(path);
    }

    const merges: [string, Record<string, unknown>][] = [];
    for (const [path, entries] of current.metaMaps) {
      const loaded = baseline.metaMaps.get(path) ?? Object.create(null);
      const changed = Object.keys(entries).filter(
        (slug) => JSON.stringify(entries[slug]) !== JSON.stringify(loaded[slug])
      );
      const removed = Object.keys(loaded).filter((slug) => !(slug in entries));
      // A record created without metadata must not inherit a leftover entry of its name
      const slugs = current.metaSlugs.get(path) ?? new Set<string>();
      const before = baseline.metaSlugs.get(path) ?? new Set<string>();
      const created = [...slugs].filter((slug) => !before.has(slug) && !(slug in entries));
      if (changed.length === 0 && removed.length === 0 && created.length === 0) continue;
      // Merge into what is on disk now, so entries of other records are kept as they are
      const merged = await readMetaMapStrict(path, label(path));
      if (changed.length === 0 && removed.length === 0 && !created.some((slug) => slug in merged)) {
        continue;
      }
      for (const slug of changed) merged[slug] = entries[slug];
      // Entries that belong to no record and to no protected file go, as in a full export
      for (const slug of Object.keys(merged)) {
        if (!(slug in entries) && (!slugs.has(slug) || created.includes(slug))) delete merged[slug];
      }
      merges.push([path, merged]);
    }

    const appended = logged.length > 0 ? [logPath] : [];
    for (const path of [
      ...writes.map(([p]) => p),
      ...deletes,
      ...merges.map(([p]) => p),
      ...appended,
    ]) {
      await assertWriteContained(path, roots, label(path));
    }

    const files: [string, string][] = [
      ...writes,
      ...merges.map(([path, merged]): [string, string] => [path, jsonText(merged)]),
    ];
    if (logged.length === 0) {
      await applyCommit(files, deletes);
    } else {
      // The log goes first, so it is never behind the files. Until every file is written,
      // the commit record says what is left; the next writing session finishes it.
      const last = logged[logged.length - 1];
      const record: CommitRecord = {
        lastEvent: { seq: last.seq, eventHash: last.eventHash },
        societiesRoot: resolve(societiesDir),
        write: [],
        delete: [],
      };
      for (const [path, content] of files)
        record.write.push({ ...(await commitFile(path)), content });
      for (const path of deletes) record.delete.push(await commitFile(path));
      // A record the next session would refuse is not written, and neither is anything else
      for (const file of [...record.write, ...record.delete]) {
        try {
          commitTarget(file, workspaceRoot, societiesDir);
        } catch (err: unknown) {
          throw new Error(`Refusing to commit: ${(err as Error).message}.`);
        }
      }
      const recordPath = commitRecordPath(workspaceRoot);
      await writeFileDurably(recordPath, JSON.stringify(record) + "\n");
      await mkdir(dirname(logPath), { recursive: true });
      appendEventLines(logPath, tail?.lead ?? "", logged);
      await syncToDisk(logPath);
      await applyCommit(
        files,
        deletes,
        (path, err) =>
          new Error(
            `Could not write ${label(path)}: ${errorText(err)}. The commit's events are in the ` +
              `event log, and the files it has left to write are recorded in ${label(recordPath)}: ` +
              "the next writing session writes them once the cause is fixed.",
            { cause: err }
          )
      );
      await unlink(recordPath);
    }
    return {
      written: [...writes.map(([path]) => path), ...merges.map(([path]) => path), ...appended],
      deleted: deletes,
    };
  };

  return { imported, commit };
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
        const raw = await readWorkspaceText(join(sourceDir, filename));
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
      } catch (err) {
        // Optional or missing file; one that is there but unparseable is reported
        await noteSkipped(summary, sourceDir, filename, err);
      }
    }
  }

  // Daily memory logs (memory/*.md)
  if (sectionEnabled(sections, "memory")) {
    const memDir = join(sourceDir, MEMORY_DIR);
    for (const file of await listMdFiles(memDir)) {
      try {
        const raw = await readWorkspaceText(join(memDir, file));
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
        // A memory file that cannot be loaded is reported, not hidden
        await noteSkipped(summary, sourceDir, `${MEMORY_DIR}/${file}`, err);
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
        const raw = await readWorkspaceText(join(orgsDir, file));
        const { data, content } = parseDocument(raw);
        if (data.type !== "organization") throw unexpectedType(raw, data, "organization");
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
        // An org file that cannot be loaded is reported, not hidden
        await noteSkipped(summary, sourceDir, `${ORGANIZATIONS_DIR}/${file}`, err);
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
        const raw = await readWorkspaceText(join(artDir, file));
        const { data, content } = parseDocument(raw);
        if (data.type !== "knowledge-artifact") throw unexpectedType(raw, data, "knowledge-artifact");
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
        // An artifact file that cannot be loaded is reported, not hidden
        await noteSkipped(summary, sourceDir, `${ARTIFACTS_DIR}/${file}`, err);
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
        const raw = await readWorkspaceText(join(conDir, file));
        const { data, content } = parseDocument(raw);
        if (data.type !== "delegation-contract") throw unexpectedType(raw, data, "delegation-contract");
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
        // A contract file that cannot be loaded is reported, not hidden
        await noteSkipped(summary, sourceDir, `${CONTRACTS_DIR}/${file}`, err);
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
        const raw = await readWorkspaceText(join(repDir, file));
        const { data, content } = parseDocument(raw);
        if (data.type !== "reputation-profile") throw unexpectedType(raw, data, "reputation-profile");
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
        // A reputation profile that cannot be loaded is reported, not hidden
        await noteSkipped(summary, sourceDir, `${REPUTATION_DIR}/${file}`, err);
      }
    }
  }

  // Projects & Tasks
  if (sectionEnabled(sections, "projects") || sectionEnabled(sections, "tasks")) {
    const projDir = join(sourceDir, PROJECTS_DIR);
    const projectSlugs = new Set<string>();

    for (const file of await listMdFiles(projDir)) {
      try {
        const raw = await readWorkspaceText(join(projDir, file));
        const { data, content } = parseDocument(raw);
        if (data.type !== "project") throw unexpectedType(raw, data, "project");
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
        // A project that cannot be loaded is reported, not hidden
        await noteSkipped(summary, sourceDir, `${PROJECTS_DIR}/${file}`, err);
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
            const raw = await readWorkspaceText(join(taskDir, file));
            const { data, content } = parseDocument(raw);
            if (data.type !== "task") throw unexpectedType(raw, data, "task");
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
            // A task that cannot be loaded is reported, not hidden
            await noteSkipped(summary, sourceDir, `${PROJECTS_DIR}/${dirName}/tasks/${file}`, err);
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
        const raw = await readWorkspaceText(join(swarmsDir, file));
        const { data, content } = parseDocument(raw);
        if (data.type !== "swarm") throw unexpectedType(raw, data, "swarm");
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
        // A swarm that cannot be loaded is reported, not hidden
        await noteSkipped(summary, sourceDir, `${SWARMS_DIR}/${file}`, err);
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
    const parsedEvents = await readEventLog(join(metaDir, "events.jsonl"));
    if (parsedEvents.length > 0) {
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

/** Sections whose files `listUnloadableFiles` checks by default: everything file-per-record. */
const FILE_SECTIONS: SnapshotSection[] = [
  "documents",
  "memory",
  "orgs",
  "artifacts",
  "contracts",
  "reputation",
  "projects",
  "tasks",
  "swarms",
  "societies",
  "experiments",
];

/**
 * Load a workspace the way every session does and return the files that exist but
 * were left out (`summary.skipped`), without keeping anything.
 */
export async function listUnloadableFiles(
  workspaceRoot: string,
  sections: SnapshotSection[] = FILE_SECTIONS
): Promise<SkippedFile[]> {
  const store = new SqliteStore({ path: ":memory:" });
  await store.initialize();
  try {
    return (await importMarkdown(workspaceRoot, store, { sections })).skipped;
  } finally {
    await store.close();
  }
}

/**
 * Health warnings for skipped files, shared by `awp status` and the MCP status tool.
 */
export function describeUnloadableFiles(skipped: SkippedFile[]): string[] {
  const count = (n: number) => (n === 1 ? "1 file" : `${n} files`);
  const paths = (files: SkippedFile[]) => files.map((f) => f.path).join(", ");
  const unreadable = skipped.filter((f) => !f.notRecord);
  const notRecords = skipped.filter((f) => f.notRecord);
  const warnings: string[] = [];
  if (unreadable.length > 0) {
    warnings.push(
      `${count(unreadable.length)} could not be read and will not be overwritten (${paths(unreadable)}) — run "awp validate" for details`
    );
  }
  if (notRecords.length > 0) {
    const are = notRecords.length === 1 ? "is not an AWP record" : "are not AWP records";
    warnings.push(
      `${count(notRecords.length)} in record directories ${are} and will not be overwritten (${paths(notRecords)})`
    );
  }
  return warnings;
}

/** Options of `appendEventLogFile` */
export interface AppendEventsOptions {
  /**
   * Repair a log whose last line was cut off by a crash in the middle of a
   * write: the partial line is saved next to the log as
   * `events.jsonl.torn-<time>` and removed from it, and the chain continues
   * after the last whole event. A whole last event that only lacks its line
   * end is completed. A last line that is whole but does not verify is never
   * repaired: that is an edit, not a crash.
   */
  repairTornTail?: boolean;
  /** Called with the path of the saved partial line when a repair was made */
  onRepair?: (savedTo: string) => void;
}

/** The last line of the log: its text, where it starts, and whether a line end follows it */
async function readLastLine(
  path: string
): Promise<{ line: string; start: number; terminated: boolean } | null> {
  const handle = await open(path, "r").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    // Read backwards until the window holds the whole last line
    for (let window = 64 * 1024; size > 0; window *= 4) {
      const length = Math.min(size, window);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      let end = length;
      while (end > 0 && [0x0a, 0x0d, 0x20, 0x09].includes(buffer[end - 1])) end--;
      const lineEnd = buffer.lastIndexOf(0x0a, end - 1);
      if (lineEnd === -1 && length < size) continue;
      return {
        line: buffer.subarray(lineEnd + 1, end).toString("utf-8"),
        start: size - length + lineEnd + 1,
        terminated: buffer.includes(0x0a, end),
      };
    }
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * What a commit that logged events still has to write. It is written before the
 * events are appended and removed once every file is written; a session that finds
 * it finishes the commit when the events are in the log, and drops it when not. A
 * file that changed since the commit started (neither its content then nor the
 * commit's) holds the whole commit back: see `finishInterruptedCommit`.
 */
interface CommitRecord {
  /** The last event the commit appended */
  lastEvent: { seq: number; eventHash: string };
  /** The societies folder of the session, absolute */
  societiesRoot: string;
  write: (CommitFile & { content: string })[];
  delete: CommitFile[];
}

/** A file of a commit, relative to the workspace or to the societies folder */
interface CommitFile {
  in: "workspace" | "societies";
  path: string;
  /** The file's content hash when the commit started (`contentHash`) */
  before: string;
}

/**
 * Write a file through a temporary file and a rename, and flush both the content and
 * the rename to disk before returning, where the platform allows (see `syncToDisk`).
 */
async function writeFileDurably(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(content, "utf-8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (err: unknown) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  await syncToDisk(dirname(path), true);
}

/**
 * Flush a file, or a folder's entries, to disk (fsync). A folder that the platform
 * cannot open for it (Windows) is left alone. On macOS fsync reaches the drive but not
 * past its cache.
 */
async function syncToDisk(path: string, folder = false): Promise<void> {
  let handle: FileHandle;
  try {
    handle = await open(path, folder ? "r" : "r+");
  } catch (err: unknown) {
    if (folder) return;
    throw err;
  }
  try {
    await handle.sync();
  } catch (err: unknown) {
    if (!folder) throw err;
  } finally {
    await handle.close();
  }
}

/** The SHA-256 of a file's bytes, hex; `ABSENT` when there is no such file */
async function contentHash(path: string): Promise<string> {
  try {
    return createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return ABSENT;
    throw err;
  }
}

const ABSENT = "absent";

function commitRecordPath(workspaceRoot: string): string {
  return join(workspaceRoot, STORE_META_DIR, "commit.json");
}

/**
 * Whether a store session of this workspace was stopped in the middle of a commit
 * that logged events (its record, `.awp/store/commit.json`, is there): until the
 * next writing session finishes it, files can be one step behind the event log.
 * Reading sessions do not finish it; this only checks that the record exists.
 */
export function interruptedCommitPending(workspaceRoot: string): Promise<boolean> {
  return entryExists(commitRecordPath(workspaceRoot));
}

/**
 * The file an entry of a commit record names, joined to its root. Throws when the
 * entry names no file, or one a store session does not write: a path with an empty
 * segment, `..`, a segment that starts with a dot (except the manifest and the JSON
 * files in `.awp/store/`), or a segment with `\\`, `:` or a control character, which
 * other platforms read as a separator, a drive or a stream. `paths` is for tests.
 */
export function commitTarget(
  file: unknown,
  workspaceRoot: string,
  societiesDir: string,
  paths: PlatformPath = nodePath
): string {
  const { in: root, path } = (file ?? {}) as Partial<CommitFile>;
  if ((root !== "workspace" && root !== "societies") || typeof path !== "string") {
    throw new Error("an entry does not name a file");
  }
  const refused = new Error(`${JSON.stringify(path)} is not a file a store session writes`);
  const storeFile =
    root === "workspace" &&
    (path === MANIFEST_PATH || /^\.awp\/store\/[^/.][^/]*\.json$/.test(path));
  const segments = path.split("/");
  if (
    paths.isAbsolute(path) ||
    segments.some(
      (s) =>
        s === "" ||
        s === ".." ||
        (s.startsWith(".") && !storeFile) ||
        // eslint-disable-next-line no-control-regex
        /[\\:\u0000-\u001f\u007f]/.test(s)
    )
  ) {
    throw refused;
  }
  const base = root === "workspace" ? workspaceRoot : societiesDir;
  const joined = paths.join(base, ...segments);
  const rel = paths.relative(base, joined);
  if (rel === "" || rel.startsWith("..") || paths.isAbsolute(rel)) throw refused;
  return joined;
}

/**
 * Write the files of a commit, then delete the files it deletes. `failed` turns the
 * error of a file that cannot be written into the one to throw.
 */
async function applyCommit(
  files: [string, string][],
  deletes: string[],
  failed: (path: string, err: unknown) => unknown = (_path, err) => err
): Promise<void> {
  for (const [path, content] of files) {
    try {
      await atomicWriteFile(path, content);
    } catch (err: unknown) {
      throw failed(path, err);
    }
  }
  for (const path of deletes) {
    await unlink(path).catch(() => {});
  }
}

/** The message of an error, whatever was thrown */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A commit record that a session cannot finish; no session writes until it is resolved */
class InterruptedCommitError extends Error {
  constructor(record: string, reason: string, cause?: unknown) {
    super(
      `Cannot finish the interrupted commit recorded in ${record}: ${reason}. ` +
        "The record lists the files that a store session stopped after logging its events " +
        "still had to write, and no session writes to the workspace until they are written. " +
        "Fix the cause and the next writing session finishes the commit, or move the record " +
        "away to give those writes up (the files then stay behind the event log).",
      cause === undefined ? undefined : { cause }
    );
    this.name = "InterruptedCommitError";
  }
}

/**
 * Finish or drop the commit of a session that was stopped in the middle of it (see
 * `CommitRecord`). Only files a session writes can be named in the record (see
 * `commitTarget`). Whatever goes wrong is reported as an `InterruptedCommitError`.
 * The caller holds the workspace store lock.
 */
async function finishInterruptedCommit(
  workspaceRoot: string,
  societiesDir: string,
  roots: [string, string][],
  label: (path: string) => string
): Promise<void> {
  const recordPath = commitRecordPath(workspaceRoot);
  if (!(await entryExists(recordPath))) return;
  const refuse = (reason: string, cause?: unknown): never => {
    throw new InterruptedCommitError(label(recordPath), reason, cause);
  };
  try {
    const raw = await readFile(recordPath, "utf-8");
    let record: Partial<CommitRecord> | null = null;
    try {
      record = JSON.parse(raw) as Partial<CommitRecord> | null;
    } catch {
      refuse("it is not JSON");
    }
    const lastEvent = record?.lastEvent;
    if (
      typeof lastEvent?.seq !== "number" ||
      typeof lastEvent.eventHash !== "string" ||
      typeof record?.societiesRoot !== "string" ||
      !Array.isArray(record.write) ||
      !Array.isArray(record.delete) ||
      ![...record.write, ...record.delete].every((file) => typeof file?.before === "string")
    ) {
      return refuse("it is not a commit record");
    }
    const societiesRoot = resolve(societiesDir);
    if (
      record.societiesRoot !== societiesRoot &&
      [...record.write, ...record.delete].some((file) => file.in === "societies")
    ) {
      refuse(
        `it writes into the societies folder ${record.societiesRoot}, but this session's ` +
          `societies folder is ${societiesRoot}; open a writing session with that societies folder`
      );
    }
    const target = (file: unknown): string => {
      try {
        return commitTarget(file, workspaceRoot, societiesDir);
      } catch (err: unknown) {
        return refuse(errorText(err));
      }
    };
    const { write, delete: remove } = record;
    const files = write.map((file): [string, string] => {
      if (typeof file.content !== "string") refuse("an entry has no content");
      return [target(file), file.content];
    });
    const deletes = remove.map(target);
    for (const path of [...files.map(([p]) => p), ...deletes]) {
      await assertWriteContained(path, roots, label(path));
    }

    // Finished when its events are in the log, dropped when they never got there
    const log = await readFile(eventLogPath(workspaceRoot), "utf-8").catch(() => "");
    const logged = log.split("\n").some((line) => {
      if (!line.includes(lastEvent.eventHash)) return false;
      try {
        const event: unknown = JSON.parse(line);
        return (
          isIntactEvent(event) &&
          event.seq === lastEvent.seq &&
          event.eventHash === lastEvent.eventHash
        );
      } catch {
        return false;
      }
    });
    if (logged) {
      // A file that is neither as the commit found it nor as the commit writes it was
      // changed by someone else since: then nothing of the commit is written
      const changed: string[] = [];
      const expect = [
        ...files.map(([path, content], i): [string, string, string] => [
          path,
          write[i].before,
          createHash("sha256").update(content, "utf-8").digest("hex"),
        ]),
        ...deletes.map((path, i): [string, string, string] => [path, remove[i].before, ABSENT]),
      ];
      for (const [path, before, after] of expect) {
        const now = await contentHash(path).catch((err: unknown) =>
          refuse(`reading ${label(path)} failed: ${errorText(err)}`, err)
        );
        if (now !== before && now !== after) {
          changed.push(`${label(path)} is ${now}, the commit found ${before} and writes ${after}`);
        }
      }
      if (changed.length > 0) {
        refuse(
          `files changed since that commit started (SHA-256 of their content, or "${ABSENT}"): ` +
            `${changed.join("; ")}. Nothing of the commit was written. To keep the commit, put ` +
            "back what it found (remove a file it found absent); to keep the files as they are, " +
            "move the record away"
        );
      }
      await applyCommit(files, deletes, (path, err) =>
        refuse(`writing ${label(path)} failed: ${errorText(err)}`, err)
      );
    }
    await unlink(recordPath);
  } catch (err: unknown) {
    if (err instanceof InterruptedCommitError) throw err;
    refuse(errorText(err), err);
  }
}

/** The path of a workspace's event log */
function eventLogPath(workspaceRoot: string): string {
  return join(workspaceRoot, STORE_META_DIR, "events.jsonl");
}

/**
 * The events of a log, parsed and verified; none when there is no log. Throws
 * when a line is not JSON or the chain does not verify.
 */
async function readEventLog(path: string): Promise<EventRecord[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const events = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EventRecord);
  if (events.length > 0) {
    const verification = verifyEventChain(events);
    if (!verification.valid) {
      throw new Error(`EventLog integrity check failed during Markdown import: ${verification.reason}`);
    }
  }
  return events;
}

/** Is `value`, parsed from a line of the log, an event whose hash matches its fields? */
function isIntactEvent(value: unknown): value is EventRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as EventRecord).eventHash === computeEventHash(value as EventRecord)
  );
}

/**
 * The last event of a log (null for a log without events) and the line end it
 * lacks, if any; undefined when the last line is not an intact event.
 */
async function readLogTail(
  path: string
): Promise<{ head: EventRecord | null; lead: string } | undefined> {
  const last = await readLastLine(path);
  if (last === null || last.line === "") return { head: null, lead: "" };
  let event: unknown;
  try {
    event = JSON.parse(last.line);
  } catch {
    return undefined;
  }
  return isIntactEvent(event) ? { head: event, lead: last.terminated ? "" : "\n" } : undefined;
}

/**
 * Write events at the end of the log, after `lead`. One write in append mode: the
 * lines land whole or not at all. Synchronous, so that no timer of the caller runs
 * between the write and the code that follows this call.
 */
function appendEventLines(path: string, lead: string, records: EventRecord[]): void {
  appendFileSync(path, lead + records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
}

/**
 * Put events of a verified log into a session's store as they are, seq and hashes
 * included: all of them or, when an insert fails, none. A savepoint works inside and
 * outside a transaction of the store.
 */
function insertVerifiedEvents(store: SqliteStore, records: EventRecord[]): void {
  const db = store.getRawDatabase();
  const insert = db.prepare(
    `INSERT INTO awp_events (seq, timestamp, type, actor_did, payload_json, prev_hash, event_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  db.exec("SAVEPOINT awp_event_log;");
  try {
    for (const r of records) {
      insert.run(
        r.seq,
        r.timestamp,
        r.type,
        r.actorDid,
        JSON.stringify(r.payload),
        r.prevHash,
        r.eventHash
      );
    }
    db.exec("RELEASE SAVEPOINT awp_event_log;");
  } catch (err) {
    db.exec("ROLLBACK TO SAVEPOINT awp_event_log;");
    db.exec("RELEASE SAVEPOINT awp_event_log;");
    throw err;
  }
}

/**
 * Append events at the end of a workspace's event log, continuing its hash
 * chain. Only the last line of the log is read, so the cost of an append does
 * not grow with the log, unlike a store session, which loads and rewrites all of
 * it. The caller must hold the workspace store lock. Throws, and writes nothing,
 * when the last line of the log is not an intact event (see
 * `AppendEventsOptions.repairTornTail` for a line cut off by a crash).
 */
export async function appendEventLogFile(
  workspaceRoot: string,
  inputs: EventInput[],
  options: AppendEventsOptions = {}
): Promise<EventRecord[]> {
  if (inputs.length === 0) return [];
  const path = eventLogPath(workspaceRoot);
  const refuse = (): never => {
    throw new Error(`Cannot append to ${path}: its last line is not an intact event`);
  };

  let seq = 0;
  let prevHash = GENESIS_HASH;
  /** Written in front of the new lines: the line end a whole last event lacks */
  let lead = "";
  for (let repairs = 0; ; repairs++) {
    const last = await readLastLine(path);
    if (last === null || last.line === "") break;
    let event: unknown;
    try {
      event = JSON.parse(last.line);
    } catch {
      // Not an event: handled below
    }
    if (isIntactEvent(event)) {
      if (!last.terminated) {
        if (!options.repairTornTail) refuse();
        lead = "\n";
      }
      seq = event.seq;
      prevHash = event.eventHash;
      break;
    }
    // A line without its line end that is no event: cut off in the middle of a write
    if (last.terminated || !options.repairTornTail || repairs > 0) refuse();
    const savedTo = `${path}.torn-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    await writeFile(savedTo, last.line, "utf-8");
    await truncate(path, last.start);
    options.onRepair?.(savedTo);
  }

  const records: EventRecord[] = [];
  for (const input of inputs) {
    const fields = {
      seq: ++seq,
      timestamp: input.timestamp ?? new Date().toISOString(),
      type: input.type,
      actorDid: input.actorDid,
      payload: input.payload,
      prevHash,
    };
    prevHash = computeEventHash(fields);
    records.push({ ...fields, eventHash: prevHash });
  }
  await mkdir(dirname(path), { recursive: true });
  appendEventLines(path, lead, records);
  return records;
}
