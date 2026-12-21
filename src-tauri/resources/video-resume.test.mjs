import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

const script = readFileSync(new URL("./video-resume.js", import.meta.url), "utf8");
const storageKey = "whatrust.videoPositions.v1";
const day = 24 * 60 * 60 * 1000;
const idA = "false_123@c.us_videoA";
const idB = "false_123@c.us_videoB";

function setup({ stored, now = 100 * day } = {}) {
  const events = new Map(), windowEvents = new Map(), storage = new Map();
  if (stored) storage.set(storageKey, JSON.stringify(stored));
  let account = "111@c.us", observer, interval;
  class Video {
    isConnected = true;
    currentTime = 0;
    duration = 120;
    currentSrc = "blob:a";
    paused = true;
    closest() { return this.isConnected ? this.player : null; }
    pause() { this.paused = true; }
    dispatchEvent() {}
  }
  class Slider {
    updates = 0;
    dispatchEvent(event) { if (event.type === "input") this.updates++; }
  }
  // Define a native-style setter on the prototype, as in a real range input.
  Object.defineProperty(Slider.prototype, "value", {
    get() { return this.currentValue || "0"; },
    set(value) { this.currentValue = String(value); },
  });
  const video = new Video();
  const playButton = {};
  const slider = new Slider();
  video.player = { querySelector: selector => selector === "button" ? playButton :
    selector === 'input[data-testid="progress"]' ? slider : null };
  video.__reactFiber$test = { memoizedProps: { msg: { id: { _serialized: idA } } } };
  const document = { addEventListener: (name, callback) => events.set(name, callback) };
  const window = {
    __wrMediaAccountIdentity: () => account,
    addEventListener: (name, callback) => windowEvents.set(name, callback),
  };
  const clock = class extends Date { static now() { return now; } };
  runInNewContext(script, {
    location: { origin: "https://web.whatsapp.com" }, document, window,
    HTMLVideoElement: Video, HTMLInputElement: Slider, Date: clock,
    Event: class { constructor(type) { this.type = type; } },
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) },
    MutationObserver: class { constructor(callback) { observer = callback; } observe() {} },
    setInterval: callback => { interval = callback; },
  });
  return {
    video, slider,
    emit(type) { events.get(type)({ type, target: video }); },
    open(id, source) {
      video.__reactFiber$test.memoizedProps.msg.id._serialized = id;
      video.currentSrc = source;
      video.currentTime = 0;
      video.isConnected = true;
      this.emit("loadedmetadata");
    },
    play() {
      events.get("click")({ isTrusted: true, target: { closest: selector => selector.includes("media-viewer") ? {} : selector.includes("media-play") ? {} : null } });
      video.paused = false;
      this.emit("play");
    },
    playWithButton() {
      events.get("click")({ isTrusted: true, target: { closest: selector =>
        selector.includes("media-viewer") ? {} : selector === "button" ? playButton : null } });
      video.paused = false;
      this.emit("play");
    },
    position(time) { video.currentTime = time; this.emit("timeupdate"); },
    leave() { video.isConnected = false; observer(); },
    setAccount(value) { account = value; },
    advance(ms) { now += ms; interval(); },
    data() { return JSON.parse(storage.get(storageKey) || "{}"); },
  };
}

const key = (account, id) => JSON.stringify([account, id]);

test("positions follow messages through source changes and a restart", () => {
  const a = setup();
  a.open(idA, "blob:a");
  a.play();
  a.position(42);
  a.emit("emptied");
  a.open(idB, "blob:b");
  assert.equal(a.video.currentTime, 0);
  a.emit("emptied");
  a.open(idA, "blob:a2");
  assert.equal(a.video.currentTime, 42);
  assert.equal(a.video.paused, true);
  assert.equal(a.slider.value, "42");
  assert.equal(a.slider.updates, 1);
  a.video.paused = false;
  a.emit("play");
  assert.equal(a.video.paused, true);
  a.playWithButton();
  assert.equal(a.video.paused, false);
  a.leave();
  const b = setup({ stored: a.data() });
  b.open(idA, "blob:new");
  assert.equal(b.video.currentTime, 42);
});

test("the final three seconds reopen at the start and earlier positions resume", () => {
  const h = setup();
  h.open(idA, "blob:a");
  h.play();
  h.position(116.9);
  h.leave();
  h.open(idA, "blob:b");
  assert.equal(h.video.currentTime, 116.9);
  h.play();
  h.position(117);
  h.leave();
  h.open(idA, "blob:c");
  assert.equal(h.video.currentTime, 0);
  assert.equal(h.video.paused, true);
});

test("positions expire after 30 days without being renewed by opening, and accounts stay separate", () => {
  const h = setup();
  h.open(idA, "blob:a");
  h.play();
  h.position(42);
  h.leave();
  h.advance(29 * day);
  h.open(idA, "blob:b");
  h.leave();
  h.setAccount("222@c.us");
  h.open(idA, "blob:c");
  assert.equal(h.video.currentTime, 0);
  h.leave();
  h.advance(day);
  assert.equal(h.data()[key("111@c.us", idA)], undefined);
});

test("expired records are removed on startup and a seek to the start clears progress", () => {
  const old = { [key("111@c.us", idA)]: { time: 30, updated: 70 * day } };
  const h = setup({ stored: old });
  assert.equal(h.data()[key("111@c.us", idA)], undefined);
  h.open(idA, "blob:a");
  h.play();
  h.position(42);
  h.video.currentTime = 0;
  h.emit("pause");
  assert.equal(h.data()[key("111@c.us", idA)], undefined);
});

test("saved positions restore once a delayed duration becomes available", () => {
  const stored = { [key("111@c.us", idA)]: { time: 42, updated: 100 * day } };
  const h = setup({ stored });
  h.video.duration = NaN;
  h.open(idA, "blob:late");
  assert.equal(h.video.currentTime, 0);
  h.video.duration = 120;
  h.emit("durationchange");
  assert.equal(h.video.currentTime, 42);
  assert.equal(h.video.paused, true);
  h.play();
  h.position(60);
  h.emit("canplay");
  assert.equal(h.video.currentTime, 60, "later metadata does not seek a second time");
});

test("manual playback before duration is known is not interrupted by a late restore", () => {
  const stored = { [key("111@c.us", idA)]: { time: 42, updated: 100 * day } };
  const h = setup({ stored });
  h.video.duration = NaN;
  h.open(idA, "blob:late");
  h.play();
  h.position(4);
  h.video.duration = 120;
  h.emit("durationchange");
  assert.equal(h.video.currentTime, 4);
  assert.equal(h.video.paused, false);
});

test("a reused player switches messages on loaded data even without emptied", () => {
  const stored = { [key("111@c.us", idB)]: { time: 23, updated: 100 * day } };
  const h = setup({ stored });
  h.open(idA, "blob:a");
  h.play();
  h.position(40);
  h.video.__reactFiber$test.memoizedProps.msg.id._serialized = idB;
  h.video.currentSrc = "blob:b";
  h.video.currentTime = 0;
  h.emit("loadeddata");
  assert.equal(h.video.currentTime, 23);
  assert.equal(h.data()[key("111@c.us", idA)].time, 40);
});
