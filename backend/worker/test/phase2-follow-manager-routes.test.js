import { describe, expect, it } from "vitest";
import { spotifyRoute, spotifyQueryAllowed, spotifyScopeAllowed } from "../../phase2-worker/src/index.js";

const artistId = "0123456789012345678901";

describe("Phase 2 followed-artist API allowlist", () => {
  it("allows read-only artist search and following-list reads", () => {
    expect(spotifyRoute("/search", "GET")).toBe(true);
    expect(spotifyQueryAllowed("/search", "GET", new URLSearchParams("q=radiohead&type=artist&limit=10"))).toBe(true);
    expect(spotifyRoute("/me/following", "GET")).toBe(true);
    expect(spotifyQueryAllowed("/me/following", "GET", new URLSearchParams("type=artist&limit=50"))).toBe(true);
  });

  it("allows only explicit artist follow and unfollow methods", () => {
    for (const method of ["PUT", "DELETE"]) {
      expect(spotifyRoute("/me/following", method)).toBe(true);
      expect(spotifyQueryAllowed("/me/following", method, new URLSearchParams("type=artist&ids=" + artistId))).toBe(true);
    }
    expect(spotifyRoute("/me/following", "POST")).toBe(false);
  });

  it("rejects non-artist, malformed, oversized, and unexpected query parameters", () => {
    expect(spotifyQueryAllowed("/me/following", "GET", new URLSearchParams("type=track"))).toBe(false);
    expect(spotifyQueryAllowed("/me/following", "PUT", new URLSearchParams("type=artist&ids=short"))).toBe(false);
    expect(spotifyQueryAllowed("/me/following", "DELETE", new URLSearchParams("type=artist&ids=" + artistId + "&unexpected=1"))).toBe(false);
    expect(spotifyQueryAllowed("/me/following", "PUT", new URLSearchParams("type=artist&ids=" + Array(52).fill(artistId).join(",")))).toBe(false);
    expect(spotifyQueryAllowed("/search", "GET", new URLSearchParams("q=radiohead&type=track"))).toBe(false);
    expect(spotifyQueryAllowed("/search", "GET", new URLSearchParams("q=radiohead&type=artist&limit=100"))).toBe(false);
  });

  it("rejects unsafe paths and methods outside the narrow allowlist", () => {
    expect(spotifyRoute("/me/following/../playlists", "GET")).toBe(false);
    expect(spotifyRoute("/search", "PUT")).toBe(false);
    expect(spotifyRoute("/me/following", "POST")).toBe(false);
  });
  it("requires the matching Phase 2 Spotify scope for each follow operation", () => {
    expect(spotifyScopeAllowed("/me/following", "GET", "user-follow-read user-follow-modify")).toBe(true);
    expect(spotifyScopeAllowed("/me/following", "GET", "user-follow-modify")).toBe(false);
    expect(spotifyScopeAllowed("/me/following", "PUT", "user-follow-modify")).toBe(true);
    expect(spotifyScopeAllowed("/me/following", "DELETE", "user-follow-read")).toBe(false);
    expect(spotifyScopeAllowed("/search", "GET", "")).toBe(true);
  });

});
