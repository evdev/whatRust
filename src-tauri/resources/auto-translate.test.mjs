import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

class Element {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.style = {};
    this.isConnected = true;
  }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  getAttribute(key) { return this.attributes[key] || null; }
  get nextElementSibling() { const siblings = this.parentElement?.children || []; return siblings[siblings.indexOf(this) + 1] || null; }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
  insertBefore(child, before) { if (child.parentElement) child.parentElement.children = child.parentElement.children.filter(x => x !== child); child.parentElement = this; this.children.splice(this.children.indexOf(before), 0, child); return child; }
  contains(node) { while (node) { if (node === this) return true; node = node.parentElement; } return false; }
  remove() { this.isConnected = false; if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(x => x !== this); }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  querySelector(selector) {
    if (selector === "[data-wr-auto-translate]") return this.querySelectorAll("*").find(x => x.getAttribute("data-wr-auto-translate")) || null;
    return null;
  }
  querySelectorAll(selector) {
    const all = []; const visit = n => n.children.forEach(c => { all.push(c); visit(c); }); visit(this);
    if (selector === "h1,h2,[role=heading]") return all.filter(n => n.tagName === "h2");
    if (selector === "button,[role=button]") return all.filter(n => n.tagName === "button");
    return all;
  }
  closest() { return this.parentElement; }
}
const info = new Element("section");
const heading = info.appendChild(new Element("h2"));
heading.textContent = "Group info";
const description = info.appendChild(new Element("button"));
description.textContent = "Add group description";
const memberHeading = info.appendChild(new Element("h2"));
memberHeading.textContent = "8 members";
const body = new Element("body");
const doc = {
  body,
  documentElement: new Element("html"),
  createElement: tag => new Element(tag),
  querySelectorAll: () => [heading],
};
const timers = [];
let observer;
let onMessage;
let chat = "123@g.us";
let state = { enabled: false, offered: false, since_ms: 0, generation: 0 };
let jobs = [];
let changes = [];
let history = [];
let boundary = [];
const calls = [];
const root = {
  location: { origin: "https://web.whatsapp.com" }, document: doc, __WR_LANG: "en", __WHATRUST_TEST: true,
  setTimeout(fn) { timers.push(fn); return timers.length; },
  WPP: { isReady: true, chat: {
    getActiveChat: () => ({ id: { _serialized: chat } }),
    getMessages: () => Promise.resolve(history),
  }, on(name, fn) { if (name === "chat.new_message") onMessage = fn; } },
  __whatrustTranslationChanged: (...args) => changes.push(args),
  __TAURI__: { core: { invoke(command, args = {}) {
    calls.push([command, args]);
    if (command === "auto_translate_chats") return Promise.resolve(state.enabled ? { [chat]: { ...state } } : {});
    if (command === "auto_translate_state") return Promise.resolve({ ...state });
    if (command === "auto_translate_set") {
      boundary = args.boundaryIds || [];
      state = { enabled: args.enabled, offered: args.offered, since_ms: args.enabled ? 1000 : state.since_ms, generation: state.generation + 1 };
      return Promise.resolve({ ...state });
    }
    if (command === "voice_transcript_text") return Promise.resolve("Olá, tudo bem?");
    if (command === "auto_translate_message") {
      if (boundary.includes(args.id)) return Promise.resolve({ done: false, translation: null });
      jobs.push(args);
      return Promise.resolve({ done: true, translation: "Hello" });
    }
    return Promise.resolve(null);
  } } },
};
const context = { window: root, document: doc, Promise, Object, Array, String, Number,
  MutationObserver: class { constructor(cb) { observer = cb; } observe() {} } };
vm.runInNewContext(readFileSync(new URL("./auto-translate.js", import.meta.url), "utf8"), context);
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
root.__whatrustOfferAutoTranslate(chat);
await flush();
assert.equal(body.children.length, 1, "first manual translation offers an opt-in");
history = [{ id: { _serialized: "false_123@g.us_EXISTING00000001" }, t: 1, type: "chat", body: "Old" }];
body.children[0].children[1].listeners.click();
await flush();
assert.equal(state.enabled, true);
assert.equal(state.offered, true);
assert.deepEqual(Array.from(boundary), ["false_123@g.us_EXISTING00000001"], "opt-in captures existing message IDs at the boundary");
history = [];
assert.equal(body.children.length, 0);
root.__whatrustOfferAutoTranslate(chat);
await flush();
assert.equal(body.children.length, 0, "the offer appears once");
timers.shift()();
await flush();
assert.ok(onMessage, "listener is armed");
assert.equal(calls.some(([command, args]) => command === "auto_translate_cursor" && args.beforeId === null), false,
  "an empty scan does not rewrite a cursor that was never set");
const msg = { id: { _serialized: "false_123@g.us_ABCDEFGHIJKLMNOP", fromMe: false }, t: 2, type: "chat", body: "Olá, tudo bem?" };
onMessage(msg);
await flush();
assert.equal(jobs.length, 1);
assert.equal(jobs[0].chatId, chat);
assert.equal(changes[0][2], "Hello");
onMessage({ ...msg, id: { _serialized: "true_123@g.us_ABCDEFGHIJKLMNOP", fromMe: true } });
await flush();
assert.equal(jobs.length, 1, "outgoing messages are ignored");
observer();
timers.at(-1)();
await flush();
const control = info.querySelector("[data-wr-auto-translate]");
assert.ok(control, "group info receives a switch");
assert.ok(info.children.indexOf(control) > info.children.indexOf(description) && info.children.indexOf(control) < info.children.indexOf(memberHeading), "the switch sits between the description and members");
assert.equal(control.children[1].getAttribute("role"), "switch");
assert.equal(control.children[1].getAttribute("aria-checked"), "true");
const timersAfterMount = timers.length;
for (let i = 0; i < 100; i++) observer();
assert.equal(timers.length, timersAfterMount, "ordinary page mutations do not schedule repeated panel scans");
const transient = new Element("div");
info.insertBefore(transient, memberHeading);
for (let i = 0; i < 100; i++) observer();
assert.equal(timers.length, timersAfterMount, "new siblings between the control and members do not trigger repeated reordering");
assert.match(control.style.cssText, /background:var\(--panel-background,transparent\)/, "control uses the active panel theme without a white fallback");
control.children[1].listeners.click();
await flush();
assert.equal(state.enabled, false);
onMessage(msg);
await flush();
assert.equal(jobs.length, 1, "disabled chats are skipped");
control.children[1].listeners.click();
await flush();
const originalInvoke = root.__TAURI__.core.invoke;
root.__TAURI__.core.invoke = (command, args) => command === "auto_translate_set" ? Promise.reject(new Error("save failed")) : originalInvoke(command, args);
control.children[1].listeners.click();
await flush();
assert.equal(control.children[1].getAttribute("aria-checked"), "true", "a failed save restores the previous switch state");
root.__TAURI__.core.invoke = originalInvoke;
const contact = new Element("section");
const contactHeading = contact.appendChild(new Element("h2"));
contactHeading.textContent = "Contact info";
const about = contact.appendChild(new Element("h2"));
about.textContent = "About";
const aboutText = contact.appendChild(new Element("div"));
aboutText.textContent = "Available";
const media = contact.appendChild(new Element("button"));
media.textContent = "Media, links and docs";
doc.querySelectorAll = () => [contactHeading];
chat = "123@c.us";
root.__whatrustAutoTranslateTest.mountInfo();
await flush();
const contactControl = contact.querySelector("[data-wr-auto-translate]");
assert.ok(contactControl && contact.children.indexOf(contactControl) > contact.children.indexOf(aboutText) && contact.children.indexOf(contactControl) < contact.children.indexOf(media), "contact switch follows About and precedes media");
const contactTimers = timers.length;
for (let i = 0; i < 100; i++) observer();
assert.equal(timers.length, contactTimers, "contact panel also avoids repeated scans");
chat = "123@g.us";
let pages = [];
let transcript = null;
let completed = new Set();
let attempted = [];
let cursors = [];
root.WPP.chat.getMessages = (id, args) => {
  pages.push(args.id || "newest");
  if (!args.id) return Promise.resolve(Array.from({ length: 100 }, (_, i) => ({
    id: { _serialized: "false_123@g.us_" + String(1000000000000000 + i) },
    t: 1000 - i, type: "chat", body: "Olá"
  })));
  return Promise.resolve([{ id: { _serialized: "false_123@g.us_VOICE0000000001" }, t: 500, type: "ptt" },
    { id: { _serialized: "false_123@g.us_OLD000000000001" }, t: 0.5, type: "chat", body: "Old" }]);
};
root.__TAURI__.core.invoke = (command, args = {}) => {
  if (command === "auto_translate_chats") return Promise.resolve({ [chat]: { ...state } });
  if (command === "voice_transcript_text") return Promise.resolve(transcript);
  if (command === "auto_translate_cursor") { cursors.push(args.beforeId); return Promise.resolve(null); }
  if (command === "auto_translate_message") {
    attempted.push(args.id);
    if (!completed.has(args.id)) { completed.add(args.id); jobs.push(args); }
    return Promise.resolve({ done: true, translation: null });
  }
  return Promise.resolve(null);
};
await root.__whatrustAutoTranslateTest.refresh();
assert.equal(pages.length, 2, "catch-up reads older history pages");
assert.equal(completed.size, 100, "only eligible incoming text is processed");
assert.equal(completed.has("false_123@g.us_VOICE0000000001"), false, "catch-up does not start transcription");
transcript = "Olá, como vai?";
await root.__whatrustAutoTranslateTest.refresh();
assert.equal(completed.size, 101, "a later transcript becomes eligible");
assert.equal(attempted.length, 101, "later catch-up scans skip unchanged completed messages");
assert.equal(completed.has("false_123@g.us_VOICE0000000001"), true);
state.cursor = "false_123@g.us_SAVEDCURSOR00001";
pages = [];
await root.__whatrustAutoTranslateTest.refresh();
assert.equal(pages[0], state.cursor, "catch-up resumes from the saved cursor after startup");
assert.equal(cursors.at(-1), null, "a completed resumed scan clears its persisted cursor");

const retry = { id: { _serialized: "false_123@g.us_RETRY00000000001", fromMe: false }, t: 2, type: "chat", body: "retry me" };
let retryCalls = 0;
root.__TAURI__.core.invoke = (command) => {
  if (command !== "auto_translate_message") return Promise.resolve(null);
  retryCalls++;
  if (retryCalls === 1) return Promise.reject(new Error("temporary failure"));
  return Promise.resolve({ done: retryCalls >= 3, translation: null });
};
await assert.rejects(root.__whatrustAutoTranslateTest.processMessage(retry, chat));
await root.__whatrustAutoTranslateTest.processMessage(retry, chat);
await root.__whatrustAutoTranslateTest.processMessage(retry, chat);
await root.__whatrustAutoTranslateTest.processMessage(retry, chat);
assert.equal(retryCalls, 3, "failed and running jobs retry, while confirmed completion is cached");
retry.body = "edited text";
await root.__whatrustAutoTranslateTest.processMessage(retry, chat);
assert.equal(retryCalls, 4, "editing a completed message invalidates its cached result");

let editCalls = 0;
const edited = { ...retry, id: { _serialized: "false_123@g.us_EDITREVERT000001", fromMe: false }, body: "original" };
root.__TAURI__.core.invoke = command => {
  if (command !== "auto_translate_message") return Promise.resolve(null);
  editCalls++;
  return editCalls === 2 ? Promise.reject(new Error("edit failed")) : Promise.resolve({ done: true, translation: null });
};
await root.__whatrustAutoTranslateTest.processMessage(edited, chat);
edited.body = "changed";
await assert.rejects(root.__whatrustAutoTranslateTest.processMessage(edited, chat));
edited.body = "original";
await root.__whatrustAutoTranslateTest.processMessage(edited, chat);
assert.equal(editCalls, 3, "a failed edit invalidates the old cache even if the text is later reverted");

state.generation++;
root.__TAURI__.core.invoke = (command, args = {}) => {
  if (command === "auto_translate_chats") return Promise.resolve({ [chat]: { ...state, cursor: null } });
  if (command === "voice_transcript_text") return Promise.resolve(transcript);
  if (command === "auto_translate_message") { attempted.push(args.id); return Promise.resolve({ done: true, translation: null }); }
  return Promise.resolve(null);
};
const beforeNewGeneration = attempted.length;
await root.__whatrustAutoTranslateTest.refresh();
assert.equal(attempted.length - beforeNewGeneration, 101, "re-enabling the feature invalidates the previous generation's cache");

let finishLocked;
let lockCalls = 0;
const lockMessage = { ...retry, id: { _serialized: "false_123@g.us_LOCKED0000000001", fromMe: false } };
root.__TAURI__.core.invoke = command => {
  if (command !== "auto_translate_message") return Promise.resolve(null);
  lockCalls++;
  return lockCalls === 1 ? new Promise(resolve => { finishLocked = resolve; }) : Promise.resolve({ done: true, translation: null });
};
const notificationsBeforeLock = changes.length;
const pendingDuringLock = root.__whatrustAutoTranslateTest.processMessage(lockMessage, chat);
root.__whatrustLocked = true;
root.__wrAutoTranslateLockChanged();
await root.__whatrustAutoTranslateTest.processMessage(lockMessage, chat);
root.__whatrustLocked = false;
finishLocked({ done: true, translation: "stale" });
await pendingDuringLock;
assert.equal(changes.length, notificationsBeforeLock, "a response from before locking cannot repaint after unlock");
await root.__whatrustAutoTranslateTest.processMessage(lockMessage, chat);
assert.equal(lockCalls, 2, "locking clears the cache and invalidates in-flight results");

let bulkCalls = 0;
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_message") bulkCalls++;
  return Promise.resolve({ done: true, translation: null });
};
const bulk = Array.from({ length: 600 }, (_, i) => ({
  id: { _serialized: "false_123@g.us_BULK" + String(i).padStart(16, "0"), fromMe: false },
  t: 2, type: "chat", body: "hello"
}));
for (const message of bulk) await root.__whatrustAutoTranslateTest.processMessage(message, chat);
const firstBulkCalls = bulkCalls;
for (const message of bulk) await root.__whatrustAutoTranslateTest.processMessage(message, chat);
assert.ok(bulkCalls - firstBulkCalls < 100, "a full cache keeps recent results instead of thrashing during history scans");

let finishOldGeneration, generationCalls = 0;
const generationMessage = { ...retry, id: { _serialized: "false_123@g.us_GENERATION000001", fromMe: false } };
root.WPP.chat.getMessages = () => Promise.resolve([]);
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_chats") return Promise.resolve({ [chat]: { ...state, cursor: null } });
  if (command === "auto_translate_message") {
    generationCalls++;
    return generationCalls === 1 ? new Promise(resolve => { finishOldGeneration = resolve; }) : Promise.resolve({ done: true, translation: null });
  }
  return Promise.resolve(null);
};
const priorNotifications = changes.length;
const oldGeneration = root.__whatrustAutoTranslateTest.processMessage(generationMessage, chat);
state.generation++;
await root.__whatrustAutoTranslateTest.refresh();
finishOldGeneration({ done: true, translation: "stale" });
await oldGeneration;
assert.equal(changes.length, priorNotifications, "a response from an earlier opt-in cannot repaint the current generation");
await root.__whatrustAutoTranslateTest.processMessage(generationMessage, chat);
assert.equal(generationCalls, 2, "a stale response does not suppress work for the new generation");
console.log("automatic translation controls and listener passed");
