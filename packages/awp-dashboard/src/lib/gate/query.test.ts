import { describe, expect, it } from "vitest";
import { localDay } from "./day";
import { filtersQuery, matchesFilters, parseFilters, parseWhatIf, resolveRange, whatIfQuery } from "./filters";
import { breakdown, bucketsOf, pageOf, series, sortObservations, toCsv } from "./query";
import type { GateObs } from "./types";

let n = 0;
function raw(at: Date, over: Partial<GateObs>): GateObs {
  n++;
  return {
    seq: n,
    t: at.getTime(),
    timestamp: at.toISOString(),
    harness: "claude-code",
    sessionId: "s1",
    projectDir: "/work/app",
    repo: "app",
    tool: "Bash",
    toolUseId: `t${n}`,
    class: "push-merge-main",
    kind: "git-push-main",
    effect: "write",
    target: "origin/main",
    summary: "git push origin main",
    verdict: "require_approval",
    rule: "capability_approval",
    reason: "Push to the main branch",
    project: "app",
    call: n,
    day: localDay(at),
    ck: "",
    ce: "",
    cke: "",
    ckt: "",
    ...over,
  };
}

/** An observation with the keys the reader makes */
function obs(at: Date, over: Partial<GateObs> = {}): GateObs {
  const o = raw(at, over);
  return {
    ...o,
    ck: `${o.class}/${o.kind}`,
    ce: `${o.class}/${o.effect}`,
    cke: `${o.class}/${o.kind}/${o.effect}`,
    ckt: `${o.class}\u0000${o.kind}\u0000${o.target ?? ""}`,
  };
}

const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 15);

describe("breakdowns and series", () => {
  const list = [
    obs(at(1, 9), { call: 1000 }),
    obs(at(1, 9), { call: 1000, class: "cloud-prod", kind: "terraform", target: "terraform apply" }),
    obs(at(1, 11), { verdict: "allow", kind: "git-push-force", target: "origin/feat" }),
    obs(at(2, 10), { sessionId: "s2", project: "infra", class: "cloud-prod", kind: "aws", effect: "read", verdict: "allow", target: "s3 ls" }),
    obs(at(2, 12), { sessionId: "s2", project: "infra", class: "cloud-prod", kind: "aws", verdict: "deny", target: "ecs update-service" }),
  ];

  it("counts parts, calls, asks, verdicts and sessions per row", () => {
    const repos = breakdown(list, "repo");
    expect(repos.map((r) => [r.label, r.parts, r.calls, r.askCalls, r.allow, r.deny, r.sessions])).toEqual([
      ["app", 3, 2, 1, 1, 0, 1],
      ["infra", 2, 2, 0, 1, 1, 1],
    ]);
    const sessions = breakdown(list, "session");
    expect(sessions[0]).toMatchObject({ label: "s1", first: list[0].timestamp, last: list[2].timestamp });
    expect(breakdown(list, "kind").find((r) => r.label === "cloud-prod / aws / read")?.parts).toBe(1);
    expect(breakdown(list, "target")).toHaveLength(5);
  });

  it("puts each call once into its hour or day, by class and verdict, with empty buckets kept", () => {
    const daily = series(list, at(1, 0), at(3, 0), "day");
    expect(daily.map((b) => b.bucket)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
    expect(daily[0]).toMatchObject({ calls: 2, askCalls: 1, allowCalls: 1, byClass: { "push-merge-main": 2, "cloud-prod": 1 } });
    expect(daily[1]).toMatchObject({ calls: 2, askCalls: 0, allowCalls: 1, denyCalls: 1 });
    expect(daily[2].calls).toBe(0);
    const hourly = series(list, at(1, 8), at(1, 12), "hour");
    expect(hourly.map((b) => b.calls)).toEqual([0, 1, 0, 1, 0]);
    expect(bucketsOf(at(1, 8), at(1, 10), "hour")).toEqual(["2026-12-01 08:00", "2026-12-01 09:00", "2026-12-01 10:00"]);
  });

  it("sorts stably and pages within bounds", () => {
    const sorted = sortObservations(list, "verdict", "asc");
    expect(sorted.map((o) => o.verdict)).toEqual(["allow", "allow", "deny", "require_approval", "require_approval"]);
    expect(sortObservations(list, "time", "desc")[0]).toBe(list[4]);
    expect(pageOf(list, 9, 2)).toMatchObject({ page: 3, pages: 3, total: 5, rows: [list[4]] });
    expect(pageOf([], 1, 50)).toMatchObject({ page: 1, pages: 1, total: 0 });
  });

  it("writes CSV that a spreadsheet will not run as a formula", () => {
    const csv = toCsv([{ a: "=cmd()", b: 'say "hi", then' }, { a: 3, b: "-x" }], ["a", "b"]);
    expect(csv).toBe(`a,b\n'=cmd(),"say ""hi"", then"\n3,'-x\n`);
  });

  it.each(["  =cmd()", " +1", "\u00a0-x", " \t@SUM(A1)", "\n=1"])("guards a formula behind leading white space: %j", (value) => {
    const line = toCsv([{ a: value }], ["a"]).split("\n").slice(1).join("\n");
    expect(line.replace(/^"/, "").startsWith("'")).toBe(true);
  });

  it("leaves other text alone", () => {
    expect(toCsv([{ a: "  plain" }, { a: "a=b" }], ["a"])).toBe("a\n  plain\na=b\n");
  });
});

describe("filters in the URL", () => {
  it("round-trips the filters and leaves defaults out", () => {
    const filters = parseFilters(new URLSearchParams("range=30d&class=cloud-prod&verdict=require_approval&q=ecs&bogus=1"));
    expect(filters).toEqual({ range: "30d", class: "cloud-prod", verdict: "require_approval", q: "ecs" });
    expect(filtersQuery(filters)).toBe("range=30d&class=cloud-prod&verdict=require_approval&q=ecs");
    expect(filtersQuery(parseFilters(new URLSearchParams("range=nope")))).toBe("");
    expect(parseFilters({ range: "custom", from: "2026-12-01", to: ["2026-12-02"] })).toEqual({
      range: "custom",
      from: "2026-12-01",
      to: "2026-12-02",
    });
  });

  it("resolves ranges in local time, and never past now", () => {
    const now = new Date(2026, 11, 23, 12, 0);
    expect(resolveRange({ range: "24h" }, now).since).toEqual(new Date(2026, 11, 22, 12, 0));
    const custom = resolveRange({ range: "custom", from: "2026-12-01", to: "2026-12-02" }, now);
    expect(custom.since).toEqual(new Date(2026, 11, 1));
    expect(custom.until).toEqual(new Date(2026, 11, 2, 23, 59, 59, 999));
    expect(resolveRange({ range: "custom", from: "2026-12-20", to: "2027-01-10" }, now).until).toEqual(now);
  });

  it("matches text in the target or the summary, ignoring case", () => {
    const o = obs(at(1, 9), { target: "ecs update-service @prod", summary: "aws ecs update-service --profile prod" });
    expect(matchesFilters(o, { range: "7d", q: "UPDATE" })).toBe(true);
    expect(matchesFilters(o, { range: "7d", q: "lambda" })).toBe(false);
    expect(matchesFilters(o, { range: "7d", repo: "app", effect: "write" })).toBe(true);
    expect(matchesFilters(o, { range: "7d", session: "other" })).toBe(false);
  });

  it("round-trips the what-if choices and rejects malformed rule values", () => {
    const choice = { rules: { classKinds: ["a/b"], classEffects: ["c/write"] }, grant: { minutes: 15, scope: "repo" as const } };
    const params = new URLSearchParams(Object.entries(whatIfQuery(choice)).filter((e): e is [string, string] => !!e[1]));
    expect(parseWhatIf(params)).toEqual(choice);
    expect(parseWhatIf(new URLSearchParams("rules=custom&kinds=a/b,<x>,c&grant=-3"))).toEqual({
      rules: { classKinds: ["a/b"], classEffects: [] },
      grant: { minutes: 0, scope: "session" },
    });
    expect(parseWhatIf(new URLSearchParams("")).rules).toBeUndefined();
  });
});
