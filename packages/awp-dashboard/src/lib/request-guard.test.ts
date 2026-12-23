// @vitest-environment node
import { describe, expect, it } from "vitest";
import { checkRequest, guardResponse, passphraseTransportProblem } from "./request-guard";

const env = (allowed?: string) =>
  allowed === undefined ? {} : { AWP_DASHBOARD_ALLOWED_HOSTS: allowed };

function check(method: string, headers: Record<string, string>, allowed?: string) {
  return checkRequest({ method, headers: new Headers(headers) }, env(allowed));
}

const json = { "content-type": "application/json" };

describe("reads: the Host must be the machine itself or an allowed name", () => {
  it.each([
    ["localhost:3000", undefined, true],
    ["127.0.0.1:3417", undefined, true],
    ["[::1]:3000", undefined, true],
    ["LOCALHOST:3000", undefined, true],
    ["localhost", undefined, true],
    // DNS rebinding: a name the attacker controls that resolves to 127.0.0.1
    ["evil.example:3000", undefined, false],
    ["localhost.evil.example:3000", undefined, false],
    ["127.0.0.1.nip.io:3000", undefined, false],
    ["0.0.0.0:3000", undefined, false],
    ["192.168.1.20:3000", undefined, false],
    ["", undefined, false],
    // Explicitly allowed names, with or without a port
    ["box.tailnet:3000", "box.tailnet", true],
    ["box.tailnet:3000", "box.tailnet:3000", true],
    ["box.tailnet:4000", "box.tailnet:3000", false],
    ["BOX.tailnet:3000", " other, box.tailnet ", true],
    ["evil.example:3000", "box.tailnet", false],
  ])("GET with Host %j (allowed %j) passes: %s", (host, allowed, ok) => {
    expect(check("GET", host ? { host } : {}, allowed).ok).toBe(ok);
  });

  it("refuses a read with a foreign Host with 403", () => {
    expect(check("GET", { host: "evil.example:3000" })).toMatchObject({ ok: false, status: 403 });
  });

  it("does not ask a read for an Origin", () => {
    expect(check("GET", { host: "localhost:3000", origin: "https://evil.example" }).ok).toBe(true);
  });
});

describe("loopback addresses", () => {
  it.each([
    ["127.0.0.2:3000", true],
    ["127.255.255.254", true],
    ["127.0.0.256:3000", false],
    ["127.1:3000", false],
    ["2130706433:3000", false],
    ["128.0.0.1:3000", false],
  ])("takes Host %j as this machine: %s", (host, ok) => {
    expect(check("GET", { host }).ok).toBe(ok);
  });
});

describe("a dashboard bound to a network address (AWP_DASHBOARD_EXPOSED=1)", () => {
  const exposed = (headers: Record<string, string>, method = "POST") =>
    checkRequest({ method, headers: new Headers(headers) }, { AWP_DASHBOARD_EXPOSED: "1" });

  it("refuses a change without Origin or Sec-Fetch-Site even on a loopback Host", () => {
    expect(exposed({ host: "localhost:3000", ...json })).toMatchObject({ ok: false, status: 403 });
    expect(exposed({ host: "127.0.0.1:3000", ...json })).toMatchObject({ ok: false, status: 403 });
  });

  it("still takes the page's own change", () => {
    expect(exposed({ host: "localhost:3000", origin: "http://localhost:3000", ...json })).toEqual({
      ok: true,
    });
    expect(exposed({ host: "localhost:3000", "sec-fetch-site": "same-origin", ...json })).toEqual({
      ok: true,
    });
  });

  it("does not change reads", () => {
    expect(exposed({ host: "localhost:3000" }, "GET")).toEqual({ ok: true });
  });
});

describe("writes: same origin, JSON, and the Host check", () => {
  it.each<[string, Record<string, string>, string | undefined, boolean | 403 | 415]>([
    // Same origin, as the dashboard's own fetch sends it
    [
      "same Origin",
      { host: "localhost:3000", origin: "http://localhost:3000", ...json },
      undefined,
      true,
    ],
    [
      "same Origin on 127.0.0.1",
      { host: "127.0.0.1:3417", origin: "http://127.0.0.1:3417", ...json },
      undefined,
      true,
    ],
    [
      "same Origin on [::1]",
      { host: "[::1]:3000", origin: "http://[::1]:3000", ...json },
      undefined,
      true,
    ],
    [
      "JSON with a charset",
      {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "content-type": "application/json; charset=utf-8",
      },
      undefined,
      true,
    ],
    [
      "no Origin, Sec-Fetch-Site same-origin",
      { host: "localhost:3000", "sec-fetch-site": "same-origin", ...json },
      undefined,
      true,
    ],
    // CSRF: a page elsewhere posting to localhost
    [
      "foreign Origin",
      { host: "localhost:3000", origin: "https://evil.example", ...json },
      undefined,
      403,
    ],
    [
      "Origin on another port of localhost",
      { host: "localhost:3000", origin: "http://localhost:5173", ...json },
      undefined,
      403,
    ],
    [
      "Origin with another scheme",
      { host: "localhost:3000", origin: "https://localhost:3000", ...json },
      undefined,
      true,
    ],
    ["Origin null", { host: "localhost:3000", origin: "null", ...json }, undefined, 403],
    [
      "foreign Origin but same-origin Sec-Fetch-Site",
      {
        host: "localhost:3000",
        origin: "https://evil.example",
        "sec-fetch-site": "same-origin",
        ...json,
      },
      undefined,
      403,
    ],
    [
      "no Origin, Sec-Fetch-Site cross-site",
      { host: "localhost:3000", "sec-fetch-site": "cross-site", ...json },
      undefined,
      403,
    ],
    [
      "no Origin, Sec-Fetch-Site same-site",
      { host: "localhost:3000", "sec-fetch-site": "same-site", ...json },
      undefined,
      403,
    ],
    [
      "no Origin, Sec-Fetch-Site none",
      { host: "localhost:3000", "sec-fetch-site": "none", ...json },
      undefined,
      403,
    ],
    // DNS rebinding: the page's own origin is the attacker's name
    [
      "rebinding Host with a matching Origin",
      { host: "evil.example:3000", origin: "http://evil.example:3000", ...json },
      undefined,
      403,
    ],
    // Neither header, as curl sends it: only on a loopback Host
    ["neither header, loopback Host", { host: "127.0.0.1:3000", ...json }, undefined, true],
    [
      "neither header, allowed non-loopback Host",
      { host: "box.tailnet:3000", ...json },
      "box.tailnet",
      403,
    ],
    [
      "same Origin on an allowed Host",
      { host: "box.tailnet:3000", origin: "http://box.tailnet:3000", ...json },
      "box.tailnet",
      true,
    ],
    // A cross-site form post needs no preflight: only JSON is taken
    [
      "form content type",
      {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "content-type": "application/x-www-form-urlencoded",
      },
      undefined,
      415,
    ],
    [
      "text/plain",
      { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "text/plain" },
      undefined,
      415,
    ],
    [
      "multipart",
      {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "content-type": "multipart/form-data; boundary=x",
      },
      undefined,
      415,
    ],
    [
      "no content type",
      { host: "localhost:3000", origin: "http://localhost:3000" },
      undefined,
      415,
    ],
    [
      "a JSON look-alike",
      {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "content-type": "application/jsonx",
      },
      undefined,
      415,
    ],
  ])("POST, %s", (_name, headers, allowed, expected) => {
    const result = check("POST", headers, allowed);
    if (expected === true) expect(result).toEqual({ ok: true });
    else expect(result).toMatchObject({ ok: false, status: expected });
  });

  it.each(["PUT", "PATCH", "DELETE"])("treats %s as a write", (method) => {
    expect(
      check(method, { host: "localhost:3000", origin: "https://evil.example", ...json }).ok
    ).toBe(false);
    expect(
      check(method, { host: "localhost:3000", origin: "http://localhost:3000", ...json }).ok
    ).toBe(true);
  });

  it("checks a foreign Origin before the content type", () => {
    expect(
      check("POST", {
        host: "localhost:3000",
        origin: "https://evil.example",
        "content-type": "text/plain",
      })
    ).toMatchObject({
      status: 403,
    });
  });
});

it("answers a refused request with its status and a reason", async () => {
  const response = guardResponse(
    new Request("http://localhost:3000/api/gate/approvals", {
      method: "POST",
      headers: { host: "localhost:3000", origin: "https://evil.example", ...json },
      body: "{}",
    })
  );
  expect(response?.status).toBe(403);
  expect((await response?.json())?.error).toMatch(/origin/i);
  expect(
    guardResponse(
      new Request("http://localhost:3000/api/gate", { headers: { host: "localhost:3000" } })
    )
  ).toBeNull();
});

describe("a passphrase crosses only the loopback interface", () => {
  it.each([
    // [Host, env, refused]
    ["localhost:3000", {}, false],
    ["127.0.0.1:3417", {}, false],
    ["[::1]:3000", {}, false],
    // Bound to a network address: whoever is on the path reads plain http
    ["localhost:3000", { AWP_DASHBOARD_EXPOSED: "1" }, true],
    ["box.tailnet:3000", { AWP_DASHBOARD_ALLOWED_HOSTS: "box.tailnet" }, true],
    ["192.168.1.20:3000", { AWP_DASHBOARD_EXPOSED: "1" }, true],
    // The explicit opt-in, for a server behind TLS or a tunnel the person trusts
    ["box.tailnet:3000", { AWP_DASHBOARD_EXPOSED: "1", AWP_DASHBOARD_REMOTE_PASSPHRASE: "1" }, false],
    ["localhost:3000", { AWP_DASHBOARD_EXPOSED: "1", AWP_DASHBOARD_REMOTE_PASSPHRASE: "yes" }, true],
  ])("Host %j with %j refused: %s", (host, env, refused) => {
    const problem = passphraseTransportProblem(host, env);
    expect(problem !== null).toBe(refused);
    if (problem) {
      expect(problem).toMatch(/clear text/);
      expect(problem).toMatch(/AWP_DASHBOARD_REMOTE_PASSPHRASE=1/);
    }
  });
});
