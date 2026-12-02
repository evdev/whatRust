import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("./video-viewer.js", import.meta.url), "utf8");
const marker = "data-wr-video-fit";

function setup() {
  const listeners = new Map();
  let notify, resize, observed;
  class Video {
    videoWidth = 0;
    videoHeight = 0;
    closest(selector) { return this.player.matches(selector) ? this.player : null; }
  }
  const document = {
    head: { append() {} },
    createElement: () => ({}),
    querySelector: () => null,
    addEventListener: (type, callback) => listeners.set(type, callback),
  };
  runInNewContext(script, {
    location: { origin: "https://web.whatsapp.com" }, document,
    Node: { ELEMENT_NODE: 1 }, HTMLVideoElement: Video,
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
      querySelector: (selector) => selector === "video" ? video : null,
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
    notify([{ addedNodes: [player] }]);
    const size = () => [properties.get("--wr-video-width"), properties.get("--wr-video-height")];
    return { attributes, box, fit, player, video, size };
  }

  return {
    addPlayer,
    resize: () => { if (observed) resize(); },
    media: (type, video) => listeners.get(type)({ type, target: video }),
    removePlayer(player) {
      player.isConnected = false;
      notify([{ addedNodes: [] }]);
    },
  };
}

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
