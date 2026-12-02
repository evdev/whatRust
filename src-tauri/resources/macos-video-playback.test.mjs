import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

const script = readFileSync(new URL("./macos-video-playback.js", import.meta.url), "utf8");
const whatsapp = "https://web.whatsapp.com";

function setup(origin = whatsapp) {
  let viewer;
  let observer;
  const timers = new Map();
  const listeners = new Map();
  const window = {};
  const document = {
    documentElement: {},
    hidden: false,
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
    play() {
      this.plays++;
      this.paused = false;
      return Promise.resolve();
    }
  }
  class Observer {
    constructor(check) { this.check = check; }
    observe() { observer = this; }
    disconnect() { observer = null; }
  }
  runInNewContext(script, {
    document, window, location: { origin }, HTMLVideoElement: Video,
    HTMLMediaElement: { HAVE_METADATA: 1 }, MutationObserver: Observer,
    setTimeout(fn, delay) {
      const id = Symbol();
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  });

  function emit(type, props) {
    listeners.get(type)?.({ isTrusted: true, ...props });
  }
  function clickPlay(props) {
    emit("click", { button: 0, target: { closest: () => ({ querySelector: () => ({}) }) }, ...props });
  }
  function openViewer() {
    viewer = { isConnected: true, querySelector() { return this.video; } };
    observer?.check();
    return viewer;
  }
  function ready(video) {
    video.readyState = 3;
    emit("canplay", { target: video });
  }
  function runTimers(maxDelay = 50) {
    for (const [id, { fn, delay }] of [...timers]) {
      if (delay <= maxDelay && timers.delete(id)) fn();
    }
  }
  return { Video, clickPlay, openViewer, ready, emit, runTimers, window, document };
}

test("the original Play click starts a video that becomes ready in the open viewer", () => {
  const h = setup();
  h.clickPlay();
  const viewer = h.openViewer();
  h.runTimers(10_000);
  viewer.video = new h.Video();
  assert.equal(viewer.video.plays, 0);
  h.ready(viewer.video);
  h.runTimers();
  h.ready(viewer.video);
  h.runTimers();
  assert.equal(viewer.video.plays, 1);
});

test("native playback and a subsequent pause consume the request", () => {
  const h = setup();
  h.clickPlay();
  const viewer = h.openViewer();
  const video = viewer.video = new h.Video();
  h.ready(video);
  video.paused = false;
  h.emit("playing", { target: video });
  video.paused = true;
  h.runTimers();
  assert.equal(video.plays, 0);
});

test("a local video that preloads only metadata can still start", () => {
  const h = setup();
  h.clickPlay();
  const viewer = h.openViewer();
  const video = viewer.video = new h.Video();
  video.readyState = 1;
  h.emit("loadedmetadata", { target: video });
  h.runTimers();
  assert.equal(video.plays, 1);
});

test("closing the viewer or navigating to the next video cancels playback", () => {
  for (const leave of [
    (viewer) => { viewer.isConnected = false; },
    (_viewer, h) => h.emit("keydown", { key: "ArrowRight" }),
    (_viewer, h) => h.emit("click", { button: 0 }),
  ]) {
    const h = setup();
    h.clickPlay();
    const viewer = h.openViewer();
    const video = viewer.video = new h.Video();
    h.ready(video);
    leave(viewer, h);
    h.runTimers();
    assert.equal(video.plays, 0);
  }
});

test("a hidden or locked app does not start the queued video", () => {
  for (const suspend of [
    (h) => { h.document.hidden = true; },
    (h) => { h.window.__whatrustLocked = true; },
  ]) {
    const h = setup();
    h.clickPlay();
    const viewer = h.openViewer();
    const video = viewer.video = new h.Video();
    h.ready(video);
    suspend(h);
    h.runTimers();
    assert.equal(video.plays, 0);
  }
});

test("only the explicit WhatsApp video click authorizes playback", () => {
  for (const [origin, click] of [
    ["https://example.com", (h) => h.clickPlay()],
    [whatsapp, (h) => h.clickPlay({ isTrusted: false })],
    [whatsapp, (h) => h.clickPlay({ target: { closest: () => ({ querySelector: () => null }) } })],
    [whatsapp, (h) => { h.clickPlay(); h.runTimers(10_000); }],
  ]) {
    const h = setup(origin);
    click(h);
    const viewer = h.openViewer();
    const video = viewer.video = new h.Video();
    h.ready(video);
    h.runTimers();
    assert.equal(video.plays, 0);
  }
});
