import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const html = readFileSync(resolve(repoRoot, "index.html"), "utf8");
const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map(match => match[1])
  .filter(source => source.trim());
const appScript = scripts.find(source => source.includes("async function phase2Api"));

test("application script parses", () => {
  assert.ok(appScript, "Follow Manager application script exists");
  assert.doesNotThrow(() => new Script(appScript));
});

test("Follow Manager uses the single dashboard Spotify connection", () => {
  assert.match(html, /id="phase2FollowHeading"/);
  assert.match(html, /Search Spotify artists, review followed artists, and follow or unfollow artists\./);
  assert.match(html, /Available · Spotify follow permissions required/);
  assert.doesNotMatch(html, /Review artists and playlists you follow, then manage follow actions in batches\./);
  assert.match(html, /id="phase2ArtistQuery"/);
  assert.match(html, /id="phase2LoadFollowedBtn"/);
  assert.match(appScript, /fetch\(API_ORIGIN\+path,\{method,credentials:'include'/);
  assert.match(appScript, /hasFollowManagerScopes\(\)/);
  assert.match(appScript, /data-phase2-follow/);
  assert.match(appScript, /data-phase2-unfollow/);
  assert.match(appScript, /loadPhase2FollowedArtists\(\)/);
  assert.ok(appScript.includes("if(state.playlistTab==='automation'){if(state.token&&hasFollowManagerScopes())loadPhase2FollowedArtists()"), "Follow Manager loads when Automation tab is opened");
  assert.doesNotMatch(html, /streamtracker-phase2-api/);
  assert.match(html, /sessionStorage\.removeItem\('sst_phase2_session'\)/);
  assert.doesNotMatch(html, /sessionStorage\.(?:getItem|setItem)\('sst_phase2_session'/);
  assert.doesNotMatch(html, /phase2ConnectBtn/);
  assert.doesNotMatch(html, /Connect Spotify for Phase 2/);
});
