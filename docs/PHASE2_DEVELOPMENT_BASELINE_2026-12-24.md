# Phase 2 Development Baseline — 2026-12-24

## Protected Phase 1 baseline

- Product: Streams & Playlists Tracker for Spotify
- Production URL: https://klementoladaniels.com
- Accepted frontend: R14.97.11
- Accepted Git commit: 3f31894d011e59a63617b7aee37bbf4036988bf9
- Protected release branch: phase1-r14-97-11-production-release
- Recovery branch: backup/phase1-r14-97-11-last-known-working-2026-12-24

The user reconfirmed the production page visually on 2026-12-24. It showed the Spotify account connected, Refresh stats, Curators Playlists, Songs, Playlists, Stats & Technical, Help & Support, Recently Played Playlists, and Library Playlists. This is the last-known-working Phase 1 baseline.

## Phase 2 development line

- Development branch: phase2-development-from-phase1-r14-97-11-2026-12-24
- Phase 2 foundation branch: phase2-automation-button
- Phase 1 merge-base: 3f31894d011e59a63617b7aee37bbf4036988bf9
- Pre-feature backup: backup/phase2-start-before-follow-manager-2026-12-24

The Phase 2 development branch is a descendant of the exact Phase 1 release commit. It carries the separate Phase 2 OAuth/session foundation and the Automation workspace. Phase 1 remains the common ancestor and must not be edited or deployed as part of Phase 2 development.

## Development safeguards

1. Keep Phase 1 production frontend, Worker, D1 data, and Spotify sessions unchanged.
2. Keep Phase 2 OAuth, sessions, encrypted tokens, and D1 data isolated from Phase 1.
3. Back up the Phase 2 development branch before significant changes.
4. Do not repeat multi-account Phase 1 tests for Phase 2 changes.
5. Verify new Phase 2 functionality with targeted code tests and one narrowly scoped user check only when necessary.
6. Do not deploy Phase 2 to the production domain until the feature is implemented, reviewed, and acceptance-ready.
7. Keep destructive or bulk actions disabled until explicit confirmation, limits, audit logging, and rollback behavior exist.

## Phase 2 implementation sequence

### Initial module: Follow Manager

- Use the dedicated Phase 2 Spotify authorization only.
- Search Spotify artists.
- List followed artists with cursor pagination.
- Follow and unfollow artists through Spotify's supported API.
- Limit a single follow/unfollow request to at most 50 validated artist IDs.
- Restrict the proxy to artist search and artist-follow routes for this module.
- Do not use Phase 1 tokens or mutate Phase 1 session state.

### Subsequent modules

1. Library Manager — review and manage saved tracks and followed artists/playlists with explicit user actions.
2. Playlist Organizer — inspect playlist contents, identify duplicates, and provide a review-before-change workflow.
3. Task Scheduler — user-configured routines, visible schedules, pause/resume, run history, and guarded execution.
4. Offline Assistant — preparation/checklists only; Spotify's own app remains responsible for downloads.

Any further module must have its own scoped API allowlist, permission checks, audit events, rate-limit handling, and targeted tests before activation.

## Current implementation note

The first Follow Manager slice adds:
- A dedicated artist search and followed-artists UI in the Phase 2 Automation workspace.
- A narrow authenticated proxy allowlist for GET /search, GET /me/following, and PUT/DELETE /me/following.
- Query validation for artist-only search and follow operations, with 1–50 validated Spotify artist IDs per mutation.
- Server-side enforcement of `user-follow-read` and `user-follow-modify` scopes.
- Audit events for follow/unfollow attempts without storing artist IDs in audit details.
- Unit tests for route, query, and scope allowlists, plus a dedicated GitHub Actions test workflow.

The Phase 2 Worker source change is committed separately from the frontend. The Phase 2 Worker allowlist was updated to include the production website origin; its encryption secret binding was preserved. The new Worker source and frontend branch have not been deployed to the production website or Phase 2 Worker.

The dedicated Node.js test workflow completed successfully on 2026-12-24 (GitHub Actions run 51468834323). It verifies the Phase 2 Worker module parses, the frontend application script parses, Follow Manager UI/session wiring is present, the route allowlist is narrow, artist-only query validation and mutation limits are enforced, and the required follow scopes are checked.
