"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  libraryChanged,
  noteMagnetReady,
  getLibraryRevision,
  onLibraryChanged
} = require("../src/services/library");
const rooms = require("../src/services/rooms");

describe("library change notifications", () => {
  it("notifies listeners with incremented revision on libraryChanged and noteMagnetReady", async () => {
    const seen = [];
    const unsubscribe = onLibraryChanged(rev => seen.push(rev));
    try {
      const startRev = getLibraryRevision();
      libraryChanged();
      const afterChanged = getLibraryRevision();
      assert.ok(afterChanged > startRev);

      await new Promise(resolve => setTimeout(resolve, 400));
      assert.deepEqual(seen, [afterChanged]);

      noteMagnetReady(987654321);
      const afterReady = getLibraryRevision();
      assert.ok(afterReady > afterChanged);

      await new Promise(resolve => setTimeout(resolve, 400));
      assert.deepEqual(seen, [afterChanged, afterReady]);
    } finally {
      unsubscribe();
    }
  });

  it("coalesces rapid libraryChanged calls into a single notification", async () => {
    const seen = [];
    const unsubscribe = onLibraryChanged(rev => seen.push(rev));
    try {
      libraryChanged();
      libraryChanged({ metadataOnly: true });
      libraryChanged();
      const finalRev = getLibraryRevision();

      await new Promise(resolve => setTimeout(resolve, 400));
      assert.deepEqual(seen, [finalRev]);
    } finally {
      unsubscribe();
    }
  });
});

describe("room variant_change without initial variants array", () => {
  it("appends a new variant even when room.file.variants was omitted", () => {
    const host = { id: "u1", name: "Host", avatar: "" };
    const room = rooms.createRoom(host, { key: "100|movie.mkv", name: "Movie" }, "all", "dev-1");
    rooms.joinRoom(room.id, host, "dev-1");
    try {
      const res = rooms.handleRoomAction(room.id, host, {
        type: "variant_change",
        client_id: "dev-1",
        variant_key: "200|movie_1080p.mkv",
        variant: { key: "200|movie_1080p.mkv", label: "1080p", quality: "1080p", bitrate: 8.5, score: 80 }
      });
      assert.equal(res.ok, true);
      assert.equal(res.room.file.variants.length, 1);
      assert.equal(res.room.file.variants[0].key, "200|movie_1080p.mkv");
    } finally {
      rooms.leaveRoom(room.id, "dev-1", true);
    }
  });

  it("appends variant metadata when variant_key matches room.file.key and deduplicates repeats", () => {
    const host = { id: "u1", name: "Host", avatar: "" };
    const room = rooms.createRoom(host, { key: "100|movie.mkv", name: "Movie" }, "all", "dev-1");
    rooms.joinRoom(room.id, host, "dev-1");
    try {
      const payload = {
        type: "variant_change",
        client_id: "dev-1",
        variant_key: "100|movie.mkv",
        variant: { key: "100|movie.mkv", label: "4K", quality: "2160p", bitrate: 24, score: 120 }
      };
      const first = rooms.handleRoomAction(room.id, host, payload);
      assert.equal(first.ok, true);
      assert.equal(first.room.file.variants.length, 1);
      assert.equal(first.room.file.variants[0].key, "100|movie.mkv");

      const second = rooms.handleRoomAction(room.id, host, payload);
      assert.equal(second.ok, true);
      assert.equal(second.room.file.variants.length, 1);
    } finally {
      rooms.leaveRoom(room.id, "dev-1", true);
    }
  });
});
