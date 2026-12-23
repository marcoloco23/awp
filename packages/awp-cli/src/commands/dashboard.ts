import { spawn } from "node:child_process";
import { resolve, dirname } from "node:path";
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

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i;

/**
 * Where Next listens: 127.0.0.1 unless a host is given. The dashboard decides
 * approval requests, so binding elsewhere comes with a warning.
 */
export function dashboardServer(opts: { port: string; host?: string }): {
  host: string;
  args: string[];
  url: string;
  warning: string | null;
} {
  const host = opts.host ?? "127.0.0.1";
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(host)) throw new Error(`Not a host name or address: "${host}"`);
  const loopback = LOOPBACK.test(host);
  const shown = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return {
    host,
    args: ["next", "dev", "--port", opts.port, "--hostname", host],
    url: `http://${shown}:${opts.port}`,
    warning: loopback
      ? null
      : `Warning: ${host} is not loopback. The dashboard, which approves and denies requests, becomes reachable ` +
        `from the network. It answers only to the names in AWP_DASHBOARD_ALLOWED_HOSTS besides localhost; ` +
        `set it to the name you will open it under.`,
  };
}

/**
 * awp dashboard — launch the governance dashboard
 */
export async function dashboardCommand(opts: {
  port?: string;
  host?: string;
  workspace?: string;
}): Promise<void> {
  const port = opts.port || "3000";
  let server: ReturnType<typeof dashboardServer>;
  try {
    server = dashboardServer({ port, host: opts.host });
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

  console.log(`Starting AWP Dashboard...`);
  console.log(`  Workspace: ${workspace}`);
  console.log(`  Dashboard: ${dashboardDir}`);
  console.log(`  Port:      ${port}`);
  console.log(`  Host:      ${server.host}`);
  console.log();
  console.log(`  ${server.url}`);
  console.log();
  if (server.warning) {
    console.warn(server.warning);
    console.warn();
  }

  const child = spawn("npx", server.args, {
    cwd: dashboardDir,
    env: {
      ...process.env,
      AWP_WORKSPACE: workspace,
      PORT: port,
    },
    stdio: "inherit",
    shell: true,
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
