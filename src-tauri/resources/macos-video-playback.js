// Keep the Play click when WhatsApp opens its viewer before the video is ready.
(() => {
  "use strict";
  if (location.origin !== "https://web.whatsapp.com") return;

  const viewerSelector = '[data-testid="media-viewer-modal"], [data-animate-media-viewer]';
  const videoSelector = '[data-testid="media-video"] video';
  const previewSelector = '[data-testid="video-content"]';
  const playSelector = '[data-testid="media-play"], [data-icon="media-play"]';
  let pending;

  function cancel() {
    if (!pending) return;
    pending.observer.disconnect();
    clearTimeout(pending.openTimer);
    clearTimeout(pending.playTimer);
    pending = null;
  }

  function readyToPlay(video) {
    return video?.isConnected && video.currentSrc.startsWith("blob:" + location.origin + "/") &&
      video.readyState >= HTMLMediaElement.HAVE_METADATA && video.paused &&
      video.currentTime === 0 && !video.ended && !video.error;
  }

  function check() {
    if (!pending) return;
    if (document.hidden || window.__whatrustLocked) return cancel();
    if (!pending.viewer) {
      pending.viewer = document.querySelector(viewerSelector);
      if (!pending.viewer) return;
      clearTimeout(pending.openTimer);
    }
    const viewer = pending.viewer;
    if (!viewer.isConnected) return cancel();

    const video = viewer.querySelector(videoSelector);
    if (!readyToPlay(video) || pending.playTimer) return;
    const source = video.currentSrc;
    // Give WhatsApp's player a turn to react to the new source and start first.
    pending.playTimer = setTimeout(() => {
      pending.playTimer = null;
      if (document.hidden || window.__whatrustLocked || !viewer.isConnected) return cancel();
      if (viewer.querySelector(videoSelector) !== video || video.currentSrc !== source) return check();
      if (!readyToPlay(video)) return;
      cancel();
      video.play().catch(() => {});
    }, 50);
  }

  document.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    cancel();
    if (event.button !== 0 || document.hidden || window.__whatrustLocked ||
        document.querySelector(viewerSelector)) return;
    const preview = event.target.closest?.(previewSelector);
    if (!preview?.querySelector(playSelector)) return;

    const observer = new MutationObserver(check);
    pending = { observer, openTimer: setTimeout(cancel, 10_000), playTimer: null, viewer: null };
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }, true);

  function mediaReady(event) {
    if (event.isTrusted && event.target instanceof HTMLVideoElement) check();
  }
  document.addEventListener("loadedmetadata", mediaReady, true);
  document.addEventListener("canplay", mediaReady, true);
  document.addEventListener("playing", (event) => {
    if (event.isTrusted && event.target === pending?.viewer?.querySelector(videoSelector)) cancel();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.isTrusted && ["Escape", "ArrowLeft", "ArrowRight", " "].includes(event.key)) cancel();
  }, true);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  });
})();
