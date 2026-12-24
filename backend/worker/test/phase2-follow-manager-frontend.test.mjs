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
  assert.match(html, /id="phase2ArtistQuery"/);
  assert.match(html, /id="phase2LoadFollowedBtn"/);
  assert.match(html, /id="appearancePanel"/);
  assert.match(html, /option value="system">System Follow/);
  assert.match(html, /option value="dark">Dark/);
  assert.match(html, /option value="light">Lite/);
  assert.match(appScript, /fetch\(API_ORIGIN\+path,\{method,credentials:'include'/);
  assert.match(appScript, /hasFollowManagerScopes\(\)/);
  assert.match(appScript, /data-phase2-follow/);
  assert.match(appScript, /data-phase2-unfollow/);
  assert.match(appScript, /loadPhase2FollowedArtists\(\)/);
  assert.doesNotMatch(html, /streamtracker-phase2-api/);
  assert.doesNotMatch(html, /sst_phase2_session/);
  assert.doesNotMatch(html, /phase2ConnectBtn/);
  assert.doesNotMatch(html, /Connect Spotify for Phase 2/);
});
