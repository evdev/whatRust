// Run: node src-tauri/resources/voice.test.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "voice.js"), "utf8");

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log("  ok  " + msg);
  else {
    failures++;
    console.error("FAIL  " + msg);
  }
}

class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attrs = {};
    this.style = {};
    this.parentNode = null;
    this.listeners = {};
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return Object.hasOwn(this.attrs, key) ? this.attrs[key] : null; }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    this.children = this.children.filter((item) => item !== child);
    child.parentNode = null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  get firstChild() { return this.children[0] || null; }
  get parentElement() { return this.parentNode; }
  contains(node) {
    return node === this || this.children.some((child) => child.contains(node));
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children || []) {
        if (matches(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}
function matches(el, selector) {
  const found = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
  if (!found) return false;
  if (found[2] === undefined) return el.getAttribute(found[1]) != null;
  return el.getAttribute(found[1]) === found[2];
}

globalThis.window = globalThis;
globalThis.location = { origin: "https://web.whatsapp.com" };
globalThis.__WHATRUST_TEST = true;
globalThis.document = { createElement: (tag) => new El(tag) };
eval(source);
const api = globalThis.__whatrustVoiceApi;
const wav = api.pcmWav(new Float32Array([-1, 0, 1]));
const wavView = new DataView(wav.buffer);
assert(String.fromCharCode(...wav.slice(0, 4)) === "RIFF" && String.fromCharCode(...wav.slice(8, 12)) === "WAVE", "GenieX audio is a WAV file");
assert(wavView.getUint32(24, true) === 16000 && wavView.getUint16(22, true) === 1 && wavView.getUint16(34, true) === 16, "WAV is mono 16 kHz 16-bit PCM");
assert(wavView.getInt16(44, true) === -32768 && wavView.getInt16(46, true) === 0 && wavView.getInt16(48, true) === 32767, "PCM samples use the correct signed range");

const id = "false_123@c.us_ABC";
assert(api.isMessageId(id), "accepts a WhatsApp message id");
assert(!api.isMessageId("false_short"), "rejects an id without a message part");
assert(api.sameVoiceId("false_123@g.us_TOKEN_456@lid", "false_123@g.us_TOKEN"), "group IDs with and without a participant identify the same note");
assert(api.sameVoiceId("true_123@c.us_TOKEN_out", "true_123@c.us_TOKEN"), "outgoing IDs with and without the suffix identify the same note");
assert(!api.sameVoiceId("false_123@g.us_TOKEN_456@lid", "false_123@g.us_TOKEN_789@lid"), "different explicit group participants remain distinct");
assert(!api.sameVoiceId("false_123@g.us_TOKEN", "false_999@g.us_TOKEN"), "the same token in a different chat remains distinct");
assert(api.isVoiceMessage({ type: "ptt" }), "ptt is a voice note");
assert(api.isVoiceMessage({ attributes: { type: "audio" } }), "audio messages count");
assert(!api.isVoiceMessage({ type: "chat" }), "text messages are skipped");
assert(!api.isVoiceMessage(null), "missing messages are skipped");
assert(api.liveVoiceId({ id: { _serialized: id }, type: "ptt" }) === id, "incoming voice models expose their serialized id");
assert(api.liveVoiceId({ id: "true_123@c.us_SENT", type: "ptt" }) === "true_123@c.us_SENT", "outgoing voice notes are included");
assert(!api.liveVoiceId({ id, type: "video" }), "videos remain on demand");
assert(api.isVideoMessage({ type: "video" }) && api.isVideoMessage({ attributes: { type: "ptv" } }), "regular and instant videos are eligible");
assert(!api.isVideoMessage({ type: "image" }) && !api.isVideoMessage({ type: "video", isGif: true }) && !api.isVideoMessage({ type: "video", isViewOnce: true }), "photos, GIFs and view-once videos are excluded");
assert(!api.isVoiceMessage({ type: "ptt", isViewOnce: true }) && !api.liveVoiceId({ id, type: "ptt", attributes: { viewOnce: true } }), "view-once voice notes are not transcribed");
assert(api.lifetimeOf({ id, type: "chat", t: 100, ephemeralDuration: 60 }).expiresMs === 160000, "a disappearing message reports its expiry");
assert(api.lifetimeOf({ id, type: "revoked" }).revoked === true, "a deleted message is reported");
assert(api.lifetimeOf({ id, type: "chat", latestEditSenderTimestampMs: 5000 }).editedMs === 5000, "an edit is reported");
assert(api.lifetimeOf({ id, type: "chat", t: 100 }) === null, "an ordinary message reports nothing");
const thumbnailRow = {
  querySelector: (selector) => selector === "img" ? {} : null,
  querySelectorAll: () => [],
};
assert(api.mayContainVideo(thumbnailRow), "an unmarked thumbnail is checked against the message model");
const reactRow = { parentElement: null, getAttribute: () => null, __reactProps$test: { message: { id: { _serialized: id } } } };
assert(api.messageIdOf(reactRow) === id, "a message ID can be recovered from React props when the row has no data-id");
const bareRow = { parentElement: null, getAttribute: key => key === "data-id" ? "BARE1234567890" : null };
globalThis.WPP = { chat: { getActiveChat: () => ({ msgs: { models: [
  { id: { id: "BARE1234567890", _serialized: "false_123@c.us_BARE1234567890" } }
] } }) } };
assert(api.messageIdOf(bareRow) === "false_123@c.us_BARE1234567890", "a bare message ID is resolved from the active chat");
globalThis.WPP.chat.getActiveChat = () => ({ msgs: { models: [
  { id: { id: "BARE1234567890", _serialized: "false_123@c.us_BARE1234567890" } },
  { id: { id: "BARE1234567890", _serialized: "true_123@c.us_BARE1234567890" } }
] } });
assert(api.messageIdOf(bareRow) === "", "ambiguous bare IDs are not guessed");
delete globalThis.WPP;

const row = new El("div");
row.setAttribute("data-id", id);
const icon = new El("span");
icon.setAttribute("data-icon", "audio-play");
row.appendChild(icon);
assert(api.looksLikeVoiceRow(row), "a play icon marks the row");
assert(api.audioRetryDelay("bad_audio", 1) === 1000, "a refused note is tried again");
assert(api.audioRetryDelay({ message: "bad_audio" }, 8) === 8000, "later refusals wait longer, up to eight seconds");
assert(api.audioRetryDelay("bad_audio", 9) === 0, "a note that keeps failing is shown");
{
  let waited = 0, attempt = 1;
  for (let delay; (delay = api.audioRetryDelay("bad_audio_refused", attempt)); attempt++) waited += delay;
  assert(waited > 4 * 60000 && waited < 6 * 60000, "a note refused during a dictation is retried until it can finish");
  assert(api.audioRetryDelay("bad_audio", 9) === 0, "a video that cannot be read is not downloaded for five minutes");
}
assert(api.audioRetryDelay("fluidvoice", 1) === 0, "a missing FluidVoice is not retried as busy");
assert(api.audioRetryDelay("too_large", 1) === 0, "an oversized note is not retried");
const chat = { getMessageById: function () {}, downloadMedia: function () {} };
assert(api.chatApiReady({ chat: chat, isReady: true }), "a ready chat api can transcribe");
assert(api.chatApiReady({ chat: chat, isReady: false, conn: { isMainReady: function () { return true; } } }), "an already-connected account can transcribe without the loader flag");
assert(!api.chatApiReady({ chat: chat, isReady: false, conn: { isMainReady: function () { return false; } } }), "a signed-out page waits");
assert(!api.chatApiReady({ isReady: true }), "missing chat methods wait");
assert(!api.chatApiReady({
  get chat() { throw new Error("chat"); },
  isReady: true,
}), "a throwing chat lookup does not stick the watcher");
row.getBoundingClientRect = () => ({ top: 10, bottom: 40, left: 0, right: 80, width: 80, height: 30 });
assert(api.intersectsViewport(row, { width: 400, height: 300 }), "on-screen row is visible");
assert(!api.intersectsViewport(row, { width: 400, height: 5 }), "a row below the viewport is not visible");

const packed = api.pack(id, new Uint8Array([1, 2, 3]), 1_700_000_000_000);
assert(packed[0] === 0 && packed[1] === id.length, "frame length is a big-endian u16");
assert(packed.length === 2 + id.length + 8 + 3 && packed[packed.length - 1] === 3, "frame ends with the audio");
const timeAt = 2 + id.length;
const hi = (packed[timeAt] * 16777216) + (packed[timeAt + 1] * 65536) + (packed[timeAt + 2] * 256) + packed[timeAt + 3];
const lo = (packed[timeAt + 4] * 16777216) + (packed[timeAt + 5] * 65536) + (packed[timeAt + 6] * 256) + packed[timeAt + 7];
assert(hi * 4294967296 + lo === 1_700_000_000_000, "frame carries the message time");
const seconds = api.pack(id, new Uint8Array([9]), 5);
const secondsAt = 2 + id.length;
const secondsHi = (seconds[secondsAt] * 16777216) + (seconds[secondsAt + 1] * 65536) + (seconds[secondsAt + 2] * 256) + seconds[secondsAt + 3];
const secondsLo = (seconds[secondsAt + 4] * 16777216) + (seconds[secondsAt + 5] * 65536) + (seconds[secondsAt + 6] * 256) + seconds[secondsAt + 7];
assert(secondsHi * 4294967296 + secondsLo === 5000, "a WhatsApp second timestamp is stored as milliseconds");

const view = { id, status: "ready", text: "olá", translation: "hello" };
const outer = new El("div");
const inner = new El("div");
outer.appendChild(inner);
api.renderBox(outer, view, { translate: false });
api.renderBox(inner, view, { translate: false });
assert(outer.querySelectorAll("[data-wr-voice]").length === 2, "the old nested-row rendering can duplicate a transcript");
api.renderRows([outer, inner], view, { translate: false });
assert(outer.querySelectorAll("[data-wr-voice]").length === 1 && inner.querySelector("[data-wr-voice]"), "nested matching rows keep only the inner transcript");
api.renderRows([outer, inner], view, { translate: false });
assert(outer.querySelectorAll("[data-wr-voice]").length === 1, "repeated scans do not duplicate nested transcripts");
const separate = new El("div");
api.renderRows([outer, inner, separate], view, { translate: false });
assert(separate.querySelector("[data-wr-voice]"), "separate message instances each retain a transcript");
const sibling = new El("div");
outer.appendChild(sibling);
api.renderRows([outer, inner, sibling], view, { translate: false });
api.renderRows([outer, inner, sibling], view, { translate: false });
assert(inner.querySelector("[data-wr-voice]") && sibling.querySelector("[data-wr-voice]") && outer.querySelectorAll("[data-wr-voice]").length === 2, "nested sibling instances retain their transcripts across scans");
const duplicate = new El("div");
duplicate.setAttribute("data-wr-voice", id);
inner.appendChild(duplicate);
api.renderRows([outer, inner, sibling], view, { translate: false });
assert(inner.querySelectorAll("[data-wr-voice]").length === 1 && sibling.querySelector("[data-wr-voice]"), "duplicate panels in one row are removed without affecting its sibling");
api.renderBox(row, view, { translate: true });
api.renderBox(row, view, { translate: true });
assert(row.querySelectorAll("[data-wr-voice]").length === 1, "rendering twice keeps a single box");
const box = row.querySelector("[data-wr-voice]");
assert(box.children.some((child) => child.textContent === "olá"), "transcript is shown");
assert(box.children.some((child) => child.textContent === "hello"), "translation is shown when enabled");
globalThis.__whatrustVoiceReplacement = () => ({ enabled: true, translation: "hello" });
let previewedOriginal = "";
globalThis.__whatrustTranslationPopover = (_card, source) => { previewedOriginal = source.text; };
api.renderBox(row, view, { translate: true });
assert(box.querySelector("[data-wr-voice-text]").style.display === "none", "replacement preserves the original transcript for other features");
assert(box.children.some(child => child.children.some(part => part.textContent === "hello")), "replacement shows the translated voice transcript");
assert(previewedOriginal === "olá", "voice translation hover receives the original transcript");
let receivedFallback = null;
globalThis.__whatrustVoiceReplacement = (_id, _original, fallback) => {
  receivedFallback = fallback;
  return { enabled: true, translation: fallback };
};
const editedView = { id, status: "ready", text: "olá", translation: "hello" };
api.renderBox(row, editedView, { translate: true });
editedView.text = "adeus";
api.renderBox(row, editedView, { translate: true });
assert(receivedFallback === "", "an edited transcript does not reuse its earlier translation");
globalThis.__whatrustVoiceReplacement = (_id, _original, fallback) => ({ enabled: true, translation: fallback });
const storedWhenDisabled = { id, status: "ready", text: "olá", translation: "hello", translation_key: "same" };
api.renderBox(row, storedWhenDisabled, { translate: false, translation_key: "same" });
assert(box.children.some(child => child.children.some(part => part.textContent === "hello")), "replacement can reuse a saved transcript translation when automatic translation is disabled");
delete globalThis.__whatrustVoiceReplacement;
delete globalThis.__whatrustTranslationPopover;
api.renderBox(row, view, { translate: false });
assert(box.children.some((child) => child.textContent === "hello"), "an existing transcript translation remains visible without automatic translation");
assert(row.querySelectorAll("[data-wr-voice]").length === 1, "updating the box does not duplicate it");
const earlyButtons = box.children.filter((child) => child.tagName === "button");
assert(earlyButtons.length === 0, "a transcript no longer has a Summarize button");
api.renderBox(row, { ...view, media: "video" }, { translate: false });
assert(box.children.some((child) => child.tagName === "button" && child.textContent === "Resumir"), "video transcripts retain their Summarize button");
assert(box.style.cssText.includes("rgba(255,255,255,0.62)"), "a received note uses a translucent white panel");
const sent = "true_123@c.us_ABC";
assert(api.panelStyle(sent, null).includes("rgba(217,253,211,0.62)"), "a sent note falls back to translucent green");
assert(
  api.panelStyle(id, { background: { r: 0, g: 92, b: 75, a: 1 }, color: "rgb(233,237,239)" }).includes("rgba(0,92,75,0.62)"),
  "a sampled bubble color replaces the fallback"
);
assert(api.parseColor("rgba(255, 255, 255, 0)").a === 0, "a transparent bubble color is recognized");

globalThis.__WR_LANG = "en";
let retriedId = "";
globalThis.__whatrustVoiceRetry = value => { retriedId = value; };
api.renderBox(row, { id, status: "ready", text: "  " }, { translate: false });
assert(box.children[0].textContent === "No speech recognized." && box.children[1].textContent === "Try again", "an empty transcript shows retry directly below the message");
box.children[1].listeners.click.forEach(fn => fn({ stopPropagation() {} }));
assert(retriedId === id, "the empty transcript retry targets its message");
delete globalThis.__whatrustVoiceRetry;
api.renderBox(row, { id, status: "ready", text: "olá", summary: "- buy milk\n- call Sam" }, { translate: false });
const summarized = row.querySelector("[data-wr-voice]");
const add = summarized.children.find((child) => child.tagName === "button" && child.textContent === "Add to To-Do");
assert(add, "a summary adds Add to To-Do");
assert(summarized.querySelector("[data-wr-voice-text]").textContent === "olá", "the transcript is tagged");
const summaryList = summarized.querySelector("[data-wr-voice-summary]");
assert(
  summaryList && summaryList.children.some((child) => child.textContent === "buy milk") && summaryList.tagName !== "button",
  "the summary points are tagged separately from the button"
);
let captured = null;
globalThis.__whatrustTodoFromVoice = (payload) => { captured = payload; };
add.listeners.click.forEach((fn) => fn({ stopPropagation() {} }));
assert(
  captured && captured.id === id && captured.summary === "- buy milk\n- call Sam" && captured.transcript === "olá",
  "Add to To-Do sends the summary and the voice note"
);
let currentVoiceIdentity = "111@c.us";
globalThis.__wrMediaAccountIdentity = () => currentVoiceIdentity;
const scopedRow = new El("div");
scopedRow.setAttribute("data-id", id);
api.renderBox(scopedRow, { id, status: "ready", text: "hello", summary: "- follow up" }, { translate: false });
const scopedAdd = scopedRow.querySelector("[data-wr-voice]").children.find(child => child.tagName === "button");
captured = null;
scopedAdd.listeners.click.forEach(fn => fn({ stopPropagation() {} }));
assert(captured && captured.summary === "- follow up", "a current voice card can add its summary");
captured = null;
currentVoiceIdentity = "222@c.us";
scopedAdd.listeners.click.forEach(fn => fn({ stopPropagation() {} }));
assert(!captured, "a stale voice card cannot add a summary after an account switch");
delete globalThis.__wrMediaAccountIdentity;
api.renderBox(row, { id, status: "ready", text: "olá", summary: "" }, { translate: true });
assert(
  !row.querySelector("[data-wr-voice]").children.some((child) => child.textContent === "Add to To-Do"),
  "Add to To-Do waits for a summary"
);
delete globalThis.__WR_LANG;

api.renderBox(row, {
  id,
  status: "ready",
  text: "olá",
  summary: "first\n- second\n\n1. third\n3 people\n1.5 liters",
}, { translate: false });
const transcript = box.children.find((child) => child.textContent === "olá");
const card = box.children.find((child) => String(child.style.cssText || "").includes("rgba(255,196,120,0.9)"));
assert(transcript && transcript !== card, "transcript stays outside the summary card");
assert(!String(transcript.style.cssText || "").includes("font-weight:700") && transcript.style.fontWeight !== "700", "transcript is not bold");
assert(card.style.cssText.includes("color:#3a2415") && card.style.cssText.includes("font-weight:700"), "summary card is apricot with dark bold text");
assert(card.children[0].textContent === "Resumo", "summary card is labeled");
const items = card.children.find((child) => child.tagName === "ul").children;
assert(items.map((item) => item.textContent).join("|") === "first|second|third|3 people|1.5 liters", "summary lines become bullets with markers removed");
assert(items.every((item) => item.style.cssText.includes("font-weight:700")), "summary points are bold");
api.renderBox(row, { id, status: "ready", text: "olá", summary: " \n- \n" }, { translate: false });
assert(!box.children.some((child) => String(child.style.cssText || "").includes("rgba(255,196,120,0.9)")), "a blank summary renders no card");

let active = 0;
let peak = 0;
const release = {};
const queue = api.createQueue(2, (item) => new Promise((resolve) => {
  active += 1;
  peak = Math.max(peak, active);
  release[item] = () => { active -= 1; resolve(); };
}));
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
assert(queue.add("a") && queue.add("b") && queue.add("c"), "three ids are accepted");
assert(queue.add("a") === false, "an id already queued is not added again");
await flush();
assert(peak === 2 && active === 2, "only two transcriptions run at once");
assert(queue.state("c") === "queued", "the third id waits");
release.a();
await flush();
assert(active === 2 && queue.state("c") === "run", "the waiter starts when a slot frees");
release.b();
release.c();
await flush();
assert(queue.forget("a"), "a finished id can be retried");
assert(queue.add("a"), "retry queues it again");
await flush();
release.a();
await flush();
assert(queue.state("a") === "done", "the retry finishes");
assert(api.enqueueMissing(queue, "a"), "a finished id is queued again when the note is missing");
const heldRun = api.createQueue(1, () => new Promise(() => {}));
assert(heldRun.add("busy"), "a held transcription is accepted");
await flush();
assert(heldRun.state("busy") === "run", "the held transcription is running");
assert(api.enqueueMissing(heldRun, "busy") === false, "a running transcription is not started twice");

const held = {
  shown: { id: "shown", status: "ready", text: "on screen" },
  gone: { id: "gone", status: "ready", text: "released" },
  failed: { id: "failed", status: "error", notice: "llm" },
  running: { id: "running", status: "ready", text: "still working" },
};
const heldAnchors = {
  shown: { isConnected: true },
  gone: { isConnected: false },
  failed: { isConnected: false },
  running: { isConnected: false },
};
const paintCache = [];
api.retainVisible(held, heldAnchors, { shown: true }, { running: true }, paintCache);
assert(held.shown && held.shown.text === "on screen", "a visible transcript stays");
assert(!held.gone && paintCache.some((view) => view.id === "gone" && view.text === "released"), "a detached transcript is released");
assert(api.releasedView(paintCache, "gone").text === "released", "a released transcript can be painted again");
assert(held.failed && held.failed.status === "error", "an error marker is kept");
assert(held.running && held.running.text === "still working", "a running note survives the sweep");
assert(!heldAnchors.gone && !heldAnchors.failed, "a detached row is not kept alive");
assert(heldAnchors.shown, "a connected row stays anchored");
const overflow = [];
const many = {};
for (let n = 0; n < 33; n++) many["n" + n] = { id: "n" + n, status: "ready", text: String(n) };
api.retainVisible(many, {}, {}, {}, overflow);
assert(overflow.length === 32 && overflow[0].text === "1" && overflow[31].text === "32", "the paint cache keeps the newest 32");
const stale = {};
for (let n = 0; n < 405; n++) stale["s" + n] = { skip: true };
stale.keep = { skip: true };
api.capIdMap(stale, { keep: true }, 400);
assert(Object.keys(stale).length === 400 && stale.keep.skip === true, "stale markers stay under the cap and a kept id survives");

// Exercise the live event path with no chat DOM: a saved transcript must be
// reused, while a new incoming note is downloaded and saved immediately.
const listeners = {};
const calls = [];
const savedId = "false_123@c.us_SAVED";
const newId = "false_456@c.us_NEW";
const sentId = "true_456@c.us_SENT";
let finishSummary;
let incomingMonitor;
const summaryResult = new Promise(resolve => { finishSummary = resolve; });
const live = {
  location: { origin: "https://web.whatsapp.com" },
  WPP: { isReady: true, on: (event, fn) => { listeners[event] = fn; }, chat: {
    getMessageById: async () => { throw new Error("unexpected lookup"); },
    downloadMedia: async (noteId) => { calls.push(["download", noteId]); return new Blob(["audio"]); },
  } },
  __TAURI__: { core: { invoke: async (cmd, args) => {
    calls.push([cmd, args?.id]);
    if (cmd === "voice_prefs") return { enabled: true };
    if (cmd === "voice_lookup") return args.id === savedId ? { id: args.id, status: "ready", text: "saved" } : { status: "missing" };
    if (cmd === "transcribe_voice") return { id: newId, status: "ready", text: "new" };
    if (cmd === "summarize_voice") return summaryResult;
  } } },
  setInterval: (fn, ms) => { if (ms === 5000) incomingMonitor = fn; return 1; }, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
  Blob, Uint8Array, TextEncoder, Promise,
};
live.window = live;
runInNewContext(source, live);
await new Promise((resolve) => setImmediate(resolve));
listeners["chat.new_message"]({ id: { _serialized: savedId }, type: "ptt" });
listeners["chat.new_message"]({ id: newId, type: "audio" });
listeners["chat.new_message"]({ id: newId, type: "audio" });
listeners["chat.new_message"]({ id: sentId, type: "ptt" });
for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
assert(calls.some(([cmd, noteId]) => cmd === "voice_lookup" && noteId === savedId), "incoming notes check the saved transcript first");
assert(!calls.some(([cmd, noteId]) => cmd === "download" && noteId === savedId), "a saved transcript avoids another download");
assert(calls.filter(([cmd, noteId]) => cmd === "download" && noteId === newId).length === 1, "a new note is downloaded once without opening its chat");
assert(calls.some(([cmd, noteId]) => cmd === "download" && noteId === sentId), "an outgoing note is downloaded without opening its chat");
assert(calls.filter(([cmd]) => cmd === "transcribe_voice").length === 2, "incoming and outgoing notes are sent for transcription");
const groupId = "false_123@g.us_SAMEGROUPMESSAGE_456@lid";
const groupAlias = "false_123@g.us_SAMEGROUPMESSAGE";
listeners["chat.new_message"]({ id: groupId, type: "ptt" });
listeners["chat.new_message"]({ id: groupAlias, type: "ptt" });
for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
assert(calls.filter(([cmd, noteId]) => cmd === "voice_lookup" && (noteId === groupId || noteId === groupAlias)).length === 1, "group ID variants share one live lookup");
assert(calls.filter(([cmd, noteId]) => cmd === "download" && (noteId === groupId || noteId === groupAlias)).length === 1, "group ID variants start one transcription");
listeners["chat.new_message"]({ id: groupAlias, type: "ptt" });
await new Promise((resolve) => setImmediate(resolve));
assert(calls.filter(([cmd, noteId]) => cmd === "voice_lookup" && (noteId === groupId || noteId === groupAlias)).length === 1, "a later alias reuses the finished transcript");
const firstSummary = live.__whatrustVoiceSummarize(savedId);
const secondSummary = live.__whatrustVoiceSummarize(savedId);
assert(firstSummary === secondSummary, "repeated requests share the same voice summary operation");
assert(calls.filter(([cmd]) => cmd === "summarize_voice").length === 1, "only one summary request reaches the backend");
finishSummary({ summary: "saved point" });
assert(await firstSummary === "saved point", "the live voice summary returns its result");
const oldVoiceListener = listeners["chat.new_message"], firstWpp = live.WPP;
const replacementListeners = {}, registrationCount = [];
live.WPP = { ...firstWpp, on(event, fn) { registrationCount.push(event); replacementListeners[event] = fn; } };
incomingMonitor();
incomingMonitor();
const replacementId = "false_456@c.us_NEWCONNECTION";
replacementListeners["chat.new_message"]({ id: replacementId, type: "ptt" });
oldVoiceListener({ id: "false_456@c.us_OLDCONNECTION", type: "ptt" });
for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
assert(registrationCount.filter((event) => event === "chat.new_message").length === 1, "a replacement WhatsApp object receives one live voice listener");
assert(calls.some(([cmd, noteId]) => cmd === "voice_lookup" && noteId === replacementId), "new connection voice notes are processed");
assert(!calls.some(([cmd, noteId]) => cmd === "voice_lookup" && noteId === "false_456@c.us_OLDCONNECTION"), "events from the old connection are ignored");
let replacementTimers = 0;
live.setTimeout = () => { replacementTimers++; return 1; };
live.__whatrustVoicePrefs({ enabled: true, replace_original: true });
assert(replacementTimers === 0, "changing only the replacement preference does not schedule a transcript refresh");
live.__whatrustVoicePrefs({ enabled: false });
listeners["chat.new_message"]({ id: "false_456@c.us_DISABLED", type: "ptt" });
await new Promise((resolve) => setImmediate(resolve));
assert(!calls.some(([cmd, noteId]) => cmd === "voice_lookup" && noteId === "false_456@c.us_DISABLED"), "disabled transcription ignores incoming notes");

// A retry must paint progress while it waits behind two active notes, and a
// repeated click must not enqueue another copy of the same audio.
const queuedListeners = {};
const queuedTarget = "false_123@c.us_EMPTYRETRY";
const queuedRow = new El("div");
queuedRow.setAttribute("data-id", queuedTarget);
const queuedDownloads = [];
const pendingDownloads = {};
const raceTarget = "false_123@c.us_RACERETRY";
let finishOldLookup;
const queuedLive = {
  location: { origin: "https://web.whatsapp.com" },
  __WHATRUST_AUDIO_SMOKE: true,
  document: { createElement: tag => new El(tag), querySelectorAll: selector => selector === `[data-id="${queuedTarget}"]` ? [queuedRow] : [] },
  WPP: { isReady: true, on: (event, fn) => { queuedListeners[event] = fn; }, chat: {
    getMessageById: async () => null,
    downloadMedia(id) {
      queuedDownloads.push(id);
      if (id === queuedTarget) return Promise.resolve(new Blob(["audio"]));
      return new Promise(resolve => { pendingDownloads[id] = resolve; });
    },
  } },
  __TAURI__: { core: { invoke: async (cmd, args) => {
    if (cmd === "voice_prefs") return { enabled: true };
    if (cmd === "voice_lookup") {
      if (args.id === raceTarget) return new Promise(resolve => { finishOldLookup = resolve; });
      return args.id === queuedTarget ? { id: queuedTarget, status: "ready", text: "" } : { status: "missing" };
    }
    if (cmd === "transcribe_voice") {
      const length = args[0] * 256 + args[1];
      const id = new TextDecoder().decode(args.slice(2, 2 + length));
      return { id, status: "ready", text: "recognized" };
    }
  } } },
  setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
  Blob, Uint8Array, TextEncoder, Promise,
};
queuedLive.window = queuedLive;
runInNewContext(source, queuedLive);
await new Promise(resolve => setImmediate(resolve));
queuedListeners["chat.new_message"]({ id: queuedTarget, type: "ptt" });
for (let n = 0; n < 4; n++) await new Promise(resolve => setImmediate(resolve));
for (const id of ["false_123@c.us_BUSY1", "false_123@c.us_BUSY2"]) queuedListeners["chat.new_message"]({ id, type: "ptt" });
for (let n = 0; n < 4; n++) await new Promise(resolve => setImmediate(resolve));
const queuedRetryButton = queuedRow.querySelector("[data-wr-voice]").children[1];
queuedRetryButton.listeners.click.forEach(fn => fn({ stopPropagation() {} }));
assert(queuedLive.__whatrustAudioSmoke.state(queuedTarget).queued === "queued", "retry waits for an occupied transcription queue");
assert(queuedRow.querySelector("[data-wr-voice]").children[0].textContent === "Transcrevendo…", "a queued retry immediately displays transcription progress");
queuedLive.__whatrustVoiceRetry(queuedTarget);
queuedListeners["chat.new_message"]({ id: raceTarget, type: "ptt" });
for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve));
queuedLive.__whatrustVoiceRetry(raceTarget);
finishOldLookup({ id: raceTarget, status: "ready", text: "" });
for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve));
assert(queuedLive.__whatrustAudioSmoke.view(raceTarget).status === "loading", "an older saved-result lookup cannot overwrite retry progress");
pendingDownloads["false_123@c.us_BUSY1"](new Blob(["audio"]));
for (let n = 0; n < 8; n++) await new Promise(resolve => setImmediate(resolve));
assert(queuedDownloads.filter(id => id === queuedTarget).length === 1, "repeated retry clicks download the note only once");
assert(queuedLive.__whatrustAudioSmoke.view(queuedTarget).text === "recognized", "the queued retry displays its new transcript");

// A pending download must not cross a disabled/re-enabled setting or a session change.
const interruptedListeners = {}, interruptedDownloads = {}, interruptedCalls = [];
let interruptedIdentity = "111@c.us";
const interruptedLive = {
  location: { origin: "https://web.whatsapp.com" },
  __WHATRUST_AUDIO_SMOKE: true,
  document: { createElement: tag => new El(tag), querySelectorAll: () => [] },
  __wrMediaAccountIdentity: () => interruptedIdentity,
  WPP: { isReady: true, on: (event, fn) => { interruptedListeners[event] = fn; }, chat: {
    getMessageById: async () => null,
    downloadMedia: id => new Promise(resolve => { interruptedDownloads[id] = resolve; }),
  } },
  __TAURI__: { core: { invoke: async (cmd, args) => {
    interruptedCalls.push(cmd);
    if (cmd === "voice_prefs") return { enabled: true, video: true };
    if (cmd === "voice_lookup") return { id: args.id, status: "missing" };
    return { status: "ready", text: "transcribed" };
  } } },
  setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
  Blob, Uint8Array, TextEncoder, Promise,
};
interruptedLive.window = interruptedLive;
runInNewContext(source, interruptedLive);
await new Promise(resolve => setImmediate(resolve));
const interruptedVoice = "false_123@c.us_INTERRUPTEDVOICE";
const secondInterruptedVoice = "false_123@c.us_INTERRUPTEDSECOND";
const queuedInterruptedVoice = "false_123@c.us_INTERRUPTEDQUEUED";
const interruptedVideo = "false_123@c.us_INTERRUPTEDVIDEO";
interruptedListeners["chat.new_message"]({ id: interruptedVoice, type: "ptt" });
interruptedListeners["chat.new_message"]({ id: secondInterruptedVoice, type: "ptt" });
interruptedListeners["chat.new_message"]({ id: queuedInterruptedVoice, type: "ptt" });
interruptedLive.__whatrustVideoTranscribe(interruptedVideo);
for (let n = 0; n < 4; n++) await new Promise(resolve => setImmediate(resolve));
assert(!interruptedDownloads[queuedInterruptedVoice], "the third voice waits for a queue slot");
interruptedLive.__whatrustVoicePrefs({ enabled: false, video: false });
interruptedLive.__whatrustVoicePrefs({ enabled: true, video: true });
interruptedDownloads[interruptedVoice](new Blob(["old voice"]));
interruptedDownloads[secondInterruptedVoice](new Blob(["old voice 2"]));
interruptedDownloads[interruptedVideo](new Blob(["old video"]));
for (let n = 0; n < 5; n++) await new Promise(resolve => setImmediate(resolve));
assert(!interruptedCalls.includes("transcribe_voice") && !interruptedCalls.includes("transcribe_video"), "downloads begun before disabling are not submitted after re-enabling");
assert(!interruptedDownloads[queuedInterruptedVoice], "a voice queued before disabling does not start under the replacement settings");
const changedIdentityVoice = "false_123@c.us_CHANGEDIDENTITY";
interruptedListeners["chat.new_message"]({ id: changedIdentityVoice, type: "ptt" });
for (let n = 0; n < 4; n++) await new Promise(resolve => setImmediate(resolve));
interruptedIdentity = "222@c.us";
interruptedDownloads[changedIdentityVoice](new Blob(["old account"]));
for (let n = 0; n < 5; n++) await new Promise(resolve => setImmediate(resolve));
assert(!interruptedCalls.includes("transcribe_voice"), "an old account's download is not submitted after identity changes");
const currentIdentityVoice = "false_123@c.us_CURRENTIDENTITY";
interruptedListeners["chat.new_message"]({ id: currentIdentityVoice, type: "ptt" });
for (let n = 0; n < 4; n++) await new Promise(resolve => setImmediate(resolve));
interruptedDownloads[currentIdentityVoice](new Blob(["new account"]));
for (let n = 0; n < 5; n++) await new Promise(resolve => setImmediate(resolve));
assert(interruptedCalls.includes("transcribe_voice"), "a new account can still submit its own voice note");
interruptedLive.WPP.chat.downloadMedia = () => { throw new Error("download unavailable"); };
const failedVoice = "false_123@c.us_SYNCFAILVOICE";
const failedVideo = "false_123@c.us_SYNCFAILVIDEO";
interruptedListeners["chat.new_message"]({ id: failedVoice, type: "ptt" });
interruptedLive.__whatrustVideoTranscribe(failedVideo);
for (let n = 0; n < 5; n++) await new Promise(resolve => setImmediate(resolve));
assert(interruptedLive.__whatrustAudioSmoke.view(failedVoice)?.status === "error", "a synchronous voice download failure exits the loading state");
assert(interruptedLive.__whatrustAudioSmoke.view(failedVideo)?.status === "error", "a synchronous video download failure exits the loading state");
const lookupScopeId = "false_123@c.us_LOOKUPSCOPE";
const lookupResolves = [];
interruptedLive.__TAURI__.core.invoke = (cmd, args) => {
  if (cmd === "voice_lookup" && args.id === lookupScopeId) return new Promise(resolve => lookupResolves.push(resolve));
  return Promise.resolve(null);
};
interruptedListeners["chat.new_message"]({ id: lookupScopeId, type: "ptt" });
await new Promise(resolve => setImmediate(resolve));
interruptedIdentity = "333@c.us";
interruptedListeners["chat.new_message"]({ id: lookupScopeId, type: "ptt" });
await new Promise(resolve => setImmediate(resolve));
assert(lookupResolves.length === 2, "a new account does not reuse an old account's pending lookup");
lookupResolves[0]({ id: lookupScopeId, status: "ready", text: "old account" });
await new Promise(resolve => setImmediate(resolve));
assert(!interruptedLive.__whatrustAudioSmoke.view(lookupScopeId), "an old lookup cannot populate the new account's cache");
lookupResolves[1]({ id: lookupScopeId, status: "ready", text: "new account" });
await new Promise(resolve => setImmediate(resolve));
assert(interruptedLive.__whatrustAudioSmoke.view(lookupScopeId).text === "new account", "the new account can show its own transcript");
const summaryResolves = [];
interruptedLive.__TAURI__.core.invoke = (cmd, args) => {
  if (cmd === "summarize_voice") return new Promise(resolve => summaryResolves.push(resolve));
  if (cmd === "voice_lookup") return Promise.resolve({ id: args.id, status: "ready", text: "current transcript" });
  return Promise.resolve(null);
};
const staleSummary = interruptedLive.__whatrustVoiceSummarize(lookupScopeId);
const staleSummaryRejection = staleSummary.catch(error => error);
interruptedIdentity = "444@c.us";
interruptedListeners["chat.new_message"]({ id: lookupScopeId, type: "ptt" });
await new Promise(resolve => setImmediate(resolve));
const currentSummary = interruptedLive.__whatrustVoiceSummarize(lookupScopeId);
assert(summaryResolves.length === 2, "summary requests are scoped to the account");
summaryResolves[0]({ summary: "old summary" });
assert((await staleSummaryRejection).message === "account_unavailable", "a stale summary is rejected");
assert(interruptedLive.__whatrustVoiceSummarize(lookupScopeId) === currentSummary, "old summary cleanup cannot remove the new request");
summaryResolves[1]({ summary: "new summary" });
assert(await currentSummary === "new summary", "the current account receives its own summary");
let releaseOldTranscript;
interruptedLive.__TAURI__.core.invoke = cmd => cmd === "voice_transcript_text" ? new Promise(resolve => { releaseOldTranscript = resolve; }) : Promise.resolve(null);
const staleTranscript = interruptedLive.__whatrustVoiceTranscript(lookupScopeId);
const staleTranscriptRejection = staleTranscript.catch(error => error);
interruptedIdentity = "555@c.us";
releaseOldTranscript("old transcript");
assert((await staleTranscriptRejection).message === "account_unavailable", "a saved transcript cannot cross accounts");

// A stored voice note can be shown in replacement mode without enabling the
// transcription watcher or invoking the provider-backed voice lookup.
const storedCalls = [];
const savedVoiceId = "false_123@c.us_READONLY";
const storedRow = new El("div");
storedRow.setAttribute("data-id", savedVoiceId);
let readStoredVoice = async () => ({ id: savedVoiceId, status: "ready", text: "hola", translation: "hello", translation_key: "same" });
const storedLive = {
  location: { origin: "https://web.whatsapp.com" },
  document: { createElement: tag => new El(tag), querySelectorAll: () => [] },
  __TAURI__: { core: { invoke: async (cmd) => {
    storedCalls.push(cmd);
    if (cmd === "voice_prefs") return { enabled: false, translate: false, replace_original: true, translation_key: "same" };
    if (cmd === "voice_saved_view") return readStoredVoice();
    throw new Error("unexpected provider-backed request");
  } } },
  __whatrustVoiceReplacement: (_id, _original, fallback) => ({ enabled: true, translation: fallback }),
  setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
  Blob, Uint8Array, TextEncoder, Promise,
};
storedLive.window = storedLive;
runInNewContext(source, storedLive);
await new Promise(resolve => setImmediate(resolve));
storedLive.__whatrustShowStoredVoice(savedVoiceId, storedRow, false);
await new Promise(resolve => setImmediate(resolve));
const storedBox = storedRow.querySelector("[data-wr-voice]");
assert(storedBox && storedBox.children.some(child => child.children.some(part => part.textContent === "hello")), "saved voice translation appears with transcription and automatic translation disabled");
assert(storedCalls.filter(cmd => cmd === "voice_saved_view").length === 1 && !storedCalls.includes("voice_lookup"), "saved voice replacement only reads local data");
const translatedGroupRow = new El("div");
translatedGroupRow.setAttribute("data-id", groupAlias);
let finishGroupSaved;
readStoredVoice = () => new Promise(resolve => { finishGroupSaved = resolve; });
const groupReadsBefore = storedCalls.filter(cmd => cmd === "voice_saved_view").length;
storedLive.__whatrustShowStoredVoice(groupId, translatedGroupRow, false);
storedLive.__whatrustShowStoredVoice(groupAlias, translatedGroupRow, false);
finishGroupSaved({ id: groupId, status: "ready", text: "hola", translation: "hello", translation_key: "same" });
await new Promise(resolve => setImmediate(resolve));
storedLive.__whatrustRepaintVoice(groupAlias);
const translatedGroupBox = translatedGroupRow.querySelector("[data-wr-voice]");
assert(storedCalls.filter(cmd => cmd === "voice_saved_view").length === groupReadsBefore + 1, "replacement shares a saved voice read across group ID variants");
assert(translatedGroupRow.querySelectorAll("[data-wr-voice]").length === 1 && translatedGroupBox.querySelector("[data-wr-voice-text]").style.display === "none" && translatedGroupBox.children.some(child => child.children.some(part => part.textContent === "hello")), "replacement displays one translation and hides the transcript across ID variants");
const movingId = "false_123@g.us_REPLACEMENTANCHOR";
const movingOuter = new El("div");
movingOuter.setAttribute("data-id", "REPLACEMENTANCHOR");
const movingInner = movingOuter.appendChild(new El("div"));
readStoredVoice = async () => ({ id: movingId, status: "ready", text: "hola", translation: "hello", translation_key: "same" });
storedLive.__whatrustShowStoredVoice(movingId, movingOuter, false);
await new Promise(resolve => setImmediate(resolve));
storedLive.__whatrustShowStoredVoice(movingId, movingInner, false);
assert(movingOuter.querySelectorAll("[data-wr-voice]").length === 1, "replacement changing to a nested anchor retains one transcript panel");
const exactId = "false_123@g.us_EXACTANCHOR";
const exactOuter = new El("div");
exactOuter.setAttribute("data-id", exactId);
const exactInner = exactOuter.appendChild(new El("div"));
storedLive.document.querySelectorAll = selector => selector === `[data-id="${exactId}"]` ? [exactOuter] : [];
readStoredVoice = async () => ({ id: exactId, status: "ready", text: "hola", translation: "hello", translation_key: "same" });
storedLive.__whatrustShowStoredVoice(exactId, exactOuter, false);
await new Promise(resolve => setImmediate(resolve));
const exactBox = exactOuter.querySelector("[data-wr-voice]");
storedLive.__whatrustShowStoredVoice(exactId, exactInner, false);
storedLive.__whatrustShowStoredVoice(exactId, exactOuter, false);
storedLive.__whatrustShowStoredVoice(exactId, exactInner, false);
assert(exactOuter.querySelectorAll("[data-wr-voice]").length === 1 && exactOuter.querySelector("[data-wr-voice]") === exactBox, "an exact outer ID preserves its panel as the anchor alternates");
storedLive.document.querySelectorAll = () => [];
storedRow.setAttribute("data-id", "false_123@c.us_NEWROW");
storedLive.__whatrustRepaintVoice(savedVoiceId);
assert(!storedRow.querySelector("[data-wr-voice]"), "a voice repaint removes a translation from a recycled message row");
const bareVoiceRow = new El("div");
bareVoiceRow.setAttribute("data-id", "BAREID");
const bareVoiceBox = bareVoiceRow.appendChild(new El("div"));
bareVoiceBox.setAttribute("data-wr-voice", "true_123@c.us_BAREID_out");
storedLive.__whatrustPruneVoiceRow(bareVoiceRow);
assert(bareVoiceRow.querySelector("[data-wr-voice]"), "an outgoing bare row retains its matching suffixed voice transcript");
bareVoiceRow.setAttribute("data-id", "GROUPMESSAGE12345");
bareVoiceBox.setAttribute("data-wr-voice", "false_123@g.us_GROUPMESSAGE12345_456@lid");
storedLive.__whatrustPruneVoiceRow(bareVoiceRow);
assert(bareVoiceRow.querySelector("[data-wr-voice]"), "a group voice row matches an ID containing the sender suffix");
bareVoiceRow.setAttribute("data-id", "false_123@g.us_GROUPMESSAGE12345");
storedLive.__whatrustPruneVoiceRow(bareVoiceRow);
assert(bareVoiceRow.querySelector("[data-wr-voice]"), "a full group row matches the same ID with a sender suffix");
bareVoiceBox.setAttribute("data-wr-voice", "true_123@c.us_BAREID_out");
bareVoiceRow.setAttribute("data-id", "true_456@c.us_BAREID");
storedLive.__whatrustPruneVoiceRow(bareVoiceRow);
assert(!bareVoiceRow.querySelector("[data-wr-voice]"), "a complete ID in another chat cannot keep a recycled transcript");
const fiberVoiceRow = new El("div");
fiberVoiceRow.__reactProps$voice = { message: { id: { _serialized: savedVoiceId } } };
const fiberVoiceBox = fiberVoiceRow.appendChild(new El("div"));
fiberVoiceBox.setAttribute("data-wr-voice", savedVoiceId);
storedLive.__whatrustPruneVoiceRow(fiberVoiceRow);
assert(fiberVoiceRow.querySelector("[data-wr-voice]"), "a message ID recovered from React props keeps its transcript");
storedLive.__whatrustResetStoredVoiceChecks();
const manualVoiceId = "false_123@c.us_MANUAL";
const manualVoiceRow = new El("div");
manualVoiceRow.setAttribute("data-id", manualVoiceId);
readStoredVoice = async () => ({ id: manualVoiceId, status: "ready", text: "bonjour" });
storedLive.__whatrustVoiceReplacement = () => ({ enabled: true, translation: "hello" });
storedLive.__whatrustShowStoredVoice(manualVoiceId, manualVoiceRow, false);
await new Promise(resolve => setImmediate(resolve));
assert(!manualVoiceRow.querySelector("[data-wr-voice]"), "a saved transcript alone does not mount a replacement");
storedLive.__whatrustShowStoredVoice(manualVoiceId, manualVoiceRow, true);
assert(manualVoiceRow.querySelector("[data-wr-voice]"), "a later manual translation can use the already-read transcript");
storedLive.__whatrustResetStoredVoiceChecks();
const recycledVoiceRow = new El("div");
recycledVoiceRow.setAttribute("data-id", "false_123@c.us_RECYCLED");
let finishSavedVoice;
readStoredVoice = () => new Promise(resolve => { finishSavedVoice = resolve; });
storedLive.__whatrustShowStoredVoice("false_123@c.us_RECYCLED", recycledVoiceRow, false);
recycledVoiceRow.setAttribute("data-id", "false_123@c.us_DIFFERENT");
finishSavedVoice({ id: "false_123@c.us_RECYCLED", status: "ready", text: "hola", translation: "hello", translation_key: "same" });
await new Promise(resolve => setImmediate(resolve));
assert(!recycledVoiceRow.querySelector("[data-wr-voice]"), "a late saved voice read does not paint a recycled row");
storedLive.__whatrustResetStoredVoiceChecks();
const lateVoiceId = "false_123@c.us_LATE";
const firstVoiceRow = new El("div");
firstVoiceRow.setAttribute("data-id", lateVoiceId);
const latestVoiceRow = new El("div");
latestVoiceRow.setAttribute("data-id", lateVoiceId);
readStoredVoice = () => new Promise(resolve => { finishSavedVoice = resolve; });
const readsBefore = storedCalls.filter(cmd => cmd === "voice_saved_view").length;
storedLive.__whatrustShowStoredVoice(lateVoiceId, firstVoiceRow, false);
storedLive.__whatrustShowStoredVoice(lateVoiceId, latestVoiceRow, true);
finishSavedVoice({ id: lateVoiceId, status: "ready", text: "hola" });
await new Promise(resolve => setImmediate(resolve));
assert(storedCalls.filter(cmd => cmd === "voice_saved_view").length === readsBefore + 1, "recycled views share one saved voice read");
assert(latestVoiceRow.querySelector("[data-wr-voice]") && !firstVoiceRow.querySelector("[data-wr-voice]"), "the saved voice read paints the most recent row");
let storedIdentity = "111@c.us";
storedLive.__wrMediaAccountIdentity = () => storedIdentity;
const scopedVoiceId = "false_123@c.us_SCOPEDSTORED";
const scopedVoiceRow = new El("div");
scopedVoiceRow.setAttribute("data-id", scopedVoiceId);
const scopedReads = [];
readStoredVoice = () => new Promise(resolve => scopedReads.push(resolve));
storedLive.__whatrustShowStoredVoice(scopedVoiceId, scopedVoiceRow, true);
storedIdentity = "222@c.us";
storedLive.__whatrustShowStoredVoice(scopedVoiceId, scopedVoiceRow, true);
assert(scopedReads.length === 2, "saved reads are separated by account");
scopedReads[0]({ id: scopedVoiceId, status: "ready", text: "old account" });
await new Promise(resolve => setImmediate(resolve));
assert(!scopedVoiceRow.querySelector("[data-wr-voice]"), "a saved transcript from the old account cannot paint after switching");
scopedReads[1]({ id: scopedVoiceId, status: "ready", text: "new account" });
await new Promise(resolve => setImmediate(resolve));
assert(scopedVoiceRow.querySelector("[data-wr-voice]"), "the new account's saved transcript can paint");
const lockedReadId = "false_123@c.us_LOCKEDSTORED";
const lockedReadRow = new El("div");
lockedReadRow.setAttribute("data-id", lockedReadId);
let releaseLockedRead;
readStoredVoice = () => new Promise(resolve => { releaseLockedRead = resolve; });
storedLive.__whatrustShowStoredVoice(lockedReadId, lockedReadRow, true);
storedLive.__whatrustLocked = true;
storedLive.__whatrustVoicePrefs({ enabled: false });
storedLive.__whatrustLocked = false;
storedLive.__whatrustVoicePrefs({ enabled: false });
releaseLockedRead({ id: lockedReadId, status: "ready", text: "before lock" });
await new Promise(resolve => setImmediate(resolve));
assert(!lockedReadRow.querySelector("[data-wr-voice]"), "a saved read from before locking cannot paint after unlock");

// Simulate an upgrade relaunch where registration, settings IPC, and the DOM
// observer each fail once. A retry must recover without a second app restart.
const timers = new Map();
let timerId = 0, registrations = 0, preferenceRequests = 0, observations = 0, recoveryObserver;
const recoveryListeners = {};
const recoveryDomListeners = {};
let recoveryMain = null;
const recoveryCalls = [];
const recovery = {
  location: { origin: "https://web.whatsapp.com" },
  WPP: { isReady: true, on: (event, fn) => {
    if (event === "chat.new_message" && ++registrations === 1) throw new Error("webview still starting");
    recoveryListeners[event] = fn;
  }, chat: {
    getMessageById: async () => null,
    downloadMedia: async () => new Blob(["audio"]),
  } },
  document: { documentElement: {}, addEventListener(name, fn) { recoveryDomListeners[name] = fn; }, getElementById() { return recoveryMain; }, querySelectorAll() { return []; } },
  MutationObserver: class { constructor(callback) { recoveryObserver = callback; } observe() { if (++observations === 1) throw new Error("document still starting"); } },
  __TAURI__: { core: { invoke: async (cmd, args) => {
    recoveryCalls.push(cmd);
    if (cmd === "voice_prefs") {
      if (++preferenceRequests === 1) throw new Error("IPC still starting");
      return { enabled: true };
    }
    if (cmd === "voice_lookup") return { status: "missing" };
    if (cmd === "transcribe_voice") return { id: args.id, status: "ready", text: "recovered" };
  } } },
  setInterval: () => 1, clearInterval: () => {},
  setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
  clearTimeout: (id) => timers.delete(id),
  Blob, Uint8Array, TextEncoder, Promise,
};
recovery.window = recovery;
runInNewContext(source, recovery);
for (let n = 0; n < 8; n++) {
  await new Promise((resolve) => setImmediate(resolve));
  const pending = [...timers.entries()].filter(([, t]) => t.ms <= 1000);
  for (const [id, timer] of pending) { timers.delete(id); timer.fn(); }
}
assert(registrations === 2 && !!recoveryListeners["chat.new_message"], "listener registration recovers after a transient startup error");
assert(preferenceRequests === 2, "a failed preferences request is retried");
assert(observations === 2, "a failed page observer is retried");
recoveryMain = { contains: node => node.insideChat, querySelectorAll: () => [] };
const timersBeforeSidebar = timers.size;
recoveryObserver([{ target: { insideChat: false, contains: () => false } }]);
assert(timers.size === timersBeforeSidebar, "group info mutations do not schedule a voice scan");
recoveryObserver([{ target: { insideChat: true } }]);
assert(timers.size > timersBeforeSidebar, "message mutations still schedule a voice scan");
for (const [id, timer] of [...timers.entries()]) if (timer.ms === 300) { timers.delete(id); timer.fn(); }
const timersBeforeScroll = timers.size;
recoveryDomListeners.scroll({ target: { insideChat: false, querySelector: () => null } });
assert(timers.size === timersBeforeScroll, "sidebar scrolling does not schedule a voice scan");
recoveryDomListeners.scroll({ target: { insideChat: true, querySelector: () => ({}) } });
assert(timers.size > timersBeforeScroll, "scrolling the message list still schedules a voice scan");
recoveryMain = null;
recoveryListeners["chat.new_message"]({ id: "false_456@c.us_RECOVERED", type: "ptt" });
for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
assert(recoveryCalls.includes("transcribe_voice"), "a voice note is transcribed after startup recovers");

// A stalled IPC call must be retried, and a late old response must not
// overwrite a newer disabled preference.
const stalledTimers = new Map();
const stalledListeners = {};
let stalledId = 0, stalledRequests = 0, resolveOld;
const stalledCalls = [];
const stalled = {
  location: { origin: "https://web.whatsapp.com" },
  WPP: { isReady: true, on: (event, fn) => { stalledListeners[event] = fn; }, chat: {
    getMessageById: async () => null, downloadMedia: async () => new Blob(["audio"]),
  } },
  __TAURI__: { core: { invoke: (cmd) => {
    stalledCalls.push(cmd);
    if (cmd === "voice_prefs") {
      if (++stalledRequests === 1) return new Promise((resolve) => { resolveOld = resolve; });
      return Promise.resolve({ enabled: false });
    }
    return Promise.resolve();
  } } },
  setInterval: () => 1, clearInterval: () => {},
  setTimeout: (fn, ms) => { const id = ++stalledId; stalledTimers.set(id, { fn, ms }); return id; },
  clearTimeout: (id) => stalledTimers.delete(id),
  Blob, Uint8Array, TextEncoder, Promise,
};
stalled.window = stalled;
runInNewContext(source, stalled);
const timeout = [...stalledTimers.entries()].find(([, timer]) => timer.ms === 5000);
stalledTimers.delete(timeout[0]);
timeout[1].fn();
await new Promise((resolve) => setImmediate(resolve));
resolveOld({ enabled: true });
await new Promise((resolve) => setImmediate(resolve));
stalledListeners["chat.new_message"]({ id: "false_456@c.us_DISABLED", type: "ptt" });
await new Promise((resolve) => setImmediate(resolve));
assert(stalledRequests === 2, "a stalled preferences request is retried");
assert(!stalledCalls.includes("voice_lookup"), "a late response cannot re-enable transcription after settings say it is disabled");

let finishPrefs, oldIncoming, reconnectMonitor;
const beforePrefsCalls = [];
const beforePrefs = {
  location: { origin: "https://web.whatsapp.com" },
  WPP: { isReady: true, on(_event, fn) { oldIncoming = fn; }, chat: {
    getMessageById: async () => null, downloadMedia: async () => new Blob(["audio"]),
  } },
  __TAURI__: { core: { invoke(cmd) {
    beforePrefsCalls.push(cmd);
    if (cmd === "voice_prefs") return new Promise(resolve => { finishPrefs = resolve; });
    return Promise.resolve({ status: "missing" });
  } } },
  setInterval(fn, ms) { if (ms === 5000) reconnectMonitor = fn; return 1; }, clearInterval() {},
  setTimeout: () => 1, clearTimeout() {}, Blob, Uint8Array, TextEncoder, Promise,
};
beforePrefs.window = beforePrefs;
runInNewContext(source, beforePrefs);
oldIncoming({ id: "false_456@c.us_BEFOREPREFS", type: "ptt" });
beforePrefs.WPP = { ...beforePrefs.WPP, on() {} };
reconnectMonitor();
finishPrefs({ enabled: true });
for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve));
assert(!beforePrefsCalls.includes("voice_lookup"), "queued events from a replaced connection are not transcribed when preferences load");
// A lookup can fail while WhatsApp is still hydrating the selected message.
// The menu request should retry rather than wait indefinitely.
let retryClock = 0;
let retryLookups = 0;
const retryTimers = [];
const retryId = "false_789@c.us_RETRY";
const retryLive = {
  location: { origin: "https://web.whatsapp.com" },
  WPP: { isReady: true, on() {}, chat: {
    getMessageById() { if (++retryLookups === 1) throw new Error("not ready"); return Promise.resolve({ id: retryId, type: "ptt" }); },
    downloadMedia() { throw new Error("saved transcript should be reused"); },
  } },
  __TAURI__: { core: { invoke: async (cmd) => {
    if (cmd === "voice_prefs") return { enabled: true };
    if (cmd === "voice_lookup") return { id: retryId, status: "ready", text: "saved" };
    if (cmd === "summarize_voice") return { summary: "recovered" };
  } } },
  Date: class extends Date { static now() { return retryClock; } },
  setInterval: () => 1, clearInterval() {}, clearTimeout() {}, setTimeout(fn) { retryTimers.push(fn); return retryTimers.length; },
  Blob, Uint8Array, TextEncoder, Promise,
};
retryLive.window = retryLive;
runInNewContext(source, retryLive);
await new Promise(resolve => setImmediate(resolve));
const retriedSummary = retryLive.__whatrustVoiceSummarize(retryId);
let retryResult;
retriedSummary.then(value => { retryResult = value; });
await new Promise(resolve => setImmediate(resolve));
retryClock = 5001;
for (let n = 0; n < 10 && retryResult === undefined && retryTimers.length; n++) {
  retryTimers.shift()();
  await new Promise(resolve => setImmediate(resolve));
}
assert(retryResult === "recovered" && retryLookups === 2, "a transient synchronous lookup failure is retried and summarized");

// A note sent from this computer is announced before its audio can be read back.
const sendTimers = [], sendListeners = {}, sendDownloads = {};
let sendUploaded = false;
const sending = {
  location: { origin: "https://web.whatsapp.com" },
  __WHATRUST_AUDIO_SMOKE: true,
  WPP: { isReady: true, on: (event, fn) => { sendListeners[event] = fn; }, chat: {
    getMessageById: async () => null,
    downloadMedia: async (id) => {
      sendDownloads[id] = (sendDownloads[id] || 0) + 1;
      // The object WA-JS throws, which is not an Error.
      if (!sendUploaded) throw { error: true, code: "media_not_found", message: "Media not found" };
      return new Blob(["audio"]);
    },
  } },
  __TAURI__: { core: { invoke: async (cmd, args) => {
    if (cmd === "voice_prefs") return { enabled: true };
    if (cmd === "voice_lookup") return { status: "missing" };
    if (cmd === "transcribe_voice") {
      const length = args[0] * 256 + args[1];
      return { id: new TextDecoder().decode(args.slice(2, 2 + length)), status: "ready", text: "sent words" };
    }
  } } },
  setInterval: () => 1, clearInterval() {},
  setTimeout: (fn, ms) => { sendTimers.push({ fn, ms }); return sendTimers.length; }, clearTimeout() {},
  Blob, Uint8Array, TextEncoder, Promise,
};
sending.window = sending;
const settle = async () => { for (let n = 0; n < 12; n++) await new Promise(resolve => setImmediate(resolve)); };
runInNewContext(source, sending);
await settle();
const sentNow = "true_456@c.us_JUSTSENT", sentLongAgo = "true_456@c.us_LONGAGO", neverUploads = "true_456@c.us_NEVERUPLOADS";
const sendNow = Math.floor(Date.now() / 1000);
sendTimers.length = 0;
sendListeners["chat.new_message"]({ id: sentNow, type: "ptt", t: sendNow });
await settle();
assert(sendDownloads[sentNow] === 1 && sending.__whatrustAudioSmoke.view(sentNow).status === "loading", "a note that is still being sent keeps showing progress instead of an error");
sendUploaded = true;
const sendRetry = sendTimers.find(timer => timer.ms === 1000);
sendRetry?.fn();
await settle();
assert(sending.__whatrustAudioSmoke.view(sentNow).text === "sent words", "a sent note is transcribed once its audio can be read, without pressing retry");
sendUploaded = false;
sendTimers.length = 0;
sendListeners["chat.new_message"]({ id: sentLongAgo, type: "ptt", t: sendNow - 3600 });
await settle();
assert(sending.__whatrustAudioSmoke.view(sentLongAgo).status === "error" && sendDownloads[sentLongAgo] === 1, "an old note whose audio is gone shows the error at once");
assert(sending.__whatrustAudioSmoke.view(sentLongAgo).notice === "download_media_not_found", "a failed download keeps the code that explains it");
sendListeners["chat.new_message"]({ id: neverUploads, type: "ptt", t: sendNow });
await settle();
for (let n = 0; n < 20 && sendTimers.length; n++) { sendTimers.shift().fn(); await settle(); }
assert(sending.__whatrustAudioSmoke.view(neverUploads).status === "error" && sendDownloads[neverUploads] === 8, "a note that never becomes readable stops retrying and shows the error");

// Switching to a cloud service sends only what arrives afterwards. Older notes
// and notes that already failed wait for a press.
const cloudListeners = {}, cloudSent = [], cloudDownloads = [];
const switchedAt = 1_800_000_000_500;
const cloudStored = {};
let holdDownload = null;
const cloudLive = {
  location: { origin: "https://web.whatsapp.com" },
  __WHATRUST_AUDIO_SMOKE: true,
  WPP: { isReady: true, on: (event, fn) => { cloudListeners[event] = fn; }, chat: {
    getMessageById: async (id) => ({ id, type: "ptt", t: 1_700_000_000 }),
    downloadMedia: async (id) => {
      cloudDownloads.push(id);
      if (holdDownload) await holdDownload;
      return new Blob(["audio"]);
    },
  } },
  __TAURI__: { core: { invoke: async (cmd, args) => {
    if (cmd === "voice_prefs") return { enabled: true, cloud_since: switchedAt };
    if (cmd === "voice_lookup") return cloudStored[args.id] ? { ...cloudStored[args.id], id: args.id } : { id: args.id, status: "missing" };
    if (cmd === "voice_transcript_text") return null;
    if (cmd === "summarize_voice") return { summary: "point" };
    if (cmd === "transcribe_voice") {
      const length = args[0] * 256 + args[1];
      const id = new TextDecoder().decode(args.slice(2, 2 + length));
      cloudSent.push(id);
      return { id, status: "ready", text: "words" };
    }
  } } },
  setInterval: () => 1, clearInterval() {}, setTimeout: (fn, ms) => { if (ms === 500) setImmediate(fn); return 1; }, clearTimeout() {},
  Blob, Uint8Array, TextEncoder, Promise,
};
cloudLive.window = cloudLive;
runInNewContext(source, cloudLive);
await settle();
const cloudView = (id) => cloudLive.__whatrustAudioSmoke.view(id);
const cloudNote = async (name, t) => {
  const id = "false_321@c.us_" + name;
  cloudListeners["chat.new_message"]({ id, type: "ptt", t });
  await settle();
  return id;
};
const backlogNote = await cloudNote("BACKLOG", 1_799_999_999);
assert(cloudView(backlogNote).status === "offer" && !cloudDownloads.includes(backlogNote), "a note from before the switch is offered, not downloaded or sent");
const undatedNote = await cloudNote("UNDATED");
assert(cloudView(undatedNote).status === "offer", "a note with no known time is not sent on its own");
const freshNote = await cloudNote("FRESH", 1_800_000_000);
assert(cloudView(freshNote).text === "words", "a note from the second of the switch onward is sent");
const offerHost = new El("div");
api.renderBox(offerHost, { id: backlogNote, status: "offer" }, {});
let offerPressed = "";
globalThis.__whatrustVoiceRetry = (id) => { offerPressed = id; };
offerHost.querySelector("[data-wr-voice]").children[0].listeners.click.forEach(fn => fn({ stopPropagation() {} }));
assert(offerPressed === backlogNote, "the button on an older voice note asks for that note");
cloudLive.__whatrustVoiceRetry(backlogNote);
await settle();
assert(cloudView(backlogNote).text === "words", "pressing Transcribe sends the older note");
cloudStored["false_321@c.us_FAILED"] = { status: "error", notice: "fluidvoice_down" };
const failedNote = await cloudNote("FAILED", 1_800_000_100);
assert(cloudView(failedNote).status === "error" && !cloudSent.includes(failedNote), "a saved failure is shown and not sent again");
cloudLive.__whatrustVoiceRetry(failedNote);
await settle();
assert(cloudSent.filter(id => id === failedNote).length === 1, "Try again sends a saved failure once");
const translatedNote = await cloudNote("TRANSLATE", 1_700_000_000);
assert(await cloudLive.__whatrustVoiceTranscript(translatedNote) === "words", "translating an older note sends it");
const summarizedNote = await cloudNote("SUMMARIZE", 1_700_000_000);
assert(await cloudLive.__whatrustVoiceSummarize(summarizedNote) === "point", "summarizing an older note sends it");
// Notes waiting for the local service must not follow the switch to the cloud.
const offeredNote = await cloudNote("OFFERED", 1_700_000_000);
assert(cloudView(offeredNote).status === "offer", "an older note waits for a press while a cloud service is selected");
cloudLive.__whatrustVoicePrefs({ enabled: true, cloud_since: 0 });
await cloudNote("OFFERED", 1_700_000_000);
assert(cloudView(offeredNote).text === "words", "after switching back to local, an older note that was only offered is transcribed by itself");
let releaseDownload;
holdDownload = new Promise(resolve => { releaseDownload = resolve; });
const waitingNote = await cloudNote("WAITING", 1_700_000_000);
assert(cloudDownloads.includes(waitingNote), "a local service still transcribes older notes by itself");
cloudLive.__whatrustVoicePrefs({ enabled: true, cloud_since: switchedAt });
releaseDownload();
await settle();
assert(!cloudSent.includes(waitingNote), "a note waiting for the local service is not sent to the cloud after the switch");

// With the local service, a failed note on screen is tried again when Rust says
// so, without a press. A cloud service waits for Try again.
let againClock = 10_000_000, againLookup = { status: "missing" }, againFail = "fluidvoice", againSent = 0;
const againId = "false_654@c.us_AGAIN", againTimers = [], againEvery = {};
const againRow = new El("div"), againMain = new El("div"), againIcon = new El("span");
againRow.setAttribute("data-id", againId);
againIcon.setAttribute("data-icon", "ptt-status");
againRow.appendChild(againIcon);
againMain.appendChild(againRow);
againRow.getBoundingClientRect = () => ({ top: 0, left: 0, right: 100, bottom: 50, height: 50 });
againMain.querySelectorAll = (selector) => selector === "[data-id]" ? [againRow] : [];
const againLive = {
  location: { origin: "https://web.whatsapp.com" },
  __WHATRUST_AUDIO_SMOKE: true,
  document: {
    documentElement: {}, addEventListener() {}, createElement: tag => new El(tag),
    getElementById: () => againMain,
    querySelectorAll: selector => selector === `[data-id="${againId}"]` ? [againRow] : [],
  },
  MutationObserver: class { observe() {} },
  WPP: { isReady: true, on() {}, chat: {
    getMessageById: async (id) => ({ id, type: "ptt", t: 1_700_000_000 }),
    downloadMedia: async () => { return new Blob(["audio"]); },
  } },
  __TAURI__: { core: { invoke: async (cmd) => {
    if (cmd === "voice_prefs") return { enabled: true, cloud_since: 0 };
    if (cmd === "voice_lookup") return { ...againLookup, id: againId };
    if (cmd === "transcribe_voice") {
      againSent++;
      if (againFail) { againLookup = { status: "error", notice: againFail }; throw againFail; }
      return { id: againId, status: "ready", text: "words" };
    }
  } } },
  Date: class extends Date { static now() { return againClock; } },
  setInterval: (fn, ms) => { againEvery[ms] = fn; return 1; }, clearInterval() {}, clearTimeout() {},
  setTimeout: (fn, ms) => { if (ms === 300) againTimers.push(fn); return 1; },
  Blob, Uint8Array, TextEncoder, Promise,
};
againLive.window = againLive;
runInNewContext(source, againLive);
const againTick = async (ms) => {
  againClock += ms;
  againEvery[30000]();
  for (let n = 0; n < 3; n++) { againTimers.splice(0).forEach(fn => fn()); await settle(); }
};
const againView = () => againLive.__whatrustAudioSmoke.view(againId);
await settle();
await againTick(0);
assert(againSent === 1 && againView().status === "error", "a note fails while the local app is closed");
await againTick(61_000);
assert(againSent === 1 && againView().status === "error", "it is not sent while Rust says to wait");
againLookup = { status: "missing" };
againLive.__whatrustVoicePrefs({ enabled: true, cloud_since: 5 });
await againTick(61_000);
assert(againSent === 1 && againView().status === "error", "a cloud service does not retry it by itself");
againLive.__whatrustVoicePrefs({ enabled: true, cloud_since: 0 });
againFail = "";
await againTick(61_000);
assert(againSent === 2 && againView().text === "words", "it is transcribed by itself once the local app is back");
// Audio that WhatsApp cannot give is not asked for forever.
let againDownloads = 0;
againLive.WPP.chat.downloadMedia = async () => { againDownloads++; throw { code: "media_not_found" }; };
againLive.__whatrustVoiceRetry(againId);
await settle();
for (let n = 0; n < 5; n++) await againTick(61_000);
assert(againDownloads === 2, "a note whose audio cannot be read stops after two failures");

if (failures) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall voice tests passed");
