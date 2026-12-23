import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import {
  mkdir,
  rm,
  realpath,
  readFile,
  writeFile,
  access,
  appendFile,
  chmod,
  cp,
  readdir,
  stat,
  symlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, readdirSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { getSchemaPath } from "@agent-workspace/core";
import { keyPairFromPrivatePem, parseDocument } from "@agent-workspace/utils";
import { Ajv2020 } from "ajv/dist/2020.js";
import { runCli, CLI_PATH } from "./helpers/cli.js";

const TEMPLATES_DIR = resolve(import.meta.dirname, "..", "..", "..", "templates");

let WS: string;
let scratchRoot: string;

beforeAll(async () => {
  if (!existsSync(CLI_PATH)) {
    throw new Error(
      `CLI not built at ${CLI_PATH}. Run \`npm run build --workspace=@agent-workspace/cli\` first.`
    );
  }
});

beforeEach(async () => {
  const base = await realpath(tmpdir());
  scratchRoot = join(base, `awp-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scratchRoot, { recursive: true });
  WS = scratchRoot;
});

afterEach(async () => {
  if (scratchRoot) {
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

/** stderr without Node's experimental warnings, so a stack trace shows up as extra lines */
function errorLines(stderr: string): string[] {
  return stderr.split("\n").filter((l) => l && !/ExperimentalWarning|--trace-warnings/.test(l));
}

describe("CLI E2E — workspace bootstrap", () => {
  it("init creates a valid workspace", async () => {
    const r = await runCli(["init", "."], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("AWP workspace initialized");
    await access(join(WS, ".awp", "workspace.json"));
    await access(join(WS, "IDENTITY.md"));
    await access(join(WS, "SOUL.md"));
    await access(join(WS, "USER.md"));
    await access(join(WS, "AGENTS.md"));
    await access(join(WS, "TOOLS.md"));
    await access(join(WS, "HEARTBEAT.md"));
  });

  it("init keeps existing optional files and validate/status note missing ones without a warning", async () => {
    await writeFile(join(WS, "TOOLS.md"), "# My tools\n");
    await runCli(["init", "."], WS);
    expect(await readFile(join(WS, "TOOLS.md"), "utf-8")).toBe("# My tools\n");

    const fresh = await runCli(["validate"], WS);
    expect(fresh.code).toBe(0);
    expect(fresh.stdout).toMatch(/\[PASS\] AGENTS\.md/);
    expect(fresh.stdout).toMatch(/\[PASS\] HEARTBEAT\.md/);
    expect(fresh.stdout).not.toContain("missing");
    expect((await runCli(["status"], WS)).stdout).toContain("All systems nominal");

    await rm(join(WS, "AGENTS.md"));
    await rm(join(WS, "HEARTBEAT.md"));
    const r = await runCli(["validate"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("[INFO] AGENTS.md — optional file not present");
    expect(r.stdout).toContain("[INFO] HEARTBEAT.md — optional file not present");
    expect(r.stdout).not.toContain("[WARN]");
    expect(r.stdout).toContain("Validation PASSED");
    const status = await runCli(["status", "--json"], WS);
    expect(status.code).toBe(0);
    const health = JSON.parse(status.stdout).health;
    expect(health).toMatchObject({ status: "healthy", warnings: [] });
    expect(health.notes).toEqual(["Optional files not present: AGENTS.md, HEARTBEAT.md"]);
    const text = await runCli(["status"], WS);
    expect(text.stdout).toContain("All systems nominal");
    expect(text.stdout).toContain("[INFO] Optional files not present: AGENTS.md, HEARTBEAT.md");
  });

  it("init --with-examples creates example files", async () => {
    const r = await runCli(["init", ".", "--with-examples"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Example files created");
    await access(join(WS, "artifacts", "example-research.md"));
    await access(join(WS, "projects", "example-project.md"));
  });

  it("validate passes on a fresh workspace", async () => {
    await runCli(["init", "."], WS);
    const r = await runCli(["validate"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Validation PASSED");
  });

  it("validate fails and names a file the store cannot load because of its name", async () => {
    await runCli(["init", ".", "--with-examples"], WS);
    const example = await readFile(join(WS, "artifacts", "example-research.md"), "utf-8");
    // A legacy name that is still a safe path segment is loaded and listed as before.
    await writeFile(
      join(WS, "artifacts", "My_Notes.md"),
      example.replace("artifact:example-research", "artifact:My_Notes")
    );
    const list = await runCli(["artifact", "list"], WS);
    expect(list.stdout).toContain("My_Notes");

    // "..md" would be the slug "." — not a safe segment, so it cannot be loaded.
    await writeFile(join(WS, "artifacts", "..md"), example);
    const r = await runCli(["validate"], WS);
    expect(r.stdout).toMatch(/\[FAIL\] artifacts\/\.\.md — not loaded: Invalid artifact slug/);
    expect(r.stdout).toContain("Validation FAILED");
    expect(r.code).not.toBe(0);
  });

  it("a case-colliding create prints a one-line error, not a stack trace", async () => {
    await runCli(["init", ".", "--with-examples"], WS);
    const example = await readFile(join(WS, "artifacts", "example-research.md"), "utf-8");
    await writeFile(
      join(WS, "artifacts", "My-Caps.md"),
      example.replace("artifact:example-research", "artifact:My-Caps")
    );
    const r = await runCli(["artifact", "create", "my-caps"], WS);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^Error: Cannot create "my-caps\.md".*differs only by case\.$/m);
    expect(r.stderr).not.toMatch(/^\s+at /m);
    expect(await readFile(join(WS, "artifacts", "My-Caps.md"), "utf-8")).toContain(
      "artifact:My-Caps"
    );
  });

  it("sync status and pull work for remote names registered before the name pattern", async () => {
    await runCli(["init", "."], WS);
    const remote = join(WS, "remote-ws");
    await mkdir(remote, { recursive: true });
    await runCli(["init", "."], remote);
    await mkdir(join(WS, ".awp", "sync"), { recursive: true });
    const entry = {
      url: remote,
      transport: "local-fs",
      added: new Date().toISOString(),
      lastSync: null,
    };
    await writeFile(
      join(WS, ".awp", "sync", "remotes.json"),
      JSON.stringify({ version: 1, remotes: { "team prod": entry, "@eu": entry } })
    );

    const all = await runCli(["sync", "status"], WS);
    expect(all.code, all.stderr).toBe(0);
    expect(all.stdout).toContain("Remote: team prod");
    expect(all.stdout).toContain("Remote: @eu");
    expect((await runCli(["sync", "status", "@eu"], WS)).code).toBe(0);
    expect((await runCli(["sync", "pull", "team prod"], WS)).code).toBe(0);

    const add = await runCli(["sync", "remote", "add", "team staging", remote], WS);
    expect(add.code).toBe(1);
    expect(add.stderr).toMatch(/^Error: Invalid remote name/m);
    expect(add.stderr).not.toMatch(/^\s+at /m);
  });

  it("inspect prints workspace summary", async () => {
    await runCli(["init", "."], WS);
    const r = await runCli(["inspect"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("AWP Workspace");
    expect(r.stdout).toContain("Root:");
  });

  it("init keeps every file of an existing workspace and creates only what is missing", async () => {
    await runCli(["init", "."], WS);
    await runCli(["identity", "generate"], WS);
    const kept = [
      ".awp/workspace.json",
      ".awp/private-key.pem",
      "IDENTITY.md",
      "SOUL.md",
      `memory/${new Date().toISOString().split("T")[0]}.md`,
    ];
    await runCli(["memory", "log", "my entry"], WS);
    await appendFile(join(WS, "IDENTITY.md"), "my edit\n");
    await appendFile(join(WS, "SOUL.md"), "my edit\n");
    await rm(join(WS, "USER.md"));
    const read = () => Promise.all(kept.map((f) => readFile(join(WS, f), "utf-8")));
    const before = await read();
    const manifest = JSON.parse(before[0]);
    expect(manifest.agent.did).toMatch(/^did:key:/);

    const r = await runCli(["init", ".", "--with-examples", "--name", "other"], WS);
    expect(r.code).toBe(0);
    expect(await read()).toEqual(before);
    for (const f of kept.filter((f) => f !== ".awp/private-key.pem")) {
      expect(r.stdout).toContain(`Kept ${f}`);
    }
    expect(r.stdout).toContain("Created USER.md");
    expect(r.stdout).toContain("Created artifacts/example-research.md");
    expect(r.stdout).toContain(manifest.id);
  }, 20_000);

  it("init keeps existing files in a directory that has no manifest yet", async () => {
    await writeFile(join(WS, "SOUL.md"), "my soul\n");
    const r = await runCli(["init", "."], WS);
    expect(r.code).toBe(0);
    expect(await readFile(join(WS, "SOUL.md"), "utf-8")).toBe("my soul\n");
    await access(join(WS, ".awp", "workspace.json"));
  });

  it("init reports an unreadable manifest without overwriting it", async () => {
    await mkdir(join(WS, ".awp"));
    for (const content of ["", "{ broken", "null", '{"hello":1}', "[]", '{"awp":"0.4.0","id":1}']) {
      await writeFile(join(WS, ".awp", "workspace.json"), content);
      const r = await runCli(["init", "."], WS);
      expect(r.code).toBe(1);
      expect(errorLines(r.stderr)).toEqual([
        "Error: .awp/workspace.json exists but is not a readable manifest. Fix or remove it, then run init again.",
      ]);
      expect(await readFile(join(WS, ".awp", "workspace.json"), "utf-8")).toBe(content);
    }
  });

  it("init refuses a dangling symbolic link where it would create a file", async () => {
    await symlink(join(WS, "nowhere", "soul.md"), join(WS, "SOUL.md"));
    const r = await runCli(["init", "."], WS);
    expect(r.code).toBe(1);
    expect(errorLines(r.stderr)).toEqual([
      "Error: Refusing to create SOUL.md: it is a symbolic link whose target does not exist. Fix or remove it, then run init again.",
    ]);
    expect(r.stdout).not.toContain("Kept SOUL.md");
    expect(existsSync(join(WS, "nowhere"))).toBe(false);
  });

  it("init reports a file that blocks a workspace directory", async () => {
    await writeFile(join(WS, "memory"), "my notes\n");
    const r = await runCli(["init", "."], WS);
    expect(r.code).toBe(1);
    expect(errorLines(r.stderr)).toEqual([
      "Error: Cannot create directory memory/: a file is in the way.",
    ]);
    expect(await readFile(join(WS, "memory"), "utf-8")).toBe("my notes\n");
  });
});

describe("CLI E2E — identity", () => {
  const keyPath = () => join(WS, ".awp", "private-key.pem");
  const manifestPath = () => join(WS, ".awp", "workspace.json");
  const readManifest = async () => JSON.parse(await readFile(manifestPath(), "utf-8"));
  const readIdentity = async () =>
    parseDocument(await readFile(join(WS, "IDENTITY.md"), "utf-8")).data;
  const dropManifestDid = async () => {
    const manifest = await readManifest();
    delete manifest.agent.did;
    await writeFile(manifestPath(), JSON.stringify(manifest));
  };
  const dropIdentityDid = async () => {
    const raw = await readFile(join(WS, "IDENTITY.md"), "utf-8");
    await writeFile(join(WS, "IDENTITY.md"), raw.replace(/^did:.*\n/m, ""));
  };

  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("identity generate creates a did:key", async () => {
    const r = await runCli(["identity", "generate"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/DID: did:key:/);
    await access(join(WS, ".awp", "private-key.pem"));
    // Key first, so an interrupted run can be repeated without losing the identity
    expect(r.stdout).toMatch(/Saved private key[^]*Updated \.awp\/workspace\.json/);
  });

  it.skipIf(process.platform === "win32")("private key is only readable by its owner", async () => {
    // Without a umask, the mode is exactly what the CLI asked for when creating the file
    const umask = process.umask(0);
    try {
      await runCli(["identity", "generate"], WS);
    } finally {
      process.umask(umask);
    }
    expect((await stat(keyPath())).mode & 0o777).toBe(0o600);

    // A key written by an older CLI is tightened, not replaced
    const key = await readFile(keyPath(), "utf-8");
    await chmod(keyPath(), 0o644);
    await runCli(["identity", "generate"], WS);
    expect((await stat(keyPath())).mode & 0o777).toBe(0o600);
    expect(await readFile(keyPath(), "utf-8")).toBe(key);
  });

  it("identity generate restores the DID of an existing private key", async () => {
    await runCli(["identity", "generate"], WS);
    const key = await readFile(keyPath(), "utf-8");
    const { did } = keyPairFromPrivatePem(key);

    // DID dropped from the manifest only, then manifest and IDENTITY.md both reset
    for (const lost of [["workspace"], ["workspace", "identity"]]) {
      await dropManifestDid();
      if (lost.includes("identity")) await dropIdentityDid();
      const r = await runCli(["identity", "generate"], WS);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(
        "Kept existing private key .awp/private-key.pem and restored its DID"
      );
      expect(r.stdout).toContain(`DID: ${did}`);
      expect(await readFile(keyPath(), "utf-8")).toBe(key);
      expect((await readManifest()).agent.did).toBe(did);
      expect((await readIdentity()).did).toBe(did);
    }
  }, 20_000);

  it("identity generate refuses to replace a different DID in IDENTITY.md", async () => {
    const identityPath = join(WS, "IDENTITY.md");
    const raw = await readFile(identityPath, "utf-8");
    const other = raw.replace('type: "identity"', 'type: "identity"\ndid: "did:key:zOther"');
    await writeFile(identityPath, other);

    // Without a key
    const fresh = await runCli(["identity", "generate"], WS);
    expect(fresh.code).toBe(1);
    expect(fresh.stderr).toContain(
      "Error: IDENTITY.md already has a different DID: did:key:zOther"
    );
    expect(existsSync(keyPath())).toBe(false);

    // With a key that belongs to another DID
    await writeFile(identityPath, raw);
    await runCli(["identity", "generate"], WS);
    await dropManifestDid();
    await writeFile(identityPath, other);
    const healed = await runCli(["identity", "generate"], WS);
    expect(healed.code).toBe(1);
    expect(healed.stderr).toContain(
      "Error: IDENTITY.md already has a different DID: did:key:zOther"
    );
    expect(await readFile(identityPath, "utf-8")).toBe(other);
    expect((await readManifest()).agent.did).toBeUndefined();
  }, 20_000);

  it("identity generate refuses a private key file it cannot use", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    for (const content of ["", rsa.export({ type: "pkcs8", format: "pem" }) as string]) {
      await writeFile(keyPath(), content);
      const r = await runCli(["identity", "generate"], WS);
      expect(r.code).toBe(1);
      expect(errorLines(r.stderr)[0]).toBe(
        "Error: .awp/private-key.pem is not a readable Ed25519 private key."
      );
      expect(await readFile(keyPath(), "utf-8")).toBe(content);
      expect((await readManifest()).agent.did).toBeUndefined();
    }
  });

  it.skipIf(process.platform === "win32")(
    "identity generate leaves the target of a symlinked key alone",
    async () => {
      const target = join(WS, "outside.pem");
      await symlink(target, keyPath());
      const message = ["Error: .awp/private-key.pem is a symbolic link or not a regular file."];

      const dangling = await runCli(["identity", "generate"], WS);
      expect(dangling.code).toBe(1);
      expect(errorLines(dangling.stderr)).toEqual(message);
      expect(existsSync(target)).toBe(false);

      await writeFile(target, "secret\n");
      await chmod(target, 0o644);
      const linked = await runCli(["identity", "generate"], WS);
      expect(linked.code).toBe(1);
      expect(errorLines(linked.stderr)).toEqual(message);
      expect((await stat(target)).mode & 0o777).toBe(0o644);
      expect(await readFile(target, "utf-8")).toBe("secret\n");
    }
  );

  it("parallel identity generate runs end with one key and its DID", async () => {
    const runs = await Promise.all([1, 2, 3, 4].map(() => runCli(["identity", "generate"], WS)));
    for (const r of runs) expect(r.stderr).not.toContain("    at "); // no stack traces
    const { did } = keyPairFromPrivatePem(await readFile(keyPath(), "utf-8"));
    expect((await readManifest()).agent.did).toBe(did);
    expect((await readIdentity()).did).toBe(did);
  }, 20_000);

  it("identity export outputs an A2A agent card", async () => {
    await runCli(["identity", "generate"], WS);
    const r = await runCli(["identity", "export"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('"name"');
  });
});

describe("CLI E2E — memory", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("memory log writes today's entry, memory search finds it", async () => {
    const log = await runCli(["memory", "log", "first entry"], WS);
    expect(log.code).toBe(0);
    expect(log.stdout).toContain("Logged to memory/");
    const search = await runCli(["memory", "search", "first"], WS);
    expect(search.code).toBe(0);
    expect(search.stdout).toContain("first entry");
  });

  it("memory log accepts tags", async () => {
    const log = await runCli(["memory", "log", "tagged entry", "--tags", "research,important"], WS);
    expect(log.code).toBe(0);
    const date = new Date().toISOString().split("T")[0];
    const content = await readFile(join(WS, "memory", `${date}.md`), "utf-8");
    expect(content).toContain("research");
    expect(content).toContain("important");
  });
});

describe("CLI E2E — artifact", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("create + list + search round-trip", async () => {
    const c = await runCli(["artifact", "create", "my-research", "--title", "My Research"], WS);
    expect(c.code).toBe(0);
    expect(c.stdout).toContain("Created artifacts/my-research.md");

    const l = await runCli(["artifact", "list"], WS);
    expect(l.code).toBe(0);
    expect(l.stdout).toContain("my-research");

    const s = await runCli(["artifact", "search", "research"], WS);
    expect(s.code).toBe(0);
  });

  it("artifact create with tags and confidence persists them", async () => {
    const c = await runCli(
      ["artifact", "create", "tagged-art", "--tags", "a,b", "--confidence", "0.8"],
      WS
    );
    expect(c.code).toBe(0);
    const raw = await readFile(join(WS, "artifacts", "tagged-art.md"), "utf-8");
    expect(raw).toContain("confidence: 0.8");
    expect(raw).toContain("- a");
  });
});

describe("CLI E2E — reputation", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("signal + query + list", async () => {
    const sig = await runCli(
      [
        "reputation",
        "signal",
        "external",
        "--dimension",
        "reliability",
        "--score",
        "0.8",
        "--agent-did",
        "did:awp:external",
        "--agent-name",
        "External Agent",
      ],
      WS
    );
    expect(sig.code).toBe(0);
    expect(sig.stdout).toContain("Created reputation/external.md");

    const q = await runCli(["reputation", "query", "external"], WS);
    expect(q.code).toBe(0);
    expect(q.stdout).toContain("External Agent");

    const l = await runCli(["reputation", "list"], WS);
    expect(l.code).toBe(0);
    expect(l.stdout).toContain("external");
  });
});

describe("CLI E2E — contract", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("create + list + show", async () => {
    const c = await runCli(
      [
        "contract",
        "create",
        "research",
        "--delegate",
        "did:awp:external",
        "--delegate-slug",
        "external",
        "--description",
        "Research thing",
      ],
      WS
    );
    expect(c.code).toBe(0);
    expect(c.stdout).toContain("Created contracts/research.md");

    const l = await runCli(["contract", "list"], WS);
    expect(l.code).toBe(0);
    expect(l.stdout).toContain("research");

    const s = await runCli(["contract", "show", "research"], WS);
    expect(s.code).toBe(0);
    expect(s.stdout).toContain("research");
  });

  it("create refuses an existing contract, so one contract is evaluated once", async () => {
    const signal = [
      "reputation",
      "signal",
      "bot",
      "--dimension",
      "reliability",
      "--score",
      "0.5",
      "--agent-did",
      "did:awp:bot",
      "--agent-name",
      "Bot",
    ];
    const create = (description: string) => [
      "contract",
      "create",
      "job",
      "--delegate",
      "did:awp:bot",
      "--delegate-slug",
      "bot",
      "--description",
      description,
    ];
    const evaluate = [
      "contract",
      "evaluate",
      "job",
      "--completeness",
      "1",
      "--accuracy",
      "1",
      "--clarity",
      "1",
      "--timeliness",
      "1",
    ];
    expect((await runCli(signal, WS)).code).toBe(0);
    expect((await runCli(create("first"), WS)).code).toBe(0);
    expect((await runCli(evaluate, WS)).code).toBe(0);

    const again = await runCli(create("second"), WS);
    expect(again.code).toBe(1);
    expect(errorLines(again.stderr)).toEqual(['Error: Contract "job" already exists.']);
    expect(again.stdout).not.toContain("Created");

    const contract = parseDocument(await readFile(join(WS, "contracts", "job.md"), "utf-8")).data;
    expect(contract.status).toBe("evaluated");
    expect((contract.task as { description: string }).description).toBe("first");
    expect((await runCli(evaluate, WS)).code).toBe(1);
    const profile = parseDocument(await readFile(join(WS, "reputation", "bot.md"), "utf-8")).data;
    expect(profile.signals).toHaveLength(2);
  });

  it("create refuses a contract file that cannot be read", async () => {
    await mkdir(join(WS, "contracts"), { recursive: true });
    const broken = "---\nawp: [unclosed\n---\nmine\n";
    await writeFile(join(WS, "contracts", "job.md"), broken);

    const r = await runCli(
      [
        "contract",
        "create",
        "job",
        "--delegate",
        "did:awp:bot",
        "--delegate-slug",
        "bot",
        "--description",
        "x",
      ],
      WS
    );
    expect(r.code).toBe(1);
    expect(errorLines(r.stderr)).toEqual([
      "Error: contracts/job.md already exists but is not a readable contract.",
    ]);
    expect(await readFile(join(WS, "contracts", "job.md"), "utf-8")).toBe(broken);
  });
});

describe("CLI E2E — project + task", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("project create + show + close", async () => {
    const c = await runCli(["project", "create", "p1", "--title", "P1"], WS);
    expect(c.code).toBe(0);
    expect(c.stdout).toContain("Created projects/p1.md");

    const l = await runCli(["project", "list"], WS);
    expect(l.stdout).toContain("p1");

    const s = await runCli(["project", "show", "p1"], WS);
    expect(s.code).toBe(0);

    const close = await runCli(["project", "close", "p1"], WS);
    expect(close.code).toBe(0);
  });

  it("task create + list + update + show + graph", async () => {
    await runCli(["project", "create", "p1", "--title", "P1"], WS);
    const c = await runCli(["task", "create", "p1", "t1", "--title", "Task 1"], WS);
    expect(c.code).toBe(0);

    const list = await runCli(["task", "list", "p1"], WS);
    expect(list.stdout).toContain("t1");

    const upd = await runCli(["task", "update", "p1", "t1", "--status", "in-progress"], WS);
    expect(upd.code).toBe(0);

    const show = await runCli(["task", "show", "p1", "t1"], WS);
    expect(show.code).toBe(0);
    expect(show.stdout).toContain("in-progress");

    const graph = await runCli(["task", "graph", "p1"], WS);
    expect(graph.code).toBe(0);
  });

  it("create commands refuse a new slug over 100 characters", async () => {
    await runCli(["init", "."], WS);
    const long = "x".repeat(101);
    for (const args of [
      ["project", "create", long],
      ["artifact", "create", long],
      [
        "contract",
        "create",
        long,
        "--delegate",
        "did:key:z1",
        "--delegate-slug",
        "d",
        "--description",
        "x",
      ],
      ["swarm", "create", long, "--goal", "g"],
      ["org", "create", long, "--name", "n"],
    ]) {
      const r = await runCli(args, WS);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.stderr, args.join(" ")).toMatch(/at most 100 characters/);
    }
    await runCli(["project", "create", "p1"], WS);
    const task = await runCli(["task", "create", "p1", long], WS);
    expect(task.code).toBe(1);
    expect(task.stderr).toMatch(/at most 100 characters/);
    expect(existsSync(join(WS, "projects", `${long}.md`))).toBe(false);
    expect((await runCli(["project", "create", "x".repeat(100)], WS)).code).toBe(0);
  });

  it("task graph resolves bare blockedBy slugs and reports entries it cannot resolve", async () => {
    await runCli(["project", "create", "p1", "--title", "P1"], WS);
    await runCli(["task", "create", "p1", "a"], WS);
    await runCli(["task", "create", "p1", "b", "--blocked-by", "a"], WS);
    await runCli(["task", "create", "p1", "c", "--blocked-by", "b,task:p1/a,nope,p1:a"], WS);

    const json = await runCli(["task", "graph", "p1", "--json"], WS);
    expect(json.code).toBe(0);
    const graph = JSON.parse(json.stdout);
    expect(graph.sorted).toEqual(["task:p1/a", "task:p1/b", "task:p1/c"]);
    expect(graph.criticalPath).toEqual(["task:p1/a", "task:p1/b", "task:p1/c"]);
    expect(graph.blocked).toEqual({
      "task:p1/b": ["task:p1/a"],
      "task:p1/c": ["task:p1/b", "task:p1/a"],
    });
    expect(graph.unresolved.map((u: { dependency: string }) => u.dependency)).toEqual([
      "nope",
      "p1:a",
    ]);

    const text = await runCli(["task", "graph", "p1"], WS);
    expect(text.stdout).toContain('c: blockedBy "nope" ignored');
    expect(text.stdout).toContain('c: blockedBy "p1:a" ignored');
    expect(text.stdout).toContain("a → b → c (3 tasks)");

    const check = await runCli(["task", "graph", "p1", "--check"], WS);
    expect(check.code).toBe(0);
    expect(check.stderr).toContain('WARNING: c: blockedBy "nope" ignored');
  });

  it("project create and task create refuse to overwrite an existing item", async () => {
    await runCli(["project", "create", "p1", "--title", "P1"], WS);
    await runCli(["task", "create", "p1", "t1", "--title", "Task 1"], WS);
    await runCli(["task", "update", "p1", "t1", "--status", "completed"], WS);
    const projectPath = join(WS, "projects", "p1.md");
    const taskPath = join(WS, "projects", "p1", "tasks", "t1.md");
    const project = await readFile(projectPath, "utf-8");
    const task = await readFile(taskPath, "utf-8");

    const t = await runCli(["task", "create", "p1", "t1"], WS);
    expect(t.code).toBe(1);
    expect(t.stderr).toContain('Task "t1" already exists in project "p1".');
    expect(await readFile(taskPath, "utf-8")).toBe(task);

    const p = await runCli(["project", "create", "p1"], WS);
    expect(p.code).toBe(1);
    expect(p.stderr).toContain('Project "p1" already exists.');
    expect(await readFile(projectPath, "utf-8")).toBe(project);
  }, 20_000);

  it("project create and task create refuse to overwrite a file that is not a readable item", async () => {
    await runCli(["project", "create", "p1"], WS);
    await runCli(["task", "create", "p1", "t1"], WS);
    const project = await readFile(join(WS, "projects", "p1.md"), "utf-8");
    const task = await readFile(join(WS, "projects", "p1", "tasks", "t1.md"), "utf-8");
    const noStatus = (raw: string) => raw.replace(/^status:.*\n/m, "") + "precious\n";
    const brokenYaml = '---\ntype: "task"\ntitle: "bad: "x"\n---\nprecious\n';

    const cases: [string, string, string, string[]][] = [
      ["project", "projects/plan.md", "# My plan\nprecious\n", ["project", "create", "plan"]],
      ["project", "projects/p2.md", noStatus(project), ["project", "create", "p2"]],
      ["task", "projects/p1/tasks/t2.md", noStatus(task), ["task", "create", "p1", "t2"]],
      ["task", "projects/p1/tasks/t3.md", brokenYaml, ["task", "create", "p1", "t3"]],
    ];
    for (const [kind, path, content, args] of cases) {
      await writeFile(join(WS, path), content);
      const r = await runCli(args, WS);
      expect(await readFile(join(WS, path), "utf-8")).toBe(content);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`Error: ${path} already exists but is not a readable ${kind}.`);
    }
  }, 20_000);

  it("project create and task create refuse a slug that differs from a file only in case", async (ctx) => {
    await runCli(["project", "create", "p1"], WS);
    await runCli(["task", "create", "p1", "t1"], WS);
    ctx.skip(!existsSync(join(WS, "projects", "P1.md")), "case-sensitive filesystem");

    const projects = join(WS, "projects");
    const tasks = join(projects, "p1", "tasks");
    await cp(join(tasks, "t1.md"), join(tasks, "T2.md"));
    await cp(join(projects, "p1.md"), join(projects, "Research.md"));
    const task = await readFile(join(tasks, "T2.md"), "utf-8");
    const project = await readFile(join(projects, "Research.md"), "utf-8");

    expect((await runCli(["task", "create", "p1", "t2"], WS)).code).toBe(1);
    expect((await runCli(["project", "create", "research"], WS)).code).toBe(1);
    expect(await readFile(join(tasks, "T2.md"), "utf-8")).toBe(task);
    expect(await readFile(join(projects, "Research.md"), "utf-8")).toBe(project);
  }, 20_000);

  it("task list, project show and status show a task with a malformed id and flag it", async () => {
    await runCli(["project", "create", "p1", "--title", "P1"], WS);
    await runCli(["task", "create", "p1", "t1"], WS);
    await runCli(["task", "update", "p1", "t1", "--status", "in-progress"], WS);
    const taskPath = join(WS, "projects", "p1", "tasks", "t1.md");
    const raw = await readFile(taskPath, "utf-8");
    await writeFile(taskPath, raw.replace("task:p1/t1", "task:p1:t1"));

    for (const args of [["task", "list", "p1"], ["project", "show", "p1"], ["status"]]) {
      const r = await runCli(args, WS);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/^ *t1 +in-progress/im);
      expect(r.stdout).toMatch(/\[WARN\].*invalid id "task:p1:t1"/);
    }

    const json = JSON.parse((await runCli(["status", "--json"], WS)).stdout);
    expect(json.activeTasks[0].taskSlug).toBe("t1");
    expect(json.health.warnings).toEqual(['Task "t1" has invalid id "task:p1:t1"']);
  }, 20_000);
});

describe("CLI E2E — swarm", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("swarm create + show + list", async () => {
    const c = await runCli(["swarm", "create", "team", "--name", "Team", "--goal", "Goal"], WS);
    expect(c.code).toBe(0);
    expect(c.stdout).toContain("Created swarms/team.md");

    const l = await runCli(["swarm", "list"], WS);
    expect(l.stdout).toContain("team");

    const s = await runCli(["swarm", "show", "team"], WS);
    expect(s.code).toBe(0);
  });
});

describe("CLI E2E — org", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("org create adds the child to a parent whose file has no children field", async () => {
    expect((await runCli(["org", "create", "acme", "--kind", "org"], WS)).code).toBe(0);
    const parentPath = join(WS, "organizations", "acme.md");
    const raw = await readFile(parentPath, "utf-8");
    expect(raw).toContain("children: []\n");
    await writeFile(parentPath, raw.replace("children: []\n", ""));

    const r = await runCli(["org", "create", "eng", "--parent", "acme"], WS);
    expect(errorLines(r.stderr)).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Created organizations/eng.md");
    await access(join(WS, "organizations", "eng.md"));
    expect(parseDocument(await readFile(parentPath, "utf-8")).data.children).toEqual(["org:eng"]);
  });

  it("org create + show + tree + validate", async () => {
    const c = await runCli(
      ["org", "create", "acme", "--kind", "org", "--mission", "Ship", "--human-owner", "user:marc"],
      WS
    );
    expect(c.code).toBe(0);
    expect(c.stdout).toContain("Created organizations/acme.md");

    const e = await runCli(
      ["org", "create", "engineering", "--kind", "division", "--parent", "acme"],
      WS
    );
    expect(e.code).toBe(0);

    const l = await runCli(["org", "list"], WS);
    expect(l.stdout).toContain("acme");
    expect(l.stdout).toContain("engineering");

    const s = await runCli(["org", "show", "acme"], WS);
    expect(s.code).toBe(0);
    expect(s.stdout).toContain("Acme");

    const t = await runCli(["org", "tree"], WS);
    expect(t.code).toBe(0);
    expect(t.stdout).toContain("Engineering");

    const v = await runCli(["org", "validate"], WS);
    expect(v.code).toBe(0);

    // Workspace validate scans the organizations/ directory.
    const wv = await runCli(["validate"], WS);
    expect(wv.code).toBe(0);
    expect(wv.stdout).toContain("organizations/acme.md");
  });

  it("org capability grant (irreversible) + budget + escalate", async () => {
    await runCli(["org", "create", "acme", "--kind", "org", "--human-owner", "user:marc"], WS);

    const grant = await runCli(
      ["org", "capability", "grant", "acme", "deploy:production", "--irreversible"],
      WS
    );
    expect(grant.code).toBe(0);
    expect(grant.stdout).toContain("requiresApproval set to true");

    const resolve = await runCli(["org", "capability", "resolve", "acme"], WS);
    expect(resolve.code).toBe(0);
    expect(resolve.stdout).toContain("deploy:production");

    const budget = await runCli(["org", "budget", "set", "acme", "--tokens", "5000"], WS);
    expect(budget.code).toBe(0);

    const report = await runCli(["org", "budget", "report", "acme"], WS);
    expect(report.code).toBe(0);

    const escalate = await runCli(["org", "escalate", "acme"], WS);
    expect(escalate.code).toBe(0);
    expect(escalate.stdout).toContain("user:marc");
  });

  it("org authority + escalation + kpi setters + budget consumption rollup", async () => {
    await runCli(["org", "create", "acme", "--kind", "org", "--human-owner", "user:marc"], WS);
    await runCli(["org", "create", "team-a", "--kind", "team", "--parent", "acme"], WS);

    const auth = await runCli(
      [
        "org",
        "authority",
        "acme",
        "--can-spawn",
        "division,team",
        "--max-children",
        "10",
        "--can-recruit",
        "true",
      ],
      WS
    );
    expect(auth.code).toBe(0);

    const esc = await runCli(
      ["org", "escalation", "team-a", "--escalate-to", "user:lead", "--veto-power", "true"],
      WS
    );
    expect(esc.code).toBe(0);

    const kpi = await runCli(
      [
        "org",
        "kpi",
        "acme",
        "ship-rate",
        "--target",
        "5",
        "--current",
        "6",
        "--direction",
        "higher-is-better",
      ],
      WS
    );
    expect(kpi.code).toBe(0);

    await runCli(["org", "budget", "set", "acme", "--tokens", "100"], WS);
    await runCli(["org", "budget", "set", "team-a", "--used-tokens", "300"], WS);
    const report = await runCli(["org", "budget", "report", "acme"], WS);
    expect(report.code).toBe(0);
    expect(report.stdout).toContain("OVER");

    const show = await runCli(["org", "show", "acme"], WS);
    expect(show.code).toBe(0);
    expect(show.stdout).toContain("ship-rate");

    const wv = await runCli(["validate"], WS);
    expect(wv.code).toBe(0);
    expect(wv.stdout).toContain("Validation PASSED");
  });
});

describe("CLI E2E — schema", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("schema list / show / values / example", async () => {
    const l = await runCli(["schema", "list"], WS);
    expect(l.code).toBe(0);
    expect(l.stdout).toContain("identity");

    const s = await runCli(["schema", "show", "identity"], WS);
    expect(s.code).toBe(0);

    const v = await runCli(["schema", "values", "task-status"], WS);
    // values may exit 0 or 1 depending on type — just exercise it
    expect([0, 1]).toContain(v.code);

    const ex = await runCli(["schema", "example", "task"], WS);
    expect(ex.code).toBe(0);
  });
});

describe("CLI E2E — status", () => {
  it("status runs on a fresh workspace", async () => {
    await runCli(["init", "."], WS);
    const r = await runCli(["status"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("AWP Workspace");
  });
});

describe("CLI E2E — sync remote", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("sync remote add + list + remove (local-fs)", async () => {
    const target = join(scratchRoot, "other-ws");
    await mkdir(target, { recursive: true });

    const add = await runCli(
      ["sync", "remote", "add", "other", target, "--transport", "local-fs"],
      WS
    );
    expect(add.code).toBe(0);
    expect(add.stdout).toContain("added");

    const list = await runCli(["sync", "remote", "list"], WS);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("other");

    const rem = await runCli(["sync", "remote", "remove", "other"], WS);
    expect(rem.code).toBe(0);
    expect(rem.stdout).toContain("removed");
  });
});

describe("CLI E2E — templates", () => {
  for (const name of readdirSync(TEMPLATES_DIR)) {
    const templateDir = join(TEMPLATES_DIR, name);

    if (existsSync(join(templateDir, ".awp", "workspace.json"))) {
      it(`templates/${name} is a valid workspace`, async () => {
        await cp(templateDir, WS, { recursive: true });

        const v = await runCli(["validate"], WS);
        expect(v.stdout).not.toMatch(/\[(FAIL|WARN)\]/);
        expect(v.code).toBe(0);

        const status = await runCli(["status"], WS);
        expect(status.code).toBe(0);
        expect(status.stdout).not.toContain("invalid id");

        const taskFiles = (await readdir(join(WS, "projects"), { recursive: true })).filter((f) =>
          /tasks[\\/][^\\/]+\.md$/.test(f)
        );
        const tasks = await Promise.all(
          taskFiles.map(
            async (f) => parseDocument(await readFile(join(WS, "projects", f), "utf-8")).data
          )
        );
        const taskIds = tasks.map((t) => t.id);
        for (const t of tasks) {
          for (const ref of [...(t.blockedBy as string[]), ...(t.blocks as string[])]) {
            expect(taskIds, `reference in ${t.id}`).toContain(ref);
          }
        }

        const projects = (await readdir(join(WS, "projects"))).filter((f) => f.endsWith(".md"));
        for (const project of projects) {
          const list = await runCli(["task", "list", project.replace(/\.md$/, "")], WS);
          expect(list.code).toBe(0);
        }
      }, 20_000);
      continue;
    }

    // The gate's fleet policy is JSON, not a workspace document: gate.e2e.test.ts checks it
    if (name === "gate") continue;

    for (const file of readdirSync(templateDir)) {
      it(`templates/${name}/${file} is valid`, async () => {
        const path = join(templateDir, file);
        const { data } = parseDocument(await readFile(path, "utf-8"));

        if (data.type === "manifesto") {
          const r = await runCli(["manifesto", "validate", path], WS);
          expect(r.stderr).not.toContain("validation failed");
          expect(r.code).toBe(0);
        } else {
          // `awp validate` has no command for a lone experiment file
          expect(data.type).toBe("experiment");
        }

        // `awp manifesto validate` checks fewer rules than the schema, so check both
        const schema = JSON.parse(
          await readFile(getSchemaPath(`${data.type}.schema.json`), "utf-8")
        );
        const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
        validate(data);
        expect(validate.errors ?? []).toEqual([]);
      });
    }
  }
});
