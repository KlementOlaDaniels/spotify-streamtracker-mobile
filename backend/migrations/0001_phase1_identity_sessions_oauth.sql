-- Phase 1 identity and session foundation. Migration 0001.
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  spotify_user_id TEXT NOT NULL UNIQUE,
  spotify_display_name TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  disabled_at TEXT
);
CREATE TABLE IF NOT EXISTS oauth_transactions (
  transaction_id TEXT PRIMARY KEY,
  state_hash TEXT NOT NULL UNIQUE,
  pkce_verifier_ciphertext TEXT NOT NULL,
  pkce_verifier_nonce TEXT NOT NULL,
  encryption_key_version TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_transactions_expiry ON oauth_transactions(expires_at);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  session_token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS spotify_connections (
  connection_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(user_id) ON DELETE CASCADE,
  spotify_user_id TEXT NOT NULL,
  access_token_ciphertext TEXT NOT NULL,
  access_token_nonce TEXT NOT NULL,
  refresh_token_ciphertext TEXT NOT NULL,
  refresh_token_nonce TEXT NOT NULL,
  encryption_key_version TEXT NOT NULL,
  scopes TEXT NOT NULL,
  access_expires_at INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  refresh_lease_until INTEGER,
  refresh_lease_token TEXT,
  disconnected_at INTEGER,
  updated_at INTEGER NOT NULL,
  CHECK (generation > 0)
);
CREATE INDEX IF NOT EXISTS idx_connections_spotify_user ON spotify_connections(spotify_user_id);
CREATE TABLE IF NOT EXISTS admin_allowlist (
  spotify_user_id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('main_admin')),
  added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS audit_log (
  audit_id TEXT PRIMARY KEY,
  actor_user_id TEXT REFERENCES users(user_id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_user_id TEXT REFERENCES users(user_id) ON DELETE SET NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success','denied','failure')),
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_actor_created ON audit_log(actor_user_id, created_at);
INSERT OR IGNORE INTO schema_migrations(version,name,checksum)
VALUES (1,'phase1_identity_sessions_oauth','phase1-schema-v1-2026-12-21');
