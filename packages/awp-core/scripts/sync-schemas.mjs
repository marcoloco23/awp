/**
 * Synchronize canonical JSON schemas from `spec/schemas/` into
 * `packages/awp-core/schemas/` for package exports and publishing.
 */

import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, "..");
const srcDir = join(pkgRoot, "..", "..", "spec", "schemas");
const destDir = join(pkgRoot, "schemas");

await rm(destDir, { recursive: true, force: true });
await mkdir(destDir, { recursive: true });

const entries = await readdir(srcDir);
for (const entry of entries) {
  if (!entry.endsWith(".json")) continue;
  await copyFile(join(srcDir, entry), join(destDir, entry));
}
