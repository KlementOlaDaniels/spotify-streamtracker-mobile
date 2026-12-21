import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
const html=readFileSync("../../Spotify_StreamTracker_R14.97.05_Fixed_Public_OAuth_Callback_candidate_corrected (2).html","utf8");
const scripts=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(x=>x[1]).filter(x=>x.trim());
const appScript=scripts.at(-1);
describe("R14.97.09 frontend session migration",()=>{
 it("parses the complete application script",()=>{expect(appScript).toBeTruthy();expect(()=>new Script(appScript)).not.toThrow()});
 it("uses the API host and backend-managed OAuth/session endpoints",()=>{
  expect(html).toContain("https://api.klementoladaniels.com");
  expect(html).toContain("API_ORIGIN+'/oauth/callback'");
  expect(html).toContain("API_ORIGIN+'/oauth/start'");
  expect(html).toContain("API_ORIGIN+'/auth/me'");
 });
 it("does not perform browser-side Spotify OAuth or token handling",()=>{
  expect(html).not.toContain("accounts.spotify.com/api/token");
  expect(html).not.toContain("new URL('https://accounts.spotify.com/authorize')");
  expect(html).not.toContain("location.href=u.toString()");
  expect(html).not.toMatch(/sessionStorage\.setItem\(['"]sst_(?:verifier|state)/);
  expect(html).not.toMatch(/localStorage\.setItem\(['"]sst_(?:access|refresh)_token/);
  expect(html).not.toMatch(/Authorization:\s*['"]Bearer\s*\+\s*state\.token/);
 });
 it("sends Spotify reads and playlist writes through the credentialed proxy",()=>{
  expect(html).toContain("const API=API_ORIGIN+'/spotify'");
  expect(html).toContain("credentials:'include'");
  expect(html).toContain("fetch(API+path");
  expect(html).toContain("API_ORIGIN+'/auth/logout'");
 });
 it("retains local archive and tracking stores during normal session checks",()=>{
  expect(html).toContain("sst_recent_archive");
  expect(html).toContain("sst_tracker_sessions");
  expect(html).toContain("sst_tracker_cursor");
 });
});
