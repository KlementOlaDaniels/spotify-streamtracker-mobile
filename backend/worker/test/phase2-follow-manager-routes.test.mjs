import test from "node:test";
import assert from "node:assert/strict";
import { spotifyRoute, spotifyQueryAllowed, spotifyScopeAllowed } from "../../phase2-worker/src/index.js";

const artistId = "0123456789012345678901";

test("allows artist search and followed-artist reads", () => {
  assert.equal(spotifyRoute("/search", "GET"), true);
  assert.equal(spotifyQueryAllowed("/search", "GET", new URLSearchParams("q=radiohead&type=artist&limit=10")), true);
  assert.equal(spotifyRoute("/me/following", "GET"), true);
  assert.equal(spotifyQueryAllowed("/me/following", "GET", new URLSearchParams("type=artist&limit=50")), true);
});

test("allows only explicit artist follow and unfollow methods", () => {
  for (const method of ["PUT", "DELETE"]) {
    assert.equal(spotifyRoute("/me/following", method), true);
    assert.equal(spotifyQueryAllowed("/me/following", method, new URLSearchParams("type=artist&ids=" + artistId)), true);
  }
  assert.equal(spotifyRoute("/me/following", "POST"), false);
});

test("rejects non-artist, malformed, oversized, and unexpected query parameters", () => {
  assert.equal(spotifyQueryAllowed("/me/following", "GET", new URLSearchParams("type=track")), false);
  assert.equal(spotifyQueryAllowed("/me/following", "PUT", new URLSearchParams("type=artist&ids=short")), false);
  assert.equal(spotifyQueryAllowed("/me/following", "DELETE", new URLSearchParams("type=artist&ids=" + artistId + "&unexpected=1")), false);
  assert.equal(spotifyQueryAllowed("/me/following", "PUT", new URLSearchParams("type=artist&ids=" + Array(52).fill(artistId).join(","))), false);
  assert.equal(spotifyQueryAllowed("/search", "GET", new URLSearchParams("q=radiohead&type=track")), false);
  assert.equal(spotifyQueryAllowed("/search", "GET", new URLSearchParams("q=radiohead&type=artist&limit=100")), false);
});

test("enforces the exact Spotify follow scopes", () => {
  assert.equal(spotifyScopeAllowed("/me/following", "GET", "user-follow-read user-follow-modify"), true);
  assert.equal(spotifyScopeAllowed("/me/following", "GET", "user-follow-modify"), false);
  assert.equal(spotifyScopeAllowed("/me/following", "PUT", "user-follow-modify"), true);
  assert.equal(spotifyScopeAllowed("/me/following", "DELETE", "user-follow-read"), false);
  assert.equal(spotifyScopeAllowed("/search", "GET", ""), true);
});

test("rejects unsafe paths and methods outside the narrow allowlist", () => {
  assert.equal(spotifyRoute("/me/following/../playlists", "GET"), false);
  assert.equal(spotifyRoute("/search", "PUT"), false);
  assert.equal(spotifyRoute("/me/following", "POST"), false);
});
