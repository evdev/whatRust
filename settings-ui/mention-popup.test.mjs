// Run: node --test settings-ui/mention-popup.test.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { strict as assert } from "node:assert";
import test from "node:test";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "mention-popup.js"), "utf8");
const prefix = source.slice(0, source.indexOf('const openButton ='));

test("resize requests reserve room for reply controls that overflow the card", () => {
  let frame, request;
  const content = { clientHeight: 44, children: [{ offsetHeight: 44, getClientRects: () => [1] }] };
  const card = { scrollHeight: 220, clientHeight: 190 };
  const context = {
    window: { innerHeight: 200 },
    document: {
      querySelector: (selector) => selector === ".message-content" ? content : card,
      getElementById: (id) => id === "video-player" ? { hidden: true } : {},
    },
    getComputedStyle: () => ({ rowGap: "0px" }),
    requestAnimationFrame: (fn) => { frame = fn; return 1; },
    cancelAnimationFrame() {},
    invoke: (command, args) => { request = { command, args }; return Promise.resolve(); },
  };
  vm.createContext(context);
  const start = source.indexOf("let resizeFrame = 0;");
  const end = source.indexOf("window.__whatrustResizeMention", start);
  vm.runInContext(source.slice(start, end), context);
  vm.runInContext("schedulePopupResize()", context);
  frame();
  assert.equal(request.command, "mention_resize");
  assert.equal(request.args.minimumHeight, 230);
});

function popup(lookup) {
  const transcript = { textContent: "", hidden: true };
  const timers = [];
  const context = {
    window: { __TAURI__: { core: { invoke: lookup } } },
    document: { getElementById: () => transcript },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: () => {},
  };
  vm.createContext(context);
  vm.runInContext(prefix, context);
  vm.runInContext('currentMessage = "voice-1"; transcriptWatchId = 1;', context);
  return { context, timers, transcript, watch: () => vm.runInContext("watchTranscript(1)", context) };
}

test("a transcript that takes longer than the initial wait is still displayed", async () => {
  let ready = false;
  const view = popup(async () => ready
    ? { status: "ready", text: "The complete transcript" }
    : { status: "loading" });
  await view.watch();
  for (let i = 0; i < 20; i++) await view.timers.shift().fn();
  assert.equal(view.transcript.hidden, true);
  assert.equal(view.timers[0].delay, 15000);
  ready = true;
  await view.timers.shift().fn();
  assert.equal(view.transcript.textContent, "The complete transcript");
  assert.equal(view.transcript.hidden, false);
  assert.equal(view.timers.length, 0);
});

test("a temporary lookup failure is retried", async () => {
  let failed = false;
  const view = popup(async () => {
    if (!failed) { failed = true; throw new Error("temporarily unavailable"); }
    return { status: "ready", text: "The transcript" };
  });
  await view.watch();
  assert.equal(view.timers[0].delay, 15000);
  await view.timers.shift().fn();
  assert.equal(view.transcript.textContent, "The transcript");
});

test("a late result cannot overwrite a different selected message", async () => {
  let finish;
  const view = popup(() => new Promise((resolve) => { finish = resolve; }));
  const waiting = view.watch();
  vm.runInContext('currentMessage = "voice-2"; transcriptWatchId = 2;', view.context);
  finish({ status: "ready", text: "Old transcript" });
  await waiting;
  assert.equal(view.transcript.textContent, "");
  assert.equal(view.timers.length, 0);
});

function videoPopup() {
  const calls = [];
  const handlers = {};
  const video = {
    hidden: true, currentTime: 0, paused: true, playbackRate: 1,
    volume: 0.5, muted: false,
    addEventListener: (event, fn) => { handlers[`video:${event}`] = fn; },
    pause() { this.paused = true; },
    async play() { this.paused = false; },
    getAttribute(name) { return this[name] || null; },
    removeAttribute(name) { delete this[name]; },
  };
  const elements = {
    "video-load": { addEventListener: (event, fn) => { handlers[`load:${event}`] = fn; } },
    "video-popout": { addEventListener: (event, fn) => { handlers[`popout:${event}`] = fn; } },
    "video-speed": { value: "1", addEventListener: (event, fn) => { handlers[`speed:${event}`] = fn; } },
    "video-load-label": {},
    "incoming-video": video,
  };
  const context = {
    window: {}, document: { getElementById: (id) => elements[id] }, Blob, Uint8Array, atob,
    URL: { createObjectURL: () => "blob:test", revokeObjectURL() {} },
    schedulePopupResize() {}, showError(message) { if (message) throw new Error(message); },
    invoke: async (command, args) => {
      calls.push([command, args]);
      if (command === "mention_video_load") return { request: "request-1", size: 4, mime: "video/mp4" };
      if (command === "mention_video_chunk") return "AAAAAA==";
      return {};
    },
  };
  vm.createContext(context);
  const start = source.indexOf("function base64ToBytes(data)");
  const end = source.indexOf('document.getElementById("heard-play").addEventListener', start);
  vm.runInContext('let currentMessage = "video-1", videoUrl = "", videoRequest = "", videoLoading = false, videoLoadPromise = null;\n' + source.slice(start, end), context);
  return { calls, handlers, video };
}

test("a video can be opened in a separate window directly from its preview", async () => {
  const popup = videoPopup();
  await popup.handlers["popout:click"]();
  assert.deepEqual(popup.calls.map(([command]) => command), ["mention_video_load", "mention_video_chunk", "mention_video_popout"]);
  assert.equal(popup.calls[2][1].request, "request-1");
  assert.equal(popup.calls[2][1].playing, true);
});

test("popping out an already loaded video preserves playback state", async () => {
  const popup = videoPopup();
  await popup.handlers["load:click"]();
  // The click handler starts the asynchronous load without returning its promise.
  await new Promise((resolve) => setImmediate(resolve));
  popup.video.currentTime = 12.5;
  popup.video.playbackRate = 1.5;
  popup.video.muted = true;
  await popup.handlers["popout:click"]();
  const args = popup.calls.at(-1)[1];
  assert.equal(args.position, 12.5);
  assert.equal(args.rate, 1.5);
  assert.equal(args.volume, 0.5);
  assert.equal(args.muted, true);
  assert.equal(args.playing, true);
  assert.equal(popup.video.paused, true);
});

test("the notification video speed selector changes playback", async () => {
  const popup = videoPopup();
  popup.handlers["speed:change"]({ target: { value: "1.5" } });
  assert.equal(popup.video.playbackRate, 1.5);
});

test("the built-in picture-in-picture control opens the movable video window", async () => {
  const popup = videoPopup();
  await popup.handlers["load:click"]();
  await new Promise((resolve) => setImmediate(resolve));
  popup.video.currentTime = 8;
  popup.video.webkitPresentationMode = "picture-in-picture";
  popup.video.webkitSetPresentationMode = (mode) => { popup.video.webkitPresentationMode = mode; };
  popup.handlers["video:webkitpresentationmodechanged"]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(popup.video.webkitPresentationMode, "inline");
  assert.equal(popup.calls.at(-1)[0], "mention_video_popout");
  assert.equal(popup.calls.at(-1)[1].position, 8);
});

function voicePlayer() {
  const calls = [];
  const errors = [];
  const handlers = {};
  let selected = "v1";
  let failRefresh = false;
  let resolveAdvance;
  const audio = {
    id: "heard-audio", paused: true, currentTime: 0, playbackRate: 1,
    addEventListener: (name, fn) => { handlers[`audio:${name}`] = fn; },
    getAttribute(name) { return this[name] || null; },
    removeAttribute(name) { delete this[name]; },
    async play() { this.paused = false; calls.push(["played", selected]); },
    pause() { this.paused = true; },
  };
  const play = {
    classList: { add() {}, remove() {} }, setAttribute() {},
    addEventListener: (name, fn) => { handlers[`play:${name}`] = fn; },
  };
  const elements = {
    "heard-audio": audio, "heard-play": play,
    "heard-speed": { addEventListener() {} }, "heard-progress": { addEventListener() {} },
  };
  const context = {
    window: {}, document: { getElementById: (id) => elements[id] }, Blob, Uint8Array, atob,
    URL: { createObjectURL: () => "blob:voice", revokeObjectURL() {} },
    base64ToBytes: (data) => Uint8Array.from(Buffer.from(data, "base64")),
    showError(message) { if (message) errors.push(message); }, paintHeard() {},
    invoke: async (command, args) => {
      calls.push([command, args]);
      if (command === "mention_listen") return { mime: "audio/wav", data: "AAAAAA==" };
      if (command === "mention_voice_advance") return new Promise((resolve) => { resolveAdvance = resolve; });
      return {};
    },
    load: async () => {
      if (failRefresh) throw new Error("refresh failed");
      if (vm.runInContext("currentMessage", context) !== selected) {
        vm.runInContext(`currentMessage = ${JSON.stringify(selected)}; heardLoading = false;`, context);
        audio.removeAttribute("src");
      }
      return true;
    },
  };
  vm.createContext(context);
  const start = source.indexOf("async function playHeard(");
  const end = source.indexOf('openButton.addEventListener', start);
  vm.runInContext('let currentMessage = "v1", currentSelectionRevision = 0, heardUrl = "", heardLoading = false, heardStarting = false, voiceContinuing = false, voiceGeneration = 0, voiceStopPromise = Promise.resolve(), heardSpeedIndex = 0; const SPEEDS = [1, 1.5, 2];\n' + source.slice(start, end), context);
  return { context, calls, errors, handlers, audio, setSelected: (id) => { selected = id; }, failRefresh: () => { failRefresh = true; }, finishAdvance: (id) => resolveAdvance(id) };
}

test("voice playback advances after the current note ends", async () => {
  const player = voicePlayer();
  player.handlers["play:click"]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(player.calls.filter(([name]) => name === "played").map(([, id]) => id), ["v1"]);
  const advancing = player.handlers["audio:ended"]();
  player.setSelected("v2");
  player.finishAdvance("v2");
  await advancing;
  assert.deepEqual(player.calls.filter(([name]) => name === "played").map(([, id]) => id), ["v1", "v2"]);
});

test("a manual selection cancels a pending automatic handoff", async () => {
  const player = voicePlayer();
  player.handlers["play:click"]();
  await new Promise((resolve) => setImmediate(resolve));
  const advancing = player.handlers["audio:ended"]();
  vm.runInContext('voiceGeneration += 1; currentMessage = "text";', player.context);
  player.finishAdvance("v2");
  await advancing;
  assert.deepEqual(player.calls.filter(([name]) => name === "played").map(([, id]) => id), ["v1"]);
});

test("a failed handoff releases the next note's playback claim", async () => {
  const player = voicePlayer();
  player.handlers["play:click"]();
  await new Promise((resolve) => setImmediate(resolve));
  const advancing = player.handlers["audio:ended"]();
  player.setSelected("v2");
  player.failRefresh();
  player.finishAdvance("v2");
  await advancing;
  assert.equal(player.calls.at(-1)[0], "mention_voice_stop");
  assert.equal(player.calls.at(-1)[1].msgId, "v2");
  assert.deepEqual(player.errors, ["refresh failed"]);
});
