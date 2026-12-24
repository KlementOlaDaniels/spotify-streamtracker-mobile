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
const appScript = scripts.at(-1);

test("Phase 2 Follow Manager frontend script parses", () => {
  assert.ok(appScript, "application script exists");
  assert.doesNotThrow(() => new Script(appScript));
});

test("Follow Manager UI is wired to the isolated Phase 2 session", () => {
  assert.match(html, /id="phase2FollowHeading"/);
  assert.match(html, /id="phase2ArtistQuery"/);
  assert.match(html, /id="phase2LoadFollowedBtn"/);
  assert.match(appScript, /async function phase2Api\(/);
  assert.match(appScript, /sst_phase2_session/);
  assert.match(appScript, /data-phase2-follow/);
  assert.match(appScript, /data-phase2-unfollow/);
  assert.match(appScript, /loadPhase2FollowedArtists\(\)/);
});
