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


async function encryptConnectionToken(value, aad) {
  const keyBytes = Uint8Array.from(atob(env.TOKEN_ENCRYPTION_KEY), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(value)
  );
  return { nonce: b64url(nonce), ciphertext: b64url(new Uint8Array(ciphertext)) };
}

async function createTransaction(binding = "binding-" + crypto.randomUUID()) {
  const state = "state-" + crypto.randomUUID();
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
  it("handles a non-JSON Spotify profile response without throwing a Worker exception", async () => {
    const tx = await createTransaction();
    const logLines = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation(value => logLines.push(String(value)));
    vi.stubGlobal("fetch", vi.fn(async url => {
      if (String(url) === "https://accounts.spotify.com/api/token") {
        return Response.json({
          access_token: "plain-text-profile-access-token",
          refresh_token: "plain-text-profile-refresh-token",
          expires_in: 3600,
          scope: "user-read-private"
        });
      }
      if (String(url) === "https://api.spotify.com/v1/me") {
        return new Response("The user is not authorized", {
          status: 401,
          headers: { "content-type": "text/plain; charset=utf-8" }
        });
      }
      throw new Error("Unexpected outbound URL: " + url);
    }));

    try {
      const response = await exports.default.fetch(callbackRequest(tx), env);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "Spotify identity verification returned an invalid response"
      });
      expect(response.headers.get("set-cookie")).toContain("__Host-st_oauth=");
      const events = logLines.map(line => JSON.parse(line));
      expect(events).toContainEqual(expect.objectContaining({
        event: "oauth_provider_response_invalid_json",
        provider: "spotify_profile",
        stage: "spotify_identity_response",
        status: 401,
        response_excerpt: "The user is not authorized"
      }));
      expect(logLines.join("\n")).not.toMatch(/plain-text-profile-access-token|plain-text-profile-refresh-token/);
      const user = await env.DB.prepare(
        "SELECT user_id FROM users WHERE spotify_user_id=?"
      ).bind("plain-text-profile-user").first();
      expect(user).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      logSpy.mockRestore();
    }
  });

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




  it("does not consume an OAuth transaction when the browser binding does not match", async () => {
    const tx = await createTransaction();
    let tokenCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async url => {
      if (String(url) === "https://accounts.spotify.com/api/token") {
        tokenCalls++;
        return Response.json({
          access_token: "binding-check-access-token",
          refresh_token: "binding-check-refresh-token",
          expires_in: 3600,
          scope: "user-read-private"
        });
      }
      if (String(url) === "https://api.spotify.com/v1/me") {
        return Response.json({ id: "oauth-binding-check-user", display_name: "Binding Check" });
      }
      throw new Error("Unexpected outbound URL: " + url);
    }));

    try {
      const mismatched = await exports.default.fetch(callbackRequest({
        state: tx.state,
        binding: "wrong-browser-binding"
      }), env);
      expect(mismatched.status).toBe(400);
      expect(tokenCalls).toBe(0);

      const transactionAfterMismatch = await env.DB.prepare(
        "SELECT consumed_at FROM oauth_transactions WHERE transaction_id=?"
      ).bind(tx.transactionId).first();
      expect(transactionAfterMismatch.consumed_at).toBeNull();

      const valid = await exports.default.fetch(callbackRequest(tx), env);
      expect(valid.status).toBe(302);
      expect(tokenCalls).toBe(1);

      const transactionAfterValid = await env.DB.prepare(
        "SELECT consumed_at FROM oauth_transactions WHERE transaction_id=?"
      ).bind(tx.transactionId).first();
      expect(transactionAfterValid.consumed_at).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });


  it("handles two distinct OAuth transactions completing for the same new Spotify identity", async () => {
    const first = await createTransaction();
    const second = await createTransaction();
    let tokenCalls = 0;
    let profileCalls = 0;
    let releaseProfiles;
    const profileBarrier = new Promise(resolve => { releaseProfiles = resolve; });
    vi.stubGlobal("fetch", vi.fn(async url => {
      if (String(url) === "https://accounts.spotify.com/api/token") {
        tokenCalls++;
        return Response.json({
          access_token: "parallel-access-" + tokenCalls,
          refresh_token: "parallel-refresh-" + tokenCalls,
          expires_in: 3600,
          scope: "user-read-private"
        });
      }
      if (String(url) === "https://api.spotify.com/v1/me") {
        profileCalls++;
        if (profileCalls === 2) releaseProfiles();
        await profileBarrier;
        return Response.json({ id: "oauth-parallel-first-login", display_name: "Parallel Login" });
      }
      throw new Error("Unexpected outbound URL: " + url);
    }));

    try {
      const responses = await Promise.all([
        exports.default.fetch(callbackRequest(first), env),
        exports.default.fetch(callbackRequest(second), env)
      ]);
      expect(responses.map(response => response.status)).toEqual([302, 302]);

      const users = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM users WHERE spotify_user_id=?"
      ).bind("oauth-parallel-first-login").first();
      expect(users.count).toBe(1);

      const connections = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM spotify_connections WHERE spotify_user_id=? AND disconnected_at IS NULL"
      ).bind("oauth-parallel-first-login").first();
      expect(connections.count).toBe(1);

      const sessions = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM sessions s JOIN users u ON u.user_id=s.user_id WHERE u.spotify_user_id=?"
      ).bind("oauth-parallel-first-login").first();
      expect(sessions.count).toBe(2);

      const authStatuses = [];
      for (const response of responses) {
        const cookie = response.headers.get("set-cookie") || "";
        const token = cookie.match(/__Host-st_session=([^;,]+)/)?.[1];
        expect(token).toBeTruthy();
        const auth = await exports.default.fetch(new Request("https://worker.test/auth/me", {
          headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + token }
        }), env);
        authStatuses.push(auth.status);
      }
      expect(authStatuses.sort()).toEqual([200, 200]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("consumes a single OAuth transaction only once under concurrent callbacks", async () => {
    const tx = await createTransaction();
    let tokenCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async url => {
      if (String(url) === "https://accounts.spotify.com/api/token") {
        tokenCalls++;
        await new Promise(resolve => setTimeout(resolve, 40));
        return Response.json({
          access_token: "single-use-access-token",
          refresh_token: "single-use-refresh-token",
          expires_in: 3600,
          scope: "user-read-private"
        });
      }
      if (String(url) === "https://api.spotify.com/v1/me") {
        return Response.json({ id: "oauth-single-use-user", display_name: "Single Use User" });
      }
      throw new Error("Unexpected outbound URL: " + url);
    }));

    try {
      const responses = await Promise.all([
        exports.default.fetch(callbackRequest(tx), env),
        exports.default.fetch(callbackRequest(tx), env)
      ]);
      expect(responses.map(response => response.status).sort()).toEqual([302, 400]);
      expect(tokenCalls).toBe(1);

      const user = await env.DB.prepare(
        "SELECT user_id FROM users WHERE spotify_user_id=?"
      ).bind("oauth-single-use-user").first();
      expect(user).toBeTruthy();

      const sessions = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM sessions WHERE user_id=?"
      ).bind(user.user_id).first();
      expect(sessions.count).toBe(1);

      const transaction = await env.DB.prepare(
        "SELECT consumed_at FROM oauth_transactions WHERE transaction_id=?"
      ).bind(tx.transactionId).first();
      expect(transaction.consumed_at).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reauthorizes an existing Spotify identity without invalidating its other device sessions", async () => {
    const spotifyId = "oauth-reconnect-user";
    const userId = "oauth-reconnect-internal-user";
    const otherSpotifyId = "oauth-reconnect-other-user";
    const otherUserId = "oauth-reconnect-other-internal-user";
    const oldSession = "oauth-reconnect-old-session";
    const otherSession = "oauth-reconnect-other-session";
    const now = Math.floor(Date.now() / 1000);
    const oldConnectionId = crypto.randomUUID();
    const otherConnectionId = crypto.randomUUID();

    await env.DB.prepare("INSERT INTO users(user_id,spotify_user_id,spotify_display_name) VALUES(?,?,?)")
      .bind(userId, spotifyId, "Before Reconnect").run();
    await env.DB.prepare("INSERT INTO users(user_id,spotify_user_id,spotify_display_name) VALUES(?,?,?)")
      .bind(otherUserId, otherSpotifyId, "Other Account").run();

    for (const account of [
      { userId, spotifyId, connectionId: oldConnectionId },
      { userId: otherUserId, spotifyId: otherSpotifyId, connectionId: otherConnectionId }
    ]) {
      const access = await encryptConnectionToken("old-access-" + account.spotifyId,
        "spotify:" + account.spotifyId + ":" + account.connectionId + ":access");
      const refresh = await encryptConnectionToken("old-refresh-" + account.spotifyId,
        "spotify:" + account.spotifyId + ":" + account.connectionId + ":refresh");
      await env.DB.prepare(`INSERT INTO spotify_connections
        (connection_id,user_id,spotify_user_id,access_token_ciphertext,access_token_nonce,
         refresh_token_ciphertext,refresh_token_nonce,encryption_key_version,scopes,
         access_expires_at,generation,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,1,?)`)
        .bind(account.connectionId, account.userId, account.spotifyId, access.ciphertext,
          access.nonce, refresh.ciphertext, refresh.nonce, "test-v1", "user-read-private",
          now + 3600, now).run();
    }

    for (const session of [
      { token: oldSession, userId },
      { token: otherSession, userId: otherUserId }
    ]) {
      await env.DB.prepare(`INSERT INTO sessions
        (session_id,session_token_hash,user_id,connection_generation,expires_at,created_at,last_seen_at)
        VALUES(?,?,?,?,?,?,?)`)
        .bind(crypto.randomUUID(), await hash(session.token), session.userId, 1,
          now + 3600, now, now).run();
    }

    await env.DB.prepare("INSERT INTO admin_allowlist(spotify_user_id,role) VALUES(?,'main_admin') ON CONFLICT(spotify_user_id) DO UPDATE SET role=excluded.role")
      .bind(spotifyId).run();

    const tx = await createTransaction();
    vi.stubGlobal("fetch", vi.fn(async (url, options) => {
      if (String(url) === "https://accounts.spotify.com/api/token") {
        expect(new URLSearchParams(options.body).get("code_verifier")).toBe(tx.verifier);
        return Response.json({
          access_token: "reconnected-access-token",
          refresh_token: "reconnected-refresh-token",
          expires_in: 3600,
          scope: "user-read-private"
        });
      }
      if (String(url) === "https://api.spotify.com/v1/me") {
        expect(options.headers.Authorization).toBe("Bearer reconnected-access-token");
        return Response.json({ id: spotifyId, display_name: "After Reconnect" });
      }
      throw new Error("Unexpected outbound URL: " + url);
    }));

    try {
      const response = await exports.default.fetch(callbackRequest(tx), env);
      expect(response.status).toBe(302);
      const setCookie = response.headers.get("set-cookie") || "";
      const newSession = setCookie.match(/__Host-st_session=([^;,]+)/)?.[1];
      expect(newSession).toBeTruthy();

      const connection = await env.DB.prepare(
        "SELECT connection_id,generation,disconnected_at FROM spotify_connections WHERE user_id=?"
      ).bind(userId).first();
      expect(connection.generation).toBe(1);
      expect(connection.connection_id).not.toBe(oldConnectionId);
      expect(connection.disconnected_at).toBeNull();

      const oldAuth = await exports.default.fetch(new Request("https://worker.test/auth/me", {
        headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + oldSession }
      }), env);
      expect(oldAuth.status).toBe(200);

      const newAuth = await exports.default.fetch(new Request("https://worker.test/auth/me", {
        headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + newSession }
      }), env);
      expect(newAuth.status).toBe(200);
      expect(await newAuth.json()).toMatchObject({
        authenticated: true,
        user: { spotifyUserId: spotifyId, displayName: "After Reconnect" },
        role: "main_admin"
      });
      expect((await oldAuth.clone().json()).role).toBe("main_admin");

      const oldAdmin = await exports.default.fetch(new Request("https://worker.test/admin/status", {
        headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + oldSession }
      }), env);
      const newAdmin = await exports.default.fetch(new Request("https://worker.test/admin/status", {
        headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + newSession }
      }), env);
      expect(oldAdmin.status).toBe(200);
      expect(newAdmin.status).toBe(200);

      const logoutNew = await exports.default.fetch(new Request("https://worker.test/auth/logout", {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + newSession }
      }), env);
      expect(logoutNew.status).toBe(200);
      expect((await exports.default.fetch(new Request("https://worker.test/auth/me", {
        headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + newSession }
      }), env)).status).toBe(401);
      expect((await exports.default.fetch(new Request("https://worker.test/auth/me", {
        headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + oldSession }
      }), env)).status).toBe(200);

      const otherAuth = await exports.default.fetch(new Request("https://worker.test/auth/me", {
        headers: { Origin: ORIGIN, Cookie: "__Host-st_session=" + otherSession }
      }), env);
      expect(otherAuth.status).toBe(200);
      expect(await otherAuth.json()).toMatchObject({
        user: { spotifyUserId: otherSpotifyId, displayName: "Other Account" }
      });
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
  it("consumes the OAuth transaction and creates no account when Spotify token exchange fails", async () => {
    const tx = await createTransaction();
    vi.stubGlobal("fetch", vi.fn(async url => {
      if (String(url) === "https://accounts.spotify.com/api/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      throw new Error("Spotify profile must not be requested after token exchange failure");
    }));
    try {
      const response = await exports.default.fetch(callbackRequest(tx), env);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: "Spotify token exchange failed" });
      expect(response.headers.get("set-cookie")).toContain("__Host-st_oauth=");
      const transaction = await env.DB.prepare(
        "SELECT consumed_at FROM oauth_transactions WHERE transaction_id=?"
      ).bind(tx.transactionId).first();
      expect(transaction.consumed_at).toBeTruthy();
      const users = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM users WHERE spotify_user_id LIKE 'oauth-token-failure-%'"
      ).first();
      expect(users.count).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("creates no session when Spotify identity verification fails after token exchange", async () => {
    const tx = await createTransaction();
    vi.stubGlobal("fetch", vi.fn(async url => {
      if (String(url) === "https://accounts.spotify.com/api/token") {
        return Response.json({
          access_token: "identity-failure-access",
          refresh_token: "identity-failure-refresh",
          expires_in: 3600
        });
      }
      if (String(url) === "https://api.spotify.com/v1/me") {
        return Response.json({ error: { status: 503, message: "temporarily unavailable" } }, { status: 503 });
      }
      throw new Error("Unexpected outbound URL: " + url);
    }));
    try {
      const response = await exports.default.fetch(callbackRequest(tx), env);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: "Spotify identity verification failed" });
      const transaction = await env.DB.prepare(
        "SELECT consumed_at FROM oauth_transactions WHERE transaction_id=?"
      ).bind(tx.transactionId).first();
      expect(transaction.consumed_at).toBeTruthy();
      const connection = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM spotify_connections WHERE spotify_user_id='oauth-identity-failure-user'"
      ).first();
      expect(connection.count).toBe(0);
      const sessions = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM sessions s JOIN users u ON u.user_id=s.user_id WHERE u.spotify_user_id='oauth-identity-failure-user'"
      ).first();
      expect(sessions.count).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });


  it("starts OAuth as a top-level navigation and sets the browser-binding cookie first-party", async () => {
    const request = new Request("https://worker.test/oauth/start", {
      headers: { Referer: ORIGIN + "/?oauth-test=1" },
      redirect: "manual"
    });
    const response = await exports.default.fetch(request, env);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location"));
    expect(location.origin).toBe("https://accounts.spotify.com");
    expect(location.pathname).toBe("/authorize");
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("code_challenge")).toBeTruthy();
    const cookie = response.headers.get("set-cookie") || "";
    expect(cookie).toContain("__Host-st_oauth=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const transaction = await env.DB.prepare(
      "SELECT browser_binding_hash, state_hash FROM oauth_transactions ORDER BY created_at DESC LIMIT 1"
    ).first();
    expect(transaction?.browser_binding_hash).toBeTruthy();
    expect(transaction?.state_hash).toBeTruthy();
  });

  it("falls back to the allowlisted Referer when Origin is the opaque string null", async () => {
    const request = new Request("https://worker.test/oauth/start", {
      headers: {
        Origin: "null",
        Referer: ORIGIN + "/?oauth-test=opaque-origin"
      },
      redirect: "manual"
    });
    const response = await exports.default.fetch(request, env);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")).origin).toBe("https://accounts.spotify.com");
    expect(response.headers.get("set-cookie")).toContain("__Host-st_oauth=");
  });

  it("rejects OAuth top-level navigation when the Referer origin is not allowlisted", async () => {
    const response = await exports.default.fetch(new Request("https://worker.test/oauth/start", {
      headers: { Referer: "https://untrusted.example.test/" },
      redirect: "manual"
    }), env);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "Origin is not allowed" });
  });
});