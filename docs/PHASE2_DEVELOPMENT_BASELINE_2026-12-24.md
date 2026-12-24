# Phase 2 Development Baseline — 2026-12-24

## Protected Phase 1 baseline

- Production URL: https://klementoladaniels.com
- Accepted frontend: R14.97.11
- Accepted Git commit: `3f31894d011e59a63617b7aee37bbf4036988bf9`
- Protected release branch: `phase1-r14-97-11-production-release`
- Recovery branch: `backup/phase1-r14-97-11-last-known-working-2026-12-24`

The user reconfirmed the production page visually on 2026-12-24, with the Spotify account connected and the accepted Phase 1 dashboard sections visible. This remains the last-known-working Phase 1 baseline.

## Phase 2 development branch and recovery

- Unified-session development branch: `phase2-unified-spotify-session-20261224`
- Latest development commit: `753160596bb4e58e4a3fd5c47feb0f570433d354`
- Previous Phase 2 UI checkpoint: `phase2-theme-lite-black-bold-20261224`
- Pre-unification recovery branch: `backup/phase2-before-unified-spotify-session-2026-12-24`
- Protected Phase 1 base: `3f31894d011e59a63617b7aee37bbf4036988bf9`

The Phase 2 branch is based directly on the protected Phase 1 commit. The pre-unification UI branch remains preserved as a recovery point.

## Non-negotiable safeguards

1. Keep Phase 1 production frontend, Worker, D1 data, and Spotify sessions unchanged until an explicitly approved release.
2. Do not merge or deploy Phase 2 to the production domain until implementation, review, and acceptance are complete.
3. Keep a recoverable branch before significant changes.
4. Do not repeat multi-account Phase 1 acceptance tests for unrelated Phase 2 changes.
5. Verify new Phase 2 functionality with targeted code tests and only narrowly scoped live checks when safe.
6. Keep destructive or bulk actions disabled until explicit confirmation, limits, audit logging, and rollback behavior exist.

## One Spotify connection — required architecture

- The Dashboard's existing **Connect Spotify** button is the only user-facing connection entry point.
- Phase 1 and Phase 2 features use the same cookie-backed authenticated session and the same API origin: `https://api.klementoladaniels.com`.
- Follow Manager calls the existing authenticated Spotify proxy. It does not start OAuth, create a second browser session, or call a separate Phase 2 API origin.
- The obsolete `sst_phase2_session` browser session is cleared on startup and is never read or written again.
- Existing connected users who lack Follow Manager permissions see **Update Spotify permissions** on the same Dashboard button. Selecting it uses the existing OAuth flow with the additional scopes; it does not create another connector.
- The existing dashboard OAuth request includes `user-follow-read` and `user-follow-modify`. The Worker enforces the stored scopes separately for read and mutation operations.

The old `backend/phase2-worker/src/index.js` source is retained only as a historical recovery artifact. Cloudflare also contains a legacy `streamtracker-phase2-api` Worker with its own OAuth configuration and distinct D1 binding. It is not used by the unified-session frontend and must remain parked. Do not reconnect it to the UI, use its separate OAuth flow, or delete its code/database as part of this work.

## Initial Phase 2 module — Follow Manager

- Search Spotify artists.
- List followed artists with cursor pagination.
- Follow and unfollow artists through Spotify's supported API.
- Restrict a follow/unfollow mutation to at most 50 validated artist IDs.
- Permit only artist search and artist-follow routes for this module.
- Validate query parameters and reject malformed or unexpected values.
- Enforce `user-follow-read` for reads and `user-follow-modify` for follow/unfollow.
- Keep follow operations bodyless and use the existing server-side token refresh and encrypted token storage.
- Load followed artists when the user opens the Automation tab, rather than issuing unnecessary requests during unrelated dashboard startup.

## Appearance settings retained

- Theme selector remains inside Settings.
- Choices: **System Follow**, **Dark**, and **Lite**.
- Lite retains high-contrast black, bold text.
- The unified branch is based on the latest theme/readability checkpoint.

## Current implementation and validation

The current branch:
- Removes the separate Phase 2 connection card and separate OAuth/session handoff behavior from the frontend.
- Routes Follow Manager requests through the Dashboard's existing authenticated API.
- Requests the additional Follow Manager scopes through the same Dashboard OAuth flow.
- Adds shared-Worker route, query, and per-operation scope checks for artist search and followed-artist read/write operations.
- Clears the retired Phase 2 session token from browser session storage.
- Loads Follow Manager when the Automation tab is opened.
- Preserves the Settings appearance selector and Lite contrast changes.

Regression-test maintenance was required because the old tests selected the final inline script (now the theme script), expected the retired OAuth handoff, and referenced an HTML filename no longer present in the repository. Those tests were aligned to the current application source and single-connection design. The Spotify proxy test was also updated to expect the new route's validation and scope-denial responses.

**Latest automated result:** GitHub Actions run **51477377583** passed all 14 workflow steps. It includes:
- Follow Manager route, query, and scope tests.
- Single-Dashboard-connection frontend contract.
- Frontend and IndexedDB regression suite.
- OAuth callback tests, including explicit checks that both Follow Manager scopes are requested through the existing OAuth flow.
- Spotify proxy and token-refresh integration tests.
- OAuth transaction cleanup, operational logging, identity/session, and Worker security tests.

These are automated local Worker-runtime tests with mocked Spotify upstream responses. They do not constitute live Spotify account acceptance.

## Live-test and deployment gate

Cloudflare read-only inspection shows:
- The production `streamtracker-phase1-api` Worker is currently deployed at **100% traffic**, on deployed version **16** (created 2026-12-23 23:49 UTC).
- The protected Phase 1 source does not yet contain the Follow Manager route or the two new scopes.
- Worker Previews are disabled on the Phase 1 API Worker.
- The separate legacy Phase 2 Worker has its own OAuth configuration and database, so it is not an acceptable way to test the unified single-session flow.

Therefore, **do not run live Follow Manager calls against production yet**. The code is ready for review, but live acceptance requires explicit approval for a backward-compatible update to the shared Phase 1 Worker, or a genuinely isolated preview architecture that preserves the same browser session without using production D1. No Worker deployment, GitHub Pages production publication, D1 write/migration, credential change, or live Spotify account/session mutation has been performed.

## Review checkpoint

- Draft PR #19: https://github.com/KlementOlaDaniels/spotify-streamtracker-mobile/pull/19
- Current branch commit: `753160596bb4e58e4a3fd5c47feb0f570433d354`
- Protected Phase 1 base: `3f31894d011e59a63617b7aee37bbf4036988bf9`
- PR #19 remains draft-only and must not be merged or deployed without explicit acceptance.

## Next development sequence

1. Review the unified-session PR and preserve the one-connection architecture.
2. Obtain explicit release approval before updating the shared production Worker; no second connector or separate OAuth session is to be introduced.
3. After that approval, test Follow Manager with one existing Spotify account and verify that the same Dashboard connection receives the added scopes and can search, list, follow, and unfollow artists.
4. Only after Follow Manager acceptance, proceed to Library Manager.

Future modules — Library Manager, Playlist Organizer, and Task Scheduler — must use the same Dashboard connection and existing backend session. Add only the specific scopes and narrowly allowlisted endpoints each module requires. Offline Assistant remains preparation/checklists only; Spotify's own app remains responsible for downloads.
