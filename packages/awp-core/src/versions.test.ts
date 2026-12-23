import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { AWP_VERSION } from "./constants.js";

const repoRoot = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, repoRoot), "utf8");

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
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

describe("license", () => {
  const license = read("LICENSE");

  it("is the Apache License 2.0", () => {
    expect(license).toContain("Apache License\n                           Version 2.0, January 2004");
    expect(root.license).toBe("Apache-2.0");
  });

  // npm packs a LICENSE only from the package's own directory
  it.each(packages.filter((pkg) => !pkg.private))("$name ships the same LICENSE", (pkg) => {
    const dir = pkg.name.replace("@agent-workspace/", "awp-");
    expect(pkg.license).toBe("Apache-2.0");
    expect(read(`packages/${dir}/LICENSE`)).toBe(license);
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

describe("reported versions", () => {
  const cli = fileURLToPath(new URL("packages/awp-cli/dist/index.js", repoRoot));
  const mcp = fileURLToPath(new URL("packages/awp-mcp-server/dist/index.js", repoRoot));

  it("awp --version reports the package version, then the format version", () => {
    const out = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
    expect(out.trim()).toBe(`${root.version} (format ${AWP_VERSION})`);
  });

  it("the MCP server reports the package version in serverInfo", async () => {
    const child = spawn(process.execPath, [mcp], {
      cwd: tmpdir(),
      stdio: ["pipe", "pipe", "ignore"],
    });
    try {
      const reply = new Promise<string>((resolve, reject) => {
        let buffer = "";
        child.stdout.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          const line = buffer.split("\n").find((l) => l.includes('"id":1'));
          if (line) resolve(line);
        });
        child.on("exit", () => reject(new Error(`server exited: ${buffer}`)));
      });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "versions-test", version: "0.0.0" },
          },
        }) + "\n"
      );
      const message = JSON.parse(await reply) as { result: { serverInfo: { version: string } } };
      expect(message.result.serverInfo.version).toBe(root.version);
    } finally {
      child.kill();
    }
  });
});
