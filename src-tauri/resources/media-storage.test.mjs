import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const context = { location: { origin: "https://web.whatsapp.com" }, setTimeout, clearTimeout, Blob, atob };
runInNewContext(readFileSync(new URL("./media-storage-core.js", import.meta.url), "utf8"), context);
const { filters, scan, cacheSizes, inventory, matches, loadPreview, loadThumbnail, remove, watchNewReferences, refreshEntries } = context.__wrMediaStorageCore;
const date = "2026-11-02";
const cutoff = new Date(`${date}T00:00:00`).getTime() / 1000;
const options = (kinds = ["photo", "voice", "video"], min = "", max = "") =>
  filters(date, new Set(kinds), min, max);

function storage(files) {
  const payloads = new Map(Object.entries(files).map(([key, size]) => [key, new Uint8Array(size)]));
  const deleted = [];
  return {
    deleted,
    has: async key => payloads.has(key),
    get: async key => payloads.get(key),
    del: async key => { deleted.push(key); payloads.delete(key); },
  };
}

function msg(rowId, filehash, type, t = cutoff - 1, rest = {}) {
  return { rowId, filehash, type, t, ...rest };
}

function read(rows) {
  return async ({ minRowId, limit }) => rows.filter(row => row.rowId > minRowId).slice(0, limit);
}

test("validates dates and uses inclusive byte limits with an exclusive local date", async () => {
  assert.equal(filters("2026-02-30", new Set(["photo"]), "", ""), null);
  assert.equal(options([], "", ""), null);
  assert.equal(options(["photo"], 11, 10), null);
  const messages = [
    msg(1, "small", "image"), msg(2, "large", "image"), msg(3, "photo", "image"),
    msg(4, "midnight", "image", cutoff), msg(5, "voice", "ptt"),
    msg(6, "video", "video"), msg(7, "not-cached", "image"),
  ];
  const cache = storage({ small: 9, large: 21, photo: 10, midnight: 15, voice: 15, video: 20 });
  const result = await scan(read(messages), cache, options(["photo", "video"], 10, 20), new AbortController().signal, () => {});
  assert.deepEqual(Array.from(result, row => [row.hash, row.bytes]), [["photo", 10], ["video", 20]]);
  assert.deepEqual(cache.deleted, []);
});

test("paginates through local history, deduplicates files, and protects unmatched references", async () => {
  const fillers = Array.from({ length: 248 }, (_, i) => ({ rowId: i + 3, type: "chat" }));
  const messages = [
    msg(1, "shared", "image"), msg(2, "twice", "ptt", cutoff - 90), ...fillers,
    msg(251, "shared", "image", cutoff + 1), msg(252, "twice", "ptt"),
    msg(253, "temporary", "image", cutoff - 1, { isViewOnce: true }),
    msg(254, "mixed-types", "image"), msg(255, "mixed-types", "document"),
    msg(256, undefined, "video", cutoff - 1, { mediaData: { filehash: "video" } }),
  ];
  const cache = storage({ shared: 10, twice: 20, temporary: 30, "mixed-types": 40, video: 50 });
  const calls = [];
  const result = await scan(input => {
    calls.push(input.minRowId);
    return read(messages)(input);
  }, cache, options(), new AbortController().signal, () => {});
  assert.deepEqual(calls, [0, 250]);
  assert.deepEqual(Array.from(result, row => row.hash), ["twice", "video"]);
  assert.equal(result[0].when, (cutoff - 1) * 1000);
});

test("deletes just selected cache keys, preserves message records, and reports partial failures", async () => {
  const rows = [msg(1, "photo", "image"), msg(2, "voice", "ptt"), msg(3, "video", "video")];
  const before = structuredClone(rows);
  const cache = storage({ photo: 10, voice: 20, video: 30 });
  const all = await scan(read(rows), cache, options(), new AbortController().signal, () => {});
  const picked = new Set(["photo", "video"]);
  const rechecked = await scan(read(rows), cache, options(), new AbortController().signal, () => {}, picked);
  assert.equal(all.length, 3);
  const del = cache.del;
  cache.del = async hash => { if (hash === "video") throw new Error("busy"); await del(hash); };
  const result = await remove(cache, rechecked, () => true);
  assert.deepEqual({ ...result }, { removed: 1, missing: 0, skipped: 0, failed: 1, bytes: 10 });
  assert.deepEqual(cache.deleted, ["photo"]);
  assert.deepEqual(rows, before);
  assert.ok(await cache.has("voice"));
  assert.ok(await cache.has("video"));
  assert.notEqual(await cache.has("photo"), true);
});

test("rejects an invalid cursor, responds to cancellation, and stops removal when locked", async () => {
  const cache = storage({ photo: 10 });
  await assert.rejects(scan(read([msg(1, "photo", "image"), msg(1, "photo", "image")]), cache,
    options(), new AbortController().signal, () => {}), /Invalid message cursor/);
  const controller = new AbortController();
  const pending = scan(() => new Promise(() => {}), cache, options(), controller.signal, () => {});
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await remove(cache, [{ hash: "photo", bytes: 10 }], () => false);
  assert.deepEqual(cache.deleted, []);
});

test("inventory deduplicates cached hashes and protects references outside the current view", async () => {
  const messages = [
    msg(1, "shared", "image", cutoff - 1), msg(2, "shared", "image", cutoff + 1),
    msg(3, "mixed", "image"), msg(4, "mixed", "document"),
    msg(5, "private", "image"), msg(6, "private", "image", cutoff - 1, { isViewOnce: true }),
    msg(7, "single", "video", cutoff - 1, { id: { _serialized: "false_123@c.us_ABC", remote: { _serialized: "456@c.us" } } }),
  ];
  const cache = storage({ shared: 10, mixed: 20, private: 30, single: 40 });
  const progress = [], streamed = [];
  const entries = await inventory(read(messages), cache, new AbortController().signal,
    { onProgress: n => progress.push(n), onEntry: e => streamed.push(e.hash), chatName: () => "Chat" });
  assert.deepEqual(progress, [7]);
  assert.equal(new Set(streamed).size, 3);
  assert.equal(entries.some(e => e.hash === "private"), false);
  const byHash = Object.fromEntries(entries.map(e => [e.hash, e]));
  assert.equal(matches(byHash.shared, options()), false);
  assert.equal(matches(byHash.mixed, options()), false);
  assert.equal(matches(byHash.single, options()), true);
  assert.equal(byHash.single.messageId, "false_123@c.us_ABC");
  assert.equal(byHash.single.chatId, "123@c.us");
  assert.equal(byHash.single.chatName, "Chat");
  assert.equal(matches(byHash.single, filters("", new Set(["video"]), 40, 40)), true);
  assert.equal(matches(byHash.single, filters("", new Set(["video"]), 41, "")), false);
  assert.deepEqual(cache.deleted, []);
});

test("reads the size index in one readonly transaction and opens no attachment during inventory", async () => {
  const open = {}, query = {};
  const signal = new AbortController().signal;
  let closed = false;
  const indexedDB = {
    open(name) {
      assert.equal(name, "lru-media-storage-idb");
      queueMicrotask(() => {
        open.result = {
          close() { closed = true; },
          transaction(name, mode) {
            assert.equal(name, "lru-media-meta-info");
            assert.equal(mode, "readonly");
            return {
              objectStore: () => ({
                keyPath: "id",
                getAll() {
                  queueMicrotask(() => {
                    query.result = [{ id: "cached", size: 15 }, { id: "unknown", size: null }];
                    query.onsuccess();
                  });
                  return query;
                },
              }),
            };
          },
        };
        open.onsuccess();
      });
      return open;
    },
  };
  const sizes = await cacheSizes(indexedDB, signal);
  assert.equal(closed, true);
  const entries = await inventory(read([
    msg(1, "cached", "image", cutoff - 1, { size: 6 }),
    msg(2, "uncached", "image", cutoff - 1, { size: 20 }),
    msg(3, "unknown", "video"),
  ]), {}, signal, { sizes, deferSizes: true });
  assert.deepEqual(Array.from(entries, entry => [entry.hash, entry.bytes]), [["cached", 15], ["unknown", null]]);
  assert.equal(matches(entries[0], options(["photo"], 15, 15)), true);
});

test("falling back without a size index never reads attachment bodies while opening the gallery", async () => {
  const entries = await inventory(read([
    msg(1, "known", "image", cutoff - 1, { size: 15 }),
    msg(2, "unknown", "video"),
  ]), { has: async () => true }, new AbortController().signal, { deferSizes: true });
  assert.deepEqual(Array.from(entries, entry => [entry.hash, entry.bytes]), [["known", 15], ["unknown", null]]);
  assert.equal(matches(entries[1], options(["video"])), true);
  assert.equal(matches(entries[1], options(["video"], "", 100)), false);
});

test("automatic thumbnails skip large and unknown sizes and never read voice messages", async () => {
  const signal = new AbortController().signal;
  assert.equal(await loadThumbnail({}, { kind: "photo", bytes: null }, signal), null);
  assert.equal(await loadThumbnail({}, { kind: "video", bytes: 16_000_001 }, signal), null);
  assert.equal(await loadThumbnail({}, { kind: "voice", bytes: 15 }, signal), null);
});

test("cancelling a stalled image decode releases the queue and closes its late bitmap", async () => {
  const controller = new AbortController();
  let finish, started;
  const decoding = new Promise(resolve => { started = resolve; });
  const previous = context.createImageBitmap;
  context.createImageBitmap = () => { started(); return new Promise(resolve => { finish = resolve; }); };
  try {
    const cache = { get: async () => new Uint8Array([0xff, 0xd8, 0xff, 0]) };
    const result = loadThumbnail(cache, { hash: "photo", kind: "photo", bytes: 4 }, controller.signal);
    await decoding;
    controller.abort();
    await assert.rejects(result, { name: "AbortError" });
    let closed = 0;
    finish({ close() { closed++; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, 1, "a late decoded bitmap must be released");
  } finally {
    context.createImageBitmap = previous;
  }
});

test("a cancelled image decode still occupies its slot until the browser settles it", async () => {
  const first = new AbortController(), second = new AbortController();
  const finish = [];
  const previous = context.createImageBitmap;
  context.createImageBitmap = () => new Promise(resolve => finish.push(resolve));
  const cache = { get: async () => new Uint8Array([0xff, 0xd8, 0xff, 0]) };
  const entry = { hash: "photo", kind: "photo", bytes: 4 };
  try {
    const one = loadThumbnail(cache, entry, first.signal);
    while (!finish.length) await new Promise(resolve => setImmediate(resolve));
    first.abort();
    await assert.rejects(one, { name: "AbortError" });
    const two = loadThumbnail(cache, entry, second.signal);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finish.length, 1, "cancelled browser work cannot accumulate");
    finish[0]({ close() {} });
    while (finish.length < 2) await new Promise(resolve => setImmediate(resolve));
    second.abort();
    await assert.rejects(two, { name: "AbortError" });
    finish[1]({ close() {} });
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    context.createImageBitmap = previous;
  }
});

test("preview reads only the local cache, rejects unknown or mismatched media and handles missing data", async () => {
  const values = new Map([
    ["photo", new Uint8Array([0xff, 0xd8, 0xff, 0, 1])],
    ["audio", new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0])],
    ["unknown", new Uint8Array([1, 2, 3, 4])],
  ]);
  const keys = [];
  const cache = { get: async hash => { keys.push(hash); return values.get(hash); } };
  const signal = new AbortController().signal;
  assert.equal((await loadPreview(cache, { hash: "photo", kind: "photo" }, signal)).type, "image/jpeg");
  assert.equal((await loadPreview(cache, { hash: "audio", kind: "voice" }, signal)).type, "audio/ogg");
  assert.equal(await loadPreview(cache, { hash: "audio", kind: "photo" }, signal), null);
  assert.equal(await loadPreview(cache, { hash: "unknown", kind: "photo" }, signal), null);
  assert.equal(await loadPreview(cache, { hash: "missing", kind: "video" }, signal), null);
  assert.deepEqual(keys, ["photo", "audio", "audio", "unknown", "missing"]);
});

test("cancelling a preview waits to start another attachment read until the real cache read settles", async () => {
  const first = new AbortController(), second = new AbortController();
  const requested = [];
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0]);
  const cache = { get: hash => { requested.push(hash); return hash === "first" ? pending : jpeg; } };
  const cancelled = loadPreview(cache, { hash: "first", kind: "photo" }, first.signal);
  await Promise.resolve();
  first.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  const next = loadPreview(cache, { hash: "second", kind: "photo" }, second.signal);
  try {
    await Promise.resolve();
    assert.deepEqual(requested, ["first"]);
  } finally {
    finish(jpeg);
    await next;
  }
  assert.deepEqual(requested, ["first", "second"]);
});

test("a full preview can reuse an in-flight read for the same attachment", async () => {
  const first = new AbortController(), second = new AbortController();
  let reads = 0, finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const cache = { get: () => { reads++; return pending; } };
  const entry = { hash: "photo", kind: "photo" };
  const cancelled = loadPreview(cache, entry, first.signal);
  await Promise.resolve();
  first.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  const next = loadPreview(cache, entry, second.signal);
  finish(new Uint8Array([0xff, 0xd8, 0xff, 0]));
  assert.equal((await next).type, "image/jpeg");
  assert.equal(reads, 1);
});

test("batch removal protects references that arrived after the confirmation scan", async () => {
  const messages = [msg(1, "first", "image"), msg(2, "shared", "image"), msg(3, "last", "image")];
  const cache = storage({ first: 10, shared: 20, last: 30 });
  const signal = new AbortController().signal;
  let cursor;
  const confirmed = await inventory(read(messages), cache, signal, { onCursor: id => { cursor = id; } });
  const selected = new Map(confirmed.map(entry => [entry.hash, { entry, filter: options() }]));
  const recheck = watchNewReferences(read(messages), cursor, selected, signal);
  const del = cache.del;
  cache.del = async hash => {
    if (hash === "first") messages.push(msg(4, "shared", "image", cutoff + 1));
    await del(hash);
  };
  const result = await remove(cache, confirmed, () => true, null, recheck, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(cache.deleted, ["first", "last"]);
  assert.ok(await cache.has("shared"));
  assert.equal(messages.length, 4);
});

test("batch removal protects an existing message row that gains a newer media reference", async () => {
  const messages = [
    msg(1, "first", "image", cutoff - 1),
    { rowId: 2, type: "chat", t: cutoff + 1 },
    msg(3, "shared", "image", cutoff - 2),
  ];
  const cache = storage({ first: 10, shared: 20 });
  const signal = new AbortController().signal;
  let cursor;
  const confirmed = await inventory(read(messages), cache, signal, { onCursor: id => { cursor = id; } });
  const selected = new Map(confirmed.map(entry => [entry.hash, { entry, filter: options() }]));
  const del = cache.del;
  cache.del = async hash => {
    if (hash === "first") Object.assign(messages[1], { filehash: "shared", type: "image" });
    await del(hash);
  };
  const result = await remove(cache, confirmed, () => true, null, watchNewReferences(read(messages), cursor, selected, signal), 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(cache.deleted, ["first"]);
  assert.ok(await cache.has("shared"));
});

test("removal checks the message index once per batch, after the batch is looked up", async () => {
  const rows = Array.from({ length: 25 }, (_, i) => msg(i + 1, `k${i}`, "image"));
  const cache = storage(Object.fromEntries(rows.map(row => [row.filehash, 10])));
  const signal = new AbortController().signal;
  const confirmed = await inventory(read(rows), cache, signal);
  const selected = new Map(confirmed.map(entry => [entry.hash, { filter: options() }]));
  let scans = 0;
  const has = cache.has;
  cache.has = async key => {
    // A newer use that appears while the batch is being prepared still counts.
    if (key === "k3" && rows.length === 25) rows.push(msg(26, "k3", "image", cutoff + 1));
    return has(key);
  };
  const recheck = watchNewReferences(input => { if (!input.minRowId) scans++; return read(rows)(input); },
    0, selected, signal);
  const result = await remove(cache, confirmed, () => true, null, recheck);
  assert.equal(scans, 2);
  assert.equal(result.removed, 24);
  assert.equal(result.skipped, 1);
  assert.ok(await has("k3"));
});

test("a deletion without an authorized selection fails closed", async () => {
  const cache = storage({ unexpected: 10 });
  const signal = new AbortController().signal;
  const recheck = watchNewReferences(read([]), 0, new Map(), signal);
  const result = await remove(cache, [{ hash: "unexpected", bytes: 10 }], () => true, null, recheck);
  assert.equal(result.skipped, 1);
  assert.deepEqual(cache.deleted, []);
});

test("a failed live reference check stops the remaining removal batch", async () => {
  const cache = storage({ first: 10, second: 20 });
  const signal = new AbortController().signal;
  const reported = [];
  const selected = new Map([["first", { filter: options() }], ["second", { filter: options() }]]);
  const recheck = watchNewReferences(async () => { throw new Error("Cache is unavailable"); }, 2, selected, signal);
  const result = await remove(cache, [{ hash: "first", bytes: 10 }, { hash: "second", bytes: 20 }],
    () => true, (_, item) => reported.push([item.hash, item.status]), recheck);
  assert.equal(result.failed, 1);
  assert.deepEqual(reported, [["first", "failed"]]);
  assert.deepEqual(cache.deleted, []);
});

test("a skipped shared file returns to the gallery with its new references", async () => {
  const rows = [msg(1, "shared", "image")];
  const cache = storage({ shared: 10 });
  const signal = new AbortController().signal;
  let cursor;
  const original = await inventory(read(rows), cache, signal, { onCursor: id => { cursor = id; } });
  const entries = new Map(original.map(entry => [entry.hash, entry]));
  const selected = new Map([["shared", { filter: options() }]]);
  rows.push(msg(2, "shared", "image", cutoff + 1));
  const skipped = new Set();
  const result = await remove(cache, original, () => true, (_, outcome) => {
    if (outcome.status === "skipped") skipped.add(outcome.hash);
  }, watchNewReferences(read(rows), cursor, selected, signal));
  assert.equal(result.skipped, 1);
  await refreshEntries(read(rows), cache, signal, entries, skipped, { deferSizes: true });
  assert.equal(entries.get("shared").references, 2);
  assert.equal(matches(entries.get("shared"), options()), false);
  assert.equal(matches(entries.get("shared"), filters("", new Set(["photo"]), "", "")), true);
  assert.ok(await cache.has("shared"));

  rows.push(msg(3, "shared", "image", cutoff + 2, { isViewOnce: true }));
  await refreshEntries(read(rows), cache, signal, entries, skipped, { deferSizes: true });
  assert.equal(entries.has("shared"), false);
});

test("gallery thumbnails come from embedded raster data and ignore malformed or remote sources", async () => {
  const entries = await inventory(read([
    msg(1, "jpeg", "image", cutoff - 1, { thumbnail: "/9j/AAAA" }),
    msg(2, "png", "image", cutoff - 1, { thumbnail: "data:image/png;base64,iVBORw0KGgo=" }),
    msg(3, "webp", "image", cutoff - 1, { thumbnail: "UklGRgAAAABXRUJQ" }),
    msg(4, "broken", "image", cutoff - 1, { thumbnail: "UklGR" }),
    msg(5, "remote", "video", cutoff - 1, { thumbnail: "https://example.test/private.jpg" }),
    msg(6, "oversize", "image", cutoff - 1, { thumbnail: "/9j/" + "A".repeat(88_001) }),
  ]), storage({ jpeg: 3, png: 3, webp: 3, broken: 3, remote: 3, oversize: 3 }), new AbortController().signal);
  assert.deepEqual(Object.fromEntries(entries.map(e => [e.hash, e.thumbnail])), {
    jpeg: "data:image/jpeg;base64,/9j/AAAA", png: "data:image/png;base64,iVBORw0KGgo=",
    webp: "data:image/webp;base64,UklGRgAAAABXRUJQ", broken: "", remote: "", oversize: "",
  });
});

test("restricted recheck detects changed shared references and missing cached copies", async () => {
  const signal = new AbortController().signal;
  const cache = storage({ selected: 10, other: 20 });
  const selected = new Set(["selected"]);
  const before = await inventory(read([msg(1, "selected", "image")]), cache, signal);
  assert.equal(matches(before[0], options()), true);
  const changed = await inventory(read([
    msg(1, "selected", "image"), msg(2, "other", "video"), msg(3, "selected", "image", cutoff + 1),
  ]), cache, signal, { restrict: selected });
  assert.equal(changed.length, 1);
  assert.equal(matches(changed[0], options()), false);
  await cache.del("selected");
  const missing = await inventory(read([msg(1, "selected", "image")]), cache, signal, { restrict: selected });
  assert.equal(missing.length, 0);
  assert.ok(await cache.has("other"));
});

function scheduledFixture(messages, cache, clock = performance) {
  const page = {
    ...context, performance: clock, AbortController,
    document: { getElementById: () => ({}) },
    WPP: { isReady: true, conn: { isMainReady: () => true },
      indexdb: { getMessagesFromRowId: read(messages) }, whatsapp: { LruMediaStore: cache } },
    __wrMediaAccountIdentity: () => "test-account",
  };
  runInNewContext(readFileSync(new URL("./media-storage.js", import.meta.url), "utf8"), page);
  return page;
}

async function cleanupResult(page, job) {
  for (let steps = 0; steps < 100; steps++) {
    const status = page.__wrMediaCleanupStatus(job);
    if (status.status !== "running") return status;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.fail("Cleanup did not finish");
}

test("weekly cleanup uses age, checked media types, and local cache keys only", async () => {
  const age = Math.floor(Date.now() / 1000) - 60 * 86_400;
  const messages = [
    msg(1, "old", "image", age - 1),
    msg(2, "at-cutoff", "image", age),
    msg(3, "voice", "ptt", age - 1),
    msg(4, "shared", "image", age - 1),
    msg(5, "shared", "image", age + 1),
    msg(6, "view-once", "image", age - 1, { isViewOnce: true }),
  ];
  const cache = storage({ old: 10, "at-cutoff": 10, voice: 10, shared: 10, "view-once": 10 });
  cache.get = async () => { throw new Error("Automatic pruning must not read attachment data"); };
  const page = scheduledFixture(messages, cache);
  const job = { id: "weekly", identity: "test-account", kinds: ["photo"], cutoff: age * 1000 };
  assert.equal(page.__wrStartMediaCleanup({ ...job, identity: "other" }), false);
  assert.equal(page.__wrStartMediaCleanup(job), true);
  assert.equal(page.__wrStartMediaCleanup(job), false);
  assert.deepEqual({ ...await cleanupResult(page, job.id) }, { status: "done", removed: 1, failed: 0 });
  assert.deepEqual(cache.deleted, ["old"]);
  assert.equal(messages.length, 6);
});

test("weekly cleanup keeps a file when an existing newer message gains its reference", async () => {
  const age = Math.floor(Date.now() / 1000) - 60 * 86_400;
  // Enough newer copies to put the shared one in a later removal batch.
  const fillers = Array.from({ length: 19 }, (_, i) => msg(i + 4, `filler${i}`, "image", age - 1));
  const rows = [msg(1, "first", "image", age - 1), { rowId: 2, type: "chat", t: age + 1 }, msg(3, "shared", "image", age - 2), ...fillers];
  const cache = storage({ first: 10, shared: 20, ...Object.fromEntries(fillers.map(row => [row.filehash, 10])) });
  const del = cache.del;
  cache.del = async hash => {
    if (hash === "first") Object.assign(rows[1], { filehash: "shared", type: "image" });
    await del(hash);
  };
  const page = scheduledFixture(rows, cache);
  const job = { id: "updated-reference", identity: "test-account", kinds: ["photo"], cutoff: age * 1000 };
  assert.equal(page.__wrStartMediaCleanup(job), true);
  const result = await cleanupResult(page, job.id);
  assert.equal(result.status, "done");
  assert.equal(result.removed, 20);
  assert.equal(cache.deleted.includes("shared"), false);
  assert.ok(await cache.has("shared"));
});

test("locking WhatRust pauses automatic cleanup before it deletes any more copies", async () => {
  const age = Math.floor(Date.now() / 1000) - 30 * 86_400;
  const rows = [msg(1, "photo", "image", age - 1)];
  const cache = storage({ photo: 20 });
  const page = scheduledFixture(rows, cache);
  assert.equal(page.__wrStartMediaCleanup({ id: "lock", identity: "test-account", kinds: ["photo"], cutoff: age * 1000 }), true);
  page.__whatrustLocked = true;
  page.__wrMediaStorageLockChanged();
  assert.equal((await cleanupResult(page, "lock")).status, "paused");
  assert.deepEqual(cache.deleted, []);
});

test("an unconfirmed weekly job cannot delete anything and a late confirmation cannot revive it", async () => {
  const age = Math.floor(Date.now() / 1000) - 30 * 86_400;
  const cache = storage({ photo: 20 });
  let time = 0;
  const page = scheduledFixture([msg(1, "photo", "image", age - 1)], cache, { now: () => time });
  const job = { id: "confirm", identity: "test-account", kinds: ["photo"], cutoff: age * 1000 };
  assert.equal(page.__wrStartMediaCleanup(job), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cache.deleted, []);
  time = 11000;
  assert.equal(page.__wrMediaCleanupStatus(job.id).status, "paused");
  assert.deepEqual(cache.deleted, []);
  assert.equal(page.__wrStartMediaCleanup({ ...job, id: "retry" }), true);
  assert.equal((await cleanupResult(page, "retry")).removed, 1);
});

test("cancelling a running cleanup while it checks references protects the next copy", async () => {
  const age = Math.floor(Date.now() / 1000) - 30 * 86_400;
  const cache = storage({ photo: 20 });
  const page = scheduledFixture([msg(1, "photo", "image", age - 1)], cache);
  let checkStarted, finish;
  const checking = new Promise(resolve => { checkStarted = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  const readRows = page.WPP.indexdb.getMessagesFromRowId;
  let reads = 0;
  page.WPP.indexdb.getMessagesFromRowId = async options => {
    if (++reads === 1) return readRows(options);
    checkStarted();
    return pending;
  };
  const job = { id: "disable", identity: "test-account", kinds: ["photo"], cutoff: age * 1000 };
  assert.equal(page.__wrStartMediaCleanup(job), true);
  assert.equal(page.__wrMediaCleanupStatus(job.id).status, "running");
  await checking;
  page.__wrCancelMediaCleanup(job.id);
  finish([]);
  assert.equal((await cleanupResult(page, job.id)).status, "paused");
  assert.deepEqual(cache.deleted, []);
});
