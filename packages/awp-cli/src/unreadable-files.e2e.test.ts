/**
 * CLI behaviour around files the store cannot read: writes refuse instead of
 * replacing them, and `validate` / `status` say so.
 */

import { beforeAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import { cp, lstat, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runCli, CLI_PATH } from "./helpers/cli.js";

const TEMPLATES_DIR = resolve(import.meta.dirname, "..", "..", "..", "templates");
const BROKEN =
  '---\ntype: [unclosed\nid: "no end quote\n---\n\nHand-written notes that must survive.\n';

let WS: string;

beforeAll(() => {
  if (!existsSync(CLI_PATH)) {
    throw new Error(`CLI not built at ${CLI_PATH}.`);
  }
});

beforeEach(async () => {
  WS = join(
    await realpath(tmpdir()),
    `awp-unreadable-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(WS, { recursive: true });
});

afterEach(async () => {
  await rm(WS, { recursive: true, force: true });
});

async function put(rel: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(join(WS, rel)), { recursive: true });
  await writeFile(join(WS, rel), content);
}

const today = () => new Date().toISOString().split("T")[0];

describe("CLI — writes never replace a file that could not be read", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("memory log refuses when today's file has broken YAML", async () => {
    const rel = `memory/${today()}.md`;
    await put(rel, BROKEN);

    const r = await runCli(["memory", "log", "new entry"], WS);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`^Error: .*${rel}.*could not be read`, "m"));
    expect(r.stderr).not.toMatch(/^\s+at /m);
    expect(await readFile(join(WS, rel), "utf-8")).toBe(BROKEN);
  });

  it("artifact create refuses over an unreadable artifact, and still creates another one", async () => {
    await put("artifacts/foo.md", BROKEN);

    const r = await runCli(["artifact", "create", "foo", "-t", "Foo"], WS);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^Error: .*artifacts\/foo\.md.*could not be read/m);
    expect(await readFile(join(WS, "artifacts/foo.md"), "utf-8")).toBe(BROKEN);

    const other = await runCli(["artifact", "create", "bar", "-t", "Bar"], WS);
    expect(other.code).toBe(0);
    expect(existsSync(join(WS, "artifacts/bar.md"))).toBe(true);
    expect(await readFile(join(WS, "artifacts/foo.md"), "utf-8")).toBe(BROKEN);
  });

  it("task create and project create keep refusing over an unreadable file", async () => {
    await runCli(["project", "create", "p1", "-t", "P1"], WS);
    await put("projects/p1/tasks/t1.md", BROKEN);
    await put("projects/p2.md", BROKEN);

    const task = await runCli(["task", "create", "p1", "t1", "-t", "T1"], WS);
    expect(task.code).toBe(1);
    expect(task.stderr).toContain("projects/p1/tasks/t1.md");
    expect(await readFile(join(WS, "projects/p1/tasks/t1.md"), "utf-8")).toBe(BROKEN);

    const project = await runCli(["project", "create", "p2", "-t", "P2"], WS);
    expect(project.code).toBe(1);
    expect(project.stderr).toContain("projects/p2.md");
    expect(await readFile(join(WS, "projects/p2.md"), "utf-8")).toBe(BROKEN);
  });

  it("memory log appends to a day file whose frontmatter follows a blank line", async () => {
    const rel = `memory/${today()}.md`;
    await put(
      rel,
      `\n---\nawp: "1.0.0"\ntype: memory-daily\ndate: ${today()}\nentries:\n  - time: "09:00"\n    content: first entry\n---\n\n# ${today()}\n\n- **09:00** — first entry\n`
    );

    const r = await runCli(["memory", "log", "second entry"], WS);
    expect(r.code).toBe(0);
    const raw = await readFile(join(WS, rel), "utf-8");
    expect(raw.match(/^---$/gm)).toHaveLength(2);
    expect(raw).toContain("content: first entry");
    expect(raw).toContain("content: second entry");
    expect(raw).toContain("- **09:00** — first entry");
  });
});

describe("CLI — validate and status report files that could not be read", () => {
  beforeEach(async () => {
    await runCli(["init", ".", "--with-examples"], WS);
  });

  for (const rel of [
    "artifacts/foo.md",
    "swarms/hive.md",
    "contracts/deal.md",
    "reputation/bob.md",
    "organizations/acme.md",
    "projects/p9.md",
    "projects/p9/tasks/t1.md",
    "memory/2026-01-01.md",
    "MEMORY.md",
  ]) {
    it(`validate fails with a reason for an unparseable ${rel}`, async () => {
      await put(rel, BROKEN);
      const r = await runCli(["validate"], WS);
      expect(r.stdout).toMatch(new RegExp(`\\[FAIL\\] ${rel.replace(/[.]/g, "\\.")} — .+`));
      expect(r.stdout).toContain("Validation FAILED");
      expect(r.stdout).not.toContain("Validation PASSED");
      expect(r.code).toBe(1);

      const quick = await runCli(["validate", "--quick"], WS);
      expect(quick.stdout).toMatch(new RegExp(`\\[FAIL\\] ${rel.replace(/[.]/g, "\\.")} — .+`));
      expect(quick.code).toBe(1);
    });
  }

  it("a file without any frontmatter in a record directory is a warning, and stays protected", async () => {
    const files = [
      "artifacts/README.md",
      "artifacts/notes.md",
      "contracts/TEMPLATE.md",
      "projects/example-project/tasks/notes.md",
    ];
    for (const rel of files) await put(rel, "Just notes.\n");

    for (const args of [["validate"], ["validate", "--quick"]]) {
      const r = await runCli(args, WS);
      for (const rel of files) {
        expect(r.stdout.split(rel)).toHaveLength(2);
        expect(r.stdout).toContain(`[WARN] ${rel} — not an AWP record, left untouched`);
      }
      expect(r.stdout).not.toContain("[FAIL]");
      expect(r.stdout).toContain("Validation PASSED");
      expect(r.code).toBe(0);
    }

    const status = await runCli(["status"], WS);
    expect(status.stdout).toMatch(/\[WARN\] 4 files in record directories are not AWP records/);
    expect(status.stdout).not.toMatch(/could not be read/);

    const create = await runCli(["artifact", "create", "notes", "-t", "Notes"], WS);
    expect(create.code).toBe(1);
    expect(create.stderr).toMatch(/^Error: Refusing to overwrite artifacts\/notes\.md/m);
    expect(await readFile(join(WS, "artifacts/notes.md"), "utf-8")).toBe("Just notes.\n");
  });

  it("frontmatter without the directory's type, and undecodable content, fail validation", async () => {
    await put("artifacts/untyped.md", "---\ntitle: no type\n---\nNotes.\n");
    await put("artifacts/other.md", "---\ntype: task\n---\nNotes.\n");
    await put("artifacts/nul.md", "---\ntype: knowledge-artifact\n---\nbefore\0after\n");
    await put("artifacts/latin1.md", Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const r = await runCli(["validate"], WS);
    expect(r.stdout).toMatch(
      /\[FAIL\] artifacts\/untyped\.md — not loaded: frontmatter type is missing/
    );
    expect(r.stdout).toMatch(
      /\[FAIL\] artifacts\/other\.md — not loaded: frontmatter type is "task"/
    );
    expect(r.stdout).toMatch(/\[FAIL\] artifacts\/nul\.md — not loaded: .*NUL/);
    expect(r.stdout).toMatch(/\[FAIL\] artifacts\/latin1\.md — not loaded: .*UTF-8/);
    for (const name of ["untyped", "other", "nul", "latin1"]) {
      expect(r.stdout.split(`artifacts/${name}.md`)).toHaveLength(2);
    }
    expect(r.code).toBe(1);
  });

  it("validate fails for the second of two artifacts with the same id", async () => {
    const example = await readFile(join(WS, "artifacts", "example-research.md"), "utf-8");
    await put("artifacts/zzz-copy.md", example);
    const r = await runCli(["validate"], WS);
    expect(r.stdout).toMatch(/\[FAIL\] artifacts\/zzz-copy\.md — not loaded: duplicate id/);
    expect(r.code).toBe(1);
  });

  it("validate checks swarms/ against the swarm schema", async () => {
    const created = await runCli(["swarm", "create", "hive", "-n", "Hive", "-g", "Goal"], WS);
    expect(created.code).toBe(0);
    const ok = await runCli(["validate"], WS);
    expect(ok.stdout).toContain("[PASS] swarms/hive.md");
    expect(ok.code).toBe(0);

    const raw = await readFile(join(WS, "swarms/hive.md"), "utf-8");
    await put("swarms/hive.md", raw.replace(/^status: .*$/m, "status: not-a-status"));
    const bad = await runCli(["validate"], WS);
    expect(bad.stdout).toContain("[FAIL] swarms/hive.md");
    expect(bad.code).toBe(1);
  });

  it("an artifact whose frontmatter follows a blank line validates and is listed", async () => {
    const example = await readFile(join(WS, "artifacts", "example-research.md"), "utf-8");
    await put("artifacts/example-research.md", `\n${example}`);
    const r = await runCli(["validate"], WS);
    expect(r.stdout).toContain("[PASS] artifacts/example-research.md");
    expect(r.code).toBe(0);
    expect((await runCli(["artifact", "list"], WS)).stdout).toContain("example-research");
  });

  it("status health warns with the number of unreadable files", async () => {
    const healthy = await runCli(["status"], WS);
    expect(healthy.stdout).not.toMatch(/could not be read/);

    await put("artifacts/foo.md", BROKEN);
    await put("swarms/hive.md", BROKEN);
    const r = await runCli(["status"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("All systems nominal");
    expect(r.stdout).toMatch(/\[WARN\] 2 files could not be read/);

    const json = JSON.parse((await runCli(["status", "--json"], WS)).stdout);
    expect(json.health.status).toBe("warnings");
    expect(json.health.warnings.join("\n")).toMatch(/2 files could not be read/);
  });
});

describe("CLI — content is never dropped or replaced unseen", () => {
  beforeEach(async () => {
    await runCli(["init", ".", "--with-examples"], WS);
  });

  it("memory log keeps the text between two rules in a day file without frontmatter", async () => {
    const rel = `memory/${today()}.md`;
    const original =
      "\n---\nShopping list and private notes\nsecond line\n---\n\nrest of my notes\n";
    await put(rel, original);

    expect((await runCli(["validate"], WS)).code).toBe(0);
    const r = await runCli(["memory", "log", "hello"], WS);
    expect(r.code).toBe(0);
    const after = await readFile(join(WS, rel), "utf-8");
    expect(after).toContain(original);
    expect(after).toContain("hello");
  });

  it("an unrelated artifact create leaves an artifact with a NUL byte or Latin-1 bytes byte-identical", async () => {
    const example = await readFile(join(WS, "artifacts", "example-research.md"));
    const nul = Buffer.concat([example, Buffer.from("tail\0more tail after the NUL\n")]);
    const latin1 = Buffer.concat([example, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])]);
    await put("artifacts/with-nul.md", nul);
    await put("artifacts/with-latin1.md", latin1);
    await rm(join(WS, "artifacts", "example-research.md"));

    const r = await runCli(["artifact", "create", "unrelated-new", "-t", "New"], WS);
    expect(r.code).toBe(0);
    expect(nul.equals(await readFile(join(WS, "artifacts/with-nul.md")))).toBe(true);
    expect(latin1.equals(await readFile(join(WS, "artifacts/with-latin1.md")))).toBe(true);
  });

  it("memory log refuses a binary day file", async () => {
    const rel = `memory/${today()}.md`;
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0d]);
    await put(rel, bytes);
    const r = await runCli(["memory", "log", "hello"], WS);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`^Error: Refusing to overwrite ${rel}`, "m"));
    expect(bytes.equals(await readFile(join(WS, rel)))).toBe(true);
  });

  it("artifact create does not replace a dangling symlink", async () => {
    await symlink(join(WS, "nowhere", "target.md"), join(WS, "artifacts", "linked.md"));
    const r = await runCli(["artifact", "create", "linked", "-t", "Linked"], WS);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(
      /^Error: Refusing to overwrite artifacts\/linked\.md.*dangling symbolic link/m
    );
    expect((await lstat(join(WS, "artifacts", "linked.md"))).isSymbolicLink()).toBe(true);
  });

  it("contract evaluate stops before saving when the delegate's profile is unreadable", async () => {
    const create = await runCli(
      [
        "contract",
        "create",
        "job",
        "--delegate",
        "did:awp:bob",
        "--delegate-slug",
        "bob",
        "--description",
        "Job",
      ],
      WS
    );
    expect(create.code).toBe(0);
    await put("reputation/bob.md", BROKEN);
    const contractBefore = await readFile(join(WS, "contracts/job.md"), "utf-8");
    const scores = [
      "--completeness",
      "0.9",
      "--accuracy",
      "0.9",
      "--clarity",
      "0.9",
      "--timeliness",
      "0.9",
    ];

    const r = await runCli(["contract", "evaluate", "job", ...scores], WS);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(
      /^Error: Refusing to overwrite reputation\/bob\.md.*could not be read/m
    );
    expect(r.stdout).not.toContain("Evaluated");
    expect(await readFile(join(WS, "contracts/job.md"), "utf-8")).toBe(contractBefore);
    expect(await readFile(join(WS, "reputation/bob.md"), "utf-8")).toBe(BROKEN);

    // Without the unreadable file the evaluation goes through as before
    await rm(join(WS, "reputation/bob.md"));
    const ok = await runCli(["contract", "evaluate", "job", ...scores], WS);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("Evaluated contracts/job.md");
  });

  it("sync pull refuses to import over an unreadable local artifact and says so", async () => {
    const remote = join(WS, "..", `${WS.split("/").pop()}-remote`);
    await mkdir(remote, { recursive: true });
    try {
      await runCli(["init", ".", "--with-examples"], remote);
      await runCli(["artifact", "create", "extra", "-t", "Extra"], remote);
      await put("artifacts/extra.md", BROKEN);
      expect(
        (await runCli(["sync", "remote", "add", "peer", remote, "--transport", "local-fs"], WS))
          .code
      ).toBe(0);

      const diff = await runCli(["sync", "diff", "peer"], WS);
      expect(diff.stdout).not.toMatch(/import\s+extra/);

      const r = await runCli(["sync", "pull", "peer"], WS);
      // Exit code 2: the pull ran, and a file was refused
      expect(r.code).toBe(2);
      expect(r.stdout).toMatch(/Refused:\s+extra — Local artifacts\/extra\.md could not be read/);
      expect(r.stdout).toMatch(/Pulled \d+ artifact\(s\) from "peer", 1 refused\./);
      expect(r.stdout).toContain("1 artifact(s) not pulled");
      expect(r.stdout).not.toContain("Already up to date");
      expect(await readFile(join(WS, "artifacts/extra.md"), "utf-8")).toBe(BROKEN);
    } finally {
      await rm(remote, { recursive: true, force: true });
    }
  });

  it("sync push refuses to write over an unreadable remote artifact and says so", async () => {
    const remote = join(WS, "..", `${WS.split("/").pop()}-remote`);
    await mkdir(remote, { recursive: true });
    try {
      await runCli(["init", "."], remote);
      await writeFile(join(remote, "artifacts", "extra.md"), BROKEN);
      await runCli(["artifact", "create", "extra", "-t", "Extra"], WS);
      expect(
        (await runCli(["sync", "remote", "add", "peer", remote, "--transport", "local-fs"], WS))
          .code
      ).toBe(0);

      const r = await runCli(["sync", "push", "peer"], WS);
      expect(r.code).toBe(2);
      expect(r.stdout).toMatch(/Refused: extra — Remote artifacts\/extra\.md could not be read/);
      expect(r.stdout).toMatch(/Pushed \d+ artifact\(s\) to "peer", 1 refused\./);
      expect(r.stdout).toContain("1 artifact(s) not pushed");
      expect(r.stdout).not.toContain("Nothing to push");
      expect(await readFile(join(remote, "artifacts/extra.md"), "utf-8")).toBe(BROKEN);

      // Nothing refused: exit code 0
      await rm(join(remote, "artifacts", "extra.md"));
      const ok = await runCli(["sync", "push", "peer"], WS);
      expect(ok.code).toBe(0);
      expect(ok.stdout).toContain('Pushed 1 artifact(s) to "peer", 0 refused.');
      expect(ok.stdout).toContain("  Pushed: extra");
    } finally {
      await rm(remote, { recursive: true, force: true });
    }
  });

  it("sync pull-signals and push-signals report an unreadable profile and exit with 2", async () => {
    const remote = join(WS, "..", `${WS.split("/").pop()}-remote`);
    await mkdir(remote, { recursive: true });
    try {
      await runCli(["init", "."], remote);
      await runCli(
        [
          "reputation",
          "signal",
          "ext",
          "--agent-did",
          "did:awp:ext",
          "--agent-name",
          "Ext",
          "--dimension",
          "reliability",
          "--score",
          "0.8",
        ],
        remote
      );
      await writeFile(join(remote, "reputation", "broken.md"), BROKEN);
      await writeFile(join(remote, "reputation", "README.md"), "About these profiles.\n");
      expect(
        (await runCli(["sync", "remote", "add", "peer", remote, "--transport", "local-fs"], WS))
          .code
      ).toBe(0);

      const pull = await runCli(["sync", "pull-signals", "peer"], WS);
      expect(pull.code).toBe(2);
      expect(pull.stdout).toContain('Imported 1 reputation signal(s) from "peer".');
      expect(pull.stdout).toMatch(/Unreadable: remote:reputation\/broken\.md/);
      expect(pull.stdout).toMatch(/Not a record, skipped: remote:reputation\/README\.md/);

      await rm(join(remote, "reputation", "broken.md"));
      const again = await runCli(["sync", "pull-signals", "peer"], WS);
      expect(again.code).toBe(0);
      expect(again.stdout).toContain('Imported 0 reputation signal(s) from "peer".');
    } finally {
      await rm(remote, { recursive: true, force: true });
    }
  });

  for (const [label, content] of [
    ["has no frontmatter", "# Identity\n\nHand-written.\n"],
    ["is empty", ""],
    ["is binary", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0d])],
    ["has broken YAML", BROKEN],
    ["is another kind of document", "---\ntype: soul\n---\n\nNot an identity.\n"],
  ] as const) {
    it(`identity generate refuses when IDENTITY.md ${label}`, async () => {
      const bytes = Buffer.from(content);
      await put("IDENTITY.md", bytes);
      const manifestBefore = await readFile(join(WS, ".awp/workspace.json"), "utf-8");

      const r = await runCli(["identity", "generate"], WS);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(
        /^Error: IDENTITY\.md exists but is not a readable AWP identity document/m
      );
      expect(r.stderr).not.toMatch(/^\s+at /m);
      expect(bytes.equals(await readFile(join(WS, "IDENTITY.md")))).toBe(true);
      expect(await readFile(join(WS, ".awp/workspace.json"), "utf-8")).toBe(manifestBefore);
      expect(existsSync(join(WS, ".awp/private-key.pem"))).toBe(false);
    });
  }
});

describe("CLI — healthy workspaces stay clean", () => {
  it("init, init --with-examples and templates/clawd validate with nothing skipped", async () => {
    for (const setup of ["init", "examples", "clawd"]) {
      const dir = join(WS, setup);
      await mkdir(dir, { recursive: true });
      if (setup === "clawd") {
        await cp(join(TEMPLATES_DIR, "clawd"), dir, { recursive: true });
      } else {
        await runCli(["init", ".", ...(setup === "examples" ? ["--with-examples"] : [])], dir);
      }
      const r = await runCli(["validate"], dir);
      expect(r.stdout, setup).not.toMatch(/not loaded|\[FAIL\]/);
      expect(r.stdout, setup).toContain("Validation PASSED");
      expect(r.code, setup).toBe(0);
      expect((await runCli(["status"], dir)).stdout, setup).not.toMatch(/could not be read/);
    }
  });
});
