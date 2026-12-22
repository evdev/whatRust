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

test("a popup that survives a mark-as-read request accepts actions again", async () => {
  let finish;
  const controls = Object.fromEntries(["open", "mark-read", "send", "react"].map(id => [id, { disabled: false }]));
  const errors = [];
  const context = {
    document: { getElementById: id => controls[id] },
    updateEmojiAvailability() {},
    showError: message => errors.push(message),
    invoke: () => new Promise(resolve => { finish = resolve; }),
  };
  vm.createContext(context);
  const start = source.indexOf('const openButton =');
  const end = source.indexOf('const FILE_MAX', start);
  vm.runInContext('const window = {};\n' + source.slice(start, end), context);
  const waiting = vm.runInContext('chatAction("mention_mark_read")', context);
  assert.ok(Object.values(controls).every(control => control.disabled));
  finish(); await waiting;
  assert.ok(Object.values(controls).every(control => !control.disabled));
  assert.deepEqual(errors, [""]);
});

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
    setTimeout: () => 1, clearTimeout() {},
    invoke: (command, args) => { request = { command, args }; return Promise.resolve(); },
    fitReply() {},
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

test("a background popup measures its growing transcript without an animation frame", () => {
  let timer, request;
  const content = { clientHeight: 75, children: [{ offsetHeight: 350, getClientRects: () => [1] }] };
  const context = {
    window: { innerHeight: 200 },
    document: { querySelector: (s) => s === ".message-content" ? content : { scrollHeight: 180, clientHeight: 180 },
      getElementById: (id) => id === "video-player" ? { hidden: true } : {} },
    getComputedStyle: () => ({ rowGap: "0px" }),
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: (fn) => { timer = fn; return 1; }, clearTimeout() {},
    invoke: (command, args) => { request = { command, args }; return Promise.resolve(); },
    fitReply() {},
  };
  vm.createContext(context);
  const start = source.indexOf("let resizeFrame = 0;");
  const end = source.indexOf("window.__whatrustResizeMention", start);
  vm.runInContext(source.slice(start, end), context);
  vm.runInContext("schedulePopupResize()", context);
  timer();
  assert.equal(request.command, "mention_resize");
  assert.equal(request.args.height, 475);
});

function popup(lookup) {
  const transcript = { textContent: "", hidden: true };
  const timers = [];
  const context = {
    window: { __TAURI__: { core: { invoke: lookup } } },
    document: { getElementById: () => transcript },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: (fn, delay) => { if (delay !== 100) timers.push({ fn, delay }); return timers.length || 1; },
    clearTimeout: () => {},
  };
  vm.createContext(context);
  vm.runInContext(prefix, context);
  vm.runInContext('currentMessage = "voice-1"; transcriptWatchId = 1;', context);
  return { context, timers, transcript, watch: () => vm.runInContext("watchTranscript(1)", context) };
}

test("a selected voice note stays visible when its transcript loads below earlier messages", () => {
  let position = 0;
  let limit = 40;
  const content = {
    get scrollTop() { return position; },
    set scrollTop(value) { position = Math.max(0, Math.min(limit, value)); },
    getBoundingClientRect: () => ({ top: 0 }),
  };
  const heard = { getBoundingClientRect: () => ({ top: 100 - position }) };
  const transcript = { textContent: "", set hidden(value) { if (!value) limit = 100; } };
  const context = {
    document: { querySelector: () => content, getElementById: (id) => id === "heard" ? heard : transcript },
    schedulePopupResize() {},
  };
  vm.createContext(context);
  const reveal = source.slice(source.indexOf("function revealSelectedVoice()"), source.indexOf("function paintHeard()"));
  const set = source.slice(source.indexOf("function setTranscript("), source.indexOf("async function watchTranscript("));
  vm.runInContext("let pendingVoiceReveal = null, transcriptPlaceholder = false;\n" + reveal + set, context);
  vm.runInContext("pendingVoiceReveal = revealSelectedVoice()", context);
  assert.equal(position, 40);
  vm.runInContext('setTranscript("A transcript", false)', context);
  assert.equal(position, 100);

  position = 40;
  vm.runInContext("pendingVoiceReveal = 40", context);
  position = 10; // The user scrolled to read an earlier message.
  vm.runInContext('setTranscript("Updated transcript", false)', context);
  assert.equal(position, 10);
});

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

function videoPopup(onPopout) {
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
      if (command === "mention_video_popout" && onPopout) return onPopout();
      return {};
    },
  };
  vm.createContext(context);
  const start = source.indexOf("function base64ToBytes(data)");
  const end = source.indexOf('document.getElementById("heard-play").addEventListener', start);
  const interruption = source.slice(source.indexOf("let interruptionVideoActive = false;"), source.indexOf("async function load()"));
  vm.runInContext('let currentMessage = "video-1", videoUrl = "", videoRequest = "", videoLoading = false, videoLoadPromise = null;\n' + interruption + source.slice(start, end), context);
  return { calls, handlers, video, context };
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

test("popping out a playing video transfers its interruption to the new window", async () => {
  const popup = videoPopup();
  await popup.handlers["load:click"]();
  await new Promise((resolve) => setImmediate(resolve));
  popup.handlers["video:playing"]();
  const begin = popup.calls.find(([name]) => name === "media_interruption_event");
  assert.equal(begin[1].event, "begin");
  await popup.handlers["popout:click"]();
  const opened = popup.calls.find(([name]) => name === "mention_video_popout");
  assert.equal(opened[1].interruptionId, begin[1].id);
  popup.handlers["video:playing"]();
  const events = popup.calls.filter(([name]) => name === "media_interruption_event");
  assert.equal(events.length, 2);
  assert.notEqual(events[1][1].id, events[0][1].id);
});

test("resuming an inline video reports the same interruption again", () => {
  const popup = videoPopup();
  popup.handlers["video:playing"]();
  popup.handlers["video:playing"]();
  const events = popup.calls.filter(([name]) => name === "media_interruption_event");
  assert.equal(events.length, 2);
  assert.equal(events[0][1].id, events[1][1].id);
});

for (const succeeds of [true, false]) {
  test(`switching messages during a ${succeeds ? "successful" : "failed"} video handoff releases the right source`, async () => {
    let finish;
    const popup = videoPopup(() => new Promise((resolve, reject) => { finish = succeeds ? resolve : reject; }));
    await popup.handlers["load:click"]();
    await new Promise((resolve) => setImmediate(resolve));
    popup.handlers["video:playing"]();
    const handoff = popup.handlers["popout:click"]();
    await new Promise((resolve) => setImmediate(resolve));
    vm.runInContext('releaseInlineVideoInterruption(); currentMessage = "video-2";', popup.context);
    const events = () => popup.calls.filter(([name]) => name === "media_interruption_event").map(([, args]) => args.event);
    assert.deepEqual(events(), ["begin"]);
    finish();
    await handoff;
    assert.deepEqual(events(), succeeds ? ["begin"] : ["begin", "end"]);
  });
}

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
    window: { addEventListener() {} }, document: { getElementById: (id) => elements[id] }, Blob, Uint8Array, atob,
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

test("resuming a popup voice note reports playback again", () => {
  const player = voicePlayer();
  player.handlers["audio:playing"]();
  player.handlers["audio:playing"]();
  assert.deepEqual(player.calls.filter(([name]) => name === "media_interruption_event").map(([, args]) => args.event), ["begin", "begin"]);
});

test("pausing a popup voice note keeps the interruption available for handoff", () => {
  const player = voicePlayer();
  player.audio.paused = false;
  player.handlers["audio:playing"]();
  player.audio.paused = true;
  player.handlers["audio:pause"]();
  assert.deepEqual(player.calls.filter(([name]) => name === "media_interruption_event").map(([, args]) => args.event), ["begin", "pause"]);
});

test("voice continuation keeps the interruption until the final note ends", async () => {
  const player = voicePlayer();
  player.handlers["play:click"]();
  await new Promise((resolve) => setImmediate(resolve));
  player.handlers["audio:playing"]();
  player.audio.paused = true;
  const first = player.handlers["audio:ended"]();
  player.setSelected("v2");
  player.finishAdvance("v2");
  await first;
  player.handlers["audio:playing"]();
  assert.deepEqual(player.calls.filter(([name]) => name === "media_interruption_event").map(([, args]) => args.event), ["begin", "begin"]);
  player.audio.paused = true;
  const last = player.handlers["audio:ended"]();
  player.finishAdvance(null);
  await last;
  assert.deepEqual(player.calls.filter(([name]) => name === "media_interruption_event").map(([, args]) => args.event), ["begin", "begin", "end"]);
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

test("Enter that confirms an input method composition does not send", () => {
  let handler, sends = 0;
  const context = { document: { getElementById: (id) => id === "text"
    ? { addEventListener: (event, fn) => { handler = fn; } }
    : { requestSubmit: () => { sends++; } } } };
  vm.createContext(context);
  const start = source.indexOf('document.getElementById("text").addEventListener("keydown"');
  vm.runInContext(source.slice(start, source.indexOf('document.getElementById("text").addEventListener("input"', start)), context);
  handler({ key: "Enter", isComposing: true, preventDefault() {} });
  handler({ key: "Enter", keyCode: 229, preventDefault() {} });
  assert.equal(sends, 0);
  handler({ key: "Enter", keyCode: 13, preventDefault() {} });
  assert.equal(sends, 1);
});

test("the native side hears when the popup starts and stops holding a draft", () => {
  const text = { value: "" };
  const calls = [];
  const context = {
    document: { getElementById: () => text },
    invoke: (command, args) => { calls.push([command, args.active]); return Promise.resolve(); },
  };
  vm.createContext(context);
  const start = source.indexOf("let reportedDraft");
  vm.runInContext("let voiceStarting = false, voiceBlob = null, attached = null, recorder = null;\n"
    + source.slice(start, source.indexOf("function clearVoice()", start)), context);
  const sync = () => vm.runInContext("syncDraft()", context);
  sync();
  text.value = "hi"; sync(); sync();
  text.value = ""; vm.runInContext('recorder = { state: "recording" }', context); sync();
  vm.runInContext("recorder = null", context); sync();
  assert.deepEqual(calls, [["mention_draft", false], ["mention_draft", true], ["mention_draft", false]]);
});
