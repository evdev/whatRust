import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// The WhatsApp webview uses individual remote permissions, not the bundled
// local-window bridge permission. Keep the source verification callable there.
const remoteCapability = JSON.parse(readFileSync(new URL("../capabilities/main-remote.json", import.meta.url), "utf8"));
assert.ok(remoteCapability.permissions.includes("allow-matching-translation"));
assert.ok(remoteCapability.permissions.includes("allow-voice-saved-view"));

// Expose the live controller inside the VM; production code remains unchanged.
const source = readFileSync(new URL("./todo.js", import.meta.url), "utf8").replace(
  '  if (document.readyState === "loading")',
  '  root.__menuTest = { armMenuWatch, stopMenuWatch, showCompanionAtPoint, summarizeMessage, translateMessage, paintTranslation, paintSavedTranslations, paintInlineSummary, paintSavedMessageSummaries, messageNodeText, translationRowId, resetScheduled: function () { scheduled = false; }, state: function () { return { pending, companion, messageSummaryCard }; } };\n  if (document.readyState === "loading")'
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
  appendChild(node) { if (node.parentNode) node.parentNode.removeChild(node); this.children.push(node); node.parentElement = this; node.parentNode = this; return node; }
  insertBefore(node, next) { if (node.parentNode) node.parentNode.removeChild(node); const index = this.children.indexOf(next); this.children.splice(index < 0 ? this.children.length : index, 0, node); node.parentElement = this; node.parentNode = this; return node; }
  get lastChild() { return this.children.at(-1) || null; }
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
const context = { ...root, window: root, document: doc, TextEncoder, Date: class extends Date { static now() { return clock; } },
  KeyboardEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
  MouseEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
  MutationObserver: class { observe() {} disconnect() {} },
  setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); }, setInterval() {} };
vm.runInNewContext(source, context);
const api = root.__menuTest;
const emoji = new Element("img");
emoji.setAttribute("alt", "👋");
assert.equal(api.messageNodeText({ childNodes: [{ nodeType: 3, nodeValue: "Olá " }, emoji] }), "Olá 👋", "message source matching includes inline emoji");
const emit = (group, type, event) => (group[type] || []).forEach(fn => fn(event));
const textRow = new Element("div");
textRow.setAttribute("data-id", "false_1@c.us_ABC");
const extract = { msg_id: "false_1@c.us_ABC", msg_token: "ABC", chat_id: "1@c.us", from_me: false, kind: "text", summary_text: "A long message", summary_row: textRow };
const event = (target, extra = {}) => ({ target, button: 0, detail: 1, preventDefault() {}, stopPropagation() {}, ...extra });
api.armMenuWatch(extract, 100, 100, true);
api.showCompanionAtPoint();
let panel = api.state().companion;
assert.equal(panel.style.display, "block");
assert.equal(panel.children.length, 6);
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
assert.equal(panel.children[1].getAttribute("data-wr-todo-action"), "translate", "Translate follows Summarize");
emit(listeners, "keydown", event(panel, { key: "Escape" }));
assert.equal(panel.style.display, "none", "Escape dismisses the custom menu");
assert.equal(api.state().pending, null);
assert.deepEqual(holds.at(-1), ["todo", false]);
api.armMenuWatch({ ...extract, kind: "voice" }, 100, 100, true);
api.showCompanionAtPoint();
assert.equal(panel.children[0].getAttribute("data-wr-todo-action"), "summarize", "Summarize is the first voice action");
assert.equal(panel.children[1].getAttribute("data-wr-todo-action"), "translate", "Translate follows Summarize for voice messages");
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
const bareOutgoing = new Element("div");
bareOutgoing.setAttribute("data-id", raceToken);
root.__whatrustVoiceMessageId = () => "true_2@c.us_" + raceToken + "_out";
assert.equal(api.translationRowId(bareOutgoing, "2@c.us"), "true_2@c.us_" + raceToken, "outgoing direction is recovered when the row has a bare ID");
delete root.__whatrustVoiceMessageId;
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
activeChat = "7@c.us";
const translationRow = new Element("div");
translationRow.setAttribute("data-id", "false_7@c.us_" + raceToken);
let measuredBubbleWidth = 140;
translationRow.querySelector = () => ({ getBoundingClientRect: () => ({ width: measuredBubbleWidth }) });
main.querySelectorAll = () => [translationRow];
let translationCalls = 0;
let offeredChat = "";
root.__whatrustOfferAutoTranslate = chatId => { offeredChat = chatId; };
root.__TAURI__.core.invoke = (cmd, args) => {
  if (cmd === "translate_message") {
    translationCalls++;
    assert.equal(args.text, "Olá");
    return Promise.resolve("Hello");
  }
  if (cmd === "message_translations") return Promise.resolve({ [raceToken]: "Hello" });
  return Promise.resolve({});
};
const selected = { msg_id: "false_7@c.us_" + raceToken, msg_token: raceToken, chat_id: activeChat, kind: "text", summary_text: "Olá", summary_row: translationRow };
api.translateMessage(selected);
api.translateMessage(selected);
await flush();
assert.equal(translationCalls, 1, "repeated clicks share an in-flight translation");
assert.equal(offeredChat, activeChat, "a successful manual translation offers automatic translation for that chat");
assert.equal(translationRow.children[0].children[0].textContent, "Translation");
assert.equal(translationRow.children[0].children[0].style.fontStyle, "italic", "the label is italic");
assert.match(translationRow.children[0].children[1].textContent, /Hello/, "translation appears alongside the message");
assert.equal(translationRow.children[0].style.maxWidth, "min(100%, 140px)", "translation is constrained to the message bubble");
assert.match(translationRow.children[0].style.cssText, /rgba\(180,220,255,0\.7\)/, "the blue background is translucent");
assert.equal(translationRow.children[0].style.marginLeft, "0", "incoming translations align with their message");
measuredBubbleWidth = 100;
api.paintTranslation(translationRow, activeChat, raceToken, "Hello", false);
assert.equal(translationRow.children[0].style.maxWidth, "min(100%, 100px)", "translation width follows a resized bubble");
root.__WR_LANG = "pt";
api.paintTranslation(translationRow, activeChat, raceToken, "Hello", false);
assert.equal(translationRow.children[0].children[0].textContent, "Tradução", "the label follows the app language");
root.__WR_LANG = "en";
const reopenedRow = new Element("div");
reopenedRow.setAttribute("data-id", selected.msg_id);
main.querySelectorAll = () => [reopenedRow];
api.paintSavedTranslations();
await flush();
api.paintSavedTranslations();
assert.match(reopenedRow.children[0].children[1].textContent, /Hello/, "saved translation is restored");
assert.equal(reopenedRow.children[0].style.maxWidth, "min(80%, 32rem)", "fallback prevents a full-width translation");
const outgoingRow = new Element("div");
outgoingRow.setAttribute("data-id", "true_7@c.us_" + raceToken);
outgoingRow.querySelector = selector => selector === ".copyable-text" ? { getBoundingClientRect: () => ({ width: 125 }) } : null;
api.paintTranslation(outgoingRow, activeChat, raceToken, "Hello", false);
assert.equal(outgoingRow.children[0].style.marginLeft, "auto", "outgoing translations align with their message");
assert.equal(outgoingRow.children[0].style.maxWidth, "min(100%, 125px)", "text bubble width is used when a wider wrapper is absent");
// Discard an already queued repaint so the next one must come from completion.
timers.clear();
api.resetScheduled();
const delayedToken = "DELAYED1234567890";
const originalRow = new Element("div");
originalRow.setAttribute("data-id", "false_7@c.us_" + delayedToken);
let finishTranslation;
root.__TAURI__.core.invoke = (cmd) => cmd === "translate_message"
  ? new Promise(resolve => { finishTranslation = resolve; })
  : Promise.resolve({});
main.querySelectorAll = () => [originalRow];
api.translateMessage({ ...selected, msg_id: "false_7@c.us_" + delayedToken, msg_token: delayedToken, summary_row: originalRow });
await flush();
const replacementRow = new Element("div");
replacementRow.setAttribute("data-id", "false_7@c.us_" + delayedToken);
originalRow.isConnected = false;
main.querySelectorAll = () => [replacementRow];
finishTranslation("Hello again");
await flush();
const repaint = [...timers.entries()].find(([, fn]) => String(fn).includes("scheduled = false"));
assert.ok(repaint, "finishing a translation schedules a repaint after its original row is recycled");
api.paintSavedTranslations();
assert.equal(replacementRow.children[0].children[1].textContent, "Hello again", "the replacement row receives the finished translation");
activeChat = "8@c.us";
root.__whatrustReplacementPrefs({ replace_original: true });
const replacementMessage = { id: { id: raceToken }, type: "chat", body: "Olá" };
root.WPP.chat.getActiveChat = () => ({ id: { _serialized: activeChat }, msgs: { models: [replacementMessage] } });
const replaceRow = new Element("div");
replaceRow.setAttribute("data-id", "false_8@c.us_" + raceToken);
const textParent = replaceRow.appendChild(new Element("div"));
const original = textParent.appendChild(new Element("span"));
original.textContent = "Olá";
replaceRow.querySelector = selector => selector === ".selectable-text" ? original : null;
main.querySelectorAll = () => [replaceRow];
root.__TAURI__.core.invoke = (cmd, args) => {
  if (cmd === "message_translations") return Promise.resolve({ [raceToken]: "Hello" });
  if (cmd === "matching_translation") return Promise.resolve(args.text === "Olá" ? "Hello" : null);
  return Promise.resolve({});
};
api.paintSavedTranslations();
await flush();
api.paintSavedTranslations();
await flush();
api.paintSavedTranslations();
assert.equal(original.style.display, "none", "a verified translation hides the original text");
assert.equal(textParent.children[1].children[1].textContent, "Hello", "replacement appears within the original bubble");
const translatedCard = textParent.children[1];
translatedCard.onmouseenter();
const originalPopup = doc.body.lastChild;
assert.equal(originalPopup.textContent, "Olá", "hover reveals the original message");
assert.equal(originalPopup.style.display, "block");
assert.equal(originalPopup.parentNode, doc.body, "the original popup is outside clipped message containers");
translatedCard.onmouseleave({ relatedTarget: originalPopup });
assert.equal(originalPopup.parentNode, doc.body, "the popup stays open when the pointer enters it");
translatedCard.onmouseleave();
assert.equal(originalPopup.parentNode, null, "leaving the translation removes the popup");
api.paintTranslation(replaceRow, activeChat, raceToken, "   ", false);
assert.equal(original.style.display, "", "a blank translation never hides the original");
api.paintTranslation(replaceRow, activeChat, raceToken, "Hello", false);
root.__whatrustReplacementPrefs({ replace_original: false });
api.paintSavedTranslations();
assert.equal(original.style.display, "none", "changing the preference preserves the display during the current chat visit");
replacementMessage.body = "Adeus";
original.textContent = "Adeus";
api.paintSavedTranslations();
assert.equal(original.style.display, "", "editing the message restores the original while validation runs");
await flush();
api.paintSavedTranslations();
assert.equal(original.style.display, "", "a translation of the previous text cannot replace the edited message");
root.__whatrustReplacementChatChanged("9@c.us");
root.__whatrustReplacementChatChanged("8@c.us");
api.paintSavedTranslations();
assert.equal(original.style.display, "", "reopening a chat applies the updated preference");

// A source edit can arrive while a saved translation is being verified.
// Completing that older lookup must not hide the edited original.
activeChat = "11@c.us";
root.__whatrustReplacementPrefs({ replace_original: true });
root.__whatrustReplacementChatChanged(activeChat);
const editedDuringLookup = { id: { id: raceToken }, type: "chat", body: "Antes" };
root.WPP.chat.getActiveChat = () => ({ id: { _serialized: activeChat }, msgs: { models: [editedDuringLookup] } });
const editedRow = new Element("div");
editedRow.setAttribute("data-id", "false_11@c.us_" + raceToken);
const editedParent = editedRow.appendChild(new Element("div"));
const editedOriginal = editedParent.appendChild(new Element("span"));
editedOriginal.textContent = "Antes";
editedRow.querySelector = selector => selector === ".selectable-text" ? editedOriginal : null;
main.querySelectorAll = () => [editedRow];
let finishOldSourceVerification;
root.__TAURI__.core.invoke = (cmd, args) => {
  if (cmd === "matching_translation" && args.text === "Antes") return new Promise(resolve => { finishOldSourceVerification = resolve; });
  if (cmd === "matching_translation") return Promise.resolve(null);
  return Promise.resolve({});
};
api.paintTranslation(editedRow, activeChat, raceToken, "Before", false);
assert.equal(editedOriginal.style.display, undefined, "the source stays visible while verification is pending");
editedDuringLookup.body = "Después";
editedOriginal.textContent = "Después";
api.paintTranslation(editedRow, activeChat, raceToken, "Before", false);
finishOldSourceVerification("Before");
await flush();
api.paintTranslation(editedRow, activeChat, raceToken, "Before", false);
assert.notEqual(editedOriginal.style.display, "none", "a late lookup cannot replace the edited source");

activeChat = "10@c.us";
root.__whatrustReplacementPrefs({ replace_original: true });
root.__whatrustReplacementChatChanged(activeChat);
const voiceMessageId = "false_10@c.us_0123456789ABCDEF";
let finishVoiceMatch;
root.__TAURI__.core.invoke = cmd => cmd === "matching_translation"
  ? new Promise(resolve => { finishVoiceMatch = resolve; }) : Promise.resolve({});
assert.equal(root.__whatrustVoiceReplacement(voiceMessageId, "Olá", "fallback").translation, "", "voice replacement waits for the saved message translation lookup");
finishVoiceMatch("Hello");
await flush();
assert.equal(root.__whatrustVoiceReplacement(voiceMessageId, "Olá", "fallback").translation, "Hello", "a verified message translation takes priority over the transcript translation");
assert.equal(root.__whatrustVoiceReplacement(voiceMessageId, "Changed", "fallback").translation, "", "a changed transcript invalidates the previous lookup");
finishVoiceMatch(null);
await flush();
assert.equal(root.__whatrustVoiceReplacement(voiceMessageId, "Changed", "   ").translation, "", "a blank voice translation never hides the transcript");
assert.equal(root.__whatrustVoiceReplacement(voiceMessageId, "Changed", "Updated translation").translation, "Updated translation", "a valid transcript translation is used when no matching message translation exists");
const storedVoiceRow = new Element("div");
storedVoiceRow.setAttribute("data-id", voiceMessageId);
main.querySelectorAll = () => [storedVoiceRow];
root.WPP.chat.getActiveChat = () => ({ id: { _serialized: activeChat }, msgs: { models: [{ id: { id: "0123456789ABCDEF", _serialized: voiceMessageId }, type: "ptt" }] } });
const savedVoiceReads = [];
root.__whatrustShowStoredVoice = (id, row, required) => savedVoiceReads.push({ id, row, required });
root.__TAURI__.core.invoke = () => Promise.resolve({});
api.paintSavedTranslations();
api.paintSavedTranslations();
assert.equal(savedVoiceReads.length, 1, "a voice note is checked for a saved transcript translation once per chat visit");
assert.equal(savedVoiceReads[0].id, voiceMessageId);
assert.equal(savedVoiceReads[0].required, false, "a missing saved translation does not force a transcript to appear");
const bareVoiceRow = new Element("div");
bareVoiceRow.setAttribute("data-id", "BAREVOICE1234567");
bareVoiceRow.querySelector = selector => selector.includes("audio-play") ? {} : null;
main.querySelectorAll = () => [bareVoiceRow];
root.WPP.chat.getActiveChat = () => ({ id: { _serialized: activeChat }, msgs: { models: [] } });
root.__whatrustVoiceMessageId = () => "true_10@c.us_BAREVOICE1234567";
api.paintSavedTranslations();
assert.equal(savedVoiceReads.at(-1).id, "true_10@c.us_BAREVOICE1234567", "a bare voice row is recovered even without a loaded message model");
delete root.__whatrustVoiceMessageId;
delete root.__whatrustShowStoredVoice;
let outgoingChecks = 0;
root.__TAURI__.core.invoke = cmd => {
  if (cmd === "matching_translation") { outgoingChecks++; return Promise.resolve("Hello"); }
  return Promise.resolve({});
};
const outgoingVoiceId = "true_10@c.us_ABCDEF1234567890_out";
root.__whatrustVoiceReplacement(outgoingVoiceId, "Olá", "");
await flush();
root.__whatrustTranslationChanged(activeChat, "true_10@c.us_ABCDEF1234567890", "Updated");
root.__whatrustVoiceReplacement(outgoingVoiceId, "Olá", "");
assert.equal(outgoingChecks, 2, "a new outgoing translation invalidates checks made with a suffixed voice ID");
const replacementVoiceRow = new Element("div");
replacementVoiceRow.setAttribute("data-id", voiceMessageId);
root.WPP.chat.getActiveChat = () => ({ id: { _serialized: activeChat }, msgs: { models: [{ id: { id: raceToken }, type: "ptt" }] } });
api.paintTranslation(replacementVoiceRow, activeChat, raceToken, "Could not translate", true);
assert.equal(replacementVoiceRow.children[0].children[0].textContent, "Could not translate", "voice translation errors remain visible in replacement mode");
let bookmarkAccount = "123@c.us";
const capturedBookmarks = [];
root.__wrMediaAccountIdentity = () => bookmarkAccount;
root.__wrBookmarkAdd = (item, chat) => capturedBookmarks.push({ item, chat });
activeChat = "10@c.us";
root.WPP.chat.getActiveChat = () => ({ id: { _serialized: activeChat }, msgs: { models: [] } });
const bookmarkExtract = { ...extract, msg_id: "ABCDEFGHIJKLMNOP", msg_token: "ABCDEFGHIJKLMNOP", chat_id: null };
api.armMenuWatch(bookmarkExtract, 100, 100, true);
api.showCompanionAtPoint();
let bookmarkAction = panel.children.find(child => child.getAttribute("data-wr-todo-action") === "bookmark");
assert.ok(bookmarkAction, "the message menu offers a bookmark action");
emit(windowListeners, "click", event(bookmarkAction, { detail: 0, composedPath: () => [bookmarkAction, panel] }));
await flush();
assert.equal(capturedBookmarks[0].chat, "10@c.us", "the action captures the original chat");
assert.deepEqual(emitted.slice(-3), ["pointerdown", "mousedown", "click"], "bookmark creation dismisses the native menu without sending Escape to the chat");
api.armMenuWatch({ ...bookmarkExtract }, 100, 100, true);
api.showCompanionAtPoint();
bookmarkAction = panel.children.find(child => child.getAttribute("data-wr-todo-action") === "bookmark");
activeChat = "20@c.us";
emit(windowListeners, "click", event(bookmarkAction, { detail: 0, composedPath: () => [bookmarkAction, panel] }));
await flush();
assert.equal(capturedBookmarks.length, 1, "a changed chat cannot bookmark an old message");
activeChat = "10@c.us";
api.armMenuWatch({ ...bookmarkExtract }, 100, 100, true);
api.showCompanionAtPoint();
bookmarkAction = panel.children.find(child => child.getAttribute("data-wr-todo-action") === "bookmark");
bookmarkAccount = "999@c.us";
emit(windowListeners, "click", event(bookmarkAction, { detail: 0, composedPath: () => [bookmarkAction, panel] }));
await flush();
assert.equal(capturedBookmarks.length, 1, "a changed WhatsApp account cannot use a stale message menu");
console.log("message menu lifecycle passed");
