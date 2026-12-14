import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

const script = readFileSync(new URL("./macos-video-playback.js", import.meta.url), "utf8");
const whatsapp = "https://web.whatsapp.com";

function setup(origin = whatsapp) {
  let viewer, observer, now = 0;
  const timers = new Map();
  const listeners = new Map();
  const logs = [];
  const window = { addEventListener: (type, handler) => listeners.set(type, handler), __TAURI__: { core: { invoke: (_command, { msg }) => { logs.push(msg); return Promise.resolve(); } } } };
  const document = {
    documentElement: {}, hidden: false,
    querySelector: () => viewer,
    addEventListener: (type, handler) => listeners.set(type, handler),
  };
  class Video {
    isConnected = true;
    paused = true;
    currentSrc = "blob:" + whatsapp + "/video";
    currentTime = 0;
    readyState = 0;
    plays = 0;
    play() { this.plays++; this.paused = false; return Promise.resolve(); }
  }
  class Observer {
    constructor(check) { this.check = check; }
    observe() { observer = this; }
    disconnect() { observer = null; }
  }
  runInNewContext(script, {
    document, window, location: { origin }, HTMLVideoElement: Video,
    HTMLMediaElement: { HAVE_METADATA: 1 }, MutationObserver: Observer,
    setTimeout(fn, delay) { const id = Symbol(); timers.set(id, { fn, at: now + delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
  });
  function emit(type, props = {}) { listeners.get(type)?.({ isTrusted: true, ...props }); }
  function clickPreview(props = {}) {
    emit("click", { button: 0, target: { closest: (selector) => selector.includes("video-content") ? {} : null }, ...props });
  }
  function clickViewerPlay() {
    emit("click", { button: 0, target: { inViewer: true, closest: (selector) => selector.includes("media-play") ? {} : null } });
  }
  function openViewer() {
    viewer = {
      isConnected: true, contains: (target) => !!target?.inViewer,
      querySelector() { return this.video; }, querySelectorAll() { return this.video ? [this.video] : []; },
    };
    observer?.check();
    return viewer;
  }
  function ready(video) { video.readyState = 3; emit("canplay", { target: video }); }
  function advance(ms) {
    const end = now + ms;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at;
      timers.delete(next[0]);
      next[1].fn();
    }
    now = end;
  }
  return { Video, clickPreview, clickViewerPlay, openViewer, ready, emit, advance, window, document, logs, mutate: () => observer?.check() };
}

test("a thumbnail with a download indicator starts after a slow download", () => {
  const h = setup();
  h.clickPreview(); // No play icon is present on this thumbnail.
  const viewer = h.openViewer();
  h.advance(30_000);
  const video = viewer.video = new h.Video();
  h.ready(video);
  h.advance(50);
  assert.equal(video.plays, 1);
});

test("Play in the open viewer remains pending while a video downloads", () => {
  const h = setup();
  const viewer = h.openViewer();
  const video = viewer.video = new h.Video();
  h.clickViewerPlay();
  h.advance(20_000);
  h.ready(video);
  h.advance(50);
  assert.equal(video.plays, 1);
});

test("clicking a paused video in the viewer queues its playback", () => {
  const h = setup();
  const video = h.openViewer().video = new h.Video();
  video.inViewer = true;
  h.emit("click", { button: 0, target: video });
  h.ready(video);
  h.advance(50);
  assert.equal(video.plays, 1);
});

test("a readiness change without a DOM mutation or media event is detected", () => {
  const h = setup();
  h.clickPreview();
  const video = h.openViewer().video = new h.Video();
  video.readyState = 1;
  h.advance(550);
  assert.equal(video.plays, 1);
});

test("a video with a secure streaming source can also resume", () => {
  const h = setup();
  h.clickPreview();
  const video = h.openViewer().video = new h.Video();
  video.currentSrc = "https://web.whatsapp.com/video-stream";
  h.ready(video);
  h.advance(50);
  assert.equal(video.plays, 1);
});

test("native playback consumes the request even if the user subsequently pauses", () => {
  const h = setup();
  h.clickPreview();
  const video = h.openViewer().video = new h.Video();
  h.ready(video);
  video.paused = false;
  h.emit("playing", { target: video });
  video.paused = true;
  h.advance(1000);
  assert.equal(video.plays, 0);
});

test("a play event before data arrives does not discard the request", () => {
  const h = setup();
  h.clickPreview();
  const video = h.openViewer().video = new h.Video();
  video.paused = false;
  h.emit("play", { target: video });
  video.paused = true; // The initial play attempt stops while downloading.
  h.ready(video);
  h.advance(50);
  assert.equal(video.plays, 1);
});

test("a rejected play attempt can recover when loading completes", async () => {
  const h = setup();
  h.clickPreview();
  const video = h.openViewer().video = new h.Video();
  video.play = () => { video.plays++; if (video.plays === 1) return Promise.reject(new Error("loading")); video.paused = false; return Promise.resolve(); };
  h.ready(video);
  h.advance(50);
  await new Promise(setImmediate);
  h.advance(5050);
  assert.equal(video.plays, 2);
});

test("closing, switching items, or a new interaction cancels the request", () => {
  for (const leave of [
    (viewer) => { viewer.isConnected = false; },
    (_viewer, h) => h.emit("keydown", { key: "ArrowRight" }),
    (_viewer, h) => h.emit("keydown", { key: "Unidentified", code: "Space" }),
    (_viewer, h) => h.emit("click", { button: 0, target: { closest: () => null } }),
    (viewer, h) => { viewer.video = new h.Video(); h.mutate(); },
    (viewer, h) => { viewer.video.currentSrc = "blob:" + whatsapp + "/other"; h.mutate(); },
  ]) {
    const h = setup();
    h.clickPreview();
    const viewer = h.openViewer();
    const video = viewer.video = new h.Video();
    h.ready(video);
    leave(viewer, h);
    h.advance(1000);
    assert.equal(video.plays, 0);
    if (viewer.video !== video) assert.equal(viewer.video.plays, 0);
  }
});

test("source changes before metadata are allowed during the initial load", () => {
  const h = setup();
  h.clickPreview();
  const video = h.openViewer().video = new h.Video();
  h.mutate();
  video.currentSrc = "blob:" + whatsapp + "/downloaded";
  h.ready(video);
  h.advance(50);
  assert.equal(video.plays, 1);
});

test("hidden, locked, expired, or untrusted requests do not start playback", () => {
  for (const action of [
    (h) => { h.document.hidden = true; },
    (h) => { h.window.__whatrustLocked = true; },
    (h) => h.advance(300_000),
    (h) => h.emit("keydown", { key: "Escape" }),
  ]) {
    const h = setup();
    h.clickPreview();
    const video = h.openViewer().video = new h.Video();
    action(h);
    h.ready(video);
    h.advance(1000);
    assert.equal(video.plays, 0);
  }
  for (const [h, click] of [
    [setup("https://example.com"), {}],
    [setup(), { isTrusted: false }],
  ]) {
    h.clickPreview(click);
    const video = h.openViewer().video = new h.Video();
    h.ready(video);
    h.advance(1000);
    assert.equal(video.plays, 0);
  }
});

test("a viewer that opens after a slow download still receives the request", () => {
  const h = setup();
  h.clickPreview();
  h.advance(30_000);
  const video = h.openViewer().video = new h.Video();
  h.ready(video);
  h.advance(50);
  assert.equal(video.plays, 1);
});

test("a viewer that opens after the request expires cannot start playback", () => {
  const h = setup();
  h.clickPreview();
  h.advance(300_000);
  const video = h.openViewer().video = new h.Video();
  h.ready(video);
  h.advance(1000);
  assert.equal(video.plays, 0);
});

test("a stalled player produces a state-only diagnostic without its URL", () => {
  const h = setup();
  h.clickPreview();
  const video = h.openViewer().video = new h.Video();
  video.currentSrc = "blob:" + whatsapp + "/private-identifier";
  h.advance(15_000);
  assert.ok(h.logs.some((line) => /waiting viewer=true videos=1 matched=true source=true ready=0 paused=true error=0/.test(line)));
  assert.ok(h.logs.every((line) => !line.includes("private-identifier")));
});

test("diagnostics distinguish a viewer that never opened", () => {
  const h = setup();
  h.clickPreview();
  h.advance(15_000);
  assert.ok(h.logs.some((line) => /waiting viewer=false videos=0 matched=false source=false ready=-1/.test(line)));
});

test("a restored position waits for Play, then allows the deferred request", () => {
  const h = setup();
  h.clickPreview();
  const video = h.openViewer().video = new h.Video();
  video.currentTime = 42;
  video.__wrResumePositionRestored = true;
  video.__wrResumeAwaitingPlay = true;
  h.ready(video);
  h.advance(1000);
  assert.equal(video.plays, 0);
  delete video.__wrResumeAwaitingPlay;
  h.clickViewerPlay();
  h.advance(50);
  assert.equal(video.plays, 1);
});

test("the first player button queues Play but never restarts a Pause", () => {
  for (const paused of [true, false]) {
    const h = setup();
    const video = h.openViewer().video = new h.Video();
    video.paused = paused;
    video.readyState = 3;
    const button = {};
    const player = { querySelector: selector => selector === "button" ? button : video };
    const target = {
      inViewer: true,
      closest: selector => selector === "button" ? button :
        selector === '[data-testid="media-video"]' ? player : null,
    };
    h.emit("click", { button: 0, target });
    if (!paused) video.paused = true;
    h.advance(550);
    assert.equal(video.plays, paused ? 1 : 0);
  }
});
