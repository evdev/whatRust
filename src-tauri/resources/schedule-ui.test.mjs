// Run: node src-tauri/resources/schedule-ui.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { File } from "node:buffer";
import vm from "node:vm";

const source = readFileSync(new URL("./schedule-ui.js", import.meta.url), "utf8");
const calls = [];
let current = { id: { _serialized: "123@c.us" }, name: "Ada" };
const root = { __WHATRUST_TEST: true, File, btoa, Intl, Date, Map, Uint8Array,
  WPP: { chat: { getActiveChat: () => current, setInputText: async (...args) => calls.push(["clear", ...args]) } },
  __TAURI__: { core: { invoke: async (cmd, args) => { calls.push([cmd, args]); return cmd === "schedule_stage_begin" ? "stage-1" : {}; } } }
};
root.window = root;
vm.runInNewContext(source, root);
const api = root.__whatrustScheduleUiApi;
root.__wrScheduleIdentity = () => "222@c.us";
for (const command of ["schedule_snapshot", "schedule_save", "schedule_cancel", "schedule_decide", "schedule_stage_begin"]) {
  await api.invoke(command, { id: "example" });
  assert.equal(calls.pop()[1].expected_identity, "222@c.us", `${command} carries the live login`);
}
root.__wrScheduleIdentity = () => null;
await api.invoke("schedule_save", {});
assert.equal(calls.pop()[1].expected_identity, null, "a signed-out page cannot borrow a previously reported login");
delete root.__wrScheduleIdentity;
assert.equal(api.chatId("123:4@lid"), "123@lid");
assert.equal(api.chatId("120363@g.us"), "120363@g.us");
assert.equal(api.chatId("15551234-14159265@g.us"), "15551234-14159265@g.us");
assert.equal(api.chatId("15551234-14159265@c.us"), "");
assert.equal(api.chatId("15551234--14159265@g.us"), "");
assert.equal(api.scheduleChat({ id: "456@g.us", name: "Group" }).id, "456@g.us");
assert.equal(api.scheduleChat({ id: "status@broadcast" }).id, "123@c.us");
for (const id of ["status@broadcast", "12@newsletter", "garbage", "123@c.us<script>"]) assert.equal(api.chatId(id), "");
assert.equal(api.draftText({ innerText: "Hello 🙂\r\nhttps://example.com\nline 3" }), "Hello 🙂\nhttps://example.com\nline 3");
const textNode = value => ({ nodeType: 3, nodeValue: value });
const emojiNode = { tagName: "IMG", getAttribute: key => key === "alt" ? "🙂" : null };
assert.equal(api.draftText({ querySelector: () => emojiNode, childNodes: [textNode("Hello "), emojiNode, { tagName: "BR" }, textNode("https://example.com")] }), "Hello 🙂\nhttps://example.com");
assert(api.validTime("2026-11-19T15:45", "America/Denver"));
assert(!api.validTime("2026-02-30T15:45", "America/Denver"));
assert(!api.validTime("2026-11-19T15:45", "invalid/zone"));
const latest = api.latestReview([{ schedule_id: "s", occurrence_id: "old", due_ms: 1, state: "missed" }, { schedule_id: "s", occurrence_id: "new", due_ms: 2, state: "missed" }, { schedule_id: "other", occurrence_id: "o", due_ms: 1, state: "missed" }, { schedule_id: "s", occurrence_id: "ambiguous", due_ms: 0, state: "uncertain" }, { schedule_id: "s", occurrence_id: "failed", due_ms: 0, state: "failed" }]);
assert.deepEqual(Array.from(latest, x => x.occurrence_id), ["new", "o", "ambiguous", "failed"]);
assert(api.validTime("2026-03-08T02:30", "America/Denver"), "DST gaps reach Rust for original-zone resolution");
assert.deepEqual(Array.from(api.splitLocal("2026-12-04T08:00")), ["2026-12-04", "08:00"]);
assert.deepEqual(Array.from(api.splitLocal("2026-12-04T08:00:00")), ["", ""]);
assert.equal(api.joinLocal("2026-12-04", "08:00"), "2026-12-04T08:00");
assert.equal(api.joinLocal("2026-12-04", "08:00:00"), "2026-12-04T08:00");
assert.equal(api.joinLocal("2026-12-04", ""), "");
assert.equal(api.validTime(api.joinLocal("2026-12-04", "08:00:00"), "America/Denver"), true);
assert.deepEqual(Array.from(api.reviewActions({ state: "uncertain" })), ["skip"]);
assert.deepEqual(Array.from(api.reviewActions({ state: "uncertain", checks: 3 })), ["skip"], "an uncertain send is not retryable while lookups remain");
assert.deepEqual(Array.from(api.reviewActions({ state: "uncertain", checks: 4 })), ["retry", "skip"], "an exhausted uncertain send offers an explicit retry");
assert.deepEqual(Array.from(api.reviewActions({ state: "failed" })), ["retry", "skip"]);
assert.deepEqual(Array.from(api.reviewActions({ state: "missed" })), ["send", "skip"]);
assert.equal(api.messagePreview({ text: "Schedule this\nmessage" }), "Schedule this\nmessage");
assert.equal(api.messagePreview({ attachments: [{ name: "photo.png", caption: "Caption 🙂" }, { name: "notes.txt", caption: "" }] }), "photo.png · Caption 🙂\nnotes.txt");
assert.deepEqual(Array.from(api.otherAccountPending({ current_account_id: "own", pending_accounts: [{ account_id: "own", count: 5 }, { account_id: "other", count: 2 }, { account_id: "empty", count: 0 }] }), item => item.account_id), ["other"]);
root.__WR_LANG = "en";
assert.match(api.errorText("date_in_past"), /future date/);
assert.match(api.errorText("attachment_stage_busy"), /file upload/);
assert.match(api.errorText("delivery_in_progress"), /being sent/);
assert.match(api.errorText("account_unavailable"), /account is unavailable/);
root.__WR_LANG = "pt-BR";
assert.match(api.errorText("date_in_past"), /futuras/);

const input = { innerText: "First 🙂\nhttps://example.com", isConnected: true };
const capture = { chat: { id: "123@c.us" }, input, text: input.innerText };
assert(await api.clearSavedDraft(capture));
assert.deepEqual(calls.pop(), ["clear", ""]);
{
  const original = root.WPP.chat.setInputText;
  root.WPP.chat.setInputText = (...args) => {
    if (args.length > 1) return Promise.resolve().then(() => { input.innerText = ""; });
    input.innerText = "";
    return Promise.resolve();
  };
  const clearing = api.clearSavedDraft(capture);
  input.innerText = "A new draft";
  assert.equal(await clearing, true);
  assert.equal(input.innerText, "A new draft", "a delayed chat lookup cannot erase new text");
  root.WPP.chat.setInputText = original;
}
input.innerText = capture.text;
input.innerText += " changed";
assert.equal(await api.clearSavedDraft(capture), false);
input.innerText = capture.text;
current = { id: "456@g.us" };
assert.equal(await api.clearSavedDraft(capture), false);
current = { id: "123@c.us" };
input.isConnected = false;
assert.equal(await api.clearSavedDraft(capture), false);
assert.equal(await api.clearSavedDraft({ chat: capture.chat, input: null }), false);
input.isConnected = true;
root.__whatrustLocked = true;
assert.equal(await api.clearSavedDraft(capture), false, "a locked account cannot clear the composer");
root.__whatrustLocked = false;
assert.equal(await api.clearSavedDraft(capture, () => false), false, "a stale editor cannot clear the composer");

const image = new File([new Uint8Array(300000).fill(17)], "photo.png", { type: "image/png" });
const doc = new File(["original document"], "notes.txt", { type: "text/plain" });
assert(api.originalFiles([image, doc]));
assert(!api.originalFiles([{ name: "fake.png", size: 100, type: "image/png" }]));
assert.equal(await api.stageFiles([image, doc], ["Multiline 🙂\ncaption", "Second"]), "stage-1");
const begin = calls.find(c => c[0] === "schedule_stage_begin")[1];
assert.equal(begin.files[0].caption, "Multiline 🙂\ncaption");
assert.equal(begin.files[0].mode, "image");
assert.equal(begin.files[1].mode, "document");
const chunks = calls.filter(c => c[0] === "schedule_stage_chunk").map(c => c[1]);
assert.equal(chunks.length, 3);
assert.equal(chunks[0].offset, 0);
assert.equal(chunks[1].offset, 262144);
assert.equal(chunks[2].file_index, 1);
assert.equal(Buffer.from(chunks[0].data, "base64").length, 262144);
assert.equal(Buffer.from(chunks[2].data, "base64").toString(), "original document");
assert.equal(api.attachmentMime(new File(["png"], "photo.PNG")), "image/png");
assert.equal(api.attachmentMime(new File(["pdf"], "file.pdf", { type: "application/octet-stream" })), "application/pdf");
assert.equal(api.attachmentMime(new File(["x"], "file.constructor")), "application/octet-stream");
calls.length = 0;
await api.stageFiles([new File(["wav"], "voice-note.wav", {type: "audio/wav"})], ["unscheduled draft"], true);
const voiceMetadata = calls.find(c => c[0] === "schedule_stage_begin")[1].files[0];
assert.equal(voiceMetadata.mode, "voice");
assert.equal(voiceMetadata.mime, "audio/wav");
assert.equal(voiceMetadata.caption, "");

calls.length = 0;
root.__TAURI__.core.invoke = async (cmd, args) => { calls.push([cmd, args]); if (cmd === "schedule_stage_chunk") throw Error("disk full"); return "stage-failed"; };
await assert.rejects(api.stageFiles([image], [""]), /disk full/);
assert.equal(calls.at(-1)[0], "schedule_stage_discard");
assert.equal(calls.at(-1)[1].stage_id, "stage-failed");

calls.length = 0;
let releaseStage, editorCurrent = true;
root.__TAURI__.core.invoke = async (cmd, args) => {
  calls.push([cmd, args]);
  if (cmd === "schedule_stage_begin") return new Promise(resolve => { releaseStage = resolve; });
};
const interruptedBegin = api.stageFiles([image], [""], false, () => editorCurrent);
editorCurrent = false;
releaseStage("stage-cancelled");
await assert.rejects(interruptedBegin, /schedule_editor_closed/);
assert.deepEqual(calls.map(call => call[0]), ["schedule_stage_begin", "schedule_stage_discard"]);

calls.length = 0;
let releaseChunk;
editorCurrent = true;
root.__TAURI__.core.invoke = async (cmd, args) => {
  calls.push([cmd, args]);
  if (cmd === "schedule_stage_begin") return "stage-chunk-cancelled";
  if (cmd === "schedule_stage_chunk") return new Promise(resolve => { releaseChunk = resolve; });
};
const interruptedChunk = api.stageFiles([image], [""], false, () => editorCurrent);
while (!releaseChunk) await new Promise(resolve => setImmediate(resolve));
editorCurrent = false; releaseChunk();
await assert.rejects(interruptedChunk, /schedule_editor_closed/);
assert.deepEqual(calls.map(call => call[0]), ["schedule_stage_begin", "schedule_stage_chunk", "schedule_stage_discard"]);

let seq = 0;
const revoked = [];
const urls = { createObjectURL: () => "blob:local-" + (++seq), revokeObjectURL: url => revoked.push(url) };
const identities = api.captureObjectURLs(urls);
const url = urls.createObjectURL(image);
assert.equal(identities.get(url), image);
const unknown = urls.createObjectURL(new Blob(["not a File"]));
assert.equal(identities.get(unknown), undefined);
urls.revokeObjectURL(url);
assert.equal(identities.get(url), undefined);
assert.deepEqual(revoked, [url]);
for (let i = 0; i < 70; i++) urls.createObjectURL(image);
assert.equal(identities.size, 64);

// The supported native-preview fixture uses real local File identity and exact
// current blob URL, not an arbitrary remote URL or reconstructed download.
const previewCapture = { chat: { id: "123@c.us" }, files: [image], edited: false };
let previewSrc = "blob:verified", viewOff = true, editedDOM = false, transform = "none", duplicate = false;
const caption = { innerText: "Caption 🙂\nhttps://example.com" };
const once = { getAttribute: () => viewOff ? "view-once-off" : "view-once", closest: () => null };
const container = { getAttribute: () => "media-editor", querySelectorAll: () => duplicate ? [mediaNode, mediaNode] : [mediaNode], querySelector: selector => selector.includes("media-caption") ? caption : selector.startsWith("[data-icon") ? once : editedDOM ? {} : null };
const mediaNode = { getAttribute: () => previewSrc, parentElement: container };
root.getComputedStyle = () => ({ transform, clipPath: "none", filter: "none" });
const previewURLs = new Map([["blob:verified", image]]);
const verified = api.verifyNativePreview(previewCapture, container, previewURLs);
assert.equal(verified.files[0], image);
assert.equal(verified.text, caption.innerText);
previewSrc = "blob:unknown";
assert.equal(api.verifyNativePreview(previewCapture, container, previewURLs), null);
previewSrc = "blob:verified"; viewOff = false;
assert.equal(api.verifyNativePreview(previewCapture, container, previewURLs), null);
viewOff = true; editedDOM = true;
assert.equal(api.verifyNativePreview(previewCapture, container, previewURLs), null);
editedDOM = false; transform = "matrix(1,0,0,1,2,3)";
assert.equal(api.verifyNativePreview(previewCapture, container, previewURLs), null);
transform = "none"; duplicate = true;
assert.equal(api.verifyNativePreview(previewCapture, container, previewURLs), null);
duplicate = false; previewCapture.edited = true;
assert.equal(api.verifyNativePreview(previewCapture, container, previewURLs), null);

// Full script runs at document-start: identity interception is immediate, DOM
// observation and mounting wait for body without throwing or losing the hook.
const listeners = new Map(); let observed = 0;
const earlyDoc = { body: null, querySelector: () => null, querySelectorAll: () => [], addEventListener: (name, fn) => listeners.set(name, fn), hasFocus: () => false };
const initialCreate = () => "blob:early";
const earlyRoot = { location: { origin: "https://web.whatsapp.com" }, document: earlyDoc, File, URL: { createObjectURL: initialCreate }, addEventListener() {}, dispatchEvent(event) { assert.equal(event.type, "whatrust-schedule-ready"); }, Event, setTimeout, MutationObserver: class { observe(target) { assert.equal(target, earlyDoc.body); observed++; } }, __TAURI__: { core: { invoke: async () => ({ schedules: [], review: [], pending_accounts: [] }) } } };
earlyRoot.window = earlyRoot;
vm.runInNewContext(source, earlyRoot);
assert.notEqual(earlyRoot.URL.createObjectURL, initialCreate);
assert.equal(observed, 0);
assert.equal(typeof listeners.get("DOMContentLoaded"), "function");
earlyDoc.body = {};
listeners.get("DOMContentLoaded")();
assert.equal(observed, 1);

// WA can expose Send through a label or test ID before it has an active WPP model.
const visibleNode = { getClientRects: () => [{}] };
const inputBox = { ...visibleNode, closest: selector => selector.includes("footer,") ? composeFooter : null };
const send = { ...visibleNode, closest: selector => selector.startsWith("button") ? send : null };
const hiddenSend = { getClientRects: () => [], closest: selector => selector.startsWith("button") ? hiddenSend : null };
const wrap = { children: [send] };
const composeFooter = { children: [inputBox, wrap], contains: node => [send, hiddenSend].includes(node), querySelectorAll: selector => selector.includes("compose-btn-send") ? [hiddenSend, send] : [] };
send.parentElement = wrap;
wrap.parentElement = composeFooter;
const composeDoc = { querySelector: () => ({ querySelectorAll: () => [inputBox] }) };
const context = api.composerContext(composeDoc);
assert.equal(context.input, inputBox);
assert.equal(context.action, send, "the visible Send action wins");
assert.equal(api.actionSlot(send, composeFooter), wrap, "the clock sits outside a clipped native wrapper");

// The clock stays on document.body. Inserting it beside Send lets the link
// preview's footer reconcile throw and blank the conversation.
const composerBody = { children: [], appendChild(child) { child.parentNode = composerBody; this.children.push(child); } };
const placed = {
  ownerDocument: { body: composerBody, documentElement: { getAttribute: () => "ltr" } },
  parentNode: null, style: {}, offsetWidth: 44, offsetHeight: 36,
};
const anchor = { getBoundingClientRect: () => ({ left: 200, right: 240, top: 100, width: 40, height: 40 }) };
api.placeBeside(placed, anchor);
assert.equal(placed.parentNode, composerBody, "the clock is not a child of the composer");
assert.equal(placed.style.position, "fixed");
assert.equal(placed.style.left, "152px");
assert.equal(placed.style.top, "102px");
placed.ownerDocument.documentElement.getAttribute = () => "rtl";
api.placeBeside(placed, anchor);
assert.equal(placed.style.left, "244px");
anchor.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, width: 0, height: 0 });
api.placeBeside(placed, anchor);
assert.equal(placed.style.visibility, "hidden");
const infoHeading = { textContent: "Group info", closest: () => null, getClientRects: () => [1] };
const headingDoc = { querySelector: () => null, querySelectorAll: () => [infoHeading] };
assert.equal(api.openInfoDrawer(headingDoc), infoHeading, "an open info drawer hides the floating composer control");
infoHeading.textContent = "Contact info";
assert.equal(api.openInfoDrawer(headingDoc), infoHeading, "contact info also hides the composer control");
infoHeading.closest = () => ({});
assert.equal(api.openInfoDrawer(headingDoc), undefined, "a hidden drawer does not suppress the control");
const infoDrawer = { closest: () => null, getClientRects: () => [1], isConnected: true, matches: () => true };
assert.equal(api.openInfoDrawer({ querySelector: () => infoDrawer }), infoDrawer, "the native drawer can be found without scanning headings");
const memberList = { contains: () => false };
const memberChanges = [{ type: "childList", target: memberList }, { type: "attributes", target: memberList }];
assert.equal(api.drawerMayHaveClosed(infoDrawer, memberChanges), false, "virtualized member and avatar changes do not remount the composer control");
const wrapper = { contains: node => node === infoDrawer };
assert.equal(api.drawerMayHaveClosed(infoDrawer, [{ type: "attributes", target: wrapper }]), true, "hiding an ancestor can close the drawer");
assert.equal(api.drawerMayHaveClosed(infoDrawer, [{ type: "childList", target: wrapper, wrCatchUp: true }]), true, "the drawer can close while the page is hidden");
infoDrawer.isConnected = false;
assert.equal(api.drawerMayHaveClosed(infoDrawer, memberChanges), true, "removing the drawer restores composer updates");
const positionAnchor = {};
const scrollDocument = {};
assert.equal(api.scrollMovesAnchor({ contains: () => false }, positionAnchor, scrollDocument), false, "scrolling the group info drawer does not reposition the composer control");
assert.equal(api.scrollMovesAnchor({ contains: node => node === positionAnchor }, positionAnchor, scrollDocument), true, "scrolling an ancestor of the composer still repositions the control");
assert.equal(api.scrollMovesAnchor(scrollDocument, positionAnchor, scrollDocument), true, "document scrolling still repositions the control");

// Schedule page regression: readiness changes update existing controls, not rows.
let focused;
class ListNode {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.attrs = {}; this.style = {}; this.events = {}; this.textContent = ""; this.hidden = false;
    this.classList = {
      contains: name => String(this.className || "").split(/\s+/).includes(name),
      add: (...names) => { this.className = [...new Set([...String(this.className || "").split(/\s+/).filter(Boolean), ...names])].join(" "); },
      remove: (...names) => { this.className = String(this.className || "").split(/\s+/).filter(name => !names.includes(name)).join(" "); },
      toggle: (name, force) => { const on = force ?? !this.classList.contains(name); this.classList[on ? "add" : "remove"](name); return on; }
    };
  }
  get textContent() { return (this._text || "") + this.children.map(child => child.textContent).join(""); }
  set textContent(text) { this._text = String(text); for (const child of this.children || []) child.parentNode = null; this.children = []; }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  attachShadow() { this.shadowRoot = new ListNode("shadow"); this.shadowRoot.parentNode = this; return this.shadowRoot; }
  setAttribute(key, value) { this.attrs[key] = value; if (key === "id") this.id = String(value); if (key === "class") this.className = String(value); if (key === "hidden") this.hidden = true; }
  getAttribute(key) { return key === "class" ? this.className || null : key === "id" ? this.id || null : Object.hasOwn(this.attrs, key) ? String(this.attrs[key]) : null; }
  removeAttribute(key) { delete this.attrs[key]; if (key === "hidden") this.hidden = false; }
  addEventListener(name, handler) { this.events[name] = handler; }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null; }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    for (const child of children) this.appendChild(child);
  }
  get isConnected() { return this === listDoc.body || !!this.parentNode?.isConnected; }
  showModal() { this.open = true; }
  close() { this.open = false; this.events.close?.(); }
  focus() { focused = this; listDoc.activeElement = this; }
  matches(selector) {
    return selector.split(",").some(part => {
      part = part.trim();
      const tag = /^[\w-]+/.exec(part);
      if (tag && this.tagName !== tag[0]) return false;
      for (const [, id] of part.matchAll(/#([\w-]+)/g)) if (this.id !== id) return false;
      for (const [, name] of part.matchAll(/\.([\w-]+)/g)) if (!this.classList.contains(name)) return false;
      for (const [, key, , value] of part.matchAll(/\[([^=\]]+)(?:=(['"]?)([^'"\]]*)\2)?\]/g)) if (value === undefined ? this.getAttribute(key) === null : this.getAttribute(key) !== value) return false;
      return true;
    });
  }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  click() { return this.events.click?.({ target: this }); }
}
const listDoc = { body: new ListNode("body"), createElement: tag => new ListNode(tag), createElementNS: (_namespace, tag) => new ListNode(tag), querySelector: () => null, querySelectorAll: () => [], hasFocus: () => false, addEventListener() {} };
const missed = { occurrence_id: "voice", schedule_id: "v", chat_id: "123@c.us", chat_name: "Ada", state: "missed", due_ms: 1, attachments: [{ name: "voice.ogg", mode: "voice" }] };
const failed = { ...missed, occurrence_id: "failed", schedule_id: "f", state: "failed" };
const unrelated = { ...missed, occurrence_id: "other", schedule_id: "o", chat_id: "456@c.us" };
let liveState = { schedules: [], review: [missed, failed, unrelated], can_send: false, pending_accounts: [] };
let snapshotImpl = async () => liveState, decideImpl, decisions = [];
const listRoot = { location: { origin: "https://web.whatsapp.com" }, document: listDoc, __WR_LANG: "en", File, Event, URL: {}, addEventListener() {}, dispatchEvent() {}, setTimeout: () => 0, MutationObserver: class { observe() {} }, __TAURI__: { core: { invoke(cmd, args) {
  if (cmd === "schedule_snapshot") return snapshotImpl();
  assert.equal(cmd, "schedule_decide"); decisions.push(args); return decideImpl();
} } } };
listRoot.window = listRoot;
vm.runInNewContext(source.replace("  function openList(container, options, closePage, initialTab) {", "  root.__testOpenEditor = openEditor;\n  function openList(container, options, closePage, initialTab) {"), listRoot);
const settle = () => new Promise(resolve => setImmediate(resolve));
const leftColumn = listDoc.body.appendChild(new ListNode("div"));
const pageRequests = [];
let unmountPage;
function closePage() {
  unmountPage?.();
  unmountPage = undefined;
}
listRoot.__wrShowScheduledPage = options => {
  pageRequests.push(options);
  closePage();
  unmountPage = listRoot.__wrMountScheduledPage(leftColumn, options, closePage);
};
const currentPage = () => leftColumn.children[0]?.shadowRoot.querySelector("section.schedule-page");
const editorDialog = () => listDoc.body.children.find(node => node.id === "__whatrust_schedule")?.shadowRoot.querySelector("dialog");
listRoot.__whatrustScheduleOpen(true, { id: "123@c.us", name: "Ada" });
await settle();
let listPage = currentPage();
assert(listPage, "the chat-scoped scheduler mounts in the host column");
assert.equal(editorDialog(), undefined, "opening a list does not open a modal dialog");
assert.equal(pageRequests[0].chatOnly, true);
assert.equal(pageRequests[0].chat.id, "123@c.us");
assert.equal(pageRequests[0].missedOnly, false);
const rows = listPage.querySelectorAll("article");
assert.equal(rows.length, 2, "chat filter remains applied");
const sendNow = rows[0].querySelectorAll("button")[0], skip = rows[0].querySelectorAll("button")[1], retry = rows[1].querySelectorAll("button")[0];
assert.equal(sendNow.disabled, true); assert.equal(retry.disabled, true); assert.equal(skip.disabled, false);
assert(listPage.querySelectorAll("p").some(node => /Keep this WhatsApp account open/.test(node.textContent)));
skip.focus();
liveState = { ...liveState, can_send: true };
listRoot.__wrScheduleChanged(); await settle();
assert.equal(sendNow.disabled, false); assert.equal(retry.disabled, false);
assert.equal(focused, skip, "readiness updates preserve keyboard focus");
assert.equal(listPage.querySelectorAll("article")[0], rows[0], "readiness does not rebuild rows");
assert.equal(decisions.length, 0, "readiness never approves a send");

// Newer snapshot wins when readiness fetches complete out of order.
const pendingSnapshots = [];
snapshotImpl = () => new Promise(resolve => pendingSnapshots.push(resolve));
listRoot.__wrScheduleChanged(); listRoot.__wrScheduleChanged();
pendingSnapshots[1]({ ...liveState, can_send: true }); await settle();
pendingSnapshots[0]({ ...liveState, can_send: false }); await settle();
assert.equal(sendNow.disabled, false);
snapshotImpl = async () => liveState;

let rejectDecision;
decideImpl = () => new Promise((resolve, reject) => { rejectDecision = reject; });
const firstClick = sendNow.click(); const duplicateClick = sendNow.click();
assert.equal(decisions.length, 1, "duplicate clicks cannot submit twice");
listRoot.__wrScheduleChanged(); await settle();
assert.equal(sendNow.disabled, true, "refresh cannot unlock an in-flight action");
liveState = { ...liveState, can_send: false };
listRoot.__wrScheduleChanged(); await settle();
rejectDecision(Error("account_unavailable")); await firstClick; await duplicateClick;
assert.equal(sendNow.disabled, true, "failure respects latest unavailable readiness");
assert.equal(skip.disabled, false);
liveState = { ...liveState, can_send: true };
listRoot.__wrScheduleChanged(); await settle();

let finishDecision;
decideImpl = () => new Promise(resolve => { finishDecision = resolve; });
const staleClick = retry.click();
listRoot.__whatrustScheduleMissed(); await settle();
const newerPage = currentPage();
const retryWhilePending = newerPage.querySelectorAll("button").find(node => node.textContent === "Retry");
assert.equal(retryWhilePending.disabled, true, "reopening cannot duplicate a pending decision");
const pendingCount = decisions.length;
await retryWhilePending.click(); assert.equal(decisions.length, pendingCount);
finishDecision({}); await staleClick;
assert.equal(currentPage(), newerPage, "old decision response cannot replace the current page");
const beforeStale = decisions.length;
await sendNow.click();
assert.equal(decisions.length, beforeStale, "detached page action is ignored");
assert.equal(newerPage.querySelectorAll("article").length, 3, "the current page keeps its account-wide review scope");

// A review that changed to uncertain must never retain a live Retry action.
listRoot.__whatrustScheduleOpen(true, { id: "123@c.us", name: "Ada" }); await settle();
listPage = currentPage();
const staleRetry = listPage.querySelectorAll("article")[1].querySelectorAll("button")[0];
liveState = { ...liveState, review: [missed, { ...failed, state: "uncertain" }, unrelated] };
listRoot.__wrScheduleChanged(); await settle();
assert.equal(staleRetry.disabled, true);
assert(listPage.querySelectorAll("p").some(node => /pending send changed/.test(node.textContent)));
await staleRetry.click(); assert.equal(decisions.length, beforeStale);

// Page tabs separate future schedules from review work, including a recurring
// series that has both an upcoming send and a missed occurrence.
const upcoming = { id: "future", revision: 1, chat_id: "123@c.us", chat_name: "Ada", text: "Future message", attachments: [], next_due_ms: Date.UTC(2026, 11, 4, 15), local_at: "2026-12-04T08:00", time_zone: "America/Denver", successful_sends: 0 };
const recurringUpcoming = { ...upcoming, id: "v", text: "Next recurring send", repeat: { unit: "week", interval: 1, end_date: null, max_sends: null } };
const foreignUpcoming = { ...upcoming, id: "foreign", chat_id: "456@c.us", chat_name: "Another chat" };
const completed = { ...upcoming, id: "completed", next_due_ms: null };
const uncertain = { ...missed, occurrence_id: "uncertain", schedule_id: "u", state: "uncertain" };
liveState = { ...liveState, schedules: [upcoming, recurringUpcoming, foreignUpcoming, completed], review: [missed, failed, uncertain, unrelated] };
const pageTab = (page, name) => page.querySelector(`button[data-schedule-tab='${name}']`);
const pagePane = (page, name) => page.querySelector(`section[data-schedule-pane='${name}']`);
const tabCount = (page, name) => Number(pageTab(page, name).querySelector("span.schedule-count").textContent);
listRoot.__whatrustScheduleOpen(true, { id: "123@c.us", name: "Ada" }); await settle();
listPage = currentPage();
assert.equal(listPage.querySelector("dialog"), null, "the host page contains no modal dialog");
assert.equal(listPage.querySelectorAll("[role='tab']").length, 2);
const upcomingTab = pageTab(listPage, "upcoming"), attentionTab = pageTab(listPage, "attention");
const upcomingPane = pagePane(listPage, "upcoming"), attentionPane = pagePane(listPage, "attention");
assert.match(upcomingTab.textContent, /Upcoming/); assert.match(attentionTab.textContent, /Needs attention/);
assert.equal(tabCount(listPage, "upcoming"), 2, "completed and unrelated future schedules are excluded");
assert.equal(tabCount(listPage, "attention"), 3, "attention count includes matching missed, failed and uncertain items");
assert.equal(attentionTab.getAttribute("aria-selected"), "true", "matching review defaults to Needs attention");
assert.equal(upcomingTab.getAttribute("aria-selected"), "false");
assert.equal(attentionPane.hidden, false); assert.equal(upcomingPane.hidden, true);
assert.equal(attentionPane.getAttribute("role"), "tabpanel"); assert.equal(upcomingPane.getAttribute("role"), "tabpanel");
assert.equal(attentionPane.getAttribute("aria-labelledby"), attentionTab.id);
assert.equal(upcomingPane.getAttribute("aria-labelledby"), upcomingTab.id);
assert.equal(attentionPane.querySelectorAll("article").length, 3);
assert.equal(upcomingPane.querySelectorAll("article").length, 2);
assert(attentionPane.textContent.includes("Voice note"), "saved voice note remains identifiable in review");
for (const label of ["Missed", "Incomplete", "Check delivery"]) assert(attentionPane.textContent.includes(label), `attention explicitly labels ${label}`);
assert(!upcomingPane.textContent.includes("Send now"), "future schedules never inherit missed-send actions");
assert(!attentionPane.textContent.includes("Cancel schedule"), "review rows remain independent from schedule management");
const uncertainRow = attentionPane.querySelectorAll("article").find(row => row.textContent.includes("Check delivery"));
assert.equal(uncertainRow.querySelectorAll("button").length, 1, "uncertain review offers only Skip until lookups run out");
assert.equal(uncertainRow.querySelector("button").textContent, "Skip");

const savedAttentionRow = attentionPane.querySelector("article"), savedUpcomingRow = upcomingPane.querySelector("article");
await upcomingTab.click();
assert.equal(upcomingTab.getAttribute("aria-selected"), "true");
assert.equal(upcomingPane.hidden, false); assert.equal(attentionPane.hidden, true);
assert.equal(savedAttentionRow.isConnected, true); assert.equal(savedUpcomingRow.isConnected, true);
assert.equal(upcomingPane.querySelector("article"), savedUpcomingRow, "tab changes preserve existing upcoming nodes");
assert.equal(attentionPane.querySelector("article"), savedAttentionRow, "tab changes preserve review nodes");
upcomingTab.focus();
liveState = { ...liveState, can_send: false };
listRoot.__wrScheduleChanged(); await settle();
assert.equal(focused, upcomingTab, "readiness refresh preserves selected-tab keyboard focus");
assert.equal(upcomingTab.getAttribute("aria-selected"), "true", "readiness refresh preserves explicit tab choice");
await attentionTab.click();
assert.equal(attentionPane.hidden, false);
assert.equal(attentionPane.querySelector("article"), savedAttentionRow);
const keyTab = (tab, key) => { let prevented = false; tab.events.keydown({ key, preventDefault() { prevented = true; } }); assert.equal(prevented, true); };
keyTab(attentionTab, "Home");
assert.equal(focused, upcomingTab); assert.equal(upcomingTab.tabIndex, 0); assert.equal(attentionTab.tabIndex, -1);
keyTab(upcomingTab, "ArrowRight");
assert.equal(focused, attentionTab); assert.equal(attentionPane.hidden, false);
keyTab(attentionTab, "ArrowLeft");
assert.equal(focused, upcomingTab); assert.equal(upcomingPane.hidden, false);
keyTab(upcomingTab, "End");
assert.equal(focused, attentionTab); assert.equal(attentionTab.getAttribute("aria-selected"), "true");
assert.equal(decisions.length, beforeStale, "tab navigation never approves a send");

// Once the automatic lookups are exhausted, an uncertain send offers Retry
// with a warning that the message may already have arrived.
const exhausted = { ...uncertain, occurrence_id: "exhausted", checks: 4 };
liveState = { ...liveState, can_send: true, review: [missed, failed, exhausted, unrelated] };
listRoot.__whatrustScheduleMissed(); await settle();
listPage = currentPage();
const exhaustedRow = pagePane(listPage, "attention").querySelectorAll("article").find(row => row.textContent.includes("Check delivery"));
assert.equal(exhaustedRow.querySelectorAll("button").length, 2, "an exhausted uncertain review offers Retry and Skip");
assert.equal(exhaustedRow.querySelectorAll("button")[0].textContent, "Retry");
assert.match(exhaustedRow.textContent, /may already have been delivered/, "the retry warns about a possible duplicate");

listRoot.__whatrustScheduleMissed(); await settle();
listPage = currentPage();
assert.equal(pageRequests.at(-1).chatOnly, false, "missed sends open account-wide");
assert.equal(pageRequests.at(-1).missedOnly, true, "missed sends request the attention tab");
assert.equal(pageTab(listPage, "attention").getAttribute("aria-selected"), "true", "missed prompt selects attention");
assert.equal(tabCount(listPage, "upcoming"), 3, "account-wide view includes future items from other chats");
assert.equal(tabCount(listPage, "attention"), 4);
await pageTab(listPage, "upcoming").click();
assert.equal(pagePane(listPage, "upcoming").hidden, false, "explicit review entry still permits Upcoming navigation");

liveState = { ...liveState, review: [unrelated] };
listRoot.__whatrustScheduleOpen(true, { id: "123@c.us", name: "Ada" }); await settle();
listPage = currentPage();
assert.equal(pageTab(listPage, "upcoming").getAttribute("aria-selected"), "true", "unrelated review does not select attention in this chat");
assert.equal(tabCount(listPage, "attention"), 0);
assert.equal(tabCount(listPage, "upcoming"), 2);
assert.equal(pagePane(listPage, "attention").querySelectorAll("article").length, 0);

listRoot.__whatrustScheduleOpen(false); await settle();
listPage = currentPage();
assert.equal(pageRequests.at(-1).chatOnly, false);
assert.equal(pageRequests.at(-1).chat, null);
assert.equal(pageRequests.at(-1).missedOnly, false);
assert.equal(tabCount(listPage, "upcoming"), 3, "the general entry includes upcoming schedules in every chat");
assert.equal(tabCount(listPage, "attention"), 1, "the general entry includes review from other chats");

await pageTab(listPage, "upcoming").click();
const edit = pagePane(listPage, "upcoming").querySelector("article").querySelector("button");
edit.focus();
await edit.click();
assert.equal(editorDialog()?.open, true, "editing a schedule still opens the modal editor");
assert.equal(currentPage(), listPage, "the schedule page stays mounted behind the editor");
editorDialog().close();
assert.equal(currentPage(), listPage, "closing the editor returns to the same schedule page");
assert.equal(focused, edit, "closing the editor restores focus to the schedule action");

let recording = false, recorderDisposed = 0;
listRoot.__wrCreateScheduleRecorder = () => ({
  button: new ListNode("button"),
  busy: () => recording,
  setDisabled() {},
  dispose() { recording = false; recorderDisposed++; }
});
await edit.click();
const lockDialog = editorDialog();
assert.equal(lockDialog.open, true);
recording = true;
listRoot.__wrScheduleChanged();
assert.equal(recording, true, "an ordinary schedule refresh keeps recording");
listRoot.__whatrustLocked = true;
listRoot.__wrScheduleChanged();
assert.equal(recording, false, "locking immediately disposes the active microphone recording");
assert.equal(recorderDisposed, 1);
assert.equal(editorDialog(), undefined, "locking closes the editor and clears its sensitive contents");
listRoot.__whatrustLocked = false;
listRoot.__wrScheduleChanged();
delete listRoot.__wrCreateScheduleRecorder;
listRoot.__whatrustScheduleOpen(false); await settle();
listPage = currentPage();
const stagingEdit = pagePane(listPage, "upcoming").querySelector("article").querySelector("button");

let finishStage;
const editorCalls = [];
listRoot.__TAURI__.core.invoke = (cmd, args) => {
  editorCalls.push([cmd, args]);
  if (cmd === "schedule_snapshot") return Promise.resolve(liveState);
  if (cmd === "schedule_stage_begin") return new Promise(resolve => { finishStage = resolve; });
  return Promise.resolve();
};
await stagingEdit.click();
const stagingDialog = editorDialog();
const picker = stagingDialog.querySelectorAll("input").find(node => node.type === "file");
picker.files = [doc]; picker.onchange();
const saving = stagingDialog.querySelector("form").events.submit({ preventDefault() {} });
assert.equal(typeof finishStage, "function");
stagingDialog.close();
finishStage("closed-editor-stage");
await saving;
assert.equal(editorCalls.some(call => call[0] === "schedule_save"), false, "closing the editor during staging cannot save a schedule");
assert(editorCalls.some(call => call[0] === "schedule_stage_discard" && call[1].stage_id === "closed-editor-stage"), "the abandoned upload is discarded");

let finishSave, identity = "account-a", cleared = 0;
listRoot.__wrMediaAccountIdentity = () => identity;
listRoot.WPP = { chat: { getActiveChat: () => ({ id: "123@c.us", name: "Ada" }), setInputText: async () => { cleared++; } } };
listRoot.__TAURI__.core.invoke = cmd => {
  if (cmd === "schedule_save") return new Promise(resolve => { finishSave = resolve; });
  if (cmd === "schedule_snapshot") return Promise.resolve(liveState);
  return Promise.resolve();
};
const originalDraft = { innerText: "Original draft", isConnected: true };
for (const change of [() => editorDialog().close(), () => { identity = "account-b"; }]) {
  identity = "account-a";
  listRoot.__testOpenEditor(null, { chat: { id: "123@c.us", name: "Ada" }, input: originalDraft, text: originalDraft.innerText, files: [], captions: [] });
  const dialog = editorDialog();
  const pendingSave = dialog.querySelector("form").events.submit({ preventDefault() {} });
  assert.equal(typeof finishSave, "function");
  change();
  finishSave();
  await pendingSave;
  assert.equal(cleared, 0, "a completed save does not clear a draft after its editor or account changed");
  finishSave = null;
}
identity = "account-a";
listRoot.__testOpenEditor(null, { chat: { id: "123@c.us", name: "Ada" }, input: originalDraft, text: originalDraft.innerText, files: [], captions: [] });
const currentSave = editorDialog().querySelector("form").events.submit({ preventDefault() {} });
finishSave();
await currentSave;
assert.equal(cleared, 1, "a successful save still clears its unchanged source draft");

// Scheduling from a message keeps the explicit link in the saved payload.
{
  const saved = [];
  listRoot.__TAURI__.core.invoke = async (cmd, args) => {
    if (cmd === "schedule_save") saved.push(args.input);
    if (cmd === "schedule_snapshot") return liveState;
    return {};
  };
  const linked = { msg_id: "false_123@c.us_ABCDEF1234567890", msg_token: "ABCDEF1234567890", chat_id: "123@c.us", chat_name: "Ada", snippet: "Please send it" };
  const alias = { ...linked, chat_id: "123@s.whatsapp.net" };
  listRoot.__wrScheduleAddressMessage(alias);
  assert.equal(editorDialog()?.open, true, "alternate direct-chat domains open the editor");
  editorDialog().close();
  listRoot.__wrScheduleAddressMessage(linked);
  let dialog = editorDialog();
  assert.match(dialog.textContent, /Please send it/);
  dialog.querySelector("textarea").value = "I will send it";
  await dialog.querySelector("form").events.submit({ preventDefault() {} });
  assert.equal(saved[0].addressed_message.msg_id, linked.msg_id);
  listRoot.__wrScheduleAddressMessage(linked);
  dialog = editorDialog();
  await dialog.querySelectorAll("button").find(node => /Remove link/.test(node.textContent)).click();
  dialog.querySelector("textarea").value = "Independent message";
  await dialog.querySelector("form").events.submit({ preventDefault() {} });
  assert.equal(saved[1].addressed_message, null);
}

let recordOptions;
listRoot.__wrCreateScheduleRecorder = options => {
  recordOptions = options;
  return { button: new ListNode("button"), busy: () => false, setDisabled() {}, dispose() {} };
};
let voiceSaveCalls = 0;
listRoot.__TAURI__.core.invoke = async cmd => {
  if (cmd === "schedule_save" || cmd === "schedule_stage_begin") voiceSaveCalls++;
  return {};
};
listRoot.__testOpenEditor(null, { chat: { id: "123@c.us", name: "Ada" }, input: originalDraft, text: originalDraft.innerText, files: [], captions: [] });
identity = "account-b";
recordOptions.onChange({ name: "voice-note.wav", size: 100 });
assert.equal(editorDialog().querySelector(".schedule-attachments").hidden, true, "a recording completed for a stale account is ignored");
identity = "account-a";
recordOptions.onChange({ name: "voice-note.wav", size: 100 });
const voiceDialog = editorDialog(), voiceText = voiceDialog.querySelector("textarea");
assert.equal(voiceText.parentNode.hidden, false, "the editor does not hide text that would be discarded");
await voiceDialog.querySelector("form").events.submit({ preventDefault() {} });
assert.equal(voiceSaveCalls, 0, "text and voice cannot be scheduled together silently");
assert.match(voiceDialog.textContent, /Remove the text to schedule the voice note/);
assert.equal(voiceText.value, originalDraft.innerText, "the user's editor text is preserved");
voiceDialog.close();
delete listRoot.__wrCreateScheduleRecorder;
listRoot.__TAURI__.core.invoke = (cmd, args) => {
  if (cmd === "schedule_snapshot") return snapshotImpl();
  assert.equal(cmd, "schedule_decide"); decisions.push(args); return decideImpl();
};

let completeRefresh;
snapshotImpl = () => new Promise(resolve => { completeRefresh = resolve; });
listRoot.__wrScheduleChanged();
const close = listPage.querySelector("button[aria-label='Close']");
await close.click();
assert.equal(leftColumn.children.length, 0, "closing the page removes its mounted content");
assert.equal(listPage.isConnected, false);
completeRefresh(liveState); await settle();
assert.equal(currentPage(), undefined, "a late refresh cannot reopen the closed page");

snapshotImpl = async () => liveState;
identity = "account-a";
listRoot.__wrScheduleIdentity = () => identity;
listRoot.WPP.conn = {};
for (const change of [() => { identity = "account-b"; }, () => { listRoot.WPP = { ...listRoot.WPP }; }, () => { listRoot.WPP.conn = {}; }]) {
  identity = "account-a";
  listRoot.__whatrustScheduleOpen(true, { id: "123@c.us", name: "Ada" }); await settle();
  const stalePage = currentPage();
  const staleAdd = stalePage.querySelector("button[aria-label='Schedule a message']");
  const staleEdit = pagePane(stalePage, "upcoming").querySelector("article").querySelector("button");
  change();
  await staleAdd.click(); await staleEdit.click();
  assert.equal(editorDialog(), undefined, "an old chat page cannot open an editor for a replacement login or connection");
  listRoot.__wrScheduleChanged(); await settle();
  assert.equal(currentPage(), undefined, "refresh closes a page belonging to the previous connection");
}
let disposedOnSwitch = 0;
listRoot.__wrCreateScheduleRecorder = () => ({
  button: new ListNode("button"), busy: () => false, setDisabled() {}, dispose() { disposedOnSwitch++; }
});
identity = "account-a";
listRoot.__testOpenEditor(null, { chat: { id: "123@c.us", name: "Ada" }, text: "", files: [], captions: [] });
identity = "account-b";
listRoot.__wrScheduleScopeChanged();
assert.equal(editorDialog(), undefined, "a login change closes the old editor immediately");
assert.equal(disposedOnSwitch, 1, "a login change disposes the editor's recorder");
delete listRoot.__wrCreateScheduleRecorder;
identity = "";
snapshotImpl = async () => ({ schedules: [], review: [], pending_accounts: [], can_send: false });
listRoot.__whatrustScheduleOpen(true, { id: "123@c.us", name: "Ada" }); await settle();
const signedOutPage = currentPage();
assert(signedOutPage.textContent.includes("Open and connect this WhatsApp account"), "a signed-out page explains why scheduling is unavailable");
await signedOutPage.querySelector("button[aria-label='Schedule a message']").click();
assert.equal(editorDialog(), undefined, "a signed-out page cannot open a message editor");
closePage();
console.log("schedule-ui: passed chat, draft, recurrence, review, original-file identity and staged transfer tests");
