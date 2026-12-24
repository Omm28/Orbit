import { defineConfig } from "vitest/config";

// Tests that drive a real headless Chromium. Slower than unit tests and need
// `npx playwright install chromium`, so they run as their own CI job.
export default defineConfig({
  test: {
    include: ["tests/browser/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    silent: true,
    globalSetup: "./tests/support/tempFolder.ts",
  },
});
