import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => ({
  test: {
    include: ["apps/*/src/**/*.test.ts", "packages/*/src/**/*.test.ts", "scripts/**/*.test.ts"],
    environment: "node",
    // Database tests share one test database, so test files run one at a time.
    fileParallelism: false,
    // Load .env (all keys, not only VITE_*) so tests can find TEST_DATABASE_URL.
    env: loadEnv(mode, process.cwd(), ""),
  },
}));
