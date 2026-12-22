// Give the WhatsApp video player all the space in its media stage, and give its
// speed button the same speeds as the Needs Attention popup.
(() => {
  "use strict";
  if (location.origin !== "https://web.whatsapp.com") return;

  const viewerSelector = ':is([data-testid="media-viewer-modal"], [data-animate-media-viewer])';
  const playerSelector = `${viewerSelector} [data-testid="media-video"]`;
  const fitAttribute = "data-wr-video-fit";
  const boxAttribute = "data-wr-video-box";
  const buttonSelector = 'button, [role="button"]';
  // WhatsApp's own steps go up from 1x; the slower speeds come after 2x.
  const speeds = [1, 1.25, 1.5, 1.75, 2, 0.5, 0.75];
  let active;
  const chosenSpeeds = new WeakMap();
  const resize = new ResizeObserver(fitVideo);

  function clearSize(fit) {
    fit.style.removeProperty("--wr-video-width");
    fit.style.removeProperty("--wr-video-height");
    fit.setAttribute(fitAttribute, "");
  }

  function fitVideo() {
    if (!active) return;
    const { player, box, fit } = active;
    if (active.waitingForMetadata) {
      clearSize(fit);
      return;
    }
    const video = player.querySelector("video");
    let width = video?.videoWidth;
    let height = video?.videoHeight;
    // WhatsApp writes a pixel-sized box with the ratio before metadata arrives.
    // After a source swap, wait for its new metadata so we don't reuse that ratio.
    if (!(width && height)) {
      width = box.style.width.endsWith("px") ? parseFloat(box.style.width) : 0;
      height = box.style.height.endsWith("px") ? parseFloat(box.style.height) : 0;
    }
    const scale = Math.min(fit.clientWidth / width, fit.clientHeight / height);
    if (!(width > 0 && height > 0 && scale > 0)) {
      clearSize(fit);
      return;
    }

    fit.style.setProperty("--wr-video-width", width * scale + "px");
    fit.style.setProperty("--wr-video-height", height * scale + "px");
    fit.setAttribute(fitAttribute, "sized");
  }

  function clearPlayer() {
    resize.disconnect();
    clearSize(active.fit);
    active.fit.removeAttribute(fitAttribute);
    active.box.removeAttribute(boxAttribute);
    active = undefined;
  }

  function usePlayer(player) {
    if (!player?.isConnected || player === active?.player) return;
    // WhatsApp puts the player inside an inline-sized box, then a flex fit
    // container. When present, the caption paragraph follows that container.
    const box = player.parentElement;
    const fit = box?.parentElement;
    if (box?.localName !== "div" || fit?.localName !== "div") return;
    const viewer = fit.closest(viewerSelector);
    if (!viewer || viewer === fit) return;

    if (active) clearPlayer();
    active = { player, box, fit };
    fit.setAttribute(fitAttribute, "");
    box.setAttribute(boxAttribute, "");
    fitVideo();
    resize.observe(fit);
  }

  function videoDimensionsChanged(event) {
    if (!(event.target instanceof HTMLVideoElement)) return;
    const player = event.target.closest(playerSelector);
    if (!player) return;
    // A newly loaded video starts from WhatsApp's speed again.
    if (event.type === "emptied") chosenSpeeds.delete(event.target);
    usePlayer(player);
    if (active?.player !== player) return;
    if (event.type === "emptied") {
      active.waitingForMetadata = true;
      clearSize(active.fit);
    } else {
      if (event.target.videoWidth && event.target.videoHeight) active.waitingForMetadata = false;
      fitVideo();
    }
  }

  // WhatsApp's speed button is recognized by its text alone, such as "1.0×".
  function speedText(button) {
    if (!/^\s*\d+(\.\d+)?\s*×\s*$/.test(button.textContent)) return null;
    let node = button;
    while (node && node.nodeType !== Node.TEXT_NODE) {
      node = Array.from(node.childNodes).find((child) => child.textContent.includes("×"));
    }
    return node || null;
  }

  function showSpeed(text, rate) {
    const label = (Number.isInteger(rate * 10) ? rate.toFixed(1) : rate.toFixed(2)) + "×";
    if (text.nodeValue !== label) text.nodeValue = label;
    // "0.75×" and the like would otherwise run into the volume button.
    if (text.parentElement) text.parentElement.style.fontSize = label.length > 4 ? "0.8em" : "";
  }

  // The controls are redrawn with WhatsApp's own idea of the speed, so put the
  // video's real rate back on the button.
  function syncSpeedButton(player) {
    const video = player.querySelector("video");
    if (!video?.playbackRate) return;
    for (const button of player.querySelectorAll(buttonSelector)) {
      const text = speedText(button);
      if (text) showSpeed(text, video.playbackRate);
    }
  }

  function onSpeedClick(event) {
    const button = event.target?.closest?.(buttonSelector);
    const player = button?.closest(playerSelector);
    const video = player?.querySelector("video");
    const text = video && speedText(button);
    if (!text) return;
    // WhatsApp only knows 1x, 1.5x and 2x, so it must not also act on the click.
    event.preventDefault();
    event.stopPropagation();
    const current = video.playbackRate || chosenSpeeds.get(video) || 1;
    video.playbackRate = speeds[(speeds.indexOf(current) + 1) % speeds.length];
    chosenSpeeds.set(video, video.playbackRate);
    showSpeed(text, video.playbackRate);
  }

  function speedChanged(event) {
    const player = event.target?.closest?.(playerSelector);
    if (!player) return;
    // WhatsApp goes back to its own 1x after buffering; keep the user's choice.
    const chosen = chosenSpeeds.get(event.target);
    if (chosen && event.target.playbackRate === 1) event.target.playbackRate = chosen;
    syncSpeedButton(player);
  }

  function onKeydown(event) {
    if ((event.key !== " " && event.code !== "Space") || event.altKey || event.ctrlKey ||
        event.metaKey || event.shiftKey || event.isComposing || event.defaultPrevented ||
        document.hidden || window.__whatrustLocked ||
        event.target?.isContentEditable ||
        event.target?.closest?.('input, textarea, select, button, a[href], [role="button"], [role="slider"], [contenteditable]:not([contenteditable="false"])')) return;
    const player = document.querySelector(playerSelector);
    const video = player?.querySelector("video");
    if (!video) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;

    // Use WhatsApp's own control when available so its playback manager sees
    // the user's action. Fall back to the media element if its controls changed.
    const action = video.paused || video.ended ? "media-play" : "media-pause";
    const control = player.querySelector(`[data-testid="${action}"], [data-icon="${action}"]`);
    const button = control?.closest?.('button, [role="button"]') || control;
    if (button?.click) button.click();
    else if (video.paused || video.ended) {
      try { video.play()?.catch?.(() => {}); } catch (_) {}
    }
    else video.pause();
  }

  function install() {
    const style = document.createElement("style");
    style.textContent = `
      [${fitAttribute}] + p { display: none !important; }
      [${fitAttribute}="sized"] > [${boxAttribute}] {
        width: var(--wr-video-width) !important;
        height: var(--wr-video-height) !important;
      }
      /* WhatsApp's empty control backdrop covers the entire video. Keep the
         controls' contrast at the edges without dimming the picture between. */
      ${playerSelector} span > div.x47corl:empty {
        background-color: transparent !important;
        background-image: linear-gradient(to bottom,
          rgba(11, 20, 26, .3), transparent 20%,
          transparent 80%, rgba(11, 20, 26, .3)) !important;
      }
    `;
    document.head.append(style);
    usePlayer(document.querySelector(playerSelector));

    // Inspect only added subtrees so chat updates do not trigger a full scan.
    new MutationObserver((records) => {
      if (active && (active.player.parentElement !== active.box || active.box.parentElement !== active.fit ||
          !active.player.isConnected || !active.player.matches(playerSelector))) clearPlayer();
      for (const { addedNodes } of records) {
        for (const node of addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE || !node.isConnected) continue;
          usePlayer(node.matches(playerSelector) ? node : node.querySelector(playerSelector));
        }
      }
      if (active && records.some(({ addedNodes }) => addedNodes.length)) syncSpeedButton(active.player);
    }).observe(document, { childList: true, subtree: true });
    document.addEventListener("loadedmetadata", videoDimensionsChanged, true);
    document.addEventListener("resize", videoDimensionsChanged, true);
    document.addEventListener("emptied", videoDimensionsChanged, true);
    document.addEventListener("keydown", onKeydown, true);
    document.addEventListener("click", onSpeedClick, true);
    document.addEventListener("ratechange", speedChanged, true);
  }

  if (document.head) install();
  else document.addEventListener("DOMContentLoaded", install, { once: true });
})();
