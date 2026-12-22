import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
const html=readFileSync("../../index.html","utf8");
const scripts=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(x=>x[1]).filter(x=>x.trim());
const appScript=scripts.at(-1);
describe("R14.97.11 Phase 1 frontend session migration",()=>{
 it("parses the complete application script",()=>{expect(appScript).toBeTruthy();expect(()=>new Script(appScript)).not.toThrow()});
 it("wires Connect Spotify to a top-level backend OAuth navigation",()=>{
  expect(html).toContain("$('connectBtn').onclick=connect");
  expect(appScript).toContain("location.assign(API_ORIGIN+'/oauth/start')");
  const start=appScript.indexOf("async function connect()");
  const end=appScript.indexOf("\n}",start)+2;
  const body=appScript.slice(start,end);
  expect(body).not.toContain("fetch(");
  expect(body).not.toContain("authorizationUrl");
 });
 it("does not crash startup when the optional diagnostics Client ID field is absent",()=>{
  expect(html).not.toContain('id="clientId"');
  expect(appScript).toContain("const clientIdInput=$('clientId');if(clientIdInput)clientIdInput.addEventListener('input',renderOAuthSetupChecklist)");
  expect(appScript).not.toContain("$('clientId').addEventListener('input',renderOAuthSetupChecklist)");
 });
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
 it("clears legacy browser credentials only after a conclusive backend session response",()=>{
  const start=appScript.indexOf("async function backendSession()");
  const end=appScript.indexOf("async function handleCallback()",start);
  const body=appScript.slice(start,end);
  const request=body.indexOf("await fetch(API_ORIGIN+'/auth/me'");
  const unauthorized=body.indexOf("if(response.status===401)");
  const unauthorizedCleanup=body.indexOf("localStorage.removeItem(k)",unauthorized);
  const unavailable=body.indexOf("if(!response.ok)");
  const parse=body.indexOf("const data=await response.json()");
  const successCleanup=body.indexOf("localStorage.removeItem(k)",parse);
  expect(request).toBeGreaterThanOrEqual(0);
  expect(unauthorized).toBeGreaterThan(request);
  expect(unauthorizedCleanup).toBeGreaterThan(unauthorized);
  expect(unavailable).toBeGreaterThan(unauthorizedCleanup);
  expect(parse).toBeGreaterThan(unavailable);
  expect(successCleanup).toBeGreaterThan(parse);
 });

 it("keeps the authenticated application visible when Spotify data loading fails",()=>{
  const start=appScript.indexOf("function loadAll(options={})");
  const end=appScript.indexOf("function exportRetrievalIntegrity()",start);
  const body=appScript.slice(start,end);
  const catchBlock=body.slice(body.indexOf("}catch(e){"),body.indexOf("}finally{"));
  expect(catchBlock).toContain("if(state.token)");
  expect(catchBlock).toContain("updateConnection();");
  expect(catchBlock).toContain("render();");
  expect(body).toContain("Please connect your Spotify account.");
 });
 it("compensates only exact Historical Archive additions after a failed cross-storage restore",()=>{
  const start=appScript.indexOf("async function rollbackSnapshotAdditions(");
  const end=appScript.indexOf("async function counts()",start);
  const body=appScript.slice(start,end);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(body).toContain("stableArchiveJson(req.result)!==stableArchiveJson(item.row)");
  expect(body).toContain("tx.objectStore(row.store).delete(row.key)");
  expect(body).toContain("Historical Archive compensation read-back found an imported identity still present");
  expect(html).toContain("rollbackSnapshotAdditions(historicalRestoreStats.addedRows)");
  expect(html).toContain("state.trackingRestoreIntegrityBlocked=true");
  expect(html).toContain("Backup restore is PARTIAL and recovery is BLOCKED");
 });
 it("records exact inserted archive identities for safe compensation",()=>{
  const start=appScript.indexOf("async function mergeSnapshot(snapshot)");
  const end=appScript.indexOf("async function rollbackSnapshotAdditions",start);
  const body=appScript.slice(start,end);
  expect(body).toContain("addedRows:[]");
  expect(body).toContain("stats.addedRows.push({store:item.name,key:primaryKey(item.name,item.row),row:JSON.parse(JSON.stringify(item.row))})");
  expect(body).toContain("rollbackSnapshotAdditions");
 });
 it("persists a restore guard before the IndexedDB merge and clears it only after verified completion",()=>{
  const begin=appScript.indexOf("function beginTrackingRestoreGuard()");
  const merge=appScript.indexOf("historicalRestoreStats=await historicalArchive.mergeSnapshot");
  const success=appScript.indexOf("clearTrackingRestoreBlockAfterVerifiedRecovery()",merge);
  expect(begin).toBeGreaterThanOrEqual(0);
  expect(merge).toBeGreaterThan(begin);
  expect(success).toBeGreaterThan(merge);
  expect(appScript.slice(begin,merge)).toContain("localStorage.setItem(RESTORE_BLOCK_STORAGE_KEY,marker)");
  expect(appScript.slice(begin,merge)).toContain("restore guard read-back mismatch");
 });
 it("does not clear the restore guard when archive compensation is reported blocked",()=>{
  const start=appScript.indexOf("}catch(restoreError){",appScript.indexOf("historicalRestoreStats=await historicalArchive.mergeSnapshot"));
  const end=appScript.indexOf("let cursorStatus;",start);
  const body=appScript.slice(start,end);
  expect(body).toContain("Recovery is blocked");
  expect(body).toContain("rollback could not be fully verified");
  expect(body).toContain("live tracking has been blocked");
  expect(body).toContain("blockTrackingAfterRestoreFailure(failureText)");
  expect(body).toContain("clearTrackingRestoreBlockAfterVerifiedRecovery()");
 });
 it("does not clear the restore guard when guard persistence itself fails",()=>{
  const start=appScript.indexOf("async function importHistoryBackup");
  const end=appScript.indexOf("function formatDuration",start);
  const body=appScript.slice(start,end);
  expect(body).toContain("restoreGuardStarted=false");
  expect(body).toContain("beginTrackingRestoreGuard();restoreGuardStarted=true;");
  expect(body).toContain("if(restoreGuardStarted&&state.trackingRestoreIntegrityBlocked");
 });
 it("clears the restore guard only after all restore work and lease release succeed",()=>{
  const start=appScript.indexOf("async function importHistoryBackup");
  const end=appScript.indexOf("function formatDuration",start);
  const body=appScript.slice(start,end);
  const verified=body.indexOf("restoreOperationVerified=true;");
  const release=body.indexOf("await releaseTrackingLock(restoreLockSessionId)");
  const clear=body.indexOf("restoreOperationVerified&&state.trackingRestoreIntegrityBlocked&&!clearTrackingRestoreBlockAfterVerifiedRecovery()");
  expect(verified).toBeGreaterThanOrEqual(0);
  expect(release).toBeGreaterThan(verified);
  expect(clear).toBeGreaterThan(release);
  const finalClear=body.lastIndexOf("clearTrackingRestoreBlockAfterVerifiedRecovery()");
  expect(finalClear).toBeGreaterThan(release);
  expect(body.indexOf("clearTrackingRestoreBlockAfterVerifiedRecovery()",body.indexOf("historicalRestoreStats=await historicalArchive.mergeSnapshot"))).toBeLessThan(release);
 });
 it("checks protected Main Admin authorization through the backend and shows explicit outcomes",()=>{
  const start=appScript.indexOf("async function checkPlaylistAdminPermission()");
  const end=appScript.indexOf("\nasync function playlistApiMutation",start);
  const body=appScript.slice(start,end);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(body).toContain("fetch(API_ORIGIN+'/admin/status'");
  expect(body).toContain("credentials:'include'");
  expect(body).toContain("response.status===200&&data.authorized===true&&data.role==='main_admin'");
  expect(body).toContain("Authorized — Main Admin");
  expect(body).toContain("response.status===403");
  expect(body).toContain("Restricted — Main Admin permission required");
  expect(body).toContain("response.status===401");
  expect(body).toContain("status.textContent=");
  expect(appScript).toContain("checkPlaylistAdminPermission();return");
  expect(appScript).not.toContain("if(permission){requestPlaylistPermissions();return}");
 });
 it("updates permission feedback in place without rerendering or collapsing the curator manager",()=>{
  const start=appScript.indexOf("async function checkPlaylistAdminPermission()");
  const end=appScript.indexOf("\nasync function playlistApiMutation",start);
  const body=appScript.slice(start,end);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(body).toContain("const status=$('rotationManagerStatus')");
  expect(body).toContain("status.textContent=");
  expect(body).toContain("button.disabled=true");
  expect(body).not.toContain("render()");
  expect(body).toContain("fetch(API_ORIGIN+'/admin/status'");
 });
 it("retains local archive and tracking stores during normal session checks",()=>{
  expect(html).toContain("sst_recent_archive");
  expect(html).toContain("sst_tracker_sessions");
  expect(html).toContain("sst_tracker_cursor");
 });
});
