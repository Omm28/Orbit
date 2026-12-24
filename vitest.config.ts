import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts"],
    // Some tests start the CLI or the MCP server as a process, which takes
    // seconds on a busy machine.
    testTimeout: 30_000,
    // The agent logger writes to stdout; keep test output readable.
    silent: true,
    globalSetup: "./tests/support/tempFolder.ts",
  },
});
