import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Expose the live controller inside the VM; production code remains unchanged.
const source = readFileSync(new URL("./todo.js", import.meta.url), "utf8").replace(
  '  if (document.readyState === "loading")',
  '  root.__menuTest = { armMenuWatch, stopMenuWatch, showCompanionAtPoint, summarizeMessage, paintInlineSummary, paintSavedMessageSummaries, state: function () { return { pending, companion, messageSummaryCard }; } };\n  if (document.readyState === "loading")'
);
const listeners = {};
const windowListeners = {};
const holds = [];
let clock = 1000;
let timerId = 0;
const timers = new Map();
class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.attrs = {}; this.listeners = {}; this.parentElement = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] || null; }
  appendChild(node) { this.children.push(node); node.parentElement = this; node.parentNode = this; return node; }
  removeChild(node) { this.children = this.children.filter(child => child !== node); node.parentElement = null; node.parentNode = null; return node; }
  replaceChildren() { this.children = []; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  dispatchEvent(event) { emitted.push(event.type); }
  contains(node) { for (; node; node = node.parentElement) if (node === this) return true; return false; }
  getBoundingClientRect() { return this.rect || { left: 100, top: 100, right: 300, bottom: 180, width: 200, height: 80 }; }
  querySelector() { return null; }
}
const doc = {
  readyState: "loading", documentElement: new Element("html"), body: new Element("body"),
  createElement: tag => new Element(tag), createTextNode: text => ({ textContent: text }),
  addEventListener(name, fn) { (listeners[name] ||= []).push(fn); },
  getElementById() { return null; }, querySelectorAll() { return []; },
  dispatchEvent(event) { emitted.push(event.type + ":" + event.key); emit(listeners, event.type, event); }
};
const emitted = [];
const root = {
  location: { origin: "https://web.whatsapp.com" }, document: doc, __WR_LANG: "en",
  addEventListener(name, fn) { (windowListeners[name] ||= []).push(fn); },
  __whatrustMenuHold(owner, held) { holds.push([owner, held]); }
};
root.window = root;
const context = { ...root, window: root, document: doc, Date: class extends Date { static now() { return clock; } },
  KeyboardEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
  MouseEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
  MutationObserver: class { observe() {} disconnect() {} },
  setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); }, setInterval() {} };
vm.runInNewContext(source, context);
const api = root.__menuTest;
const emit = (group, type, event) => (group[type] || []).forEach(fn => fn(event));
const textRow = new Element("div");
textRow.setAttribute("data-id", "false_1@c.us_ABC");
const extract = { msg_id: "false_1@c.us_ABC", msg_token: "ABC", chat_id: "1@c.us", from_me: false, kind: "text", summary_text: "A long message", summary_row: textRow };
const event = (target, extra = {}) => ({ target, button: 0, detail: 1, preventDefault() {}, stopPropagation() {}, ...extra });
api.armMenuWatch(extract, 100, 100, true);
api.showCompanionAtPoint();
let panel = api.state().companion;
assert.equal(panel.style.display, "block");
assert.equal(panel.children.length, 5);
root.innerWidth = 180;
root.innerHeight = 100;
api.showCompanionAtPoint();
assert.equal(panel.style.width, "164px", "the cursor menu fits a narrow viewport");
assert.equal(panel.style.maxHeight, "84px", "the cursor menu scrolls in a short viewport");
assert.equal(panel.style.left, "8px");
assert.equal(panel.style.top, "8px");
root.innerWidth = 800;
root.innerHeight = 800;
assert.equal(panel.children[0].getAttribute("data-wr-todo-action"), "summarize", "Summarize is the first message action");
emit(listeners, "keydown", event(panel, { key: "Escape" }));
assert.equal(panel.style.display, "none", "Escape dismisses the custom menu");
assert.equal(api.state().pending, null);
assert.deepEqual(holds.at(-1), ["todo", false]);
api.armMenuWatch({ ...extract, kind: "voice" }, 100, 100, true);
api.showCompanionAtPoint();
assert.equal(panel.children[0].getAttribute("data-wr-todo-action"), "summarize", "Summarize is the first voice action");
api.stopMenuWatch();
api.armMenuWatch(extract, 100, 100, true);
api.showCompanionAtPoint();
api.armMenuWatch({ ...extract, msg_id: "false_1@c.us_DEF", msg_token: "DEF" }, 200, 200, true);
assert.equal(panel.style.display, "none", "a new message cannot show the previous message's actions");
api.showCompanionAtPoint();
const row = panel.children[0];
emit(windowListeners, "pointerdown", event(row, { button: 2, composedPath: () => [row, panel] }));
assert.ok(api.state().pending, "right-clicking a custom action does not execute it");
// A keyboard click executes the real action handler; intercept its asynchronous
// work by choosing an action that requires no existing saved item.
row.setAttribute("data-wr-todo-action", "open");
emit(windowListeners, "click", event(row, { detail: 0, composedPath: () => [row, panel] }));
assert.equal(api.state().pending, null, "keyboard activation runs and dismisses an action");
assert.equal(panel.style.display, "none");
api.armMenuWatch(extract, 100, 100, true);
api.showCompanionAtPoint();
emit(listeners, "pointerdown", event(new Element("div")));
assert.equal(api.state().pending, null, "an immediate outside click dismisses the companion");
api.armMenuWatch(extract, 100, 100, true);
emit(listeners, "pointerdown", event(new Element("div")));
assert.equal(api.state().pending, null, "clicking away before the companion appears cancels it");
const nativeMenu = new Element("ul");
const nativeReply = nativeMenu.appendChild(new Element("li"));
nativeReply.rect = { left: 100, top: 100, right: 300, bottom: 130, width: 200, height: 30 };
const nativeCopy = nativeMenu.appendChild(new Element("li"));
nativeCopy.rect = { left: 100, top: 140, right: 300, bottom: 170, width: 200, height: 30 };
let menuVisible = true;
doc.body.querySelectorAll = () => menuVisible ? [nativeMenu] : [];
api.armMenuWatch(extract, 100, 100, false);
api.showCompanionAtPoint();
emit(listeners, "pointerdown", event(nativeReply));
assert.equal(api.state().pending, null, "choosing a native menu item dismisses the companion immediately");
assert.equal(panel.style.display, "none");
api.armMenuWatch(extract, 100, 100, false);
api.showCompanionAtPoint();
menuVisible = false;
for (let i = 0; i < 3; i++) {
  const [id, fn] = [...timers.entries()].at(-1);
  timers.delete(id);
  clock += 120;
  fn();
}
assert.equal(api.state().pending, null, "a native menu that closes on its own dismisses the companion");
menuVisible = true;
api.armMenuWatch(extract, 100, 100, false);
api.showCompanionAtPoint();
const customAction = panel.children[0];
customAction.setAttribute("data-wr-todo-action", "open");
emit(windowListeners, "pointerdown", event(customAction, { composedPath: () => [customAction, panel] }));
assert.deepEqual(emitted.slice(-2), ["keydown:Escape", "keyup:Escape"], "a custom action requests native menu dismissal");
assert.equal(api.state().pending, null);
let prefs = { enabled: false, summary_configured: false };
const calls = [];
root.__TAURI__ = { core: { invoke(cmd, args) {
  calls.push({ cmd, args });
  if (cmd === "voice_prefs") return Promise.resolve(prefs);
  if (cmd === "summarize_message") return Promise.resolve("Key point");
  if (cmd === "message_summaries") return Promise.resolve({ ABC: "Key point" });
  return Promise.resolve();
} } };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
api.summarizeMessage(extract);
await flush();
let card = api.state().messageSummaryCard;
assert.match(card.children[0].textContent, /Set up an AI provider/);
assert.equal(card.children[1].children[0].textContent, "Open settings");
card.children[1].children[0].listeners.click();
assert.equal(calls.at(-1).cmd, "open_app_panel", "settings button opens the app settings");
prefs = { enabled: false, summary_configured: true };
api.summarizeMessage({ ...extract, kind: "voice" });
await flush();
assert.match(card.children[0].textContent, /Enable voice transcription/);
assert.equal(calls.filter(c => c.cmd === "summarize_message").length, 0);
api.summarizeMessage(extract);
await flush();
assert.equal(calls.find(c => c.cmd === "summarize_message").args.text, "A long message");
assert.equal(calls.find(c => c.cmd === "summarize_message").args.chatId, "1@c.us");
assert.match(textRow.children[0].textContent, /Key point/, "text summary appears in the selected message");
assert.equal(card.style.display, "none", "the result does not open a floating popup");
prefs.enabled = true;
let voiceId;
root.__whatrustVoiceSummarize = id => { voiceId = id; return Promise.resolve("Voice point"); };
api.summarizeMessage({ ...extract, kind: "voice" });
await flush();
assert.equal(voiceId, extract.msg_id);
assert.equal(card.style.display, "none", "voice summaries stay in the transcript instead of a popup");
const bareId = "ABCDEF1234567890";
const fullId = "false_1@c.us_" + bareId;
const messageRow = new Element("div");
root.WPP = { chat: { getActiveChat: () => ({ msgs: { models: [{ id: { id: bareId, _serialized: fullId }, type: "ptt" }] } }) } };
let voiceRow;
root.__whatrustVoiceSummarize = (id, selectedRow) => { voiceId = id; voiceRow = selectedRow; return Promise.resolve("Selected voice point"); };
api.armMenuWatch({ msg_id: bareId, msg_token: bareId, kind: "voice", summary_row: messageRow }, 100, 100, true);
api.showCompanionAtPoint();
const summarizeAction = panel.children[0];
emit(windowListeners, "pointerdown", event(summarizeAction, { composedPath: () => [summarizeAction, panel] }));
await flush();
assert.equal(voiceId, fullId, "activating the menu resolves a bare voice ID through the loaded message");
assert.equal(voiceRow, messageRow, "the voice summary stays anchored to the selected row");
assert.equal(card.style.display, "none");

const restoredRow = new Element("div");
restoredRow.setAttribute("data-id", extract.msg_id);
const main = new Element("main");
main.querySelectorAll = () => [restoredRow];
doc.getElementById = id => id === "main" ? main : null;
root.WPP.chat.getActiveChat = () => ({ id: { _serialized: "1@c.us" }, msgs: { models: [] } });
api.paintSavedMessageSummaries();
await flush();
api.paintSavedMessageSummaries();
assert.match(restoredRow.children[0].textContent, /Key point/, "a saved summary returns with the message after its row is recreated");
api.armMenuWatch(extract, 100, 100, false);
api.showCompanionAtPoint();
const menuSummary = panel.children[0];
emit(windowListeners, "pointerdown", event(menuSummary, { composedPath: () => [menuSummary, panel] }));
assert.deepEqual(emitted.slice(-3), ["pointerdown", "mousedown", "click"], "summarizing dismisses the menu without sending Escape to the chat");
await flush();

let activeChat = "2@c.us";
const raceToken = "0123456789ABCDEF";
const recycledRow = new Element("div");
recycledRow.setAttribute("data-id", "false_2@c.us_" + raceToken);
main.querySelectorAll = () => [recycledRow];
root.WPP.chat.getActiveChat = () => ({ id: { _serialized: activeChat }, msgs: { models: [] } });
let finishOldLookup;
const oldLookup = new Promise(resolve => { finishOldLookup = resolve; });
root.__TAURI__.core.invoke = (cmd) => {
  if (cmd === "voice_prefs") return Promise.resolve({ enabled: true, summary_configured: true });
  if (cmd === "message_summaries") return oldLookup;
  if (cmd === "summarize_message") return Promise.resolve("New summary");
  return Promise.resolve();
};
api.paintSavedMessageSummaries();
api.summarizeMessage({ msg_id: "false_2@c.us_" + raceToken, msg_token: raceToken, chat_id: activeChat, kind: "text", summary_text: "Original text", summary_row: recycledRow });
await flush();
assert.match(recycledRow.children[0].textContent, /New summary/);
finishOldLookup({ [raceToken]: "Old summary" });
await flush();
api.paintSavedMessageSummaries();
assert.match(recycledRow.children[0].textContent, /New summary/, "a late lookup cannot replace a newer summary");

activeChat = "3@c.us";
recycledRow.setAttribute("data-id", "false_3@c.us_" + raceToken);
root.__TAURI__.core.invoke = cmd => Promise.resolve(cmd === "message_summaries" ? {} : undefined);
api.paintSavedMessageSummaries();
assert.equal(recycledRow.children.length, 0, "a recycled row cannot retain another chat's summary even when message tokens match");
await flush();

activeChat = "4@c.us";
recycledRow.setAttribute("data-id", "false_4@c.us_" + raceToken);
let lookupAttempts = 0;
root.__TAURI__.core.invoke = cmd => {
  if (cmd !== "message_summaries") return Promise.resolve();
  if (++lookupAttempts === 1) return Promise.reject("temporarily unavailable");
  return Promise.resolve({ [raceToken]: "Recovered summary" });
};
api.paintSavedMessageSummaries();
await flush();
clock += 5001;
api.paintSavedMessageSummaries();
await flush();
api.paintSavedMessageSummaries();
assert.equal(lookupAttempts, 2);
assert.match(recycledRow.children[0].textContent, /Recovered summary/, "a temporary storage failure can be retried in the same chat");

root.__TAURI__.core.invoke = cmd => {
  if (cmd === "voice_prefs") return Promise.resolve({ enabled: true, summary_configured: true });
  if (cmd === "summarize_message") return Promise.reject("no_key");
  return Promise.resolve({});
};
api.summarizeMessage({ msg_id: "false_4@c.us_" + raceToken, msg_token: raceToken, chat_id: activeChat, kind: "text", summary_text: "Message", summary_row: recycledRow });
await flush();
api.paintSavedMessageSummaries();
assert.match(recycledRow.children[0].textContent, /Could not summarize/, "a failed retry replaces its loading state instead of restoring stale output");
assert.match(card.children[0].textContent, /Set up an AI provider/);

activeChat = "5@c.us";
recycledRow.setAttribute("data-id", "false_5@c.us_" + raceToken);
let finishLateSummary;
const lateSummary = new Promise(resolve => { finishLateSummary = resolve; });
root.__TAURI__.core.invoke = cmd => {
  if (cmd === "voice_prefs") return Promise.resolve({ enabled: true, summary_configured: true });
  if (cmd === "summarize_message") return lateSummary;
  return Promise.resolve({});
};
api.paintSavedMessageSummaries();
api.summarizeMessage({ msg_id: "false_5@c.us_" + raceToken, msg_token: raceToken, chat_id: activeChat, kind: "text", summary_text: "Message", summary_row: recycledRow });
await flush();
activeChat = "6@c.us";
recycledRow.setAttribute("data-id", "false_6@c.us_" + raceToken);
api.paintSavedMessageSummaries();
finishLateSummary("Belongs to the prior chat");
await flush();
assert.equal(recycledRow.children.length, 0, "a late summary cannot paint a recycled row in another chat");

let pageBusy = true;
root.__whatrustPageBusy = () => pageBusy;
const timersBefore = new Set(timers.keys());
api.paintInlineSummary(recycledRow, activeChat, raceToken, "Summarizing…", true);
const deferredTimer = [...timers.keys()].find(id => !timersBefore.has(id));
assert.equal(recycledRow.children.length, 0, "summary updates wait while a WhatsApp menu is open");
pageBusy = false;
api.paintInlineSummary(recycledRow, activeChat, raceToken, "Finished summary", false);
timers.get(deferredTimer)();
assert.match(recycledRow.children[0].textContent, /Finished summary/, "a delayed loading update cannot overwrite a finished summary");
delete root.__whatrustPageBusy;
console.log("message menu lifecycle passed");
