/**
 * `awp status` and `awp validate` say when a store session was stopped in the middle
 * of a commit: until the next writing session finishes it, files can be one step
 * behind the event log.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, CLI_PATH } from "./helpers/cli.js";

let WS: string;

beforeAll(() => {
  if (!existsSync(CLI_PATH)) throw new Error(`CLI not built at ${CLI_PATH}.`);
});

beforeEach(async () => {
  WS = join(
    await realpath(tmpdir()),
    `awp-interrupted-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(WS, { recursive: true });
  await runCli(["init", "."], WS);
});

afterEach(async () => {
  await rm(WS, { recursive: true, force: true });
});

describe("CLI — an interrupted commit", () => {
  it("is not mentioned when there is none", async () => {
    expect((await runCli(["status"], WS)).stdout).not.toMatch(/interrupted commit/);
    expect((await runCli(["validate"], WS)).stdout).not.toMatch(/interrupted commit/);
  });

  it("is reported in one line by status and validate", async () => {
    await mkdir(join(WS, ".awp", "store"), { recursive: true });
    await writeFile(join(WS, ".awp", "store", "commit.json"), "{}\n");

    const status = await runCli(["status"], WS);
    expect(status.stdout).toMatch(
      /^ {2}\[WARN\] .*interrupted commit.*\.awp\/store\/commit\.json/m
    );

    const validate = await runCli(["validate"], WS);
    expect(validate.code).toBe(0);
    expect(validate.stdout).toMatch(
      /^ {2}\[WARN\] \.awp\/store\/commit\.json — .*interrupted commit/m
    );
  });
});
