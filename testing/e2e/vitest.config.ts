import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["testing/e2e/**/*.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 90_000,
    hookTimeout: 60_000,
  },
});
