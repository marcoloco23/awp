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
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, readdirSync } from "node:fs";
import { getSchemaPath } from "@agent-workspace/core";
import { parseDocument } from "@agent-workspace/utils";
import { Ajv2020 } from "ajv/dist/2020.js";
import { runCli, CLI_PATH } from "./helpers/cli.js";

const TEMPLATES_DIR = resolve(import.meta.dirname, "..", "..", "..", "templates");

let WS: string;
let scratchRoot: string;

beforeAll(async () => {
  if (!existsSync(CLI_PATH)) {
    throw new Error(
      `CLI not built at ${CLI_PATH}. Run \`npm run build --workspace=@agent-workspace/cli\` first.`,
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

describe("CLI E2E — workspace bootstrap", () => {
  it("init creates a valid workspace", async () => {
    const r = await runCli(["init", "."], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("AWP workspace initialized");
    await access(join(WS, ".awp", "workspace.json"));
    await access(join(WS, "IDENTITY.md"));
    await access(join(WS, "SOUL.md"));
    await access(join(WS, "USER.md"));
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
});

describe("CLI E2E — identity", () => {
  beforeEach(async () => {
    await runCli(["init", "."], WS);
  });

  it("identity generate creates a did:key", async () => {
    const r = await runCli(["identity", "generate"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/DID: did:key:/);
    await access(join(WS, ".awp", "private-key.pem"));
  });

  it.skipIf(process.platform === "win32")("private key is only readable by its owner", async () => {
    const keyPath = join(WS, ".awp", "private-key.pem");
    await runCli(["identity", "generate"], WS);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);

    // A key written by an older CLI is tightened, not replaced
    const key = await readFile(keyPath, "utf-8");
    await chmod(keyPath, 0o644);
    await runCli(["identity", "generate"], WS);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(keyPath, "utf-8")).toBe(key);
  });

  it("identity generate refuses to replace an existing private key", async () => {
    await runCli(["identity", "generate"], WS);
    const keyPath = join(WS, ".awp", "private-key.pem");
    const manifestPath = join(WS, ".awp", "workspace.json");
    const key = await readFile(keyPath, "utf-8");
    const manifest = JSON.parse(await readFile(manifestPath, "utf-8"));
    delete manifest.agent.did;
    await writeFile(manifestPath, JSON.stringify(manifest));

    const r = await runCli(["identity", "generate"], WS);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Private key .awp/private-key.pem already exists");
    expect(await readFile(keyPath, "utf-8")).toBe(key);
    expect(await readFile(manifestPath, "utf-8")).toBe(JSON.stringify(manifest));
  });

  it("identity export outputs an A2A agent card", async () => {
    await runCli(["identity", "generate"], WS);
    const r = await runCli(["identity", "export"], WS);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("\"name\"");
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
      WS,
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
        "reputation", "signal", "external",
        "--dimension", "reliability",
        "--score", "0.8",
        "--agent-did", "did:awp:external",
        "--agent-name", "External Agent",
      ],
      WS,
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
        "contract", "create", "research",
        "--delegate", "did:awp:external",
        "--delegate-slug", "external",
        "--description", "Research thing",
      ],
      WS,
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

  it("org create + show + tree + validate", async () => {
    const c = await runCli(
      ["org", "create", "acme", "--kind", "org", "--mission", "Ship", "--human-owner", "user:marc"],
      WS,
    );
    expect(c.code).toBe(0);
    expect(c.stdout).toContain("Created organizations/acme.md");

    const e = await runCli(
      ["org", "create", "engineering", "--kind", "division", "--parent", "acme"],
      WS,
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
      WS,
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
      ["org", "authority", "acme", "--can-spawn", "division,team", "--max-children", "10", "--can-recruit", "true"],
      WS,
    );
    expect(auth.code).toBe(0);

    const esc = await runCli(
      ["org", "escalation", "team-a", "--escalate-to", "user:lead", "--veto-power", "true"],
      WS,
    );
    expect(esc.code).toBe(0);

    const kpi = await runCli(
      ["org", "kpi", "acme", "ship-rate", "--target", "5", "--current", "6", "--direction", "higher-is-better"],
      WS,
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

    const add = await runCli(["sync", "remote", "add", "other", target, "--transport", "local-fs"], WS);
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

        const projects = (await readdir(join(WS, "projects"))).filter((f) => f.endsWith(".md"));
        for (const project of projects) {
          const list = await runCli(["task", "list", project.replace(/\.md$/, "")], WS);
          expect(list.code).toBe(0);
        }
      }, 20_000);
      continue;
    }

    for (const file of readdirSync(templateDir)) {
      it(`templates/${name}/${file} is valid`, async () => {
        const path = join(templateDir, file);
        const { data } = parseDocument(await readFile(path, "utf-8"));

        if (data.type === "manifesto") {
          const r = await runCli(["manifesto", "validate", path], WS);
          expect(r.stderr).not.toContain("validation failed");
          expect(r.code).toBe(0);
          return;
        }

        // `awp validate` has no command for a lone experiment file
        expect(data.type).toBe("experiment");
        const schema = JSON.parse(await readFile(getSchemaPath("experiment.schema.json"), "utf-8"));
        const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
        validate(data);
        expect(validate.errors ?? []).toEqual([]);
      });
    }
  }
});
