/**
 * Who may talk to the dashboard. The dashboard decides approval requests, so a
 * request must come from this machine's own browser tab or a local tool:
 *
 * - Every request: the `Host` header must name this machine (`localhost`,
 *   `127.x.x.x`, `[::1]`, any port) or a host listed in
 *   `AWP_DASHBOARD_ALLOWED_HOSTS` (comma separated, `name` or `name:port`,
 *   exact names: no wildcards).
 *   This stops DNS rebinding, where a web page's own name is made to resolve to
 *   127.0.0.1 and the page then reads or writes the dashboard as same-origin.
 * - Writes (anything but GET, HEAD and OPTIONS): the `Origin` must be the
 *   dashboard's own; without an `Origin`, `Sec-Fetch-Site` must say
 *   `same-origin`; with neither (curl, scripts), only on a loopback Host, and
 *   never when the server is bound to a network address
 *   (`AWP_DASHBOARD_EXPOSED=1`, which `awp dashboard --host` sets): there a
 *   peer can send `Host: localhost` itself. This stops a page elsewhere in the
 *   user's browser from posting to localhost.
 * - Writes with a body must be JSON: a form or text/plain post, which a page
 *   elsewhere can send without a preflight, is refused.
 *
 * The client's socket address is not checked: Next does not give it to route
 * handlers or middleware. The bind address (127.0.0.1 by default) covers it.
 * None of this is authentication: on a network address, anyone who can reach
 * it can read the ledger and, from a page of their own, decide approvals.
 *
 * Pure header logic, used by the middleware for every request and again by
 * each route that changes state.
 */

export type GuardResult = { ok: true } | { ok: false; status: 403 | 415; reason: string };

interface GuardEnv {
  AWP_DASHBOARD_ALLOWED_HOSTS?: string;
  AWP_DASHBOARD_EXPOSED?: string;
  AWP_DASHBOARD_REMOTE_PASSPHRASE?: string;
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Split `name:port`, `[v6]:port` or `name` into its name and port */
function splitHost(value: string): { name: string; port: string | null } | null {
  const v = value.trim().toLowerCase();
  if (!v) return null;
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::(\d+))?$/.exec(v);
  return m ? { name: m[1], port: m[2] ?? null } : null;
}

const LOOPBACK_NAMES = new Set(["localhost", "[::1]"]);
/** 127.0.0.0/8 written as four decimal octets */
const OCTET = "(25[0-5]|2[0-4]\\d|1?\\d?\\d)";
const LOOPBACK_V4 = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

const isLoopbackName = (name: string) => LOOPBACK_NAMES.has(name) || LOOPBACK_V4.test(name);

function isLoopbackHost(host: string): boolean {
  const parsed = splitHost(host);
  return parsed !== null && isLoopbackName(parsed.name);
}

function isAllowedHost(host: string, env: GuardEnv): boolean {
  const parsed = splitHost(host);
  if (!parsed) return false;
  if (isLoopbackName(parsed.name)) return true;
  for (const entry of (env.AWP_DASHBOARD_ALLOWED_HOSTS ?? "").split(",")) {
    const allowed = splitHost(entry);
    if (
      allowed &&
      allowed.name === parsed.name &&
      (allowed.port === null || allowed.port === parsed.port)
    )
      return true;
  }
  return false;
}

/** The host part (`name:port`) of an Origin header, or null when it is not a URL (`null`) */
function originHost(origin: string): string | null {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" || url.protocol === "https:" ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Default ports are left out of an Origin; a Host may or may not carry them */
function sameHost(a: string, b: string): boolean {
  const strip = (h: string) => h.toLowerCase().replace(/:(80|443)$/, "");
  return strip(a) === strip(b);
}

function isJson(contentType: string | null): boolean {
  if (!contentType) return false;
  const type = contentType.split(";")[0].trim().toLowerCase();
  return type === "application/json";
}

export function checkRequest(
  request: { method: string; headers: Headers },
  env: GuardEnv = process.env as GuardEnv
): GuardResult {
  const host = request.headers.get("host") ?? "";
  if (!isAllowedHost(host, env))
    return {
      ok: false,
      status: 403,
      reason: `Host "${host}" is not this machine. To reach the dashboard under that name, add it to AWP_DASHBOARD_ALLOWED_HOSTS.`,
    };
  if (READ_METHODS.has(request.method.toUpperCase())) return { ok: true };

  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (origin !== null) {
    const from = originHost(origin);
    if (from === null || !sameHost(from, host))
      return {
        ok: false,
        status: 403,
        reason: `A change from origin "${origin}" is refused: only the dashboard's own pages may make one.`,
      };
  } else if (fetchSite !== null) {
    if (fetchSite.toLowerCase() !== "same-origin")
      return {
        ok: false,
        status: 403,
        reason: `A change from a ${fetchSite} request is refused: only the dashboard's own pages may make one.`,
      };
  } else if (env.AWP_DASHBOARD_EXPOSED === "1") {
    return {
      ok: false,
      status: 403,
      reason:
        "The dashboard is bound to a network address: a change is taken only from its own pages (Origin).",
    };
  } else if (!isLoopbackHost(host)) {
    return {
      ok: false,
      status: 403,
      reason: "A change without an Origin header is taken only on localhost.",
    };
  }

  if (!isJson(request.headers.get("content-type")))
    return { ok: false, status: 415, reason: "A change must be sent as application/json." };
  return { ok: true };
}

/** A refusal as a JSON response, or null when the request may go on */
export function guardResponse(request: { method: string; headers: Headers }): Response | null {
  const result = checkRequest(request);
  if (result.ok) return null;
  return Response.json({ error: result.reason }, { status: result.status });
}

/**
 * Why the approver's passphrase must not be sent to this server, or null when
 * it may. The dashboard serves plain http: on a server bound to a network
 * address (`AWP_DASHBOARD_EXPOSED=1`), or reached under a name that is not
 * loopback, the passphrase would cross the network in clear text. A person
 * who has put TLS or a tunnel they trust in front of it sets
 * `AWP_DASHBOARD_REMOTE_PASSPHRASE=1`.
 */
export function passphraseTransportProblem(
  host: string,
  env: GuardEnv = process.env as GuardEnv
): string | null {
  if (env.AWP_DASHBOARD_REMOTE_PASSPHRASE === "1") return null;
  const where =
    env.AWP_DASHBOARD_EXPOSED === "1"
      ? "The dashboard is bound to a network address"
      : !isLoopbackHost(host)
        ? `The dashboard was reached as "${host}", which is not this machine's loopback address`
        : null;
  if (where === null) return null;
  return (
    `${where}, and it serves plain http: the approver's passphrase would cross the network in clear text. ` +
    `Signed decisions are taken only on 127.0.0.1 or localhost; approve with "awp gate approve" or open the dashboard on this machine. ` +
    `Behind TLS or a tunnel you trust, set AWP_DASHBOARD_REMOTE_PASSPHRASE=1. Nothing was changed.`
  );
}

/** A 403 for a route that takes the passphrase, or null when it may go on */
export function passphraseTransportResponse(request: { headers: Headers }): Response | null {
  const problem = passphraseTransportProblem(request.headers.get("host") ?? "");
  return problem === null ? null : Response.json({ error: problem }, { status: 403 });
}
