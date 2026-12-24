import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env, exports } from "cloudflare:workers";

const ORIGIN="https://tracker.example.test";
const encoder=new TextEncoder();
function b64url(bytes){let raw="";for(const b of bytes)raw+=String.fromCharCode(b);return btoa(raw).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");}
async function hash(value){return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(value))));}
async function encrypt(value,aad){
 const raw=Uint8Array.from(atob(env.TOKEN_ENCRYPTION_KEY),c=>c.charCodeAt(0));
 const key=await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["encrypt"]);
 const nonce=crypto.getRandomValues(new Uint8Array(12));
 const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:encoder.encode(aad)},key,encoder.encode(value));
 return {ciphertext:b64url(new Uint8Array(ciphertext)),nonce:b64url(nonce)};
}
async function seed({expiresIn=3600,accessToken="proxy-access-token",refreshToken="proxy-refresh-token",returnDetails=false}={}){
 const userId="proxy-user-"+crypto.randomUUID(),spotifyId="proxy-spotify-"+crypto.randomUUID();
 const connectionId=crypto.randomUUID(),session="proxy-session-"+crypto.randomUUID(),now=Math.floor(Date.now()/1000);
 const access=await encrypt(accessToken,"spotify:"+spotifyId+":"+connectionId+":access");
 const refresh=await encrypt(refreshToken,"spotify:"+spotifyId+":"+connectionId+":refresh");
 await env.DB.prepare("INSERT INTO users(user_id,spotify_user_id,spotify_display_name) VALUES(?,?,?)").bind(userId,spotifyId,"Proxy Test").run();
 await env.DB.prepare("INSERT INTO spotify_connections(connection_id,user_id,spotify_user_id,access_token_ciphertext,access_token_nonce,refresh_token_ciphertext,refresh_token_nonce,encryption_key_version,scopes,access_expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
 .bind(connectionId,userId,spotifyId,access.ciphertext,access.nonce,refresh.ciphertext,refresh.nonce,"test-v1","user-read-private playlist-modify-private",now+expiresIn,now).run();
 await env.DB.prepare("INSERT INTO sessions(session_id,session_token_hash,user_id,connection_generation,expires_at,created_at,last_seen_at) SELECT ?,?,?,generation,?,?,? FROM spotify_connections WHERE user_id=?")
 .bind(crypto.randomUUID(),await hash(session),userId,now+3600,now,now,userId).run();
 return returnDetails?{session,userId,spotifyId,connectionId}:session;
}
function call(path,{method="GET",token,headers={ },body}={}){
 const h=new Headers({Origin:ORIGIN,...headers});if(token)h.set("Cookie","__Host-st_session="+token);
 return exports.default.fetch(new Request("https://worker.test"+path,{method,headers:h,body}),env);
}
describe("Spotify API proxy integration",()=>{
 beforeEach(()=>vi.spyOn(console,"log").mockImplementation(()=>{}));
 afterEach(()=>vi.restoreAllMocks());
 let token;
 beforeAll(async()=>{token=await seed()});
 it("rejects playlist mutations from unapproved origins before contacting Spotify",async()=>{
  const response=await call("/spotify/playlists/abc123/items",{method:"POST",token,headers:{"Origin":"https://attacker.example","Content-Type":"application/json"},body:JSON.stringify({uris:["spotify:track:abc"]})});
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({error:"Origin is not allowed"});
 });
 it("enforces credentialed CORS preflight for the configured frontend origin",async()=>{
  const allowed=await exports.default.fetch(new Request("https://worker.test/spotify/me",{method:"OPTIONS",headers:{Origin:ORIGIN,"Access-Control-Request-Method":"GET","Access-Control-Request-Headers":"content-type"}}),env);
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
  expect(allowed.headers.get("access-control-allow-methods")).toContain("DELETE");
  expect(allowed.headers.get("access-control-allow-headers")).toBe("content-type");
  const denied=await exports.default.fetch(new Request("https://worker.test/spotify/me",{method:"OPTIONS",headers:{Origin:"https://attacker.example","Access-Control-Request-Method":"GET"}}),env);
  expect(denied.status).toBe(403);
  expect(denied.headers.get("access-control-allow-origin")).toBeNull();
 });
 it("forwards an authenticated GET with the decrypted server-side token",async()=>{
  const spy=vi.fn(async(url,options)=>{expect(String(url)).toBe("https://api.spotify.com/v1/me");expect(options.headers.Authorization).toBe("Bearer proxy-access-token");return Response.json({id:"spotify-proxy-ok"})});
  vi.stubGlobal("fetch",spy);
  try{const r=await call("/spotify/me",{token});expect(r.status).toBe(200);expect(await r.json()).toEqual({id:"spotify-proxy-ok"});expect(r.headers.get("cache-control")).toBe("no-store");}finally{vi.unstubAllGlobals()}
 });
 it("forwards playlist writes and preserves Spotify 204 responses",async()=>{
  const spy=vi.fn(async(url,options)=>{expect(String(url)).toBe("https://api.spotify.com/v1/playlists/abc123/items");expect(options.method).toBe("DELETE");expect(options.headers.Authorization).toBe("Bearer proxy-access-token");return new Response(null,{status:204,headers:{"Retry-After":"3"}})});
  vi.stubGlobal("fetch",spy);
  try{const r=await call("/spotify/playlists/abc123/items",{method:"DELETE",token,headers:{"Content-Type":"application/json"},body:JSON.stringify({items:[{uri:"spotify:track:abc"}]})});expect(r.status).toBe(204);expect(r.headers.get("retry-after")).toBe("3");expect(r.headers.get("access-control-expose-headers")).toContain("retry-after");expect(await r.text()).toBe("");}finally{vi.unstubAllGlobals()}
 });
 it("allows the frontend playlist detail and track-list read routes",async()=>{
  const spy=vi.fn(async(url,options)=>{
   const target=new URL(String(url));
   expect(target.origin).toBe("https://api.spotify.com");
   expect(options.method).toBe("GET");
   return Response.json({items:[],id:"abc123"});
  });
  vi.stubGlobal("fetch",spy);
  try{
   const detail=await call("/spotify/playlists/abc123?fields=id%2Csnapshot_id",{token});
   const tracks=await call("/spotify/playlists/abc123/items?limit=100&offset=0&additional_types=track%2Cepisode",{token});
   expect(detail.status).toBe(200);
   expect(tracks.status).toBe(200);
   expect(spy).toHaveBeenCalledTimes(2);
  }finally{vi.unstubAllGlobals()}
 });
 it("forwards the frontend playlist add and reorder methods",async()=>{
  const requests=[];
  const spy=vi.fn(async(url,options)=>{
   requests.push({url:String(url),method:options.method,body:options.body?JSON.parse(new TextDecoder().decode(options.body)):null});
   return Response.json({snapshot_id:"next-snapshot"});
  });
  vi.stubGlobal("fetch",spy);
  try{
   const add=await call("/spotify/playlists/abc123/items",{method:"POST",token,headers:{"Content-Type":"application/json"},body:JSON.stringify({uris:["spotify:track:abc"]})});
   const reorder=await call("/spotify/playlists/abc123/items",{method:"PUT",token,headers:{"Content-Type":"application/json"},body:JSON.stringify({range_start:2,insert_before:0,range_length:1,snapshot_id:"before"})});
   expect(add.status).toBe(200);
   expect(reorder.status).toBe(200);
   expect(requests.map(x=>x.method)).toEqual(["POST","PUT"]);
   expect(requests.every(x=>x.url==="https://api.spotify.com/v1/playlists/abc123/items")).toBe(true);
   expect(requests[0].body.uris).toEqual(["spotify:track:abc"]);
   expect(requests[1].body.snapshot_id).toBe("before");
  }finally{vi.unstubAllGlobals()}
 });
 it("rejects malformed Follow Manager requests, traversal, methods and caller Authorization",async()=>{
  expect((await call("/spotify/me/following",{token})).status).toBe(400);
  expect((await call("/spotify/me/following?type=artist",{token})).status).toBe(403);
  expect((await call("/spotify/me%2fplaylists",{token})).status).toBe(400);
  expect((await call("/spotify/playlists/abc123/items",{method:"PATCH",token})).status).toBe(404);
  expect((await call("/spotify/me",{token,headers:{Authorization:"Bearer attacker"}})).status).toBe(400);
 });

 it("coalesces concurrent expired-token refreshes and reuses the persisted rotated token",async()=>{
  const expiredToken=await seed({expiresIn:-60});
  let refreshCalls=0,apiCalls=0;
  const spy=vi.fn(async(url,options)=>{
   const target=String(url);
   if(target==="https://accounts.spotify.com/api/token"){
    refreshCalls++;
    await new Promise(resolve=>setTimeout(resolve,60));
    return Response.json({access_token:"proxy-refreshed-access",refresh_token:"proxy-rotated-refresh",expires_in:3600,token_type:"Bearer"});
   }
   if(target==="https://api.spotify.com/v1/me"){
    apiCalls++;
    expect(options.headers.Authorization).toBe("Bearer proxy-refreshed-access");
    return Response.json({id:"spotify-refreshed-ok"});
   }
   throw new Error("Unexpected upstream URL: "+target);
  });
  vi.stubGlobal("fetch",spy);
  try{
   const responses=await Promise.all([
    call("/spotify/me",{token:expiredToken}),
    call("/spotify/me",{token:expiredToken})
   ]);
   expect(responses.map(r=>r.status)).toEqual([200,200]);
   expect(refreshCalls).toBe(1);
   expect(apiCalls).toBe(2);
  }finally{vi.unstubAllGlobals()}
 });
 it("coalesces concurrent Spotify 401 recoveries without rotating the refresh token twice",async()=>{
  const activeToken=await seed({expiresIn:3600});
  let refreshCalls=0,apiCalls=0,initial401Count=0,releaseInitial;
  const initialBarrier=new Promise(resolve=>{releaseInitial=resolve});
  const spy=vi.fn(async(url,options)=>{
   const target=String(url);
   if(target==="https://api.spotify.com/v1/me"){
    apiCalls++;
    const auth=options.headers.Authorization;
    if(auth==="Bearer proxy-access-token"){
     initial401Count++;
     if(initial401Count===2)releaseInitial();
     await initialBarrier;
     return new Response("{}",{status:401});
    }
    expect(auth).toBe("Bearer proxy-refreshed-access");
    return Response.json({id:"spotify-refreshed-ok"});
   }
   if(target==="https://accounts.spotify.com/api/token"){
    refreshCalls++;
    await new Promise(resolve=>setTimeout(resolve,60));
    return Response.json({access_token:"proxy-refreshed-access",refresh_token:"proxy-rotated-refresh",expires_in:3600});
   }
   throw new Error("Unexpected upstream URL: "+target);
  });
  vi.stubGlobal("fetch",spy);
  try{
   const responses=await Promise.all([
    call("/spotify/me",{token:activeToken}),
    call("/spotify/me",{token:activeToken})
   ]);
   expect(responses.map(r=>r.status)).toEqual([200,200]);
   expect(refreshCalls).toBe(1);
   expect(apiCalls).toBe(4);
  }finally{vi.unstubAllGlobals()}
 });
 it("logout revokes only the current browser session",async()=>{
  const session=await seed();
  const logout=await call("/auth/logout",{method:"POST",token:session});
  expect(logout.status).toBe(200);
  expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
  expect((await call("/auth/me",{token:session})).status).toBe(401);
  expect((await call("/spotify/me",{token:session})).status).toBe(401);
 });
 it("rejects an old session after the Spotify connection generation changes",async()=>{
  const account=await seed({returnDetails:true});
  await env.DB.prepare("UPDATE spotify_connections SET generation=generation+1 WHERE user_id=? AND connection_id=?").bind(account.userId,account.connectionId).run();
  expect((await call("/auth/me",{token:account.session})).status).toBe(401);
  expect((await call("/spotify/me",{token:account.session})).status).toBe(401);
 });
 it("isolates Spotify access tokens between two authenticated accounts",async()=>{
  const first=await seed({accessToken:"account-one-access"});
  const second=await seed({accessToken:"account-two-access"});
  const seen=[];
  const spy=vi.fn(async(url,options)=>{
   seen.push(options.headers.Authorization);
   return Response.json({id:"isolated"});
  });
  vi.stubGlobal("fetch",spy);
  try{
   const [a,b]=await Promise.all([
    call("/spotify/me",{token:first}),
    call("/spotify/me",{token:second})
   ]);
   expect(a.status).toBe(200);
   expect(b.status).toBe(200);
   expect(seen.sort()).toEqual(["Bearer account-one-access","Bearer account-two-access"].sort());
  }finally{vi.unstubAllGlobals()}
 });
 it("releases the refresh lease after a temporary Spotify token-endpoint failure",async()=>{
  const account=await seed({expiresIn:-60,returnDetails:true});
  const lines=[];
  vi.spyOn(console,"log").mockImplementation(value=>lines.push(String(value)));
  const before=await env.DB.prepare("SELECT refresh_token_ciphertext,refresh_token_nonce FROM spotify_connections WHERE user_id=?").bind(account.userId).first();
  vi.stubGlobal("fetch",vi.fn(async url=>{
   if(String(url)==="https://accounts.spotify.com/api/token")return new Response("temporarily unavailable",{status:503});
   throw new Error("Spotify API should not be called after refresh failure");
  }));
  try{
   const response=await call("/spotify/me",{token:account.session});
   expect(response.status).toBe(503);
   const after=await env.DB.prepare("SELECT refresh_token_ciphertext,refresh_token_nonce,refresh_lease_until,refresh_lease_token,disconnected_at FROM spotify_connections WHERE user_id=?").bind(account.userId).first();
   expect(after.refresh_token_ciphertext).toBe(before.refresh_token_ciphertext);
   expect(after.refresh_token_nonce).toBe(before.refresh_token_nonce);
   expect(after.refresh_lease_until).toBeNull();
   expect(after.refresh_lease_token).toBeNull();
   expect(after.disconnected_at).toBeNull();
   const events=lines.map(line=>JSON.parse(line)).filter(event=>event.event==="spotify_refresh");
   expect(events).toHaveLength(1);
   expect(events[0]).toMatchObject({event:"spotify_refresh",outcome:"failure",status:503,reason_code:"upstream_failure",duration_ms:expect.any(Number)});
   expect(lines.join("\\n")).not.toMatch(/proxy-refresh-token|proxy-user|proxy-spotify|ciphertext|nonce|Authorization/i);
  }finally{vi.unstubAllGlobals();vi.restoreAllMocks()}
 });
 it("recovers on a later request after a temporary refresh failure",async()=>{
  const account=await seed({expiresIn:-60,returnDetails:true});
  let refreshCalls=0;
  const spy=vi.fn(async(url,options)=>{
   const target=String(url);
   if(target==="https://accounts.spotify.com/api/token"){
    refreshCalls++;
    if(refreshCalls===1)return new Response("temporarily unavailable",{status:503});
    return Response.json({access_token:"proxy-recovered-access",refresh_token:"proxy-recovered-refresh",expires_in:3600,scope:"user-read-private"});
   }
   if(target==="https://api.spotify.com/v1/me"){
    expect(options.headers.Authorization).toBe("Bearer proxy-recovered-access");
    return Response.json({id:"spotify-recovered-after-refresh-failure"});
   }
   throw new Error("Unexpected upstream URL: "+target);
  });
  vi.stubGlobal("fetch",spy);
  try{
   const failed=await call("/spotify/me",{token:account.session});
   expect(failed.status).toBe(503);
   expect((await call("/auth/me",{token:account.session})).status).toBe(200);
   const recovered=await call("/spotify/me",{token:account.session});
   expect(recovered.status).toBe(200);
   expect(await recovered.json()).toEqual({id:"spotify-recovered-after-refresh-failure"});
   expect(refreshCalls).toBe(2);
   expect((await call("/auth/me",{token:account.session})).status).toBe(200);
   const state=await env.DB.prepare("SELECT refresh_lease_until,refresh_lease_token,disconnected_at,access_expires_at FROM spotify_connections WHERE user_id=?").bind(account.userId).first();
   expect(state.refresh_lease_until).toBeNull();
   expect(state.refresh_lease_token).toBeNull();
   expect(state.disconnected_at).toBeNull();
   expect(state.access_expires_at).toBeGreaterThan(Math.floor(Date.now()/1000));
  }finally{vi.unstubAllGlobals()}
 });
 it("does not revoke a newly reconnected session when an old refresh returns invalid_grant",async()=>{
  const account=await seed({expiresIn:-60,returnDetails:true});
  let releaseRefresh;
  const refreshPending=new Promise(resolve=>{releaseRefresh=resolve});
  let refreshStarted;
  const started=new Promise(resolve=>{refreshStarted=resolve});
  vi.stubGlobal("fetch",vi.fn(async url=>{
   if(String(url)==="https://accounts.spotify.com/api/token"){
    refreshStarted();
    await refreshPending;
    return Response.json({error:"invalid_grant"},{status:400});
   }
   throw new Error("Spotify API should not be called after invalid_grant");
  }));
  try{
   const pending=call("/spotify/me",{token:account.session});
   await started;
   const now=Math.floor(Date.now()/1000);
   const newConnectionId=crypto.randomUUID();
   const access=await encrypt("new-connection-access","spotify:"+account.spotifyId+":"+newConnectionId+":access");
   const refresh=await encrypt("new-connection-refresh","spotify:"+account.spotifyId+":"+newConnectionId+":refresh");
   await env.DB.prepare("UPDATE spotify_connections SET connection_id=?,generation=generation+1,access_token_ciphertext=?,access_token_nonce=?,refresh_token_ciphertext=?,refresh_token_nonce=?,access_expires_at=?,refresh_lease_until=NULL,refresh_lease_token=NULL,updated_at=? WHERE user_id=?")
    .bind(newConnectionId,access.ciphertext,access.nonce,refresh.ciphertext,refresh.nonce,now+3600,now,account.userId).run();
   const newSession="reconnected-session-"+crypto.randomUUID();
   await env.DB.prepare("INSERT INTO sessions(session_id,session_token_hash,user_id,connection_generation,expires_at,created_at,last_seen_at) SELECT ?,?,?,generation,?,?,? FROM spotify_connections WHERE user_id=?")
    .bind(crypto.randomUUID(),await hash(newSession),account.userId,now+3600,now,now,account.userId).run();
   releaseRefresh();
   const response=await pending;
   expect(response.status).toBe(401);
   const connection=await env.DB.prepare("SELECT connection_id,generation,disconnected_at FROM spotify_connections WHERE user_id=?").bind(account.userId).first();
   expect(connection).toMatchObject({connection_id:newConnectionId,generation:2,disconnected_at:null});
   const sessions=await env.DB.prepare("SELECT revoked_at FROM sessions WHERE user_id=? AND connection_generation=2").bind(account.userId).all();
   expect(sessions.results).toHaveLength(1);
   expect(sessions.results[0].revoked_at).toBeNull();
   expect((await call("/auth/me",{token:newSession})).status).toBe(200);
  }finally{
   releaseRefresh?.();
   vi.unstubAllGlobals();
  }
 });
 it("revokes sessions and marks the connection disconnected after invalid_grant",async()=>{
  const account=await seed({expiresIn:-60,returnDetails:true});
  vi.stubGlobal("fetch",vi.fn(async url=>{
   if(String(url)==="https://accounts.spotify.com/api/token")return Response.json({error:"invalid_grant"},{status:400});
   throw new Error("Spotify API should not be called after invalid_grant");
  }));
  try{
   const response=await call("/spotify/me",{token:account.session});
   expect(response.status).toBe(401);
   expect((await call("/auth/me",{token:account.session})).status).toBe(401);
   const state=await env.DB.prepare("SELECT disconnected_at,refresh_lease_until,refresh_lease_token FROM spotify_connections WHERE user_id=?").bind(account.userId).first();
   expect(state.disconnected_at).not.toBeNull();
   expect(state.refresh_lease_until).toBeNull();
   expect(state.refresh_lease_token).toBeNull();
  }finally{vi.unstubAllGlobals()}
 });
 it("rejects unauthenticated proxy access",async()=>{
  expect((await call("/spotify/me")).status).toBe(401);
 });
 it("rejects invalid content type and oversized declared write body",async()=>{
  expect((await call("/spotify/playlists/abc123/items",{method:"POST",token,body:"{}",headers:{"Content-Type":"text/plain"}})).status).toBe(415);
  expect((await call("/spotify/playlists/abc123/items",{method:"POST",token,body:"{}",headers:{"Content-Type":"application/json","Content-Length":"2000000"}})).status).toBe(413);
 });
});
