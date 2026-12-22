const fs = require("node:fs");
const assert = require("node:assert/strict");
const worker = fs.readFileSync("backend/worker/src/index.js", "utf8");
const migration = fs.readFileSync("backend/migrations/0003_phase1_oauth_browser_session_binding.sql", "utf8");
const adminMigration = fs.readFileSync("backend/migrations/0002_phase1_main_admin_allowlist.sql", "utf8");
const wrangler = fs.readFileSync("backend/worker/wrangler.toml", "utf8");

const checks = [
  ["Encryption key is required at runtime", /if \(!env\.TOKEN_ENCRYPTION_KEY\) throw new Error\("TOKEN_ENCRYPTION_KEY is not configured"\)/],
  ["Encryption key must decode to exactly 32 bytes", /raw\.byteLength !== 32/],
  ["Token encryption uses AES-GCM with a non-exportable key", /importKey\("raw", raw, "AES-GCM", false, \["encrypt", "decrypt"\]\)/],
  ["Token decryption authenticates ciphertext with AES-GCM", /async function decryptToken[\s\S]*?crypto\.subtle\.decrypt/],
  ["OAuth verifier encryption binds ciphertext to its transaction", /encrypt\(env, verifier, `oauth:\$\{transactionId\}`\)/],
  ["Spotify token encryption binds ciphertext to the Spotify identity and connection", /encrypt\(env, tokens\.access_token, `spotify:\$\{me\.id\}:\$\{connectionId\}:access`\)/],
  ["OAuth creates an independent browser-binding nonce", /browserBinding\s*=\s*randomToken\(32\)/],
  ["OAuth stores only the browser-binding hash", /browser_binding_hash/],
  ["OAuth initiation records the failing internal stage", /operationalEvent\("oauth_start_exception"[\s\S]*?stage,\s*error_name: errorName,\s*error_message: errorMessage/],
  ["Worker request initialization is inside the error boundary", /async fetch\(request, env\)\s*\{[\s\S]*?try\s*\{\s*url = new URL\(request\.url\)/],
  ["OAuth exception messages redact URL and secret-like values", /replace\(\/https\?:\\\/\\\/\\S\+\/gi, "\[url\]"\)[\s\S]*?replace\(\/\(token\|secret\|authorization\|cookie\|verifier\|state\|code\)/],
  ["OAuth state lookup requires state, browser binding, unused status and expiry", /state_hash=\?\s+AND browser_binding_hash=\?\s+AND consumed_at IS NULL AND expires_at>\?/],
  ["OAuth state consumption repeats browser and expiry checks", /UPDATE oauth_transactions SET consumed_at=\?[\s\S]*?browser_binding_hash=\?[\s\S]*?consumed_at IS NULL AND expires_at>\?/],
  ["OAuth binding cookie is HttpOnly, Secure and SameSite=Lax", /function oauthBindingCookie\(token, maxAge = OAUTH_SECONDS\)[\s\S]*?HttpOnly; Secure; SameSite=Lax/],
  ["OAuth binding cookie is cleared after callback", /responseHeaders\.append\("Set-Cookie", clearOAuthBindingCookie\(\)\)/],
  ["OAuth binding cookie is cleared on callback errors", /function callbackError\([\s\S]*?clearOAuthBindingCookie\(\)/],
  ["Session lookup requires matching connection generation", /s\.connection_generation\s*=\s*c\.generation/],
  ["New sessions persist the active connection generation", /INSERT INTO sessions\s*\(session_id,session_token_hash,user_id,connection_generation,expires_at,created_at,last_seen_at\)/],
  ["Session authentication reads the declared session cookie", /readCookie\(request, COOKIE\)/],
  ["No undefined cookieValue helper remains", /cookieValue\(request\)/],
  ["Logout revokes the current session without disconnecting Spotify", /UPDATE sessions SET revoked_at=\? WHERE session_id=\?/],
  ["Migration adds both binding columns", /ALTER TABLE sessions ADD COLUMN connection_generation INTEGER;[\s\S]*ALTER TABLE oauth_transactions ADD COLUMN browser_binding_hash TEXT;/],
  ["Migration is versioned as 3", /VALUES \(3,'phase1_oauth_browser_and_session_generation_binding'/]
];

checks.push(["Main Admin allowlist uses the verified Spotify user ID", /31kpgwgqg83rifo0fa3mj4yj/]);

for (const [label, pattern] of checks) {
  const target = label.startsWith("Main Admin") ? adminMigration : label.startsWith("Migration") ? migration : worker;
  if (label === "No undefined cookieValue helper remains") {
    assert.doesNotMatch(target, pattern, label);
  } else {
    assert.match(target, pattern, label);
  }
  console.log("PASS - " + label);
}

assert.doesNotMatch(worker, /Set-Cookie-2/, "Use repeated Set-Cookie headers, not a synthetic header name");
assert.doesNotMatch(wrangler, /TOKEN_ENCRYPTION_KEY\s*=/, "Encryption key must never be stored in Wrangler vars");
console.log("PASS - Wrangler config does not contain the encryption secret");
console.log("PASS - response uses valid repeated Set-Cookie headers");
