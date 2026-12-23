import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { resolve, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { requireWorkspaceRoot } from "../lib/cli-utils.js";

/**
 * Locate the awp-dashboard package directory by resolving its package.json.
 */
function findDashboardDir(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve("@agent-workspace/dashboard/package.json");
    return dirname(pkgPath);
  } catch {
    return null;
  }
}

const LOOPBACK =
  /^(localhost|127\.(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){2}|::1|\[::1\])$/i;
const WILDCARD = new Set(["0.0.0.0", "::", "[::]"]);
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function checkHost(host: string): void {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(bare) === 0 && !HOSTNAME.test(host))
    throw new Error(`Not a host name or IP address: "${host}"`);
}

function checkPort(port: string): void {
  const n = /^\d{1,5}$/.test(port) ? Number(port) : NaN;
  if (!(n >= 1 && n <= 65535)) throw new Error(`Not a port number from 1 to 65535: "${port}"`);
}

/**
 * How Next runs: the production server (`next start`) on 127.0.0.1 unless a
 * host is given, the development server only with `dev`. The dashboard decides
 * approval requests, so binding elsewhere marks the server as exposed (the
 * request guard then takes changes only from the dashboard's own pages) and
 * comes with a warning.
 */
export function dashboardServer(
  opts: { port: string; host?: string; dev?: boolean },
  env: NodeJS.ProcessEnv = process.env
): {
  host: string;
  nextArgs: string[];
  env: Record<string, string>;
  url: string;
  warning: string | null;
} {
  const host = opts.host ?? "127.0.0.1";
  checkHost(host);
  checkPort(opts.port);
  const loopback = LOOPBACK.test(host);
  const shown = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const extra: Record<string, string> = { NEXT_TELEMETRY_DISABLED: "1" };
  if (!loopback) {
    extra.AWP_DASHBOARD_EXPOSED = "1";
    // The address given is one the browser will use; a wildcard is not
    if (!WILDCARD.has(host)) {
      const given = `${shown}:${opts.port}`;
      extra.AWP_DASHBOARD_ALLOWED_HOSTS = env.AWP_DASHBOARD_ALLOWED_HOSTS
        ? `${env.AWP_DASHBOARD_ALLOWED_HOSTS},${given}`
        : given;
    }
  }
  return {
    host,
    nextArgs: [opts.dev ? "dev" : "start", "--hostname", host, "--port", opts.port],
    env: extra,
    url: `http://${WILDCARD.has(host) ? "127.0.0.1" : shown}:${opts.port}`,
    warning: loopback
      ? null
      : `Warning: ${host} is not loopback. The dashboard is reachable from the network, and its Host and ` +
        `Origin checks are not authentication: anyone who can reach this address can read the ledger and ` +
        `decide approvals. Changes are taken only from the dashboard's own pages. Other names it should ` +
        `answer to go in AWP_DASHBOARD_ALLOWED_HOSTS.`,
  };
}

function newestMtime(path: string): number {
  if (!existsSync(path)) return 0;
  const info = statSync(path);
  if (!info.isDirectory()) return info.mtimeMs;
  let newest = info.mtimeMs;
  for (const name of readdirSync(path)) newest = Math.max(newest, newestMtime(join(path, name)));
  return newest;
}

/** True when the dashboard has no production build, or a source file is newer than it */
export function needsBuild(dashboardDir: string): boolean {
  const buildId = join(dashboardDir, ".next", "BUILD_ID");
  if (!existsSync(buildId)) return true;
  const built = statSync(buildId).mtimeMs;
  const sources = [
    "src",
    "public",
    "package.json",
    "next.config.ts",
    "next.config.js",
    "next.config.mjs",
  ];
  return sources.some((name) => newestMtime(join(dashboardDir, name)) > built);
}

/**
 * awp dashboard — launch the governance dashboard
 */
export async function dashboardCommand(opts: {
  port?: string;
  host?: string;
  dev?: boolean;
  workspace?: string;
}): Promise<void> {
  const port = opts.port || "3000";
  let server: ReturnType<typeof dashboardServer>;
  try {
    server = dashboardServer({ port, host: opts.host, dev: opts.dev });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // Resolve workspace root
  let workspace: string;
  if (opts.workspace) {
    workspace = resolve(opts.workspace);
  } else {
    workspace = await requireWorkspaceRoot();
  }

  // Find dashboard package
  const dashboardDir = findDashboardDir();
  if (!dashboardDir) {
    console.error("Could not find @agent-workspace/dashboard package.");
    console.error("Make sure it is installed in your project.");
    process.exit(1);
  }
  let nextBin: string;
  try {
    nextBin = createRequire(join(dashboardDir, "package.json")).resolve("next/dist/bin/next");
  } catch {
    console.error("Could not find Next.js next to the dashboard package.");
    process.exit(1);
  }

  const env = { ...process.env, ...server.env, AWP_WORKSPACE: workspace, PORT: port };

  console.log(`Starting AWP Dashboard...`);
  console.log(`  Workspace: ${workspace}`);
  console.log(`  Dashboard: ${dashboardDir}`);
  console.log(`  Port:      ${port}`);
  console.log(`  Host:      ${server.host}`);
  console.log(`  Server:    ${opts.dev ? "development (next dev)" : "production (next start)"}`);
  console.log();
  console.log(`  ${server.url}`);
  console.log();
  if (server.warning) {
    console.warn(server.warning);
    console.warn();
  }

  if (!opts.dev && needsBuild(dashboardDir)) {
    console.log("Building the dashboard (once, and again after its sources change)...");
    const build = spawnSync(process.execPath, [nextBin, "build"], {
      cwd: dashboardDir,
      env,
      stdio: "inherit",
    });
    if (build.status !== 0) {
      console.error("The dashboard build failed.");
      process.exit(build.status ?? 1);
    }
  }

  // Node runs Next directly: no shell sees the arguments
  const child = spawn(process.execPath, [nextBin, ...server.nextArgs], {
    cwd: dashboardDir,
    env,
    stdio: "inherit",
  });

  child.on("error", (err) => {
    console.error(`Failed to start dashboard: ${err.message}`);
    process.exit(1);
  });

  child.on("exit", (code) => {
    process.exit(code ?? 0);
  });

  // Handle Ctrl+C gracefully
  process.on("SIGINT", () => {
    child.kill("SIGINT");
  });

  process.on("SIGTERM", () => {
    child.kill("SIGTERM");
  });
}
