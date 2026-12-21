import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.resolve(here, "../migrations"));
      return {
        wrangler: { configPath: path.resolve(here, "wrangler.toml") },
        miniflare: {
          bindings: {
            ALLOWED_ORIGINS: "https://tracker.example.test",
            SPOTIFY_CLIENT_ID: "local-test-client-id",
            SPOTIFY_REDIRECT_URI: "https://api.example.test/oauth/callback",
            SPOTIFY_SCOPES: "user-read-private user-read-email",
            TOKEN_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            ENCRYPTION_KEY_VERSION: "test-v1",
            TEST_MIGRATIONS: migrations
          }
        }
      };
    })
  ],
  test: {
    include: ["test/**/*.integration.test.js", "test/frontend-session-migration.test.js"],
    setupFiles: ["./test/apply-migrations.js"],
    testTimeout: 15000,
    hookTimeout: 15000
  }
});
