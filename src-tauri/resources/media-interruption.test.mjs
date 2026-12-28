import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";

const source = readFileSync(new URL("./media-interruption.js", import.meta.url), "utf8");

function harness() {
  const calls = [], listeners = {}, timers = new Map();
  let nextTimer = 0, observer, viewer = false, voiceControl = false, voiceLabel = "";
  class Element {
    constructor() { this.listeners = {}; this.paused = false; this.src = "blob:voice"; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(type, event = { target: this }) {
      if (type === "ended") { this.ended = true; this.paused = true; }
      if (type === "pause") this.paused = true;
      for (const fn of this.listeners[type] || []) fn(event);
    }
    play() { this.ended = false; this.paused = false; return Promise.resolve(); }
  }
  class Audio extends Element {}
  class Video extends Element { closest() { return viewer ? {} : null; } }
  const document = {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    querySelector(selector) { return selector.includes("audio-pause") ? voiceControl : viewer; },
    querySelectorAll() { return voiceLabel ? [{ getAttribute() { return voiceLabel; } }] : []; },
  };
  const window = { __TAURI__: { core: { invoke(name, payload) { calls.push({name, ...payload}); return Promise.resolve(); } } },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
  };
  const ctx = { window, document, location: { origin: "https://web.whatsapp.com" },
    HTMLMediaElement: Element, HTMLAudioElement: Audio, HTMLVideoElement: Video,
    MutationObserver: class { constructor(fn) { observer = fn; } observe() {} },
    setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  vm.runInNewContext(source, ctx);
  return { calls, window, Audio, Video,
    setVoice(value) { voiceControl = value; }, setViewer(value) { viewer = value; observer(); },
    setVoiceLabel(value) { voiceLabel = value; },
    emit(type, target) { for (const fn of listeners[type] || []) fn({target}); },
    dispatchAudioPlaying(target) {
      const event = { target };
      for (const fn of listeners.playing || []) fn(event);
      target.emit("playing", event);
    },
    flush() { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); },
  };
}

test("pausing a voice is reported without releasing the interruption", () => {
  const h = harness(), note = new h.Audio(), unrelated = new h.Audio();
  h.setVoice(true);
  note.play(); note.emit("playing");
  unrelated.play(); unrelated.emit("playing"); unrelated.emit("pause");
  note.emit("pause");
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "pause"]);
  note.play(); note.emit("playing");
  note.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "pause", "begin", "end"]);
});

test("a story read aloud pauses a playing note, and says so before its own start", () => {
  const h = harness(), note = new h.Audio();
  h.window.__wrMediaInterruption.pauseVoice();
  assert.deepEqual(h.calls, []);
  h.setVoice(true);
  note.play(); note.emit("playing");
  note.pause = () => { note.paused = true; };
  h.window.__wrMediaInterruption.pauseVoice();
  assert.equal(note.paused, true);
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "pause"]);
  h.window.__wrMediaInterruption.pauseVoice();
  assert.equal(h.calls.length, 2, "a paused note is left alone");
});

test("voice continuation keeps external media paused until the last message ends", () => {
  const h = harness();
  const first = new h.Audio(), second = new h.Audio();
  h.setVoice(true);
  first.play(); first.emit("playing");
  assert.equal(h.calls[0].event, "begin");
  first.emit("ended");
  second.play(); second.emit("playing");
  h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin"]);
  second.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin", "end"]);
});

test("a failed voice message releases the interruption unless another note takes over", () => {
  const h = harness(), first = new h.Audio(), next = new h.Audio();
  h.setVoice(true);
  first.play(); first.emit("playing");
  first.paused = true; first.emit("error");
  next.play(); next.emit("playing");
  h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin"]);
  next.emit("error"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin", "end"]);
});

test("unloading a stopped voice releases external playback without interrupting a continuing note", () => {
  for (const event of ["emptied", "abort"]) {
    const h = harness(), note = new h.Audio();
    h.setVoice(true);
    note.play(); note.emit("playing");
    note.emit(event); h.flush();
    assert.deepEqual(h.calls.map(call => call.event), ["begin"]);
    note.paused = true; note.src = ""; note.emit(event); h.flush();
    assert.deepEqual(h.calls.map(call => call.event), ["begin", "end"]);
  }
});

test("a new voice cancels the release of an unloaded previous voice", () => {
  const h = harness(), first = new h.Audio(), next = new h.Audio();
  h.setVoice(true);
  first.play(); first.emit("playing");
  first.paused = true; first.src = ""; first.emit("emptied");
  next.play(); next.emit("playing"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin"]);
  next.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin", "end"]);
});

test("video remains active while the viewer or popout is open", () => {
  const h = harness();
  const video = new h.Video();
  h.setViewer(true); h.emit("playing", video);
  h.window.__wrMediaInterruption.popoutOpened();
  h.setViewer(false); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin"]);
  h.window.__wrMediaInterruption.popoutClosed(); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "end"]);
});

test("opening a popout while video close is pending still permits a later release", () => {
  const h = harness(), video = new h.Video();
  h.setViewer(true); h.emit("playing", video);
  h.setViewer(false);
  h.window.__wrMediaInterruption.popoutOpened();
  h.window.__wrMediaInterruption.popoutClosed();
  h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "end"]);
});

test("late voice detection from a hidden page cannot start an interruption after restoration", () => {
  const h = harness(), note = new h.Audio();
  note.play(); note.emit("playing");
  h.emit("pagehide");
  h.setVoice(true);
  h.emit("pageshow");
  h.flush();
  assert.deepEqual(h.calls, []);
  note.play(); note.emit("playing");
  assert.deepEqual(h.calls.map(call => call.event), ["begin"]);
  note.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "end"]);
});

test("a hidden page abandons active playback and can start afresh when restored", () => {
  const h = harness(), note = new h.Audio();
  h.setVoice(true);
  note.play(); note.emit("playing");
  h.emit("pagehide");
  h.emit("pageshow");
  note.play(); note.emit("playing");
  note.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "abandon", "begin", "end"]);
});

test("a late ended event from the old note cannot finish a newer note", () => {
  const h = harness();
  const first = new h.Audio(), next = new h.Audio();
  h.setVoice(true);
  first.play(); first.emit("playing");
  first.paused = true;
  next.play(); next.emit("playing");
  first.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin"]);
  next.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin", "end"]);
});

test("notification sounds and unrelated audio do not start an interruption", () => {
  const h = harness();
  h.setVoice(true);
  const chime = new h.Audio(); chime.src = "https://example.test/chime.mp3";
  chime.play(); chime.emit("playing"); h.flush();
  assert.deepEqual(h.calls, []);
  h.setVoice(false);
  const other = new h.Audio(); other.play(); other.emit("playing"); h.flush();
  assert.deepEqual(h.calls, []);
});

test("an overlapping blob sound cannot end the active voice interruption", () => {
  const h = harness(), note = new h.Audio(), sound = new h.Audio();
  h.setVoice(true);
  note.play(); note.emit("playing");
  sound.play(); sound.emit("playing"); sound.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin"]);
  note.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "end"]);
});

test("a new note takes over after the prior note pauses", () => {
  const h = harness(), first = new h.Audio(), next = new h.Audio();
  h.setVoice(true);
  first.play(); first.emit("playing");
  next.play(); next.emit("playing");
  first.paused = true; h.flush();
  first.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin"]);
  next.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin", "end"]);
});

test("resuming a paused note reports playback again after the feature is re-enabled", () => {
  const h = harness(), note = new h.Audio();
  h.setVoice(true);
  note.play(); h.dispatchAudioPlaying(note); h.flush();
  note.paused = true;
  note.play(); h.dispatchAudioPlaying(note); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin"]);
  note.emit("ended"); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin", "end"]);
});

test("resuming a paused video reports playback again after the feature is re-enabled", () => {
  const h = harness(), video = new h.Video();
  h.setViewer(true);
  h.emit("playing", video);
  h.emit("playing", video);
  h.setViewer(false); h.flush();
  assert.deepEqual(h.calls.map(call => call.event), ["begin", "begin", "end"]);
});

test("voice playback is detected from WhatsApp's accessible pause label", () => {
  for (const label of ["Pause voice message", "Pausar mensagem de voz", "Pausar mensaje de audio"]) {
    const h = harness(), audio = new h.Audio();
    h.setVoiceLabel(label);
    audio.play(); audio.emit("playing");
    assert.deepEqual(h.calls.map(call => call.event), ["begin"]);
  }
});

test("an accessible play control does not make unrelated blob audio a voice interruption", () => {
  const h = harness(), audio = new h.Audio();
  h.setVoiceLabel("Play voice message");
  audio.play(); audio.emit("playing"); h.flush();
  assert.deepEqual(h.calls, []);
});
