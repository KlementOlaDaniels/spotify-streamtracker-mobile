import { describe, expect, it } from "vitest";
import { env, exports } from "cloudflare:workers";

async function insertTransaction(label, { expiresAt, consumedAt = null }) {
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(`
    INSERT INTO oauth_transactions
      (transaction_id,state_hash,browser_binding_hash,pkce_verifier_ciphertext,
       pkce_verifier_nonce,encryption_key_version,redirect_uri,expires_at,consumed_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)
  `).bind(
    "cleanup-" + label,
    "state-" + label,
    "binding-" + label,
    "ciphertext-placeholder",
    "nonce-placeholder",
    "test-v1",
    "https://api.example.test/oauth/callback",
    expiresAt,
    consumedAt,
    now
  ).run();
}

async function exists(transactionId) {
  const row = await env.DB.prepare(
    "SELECT transaction_id FROM oauth_transactions WHERE transaction_id=?"
  ).bind(transactionId).first();
  return Boolean(row);
}

describe("scheduled OAuth transaction cleanup", () => {
  it("removes only transactions older than the 24-hour retention window", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cutoff = now - 86400;

    await insertTransaction("old-expired", { expiresAt: cutoff - 60 });
    await insertTransaction("recent-expired", { expiresAt: now - 60 });
    await insertTransaction("old-consumed", {
      expiresAt: now - 7200,
      consumedAt: cutoff - 60
    });
    await insertTransaction("recent-consumed", {
      expiresAt: now - 7200,
      consumedAt: now - 60
    });
    await insertTransaction("active", { expiresAt: now + 600 });

    await env.DB.prepare(
      "INSERT INTO users(user_id,spotify_user_id,spotify_display_name) VALUES(?,?,?)"
    ).bind("cleanup-sentinel-user", "cleanup-sentinel-spotify", "Cleanup Sentinel").run();

    await exports.default.scheduled({ scheduledTime: Date.now() }, env, {});

    expect(await exists("cleanup-old-expired")).toBe(false);
    expect(await exists("cleanup-old-consumed")).toBe(false);
    expect(await exists("cleanup-recent-expired")).toBe(true);
    expect(await exists("cleanup-recent-consumed")).toBe(true);
    expect(await exists("cleanup-active")).toBe(true);

    const sentinel = await env.DB.prepare(
      "SELECT spotify_user_id FROM users WHERE user_id=?"
    ).bind("cleanup-sentinel-user").first();
    expect(sentinel.spotify_user_id).toBe("cleanup-sentinel-spotify");
  });

  it("limits each scheduled cleanup run to 500 rows", async () => {
    const now = Math.floor(Date.now() / 1000);
    const oldExpiry = now - 90000;
    for (let i = 0; i < 501; i++) {
      await insertTransaction("batch-" + i, { expiresAt: oldExpiry });
    }

    await exports.default.scheduled({ scheduledTime: Date.now() }, env, {});

    const remaining = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM oauth_transactions WHERE transaction_id LIKE 'cleanup-batch-%'"
    ).first();
    expect(remaining.count).toBe(1);
  });
});
