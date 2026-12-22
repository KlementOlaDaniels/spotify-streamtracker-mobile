-- Bind each session to the Spotify connection generation that created it.
-- Bind each OAuth transaction to the initiating browser for login-CSRF protection.
ALTER TABLE sessions ADD COLUMN connection_generation INTEGER;
ALTER TABLE oauth_transactions ADD COLUMN browser_binding_hash TEXT;
INSERT OR IGNORE INTO schema_migrations(version,name,checksum)
VALUES (3,'phase1_oauth_browser_and_session_generation_binding','phase1-browser-session-binding-v1-2026-12-21');
