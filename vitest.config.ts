import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["packages/*/src/**/*.test.ts"],
    exclude: ["packages/awp-dashboard/**", "**/node_modules/**"],
    // The CLI end-to-end tests start up to ten processes each and take 3 to 5 s on a
    // busy CI runner: the 5 s default turns runner load into red builds
    testTimeout: 30_000,
    // Locks name their machine by an id file; tests must not create the developer's own
    env: { AWP_MACHINE_ID_FILE: join(tmpdir(), "awp-test-machine-id") },
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["packages/*/src/**/*.ts"],
      exclude: ["packages/*/src/**/*.test.ts", "**/node_modules/**"],
    },
  },
});
