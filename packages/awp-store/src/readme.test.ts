import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

// Runs every ```js block of the README as a module from the package directory, where
// "@agent-workspace/store" resolves, and compares each console.log with its `// ` comment.
const packageDir = fileURLToPath(new URL("..", import.meta.url));
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const blocks = [...readme.matchAll(/^```js\n([\s\S]*?)^```$/gm)].map((m) => m[1]);

describe("README", () => {
  it("has a usage example", () => {
    expect(blocks.length).toBeGreaterThan(0);
  });

  it.each(blocks.map((code, i) => [i + 1, code]))("example %i runs, prints what it says and cleans up", (_, code) => {
    const expected = [...code.matchAll(/^console\.log\(.*\); \/\/ (.*)$/gm)].map((m) => m[1]);
    // A temp folder of its own, to see that the example removes what it creates there
    const tmp = mkdtempSync(join(tmpdir(), "awp-readme-"));
    try {
      const stdout = execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], {
        cwd: packageDir,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: tmp },
      });
      expect(stdout.trim().split("\n")).toEqual(expected);
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
