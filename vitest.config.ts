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
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["packages/*/src/**/*.ts"],
      exclude: ["packages/*/src/**/*.test.ts", "**/node_modules/**"],
    },
  },
});
