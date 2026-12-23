import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dashboardServer, needsBuild } from "./dashboard.js";

describe("awp dashboard: where and how Next runs", () => {
  it("runs the production server on 127.0.0.1 unless told otherwise", () => {
    const server = dashboardServer({ port: "3000" });
    expect(server.host).toBe("127.0.0.1");
    expect(server.nextArgs).toEqual(["start", "--hostname", "127.0.0.1", "--port", "3000"]);
    expect(server.url).toBe("http://127.0.0.1:3000");
    expect(server.warning).toBeNull();
    expect(server.env).toEqual({ NEXT_TELEMETRY_DISABLED: "1" });
  });

  it("runs the development server only with --dev", () => {
    expect(dashboardServer({ port: "3000", dev: true }).nextArgs).toEqual([
      "dev",
      "--hostname",
      "127.0.0.1",
      "--port",
      "3000",
    ]);
  });

  it.each(["127.0.0.1", "localhost", "::1", "[::1]", "127.0.0.2"])(
    "takes %s as loopback, without a warning",
    (host) => {
      const server = dashboardServer({ port: "3000", host });
      expect(server.nextArgs.slice(1, 3)).toEqual(["--hostname", host]);
      expect(server.warning).toBeNull();
      expect(server.env.AWP_DASHBOARD_EXPOSED).toBeUndefined();
    }
  );

  it.each(["0.0.0.0", "::", "192.168.1.20", "box.tailnet"])(
    "binds to %s only when asked, marks the server as exposed, and warns that this is no authentication",
    (host) => {
      const server = dashboardServer({ port: "4000", host });
      expect(server.nextArgs).toEqual(["start", "--hostname", host, "--port", "4000"]);
      expect(server.env.AWP_DASHBOARD_EXPOSED).toBe("1");
      expect(server.warning).toMatch(/not loopback/);
      expect(server.warning).toMatch(/not authentication/);
      expect(server.warning).toMatch(/anyone who can reach/i);
      expect(server.warning).toMatch(/read the ledger and decide approvals/);
    }
  );

  it("lets the address it was given through the Host check, but not a wildcard", () => {
    expect(
      dashboardServer({ port: "4000", host: "box.tailnet" }).env.AWP_DASHBOARD_ALLOWED_HOSTS
    ).toBe("box.tailnet:4000");
    expect(
      dashboardServer(
        { port: "4000", host: "192.168.1.20" },
        { AWP_DASHBOARD_ALLOWED_HOSTS: "other" }
      ).env.AWP_DASHBOARD_ALLOWED_HOSTS
    ).toBe("other,192.168.1.20:4000");
    expect(
      dashboardServer({ port: "4000", host: "0.0.0.0" }).env.AWP_DASHBOARD_ALLOWED_HOSTS
    ).toBeUndefined();
  });

  it.each(["0.0.0.0 --turbo", "", "-H", "a b", "box;rm", "box.tailnet/x", "$(id)", "-0.0.0.0"])(
    "refuses the host %j",
    (host) => {
      expect(() => dashboardServer({ port: "3000", host })).toThrow(/host/i);
    }
  );

  it.each(["0", "65536", "abc", "3000; rm -rf /", "30.5", "-1", ""])(
    "refuses the port %j",
    (port) => {
      expect(() => dashboardServer({ port })).toThrow(/port/i);
    }
  );

  it.each(["1", "3000", "65535"])("takes the port %s", (port) => {
    expect(dashboardServer({ port }).nextArgs.at(-1)).toBe(port);
  });
});

describe("whether the dashboard needs a build before it starts", () => {
  it("builds when there is no build, or a source file is newer than it", () => {
    const dir = mkdtempSync(join(tmpdir(), "awp-dashboard-build-"));
    try {
      mkdirSync(join(dir, "src", "app"), { recursive: true });
      writeFileSync(join(dir, "src", "app", "page.tsx"), "");
      expect(needsBuild(dir)).toBe(true);
      mkdirSync(join(dir, ".next"));
      writeFileSync(join(dir, ".next", "BUILD_ID"), "x");
      const old = new Date(Date.now() - 60_000);
      utimesSync(join(dir, "src", "app", "page.tsx"), old, old);
      expect(needsBuild(dir)).toBe(false);
      writeFileSync(join(dir, "src", "app", "page.tsx"), "changed");
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(dir, "src", "app", "page.tsx"), later, later);
      expect(needsBuild(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
