-- Phase 1 Main Admin identity allowlist. Migration 0002.
-- This is the verified Spotify user ID supplied by the project owner.
-- Authorization still requires a live Spotify /me identity match at login.
INSERT INTO admin_allowlist(spotify_user_id, role)
VALUES ('31kpgwgqgk83rifo0fa3mj4yj', 'main_admin')
ON CONFLICT(spotify_user_id) DO UPDATE SET role=excluded.role;
INSERT OR IGNORE INTO schema_migrations(version,name,checksum)
VALUES (2,'phase1_main_admin_allowlist','phase1-admin-allowlist-v1-2026-12-21');
