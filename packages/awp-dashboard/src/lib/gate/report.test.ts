// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFleetFixture, CLI, makeProject, runHook } from "../../../scripts/gate-fixture.mjs";
import { GateLedgerReader } from "./ledger";
import { readLastError, readProjects, readTally } from "./fleet";
import { buildGateReport, inWindow, periodDays } from "./report";
import { readPolicyFile } from "./fleet";
import { rulesFromPolicy, whatIf } from "./whatif";

let root: string;
let fleet: string;

function cli(args: string[]): string {
  return execFileSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, AWP_FLEET_DIR: fleet },
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "awp-dashboard-gate-report-"));
  fleet = join(root, "fleet");
  await buildFleetFixture({ fleet, count: 900, days: 3, seed: 11 });
  // A few calls through the real hook entry, so payloads of the hook itself are in the log
  const project = makeProject(root, "hooked-app");
  const calls = [
    { tool_name: "Bash", tool_input: { command: "git push origin main" } },
    { tool_name: "Bash", tool_input: { command: "terraform plan && terraform apply" } },
    { tool_name: "Bash", tool_input: { command: "aws s3 ls --profile sandbox" } },
    { tool_name: "Read", tool_input: { file_path: "README.md" } },
    { tool_name: "Bash", tool_input: { command: "gh pr merge 7" } },
    { tool_name: "Bash", tool_input: { command: "gh pr merge 8 && git push origin main" } },
  ];
  for (const [i, call] of calls.entries())
    runHook(fleet, { session_id: "hook-session", cwd: project, tool_use_id: `toolu_hook_${i}`, ...call });
}, 120_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the report derived by the dashboard", () => {
  it.each(["7d", "36h", "10h", "90m", "1w"])(
    "equals awp gate report --json --since %s on the same fleet workspace",
    async (since) => {
      const cliReport = JSON.parse(cli(["gate", "report", "--json", "--since", since])) as Record<
        string,
        unknown
      > & { until: string; since: string };
      const reader = new GateLedgerReader(fleet);
      await reader.refresh();
      const mine = buildGateReport(
        reader.observations,
        await readTally(fleet),
        new Date(cliReport.since),
        new Date(cliReport.until)
      );
      const { tornLastLine, ...expected } = cliReport;
      expect(tornLastLine).toBe(reader.info.tornLastLine);
      expect(mine).toEqual(expected);
      expect(mine.observations).toBeGreaterThan(0);
      // The parts recorded by the hook itself are in the log: two for the terraform line
      expect(reader.observations.filter((o) => o.sessionId === "hook-session")).toHaveLength(7);
    }
  );

  it("counts asks per call and per part separately, as the CLI", async () => {
    const cliReport = JSON.parse(cli(["gate", "report", "--json", "--since", "7d"]));
    const reader = new GateLedgerReader(fleet);
    await reader.refresh();
    const mine = buildGateReport(
      reader.observations,
      await readTally(fleet),
      new Date(cliReport.since),
      new Date(cliReport.until)
    );
    // Calls whose command line has two parts that ask count once per call and twice per part
    const hooked = reader.observations.filter((o) => o.sessionId === "hook-session" && o.verdict === "require_approval");
    const last = hooked[hooked.length - 1];
    const twoAsks = hooked.filter((o) => o.call === last.call);
    expect(twoAsks).toHaveLength(2);
    expect(mine.askParts).toBeGreaterThan(mine.askCalls);
    expect(mine.askPartsPerDay).toBeGreaterThan(mine.asksPerDay ?? Infinity);
    expect({ askCalls: mine.askCalls, askParts: mine.askParts }).toEqual({
      askCalls: cliReport.askCalls,
      askParts: cliReport.askParts,
    });
  });

  it("has no rate per day with less than a full day of data, as the CLI", async () => {
    const cliReport = JSON.parse(cli(["gate", "report", "--json", "--since", "10h"]));
    expect(cliReport.fullDay).toBe(false);
    expect(cliReport.asksPerDay).toBeNull();
  });

  it("shows the projects, counters and last error that awp gate status shows", async () => {
    const status = JSON.parse(cli(["gate", "status", "--json"]));
    const reader = new GateLedgerReader(fleet);
    await reader.refresh();
    const report = buildGateReport(reader.observations, await readTally(fleet), new Date(0), new Date());
    expect(await readProjects(fleet)).toEqual(status.projects);
    expect(status.projects.some((p: { hook: string }) => p.hook === "installed but not running")).toBe(true);
    expect((await readLastError(fleet)).line).toBe(status.lastError);
    expect({
      total: report.observations,
      dropped: report.dropped,
      lost: report.lost,
      errors: report.errors,
      logRepairs: report.logRepairs,
      otherCalls: report.otherCalls.total,
    }).toEqual({
      total: status.observations.total,
      dropped: status.dropped,
      lost: status.lost,
      errors: status.errors,
      logRepairs: status.logRepairs,
      otherCalls: status.otherCalls,
    });
  });

  it("recomputes the recorded asks exactly from the fleet policy's rules (the what-if baseline)", async () => {
    const cliReport = JSON.parse(cli(["gate", "report", "--json", "--since", "7d"]));
    const reader = new GateLedgerReader(fleet);
    await reader.refresh();
    const since = new Date(cliReport.since);
    const now = new Date(cliReport.until);
    const window = inWindow(reader.observations, since, now);
    const { rules, unmodeled } = rulesFromPolicy((await readPolicyFile(fleet)).policy);
    expect(unmodeled).toEqual([]);
    const baseline = whatIf(window, rules, { minutes: 0, scope: "session" }, periodDays(window, since, now));
    expect({ askCalls: baseline.askCalls, askParts: baseline.askParts, asksPerDay: baseline.asksPerDay }).toEqual({
      askCalls: cliReport.askCalls,
      askParts: cliReport.askParts,
      asksPerDay: cliReport.asksPerDay,
    });
    // A grant can only take asks away
    const granted = whatIf(window, rules, { minutes: 60, scope: "repo" }, periodDays(window, since, now));
    expect(granted.askCalls).toBeLessThan(baseline.askCalls);
    expect(granted.askCalls + granted.coveredByGrant).toBe(baseline.askCalls);
  });
});
