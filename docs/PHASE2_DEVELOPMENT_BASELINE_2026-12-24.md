# Phase 2 Development Baseline — 2026-12-24

## Protected Phase 1 baseline

- Product: Streams & Playlists Tracker for Spotify
- Production URL: https://klementoladaniels.com
- Accepted frontend: R14.97.11
- Accepted Git commit: 3f31894d011e59a63617b7aee37bbf4036988bf9
- Protected release branch: `phase1-r14-97-11-production-release`
- Recovery branch: `backup/phase1-r14-97-11-last-known-working-2026-12-24`

The user reconfirmed the production page visually on 2026-12-24. It showed the Spotify account connected, Refresh stats, Curators Playlists, Songs, Playlists, Stats & Technical, Help & Support, Recently Played Playlists, and Library Playlists. This remains the last-known-working Phase 1 baseline.

## Phase 2 development and recovery branches

- Current unified-auth development branch: `phase2-unified-spotify-session-20261224`
- Previous Phase 2 UI checkpoint: `phase2-theme-lite-black-bold-20261224`
- Pre-unification recovery branch: `backup/phase2-before-unified-spotify-session-2026-12-24`
- Earlier Phase 2 foundation branch: `phase2-development-from-phase1-r14-97-11-2026-12-24`
- Phase 1 merge-base: `3f31894d011e59a63617b7aee37bbf4036988bf9`

The current development branch is 57 commits ahead of, and zero commits behind, the protected Phase 1 release branch. Its merge base is exactly the protected Phase 1 commit above. The pre-unification UI branch is preserved unchanged as a recovery point.

## Non-negotiable development safeguards

1. Keep the Phase 1 production frontend, Worker, D1 data, and Spotify sessions unchanged.
2. Do not merge or deploy Phase 2 to the production domain until implementation, review, and acceptance are complete.
3. Keep a recoverable branch before significant changes.
4. Do not repeat multi-account Phase 1 acceptance tests for unrelated Phase 2 changes.
5. Verify new Phase 2 functionality with targeted code tests and only a narrowly scoped user check when necessary.
6. Keep destructive or bulk actions disabled until explicit confirmation, limits, audit logging, and rollback behavior exist.

## Unified Spotify connection — current architecture decision

The application must have exactly one user-facing Spotify connection flow:

- The Dashboard's existing **Connect Spotify** button is the only connection entry point.
- Phase 1 and Phase 2 features use the same cookie-backed authenticated session.
- Phase 2 must call the existing API origin, `https://api.klementoladaniels.com`, through the existing authenticated Spotify proxy.
- No separate Phase 2 OAuth start, callback, handoff code, bearer session token, or connection card may be used by the frontend.
- The obsolete `sst_phase2_session` browser session is cleared on startup and is never read or written again.
- Existing connected users who lack Follow Manager permissions see **Update Spotify permissions** on the same Dashboard button. Selecting it runs the existing OAuth flow with the additional scopes; it does not create another connector.

Follow Manager adds `user-follow-read` and `user-follow-modify` to the existing dashboard OAuth scope request. The shared Worker checks the stored granted scopes for each Follow Manager operation.

The old `backend/phase2-worker/src/index.js` source is retained only as a historical recovery artifact for now. The frontend no longer calls its origin or uses its session model. Do not deploy or reconnect it. Decommissioning any previously deployed legacy Worker must be handled separately after checking its actual Cloudflare configuration and traffic; no live Worker was deleted or changed during this source migration.

## Initial Phase 2 module: Follow Manager

- Search Spotify artists.
- List followed artists with cursor pagination.
- Follow and unfollow artists through Spotify's supported API.
- Restrict one follow/unfollow mutation to at most 50 validated artist IDs.
- Permit only artist search and artist-follow routes for this module.
- Validate query parameters and reject malformed or unexpected values.
- Enforce `user-follow-read` for reads and `user-follow-modify` for follow/unfollow.
- Keep follow operations bodyless and use the existing server-side token refresh and encrypted token storage.
- Load followed artists when the user opens the Automation tab, rather than issuing an unnecessary request during unrelated dashboard startup.

## Appearance settings retained

- The theme selector remains inside Settings.
- Available choices: **System Follow**, **Dark**, and **Lite**.
- Lite keeps the high-contrast black, bold text improvements.
- The unification branch is based on the latest theme/readability checkpoint, not the older page with the selector above the dashboard.

## Current implementation checkpoint

The unified-auth source change:
- Removes the separate Phase 2 connection card and all separate Phase 2 OAuth/session handoff references from the frontend.
- Routes Follow Manager requests through the existing dashboard-authenticated API.
- Adds the two Follow Manager scopes to the existing OAuth authorization request.
- Adds shared-Worker route, query, and per-operation scope checks for artist search and followed-artist read/write operations.
- Clears the retired Phase 2 session token from browser session storage.
- Loads Follow Manager when the Automation tab is opened.
- Updates frontend and Worker tests to assert the single-connection architecture and route restrictions.
- Preserves the Appearance settings and Lite contrast changes.

### Validation performed on this checkpoint

- All three inline frontend scripts parsed successfully.
- The complete Worker source parsed successfully.
- Both updated test files parsed successfully.
- Targeted helper checks passed for artist search, followed-artist reads, follow mutations, malformed ID rejection, and missing-scope rejection.
- Static checks confirmed the frontend contains no separate Phase 2 API origin, connector button, or legacy Phase 2 session reads/writes; the old session is explicitly cleared.
- GitHub Actions runs **51474891008** and **51475767047** completed successfully on 2026-12-24. All 9 job steps passed in each run, including the focused Follow Manager frontend and Worker route/scope tests. The later run also verifies the accurate artist-only UI description.
- The workflow runs two focused Phase 2 test files; it is not the full Vitest suite or a live Spotify integration test. Do not describe this checkpoint as fully end-to-end tested.
- Live Cloudflare inspection confirms the production API Worker is deployed at 100%, bound to production D1, and Worker Previews are disabled; an isolated backend preview is not currently available.
- No Cloudflare Worker deployment, GitHub Pages production publication, D1 migration/write, credential change, or live Spotify account/session mutation was performed.

### Review checkpoint

- Draft validation PR: https://github.com/KlementOlaDaniels/spotify-streamtracker-mobile/pull/19
- Current development commit: `5ac6411ba70a55ab127a89e52231f88f4153ac1a`
- Protected Phase 1 base: `3f31894d011e59a63617b7aee37bbf4036988bf9`
- PR #19 is draft-only and must not be merged or deployed to production without explicit acceptance.

## Next gated step

Before any live Phase 2 Spotify test, establish an isolated backend preview with a separate D1 database and OAuth callback configuration, or obtain explicit approval for a backward-compatible shared-Worker release. Do not use production D1 for exploratory testing. Static frontend review can continue without touching the production API.

## Subsequent modules

1. Library Manager — review and manage saved tracks and followed artists/playlists with explicit user actions.
2. Playlist Organizer — inspect playlist contents, identify duplicates, and provide a review-before-change workflow.
3. Task Scheduler — user-configured routines, visible schedules, pause/resume, run history, and guarded execution.
4. Offline Assistant — preparation/checklists only; Spotify's own app remains responsible for downloads.

Each module must use the same Dashboard Spotify connection and existing backend session. Add only the specific scopes and narrowly allowlisted endpoints that module requires. No module may introduce a second Spotify connector.


## Next gated step

Before any live Phase 2 Spotify test, establish a genuinely isolated backend preview with a separate D1 database and OAuth callback configuration, or obtain explicit approval for a backward-compatible shared-Worker release. Do not use the production D1 database for exploratory testing. The current Phase 2 UI can be previewed as static frontend code, but authenticated Follow Manager calls must not be tested against the production Worker until the user explicitly approves that risk.


### Single-connection enforcement and existing Phase 2 Worker

- The Dashboard's existing Phase 1 API remains the only frontend authentication/session authority. The Follow Manager calls the same API origin with credentialed requests and checks the scopes already present on that session. It does not start OAuth, create a second browser session, or call a separate Phase 2 API origin.
- Cloudflare currently contains a legacy `streamtracker-phase2-api` Worker and a distinct D1 database named `streamtracker-phase2-automation`. Its settings still define a separate OAuth callback and the Worker subdomain/preview URLs are enabled. This Worker is not used by the unified-session frontend and must remain parked; do not reconnect it to the UI or use its separate OAuth flow. Do not delete its code or database as part of this work.
- The Phase 1 Worker is bound to `streamtracker-phase1`; the parked legacy Phase 2 Worker is bound to `streamtracker-phase2-automation`. The database IDs are distinct. The D1 API's reported `num_tables` field was zero for both during this read, so table/data state has not been inferred from that metadata.
- CI was expanded in commit `56bedca684b3e61e044f0e9be9f773f53af967a3`; stale regression expectations and path assumptions were corrected in the test suite without changing the Phase 1 application behavior. Final GitHub Actions run **51477107599** passed all 14 workflow steps, including Follow Manager route/query/scope tests, the single-dashboard-connection contract, frontend/IndexedDB regression, OAuth callback, Spotify proxy/token refresh, OAuth transaction cleanup, operational logging, identity/session, and Worker security tests. This is the expanded automated suite result for the PR head as of this checkpoint.
