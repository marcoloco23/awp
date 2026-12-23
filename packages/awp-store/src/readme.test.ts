import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

  it.each(blocks.map((code, i) => [i + 1, code]))("example %i runs and prints what it says", (_, code) => {
    const expected = [...code.matchAll(/^console\.log\(.*\); \/\/ (.*)$/gm)].map((m) => m[1]);
    const stdout = execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], {
      cwd: packageDir,
      encoding: "utf8",
    });
    expect(stdout.trim().split("\n")).toEqual(expected);
  });
});
