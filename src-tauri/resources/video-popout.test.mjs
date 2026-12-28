import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("./video-popout.js", import.meta.url), "utf8");
const upsell = readFileSync(new URL("./upsell.js", import.meta.url), "utf8");
const controllerName = "WAWebPipController";
const rendererName = "WAWebPipFloatingMsgVideoPlayer.react";

function setup({ popupAllowed = true, allowPlayback = true, failPopupSetup = false, onInvoke } = {}) {
  const opened = [];
  const invoked = [];
  const video = { controls: false, localName: "video", currentTime: 0, paused: false };
  const listeners = new Map();
  const popupListeners = new Map();
  const styles = [];
  const timers = new Map();
  let timerId = 0;
  let mutates, closed = 0, windowsOpened = 0;
  const urls = [];
  const own = () => {
    const events = new Map();
    return { localName: "video", style: {}, currentTime: 0, paused: true,
      addEventListener: (type, listener) => events.set(type, listener),
      ready: () => events.get("loadedmetadata")(),
      play() { this.paused = false; }, pause() { this.paused = true; },
      remove() { host.children = host.children.filter((child) => child !== this); host.childElementCount--; } };
  };
  const host = {
    children: [],
    prepend: (child) => { host.children.unshift(child); host.childElementCount++; },
    childElementCount: 0,
    querySelector: () => host.childElementCount ? video : null,
    querySelectorAll: () => [video],
    addEventListener: (type, listener) => listeners.set(type, listener),
  };
  const popup = {
    closed: false,
    focus() {},
    addEventListener(type, listener) {
      if (failPopupSetup) throw new Error("popup is unavailable");
      const previous = popupListeners.get(type);
      popupListeners.set(type, (event) => { previous?.(event); listener(event); });
    },
    document: {
      hasFocus: () => true,
      head: { append: (...nodes) => styles.push(...nodes) },
      body: { replaceChildren: (child) => assert.equal(child, host) },
      createElement: (name) => name === "div" ? host : name === "video" ? own() : {},
    },
  };
  const window = {
    __WR_LANG: "en",
    open(...args) { opened.push(args); return window.allowPopup ?? popupAllowed ? popup : null; },
    __TAURI__: { core: { invoke: async (command, args) => { invoked.push([command, args?.id]); onInvoke?.(command); } } },
  };
  const context = {
    window, location: { origin: "https://web.whatsapp.com" },
    document: { documentElement: {} },
    crypto: { getRandomValues: (bytes) => bytes.fill(++windowsOpened) },
    setTimeout: (fn, _, ...args) => { const id = ++timerId; timers.set(id, () => fn(...args)); return id; },
    clearTimeout: (id) => timers.delete(id),
    URL: { createObjectURL: () => { urls.push("blob:" + urls.length); return urls.at(-1); },
      revokeObjectURL: (url) => urls.splice(urls.indexOf(url), 1) },
    MutationObserver: class {
      constructor(callback) { mutates = callback; }
      observe() {}
      disconnect() {}
    },
  };
  runInNewContext(upsell, context);
  runInNewContext(script, context);
  const modules = new Map([
    ["react", { createElement: (component, props) => component(props), useCallback: (callback) => callback }],
    ["ReactDOM", { createPortal: (node, target) => ({ node, target }) }],
  ]);
  window.__d = (name, _, factory) => {
    const exports = {};
    factory(null, null, null, (id) => modules.get(id), null, null, exports);
    modules.set(name, exports);
  };
  const register = (name, factory) => window.__d(name, [], (...args) => factory(args[6]));
  register(controllerName, (exports) => {
    exports.default = {
      openPiP: () => allowPlayback,
      closePiP: () => closed++,
    };
  });
  register(rendererName, (exports) => { exports.default = (props) => props; });
  const { openPiP } = modules.get(controllerName).default;
  const render = modules.get(rendererName).default;
  function mount(count) {
    host.childElementCount = count;
    mutates();
  }
  const loadMetadata = () => listeners.get("loadedmetadata")({ target: video });
  return { popup, window, opened, invoked, video, host, openPiP, render, mount, register, modules, loadMetadata,
    popupListeners, styles, listeners, urls, closed: () => closed, timeout: () => { for (const [id, fn] of timers) { timers.delete(id); fn(); } } };
}

test("message video playback renders into one native pop-out and torn-down playback closes it", () => {
  const h = setup();
  const player = { time: 17 };
  assert.equal(h.openPiP(), true);
  assert.match(h.opened[0][0], /^about:blank#whatrust-video-popout-[a-f0-9]{32}$/);
  assert.equal(h.opened[0][1], "_blank");
  const portal = h.render(player);
  assert.equal(portal.node.time, player.time);
  assert.equal(portal.target, h.host);
  h.mount(1);
  assert.equal(h.video.controls, true);
  h.timeout();
  assert.equal(h.closed(), 0, "mounting cancels the loading timeout");
  h.openPiP();
  assert.equal(h.opened.length, 1);
  h.mount(0);
  assert.deepEqual(h.invoked, [["close_video_popout", h.opened[0][0].slice(-32)]]);
  assert.equal(h.render(player), player);
});

test("the desktop Close button ends the WhatsApp floater once", () => {
  const h = setup();
  h.openPiP();
  h.mount(1);
  h.popup.closed = true;
  const id = h.opened[0][0].slice(-32);
  h.window.__wrVideoPopoutClosed(id);
  h.window.__wrVideoPopoutClosed(id);
  assert.equal(h.closed(), 1);
  assert.deepEqual(h.invoked, []);
});

test("a blocked pop-out falls back to the in-page player", () => {
  const h = setup({ popupAllowed: false });
  assert.equal(h.openPiP(), true);
  const player = {};
  assert.equal(h.render(player), player);
});

test("playback refused by WhatsApp closes the unused pop-out and lock blocks opening", () => {
  const h = setup({ allowPlayback: false });
  assert.equal(h.openPiP(), false);
  assert.deepEqual(h.invoked, [["close_video_popout", h.opened[0][0].slice(-32)]]);
  h.window.__whatrustLocked = true;
  assert.equal(h.openPiP(), false);
  assert.equal(h.opened.length, 1);
});

test("closing a still-loading pop-out cancels its accepted playback", () => {
  const h = setup();
  assert.equal(h.openPiP(), true);
  h.window.__wrVideoPopoutClosed(h.opened[0][0].slice(-32));
  assert.equal(h.closed(), 1);
  const props = {};
  assert.equal(h.render(props), props);
});

test("a pop-out that never mounts stops accepted playback before closing", () => {
  const h = setup();
  h.openPiP();
  const id = h.opened[0][0].slice(-32);
  h.timeout();
  assert.equal(h.closed(), 1);
  assert.deepEqual(h.invoked, [["close_video_popout", id]]);
  h.window.__wrVideoPopoutClosed(id);
  assert.equal(h.closed(), 1);
});

test("failed pop-out setup releases media interruption before falling back", () => {
  const h = setup({ failPopupSetup: true });
  const calls = [];
  h.window.__wrMediaInterruption = { popoutOpened: () => calls.push("opened"), popoutClosed: () => calls.push("closed") };
  assert.equal(h.openPiP(), true);
  assert.deepEqual(calls, ["opened", "closed"]);
  assert.equal(h.invoked[0][0], "close_video_popout");
  const props = {};
  assert.equal(h.render(props), props);
});

test("a late close notification cannot cancel a newer pop-out", () => {
  const h = setup();
  h.openPiP();
  const first = h.opened[0][0].slice(-32);
  h.mount(1);
  h.mount(0);
  h.openPiP();
  const newer = h.opened[1][0].slice(-32);
  assert.notEqual(first, newer);
  h.window.__wrVideoPopoutClosed(first);
  assert.equal(h.render({}).target, h.host);
  assert.equal(h.closed(), 0);
  h.window.__wrVideoPopoutClosed(newer);
  assert.equal(h.closed(), 1);
});

test("a native pop-out skips the thumbnail animation from the opener's coordinates", () => {
  const h = setup();
  const props = { animationStartStyle: { left: 140, bottom: 32 }, startTime: 10 };
  assert.equal(h.render(props), props);
  h.openPiP();
  const { node } = h.render(props);
  assert.equal(node.animationStartStyle, undefined);
  assert.equal(node.startTime, 10);
});

test("the live pop-out picks up privacy changes and reports activity", () => {
  const h = setup();
  let css = "blur on", activity = 0;
  h.window.__whatrustPrivacy = { videoPopoutCss: () => css, onActivity: () => activity++ };
  h.openPiP();
  assert.equal(h.styles[1].textContent, "blur on");
  css = "";
  h.mount(1);
  assert.equal(h.styles[1].textContent, "");
  h.popupListeners.get("mousemove")();
  assert.equal(activity, 1);
});

test("the original controls and Space use the current WhatsApp playback controller", () => {
  const h = setup();
  const calls = [];
  let controllerPaused = false;
  const ref = {
    getPaused: () => controllerPaused,
    pause() { calls.push("pause"); controllerPaused = h.video.paused = true; },
    play() { calls.push("play"); controllerPaused = h.video.paused = false; },
  };
  h.openPiP();
  const { node } = h.render({ onRefSet: (player) => assert.equal(player, ref) });
  node.onRefSet(ref);
  h.mount(1);
  assert.equal(h.video.controls, true);
  assert.doesNotMatch(h.styles[0].textContent, /media-controls-play-button|playback-toggle/);
  const native = (type, isTrusted = true) => h.listeners.get(type)({ type, target: h.video, isTrusted });
  h.video.paused = true;
  native("pause", false);
  assert.deepEqual(calls, []);
  native("pause");
  native("pause");
  assert.deepEqual(calls, ["pause"], "forward the browser pause just once");
  h.video.paused = false;
  native("play");
  assert.deepEqual(calls, ["pause", "play"]);

  let prevented = 0;
  const key = { key: " ", preventDefault: () => prevented++, stopPropagation() {} };
  const press = h.popupListeners.get("keydown");
  press({ ...key, ctrlKey: true });
  h.popup.document.hasFocus = () => false;
  press(key);
  assert.equal(prevented, 0);
  h.popup.document.hasFocus = () => true;
  press(key);
  press({ ...key, repeat: true });
  assert.equal(prevented, 2, "prevent the browser's default Space action even on repeats");
  native("pause");
  assert.deepEqual(calls, ["pause", "play", "pause"], "Space pauses once and the resulting video event is ignored");
});

test("WhatsApp observes real popup elements in the popup realm and leaves React fragments alone", () => {
  const h = setup();
  class MainElement {}
  h.popup.Element = class PopupElement {};
  h.popup.document.defaultView = h.popup;
  const target = new h.popup.Element();
  target.ownerDocument = h.popup.document;
  let observed, notify, settings, disconnected = false;
  h.popup.IntersectionObserver = class {
    constructor(callback, options) { notify = callback; settings = options; }
    observe(element) { observed = element; }
    disconnect() { disconnected = true; }
  };
  h.register("observeIntersection", (exports) => {
    exports.default = (element) => element instanceof MainElement ? "main" : element.observeUsing();
  });
  h.openPiP();
  const observe = h.modules.get("observeIntersection").default;
  assert.equal(observe(new MainElement()), "main");
  assert.equal(observe({ observeUsing: () => "fragment" }), "fragment");
  let delivered;
  const observer = observe(target, (entry) => { delivered = entry; }, { root: new MainElement(), threshold: 0.5 });
  assert.equal(observed, target);
  assert.equal(settings.root, null);
  assert.equal(settings.threshold, 0.5);
  const entry = { target, isIntersecting: true };
  notify([entry]);
  assert.equal(delivered, entry);
  observer.remove();
  assert.equal(disconnected, true);
});

test("the optional WhatsApp app-banner hook still receives its module", () => {
  const h = setup();
  const name = "WAWebDesktopUpsellUtils";
  h.register(name, (exports) => { exports.getUserDesktopOs = () => "windows"; });
  assert.equal(h.modules.get(name).getUserDesktopOs(), null);
});

test("a streamed video uses a fresh player in the popup and resumes at the handoff time", () => {
  const h = setup();
  const name = "useWAWebPipMsgVideoTagDash";
  const original = { dashManifestXml: "manifest", portalingEnabled: true, portalingFromVideoID: "video-1" };
  h.register(name, (exports) => { exports.default = () => original; });
  const useDash = h.modules.get(name).default;
  const popupOptions = { dashMode: { portalingFromVideoID: "video-1" } };
  assert.equal(useDash(popupOptions), original);
  h.openPiP({}, 17, null, { portableVideoID: "video-1" });
  assert.equal(useDash({ dashMode: { portalingFromVideoID: "video-2" } }), original);
  const config = useDash(popupOptions);
  assert.equal(config.dashManifestXml, "manifest");
  assert.equal(config.portalingEnabled, false);
  assert.equal(config.portalingFromVideoID, null);
  h.loadMetadata();
  assert.equal(h.video.currentTime, 17);
  h.video.currentTime = 19;
  h.loadMetadata();
  assert.equal(h.video.currentTime, 19);
});

test("a news reader video plays in the same window, from where it was", async () => {
  const h = setup();
  assert.equal(await h.window.__wrVideoPopoutPlay({}, { time: 12, rate: 1.5, volume: 0.4, muted: true }), true);
  assert.match(h.opened[0][0], /^about:blank#whatrust-video-popout-[a-f0-9]{32}$/);
  const [film] = h.host.children;
  film.ready();
  assert.deepEqual([film.currentTime, film.playbackRate, film.volume, film.muted, film.paused], [12, 1.5, 0.4, true, false]);
  await h.window.__wrVideoPopoutPlay({}, { paused: true });
  const [next] = h.host.children;
  next.ready();
  assert.equal(h.opened.length, 1, "the next video reuses the window");
  assert.equal(h.host.children.length, 1);
  assert.equal(film.paused, true);
  assert.equal(next.paused, true, "a paused video stays paused");
  assert.equal(h.urls.length, 1);
  h.window.__wrVideoPopoutClosed(h.opened[0][0].slice(-32));
  assert.equal(h.urls.length, 0);
  assert.equal(h.window.__wrVideoPopoutOpen(), false);
  assert.equal(h.closed(), 0, "WhatsApp's player was not involved");
});

test("no window for a news reader video while locked or when it is blocked", async () => {
  const blocked = setup({ popupAllowed: false });
  const pending = blocked.window.__wrVideoPopoutPlay({});
  blocked.window.__wrVideoPopoutRetry();
  assert.equal(await pending, false);
  const h = setup();
  h.window.__whatrustLocked = true;
  assert.equal(await h.window.__wrVideoPopoutPlay({}), false);
  assert.equal(h.opened.length, 0);
});

test("WhatsApp and the news reader take the pop-out window over from each other", async () => {
  const h = setup();
  h.openPiP();
  h.mount(1);
  await h.window.__wrVideoPopoutPlay({});
  assert.equal(h.closed(), 1, "WhatsApp's playback ends");
  h.mount(1); // React removes WhatsApp's player; the reader's video stays.
  assert.equal(h.window.__wrVideoPopoutOpen(), true);
  const [film] = h.host.children;

  assert.equal(h.openPiP(), true);
  assert.equal(film.paused, true);
  assert.equal(h.host.children.length, 0);
  h.mount(0);
  assert.equal(h.window.__wrVideoPopoutOpen(), true, "the empty window waits for WhatsApp's player");
  assert.equal(h.render({}).target, h.host);
  h.mount(1);
  assert.equal(h.opened.length, 1);
  assert.deepEqual(h.invoked, []);
  h.window.__wrVideoPopoutClosed(h.opened[0][0].slice(-32));
  assert.equal(h.closed(), 2);
});

test("a story read aloud can pause the video in the window", async () => {
  const h = setup();
  h.window.__wrVideoPopoutPause();
  await h.window.__wrVideoPopoutPlay({});
  const [film] = h.host.children;
  film.ready();
  assert.equal(film.paused, false);
  h.window.__wrVideoPopoutPause();
  assert.equal(film.paused, true);
});

test("Rust runs the script again when the engine blocks a window no click asked for", async () => {
  const h = setup({ popupAllowed: false, onInvoke: (command) => {
    assert.equal(command, "open_video_popout");
    h.window.allowPopup = true;
    h.window.__wrVideoPopoutRetry();
  } });
  assert.equal(await h.window.__wrVideoPopoutPlay({}, { time: 3 }), true);
  assert.equal(h.opened.length, 2);
  assert.equal(h.host.children.length, 1);
  h.window.__wrVideoPopoutRetry();
  assert.equal(h.opened.length, 2, "one retry only");

  const silent = setup({ popupAllowed: false });
  const pending = silent.window.__wrVideoPopoutPlay({});
  silent.timeout();
  assert.equal(await pending, false);
});
