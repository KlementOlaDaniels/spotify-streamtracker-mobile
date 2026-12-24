const COOKIE = "__Host-st_session";
const OAUTH_BINDING_COOKIE = "__Host-st_oauth";
const SESSION_SECONDS = 60 * 60 * 24 * 14;
const OAUTH_SECONDS = 600;
const encoder = new TextEncoder();

function operationalEvent(event, fields = {}) {
  const record = {
    timestamp: new Date().toISOString(),
    event,
    ...fields
  };
  try {
    console.log(JSON.stringify(record));
  } catch (_) {
    // Telemetry must never change request or scheduled-job outcomes.
  }
}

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
const PHASE2_PAGES_HOST = "streamtracker-phase1-preview-20261222.pages.dev";
function isAllowedAppOrigin(origin, env) {
  if (!origin) return false;
  const configured = (env.ALLOWED_ORIGINS || "")
    .split(",").map(value => value.trim()).filter(Boolean);
  if (configured.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:" || parsed.origin !== origin ||
        parsed.username || parsed.password || parsed.port) return false;
    const hostname = parsed.hostname.toLowerCase();
    return hostname === PHASE2_PAGES_HOST ||
      hostname.endsWith("." + PHASE2_PAGES_HOST);
  } catch (_) {
    return false;
  }
}
function allowedOrigin(request, env) {
  return isAllowedAppOrigin(request.headers.get("Origin"), env);
}
function cors(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigin(request, env)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-expose-headers": "retry-after",
    "vary": "Origin"
  };
}
async function principal(request, env) {
  // Accept the same opaque session token via a first-party cookie or an
  // explicit bearer header. The bearer form is used only for the secure
  // one-time OAuth handoff from the pages.dev preview, where browsers may
  // block workers.dev third-party cookies.
  const authorization = request.headers.get("Authorization") || "";
  const bearer = /^Bearer ([A-Za-z0-9_-]{40,})$/.exec(authorization);
  const raw = bearer ? bearer[1] : readCookie(request, COOKIE);
  if (!raw) return null;
  const hash = await sha256(raw);
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(`SELECT s.session_id,s.user_id,u.spotify_user_id,u.spotify_display_name,c.scopes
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
    scopes: row.scopes || "",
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
  // OAuth is a top-level navigation. Prefer the explicit return origin
  // when it exactly matches the configured allowlist. Mobile browsers may
  // send a stale/opaque Referer (or an Origin unrelated to the initiating
  // preview); that header must not override a validated allowlisted target.
  const allowedOrigins = (env.ALLOWED_ORIGINS || "")
    .split(",").map(value => value.trim()).filter(Boolean);
  const requestedOrigin = new URL(request.url).searchParams.get("origin") || "";
  let initiatingOrigin = isAllowedAppOrigin(requestedOrigin, env) ? requestedOrigin : "";
  if (!initiatingOrigin) {
    const headerOrigin = request.headers.get("Origin");
    initiatingOrigin = headerOrigin && headerOrigin !== "null" ? headerOrigin : "";
  }
  if (!initiatingOrigin) {
    try { initiatingOrigin = new URL(request.headers.get("Referer") || "").origin; }
    catch (_) { initiatingOrigin = ""; }
  }
  const allowedOAuthOrigin = isAllowedAppOrigin(initiatingOrigin, env);
  if (!allowedOAuthOrigin) return json({ error: "Origin is not allowed" }, 403);
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_REDIRECT_URI || !env.ALLOWED_ORIGINS) {
    return json({ error: "OAuth configuration is incomplete" }, 503);
  }
  // Fail before creating a transaction when token encryption is unavailable.
  // This is a configuration failure, not an unexpected server exception.
  try {
    await encryptionKey(env);
  } catch (_) {
    return json({ error: "OAuth encryption is not configured correctly" }, 503);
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
     pkce_verifier_nonce,encryption_key_version,redirect_uri,app_origin,expires_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .bind(
      transactionId,
      await sha256(state),
      await sha256(browserBinding),
      encrypted.ciphertext,
      encrypted.nonce,
      env.ENCRYPTION_KEY_VERSION || "v1",
      env.SPOTIFY_REDIRECT_URI,
      initiatingOrigin,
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
    scope: [...new Set([
      "user-read-private", "user-read-email", "user-top-read",
      "user-read-recently-played", "user-read-currently-playing",
      "playlist-read-private", "playlist-modify-public", "playlist-modify-private",
      ...(String(env.SPOTIFY_SCOPES || "").split(/\s+/).filter(Boolean)
        .filter(scope => /^[a-z0-9:-]+$/i.test(scope)))
    ])].join(" ")
  }).toString();

  // Redirect in the same top-level navigation. This makes the binding
  // cookie first-party before Spotify redirects back to this API origin.
  return new Response(null, {
    status: 302,
    headers: {
      "location": authorizationUrl.toString(),
      "cache-control": "no-store",
      "set-cookie": oauthBindingCookie(browserBinding)
    }
  });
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

  const userId = crypto.randomUUID();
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
      SELECT ?,user_id,?,?,?,?,?,?,?,?,?
      FROM users WHERE spotify_user_id=?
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
        connectionId, me.id,
        access.ciphertext, access.nonce,
        refresh.ciphertext, refresh.nonce,
        env.ENCRYPTION_KEY_VERSION || "v1",
        tokens.scope || "",
        completedAt + (tokens.expires_in || 3600),
        completedAt, me.id
      ),

    env.DB.prepare(`INSERT INTO sessions
      (session_id,session_token_hash,user_id,connection_generation,expires_at,created_at,last_seen_at)
      SELECT ?,?,user_id,generation,?,?,?
      FROM spotify_connections
      WHERE connection_id=? AND spotify_user_id=? AND disconnected_at IS NULL`)
      .bind(
        sessionId, sessionHash,
        completedAt + SESSION_SECONDS, completedAt, completedAt,
        connectionId, me.id
      )
  ]);

  // Return to the exact allowlisted app origin that initiated this OAuth flow.
  // The first allowlist entry may be production while this flow began on preview.
  const origin = isAllowedAppOrigin(tx.app_origin, env) ? tx.app_origin : "";
  const handoffCode = randomToken(32);
  const handoffHash = await sha256(handoffCode);
  await env.DB.prepare("INSERT INTO session_handoffs(code_hash,session_id,expires_at,created_at) VALUES(?,?,?,?)")
    .bind(handoffHash, sessionId, completedAt + 120, completedAt).run();
  const responseHeaders = new Headers({ Location: origin ? origin + "/#phase2-automation&phase2_code=" + encodeURIComponent(handoffCode) : "/" });
  responseHeaders.append("Set-Cookie", cookieHeader(sessionToken));
  responseHeaders.append("Set-Cookie", clearOAuthBindingCookie());
  return new Response(null, { status: 302, headers: responseHeaders });
}

// R14.97.08 authenticated Spotify proxy and server-side token lifecycle.
const SPOTIFY_API_ORIGIN="https://api.spotify.com", SPOTIFY_BODY_LIMIT=1048576;
const REFRESH_SKEW_SECONDS=120, REFRESH_LEASE_SECONDS=20;
export function spotifyRoute(pathname,method){
 if(pathname.includes("%")||pathname.includes("\\")||pathname.includes("//")||pathname.split("/").slice(1).some(x=>x==="."||x===".."||!x))return false;
 const p=pathname.replace(/\/+$/,"")||"/";
 if(method==="GET")return p==="/me"||p==="/me/top/tracks"||p==="/me/top/artists"||p==="/me/player/currently-playing"||p==="/me/player/recently-played"||p==="/me/playlists"||p==="/me/following"||p==="/search"||p==="/me/library/contains"||/^\/playlists\/[A-Za-z0-9]+$/.test(p)||/^\/playlists\/[A-Za-z0-9]+\/items$/.test(p);
 if(p==="/me/library")return ["PUT","DELETE"].includes(method);
 if(p==="/me/following")return ["PUT","DELETE"].includes(method);
 return /^\/playlists\/[A-Za-z0-9]+\/items$/.test(p)&&["POST","PUT","DELETE"].includes(method);
}
export function spotifyQueryAllowed(pathname,method,params){
 const p=pathname.replace(/\/+$/,"")||"/";
 const keys=[...params.keys()];
 if(p==="/me/following"){
  if(params.get("type")!=="artist")return false;
  if(method==="GET"){
   const limit=params.get("limit");
   if(limit!==null&&(!/^\d+$/.test(limit)||Number(limit)<1||Number(limit)>50))return false;
   const after=params.get("after");
   if(after!==null&&(after.length>128||!/^[A-Za-z0-9]+$/.test(after)))return false;
   return keys.every(k=>["type","limit","after"].includes(k));
  }
  const ids=(params.get("ids")||"").split(",");
  return keys.length===2&&keys.includes("type")&&keys.includes("ids")&&ids.length>=1&&ids.length<=50&&ids.every(id=>/^[A-Za-z0-9]{22}$/.test(id));
 }
 if(p==="/search"){
  if(method!=="GET"||params.get("type")!=="artist")return false;
  const q=params.get("q")||"",limit=params.get("limit"),offset=params.get("offset");
  if(!q.trim()||q.length>200)return false;
  if(limit!==null&&(!/^\d+$/.test(limit)||Number(limit)<1||Number(limit)>20))return false;
  if(offset!==null&&(!/^\d+$/.test(offset)||Number(offset)>1000))return false;
  return keys.every(k=>["q","type","limit","offset"].includes(k));
 }
 return true;
}
export function spotifyScopeAllowed(pathname,method,scopes){
 const p=pathname.replace(/\/+$/,"")||"/";
 const required=p==="/me/following"?(method==="GET"?"user-follow-read":["PUT","DELETE"].includes(method)?"user-follow-modify":null):null;
 if(!required)return true;
 return String(scopes||"").split(/\s+/).filter(Boolean).includes(required);
}
async function decryptToken(env,ciphertext,nonce,aad){
 const key=await encryptionKey(env);
 const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:fromB64url(nonce),additionalData:encoder.encode(aad)},key,fromB64url(ciphertext));
 return new TextDecoder().decode(plain);
}
async function loadConnection(env,p){
 return env.DB.prepare("SELECT connection_id,spotify_user_id,access_token_ciphertext,access_token_nonce,refresh_token_ciphertext,refresh_token_nonce,encryption_key_version,scopes,access_expires_at,generation,refresh_lease_until,refresh_lease_token,disconnected_at FROM spotify_connections WHERE user_id=? AND spotify_user_id=? AND disconnected_at IS NULL LIMIT 1").bind(p.userId,p.spotifyUserId).first();
}
async function refreshSpotifyConnection(env,p,observed,force=false){
 if(!env.SPOTIFY_CLIENT_ID)return {error:"configuration",status:503};
 const now=Math.floor(Date.now()/1000);
 // Another request may already have refreshed the same connection. Reuse a fresh
 // persisted access token instead of rotating the refresh token a second time.
 if(!force&&observed.access_expires_at>now+REFRESH_SKEW_SECONDS)return {connection:observed};
 const leaseToken=randomToken(24);
 const claim=await env.DB.prepare("UPDATE spotify_connections SET refresh_lease_until=?,refresh_lease_token=? WHERE user_id=? AND connection_id=? AND generation=? AND access_token_ciphertext=? AND access_token_nonce=? AND disconnected_at IS NULL AND (refresh_lease_until IS NULL OR refresh_lease_until<?)").bind(now+REFRESH_LEASE_SECONDS,leaseToken,p.userId,observed.connection_id,observed.generation,observed.access_token_ciphertext,observed.access_token_nonce,now).run();
 if(!claim.meta?.changes){
  for(let i=0;i<8;i++){await new Promise(r=>setTimeout(r,150));const c=await loadConnection(env,p);if(!c)return {error:"reconnect",status:401};if(c.access_expires_at>Math.floor(Date.now()/1000)+30)return {connection:c}}
  return {error:"refresh_busy",status:503};
 }
 try{
  const refreshToken=await decryptToken(env,observed.refresh_token_ciphertext,observed.refresh_token_nonce,"spotify:"+p.spotifyUserId+":"+observed.connection_id+":refresh");
  const response=await fetch("https://accounts.spotify.com/api/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:env.SPOTIFY_CLIENT_ID,grant_type:"refresh_token",refresh_token:refreshToken})});
  let tokens={};try{tokens=await response.json()}catch(_){}
  if(!response.ok||!tokens.access_token||!Number.isFinite(Number(tokens.expires_in))){
   if(response.status===400&&tokens.error==="invalid_grant"){
    const at=Math.floor(Date.now()/1000);
    await env.DB.batch([
     env.DB.prepare("UPDATE spotify_connections SET disconnected_at=?,refresh_lease_until=NULL,refresh_lease_token=NULL,updated_at=? WHERE user_id=? AND connection_id=? AND generation=? AND refresh_lease_token=? AND disconnected_at IS NULL").bind(at,at,p.userId,observed.connection_id,observed.generation,leaseToken),
     env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM spotify_connections WHERE user_id=? AND connection_id=? AND generation=? AND disconnected_at=?)").bind(at,p.userId,p.userId,observed.connection_id,observed.generation,at)
    ]);
    await audit(env,p.userId,"spotify_refresh_invalid_grant",p.userId,"failure");return {error:"reconnect",status:401};
   }
   return {error:"refresh_failed",status:response.status===429?429:response.status>=500?503:502,retryAfter:response.headers.get("Retry-After")};
  }
  const access=await encrypt(env,tokens.access_token,"spotify:"+p.spotifyUserId+":"+observed.connection_id+":access");
  const refresh=tokens.refresh_token?await encrypt(env,tokens.refresh_token,"spotify:"+p.spotifyUserId+":"+observed.connection_id+":refresh"):{ciphertext:observed.refresh_token_ciphertext,nonce:observed.refresh_token_nonce};
  const at=Math.floor(Date.now()/1000);
  const saved=await env.DB.prepare("UPDATE spotify_connections SET access_token_ciphertext=?,access_token_nonce=?,refresh_token_ciphertext=?,refresh_token_nonce=?,access_expires_at=?,scopes=?,updated_at=?,refresh_lease_until=NULL,refresh_lease_token=NULL WHERE user_id=? AND connection_id=? AND generation=? AND refresh_lease_token=? AND disconnected_at IS NULL").bind(access.ciphertext,access.nonce,refresh.ciphertext,refresh.nonce,at+Number(tokens.expires_in),typeof tokens.scope==="string"?tokens.scope:observed.scopes,at,p.userId,observed.connection_id,observed.generation,leaseToken).run();
  if(!saved.meta?.changes)return {error:"refresh_race",status:503};
  return {connection:await loadConnection(env,p)};
 }finally{
  await env.DB.prepare("UPDATE spotify_connections SET refresh_lease_until=NULL,refresh_lease_token=NULL WHERE user_id=? AND connection_id=? AND generation=? AND refresh_lease_token=?").bind(p.userId,observed.connection_id,observed.generation,leaseToken).run();
 }
}

async function observedRefresh(env,p,connection,force=false){
 const startedAt=Date.now();
 try{
  const result=await refreshSpotifyConnection(env,p,connection,force);
  const reasonCodes={refresh_busy:"lease_busy",reconnect:"invalid_grant",refresh_failed:"upstream_failure",refresh_race:"generation_race",configuration:"configuration_missing"};
  operationalEvent("spotify_refresh",{
   outcome:result.connection?"success":result.error==="refresh_busy"?"busy":"failure",
   status:result.connection?200:result.status||502,
   ...(result.error?{reason_code:reasonCodes[result.error]||"refresh_failed"}:{}),
   duration_ms:Math.max(0,Date.now()-startedAt)
  });
  return result;
 }catch(_){
  operationalEvent("spotify_refresh",{
   outcome:"failure",
   reason_code:"operation_failed",
   duration_ms:Math.max(0,Date.now()-startedAt)
  });
  throw _;
 }
}

async function spotifyProxy(request,env,p,url){
 const raw=url.pathname.slice("/spotify/".length);
 if(!raw||raw.startsWith("/")||raw.includes("?")||raw.includes("#")||/%2f|%5c|%2e|%00/i.test(raw)||raw.includes("\\")||raw.includes("//"))return json({error:"Invalid Spotify resource path"},400,cors(request,env));
 let decoded;try{decoded=raw.split("/").map(decodeURIComponent).join("/")}catch(_){return json({error:"Invalid Spotify resource path"},400,cors(request,env))}
 if(decoded.split("/").some(x=>!x||x==="."||x==="..")||!spotifyRoute("/"+decoded,request.method))return json({error:"Spotify route or method is not allowed"},404,cors(request,env));
 if(!spotifyQueryAllowed("/"+decoded,request.method,url.searchParams))return json({error:"Spotify query is not allowed"},400,cors(request,env));
 if(["POST","PUT","DELETE"].includes(request.method)&&!allowedOrigin(request,env))return json({error:"Origin is not allowed"},403);
 let body;
 const bodylessFollowChange=decoded==="/me/following"&&["PUT","DELETE"].includes(request.method);
 if(["POST","PUT","DELETE"].includes(request.method)&&!bodylessFollowChange){
  if(Number(request.headers.get("Content-Length")||0)>SPOTIFY_BODY_LIMIT)return json({error:"Request body is too large"},413,cors(request,env));
  if((request.headers.get("Content-Type")||"").split(";")[0].trim().toLowerCase()!=="application/json")return json({error:"Content-Type must be application/json"},415,cors(request,env));
  body=await request.arrayBuffer();if(body.byteLength>SPOTIFY_BODY_LIMIT)return json({error:"Request body is too large"},413,cors(request,env));
  try{if(body.byteLength)JSON.parse(new TextDecoder().decode(body))}catch(_){return json({error:"Request body must contain valid JSON"},400,cors(request,env))}
 } else if(bodylessFollowChange&&Number(request.headers.get("Content-Length")||0)>0){
  return json({error:"Follow-management requests must not include a body"},400,cors(request,env));
 }
 const requiredScope=decoded==="/me/following"?(request.method==="GET"?"user-follow-read":["PUT","DELETE"].includes(request.method)?"user-follow-modify":null):null;
 if(requiredScope&&!spotifyScopeAllowed("/"+decoded,request.method,p.scopes))return json({error:"Phase 2 Spotify permission is missing: "+requiredScope},403,cors(request,env));
 let connection=await loadConnection(env,p);if(!connection)return json({error:"Spotify connection requires reconnection"},401,cors(request,env));
 if(connection.access_expires_at<=Math.floor(Date.now()/1000)+REFRESH_SKEW_SECONDS){
  const r=await observedRefresh(env,p,connection);
  if(!r.connection){const h={...cors(request,env)};if(r.retryAfter)h["retry-after"]=r.retryAfter;return json({error:r.error==="reconnect"?"Spotify authorization expired; reconnect required":"Spotify token refresh unavailable"},r.status||502,h)}
  connection=r.connection;
 }
 let token=await decryptToken(env,connection.access_token_ciphertext,connection.access_token_nonce,"spotify:"+p.spotifyUserId+":"+connection.connection_id+":access");
 const target=new URL("/v1/"+decoded,SPOTIFY_API_ORIGIN);target.search=url.search;
 const send=()=>fetch(target.toString(),{method:request.method,headers:{Authorization:"Bearer "+token,...(body?{"content-type":"application/json"}:{})},...(body?{body}:{})});
 let upstream=await send();
 if(upstream.status===401){
  const current=await loadConnection(env,p);if(!current)return json({error:"Spotify connection requires reconnection"},401,cors(request,env));
  // If a parallel request already replaced the access token, reuse that token.
  // Otherwise force one refresh because Spotify rejected the token even if its
  // recorded expiry is still in the future.
  const tokenChanged=current.generation!==connection.generation||
   current.access_token_ciphertext!==connection.access_token_ciphertext||
   current.access_token_nonce!==connection.access_token_nonce;
  let latest=current;
  if(!tokenChanged){
   const r=await observedRefresh(env,p,current,true);
   if(!r.connection){const h={...cors(request,env)};if(r.retryAfter)h["retry-after"]=r.retryAfter;return json({error:"Spotify authorization expired; reconnect required"},r.status||401,h)}
   latest=r.connection;
  }
  token=await decryptToken(env,latest.access_token_ciphertext,latest.access_token_nonce,"spotify:"+p.spotifyUserId+":"+latest.connection_id+":access");
  upstream=await send();
 }
 if(decoded==="/me/following"&&["PUT","DELETE"].includes(request.method)){
  try{await audit(env,p.userId,request.method==="PUT"?"phase2_follow_artists":"phase2_unfollow_artists",p.userId,upstream.ok?"success":"failure",{artist_count:(url.searchParams.get("ids")||"").split(",").filter(Boolean).length,spotify_status:upstream.status})}
  catch(_){operationalEvent("phase2_follow_audit_write",{outcome:"failure",reason_code:"audit_write_failed"})}
 }
 const headers=new Headers({...cors(request,env),"cache-control":"no-store","x-content-type-options":"nosniff"});
 for(const name of ["content-type","retry-after"]){const v=upstream.headers.get(name);if(v)headers.set(name,v)}
 if([204,205,304].includes(upstream.status))return new Response(null,{status:upstream.status,headers});
 return new Response(await upstream.arrayBuffer(),{status:upstream.status,headers});
}

const OAUTH_TRANSACTION_RETENTION_SECONDS = 24 * 60 * 60;
const OAUTH_TRANSACTION_CLEANUP_BATCH_SIZE = 500;

async function cleanupOAuthTransactions(env, now = Math.floor(Date.now() / 1000)) {
  const cutoff = now - OAUTH_TRANSACTION_RETENTION_SECONDS;
  const result = await env.DB.prepare(`
    DELETE FROM oauth_transactions
    WHERE transaction_id IN (
      SELECT transaction_id
      FROM oauth_transactions
      WHERE
        (consumed_at IS NOT NULL AND consumed_at < ?)
        OR
        (consumed_at IS NULL AND expires_at < ?)
      ORDER BY CASE
        WHEN consumed_at IS NOT NULL THEN consumed_at
        ELSE expires_at
      END ASC
      LIMIT ?
    )
  `).bind(cutoff, cutoff, OAUTH_TRANSACTION_CLEANUP_BATCH_SIZE).run();
  return Number(result.meta?.changes || 0);
}

export default {
  async scheduled(_controller, env, _ctx) {
    const startedAt = Date.now();
    try {
      const deleted = await cleanupOAuthTransactions(env);
      operationalEvent("scheduled_oauth_cleanup", {
        outcome: "success",
        count: Math.max(0, Math.min(OAUTH_TRANSACTION_CLEANUP_BATCH_SIZE, deleted)),
        batch_limit_reached: deleted >= OAUTH_TRANSACTION_CLEANUP_BATCH_SIZE,
        duration_ms: Math.max(0, Date.now() - startedAt)
      });
    } catch (_) {
      operationalEvent("scheduled_oauth_cleanup", {
        outcome: "failure",
        reason_code: "cleanup_failed",
        duration_ms: Math.max(0, Date.now() - startedAt)
      });
      throw _;
    }
  },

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
          "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
          "access-control-allow-headers": "content-type,authorization",
          "access-control-max-age": "86400"
        }
      });
    }

    const requestId = crypto.randomUUID();
    const observed = async (event, route, operation) => {
      const startedAt = Date.now();
      try {
        const response = await operation();
        operationalEvent(event, {
          request_id: requestId,
          route,
          outcome: response.status < 400 ? "success" : response.status < 500 ? "denied" : "failure",
          status: response.status,
          duration_ms: Math.max(0, Date.now() - startedAt)
        });
        return response;
      } catch (error) {
        operationalEvent(event, {
          request_id: requestId,
          route,
          outcome: "failure",
          reason_code: "operation_failed",
          duration_ms: Math.max(0, Date.now() - startedAt)
        });
        throw error;
      }
    };
    try {
      if (path === "/health" && request.method === "GET") {
        return json({ ok: true, service: "streamtracker-phase2-api", phase: "2" }, 200, headers);
      }
      if (path === "/oauth/start" && request.method === "GET") {
        return observed("oauth_start", path, () => beginOAuth(request, env));
      }
      if (path === "/oauth/callback" && request.method === "GET") {
        return observed("oauth_callback", path, () => callback(request, env));
      }
      if (path === "/auth/handoff" && request.method === "POST") {
        if (!allowedOrigin(request, env)) return json({ error: "Origin is not allowed" }, 403, headers);
        let body = {};
        try { body = await request.json(); } catch (_) {}
        const code = typeof body.code === "string" ? body.code : "";
        if (!/^[A-Za-z0-9_-]{40,}$/.test(code)) return json({ error: "Invalid handoff code" }, 400, headers);
        const now = Math.floor(Date.now() / 1000);
        const codeHash = await sha256(code);
        const consumed = await env.DB.prepare("UPDATE session_handoffs SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL AND expires_at>? RETURNING session_id")
          .bind(now, codeHash, now).first();
        if (!consumed?.session_id) return json({ error: "Handoff code expired or already used" }, 401, headers);
        const newToken = randomToken(32);
        const newHash = await sha256(newToken);
        const updated = await env.DB.prepare("UPDATE sessions SET session_token_hash=?,last_seen_at=? WHERE session_id=? AND revoked_at IS NULL AND expires_at>? RETURNING session_id")
          .bind(newHash, now, consumed.session_id, now).first();
        if (!updated?.session_id) return json({ error: "Phase 2 session expired" }, 401, headers);
        return json({ ok: true, sessionToken: newToken }, 200, headers);
      }
      if (path === "/auth/me" && request.method === "GET") {
        const p = await principal(request, env);
        return p
          ? json({
              authenticated: true,
              user: { spotifyUserId: p.spotifyUserId, displayName: p.displayName },
              scopes: p.scopes.split(/\s+/).filter(Boolean),
              role: p.isAdmin ? "main_admin" : "user"
            }, 200, headers)
          : json({ authenticated: false }, 401, headers);
      }
      if (path === "/auth/logout" && request.method === "POST") {
        if (!allowedOrigin(request, env)) return json({ error: "Origin is not allowed" }, 403);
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
      if (path.startsWith("/spotify/")) {
        return observed("spotify_proxy", "/spotify/*", async () => {
          const p = await principal(request, env);
          if (!p) return json({ error: "Authentication required" }, 401, headers);
          return spotifyProxy(request, env, p, url);
        });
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
    } catch (_) {
      const route = path === "/oauth/start" || path === "/oauth/callback" ||
        path === "/auth/me" || path === "/auth/logout" ||
        path === "/admin/status" || path === "/health" ? path :
        path.startsWith("/spotify/") ? "/spotify/*" : "other";
      operationalEvent("worker_error", {
        request_id: requestId,
        route,
        outcome: "failure",
        status: 500,
        reason_code: "unhandled_worker_error"
      });
      const failureHeaders = path === "/oauth/callback"
        ? { ...headers, "set-cookie": clearOAuthBindingCookie() }
        : headers;
      return json({
        error: "Internal server error",
        requestId
      }, 500, failureHeaders);
    }
  }
};