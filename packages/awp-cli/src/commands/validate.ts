import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  REQUIRED_FILES,
  ALL_WORKSPACE_FILES,
  ARTIFACTS_DIR,
  REPUTATION_DIR,
  CONTRACTS_DIR,
  PROJECTS_DIR,
  ORGANIZATIONS_DIR,
  SWARMS_DIR,
} from "@agent-workspace/core";
import { SqliteStore, importMarkdown } from "@agent-workspace/store";
import { loadManifest } from "../lib/workspace.js";
import { requireWorkspaceRoot } from "../lib/cli-utils.js";
import { parseWorkspaceFile } from "../lib/frontmatter.js";
import { validateFrontmatter, validateManifest } from "../lib/schema.js";

/**
 * Scan a directory for .md files and validate each against its schema.
 * Returns the number of errors found. Every path that got a [FAIL] line is added to
 * `failed`; a file without a frontmatter type is left to the unloadable-files report.
 */
async function validateDirectory(
  root: string,
  relativeDir: string,
  _label: string,
  failed: Set<string>
): Promise<{ errors: number; checked: number }> {
  const dir = join(root, relativeDir);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    // Directory doesn't exist — nothing to validate
    return { errors: 0, checked: 0 };
  }

  const mdFiles = files.filter((f) => f.endsWith(".md")).sort();
  let errors = 0;
  let checked = 0;

  for (const f of mdFiles) {
    const relPath = `${relativeDir}/${f}`;
    try {
      const parsed = await parseWorkspaceFile(join(dir, f));
      const fm = parsed.frontmatter;

      if (!fm.type) continue;

      checked++;
      const result = await validateFrontmatter(fm.type, fm as unknown as Record<string, unknown>);
      if (result.valid) {
        console.log(`  [PASS] ${relPath}`);
      } else {
        console.log(`  [FAIL] ${relPath}`);
        result.errors.forEach((e) => console.log(`         ${e}`));
        errors++;
        failed.add(relPath);
      }
    } catch (err) {
      console.log(`  [FAIL] ${relPath} — unreadable: ${firstLine(err)}`);
      errors++;
      failed.add(relPath);
    }
  }

  return { errors, checked };
}

/**
 * Scan nested task directories under projects/.
 * Structure: projects/<slug>/tasks/<task>.md
 */
async function validateProjectTasks(
  root: string,
  failed: Set<string>
): Promise<{ errors: number; checked: number }> {
  const projectsDir = join(root, PROJECTS_DIR);
  let projectDirs: string[];
  try {
    const entries = await readdir(projectsDir, { withFileTypes: true });
    projectDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    // Projects directory doesn't exist — no tasks to validate
    return { errors: 0, checked: 0 };
  }

  let totalErrors = 0;
  let totalChecked = 0;

  for (const pDir of projectDirs) {
    const tasksRel = `${PROJECTS_DIR}/${pDir}/tasks`;
    const result = await validateDirectory(root, tasksRel, "task", failed);
    totalErrors += result.errors;
    totalChecked += result.checked;
  }

  return { errors: totalErrors, checked: totalChecked };
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0].replace(/:$/, "");
}

/**
 * Load the workspace the way every command does and return the files that exist but
 * were left out: unparseable frontmatter, a missing or unexpected type, a duplicate
 * id, a name that is not a safe path segment.
 */
export async function findUnloadableFiles(
  root: string
): Promise<{ path: string; reason: string }[]> {
  const store = new SqliteStore({ path: ":memory:" });
  await store.initialize();
  try {
    const summary = await importMarkdown(root, store, {
      sections: [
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
      ],
    });
    return summary.skipped;
  } finally {
    await store.close();
  }
}

export async function validateCommand(options?: { quick?: boolean }): Promise<void> {
  const root = await requireWorkspaceRoot();

  console.log(`Validating workspace at ${root}...\n`);
  let hasErrors = false;
  /** Paths that already have a [FAIL] line, so the unloadable-files report adds no second one */
  const failed = new Set<string>();

  // 1. Validate manifest
  try {
    const manifest = await loadManifest(root);
    const result = await validateManifest(manifest as unknown as Record<string, unknown>);
    if (result.valid) {
      console.log("  [PASS] .awp/workspace.json");
    } else {
      console.log("  [FAIL] .awp/workspace.json");
      result.errors.forEach((e) => console.log(`         ${e}`));
      hasErrors = true;
    }
  } catch (err) {
    console.log(`  [FAIL] .awp/workspace.json — ${err}`);
    hasErrors = true;
  }

  // 2. Validate required files
  for (const file of REQUIRED_FILES) {
    const path = join(root, file);
    try {
      const parsed = await parseWorkspaceFile(path);
      const fm = parsed.frontmatter;

      if (!fm.awp) {
        console.log(`  [FAIL] ${file} — missing 'awp' field in frontmatter`);
        hasErrors = true;
        continue;
      }
      if (!fm.type) {
        console.log(`  [FAIL] ${file} — missing 'type' field in frontmatter`);
        hasErrors = true;
        continue;
      }

      const result = await validateFrontmatter(fm.type, fm as unknown as Record<string, unknown>);
      if (result.valid) {
        console.log(`  [PASS] ${file}`);
      } else {
        console.log(`  [FAIL] ${file}`);
        result.errors.forEach((e) => console.log(`         ${e}`));
        hasErrors = true;
      }
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException)?.code === "ENOENT";
      const why = missing ? "file not found" : `unreadable: ${firstLine(err)}`;
      console.log(`  [FAIL] ${file} — ${why}`);
      hasErrors = true;
      failed.add(file);
    }
  }

  // 3. Validate optional files (if they exist)
  for (const file of ALL_WORKSPACE_FILES) {
    if ((REQUIRED_FILES as readonly string[]).includes(file)) continue;
    const path = join(root, file);
    try {
      const parsed = await parseWorkspaceFile(path);
      const fm = parsed.frontmatter;

      if (fm.awp && fm.type) {
        const result = await validateFrontmatter(fm.type, fm as unknown as Record<string, unknown>);
        if (result.valid) {
          console.log(`  [PASS] ${file}`);
        } else {
          console.log(`  [WARN] ${file}`);
          result.errors.forEach((e) => console.log(`         ${e}`));
        }
      } else {
        console.log(`  [SKIP] ${file} — no AWP frontmatter`);
      }
    } catch {
      // Optional file doesn't exist — fine
    }
  }

  // 4. Scan content directories (unless --quick)
  if (!options?.quick) {
    // Artifacts
    const artResult = await validateDirectory(root, ARTIFACTS_DIR, "artifact", failed);
    if (artResult.errors > 0) hasErrors = true;

    // Reputation profiles
    const repResult = await validateDirectory(root, REPUTATION_DIR, "reputation", failed);
    if (repResult.errors > 0) hasErrors = true;

    // Contracts
    const conResult = await validateDirectory(root, CONTRACTS_DIR, "contract", failed);
    if (conResult.errors > 0) hasErrors = true;

    // Projects
    const projResult = await validateDirectory(root, PROJECTS_DIR, "project", failed);
    if (projResult.errors > 0) hasErrors = true;

    // Tasks (nested under project dirs)
    const taskResult = await validateProjectTasks(root, failed);
    if (taskResult.errors > 0) hasErrors = true;

    // Organizations (OGP)
    const orgResult = await validateDirectory(root, ORGANIZATIONS_DIR, "organization", failed);
    if (orgResult.errors > 0) hasErrors = true;

    // Swarms
    const swarmResult = await validateDirectory(root, SWARMS_DIR, "swarm", failed);
    if (swarmResult.errors > 0) hasErrors = true;

    const totalScanned =
      artResult.checked +
      repResult.checked +
      conResult.checked +
      projResult.checked +
      taskResult.checked +
      orgResult.checked +
      swarmResult.checked;
    if (totalScanned > 0) {
      console.log(`\n  Scanned ${totalScanned} content file(s).`);
    }
  }

  // Files the store cannot load would otherwise be invisible. Also with --quick: the
  // files are only parsed here, not checked against their schemas.
  const skipped = await findUnloadableFiles(root);
  for (const { path, reason } of skipped) {
    if (failed.has(path)) continue;
    console.log(`  [FAIL] ${path} — not loaded: ${reason}`);
  }
  if (skipped.length > 0) hasErrors = true;

  console.log("");
  if (hasErrors) {
    console.log("Validation FAILED. Fix the errors above.");
    process.exit(1);
  } else {
    console.log("Validation PASSED.");
  }
}
