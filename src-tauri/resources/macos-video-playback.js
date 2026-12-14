// Remember a video play request while WhatsApp downloads and opens the media.
(() => {
  "use strict";
  if (location.origin !== "https://web.whatsapp.com") return;

  const viewerSelector = '[data-testid="media-viewer-modal"], [data-animate-media-viewer]';
  const videoSelector = '[data-testid="media-video"] video';
  const previewSelector = '[data-testid="video-content"]';
  const playSelector = '[data-testid="media-play"], [data-icon="media-play"]';
  let pending;

  // Record only player state, never message content, IDs, URLs, or filenames.
  function note(message) {
    try { window.__TAURI__?.core?.invoke("dlog", { msg: "video-mac: " + message })?.catch(() => {}); } catch (_) {}
  }

  function cancel() {
    if (!pending) return;
    pending.observer.disconnect();
    clearTimeout(pending.playTimer);
    clearTimeout(pending.retryTimer);
    clearTimeout(pending.pollTimer);
    clearTimeout(pending.expireTimer);
    clearTimeout(pending.diagnosticTimer);
    pending = null;
  }

  function readyToPlay(video) {
    return video?.isConnected && /^(blob:|https:)/i.test(video.currentSrc) &&
      video.readyState >= HTMLMediaElement.HAVE_METADATA && video.paused &&
      !video.__wrResumeAwaitingPlay && !video.ended && !video.error &&
      (video.currentTime === 0 || video.__wrResumePositionRestored);
  }

  function check() {
    if (!pending) return;
    if (document.hidden || window.__whatrustLocked) return cancel();
    if (!pending.viewer) {
      pending.viewer = document.querySelector(viewerSelector);
      if (!pending.viewer) return;
      note("viewer opened");
    }
    const viewer = pending.viewer;
    if (!viewer.isConnected || document.querySelector(viewerSelector) !== viewer) return cancel();

    const video = viewer.querySelector(videoSelector);
    // Once a player has a source, replacing it means WhatsApp navigated to a
    // different item. Do not carry the original click over to that item.
    if (pending.video && pending.video !== video && pending.source) return cancel();
    if (video && video !== pending.video) pending.video = video;
    if (pending.source && video?.currentSrc && pending.source !== video.currentSrc) return cancel();
    if (video?.currentSrc && video.readyState >= HTMLMediaElement.HAVE_METADATA) pending.source = video.currentSrc;
    if (!readyToPlay(video) || pending.playTimer || pending.retryTimer || pending.inFlight) return;
    const request = pending;
    const source = video.currentSrc;
    // Give WhatsApp's own player a turn to start before intervening.
    pending.playTimer = setTimeout(() => {
      if (pending !== request) return;
      pending.playTimer = null;
      if (document.hidden || window.__whatrustLocked || !viewer.isConnected ||
          document.querySelector(viewerSelector) !== viewer) return cancel();
      if (viewer.querySelector(videoSelector) !== video || video.currentSrc !== source) return check();
      if (!readyToPlay(video)) return;
      request.inFlight = true;
      function retryLater() {
        if (pending !== request) return;
        if (!request.reportedFailure) {
          note("play request rejected; waiting to retry");
          request.reportedFailure = true;
        }
        request.inFlight = false;
        request.retryTimer = setTimeout(() => {
          request.retryTimer = null;
          check();
        }, 5000);
      }
      try {
        Promise.resolve(video.play()).then(() => {
          if (pending === request) cancel();
        }, retryLater);
      } catch (_) { retryLater(); }
    }, 50);
  }

  function start(viewer) {
    const observer = new MutationObserver(check);
    const request = pending = {
      observer, viewer, video: null, source: "", inFlight: false, playTimer: null, retryTimer: null,
      pollTimer: null, expireTimer: null, diagnosticTimer: null, reportedFailure: false,
    };
    note(viewer ? "viewer play requested" : "thumbnail selected");
    request.diagnosticTimer = setTimeout(() => {
      if (pending !== request) return;
      const player = request.viewer?.querySelector(videoSelector);
      const count = request.viewer?.querySelectorAll("video").length || 0;
      note(`waiting viewer=${!!request.viewer} videos=${count} matched=${!!player} ` +
        `source=${!!player?.currentSrc} ready=${player?.readyState ?? -1} ` +
        `paused=${player?.paused ?? "unknown"} error=${player?.error?.code ?? 0}`);
    }, 15_000);
    // Downloads can take much longer than opening the viewer, but shouldn't
    // authorize playback forever if WhatsApp never finishes loading.
    request.expireTimer = setTimeout(() => { if (pending === request) cancel(); }, 300_000);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
    function poll() {
      if (pending !== request) return;
      check();
      if (pending === request) request.pollTimer = setTimeout(poll, 500);
    }
    poll();
  }

  document.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    const viewer = document.querySelector(viewerSelector);
    const target = event.target;
    const player = target.closest?.('[data-testid="media-video"]');
    const button = target.closest?.("button");
    const viewerPlay = viewer && viewer.contains(target) &&
      (target.closest?.(playSelector) || (button && button === player?.querySelector("button") &&
        player.querySelector("video")?.paused) ||
        (target instanceof HTMLVideoElement && target.paused));
    cancel();
    if (event.button !== 0 || document.hidden || window.__whatrustLocked) return;
    if (viewerPlay) return start(viewer);
    if (viewer) return;
    // An undownloaded video can display a download indicator instead of Play.
    // The video-content container itself identifies the video thumbnail.
    if (target.closest?.(previewSelector)) start(null);
  }, true);

  function mediaReady(event) {
    if (event.isTrusted && event.target instanceof HTMLVideoElement) check();
  }
  document.addEventListener("loadedmetadata", mediaReady, true);
  document.addEventListener("loadeddata", mediaReady, true);
  document.addEventListener("canplay", mediaReady, true);
  function mediaStarted(event) {
    if (event.isTrusted && event.target === pending?.viewer?.querySelector(videoSelector)) {
      note("playback started");
      cancel();
    }
  }
  document.addEventListener("playing", mediaStarted, true);
  // Observe keys before the viewer's capture handler consumes Space.
  window.addEventListener("keydown", (event) => {
    if (event.isTrusted && (["Escape", "ArrowLeft", "ArrowRight", " "].includes(event.key) || event.code === "Space")) cancel();
  }, true);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  });
})();
