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

let finishEdit, editTexts = [];
const editing = { ...retry, id: { _serialized: "false_123@g.us_EDITPENDING00001", fromMe: false }, body: "before edit" };
root.__TAURI__.core.invoke = (command, args = {}) => {
  if (command !== "auto_translate_message") return Promise.resolve(null);
  editTexts.push(args.text);
  if (editTexts.length === 1) return new Promise(resolve => { finishEdit = resolve; });
  return Promise.resolve({ done: true, translation: "new translation" });
};
const changesBeforeEdit = changes.length;
const oldEdit = root.__whatrustAutoTranslateTest.processMessage(editing, chat);
await root.__whatrustAutoTranslateTest.processMessage({ ...editing, body: "after edit" }, chat, true);
finishEdit({ done: true, translation: "old translation" });
await oldEdit;
await flush();
assert.deepEqual(editTexts, ["before edit", "after edit"], "a changed message is retried after its prior translation completes");
assert.deepEqual(changes.slice(changesBeforeEdit).map(item => item[2]), ["new translation"], "the prior translation never repaints edited text");

let finishMutation, mutationTexts = [];
const mutated = { ...retry, id: { _serialized: "false_123@g.us_EDITMUTATE000001", fromMe: false }, body: "before" };
root.__TAURI__.core.invoke = (command, args = {}) => {
  if (command !== "auto_translate_message") return Promise.resolve(null);
  mutationTexts.push(args.text);
  return mutationTexts.length === 1 ? new Promise(resolve => { finishMutation = resolve; }) : Promise.resolve({ done: true, translation: null });
};
const mutation = root.__whatrustAutoTranslateTest.processMessage(mutated, chat);
mutated.body = "after";
finishMutation({ done: true, translation: "old translation" });
await mutation; await flush();
assert.deepEqual(mutationTexts, ["before", "after"], "an in-place edit is retried even without a second event");

let rejectOld, failedEditTexts = [];
const failedEdit = { ...retry, id: { _serialized: "false_123@g.us_EDITFAIL00000001", fromMe: false }, body: "before" };
root.__TAURI__.core.invoke = (command, args = {}) => {
  if (command !== "auto_translate_message") return Promise.resolve(null);
  failedEditTexts.push(args.text);
  return failedEditTexts.length === 1 ? new Promise((resolve, reject) => { rejectOld = reject; }) : Promise.resolve({ done: true, translation: null });
};
const failedEditRequest = root.__whatrustAutoTranslateTest.processMessage(failedEdit, chat);
failedEdit.body = "after";
rejectOld(new Error("temporary failure"));
await assert.rejects(failedEditRequest); await flush();
assert.deepEqual(failedEditTexts, ["before", "after"], "an edit is retried even if the old translation fails");

let finishRevert, revertTexts = [];
const reverting = { ...retry, id: { _serialized: "false_123@g.us_EDITREVERT000002", fromMe: false }, body: "original" };
root.__TAURI__.core.invoke = (command, args = {}) => {
  if (command !== "auto_translate_message") return Promise.resolve(null);
  revertTexts.push(args.text);
  return new Promise(resolve => { finishRevert = resolve; });
};
const revertingRequest = root.__whatrustAutoTranslateTest.processMessage(reverting, chat);
await root.__whatrustAutoTranslateTest.processMessage({ ...reverting, body: "temporary" }, chat);
await root.__whatrustAutoTranslateTest.processMessage({ ...reverting, body: "original" }, chat);
finishRevert({ done: true, translation: "original translation" });
await revertingRequest; await flush();
assert.deepEqual(revertTexts, ["original"], "a message reverted during translation does not trigger a redundant request");

let finishSnapshot, snapshotCalls = 0, staleJobs = 0;
const oldState = { enabled: true, offered: true, since_ms: 1000, generation: 77, cursor: null };
root.WPP.chat.getMessages = () => Promise.resolve([]);
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_chats") {
    snapshotCalls++;
    return snapshotCalls === 1 ? new Promise(resolve => { finishSnapshot = resolve; }) : Promise.resolve({});
  }
  if (command === "auto_translate_set") return Promise.resolve({ ...oldState, enabled: false, generation: 78 });
  if (command === "auto_translate_message") staleJobs++;
  return Promise.resolve(null);
};
const oldRefresh = root.__whatrustAutoTranslateTest.refresh();
await root.__whatrustAutoTranslateTest.setEnabled(chat, false);
finishSnapshot({ [chat]: oldState });
await oldRefresh; await flush();
await root.__whatrustAutoTranslateTest.processMessage(retry, chat);
assert.equal(staleJobs, 0, "a late state snapshot cannot undo an opt-out");
assert.equal(snapshotCalls, 2, "a fresh snapshot is requested after the stale refresh finishes");

let finishHistory;
let optedOut = false;
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_chats") return Promise.resolve(optedOut ? {} : { [chat]: oldState });
  if (command === "auto_translate_set") { optedOut = true; return Promise.resolve({ ...oldState, enabled: false, generation: 78 }); }
  if (command === "auto_translate_message") staleJobs++;
  return Promise.resolve(null);
};
root.WPP.chat.getMessages = () => new Promise(resolve => { finishHistory = resolve; });
const scanningOld = root.__whatrustAutoTranslateTest.refresh();
await flush();
await root.__whatrustAutoTranslateTest.setEnabled(chat, false);
finishHistory([retry]);
await scanningOld; await flush();
assert.equal(staleJobs, 0, "a history response received after opt-out is not processed");

let replacementJobs = 0;
const oldListener = onMessage;
const handlers = {};
root.WPP = { isReady: true, chat: {
  getActiveChat: () => ({ id: { _serialized: chat } }),
  getMessages: () => Promise.resolve([]),
}, on(name, fn) { (handlers[name] ||= []).push(fn); } };
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_chats") return Promise.resolve({ [chat]: oldState });
  if (command === "auto_translate_message") { replacementJobs++; return Promise.resolve({ done: true, translation: null }); }
  return Promise.resolve(null);
};
root.__whatrustAutoTranslateTest.arm();
await flush();
const freshMessage = { ...retry, id: { _serialized: "false_123@g.us_NEWOBJECT0000001", fromMe: false } };
handlers["chat.new_message"][0](freshMessage);
await flush();
assert.equal(replacementJobs, 1, "a replacement WhatsApp object receives live messages");
oldListener({ ...freshMessage, id: { _serialized: "false_123@g.us_OLDOBJECT0000001", fromMe: false } });
await flush();
assert.equal(replacementJobs, 1, "an old WhatsApp object cannot submit messages");

let resolveOldSession, resolveNewSession, sessionCalls = 0;
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_chats") return Promise.resolve({ [chat]: oldState });
  if (command === "auto_translate_message") {
    sessionCalls++;
    return new Promise(resolve => { if (sessionCalls === 1) resolveOldSession = resolve; else resolveNewSession = resolve; });
  }
  return Promise.resolve(null);
};
const sessionMessage = { ...retry, id: { _serialized: "false_123@g.us_SESSION000000001", fromMe: false }, body: "same text" };
const oldSessionWork = root.__whatrustAutoTranslateTest.processMessage(sessionMessage, chat);
root.WPP = { ...root.WPP, chat: { ...root.WPP.chat }, on() {} };
await root.__whatrustAutoTranslateTest.refresh();
const newSessionWork = root.__whatrustAutoTranslateTest.processMessage(sessionMessage, chat);
assert.equal(sessionCalls, 2, "an old session's pending request does not suppress the new session");
const beforeSessionChange = changes.length;
resolveOldSession({ done: true, translation: "old session" });
await oldSessionWork;
await root.__whatrustAutoTranslateTest.processMessage(sessionMessage, chat);
assert.equal(sessionCalls, 2, "an old completion cannot remove the new session's pending request");
resolveNewSession({ done: true, translation: "new session" });
await newSessionWork;
assert.deepEqual(changes.slice(beforeSessionChange).map(item => item[2]), ["new session"]);

let identity = "111@c.us", resolveVoice, translatedVoice = 0;
root.__wrMediaAccountIdentity = () => identity;
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_chats") return Promise.resolve({ [chat]: oldState });
  if (command === "voice_transcript_text") return new Promise(resolve => { resolveVoice = resolve; });
  if (command === "auto_translate_message") translatedVoice++;
  return Promise.resolve(null);
};
await root.__whatrustAutoTranslateTest.refresh();
const voiceMessage = { ...sessionMessage, id: { _serialized: "false_123@g.us_VOICESESSION0001", fromMe: false }, type: "ptt" };
const voiceWork = root.__whatrustAutoTranslateTest.processMessage(voiceMessage, chat);
identity = "222@c.us";
resolveVoice("old account transcript");
await voiceWork;
assert.equal(translatedVoice, 0, "an account change prevents a pending transcript from being sent for translation");

let resolveBoundary, setCalls = 0;
root.WPP.chat.getMessages = () => new Promise(resolve => { resolveBoundary = resolve; });
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_set") setCalls++;
  return Promise.resolve(null);
};
const enabling = root.__whatrustAutoTranslateTest.setEnabled(chat, true);
identity = "333@c.us";
resolveBoundary([]);
await assert.rejects(enabling, /account_unavailable/);
assert.equal(setCalls, 0, "an opt-in started for an old account is not applied to its replacement");

const stateRequests = [];
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_state") return new Promise(resolve => stateRequests.push(resolve));
  return Promise.resolve(null);
};
root.__whatrustOfferAutoTranslate(chat);
identity = "444@c.us";
root.__whatrustOfferAutoTranslate(chat);
assert.equal(stateRequests.length, 2);
stateRequests[0]({ offered: false, enabled: false });
await flush();
root.__whatrustOfferAutoTranslate(chat);
assert.equal(stateRequests.length, 2, "an old prompt response cannot clear the new account's request");
assert.equal(body.children.length, 0, "the old account cannot display its delayed prompt");
stateRequests[1]({ offered: false, enabled: false });
await flush();
assert.equal(body.children.length, 1, "the new account can display its own prompt");

const replacementInfo = new Element("section");
const replacementHeading = replacementInfo.appendChild(new Element("h2"));
replacementHeading.textContent = "Group info";
doc.querySelectorAll = () => [replacementHeading];
identity = "555@c.us";
root.__whatrustAutoTranslateTest.mountInfo();
assert.equal(body.children.length, 0, "changing accounts removes a visible old prompt");
identity = "666@c.us";
root.__whatrustAutoTranslateTest.mountInfo();
stateRequests[2]({ enabled: false });
await flush();
assert.equal(replacementInfo.querySelector("[data-wr-auto-translate]"), null, "an old account's delayed switch is discarded");
stateRequests[3]({ enabled: true });
await flush();
const newAccountControl = replacementInfo.querySelector("[data-wr-auto-translate]");
assert.ok(newAccountControl);
assert.equal(newAccountControl.children[1].getAttribute("aria-checked"), "true");
root.__whatrustLocked = true;
root.__wrAutoTranslateLockChanged();
assert.equal(newAccountControl.isConnected, false, "locking removes the account-specific switch");
root.__whatrustLocked = false;

let releaseOldScan, releaseNewScan, newScanReads = 0, staleScanJobs = 0;
root.WPP.chat.getMessages = () => new Promise(resolve => { releaseOldScan = resolve; });
root.__TAURI__.core.invoke = command => {
  if (command === "auto_translate_chats") return Promise.resolve({ [chat]: oldState });
  if (command === "auto_translate_message") staleScanJobs++;
  return Promise.resolve(null);
};
const oldSessionScan = root.__whatrustAutoTranslateTest.refresh();
await flush();
root.WPP = { ...root.WPP, chat: { ...root.WPP.chat, getMessages() {
  newScanReads++;
  return newScanReads === 1 ? new Promise(resolve => { releaseNewScan = resolve; }) : Promise.resolve([]);
} }, on() {} };
const newSessionScan = root.__whatrustAutoTranslateTest.refresh();
await flush();
assert.equal(newScanReads, 1, "a new session starts scanning while an old history request is stalled");
releaseOldScan([retry]);
await oldSessionScan;
root.__whatrustAutoTranslateTest.refresh();
await flush();
assert.equal(newScanReads, 1, "the old scan cannot release the new session's scan slot");
assert.equal(staleScanJobs, 0, "the old history response is not translated");
releaseNewScan([]);
await newSessionScan; await flush();
assert.equal(newScanReads, 2, "a refresh requested during the new scan is still applied");
root.__whatrustAutoTranslateTest.arm();
assert.equal(handlers["chat.new_message"].length, 1, "periodic arming does not duplicate listeners");

// A chat id with a device suffix is the same conversation as its plain form.
// The stored key and the lookup key must agree or a translation is saved under
// one id and never found under the other.
let deviceJobs = 0, deviceChats = [];
chat = "123@lid";
root.__whatrustLocked = false;
root.__wrAutoTranslateLockChanged();
await flush();
root.WPP = { isReady: true, chat: {
  getActiveChat: () => ({ id: { _serialized: "123@lid" } }),
  getMessages: () => Promise.resolve([]),
}, on() {} };
root.__TAURI__.core.invoke = (command, args = {}) => {
  if (command === "auto_translate_chats") return Promise.resolve({ [chat]: oldState });
  if (command === "auto_translate_message") { deviceJobs++; deviceChats.push(args.chatId); return Promise.resolve({ done: true, translation: null }); }
  return Promise.resolve(null);
};
await root.__whatrustAutoTranslateTest.refresh();
await root.__whatrustAutoTranslateTest.processMessage(
  { id: { _serialized: "false_123:14@lid_DEVICESUFFIX00001", fromMe: false }, t: 5, type: "chat", body: "Olá" },
  chat
);
assert.equal(deviceJobs, 1);
assert.equal(deviceChats[0], "123@lid", "a device-suffixed message id is stored under the canonical chat");

// Changing the translation settings clears the completed cache so the new
// target language is fetched instead of the previous result being reused.
let scopeJobs = 0;
root.__TAURI__.core.invoke = (command) => {
  if (command === "auto_translate_chats") return Promise.resolve({ [chat]: oldState });
  if (command === "auto_translate_message") { scopeJobs++; return Promise.resolve({ done: true, translation: "Hola" }); }
  return Promise.resolve(null);
};
const scopeMessage = { id: { _serialized: "false_123@lid_SCOPECHANGE000001", fromMe: false }, t: 6, type: "chat", body: "Olá" };
await root.__whatrustAutoTranslateTest.processMessage(scopeMessage, chat);
await root.__whatrustAutoTranslateTest.processMessage(scopeMessage, chat);
assert.equal(scopeJobs, 1, "an unchanged target reuses the completed result");
root.__whatrustAutoTranslateScope({ target: "Spanish", translation_key: "gemini|g|Spanish" });
await flush();
await root.__whatrustAutoTranslateTest.processMessage(scopeMessage, chat);
assert.equal(scopeJobs, 2, "a changed target language translates the message again");
console.log("automatic translation controls and listener passed");

// Once a chat's history has been read to its start, the regular pass reads only
// recent messages. A full pass follows later, or when something is unfinished.
{
  const start = Date.now();
  let now = start;
  context.Date = { now: () => now };
  let translated = [], sweepState;
  root.__TAURI__.core.invoke = (command, args) => {
    if (command === "auto_translate_chats") return Promise.resolve({ [chat]: { ...sweepState } });
    if (command === "auto_translate_message") { translated.push(args.id); return Promise.resolve({ done: true, translation: null }); }
    return Promise.resolve(null);
  };
  {
    sweepState = { enabled: true, offered: true, since_ms: start - 5 * 60 * 60 * 1000, generation: 90 };
    const at = (id, minutes, extra) => ({ id: { _serialized: `false_${chat}_SWEEP${id}` }, body: `sweep ${id}`, type: "chat", t: Math.floor((start - minutes * 60000) / 1000), ...extra });
    history = Array.from({ length: 100 }, (_, i) => at(i, 1 + i / 2));
    const older = Array.from({ length: 40 }, (_, i) => at(100 + i, 60 + i));
    let pages = 0;
    root.WPP.chat.getMessages = (_id, args) => { pages++; return Promise.resolve(args.id ? older : history); };
    const refresh = async () => { pages = 0; await root.__whatrustAutoTranslateTest.refresh(); return pages; };
    assert.equal(await refresh(), 2, "the first pass reads back to the activation time");
    assert.equal(await refresh(), 1, "the next pass reads only the newest page");
    history = [at("NEW", 0)].concat(history.slice(0, 99));
    translated = [];
    await refresh();
    assert.deepEqual(translated, [`false_${chat}_SWEEPNEW`], "a new message is still picked up");
    now = start + 11 * 60 * 1000;
    assert.equal(await refresh(), 2, "a full pass runs again after ten minutes");
    assert.equal(await refresh(), 1);
    sweepState.generation = 91;
    assert.equal(await refresh(), 2, "enabling the chat again reads all of it");
    history = [at("VOICE", 58, { type: "ptt", body: "" })].concat(history);
    await refresh();
    now += 11 * 60 * 1000;
    await refresh();
    assert.equal(await refresh(), 1, "an old note without a transcript does not force full passes");
    history = [at("AHEAD", -24 * 60)].concat(history);
    await refresh();
    history = [history[0], { ...at("AFTER", 0), t: Math.floor(now / 1000) }].concat(history.slice(1));
    translated = [];
    await refresh();
    assert.ok(translated.includes(`false_${chat}_SWEEPAFTER`), "a message dated in the future does not hide newer ones");
  }
  console.log("automatic translation reads only recent messages between full passes");
}

// One message that keeps failing is capped and does not hold back later ones.
{
  const start = Date.now();
  let now = start;
  context.Date = { now: () => now };
  let sent = [], failure = "invalid_response";
  const failState = { enabled: true, offered: true, since_ms: start - 60_000, generation: 200 };
  root.__TAURI__.core.invoke = (command, args) => {
    if (command === "auto_translate_chats") return Promise.resolve({ [chat]: { ...failState } });
    if (command !== "auto_translate_message") return Promise.resolve(null);
    const name = args.id.split("_").at(-1);
    sent.push(name);
    if (name === "BAD") return Promise.reject(failure);
    return Promise.resolve({ done: true, translation: null });
  };
  const item = name => ({ id: { _serialized: `false_${chat}_${name}` }, body: name, type: "chat", t: Math.floor(start / 1000) });
  root.WPP.chat.getMessages = () => Promise.resolve([item("BAD"), item("GOOD")]);
  const scan = async () => { sent = []; await root.__whatrustAutoTranslateTest.refresh(); now += 11 * 60_000; return sent; };
  for (const global of ["no_key", "identity_unavailable"]) {
    failure = global;
    for (let i = 0; i < 4; i++) assert.deepEqual(await scan(), ["BAD"], `${global} stops the scan and costs no attempt`);
  }
  failure = "invalid_response";
  assert.deepEqual(await scan(), ["BAD", "GOOD"], "later messages are still caught up");
  assert.deepEqual(await scan(), ["BAD"]);
  assert.deepEqual(await scan(), ["BAD"]);
  assert.deepEqual(await scan(), [], "a message is given up after three attempts");

  // "llm" may mean offline or rate limited: back off, but never give up
  // unless other translations are succeeding.
  failState.generation++;
  failure = "llm";
  for (let i = 0; i < 6; i++) assert.ok((await scan()).includes("BAD"), "an outage never uses up the attempts");
  now = start;
  await scan();
  now -= 11 * 60_000;
  assert.deepEqual(await scan(), [], "a repeated failure waits before it is sent again");
  console.log("automatic translation caps failing messages and continues past them");
}
