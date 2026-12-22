(function (root) {
  "use strict";
  if (root.location?.origin !== "https://web.whatsapp.com") return;

  const PAGE_SIZE = 250;
  const THUMBNAIL_CAP = 88_000;
  const THUMBNAIL_BUDGET = 32 * 1024 * 1024;
  const CACHE_INDEX_LIMIT = 50_000;
  const AUTOMATIC_PREVIEW_LIMIT = 16_000_000;
  const REMOVAL_BATCH = 20;
  const messageKinds = new Map([["ptt", "voice"], ["image", "photo"], ["video", "video"], ["ptv", "video"]]);
  const attachmentReads = new WeakMap();
  let pendingBitmapDecode;

  function number(value) {
    if (value === "" || value == null) return null;
    const result = Number(value);
    return Number.isFinite(result) && result >= 0 ? result : null;
  }

  function filters(date, kinds, minimum, maximum) {
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const cutoff = date ? new Date(`${date}T00:00:00`) : null;
    const normalized = cutoff && [cutoff.getFullYear(), cutoff.getMonth() + 1, cutoff.getDate()]
      .map((v, i) => String(v).padStart(i === 0 ? 4 : 2, "0")).join("-");
    const min = number(minimum), max = number(maximum);
    if ((date && date !== normalized) || !kinds.size || (minimum != null && minimum !== "" && min === null) ||
        (maximum != null && maximum !== "" && max === null) || (min !== null && max !== null && min > max)) return null;
    return { cutoff: cutoff ? cutoff.getTime() : null, kinds, min, max };
  }

  function metadata(msg) {
    const hash = msg.mediaData?.filehash || msg.filehash;
    if (typeof hash !== "string" || !hash.length || hash.length > 128) return null;
    const timestamp = number(msg.t);
    const when = timestamp === null ? 0 : timestamp < 1e12 ? timestamp * 1000 : timestamp;
    return {
      hash,
      when,
      kind: messageKinds.get(msg.type),
      viewOnce: !!(msg.isViewOnce || msg.viewOnce || msg.isViewOnceV2 || msg.mediaData?.isViewOnce),
      filename: typeof msg.filename === "string" ? msg.filename.slice(0, 200) : "",
      reportedBytes: number(msg.size ?? msg.mediaData?.size) || null,
    };
  }

  function bounded(promise, signal) {
    return new Promise((resolve, reject) => {
      const timer = root.setTimeout(() => finish(reject, new Error("Media cache read timed out")), 20000);
      function aborted() { finish(reject, abortError(signal)); }
      function finish(callback, value) {
        root.clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        callback(value);
      }
      signal?.addEventListener("abort", aborted, { once: true });
      Promise.resolve(promise).then(value => finish(resolve, value), error => finish(reject, error));
      if (signal?.aborted) aborted();
    });
  }

  function abortError(signal) { return signal.reason ?? new DOMException("Media scan cancelled", "AbortError"); }

  async function readAttachment(store, hash, signal) {
    // The caller can stop waiting, but the Web cache cannot cancel its read.
    // Hold the slot until that read settles, even after a timeout or cancellation.
    while (!signal.aborted) {
      const running = attachmentReads.get(store);
      if (running?.hash === hash) return bounded(running.promise, signal);
      if (running) {
        await bounded(running.completion, signal);
        continue;
      }
      const promise = Promise.resolve(store.get(hash));
      const clear = () => { attachmentReads.delete(store); };
      attachmentReads.set(store, { hash, promise, completion: promise.then(clear, clear) });
      return bounded(promise, signal);
    }
    throw abortError(signal);
  }

  // WhatsApp stores the byte count beside each cache key. Read the small
  // records in one transaction, without opening any of the attachments.
  async function cacheSizes(indexedDB, signal) {
    if (!indexedDB || signal.aborted) return null;
    let db, finished = false;
    const opening = new Promise((resolve, reject) => {
      const request = indexedDB.open("lru-media-storage-idb");
      request.onupgradeneeded = () => request.transaction.abort();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        if (finished || signal.aborted) request.result.close();
        else { db = request.result; resolve(); }
      };
    });
    try {
      await bounded(opening, signal);
      const records = await bounded(new Promise((resolve, reject) => {
        const table = db.transaction("lru-media-meta-info", "readonly").objectStore("lru-media-meta-info");
        if (table.keyPath !== "id") throw new Error("Unknown media cache schema");
        const query = table.getAll(undefined, CACHE_INDEX_LIMIT + 1);
        query.onsuccess = () => resolve(query.result);
        query.onerror = () => reject(query.error);
      }), signal);
      if (records.length > CACHE_INDEX_LIMIT || records.some(r => typeof r?.id !== "string")) return null;
      return new Map(records.map(r => [r.id, Number.isSafeInteger(r.size) && r.size > 0 ? r.size : null]));
    } catch {
      return null;
    } finally {
      finished = true;
      db?.close();
    }
  }

  async function scan(read, store, filter, signal, progress, restrict) {
    const entries = await inventory(read, store, signal, { onProgress: progress, restrict });
    return entries.filter(entry => matches(entry, filter));
  }

  function identifier(value) {
    if (typeof value === "string") return value.slice(0, 512);
    if (value && typeof value._serialized === "string") return value._serialized.slice(0, 512);
    return "";
  }

  function chatIdentifier(value) {
    const text = identifier(value);
    return /^[A-Za-z0-9.+:-]+@[A-Za-z0-9.-]+$/.test(text) ? text : "";
  }

  function messageChat(id) {
    const match = /^(?:true|false)_([^_]+@[^_]+)_[^_]+(?:_.+)?$/.exec(id);
    return match ? chatIdentifier(match[1]) : "";
  }

  function thumbnail(msg) {
    for (const value of [msg.thumbnail, msg.mediaData?.thumbnail, msg.mediaData?.preview, msg.body]) {
      if (typeof value !== "string" || value.length > THUMBNAIL_CAP) continue;
      const raw = value.replace(/^data:image\/(?:jpeg|png|webp);base64,/i, "");
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) continue;
      if (raw.startsWith("/9j/")) return `data:image/jpeg;base64,${raw}`;
      if (raw.startsWith("iVBORw0KGgo")) return `data:image/png;base64,${raw}`;
      if (raw.length >= 16 && raw.startsWith("UklGR") && root.atob?.(raw.slice(0, 16)).slice(8) === "WEBP") {
        return `data:image/webp;base64,${raw}`;
      }
    }
    return "";
  }

  // A shared cache key can only be selected when every known reference is in scope.
  function matches(entry, filter) {
    if (!entry || !filter || entry.viewOnce || !filter.kinds.has(entry.kind) ||
        (filter.cutoff !== null && (!entry.when || entry.when >= filter.cutoff)) ||
        (filter.min !== null && (entry.bytes === null || entry.bytes < filter.min)) ||
        (filter.max !== null && (entry.bytes === null || entry.bytes > filter.max))) return false;
    const refs = entry._references;
    return !refs || (!refs.viewOnce && [...refs.kinds].every(kind => filter.kinds.has(kind)) &&
      (filter.cutoff === null || (!refs.unknownDate && refs.latest < filter.cutoff)));
  }

  async function visitMessages(read, signal, visit, { start = 0, onProgress, yieldControl } = {}) {
    let rowId = start, reviewed = 0;
    while (true) {
      if (signal.aborted) throw abortError(signal);
      const page = await bounded(read({ minRowId: rowId, limit: PAGE_SIZE }), signal);
      if (!Array.isArray(page) || page.length > PAGE_SIZE) throw new Error("Invalid message page");
      for (const msg of page) {
        if (!msg || !Number.isSafeInteger(msg.rowId) || msg.rowId <= rowId) throw new Error("Invalid message cursor");
        rowId = msg.rowId;
        visit(msg);
      }
      reviewed += page.length;
      onProgress?.(reviewed);
      if (page.length < PAGE_SIZE) return rowId;
      if (yieldControl) await yieldControl();
    }
  }

  async function inventory(read, store, signal, options = {}) {
    const refs = new Map(), names = new Map();
    const index = options.sizes;
    let thumbnailBytes = 0;
    const cursor = await visitMessages(read, signal, msg => {
      const item = metadata(msg);
      if (!item || (options.restrict && !options.restrict.has(item.hash)) ||
          (index && !index.has(item.hash))) return;
      let group = refs.get(item.hash);
      if (!group) {
        group = { count: 0, kinds: new Set(), latest: 0, unknownDate: false, viewOnce: false, representative: null };
        refs.set(item.hash, group);
      }
      group.count++;
      group.kinds.add(item.kind);
      group.latest = Math.max(group.latest, item.when);
      group.unknownDate ||= !item.when;
      group.viewOnce ||= item.viewOnce;
      if (item.kind && (!group.representative || item.when > group.representative.when)) {
        const id = msg.id;
        item.messageId = identifier(id);
        item.chatId = messageChat(item.messageId) || chatIdentifier(id?.remote) || chatIdentifier(msg.chatId) || chatIdentifier(msg.remote);
        thumbnailBytes -= group.representative?.thumbnail.length || 0;
        const poster = thumbnail(msg);
        item.thumbnail = thumbnailBytes + poster.length <= THUMBNAIL_BUDGET ? poster : "";
        thumbnailBytes += item.thumbnail.length;
        group.representative = item;
      }
    }, options);
    options.onCursor?.(cursor);
    const entries = [];
    const groups = Array.from(refs).sort(([, a], [, b]) => (b.representative?.when || 0) - (a.representative?.when || 0));
    for (const [hash, group] of groups) {
      if (signal.aborted) throw abortError(signal);
      if (group.viewOnce || !group.representative) continue;
      const representative = group.representative;
      let bytes = index?.get(hash);
      if (!index && !await bounded(store.has(hash), signal)) continue;
      if (bytes == null) {
        if (options.deferSizes) bytes = representative.reportedBytes;
        else {
          const value = await readAttachment(store, hash, signal);
          bytes = value?.byteLength ?? value?.size;
          if (!Number.isFinite(bytes) || bytes <= 0) continue;
        }
      }
      if (!names.has(representative.chatId)) {
        names.set(representative.chatId, representative.chatId && typeof options.chatName === "function" ? String(options.chatName(representative.chatId) || "").slice(0, 200) : "");
      }
      const entry = { ...representative, chatName: names.get(representative.chatId), bytes, references: group.count,
        _references: { kinds: group.kinds, latest: group.latest, unknownDate: group.unknownDate, viewOnce: group.viewOnce } };
      entries.push(entry);
      if (options.onEntry) options.onEntry(entry);
    }
    return entries.sort((a, b) => b.when - a.when);
  }

  function watchNewReferences(read, _cursor, selected, signal) {
    const protectedKeys = new Set();
    return async hashes => {
      const candidates = hashes.filter(hash => selected.has(hash) && !protectedKeys.has(hash));
      if (!candidates.length) return new Set();
      // WhatsApp can fill or edit an existing message row after the initial
      // inventory. A row-id tail scan would miss a newly attached reference
      // whose row already existed, so recheck the full message index before
      // each batch of deletions. Keep a key protected if any scan found a
      // newer use.
      await visitMessages(read, signal, msg => {
        const item = metadata(msg);
        const filter = item && selected.get(item.hash)?.filter;
        if (filter && (item.viewOnce || !filter.kinds.has(item.kind) ||
            (filter.cutoff !== null && (!item.when || item.when >= filter.cutoff)))) {
          protectedKeys.add(item.hash);
        }
      });
      return new Set(candidates.filter(hash => !protectedKeys.has(hash)));
    };
  }

  async function refreshEntries(read, store, signal, entries, hashes, options = {}) {
    for (const hash of hashes) entries.delete(hash);
    const found = await inventory(read, store, signal, { ...options, restrict: hashes });
    for (const entry of found) entries.set(entry.hash, entry);
  }

  async function loadPreview(store, entry, signal, maxBytes = Infinity) {
    if (!entry || entry.viewOnce || signal.aborted) return null;
    const value = await readAttachment(store, entry.hash, signal);
    if (!value || (value.byteLength ?? value.size) > maxBytes) return null;
    const blob = value instanceof Blob ? value : new Blob([value]);
    const bytes = new Uint8Array(await bounded(blob.slice(0, 16).arrayBuffer(), signal));
    const at = (offset, text) => [...text].every((c, i) => bytes[offset + i] === c.charCodeAt(0));
    let mime = "";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) mime = "image/jpeg";
    else if (at(0, "\x89PNG\r\n\x1a\n")) mime = "image/png";
    else if (at(0, "GIF87a") || at(0, "GIF89a")) mime = "image/gif";
    else if (at(0, "RIFF") && at(8, "WEBP")) mime = "image/webp";
    else if (at(0, "OggS")) mime = "audio/ogg";
    else if (at(0, "ID3") || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) mime = "audio/mpeg";
    else if (at(0, "RIFF") && at(8, "WAVE")) mime = "audio/wav";
    else if (at(4, "ftyp")) mime = entry.kind === "voice" ? "audio/mp4" : "video/mp4";
    else if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) mime = entry.kind === "voice" ? "audio/webm" : "video/webm";
    if (!mime || (entry.kind === "photo" && !mime.startsWith("image/")) ||
        (entry.kind === "voice" && !mime.startsWith("audio/")) ||
        (entry.kind === "video" && !mime.startsWith("video/"))) return null;
    return new Blob([blob], { type: mime });
  }

  function waitForFrame(video, signal) {
    return new Promise((resolve, reject) => {
      const timer = root.setTimeout(() => finish(false), 4500);
      function loaded() { finish(true); }
      function failed() { finish(false); }
      function aborted() { finish(false); }
      function finish(ok) {
        root.clearTimeout(timer);
        video.removeEventListener("loadeddata", loaded);
        video.removeEventListener("error", failed);
        signal.removeEventListener("abort", aborted);
        if (signal.aborted) reject(abortError(signal));
        else resolve(ok);
      }
      video.addEventListener("loadeddata", loaded, { once: true });
      video.addEventListener("error", failed, { once: true });
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
    });
  }

  function canLoadThumbnail(entry) {
    // Large attachments stay available on click. Never pull them into memory
    // just because someone scrolled past their card.
    return (entry.kind === "photo" || entry.kind === "video") &&
      entry.bytes > 0 && entry.bytes <= AUTOMATIC_PREVIEW_LIMIT;
  }

  async function loadThumbnail(store, entry, signal) {
    if (!canLoadThumbnail(entry)) return null;
    const blob = await loadPreview(store, entry, signal, AUTOMATIC_PREVIEW_LIMIT);
    if (!blob || signal.aborted) return null;
    let bitmap, video, url;
    try {
      let width, height;
      if (entry.kind === "photo") {
        // Image decoding cannot be cancelled by the browser. Stop waiting on
        // abort/timeout, and release a bitmap that finishes after that point.
        // Do not start another decode until the browser finishes the old one.
        while (pendingBitmapDecode) await bounded(pendingBitmapDecode, signal);
        if (signal.aborted) throw abortError(signal);
        let abandoned = false;
        const decode = Promise.resolve().then(() => root.createImageBitmap(blob, { resizeWidth: 256, resizeQuality: "low" }));
        const completion = decode.then(() => {}, () => {}).then(() => {
          if (pendingBitmapDecode === completion) pendingBitmapDecode = undefined;
        });
        pendingBitmapDecode = completion;
        decode.then(result => { if (abandoned || signal.aborted) result?.close(); }, () => {});
        try { bitmap = await bounded(decode, signal); }
        catch (error) { abandoned = true; throw error; }
        width = bitmap.width;
        height = bitmap.height;
      } else {
        video = root.document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.preload = "auto";
        url = root.URL.createObjectURL(blob);
        const loaded = waitForFrame(video, signal);
        video.src = url;
        if (!await loaded) return null;
        width = video.videoWidth;
        height = video.videoHeight;
      }
      if (signal.aborted || !width || !height) return null;
      const canvas = root.document.createElement("canvas");
      const scale = Math.min(1, 256 / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap || video, 0, 0, canvas.width, canvas.height);
      return await bounded(new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.78)), signal);
    } finally {
      bitmap?.close();
      if (video) {
        video.removeAttribute("src");
        video.load();
      }
      if (url) root.URL.revokeObjectURL(url);
    }
  }

  // Each batch is checked against the message index once, and all of its
  // deletions start in the same turn as that answer, so no copy waits behind
  // another deletion on a stale check.
  async function remove(store, entries, canContinue, onProgress, recheck, batchSize = REMOVAL_BATCH) {
    const result = { removed: 0, missing: 0, skipped: 0, failed: 0, bytes: 0 };
    // A timed-out operation may still finish later. Do not start another batch.
    let stalled = false;
    const report = (hash, status) => {
      result[status]++;
      onProgress?.({ ...result }, { hash, status });
    };
    const fail = (hash, error) => {
      stalled ||= error?.message === "Media cache read timed out";
      report(hash, "failed");
    };
    const queue = [...entries];
    for (let start = 0; start < queue.length && !stalled; start += batchSize) {
      if (!canContinue()) break;
      const present = [];
      for (const entry of queue.slice(start, start + batchSize)) {
        try {
          if (await bounded(store.has(entry.hash))) present.push(entry);
          else report(entry.hash, "missing");
        } catch (error) {
          fail(entry.hash, error);
          if (stalled) break;
        }
        if (!canContinue()) return result;
      }
      if (stalled || !present.length) continue;
      let allowed;
      if (recheck) {
        try { allowed = await recheck(present.map(entry => entry.hash)); }
        catch {
          // A failed reference scan makes the rest of the removal unsafe to apply.
          report(present[0].hash, "failed");
          break;
        }
        if (!canContinue()) break;
      }
      const deletions = present.map(entry => {
        if (allowed && !allowed.has(entry.hash)) return { entry };
        const done = (async () => {
          await bounded(store.del(entry.hash));
          return !await bounded(store.has(entry.hash));
        })();
        return { entry, done: done.then(gone => ({ gone }), error => ({ error })) };
      });
      for (const { entry: { hash, bytes }, done } of deletions) {
        if (!done) { report(hash, "skipped"); continue; }
        const { gone, error } = await done;
        if (error) fail(hash, error);
        else if (!gone) report(hash, "failed");
        else {
          result.bytes += bytes;
          report(hash, "removed");
        }
      }
    }
    return result;
  }

  root.__wrMediaStorageCore = { filters, scan, cacheSizes, inventory, matches, watchNewReferences, refreshEntries, loadPreview, canLoadThumbnail, loadThumbnail, remove };
})(globalThis);
