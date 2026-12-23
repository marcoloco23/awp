import { describe, expect, it } from "vitest";
import { dashboardServer } from "./dashboard.js";

describe("awp dashboard: where Next listens", () => {
  it("binds to 127.0.0.1 unless a host is given", () => {
    const server = dashboardServer({ port: "3000" });
    expect(server.host).toBe("127.0.0.1");
    expect(server.args).toEqual(["next", "dev", "--port", "3000", "--hostname", "127.0.0.1"]);
    expect(server.url).toBe("http://127.0.0.1:3000");
    expect(server.warning).toBeNull();
  });

  it.each(["127.0.0.1", "localhost", "::1", "[::1]", "127.0.0.2"])(
    "takes %s as loopback, without a warning",
    (host) => {
      const server = dashboardServer({ port: "3000", host });
      expect(server.args.slice(-2)).toEqual(["--hostname", host]);
      expect(server.warning).toBeNull();
    }
  );

  it.each(["0.0.0.0", "::", "192.168.1.20", "box.tailnet"])(
    "binds to %s only when asked, and warns that approvals become reachable",
    (host) => {
      const server = dashboardServer({ port: "4000", host });
      expect(server.args).toEqual(["next", "dev", "--port", "4000", "--hostname", host]);
      expect(server.warning).toMatch(/not loopback/);
      expect(server.warning).toMatch(/approv/i);
      expect(server.warning).toMatch(/AWP_DASHBOARD_ALLOWED_HOSTS/);
    }
  );

  it("refuses a host that is not one word", () => {
    expect(() => dashboardServer({ port: "3000", host: "0.0.0.0 --turbo" })).toThrow(/host/i);
    expect(() => dashboardServer({ port: "3000", host: "" })).toThrow(/host/i);
  });
});
