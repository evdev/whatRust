import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("./video-viewer.js", import.meta.url), "utf8");
const marker = "data-wr-video-fit";

function setup() {
  const listeners = new Map();
  let notify, resize, observed, currentPlayer;
  class Video {
    videoWidth = 0;
    videoHeight = 0;
    closest(selector) { return this.player.inViewer ? this.player : null; }
  }
  const document = {
    head: { append() {} },
    createElement: () => ({}),
    querySelector: () => currentPlayer || null,
    addEventListener: (type, callback) => listeners.set(type, callback),
  };
  runInNewContext(script, {
    location: { origin: "https://web.whatsapp.com" }, document,
    window: {},
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, HTMLVideoElement: Video,
    MutationObserver: class {
      constructor(callback) { notify = callback; }
      observe() {}
    },
    ResizeObserver: class {
      constructor(callback) { resize = callback; }
      observe(element) { observed = element; }
      disconnect() { observed = undefined; }
    },
  });

  function addPlayer({ inViewer = true, width = "160px", height = "90px" } = {}) {
    const attributes = new Map();
    const properties = new Map();
    const video = new Video();
    const player = {
      inViewer, isConnected: true, nodeType: 1,
      matches(selector) {
        assert.match(selector, /media-viewer-modal.*media-video/);
        return this.inViewer;
      },
      querySelector: (selector) => selector === "video" ? video : player.control || null,
      querySelectorAll: () => player.buttons || [],
    };
    const fit = {
      localName: "div",
      clientWidth: 1000, clientHeight: 600,
      closest: () => player.inViewer ? {} : null,
      style: {
        setProperty: (key, value) => properties.set(key, value),
        removeProperty: (key) => properties.delete(key),
      },
      setAttribute: (key, value) => attributes.set(key, value),
      removeAttribute: (key) => attributes.delete(key),
    };
    const box = { localName: "div", parentElement: fit, style: { width, height }, setAttribute() {}, removeAttribute() {} };
    player.parentElement = box;
    video.player = player;
    if (inViewer) currentPlayer = player;
    notify([{ addedNodes: [player] }]);
    const size = () => [properties.get("--wr-video-width"), properties.get("--wr-video-height")];
    return { attributes, box, fit, player, video, size };
  }

  return {
    addPlayer,
    click: (event) => listeners.get("click")(event),
    added: (node) => notify([{ addedNodes: [node] }]),
    resize: () => { if (observed) resize(); },
    media: (type, video) => listeners.get(type)({ type, target: video }),
    key: (event) => listeners.get("keydown")(event),
    removePlayer(player) {
      player.isConnected = false;
      if (currentPlayer === player) currentPlayer = null;
      notify([{ addedNodes: [] }]);
    },
  };
}

test("Space toggles the viewer video once and leaves typing and modified keys alone", () => {
  const h = setup();
  const { player, video } = h.addPlayer();
  const calls = [];
  video.paused = false;
  player.control = { click: () => calls.push("control") };
  const event = (extra = {}) => ({ key: " ", target: {}, preventDefault() { calls.push("prevent"); }, stopImmediatePropagation() { calls.push("stop"); }, ...extra });
  h.key(event());
  h.key(event({ repeat: true }));
  h.key(event({ target: { isContentEditable: true } }));
  h.key(event({ target: { closest: (selector) => selector.includes("button") ? {} : null } }));
  h.key(event({ metaKey: true }));
  h.key(event({ defaultPrevented: true }));
  assert.deepEqual(calls, ["prevent", "stop", "control", "prevent", "stop"]);

  player.control = null;
  video.pause = () => calls.push("pause");
  video.play = () => { calls.push("play"); return Promise.resolve(); };
  h.key(event());
  video.paused = true;
  h.key(event({ key: "Unidentified", code: "Space" }));
  assert.deepEqual(calls.slice(-6), ["prevent", "stop", "pause", "prevent", "stop", "play"]);
  video.play = () => { throw new Error("playback unavailable"); };
  assert.doesNotThrow(() => h.key(event()));
  h.removePlayer(player);
  const before = calls.length;
  h.key(event());
  assert.equal(calls.length, before);
});

test("a small landscape video fills the width even when there is no caption paragraph", () => {
  const { addPlayer } = setup();
  const { attributes, size } = addPlayer();
  assert.equal(attributes.get(marker), "sized");
  assert.deepEqual(size(), ["1000px", "562.5px"]);
});

test("metadata and viewer resizes fit a portrait video to the available dimensions", () => {
  const { addPlayer, media, resize } = setup();
  const { attributes, fit, video, size } = addPlayer({ width: "100%", height: "100%" });
  assert.equal(attributes.get(marker), "");
  video.videoWidth = 180;
  video.videoHeight = 320;
  media("loadedmetadata", video);
  assert.deepEqual(size(), ["337.5px", "600px"]);
  fit.clientWidth = 270;
  resize();
  assert.deepEqual(size(), ["270px", "480px"]);
});

test("leaving a video clears the layout, and chat videos never get it", () => {
  const { addPlayer, media, removePlayer } = setup();
  const viewer = addPlayer();
  const chat = addPlayer({ inViewer: false });
  media("loadedmetadata", chat.video);
  assert.equal(chat.attributes.has(marker), false);
  assert.equal(viewer.attributes.has(marker), true);

  removePlayer(viewer.player);
  assert.equal(viewer.attributes.has(marker), false);
  assert.deepEqual(viewer.size(), [undefined, undefined]);
});

test("reusing the same player for another source replaces its old aspect ratio", () => {
  const { addPlayer, media, resize } = setup();
  const { attributes, video, size } = addPlayer();
  assert.deepEqual(size(), ["1000px", "562.5px"]);
  media("emptied", video);
  resize();
  assert.deepEqual(size(), [undefined, undefined]);
  assert.equal(attributes.get(marker), "");
  video.videoWidth = 600;
  video.videoHeight = 800;
  media("loadedmetadata", video);
  assert.deepEqual(size(), ["450px", "600px"]);
});

test("resizing while a new source loads does not reuse the previous dimensions", () => {
  const { addPlayer, media, resize } = setup();
  const { attributes, video, size } = addPlayer();
  video.videoWidth = 160;
  video.videoHeight = 90;
  media("loadedmetadata", video);
  media("emptied", video);
  resize();
  assert.deepEqual(size(), [undefined, undefined]);
  assert.equal(attributes.get(marker), "");
  video.videoWidth = 600;
  video.videoHeight = 800;
  media("loadedmetadata", video);
  assert.deepEqual(size(), ["450px", "600px"]);
});

// A button shaped like WhatsApp's: the label sits in nested elements.
function speedButton(player, label = "1.0×") {
  const text = { nodeType: 3, nodeValue: label, get textContent() { return this.nodeValue; } };
  const span = { nodeType: 1, style: {}, childNodes: [text], get textContent() { return text.nodeValue; } };
  text.parentElement = span;
  const button = {
    nodeType: 1, childNodes: [span], get textContent() { return text.nodeValue; },
    closest: (selector) => selector.includes("media-video") ? player : button,
  };
  player.buttons = [button];
  return { button, text };
}

function press(h, target) {
  let stopped = false;
  h.click({ target, preventDefault() {}, stopPropagation() { stopped = true; } });
  return stopped;
}

test("WhatsApp's speed button steps through every speed", () => {
  const h = setup();
  const { player, video } = h.addPlayer();
  const { button, text } = speedButton(player);
  video.playbackRate = 1;
  const seen = [];
  for (let i = 0; i < 7; i++) {
    assert.equal(press(h, button), true);
    seen.push([video.playbackRate, text.nodeValue]);
  }
  assert.deepEqual(seen, [[1.25, "1.25×"], [1.5, "1.5×"], [1.75, "1.75×"], [2, "2.0×"],
    [0.5, "0.5×"], [0.75, "0.75×"], [1, "1.0×"]]);
});

test("longer speed labels are shrunk to clear the volume button", () => {
  const h = setup();
  const { player, video } = h.addPlayer();
  const { button, text } = speedButton(player);
  video.playbackRate = 1;
  press(h, button);
  assert.deepEqual([text.nodeValue, text.parentElement.style.fontSize], ["1.25×", "0.8em"]);
  press(h, button);
  assert.deepEqual([text.nodeValue, text.parentElement.style.fontSize], ["1.5×", ""]);
});

test("redrawn controls show the video's real speed", () => {
  const h = setup();
  const { player, video } = h.addPlayer();
  video.playbackRate = 1.75;
  const { text } = speedButton(player);
  h.added({ nodeType: 1, isConnected: true, matches: () => false, querySelector: () => null });
  assert.equal(text.nodeValue, "1.75×");

  video.playbackRate = 1;
  h.media("ratechange", video);
  assert.equal(text.nodeValue, "1.0×");
});

test("other buttons in the player are left to WhatsApp", () => {
  const h = setup();
  const { player, video } = h.addPlayer();
  const { button, text } = speedButton(player, "0:12");
  video.playbackRate = 1;
  assert.equal(press(h, button), false);
  assert.equal(video.playbackRate, 1);
  assert.equal(text.nodeValue, "0:12");
});

test("the chosen speed survives WhatsApp returning to 1x, but not a new video", () => {
  const h = setup();
  const { player, video } = h.addPlayer();
  const { button, text } = speedButton(player);
  video.playbackRate = 1;
  press(h, button);
  video.playbackRate = 0;
  h.media("ratechange", video);
  assert.equal(video.playbackRate, 0, "buffering is left alone");
  video.playbackRate = 1;
  h.media("ratechange", video);
  assert.equal(video.playbackRate, 1.25);
  assert.equal(text.nodeValue, "1.25×");

  h.media("emptied", video);
  video.playbackRate = 1;
  h.media("ratechange", video);
  assert.equal(video.playbackRate, 1);
});
