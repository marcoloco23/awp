// @vitest-environment node
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, middleware } from "./middleware";

const passes = (res: Response) => res.headers.get("x-middleware-next") === "1";

function request(path: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: init.method ?? "GET",
    headers: init.headers,
  });
}

describe("the dashboard's middleware", () => {
  it.each([
    "/",
    "/gate",
    "/gate/breakdowns",
    "/governance",
    "/api/gate",
    "/api/gate/export",
    "/api/gate/approvals",
    "/api/approvals",
    "/api/governance",
    "/api/workspace",
  ])("runs on %s", (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
  });

  it("leaves the build's static files alone", () => {
    expect(unstable_doesMiddlewareMatch({ config, url: "/_next/static/chunks/main.js" })).toBe(
      false
    );
  });

  it.each([
    "/api/gate?view=overview",
    "/api/gate/export?format=csv",
    "/api/gate/approvals",
    "/gate",
    "/api/approvals",
  ])("refuses a read of %s under a rebinding Host", (path) => {
    const res = middleware(request(path, { headers: { host: "evil.example:3000" } }));
    expect(res.status).toBe(403);
    expect(passes(res)).toBe(false);
  });

  it("lets a read on a loopback Host through", () => {
    expect(passes(middleware(request("/api/gate", { headers: { host: "127.0.0.1:3000" } })))).toBe(
      true
    );
  });

  it.each([
    [
      "/api/gate/approvals",
      {
        host: "localhost:3000",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      403,
    ],
    [
      "/api/approvals",
      {
        host: "localhost:3000",
        "sec-fetch-site": "cross-site",
        "content-type": "application/json",
      },
      403,
    ],
    [
      "/api/approvals",
      { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "text/plain" },
      415,
    ],
    // A write to any route, also one that does not exist yet
    [
      "/api/anything",
      {
        host: "localhost:3000",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      403,
    ],
  ])("refuses a POST to %s from elsewhere", (path, headers, code) => {
    expect(middleware(request(path, { method: "POST", headers })).status).toBe(code);
  });

  it("lets the page's own POST through", () => {
    const headers = {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "content-type": "application/json",
    };
    expect(passes(middleware(request("/api/gate/approvals", { method: "POST", headers })))).toBe(
      true
    );
  });
});
