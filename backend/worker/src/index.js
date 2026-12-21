const COOKIE = "__Host-st_session";
const OAUTH_BINDING_COOKIE = "__Host-st_oauth";
const SESSION_SECONDS = 60 * 60 * 24 * 14;
const OAUTH_SECONDS = 600;
const encoder = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers
    }
  });
}
function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function fromB64url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
async function sha256(value) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}
function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function encryptionKey(env) {
  if (!env.TOKEN_ENCRYPTION_KEY) throw new Error("TOKEN_ENCRYPTION_KEY is not configured");
  const raw = fromB64url(env.TOKEN_ENCRYPTION_KEY);
  if (raw.byteLength !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must encode exactly 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function encrypt(env, value, aad) {
  const key = await encryptionKey(env);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(value)
  );
  return { ciphertext: b64url(new Uint8Array(ciphertext)), nonce: b64url(nonce) };
}
function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}
function cookieHeader(token, maxAge = SESSION_SECONDS) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
function clearCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}
function oauthBindingCookie(token, maxAge = OAUTH_SECONDS) {
  return `${OAUTH_BINDING_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
function clearOAuthBindingCookie() {
  return `${OAUTH_BINDING_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}
function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  return !!origin && (env.ALLOWED_ORIGINS || "")
    .split(",").map(value => value.trim()).filter(Boolean).includes(origin);
}
function cors(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigin(request, env)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "vary": "Origin"
  };
}
async function principal(request, env) {
  const raw = readCookie(request, COOKIE);
  if (!raw) return null;
  const hash = await sha256(raw);
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(`SELECT s.session_id,s.user_id,u.spotify_user_id,u.spotify_display_name
    FROM sessions s
    JOIN users u ON u.user_id=s.user_id
    JOIN spotify_connections c ON c.user_id=u.user_id AND c.spotify_user_id=u.spotify_user_id
    WHERE s.session_token_hash=? AND s.revoked_at IS NULL AND s.expires_at>?
      AND s.connection_generation=c.generation
      AND u.disabled_at IS NULL AND c.disconnected_at IS NULL
    LIMIT 1`).bind(hash, now).first();
  if (!row) return null;
  const admin = await env.DB.prepare(
    "SELECT 1 AS ok FROM admin_allowlist WHERE spotify_user_id=? AND role='main_admin'"
  ).bind(row.spotify_user_id).first();
  return {
    userId: row.user_id,
    spotifyUserId: row.spotify_user_id,
    displayName: row.spotify_display_name,
    isAdmin: !!admin,
    sessionId: row.session_id
  };
}
async function audit(env, actor, action, target, outcome, details = {}) {
  await env.DB.prepare(`INSERT INTO audit_log
    (audit_id,actor_user_id,action,target_user_id,outcome,details_json,created_at)
    VALUES(?,?,?,?,?,?,?)`)
    .bind(
      crypto.randomUUID(),
      actor || null,
      action,
      target || null,
      outcome,
      JSON.stringify(details),
      Math.floor(Date.now() / 1000)
    ).run();
}
async function beginOAuth(request, env) {
  if (!allowedOrigin(request, env)) return json({ error: "Origin is not allowed" }, 403);
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_REDIRECT_URI || !env.ALLOWED_ORIGINS) {
    return json({ error: "OAuth configuration is incomplete" }, 503);
  }

  const state = randomToken(32);
  const verifier = randomToken(48);
  const browserBinding = randomToken(32);
  const challenge = b64url(new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(verifier))
  ));
  const transactionId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const expiry = now + OAUTH_SECONDS;
  const encrypted = await encrypt(env, verifier, `oauth:${transactionId}`);

  await env.DB.prepare(`INSERT INTO oauth_transactions
    (transaction_id,state_hash,browser_binding_hash,pkce_verifier_ciphertext,
     pkce_verifier_nonce,encryption_key_version,redirect_uri,expires_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .bind(
      transactionId,
      await sha256(state),
      await sha256(browserBinding),
      encrypted.ciphertext,
      encrypted.nonce,
      env.ENCRYPTION_KEY_VERSION || "v1",
      env.SPOTIFY_REDIRECT_URI,
      expiry,
      now
    ).run();

  const authorizationUrl = new URL("https://accounts.spotify.com/authorize");
  authorizationUrl.search = new URLSearchParams({
    client_id: env.SPOTIFY_CLIENT_ID,
    response_type: "code",
    redirect_uri: env.SPOTIFY_REDIRECT_URI,
    code_challenge_method: "S256",
    code_challenge: challenge,
    state,
    scope: env.SPOTIFY_SCOPES || "user-read-private user-read-email"
  }).toString();

  return json(
    { authorizationUrl: authorizationUrl.toString() },
    200,
    { ...cors(request, env), "set-cookie": oauthBindingCookie(browserBinding) }
  );
}
function callbackError(message, status = 400) {
  return json({ error: message }, status, { "set-cookie": clearOAuthBindingCookie() });
}
async function callback(request, env) {
  const url = new URL(request.url);
  const providerError = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (providerError) return callbackError("Spotify authorization was not completed");
  if (!code || !state) return callbackError("Missing OAuth code or state");

  const browserBinding = readCookie(request, OAUTH_BINDING_COOKIE);
  if (!browserBinding) return callbackError("OAuth browser binding is missing");
  const stateHash = await sha256(state);
  const browserBindingHash = await sha256(browserBinding);
  const now = Math.floor(Date.now() / 1000);

  const tx = await env.DB.prepare(`SELECT * FROM oauth_transactions
    WHERE state_hash=? AND browser_binding_hash=?
      AND consumed_at IS NULL AND expires_at>?
    LIMIT 1`)
    .bind(stateHash, browserBindingHash, now).first();
  if (!tx) return callbackError("OAuth state or browser binding is invalid, expired, or already used");

  const consumed = await env.DB.prepare(`UPDATE oauth_transactions SET consumed_at=?
    WHERE transaction_id=? AND state_hash=? AND browser_binding_hash=?
      AND consumed_at IS NULL AND expires_at>?`)
    .bind(now, tx.transaction_id, stateHash, browserBindingHash, now).run();
  if (!consumed.meta?.changes) return callbackError("OAuth transaction has already been consumed");

  const key = await encryptionKey(env);
  const verifierBytes = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: fromB64url(tx.pkce_verifier_nonce),
      additionalData: encoder.encode(`oauth:${tx.transaction_id}`)
    },
    key,
    fromB64url(tx.pkce_verifier_ciphertext)
  );
  const verifier = new TextDecoder().decode(verifierBytes);

  const tokenResponse = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.SPOTIFY_CLIENT_ID,
      grant_type: "authorization_code",
      code,
      redirect_uri: tx.redirect_uri,
      code_verifier: verifier
    })
  });
  const tokens = await tokenResponse.json();
  if (!tokenResponse.ok || !tokens.access_token || !tokens.refresh_token) {
    return callbackError("Spotify token exchange failed", 502);
  }

  const meResponse = await fetch("https://api.spotify.com/v1/me", {
    headers: { Authorization: `Bearer ${tokens.access_token}` }
  });
  const me = await meResponse.json();
  if (!meResponse.ok || !me.id) {
    return callbackError("Spotify identity verification failed", 502);
  }

  const existingUser = await env.DB.prepare(
    "SELECT user_id FROM users WHERE spotify_user_id=? LIMIT 1"
  ).bind(me.id).first();
  const userId = existingUser?.user_id || crypto.randomUUID();
  const connectionId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const sessionToken = randomToken(32);
  const sessionHash = await sha256(sessionToken);
  const completedAt = Math.floor(Date.now() / 1000);

  const access = await encrypt(env, tokens.access_token, `spotify:${me.id}:${connectionId}:access`);
  const refresh = await encrypt(env, tokens.refresh_token, `spotify:${me.id}:${connectionId}:refresh`);

  await env.DB.batch([
    env.DB.prepare(`INSERT INTO users(user_id,spotify_user_id,spotify_display_name)
      VALUES(?,?,?)
      ON CONFLICT(spotify_user_id) DO UPDATE SET
        spotify_display_name=excluded.spotify_display_name,
        updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        disabled_at=NULL`)
      .bind(userId, me.id, me.display_name || null),

    env.DB.prepare(`INSERT INTO spotify_connections
      (connection_id,user_id,spotify_user_id,access_token_ciphertext,access_token_nonce,
       refresh_token_ciphertext,refresh_token_nonce,encryption_key_version,scopes,
       access_expires_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET
        connection_id=excluded.connection_id,
        spotify_user_id=excluded.spotify_user_id,
        access_token_ciphertext=excluded.access_token_ciphertext,
        access_token_nonce=excluded.access_token_nonce,
        refresh_token_ciphertext=excluded.refresh_token_ciphertext,
        refresh_token_nonce=excluded.refresh_token_nonce,
        encryption_key_version=excluded.encryption_key_version,
        scopes=excluded.scopes,
        access_expires_at=excluded.access_expires_at,
        generation=spotify_connections.generation+1,
        disconnected_at=NULL,
        updated_at=excluded.updated_at`)
      .bind(
        connectionId, userId, me.id,
        access.ciphertext, access.nonce,
        refresh.ciphertext, refresh.nonce,
        env.ENCRYPTION_KEY_VERSION || "v1",
        tokens.scope || "",
        completedAt + (tokens.expires_in || 3600),
        completedAt
      ),

    env.DB.prepare(`INSERT INTO sessions
      (session_id,session_token_hash,user_id,connection_generation,expires_at,created_at,last_seen_at)
      SELECT ?,?,?,generation,?,?,?
      FROM spotify_connections
      WHERE user_id=? AND connection_id=?`)
      .bind(
        sessionId, sessionHash, userId,
        completedAt + SESSION_SECONDS, completedAt, completedAt,
        userId, connectionId
      )
  ]);

  const origin = (env.ALLOWED_ORIGINS || "")
    .split(",").map(value => value.trim()).filter(Boolean)[0];
  const responseHeaders = new Headers({ Location: origin || "/" });
  responseHeaders.append("Set-Cookie", cookieHeader(sessionToken));
  responseHeaders.append("Set-Cookie", clearOAuthBindingCookie());
  return new Response(null, { status: 302, headers: responseHeaders });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const headers = cors(request, env);

    if (request.method === "OPTIONS") {
      if (!allowedOrigin(request, env)) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          ...headers,
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "86400"
        }
      });
    }

    try {
      if (path === "/health" && request.method === "GET") {
        return json({ ok: true, service: "streamtracker-phase1-api", phase: "1" }, 200, headers);
      }
      if (path === "/oauth/start" && request.method === "GET") {
        return beginOAuth(request, env);
      }
      if (path === "/oauth/callback" && request.method === "GET") {
        return callback(request, env);
      }
      if (path === "/auth/me" && request.method === "GET") {
        const p = await principal(request, env);
        return p
          ? json({
              authenticated: true,
              user: { spotifyUserId: p.spotifyUserId, displayName: p.displayName },
              role: p.isAdmin ? "main_admin" : "user"
            }, 200, headers)
          : json({ authenticated: false }, 401, headers);
      }
      if (path === "/auth/logout" && request.method === "POST") {
        const p = await principal(request, env);
        if (p) {
          const now = Math.floor(Date.now() / 1000);
          await env.DB.prepare(
            "UPDATE sessions SET revoked_at=? WHERE session_id=? AND revoked_at IS NULL"
          ).bind(now, p.sessionId).run();
          await audit(env, p.userId, "logout", p.userId, "success");
        }
        return json({ ok: true }, 200, { ...headers, "set-cookie": clearCookie() });
      }
      if (path === "/admin/status" && request.method === "GET") {
        const p = await principal(request, env);
        if (!p) return json({ error: "Authentication required" }, 401, headers);
        if (!p.isAdmin) {
          await audit(env, p.userId, "admin_status", null, "denied");
          return json({ error: "Forbidden" }, 403, headers);
        }
        return json({ authorized: true, role: "main_admin" }, 200, headers);
      }
      return json({ error: "Not found" }, 404, headers);
    } catch (error) {
      const failureHeaders = path === "/oauth/callback"
        ? { ...headers, "set-cookie": clearOAuthBindingCookie() }
        : headers;
      return json({
        error: "Internal server error",
        requestId: crypto.randomUUID()
      }, 500, failureHeaders);
    }
  }
};
