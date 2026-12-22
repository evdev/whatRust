// Keep a local, short-lived playback position for WhatsApp message videos.
(() => {
  "use strict";
  if (location.origin !== "https://web.whatsapp.com") return;

  const viewerSelector = ':is([data-testid="media-viewer-modal"], [data-animate-media-viewer])';
  const playerSelector = `${viewerSelector} [data-testid="media-video"]`;
  const storageKey = "whatrust.videoPositions.v1";
  const lifetime = 30 * 24 * 60 * 60 * 1000;
  let active;
  let openingId = "";

  function messageId(value) {
    const id = typeof value === "string" ? value : value?._serialized;
    return typeof id === "string" && id.length <= 180 && /^(true|false)_[^_]+_.+$/.test(id) ? id : "";
  }

  // The viewer can reuse its video element when moving through the gallery.
  // Read the current message from the player's React ancestors each time.
  function playerMessageId(element) {
    for (let node = element, depth = 0; node && depth < 8; node = node.parentElement, depth++) {
      const direct = messageId(node.getAttribute?.("data-id"));
      if (direct) return direct;
      for (const key of Object.keys(node)) {
        if (!/^__react(Fiber|InternalInstance|Props)/.test(key)) continue;
        for (let fiber = node[key], step = 0; fiber && step < 30; fiber = fiber.return, step++) {
          for (const props of [fiber.memoizedProps, fiber.pendingProps, fiber]) {
            if (!props || typeof props !== "object") continue;
            for (const candidate of [props.msg, props.message, props.model, props.data]) {
              const id = messageId(candidate?.id) || messageId(candidate);
              if (id) return id;
            }
            const id = messageId(props.id);
            if (id) return id;
          }
        }
      }
    }
    return "";
  }

  function readPositions() {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) || "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch (_) { return {}; }
  }

  function prune(positions, now = Date.now()) {
    let changed = false;
    for (const [key, entry] of Object.entries(positions)) {
      if (!entry || (!entry.completed && (!Number.isFinite(entry.time) || entry.time <= 0)) ||
          !Number.isFinite(entry.updated) || entry.updated > now || now - entry.updated >= lifetime) {
        delete positions[key];
        changed = true;
      }
    }
    return changed;
  }

  function writePositions(positions) {
    try { localStorage.setItem(storageKey, JSON.stringify(positions)); } catch (_) {}
  }

  function cleanup() {
    const positions = readPositions();
    if (prune(positions)) writePositions(positions);
  }

  function account() {
    try { return window.__wrMediaAccountIdentity?.() || ""; } catch (_) { return ""; }
  }

  function keyFor(id) {
    const identity = account();
    return identity && id ? JSON.stringify([identity, id]) : "";
  }

  function save(entry) {
    if (!entry || entry.key !== keyFor(entry.id) || !entry.progressed) return;
    const positions = readPositions();
    prune(positions);
    if (entry.finished || (Number.isFinite(entry.duration) && entry.duration - entry.time <= 3)) {
      positions[entry.key] = { completed: true, updated: Date.now() };
    } else if (entry.time > 0) {
      positions[entry.key] = { time: entry.time, updated: Date.now() };
    } else {
      delete positions[entry.key];
    }
    writePositions(positions);
    entry.progressed = false;
  }

  function clearActive() {
    if (!active) return;
    save(active);
    delete active.video.__wrResumePositionRestored;
    active = undefined;
  }

  // Tell WhatsApp's seek bar, when it is on screen, where the video now is.
  function syncSeekBar(video) {
    const slider = video.closest?.(playerSelector)?.querySelector('input[data-testid="progress"]');
    if (!slider || Number(slider.value) === video.currentTime) return;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setValue) return;
    setValue.call(slider, video.currentTime);
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function attach(video) {
    const player = video.closest?.(playerSelector);
    if (!player) return;
    const id = playerMessageId(video) || openingId;
    const source = video.currentSrc || video.src || "";
    const key = keyFor(id);
    if (active?.video === video && active.id === id && active.source === source && active.key === key) {
      restorePosition(active);
      return;
    }
    clearActive();
    if (!key) return;
    openingId = "";
    const positions = readPositions();
    if (prune(positions)) writePositions(positions);
    active = { video, id, key, source, time: 0, duration: video.duration, progressed: false, finished: false, saved: positions[key] };
    restorePosition(active);
  }

  function restorePosition(entry) {
    const { video, saved } = entry;
    if (!saved || !Number.isFinite(video.duration)) return;
    entry.saved = null;
    // Too far along already (the length arrived late): leave it where it is.
    if (!video.paused && video.currentTime > 2) return;
    // A finished video starts at the beginning, as WhatsApp does anyway.
    if (saved.completed || video.duration - saved.time <= 3) return;
    entry.resumeAt = saved.time;
    // WhatsApp sends a video back to the start after its metadata arrives, so
    // move it once it is playing. One that stays paused is moved a bit later.
    if (!video.paused && video.readyState >= 3) resume(entry);
    else resumeWhenPaused(entry);
  }

  function resumeWhenPaused(entry) {
    setTimeout(() => {
      if (active !== entry || !entry.resumeAt) return;
      if (entry.video.readyState < 3) resumeWhenPaused(entry);
      else resume(entry);
    }, 1500);
  }

  function seek(entry, position) {
    try {
      entry.video.currentTime = position;
      entry.video.__wrResumePositionRestored = true;
      syncSeekBar(entry.video);
    } catch (_) {}
  }

  function resume(entry) {
    const position = entry.resumeAt;
    if (active !== entry || !position || !entry.video.isConnected) return;
    entry.resumeAt = 0;
    entry.time = position;
    seek(entry, position);
    // WhatsApp may still be setting the video up: hold the position once more.
    entry.check = position;
    setTimeout(() => {
      if (active !== entry || !entry.check) return;
      if (entry.video.currentTime < entry.check - 1) {
        seek(entry, entry.check);
      }
      entry.check = 0;
    }, 500);
  }

  function mediaEvent(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement)) return;
    if (event.type === "emptied") {
      if (active?.video === video) {
        clearActive();
        openingId = "";
      }
      return;
    }
    if (["loadedmetadata", "loadeddata", "canplay", "durationchange"].includes(event.type)) attach(video);
    if (active?.video !== video || !video.isConnected) return;
    if (event.type === "playing") resume(active);
    if (event.type === "timeupdate" || event.type === "pause" || event.type === "ended") {
      // Until the video is moved, its time must not replace the saved one.
      if (active.resumeAt) return;
      const previousTime = active.time;
      if (Number.isFinite(video.currentTime)) active.time = video.currentTime;
      active.duration = video.duration;
      active.finished = event.type === "ended";
      active.progressed = active.progressed || active.time !== previousTime || event.type === "ended";
      if (event.type !== "timeupdate" || Date.now() - (active.lastWrite || 0) >= 5000 ||
          (Number.isFinite(active.duration) && active.duration - active.time <= 3)) {
        save(active);
        active.lastWrite = Date.now();
      }
    }
  }

  document.addEventListener("click", event => {
    if (!event.isTrusted || event.target?.closest?.(viewerSelector)) return;
    const row = event.target?.closest?.('[data-id]');
    openingId = messageId(row?.getAttribute("data-id"));
  }, true);
  // Someone choosing a place in the video overrides the saved one.
  for (const type of ["mousedown", "keydown"]) {
    document.addEventListener(type, event => {
      if (!event.isTrusted || !active || !event.target?.closest?.('[data-testid^="progress"]')) return;
      active.resumeAt = 0;
      active.check = 0;
    }, true);
  }
  for (const type of ["loadedmetadata", "loadeddata", "canplay", "durationchange", "emptied", "timeupdate", "pause", "ended", "playing"]) {
    document.addEventListener(type, mediaEvent, true);
  }
  new MutationObserver(() => {
    if (active && (!active.video.isConnected || !active.video.closest?.(playerSelector))) clearActive();
    else if (active?.check) syncSeekBar(active.video);
  }).observe(document, { childList: true, subtree: true });
  window.addEventListener("pagehide", clearActive);
  cleanup();
  setInterval(cleanup, 60 * 60 * 1000);
})();
