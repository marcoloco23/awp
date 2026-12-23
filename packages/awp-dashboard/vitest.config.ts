import { defineConfig } from "vitest/config";
import path from "path";
import { tmpdir } from "os";

export default defineConfig({
  oxc: {
    jsx: { runtime: "automatic" },
  },
  test: {
    globals: true,
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./vitest.setup.ts"],
    // Locks name their machine by an id file; tests must not create the developer's own
    env: {
      AWP_MACHINE_ID_FILE: path.join(tmpdir(), "awp-test-machine-id"),
      // Never the machine's own trust file (/etc/awp/gate-approver.json)
      AWP_GATE_TRUST_FILE: path.join(tmpdir(), "awp-test-no-system-trust.json"),
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
