import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { indexedDB, IDBObjectStore } from "fake-indexeddb";

const html = readFileSync("../../Spotify_StreamTracker_R14.97.09_Frontend_Session_Migration_candidate.html", "utf8");
const archiveStart = html.lastIndexOf("(function(root){", html.indexOf("async function mergeSnapshot(snapshot)"));
const archiveEndMarker = "})(typeof globalThis!=='undefined'?globalThis:this);";
const archiveEnd = html.indexOf(archiveEndMarker, archiveStart);
if (archiveStart < 0 || archiveEnd < 0) throw new Error("Historical Archive module boundaries were not found.");
const archiveSource = html.slice(archiveStart, archiveEnd + archiveEndMarker.length);

let archive;
let context;

function makeSnapshot(suffix = "a") {
  const playedAt = "2026-12-21T10:00:00.000Z";
  return {
    schema_version: 1,
    stores: {
      plays: [{
        record_id: playedAt + "|track-" + suffix,
        played_at: playedAt,
        track: { id: "track-" + suffix, name: "Archive test track" },
        context: null,
        source: "test",
        first_seen_at: null,
        last_verified_at: null,
        archive_status: "test",
        location_id: null,
        qualification_status: "unverified"
      }],
      reconciliation: [{ id: "reconcile-" + suffix, value: "test" }],
      locations: [{ location_id: "location-" + suffix, value: "test" }],
      archive_meta: [{ key: "meta-" + suffix, value: { marker: "test" } }]
    }
  };
}

async function readStore(name) {
  const db = await archive.open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, "readonly");
    const request = tx.objectStore(name).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.onabort = () => reject(tx.error || new Error("Read aborted"));
  });
}

beforeEach(async () => {
  archive = undefined;
  context = { indexedDB, console, setTimeout, clearTimeout, Date, URL, Promise, Map, Set, Object, Array, JSON, Math, Number, String, Error, RegExp };
  context.globalThis = context;
  new Script(archiveSource).runInNewContext(context);
  archive = context.SpotifyStreamTrackerHistoricalArchive;
  await archive.open();
});

afterEach(async () => {
  if (archive) archive.close();
  await new Promise(resolve => {
    const request = indexedDB.deleteDatabase("sst-historical-archive");
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
});

describe("Historical Archive IndexedDB restore behaviour", () => {
  it("merges and verifies rows across all four stores", async () => {
    const snapshot = makeSnapshot("success");
    const result = await archive.mergeSnapshot(snapshot);
    expect(result.added).toBe(4);
    expect(result.verified).toBe(4);
    expect(result.addedRows).toHaveLength(4);
    expect((await archive.exportSnapshot()).counts).toEqual({
      plays: 1, reconciliation: 1, locations: 1, archive_meta: 1
    });
  });

  it("rolls back only the exact newly inserted rows and verifies their absence", async () => {
    const result = await archive.mergeSnapshot(makeSnapshot("rollback"));
    const rollback = await archive.rollbackSnapshotAdditions(result.addedRows);
    expect(rollback).toEqual({ removed: 4, verified: true });
    expect((await archive.exportSnapshot()).counts).toEqual({
      plays: 0, reconciliation: 0, locations: 0, archive_meta: 0
    });
  });

  it("refuses to delete an imported row that changed after insertion", async () => {
    const result = await archive.mergeSnapshot(makeSnapshot("changed"));
    const db = await archive.open();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("plays", "readwrite");
      const store = tx.objectStore("plays");
      const request = store.get(result.addedRows.find(row => row.store === "plays").key);
      request.onsuccess = () => {
        const changed = { ...request.result, source: "changed-after-import" };
        store.put(changed);
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    await expect(archive.rollbackSnapshotAdditions(result.addedRows))
      .rejects.toThrow("No changed record was deleted.");
    const rows = await readStore("plays");
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("changed-after-import");
  });

  it("compensates newly inserted rows when merge read-back fails", async () => {
    const originalGetAll = IDBObjectStore.prototype.getAll;
    let injectFailure = true;
    IDBObjectStore.prototype.getAll = function (...args) {
      if (injectFailure) {
        injectFailure = false;
        throw new Error("Injected archive read-back failure");
      }
      return originalGetAll.apply(this, args);
    };
    try {
      await expect(archive.mergeSnapshot(makeSnapshot("readback")))
        .rejects.toThrow("Injected archive read-back failure");
    } finally {
      IDBObjectStore.prototype.getAll = originalGetAll;
    }
    expect((await archive.exportSnapshot()).counts).toEqual({
      plays: 0, reconciliation: 0, locations: 0, archive_meta: 0
    });
  });

  it("rejects conflicting pre-existing content without changing stored rows", async () => {
    const snapshot = makeSnapshot("conflict");
    await archive.mergeSnapshot(snapshot);
    const conflicting = structuredClone(snapshot);
    conflicting.stores.plays[0].source = "conflicting-content";
    await expect(archive.mergeSnapshot(conflicting))
      .rejects.toThrow("No records from this restore were committed");
    const rows = await readStore("plays");
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("test");
  });
});
