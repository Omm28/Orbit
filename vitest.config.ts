import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts"],
    // The agent logger writes to stdout; keep test output readable.
    silent: true,
  },
});
