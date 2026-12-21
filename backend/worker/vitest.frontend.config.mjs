import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/frontend-session-migration.test.js"],
    testTimeout: 15000,
    hookTimeout: 15000
  }
});
