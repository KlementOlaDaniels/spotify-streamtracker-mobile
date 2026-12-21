const fs = require("node:fs");
const assert = require("node:assert/strict");
const worker = fs.readFileSync("backend/worker/src/index.js", "utf8");
const migration = fs.readFileSync("backend/migrations/0003_phase1_oauth_browser_session_binding.sql", "utf8");

const checks = [
  ["OAuth creates an independent browser-binding nonce", /browserBinding\s*=\s*randomToken\(32\)/],
  ["OAuth stores only the browser-binding hash", /browser_binding_hash/],
  ["OAuth state lookup requires the browser-binding hash", /state_hash=\? AND browser_binding_hash=\? AND consumed_at IS NULL AND expires_at>\?/],
  ["OAuth state consumption repeats browser and expiry checks", /browser_binding_hash=\? AND consumed_at IS NULL AND expires_at>\?/],
  ["OAuth binding cookie is HttpOnly, Secure and SameSite=Lax", /function oauthBindingCookie\(token, maxAge = 600\).*HttpOnly; Secure; SameSite=Lax/s],
  ["OAuth binding cookie is cleared after callback", /responseHeaders\.append\("Set-Cookie", clearOAuthBindingCookie\(\)\)/],
  ["Session lookup requires matching connection generation", /s\.connection_generation=c\.generation/],
  ["New sessions persist the active connection generation", /INSERT INTO sessions\(session_id,session_token_hash,user_id,connection_generation,expires_at,created_at,last_seen_at\)/],
  ["Migration adds both binding columns", /ALTER TABLE sessions ADD COLUMN connection_generation INTEGER;[\s\S]*ALTER TABLE oauth_transactions ADD COLUMN browser_binding_hash TEXT;/],
  ["Migration is versioned as 3", /VALUES \(3,'phase1_oauth_browser_and_session_generation_binding'/]
];
for (const [label, pattern] of checks) {
  assert.match(label.includes("Migration") || label.includes("Migration is") ? migration : worker, pattern, label);
  console.log("PASS - " + label);
}
assert.doesNotMatch(worker, /Set-Cookie-2/, "Use repeated Set-Cookie headers, not a synthetic header name");
console.log("PASS - response uses valid repeated Set-Cookie headers");
