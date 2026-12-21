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
    delete active.video.__wrResumeAwaitingPlay;
    delete active.video.__wrResumePositionRestored;
    active = undefined;
  }

  function syncSeekBar(video) {
    if (!video?.__wrResumeAwaitingPlay) return;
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
    try {
      video.__wrResumeAwaitingPlay = true;
      video.pause();
      const position = saved.completed || video.duration - saved.time <= 3 ? 0 : saved.time;
      video.currentTime = position;
      video.__wrResumePositionRestored = true;
      entry.time = position;
      entry.saved = null;
      syncSeekBar(video);
    } catch (_) { delete video.__wrResumeAwaitingPlay; }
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
    if (event.type === "loadeddata" || event.type === "canplay") syncSeekBar(video);
    if (event.type === "play" && video.__wrResumeAwaitingPlay) {
      video.pause();
      return;
    }
    if (event.type === "timeupdate" || event.type === "pause" || event.type === "ended") {
      if (video.__wrResumeAwaitingPlay) return;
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
    if (!event.isTrusted) return;
    const viewer = event.target?.closest?.(viewerSelector);
    if (viewer) {
      const player = active?.video.closest?.(playerSelector);
      const button = event.target.closest?.("button");
      if (active && (event.target.closest?.('[data-testid="media-play"], [data-icon="media-play"]') ||
          (button && button === player?.querySelector("button")) || event.target === active.video)) {
        delete active.video.__wrResumeAwaitingPlay;
        active.saved = null;
      }
      return;
    }
    const row = event.target?.closest?.('[data-id]');
    openingId = messageId(row?.getAttribute("data-id"));
  }, true);
  window.addEventListener("keydown", event => {
    if (event.isTrusted && (event.key === " " || event.code === "Space") && active &&
        !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
        !event.target?.closest?.('input, textarea, select, button, a[href], [role="button"], [role="slider"], [contenteditable]:not([contenteditable="false"])')) {
      delete active.video.__wrResumeAwaitingPlay;
      active.saved = null;
    }
  }, true);
  for (const type of ["loadedmetadata", "loadeddata", "canplay", "durationchange", "emptied", "timeupdate", "pause", "ended", "play"]) {
    document.addEventListener(type, mediaEvent, true);
  }
  new MutationObserver(() => {
    if (active && (!active.video.isConnected || !active.video.closest?.(playerSelector))) clearActive();
    else if (active) syncSeekBar(active.video);
  }).observe(document, { childList: true, subtree: true });
  window.addEventListener("pagehide", clearActive);
  cleanup();
  setInterval(cleanup, 60 * 60 * 1000);
})();
