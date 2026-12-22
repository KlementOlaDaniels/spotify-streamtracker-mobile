import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/frontend-session-migration.test.js", "test/historical-archive-restore.behavior.test.js"],
    testTimeout: 15000,
    hookTimeout: 15000
  }
});
