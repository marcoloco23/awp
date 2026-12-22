import { readdirSync, readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { AWP_VERSION } from "./constants.js";

const repoRoot = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, repoRoot), "utf8");

interface Manifest {
  name: string;
  version: string;
  [field: string]: unknown;
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

const root = JSON.parse(read("package.json")) as Manifest;
const packages = readdirSync(new URL("packages/", repoRoot), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => JSON.parse(read(`packages/${entry.name}/package.json`)) as Manifest);

describe("package versions", () => {
  it("finds the workspace packages", () => {
    expect(packages.map((pkg) => pkg.name)).toContain("@agent-workspace/core");
  });

  it.each(packages)("$name has the root version", (pkg) => {
    expect(pkg.version).toBe(root.version);
  });

  it.each(packages)("$name pins internal dependencies to the root version", (pkg) => {
    const internal = DEPENDENCY_FIELDS.flatMap((field) =>
      Object.entries((pkg[field] ?? {}) as Record<string, string>)
    ).filter(([name]) => name.startsWith("@agent-workspace/"));

    for (const [name, range] of internal) {
      expect(`${name}@${range}`).toBe(`${name}@^${root.version}`);
    }
  });
});

describe("format version", () => {
  it("is the version stated in the header of spec/awp-spec.md", () => {
    const header = read("spec/awp-spec.md").match(/^\*\*Version:\*\* (\S+)/m);
    expect(header?.[1]).toBe(AWP_VERSION);
  });

  const subSpecs = ["smp/smp", "rdp/rdp", "cdp/cdp", "ogp/ogp", "experiment/experiment"].map(
    (name) => `spec/${name}-spec.md`
  );

  it.each(subSpecs)("is the AWP Version stated in %s", (spec) => {
    const line = read(spec).match(/^\*\*AWP Version:\*\* (\S+)/m);
    expect(line?.[1]).toBe(AWP_VERSION);
  });

  it("is the awp value in every example and field table of the specs", () => {
    const stated = ["spec/awp-spec.md", ...subSpecs].flatMap((spec) =>
      [...read(spec).matchAll(/(?:\bawp"?: |AWP version \(`)"([^"]+)"/g)].map(
        (match) => `${spec}: ${match[1]}`
      )
    );
    expect(stated.length).toBeGreaterThan(0);
    expect(stated.filter((entry) => !entry.endsWith(`: ${AWP_VERSION}`))).toEqual([]);
  });
});
