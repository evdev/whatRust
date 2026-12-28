// Render WhatsApp's message-video floater in a separate whatRust window. The
// news reader plays its videos in the same window.
(() => {
  "use strict";
  if (location.origin !== "https://web.whatsapp.com") return;

  const controllerModule = "WAWebPipController";
  const playerModule = "WAWebPipFloatingMsgVideoPlayer.react";
  const dashModule = "useWAWebPipMsgVideoTagDash";
  const intersectionModule = "observeIntersection";
  const popupUrlPrefix = "about:blank#whatrust-video-popout-";
  let active;

  function clear(entry) {
    if (active !== entry) return false;
    active = undefined;
    window.__wrMediaInterruption?.popoutClosed();
    entry.observer.disconnect();
    clearTimeout(entry.mountTimer);
    dropOwn(entry);
    return true;
  }

  // A video of the news reader, which WhatsApp's player knows nothing about.
  function dropOwn(entry) {
    const own = entry.own;
    if (!own) return;
    entry.own = null;
    try { own.video.pause(); own.video.remove(); } catch (_) { /* the window is gone */ }
    URL.revokeObjectURL(own.url);
  }

  const ownController = { closePiP() {} };

  /* Play a video file in the pop-out window, replacing the one that is there.
   * Resolves to false when no window could be opened. */
  let retry;
  window.__wrVideoPopoutPlay = async (blob, state) => {
    if (playOwn(blob, state)) return true;
    if (window.__whatrustLocked) return false;
    // The engine blocks a window that no click asked for, and its own picture
    // in picture button doesn't count as one. Rust can run the script instead.
    return new Promise((resolve) => {
      const finish = (opened) => { clearTimeout(timer); retry = undefined; resolve(opened); };
      const timer = setTimeout(finish, 3_000, false);
      retry?.(false);
      retry = (run) => finish(run && playOwn(blob, state));
      window.__TAURI__?.core?.invoke("open_video_popout").catch(() => finish(false));
    });
  };
  window.__wrVideoPopoutRetry = () => retry?.(true);

  function playOwn(blob, { time = 0, rate = 1, volume = 1, muted = false, paused = false } = {}) {
    if (window.__whatrustLocked) return false;
    if (active?.window.closed) window.__wrVideoPopoutClosed(active.id);
    const entry = active || openWindow(ownController);
    if (!entry) return false;
    active = entry;
    const previous = entry.accepted && !entry.own ? entry.controller : null;
    dropOwn(entry);
    const url = URL.createObjectURL(blob);
    const video = entry.window.document.createElement("video");
    Object.assign(entry, { controller: ownController, accepted: true, playback: null, handoff: null, own: { url, video } });
    video.controls = true;
    video.disablePictureInPicture = true;
    video.playsInline = true;
    // Above WhatsApp's player until React has removed that one.
    video.style.zIndex = "1";
    video.addEventListener("loadedmetadata", () => {
      if (time > 0) video.currentTime = time;
      video.playbackRate = rate;
      if (!paused) video.play()?.catch?.(() => {});
    }, { once: true });
    video.volume = volume;
    video.muted = muted;
    video.src = url;
    entry.host.prepend(video);
    try { previous?.closePiP(); } catch (_) { /* its player is already gone */ }
    entry.window.focus();
    return true;
  }

  // WhatsApp's player takes over a window that shows a news reader video.
  function handOver(entry, controller) {
    entry.mounted = false;
    entry.accepted = false;
    entry.controller = controller;
    dropOwn(entry);
    clearTimeout(entry.mountTimer);
    entry.mountTimer = setTimeout(() => entry.abandon(true), 15_000);
    return entry;
  }

  window.__wrVideoPopoutOpen = () => !!active;
  // Pause whichever video the window shows.
  window.__wrVideoPopoutPause = () => {
    try { (active?.own?.video || active?.playback || active?.host.querySelector("video"))?.pause(); }
    catch (_) { /* the window is closing */ }
  };

  function closeWindow(id) {
    window.__TAURI__?.core?.invoke("close_video_popout", { id }).catch(() => {});
  }

  // The native window's close button also ends playback in WhatsApp's manager.
  window.__wrVideoPopoutClosed = (id) => {
    const entry = active;
    if (entry && entry.id === id && clear(entry) && entry.accepted) entry.controller.closePiP();
  };

  function openWindow(controller) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0")).join("");
    let entry, interruptionOpened = false;
    try {
      const popup = window.open(popupUrlPrefix + id, "_blank", "popup,width=720,height=480");
      if (!popup) return;
      const doc = popup.document;
      window.__wrInstallPopupVideoMedia?.(popup);
      const host = doc.createElement("div");
      const style = doc.createElement("style");
      const privacyStyle = doc.createElement("style");
      style.textContent = `
        html, body { margin: 0; background: #000; color-scheme: dark; }
        #player { visibility: hidden; }
        #player > * {
          position: fixed !important; inset: 0 !important; width: 100% !important; height: 100% !important;
          transform: none !important;
        }
        #player video {
          position: fixed !important; inset: 0 !important; width: 100% !important; height: 100% !important;
          visibility: visible !important; object-fit: contain !important;
        }
      `;
      host.id = "player";
      doc.head.append(style, privacyStyle);
      doc.body.replaceChildren(host);

      entry = { id, window: popup, host, controller, mounted: false, accepted: false };
      window.__wrMediaInterruption?.popoutOpened();
      interruptionOpened = true;
      host.addEventListener("playing", ({ target }) => {
        if (target.localName === "video") window.__wrMediaInterruption?.popoutPlaying();
      }, true);
      function togglePlayback() {
        if (active !== entry || window.__whatrustLocked) return;
        const video = host.querySelector("video");
        if (!video) return;
        // The WhatsApp player marks these calls as user-initiated, so its
        // autoplay manager respects a pause requested from the pop-out.
        const player = entry.playback || video;
        if (video.ended || (entry.playback?.getPaused?.() ?? video.paused)) {
          if (video.ended && entry.playback?.setCurrentTime) entry.playback.setCurrentTime(0);
          player.play()?.catch?.(() => {});
        } else {
          player.pause();
        }
      }
      function syncNativePlayback(event) {
        const video = event.target;
        const player = entry.playback;
        if (active !== entry || window.__whatrustLocked || !doc.hasFocus() || !event.isTrusted ||
            !player?.getPaused || video !== host.querySelector("video") || !video.controls ||
            video.readyState === 0 || video.ended || video.seeking) return;
        const paused = event.type === "pause";
        if (video.paused !== paused || player.getPaused() === paused) return;
        // The browser's controls change the media element directly. Forward
        // that change before WhatsApp's own media listener handles the event,
        // so its autoplay manager records a user request and honors Pause.
        if (paused) player.pause();
        else player.play()?.catch?.(() => {});
      }
      host.addEventListener("pause", syncNativePlayback, true);
      host.addEventListener("play", syncNativePlayback, true);
      popup.addEventListener("keydown", (event) => {
        if (event.key !== " " || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            event.isComposing || !doc.hasFocus() ||
            event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) togglePlayback();
      }, true);
      function applyPrivacy() {
        const css = window.__whatrustPrivacy?.videoPopoutCss?.() ?? "";
        if (privacyStyle.textContent !== css) privacyStyle.textContent = css;
      }
      applyPrivacy();
      for (const type of ["mousemove", "mousedown", "keydown", "wheel", "touchstart"]) {
        popup.addEventListener(type, () => window.__whatrustPrivacy?.onActivity?.(), true);
      }
      host.addEventListener("loadedmetadata", ({ target }) => {
        const handoff = entry.handoff;
        if (target.localName === "video" && handoff && handoff.resumeAt > 0) {
          target.currentTime = handoff.resumeAt;
          handoff.resumeAt = 0;
        }
      }, true);
      const abandon = (stopPlayback = false) => {
        if (!clear(entry)) return;
        try { if (stopPlayback && entry.accepted) entry.controller.closePiP(); }
        finally { closeWindow(id); }
      };
      entry.abandon = abandon;
      entry.observer = new MutationObserver(() => {
        applyPrivacy();
        if (host.childElementCount) {
          entry.mounted = true;
          clearTimeout(entry.mountTimer);
          // Keep the browser's auto-hiding media controls.
          for (const video of host.querySelectorAll("video")) video.controls = true;
        } else if (entry.mounted) {
          abandon();
        }
      });
      entry.observer.observe(host, { childList: true, subtree: true });
      entry.observer.observe(document.documentElement, {
        attributes: true, attributeFilter: ["data-wr-privacy", "data-wr-idle"],
      });
      entry.mountTimer = setTimeout(() => abandon(true), 15_000);
      return entry;
    } catch (_) {
      entry?.observer?.disconnect();
      clearTimeout(entry?.mountTimer);
      if (interruptionOpened) window.__wrMediaInterruption?.popoutClosed();
      closeWindow(id);
    }
  }

  function patchModule(name, exports, importAll) {
    if (name === intersectionModule && typeof exports.default === "function") {
      const observe = exports.default;
      exports.default = function observePopupIntersection(target, callback, options) {
        const view = target?.ownerDocument?.defaultView;
        if (!view || view !== active?.window || !(target instanceof view.Element)) {
          return observe.apply(this, arguments);
        }
        // WhatsApp checks `instanceof Element` in the opener and treats other
        // values as React fragments. Observe popup elements in their own viewport.
        const observer = new view.IntersectionObserver((entries) => {
          for (const entry of entries) callback(entry);
        }, {
          ...options,
          root: options?.root?.ownerDocument === target.ownerDocument ? options.root : null,
        });
        observer.observe(target);
        return { remove: () => observer.disconnect() };
      };
    } else if (name === controllerModule) {
      const controller = exports.default;
      if (typeof controller?.openPiP !== "function") return;
      const open = controller.openPiP;
      controller.openPiP = function (...args) {
        if (window.__whatrustLocked) return false;
        if (active?.window.closed) window.__wrVideoPopoutClosed(active.id);
        const entry = !active ? openWindow(controller) : active.own ? handOver(active, controller) : undefined;
        if (entry) active = entry;
        const destination = active;
        const previousHandoff = destination?.handoff;
        if (destination) {
          destination.handoff = args[3]?.portableVideoID ? {
            id: args[3].portableVideoID,
            resumeAt: Number.isFinite(args[1]) ? args[1] : 0,
          } : null;
        }
        let opened;
        try {
          opened = open.apply(this, args);
          if (opened && destination) {
            destination.accepted = true;
            destination.window.focus();
          }
          return opened;
        } finally {
          if (!opened && destination) destination.handoff = previousHandoff;
          if (!opened && entry && clear(entry)) closeWindow(entry.id);
        }
      };
    } else if (name === dashModule && typeof exports.default === "function") {
      const useDash = exports.default;
      exports.default = function usePopupDash(options) {
        const config = useDash(options);
        if (!active?.handoff || options.dashMode?.portalingFromVideoID !== active.handoff.id) return config;
        // A regular window has a different document. Start a new DASH player
        // there, since moving the old media element can discard its decoder.
        return { ...config, portalingEnabled: false, portalingFromVideoID: null };
      };
    } else if (name === playerModule && typeof exports.default === "function") {
      const Player = exports.default;
      const { createElement, useCallback } = importAll("react");
      const { createPortal } = importAll("ReactDOM");
      if (typeof createElement !== "function" || typeof useCallback !== "function" ||
          typeof createPortal !== "function") return;
      exports.default = function VideoPopout(props) {
        const entry = active;
        const originalRef = props.onRefSet;
        const onRefSet = useCallback((player) => {
          if (entry && active === entry && !entry.own) {
            entry.playback = typeof player?.play === "function" && typeof player?.pause === "function" ? player : null;
          }
          originalRef?.(player);
        }, [entry, originalRef]);
        if (!entry || entry.window.closed) return createElement(Player, props);
        // Skip the in-page zoom from the chat thumbnail. Its coordinates are
        // measured in the opener, and its transform can clip the video here.
        const player = createElement(Player, { ...props, animationStartStyle: undefined, onRefSet });
        return createPortal(player, entry.host);
      };
    }
  }

  // Chain the optional app-banner hook on __d when it was installed first.
  const previous = Object.getOwnPropertyDescriptor(window, "__d");
  if (previous?.configurable === false) return;
  let define = window.__d;
  const setDefine = (next) => {
    const wrapped = typeof next !== "function" ? next : function (name, deps, factory, ...rest) {
      if ([controllerModule, playerModule, dashModule, intersectionModule].includes(name) && typeof factory === "function") {
        const original = factory;
        factory = function (...args) {
          const result = original.apply(this, args);
          try { patchModule(name, args[6], args[3]); } catch (_) { /* use the in-page player */ }
          return result;
        };
      }
      return next.call(this, name, deps, factory, ...rest);
    };
    if (previous?.set) previous.set.call(window, wrapped);
    else define = wrapped;
  };
  Object.defineProperty(window, "__d", {
    configurable: true,
    get: () => previous?.get ? previous.get.call(window) : define,
    set: setDefine,
  });
  if (define) setDefine(define);
})();
