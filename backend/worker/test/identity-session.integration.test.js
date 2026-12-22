import { beforeAll, describe, expect, it } from "vitest";
import { env, exports } from "cloudflare:workers";

const ORIGIN = "https://tracker.example.test";
const ADMIN_SPOTIFY_ID = "31kpgwgqgk83rifo0fa3mj4yj";

async function hash(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

async function seedIdentity({ userId, spotifyId, token, isAdmin = false, generation = 1 }) {
  const now = Math.floor(Date.now() / 1000);
  const connectionId = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO users(user_id,spotify_user_id,spotify_display_name) VALUES(?,?,?)"
  ).bind(userId, spotifyId, userId).run();
  await env.DB.prepare(`INSERT INTO spotify_connections
    (connection_id,user_id,spotify_user_id,access_token_ciphertext,access_token_nonce,
     refresh_token_ciphertext,refresh_token_nonce,encryption_key_version,scopes,
     access_expires_at,generation,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(connectionId,userId,spotifyId,"test-access","test-nonce","test-refresh",
      "test-nonce","test-v1","user-read-private",now+3600,generation,now).run();
  await env.DB.prepare(`INSERT INTO sessions
    (session_id,session_token_hash,user_id,connection_generation,expires_at,created_at,last_seen_at)
    VALUES(?,?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(),await hash(token),userId,generation,now+3600,now,now).run();
  if (isAdmin) {
    await env.DB.prepare("INSERT INTO admin_allowlist(spotify_user_id,role) VALUES(?,'main_admin') ON CONFLICT(spotify_user_id) DO UPDATE SET role=excluded.role")
      .bind(spotifyId).run();
  }
  return token;
}

async function call(path, { method = "GET", token, origin = ORIGIN } = {}) {
  const headers = new Headers({ Origin: origin });
  if (token) headers.set("Cookie", `__Host-st_session=${token}`);
  return exports.default.fetch(new Request(`https://worker.test${path}`, { method, headers }), env);
}

describe("local Worker + D1 identity/session integration", () => {
  let adminToken;
  let userAToken;
  let userBToken;

  beforeAll(async () => {
    adminToken = await seedIdentity({
      userId: "local-admin-user",
      spotifyId: ADMIN_SPOTIFY_ID,
      token: "local-admin-session-token",
      isAdmin: true
    });
    userAToken = await seedIdentity({
      userId: "local-user-a",
      spotifyId: "spotify-ordinary-user-a",
      token: "local-user-a-session-token"
    });
    userBToken = await seedIdentity({
      userId: "local-user-b",
      spotifyId: "spotify-ordinary-user-b",
      token: "local-user-b-session-token"
    });
  });

  it("rejects logout requests from unapproved origins without revoking the session", async () => {
    const response = await call("/auth/logout", {
      method: "POST",
      token: userAToken,
      origin: "https://attacker.example"
    });
    expect(response.status).toBe(403);
    const stillValid = await call("/auth/me", { token: userAToken });
    expect(stillValid.status).toBe(200);
  });

  it("applies all three real SQL migrations to local D1", async () => {
    const versions = await env.DB.prepare(
      "SELECT version FROM schema_migrations ORDER BY version"
    ).all();
    expect(versions.results.map(row => row.version)).toEqual([1, 2, 3]);
    const admin = await env.DB.prepare(
      "SELECT role FROM admin_allowlist WHERE spotify_user_id=?"
    ).bind(ADMIN_SPOTIFY_ID).first();
    expect(admin.role).toBe("main_admin");
  });

  it("keeps two ordinary Spotify identities separate", async () => {
    const a = await call("/auth/me", { token: userAToken });
    const b = await call("/auth/me", { token: userBToken });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect((await a.json()).user.spotifyUserId).toBe("spotify-ordinary-user-a");
    expect((await b.json()).user.spotifyUserId).toBe("spotify-ordinary-user-b");
  });

  it("grants Main Admin only to the allowlisted authenticated Spotify identity", async () => {
    const admin = await call("/admin/status", { token: adminToken });
    const ordinary = await call("/admin/status", { token: userAToken });
    expect(admin.status).toBe(200);
    expect(await admin.json()).toMatchObject({ authorized: true, role: "main_admin" });
    expect(ordinary.status).toBe(403);
  });

  it("rejects a session created under an old connection generation", async () => {
    const staleToken = "stale-generation-session";
    await seedIdentity({
      userId: "local-stale-user",
      spotifyId: "spotify-stale-user",
      token: staleToken,
      generation: 1
    });
    await env.DB.prepare(
      "UPDATE spotify_connections SET generation=2 WHERE user_id='local-stale-user'"
    ).run();
    const response = await call("/auth/me", { token: staleToken });
    expect(response.status).toBe(401);
  });

  it("logout revokes only the current session and leaves the Spotify connection intact", async () => {
    const response = await call("/auth/logout", { method: "POST", token: userBToken });
    expect(response.status).toBe(200);
    const auth = await call("/auth/me", { token: userBToken });
    expect(auth.status).toBe(401);
    const connection = await env.DB.prepare(
      "SELECT disconnected_at FROM spotify_connections WHERE user_id='local-user-b'"
    ).first();
    expect(connection.disconnected_at).toBeNull();
  });

  it("rejects expired and explicitly revoked sessions", async () => {
    const expiredToken = "expired-session-token";
    const revokedToken = "revoked-session-token";
    await seedIdentity({
      userId: "local-expired-user",
      spotifyId: "spotify-expired-user",
      token: expiredToken
    });
    await seedIdentity({
      userId: "local-revoked-user",
      spotifyId: "spotify-revoked-user",
      token: revokedToken
    });
    await env.DB.prepare("UPDATE sessions SET expires_at=? WHERE session_token_hash=?")
      .bind(Math.floor(Date.now() / 1000) - 1, await hash(expiredToken)).run();
    await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE session_token_hash=?")
      .bind(Math.floor(Date.now() / 1000), await hash(revokedToken)).run();
    expect((await call("/auth/me", { token: expiredToken })).status).toBe(401);
    expect((await call("/auth/me", { token: revokedToken })).status).toBe(401);
  });

  it("answers credentialed preflight only for an allowed origin", async () => {
    const allowed = await exports.default.fetch(new Request("https://worker.test/auth/me", {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type"
      }
    }), env);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
    const denied = await exports.default.fetch(new Request("https://worker.test/auth/me", {
      method: "OPTIONS",
      headers: { Origin: "https://attacker.example" }
    }), env);
    expect(denied.status).toBe(403);
  });

  it("enforces the configured origin and credentialed CORS response", async () => {
    const allowed = await call("/auth/me", { token: userAToken });
    expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
    const denied = await call("/oauth/start", { origin: "https://attacker.example" });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });
});
