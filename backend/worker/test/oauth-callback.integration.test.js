import { describe, expect, it, vi } from "vitest";
import { env, exports } from "cloudflare:workers";

const ORIGIN = "https://tracker.example.test";
const OAUTH_COOKIE = "__Host-st_oauth";
const encoder = new TextEncoder();

function b64url(bytes) {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function hash(value) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

async function encryptVerifier(verifier, transactionId) {
  const keyBytes = Uint8Array.from(atob(env.TOKEN_ENCRYPTION_KEY), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: encoder.encode("oauth:" + transactionId) },
    key,
    encoder.encode(verifier)
  );
  return { nonce: b64url(nonce), ciphertext: b64url(new Uint8Array(ciphertext)) };
}

async function createTransaction() {
  const state = "state-" + crypto.randomUUID();
  const binding = "binding-" + crypto.randomUUID();
  const verifier = "verifier-" + crypto.randomUUID();
  const transactionId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const encrypted = await encryptVerifier(verifier, transactionId);
  await env.DB.prepare(`INSERT INTO oauth_transactions
    (transaction_id,state_hash,browser_binding_hash,pkce_verifier_ciphertext,
     pkce_verifier_nonce,encryption_key_version,redirect_uri,expires_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .bind(transactionId, await hash(state), await hash(binding), encrypted.ciphertext,
      encrypted.nonce, "test-v1", "https://api.example.test/oauth/callback",
      now + 600, now).run();
  return { state, binding, verifier, transactionId };
}

function callbackRequest({ state, binding }) {
  const url = new URL("https://worker.test/oauth/callback");
  url.searchParams.set("code", "mock-authorization-code");
  url.searchParams.set("state", state);
  return new Request(url, { redirect: "manual", headers: { Cookie: OAUTH_COOKIE + "=" + binding } });
}

describe("Spotify OAuth callback integration", () => {
  it("exchanges the code, verifies Spotify identity, encrypts tokens and creates a usable session", async () => {
    const tx = await createTransaction();
    const calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url) === "https://accounts.spotify.com/api/token") {
        const body = new URLSearchParams(options.body);
        expect(body.get("code")).toBe("mock-authorization-code");
        expect(body.get("code_verifier")).toBe(tx.verifier);
        expect(body.get("redirect_uri")).toBe("https://api.example.test/oauth/callback");
        return Response.json({
          access_token: "mock-access-token",
          refresh_token: "mock-refresh-token",
          expires_in: 3600,
          scope: "user-read-private"
        });
      }
      if (String(url) === "https://api.spotify.com/v1/me") {
        expect(options.headers.Authorization).toBe("Bearer mock-access-token");
        return Response.json({ id: "oauth-integration-user", display_name: "OAuth Test User" });
      }
      throw new Error("Unexpected outbound URL: " + url);
    }));

    try {
      const response = await exports.default.fetch(callbackRequest(tx), env);
      const responseBody = await response.clone().text();
      expect(response.status, `callback status=${response.status}; body=${responseBody}; request=${callbackRequest(tx).url}; tx=${JSON.stringify(await env.DB.prepare("SELECT redirect_uri,consumed_at FROM oauth_transactions WHERE transaction_id=?").bind(tx.transactionId).first())}`).toBe(302);
      expect(response.headers.get("location")).toBe(ORIGIN);
      const setCookie = response.headers.get("set-cookie") || "";
      const sessionToken = setCookie.match(/__Host-st_session=([^;,]+)/)?.[1];
      expect(sessionToken).toBeTruthy();
      expect(setCookie).toContain("__Host-st_oauth=");
      expect(calls.map(call => call.url)).toEqual([
        "https://accounts.spotify.com/api/token",
        "https://api.spotify.com/v1/me"
      ]);

      const user = await env.DB.prepare(
        "SELECT user_id,spotify_user_id,spotify_display_name FROM users WHERE spotify_user_id=?"
      ).bind("oauth-integration-user").first();
      expect(user).toMatchObject({
        spotify_user_id: "oauth-integration-user",
        spotify_display_name: "OAuth Test User"
      });
      const connection = await env.DB.prepare(
        "SELECT access_token_ciphertext,refresh_token_ciphertext FROM spotify_connections WHERE user_id=?"
      ).bind(user.user_id).first();
      expect(connection.access_token_ciphertext).not.toBe("mock-access-token");
      expect(connection.refresh_token_ciphertext).not.toBe("mock-refresh-token");

      const auth = await exports.default.fetch(new Request("https://worker.test/auth/me", {
        headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + sessionToken }
      }), env);
      expect(auth.status).toBe(200);
      expect(await auth.json()).toMatchObject({
        authenticated: true,
        user: { spotifyUserId: "oauth-integration-user", displayName: "OAuth Test User" },
        role: "user"
      });

      const transaction = await env.DB.prepare(
        "SELECT consumed_at FROM oauth_transactions WHERE transaction_id=?"
      ).bind(tx.transactionId).first();
      expect(transaction.consumed_at).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects a Spotify identity response without an ID and does not create a user", async () => {
    const tx = await createTransaction();
    vi.stubGlobal("fetch", vi.fn(async url => {
      if (String(url) === "https://accounts.spotify.com/api/token") {
        return Response.json({
          access_token: "mock-access-token",
          refresh_token: "mock-refresh-token",
          expires_in: 3600
        });
      }
      return Response.json({ display_name: "Missing ID" });
    }));

    try {
      const response = await exports.default.fetch(callbackRequest(tx), env);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: "Spotify identity verification failed" });
      const user = await env.DB.prepare(
        "SELECT user_id FROM users WHERE spotify_user_id=''"
      ).first();
      expect(user).toBeNull();
      const transaction = await env.DB.prepare(
        "SELECT consumed_at FROM oauth_transactions WHERE transaction_id=?"
      ).bind(tx.transactionId).first();
      expect(transaction.consumed_at).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
