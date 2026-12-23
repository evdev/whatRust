// Run: node src-tauri/resources/todo.test.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "todo.js"), "utf8");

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
    this.parentNode = null;
    this.textContent = "";
    this.id = "";
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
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
  get parentElement() { return this.parentNode; }
}

function box(width, height, left, top) {
  left = left || 0;
  top = top || 0;
  return { width, height, left: left, top: top, right: left + width, bottom: top + height };
}

globalThis.window = globalThis;
globalThis.location = { origin: "https://web.whatsapp.com" };
globalThis.__WHATRUST_TEST = true;
globalThis.__WR_LANG = "en";
globalThis.document = { getElementById: () => null, body: null };
eval(source);
const api = globalThis.__whatrustTodoApi;
const repeatUndo = api.draftFrom({ title: "Call", repeat: "daily", remind_at: 123, repeat_clock_ms: 0 });
assert(repeatUndo.repeat_clock_ms === 0, "undo preserves a recurring reminder's midnight clock time");
const doneUndo = api.draftFrom({ id: "todo-1-1", title: "Call", done: true, completed_at: 9, snooze_until: 8, created_at: 7, fired: true });
assert(JSON.stringify(doneUndo.restore) === JSON.stringify({ id: "todo-1-1", created_at: 7, done: true, fired: true, completed_at: 9, snooze_until: 8 }), "undo restores a deleted item's state");
const broadcast = api.indexMessages([{ id: "a", message: { msg_token: "SAMETOKEN", chat_id: "1@c.us" } }]);
assert(api.lookupMapped(broadcast.open, { msg_token: "SAMETOKEN", chat_id: "2@c.us" }) === null, "a token in another chat is another message");
assert(api.lookupMapped(broadcast.open, { msg_token: "SAMETOKEN", chat_id: "1@c.us" }).id === "a", "the same chat still matches");

// Exercise the real rail mount with a small DOM, including late schedule-ui
// initialization. Only startup is skipped; placement and click handlers run.
class RailEl extends El {
  constructor(tag) {
    super(tag);
    this.style = { setProperty(key, value) { this[key] = value; }, removeProperty(key) { delete this[key]; } };
    this.dataset = {};
    this.listeners = {};
    this.classList = { toggle: (name, on) => {
      const names = new Set((this.className || "").split(/\s+/).filter(Boolean));
      if (on) names.add(name);
      else names.delete(name);
      this.className = [...names].join(" ");
    } };
  }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  attachShadow() {
    this.shadowRoot = new RailEl("shadow");
    this.shadowRoot.parentNode = this;
    return this.shadowRoot;
  }
  append(...children) { children.forEach((child) => this.appendChild(child)); }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...children);
  }
  insertBefore(child, next) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = next ? this.children.indexOf(next) : -1;
    child.parentNode = this;
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    return child;
  }
  contains(child) { return child === this || this.children.some((node) => node.contains(child)); }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] || null; }
  get nextElementSibling() { return this.nextSibling; }
  get isConnected() { return this === railRoot || !!this.parentNode?.isConnected; }
  getAttribute(key) { return super.getAttribute(key) ?? (key.startsWith("data-") ? this.dataset[key.slice(5)] ?? null : null); }
  matches(selector) {
    if (selector.startsWith(".")) return (this.className || "").split(/\s+/).includes(selector.slice(1));
    const [tag, attr] = selector.split("[");
    if (tag && tag !== this.tagName) return false;
    if (!attr) return true;
    const [key, expected] = attr.slice(0, -1).split("=");
    const value = this.getAttribute(key);
    return expected === undefined ? value != null : value === expected;
  }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
const railRoot = new RailEl("html");
const railBody = new RailEl("body");
railRoot.appendChild(railBody);
const railDoc = {
  documentElement: railRoot, body: railBody,
  createElement: (tag) => new RailEl(tag),
  createTextNode: (value) => Object.assign(new RailEl("#text"), { textContent: value }),
  getElementById(id) {
    let found = null;
    function visit(node) { if (node.id === id) found = node; node.children.forEach(visit); }
    visit(railRoot);
    return found;
  },
  querySelectorAll: () => [], querySelector: () => null, addEventListener() {},
};
const railTimers = [];
const railEvents = {};
const railContext = {
  location: { origin: "https://web.whatsapp.com" }, document: railDoc,
  __WR_LANG: "en", setTimeout: (fn) => { railTimers.push(fn); return railTimers.length; },
  clearTimeout() {}, addEventListener(name, handler) { railEvents[name] = handler; },
  setInterval() {}, getComputedStyle: () => ({ flexDirection: "column", backgroundColor: "white" }),
};
railContext.window = railContext;
runInNewContext(source.replace(/  if \(document\.readyState === "loading"\) document\.addEventListener\("DOMContentLoaded", arm\);\r?\n  else arm\(\);/,
  '  root.railTest = { mountRail: mountRail, sync: syncScheduleAvailability, paint: paintBadge, fit: fitRailButtons, schedule: schedule };'), railContext);
const mountTestRail = () => railContext.railTest.mountRail();
const compactStack = new RailEl("div");
const fiveControls = Array.from({ length: 5 }, () => new RailEl("button"));
railContext.railTest.fit(compactStack, fiveControls, 100, 36);
const fiveSize = parseFloat(fiveControls[0].style.height);
assert(fiveSize < 36 && fiveControls.every(button => parseFloat(button.style.height) === fiveSize)
  && fiveSize * 5 + parseFloat(compactStack.style.gap) * 4 <= 100,
  "the switcher and four shortcuts fit together in a short rail");
railContext.railTest.fit(compactStack, fiveControls, 500, 36);
assert(fiveControls.every(button => parseFloat(button.style.height) === 36),
  "all five controls return to normal size when space returns");
const accountAnchor = new RailEl("button");
accountAnchor.id = "__whatrust_accounts";
accountAnchor.getBoundingClientRect = () => box(36, 36, 14, 330);
railBody.appendChild(accountAnchor);
const chatColumn = new RailEl("div");
chatColumn.id = "side";
chatColumn.getBoundingClientRect = () => box(400, 700, 70, 0);
railBody.appendChild(chatColumn);
mountTestRail();
assert(!railDoc.getElementById("__whatrust_todo_scheduled"), "an unavailable scheduler leaves To-Do and Replies usable");
const scheduledCalls = [];
let scheduledCleanups = 0;
railContext.__wrMountScheduledPage = (container, options, close) => {
  const page = container.appendChild(new RailEl("section"));
  scheduledCalls.push({ container, options, close });
  return () => { scheduledCleanups++; page.parentNode.removeChild(page); };
};
railEvents["whatrust-schedule-ready"]();
assert(railTimers.length === 1, "late schedule-ui initialization schedules a rail refresh without a DOM mutation");
railTimers.shift()();
const scheduledTab = railDoc.getElementById("__whatrust_todo_scheduled");
const todoTab = railDoc.getElementById("__whatrust_todo_tab");
const replyTab = railDoc.getElementById("__whatrust_todo_replies");
const railStack = accountAnchor.parentNode;
assert(railStack.children.map((node) => node.id).join() === "__whatrust_accounts,__whatrust_todo_tab,__whatrust_todo_replies,__whatrust_todo_scheduled", "Scheduled messages follows Replies in the same vertical stack");
assert(scheduledTab.getAttribute("aria-label") === "Scheduled messages" && scheduledTab.type === "button", "Scheduled messages has an accessible English button label");
scheduledTab.getBoundingClientRect = () => box(36, 36, 12, 400);
scheduledTab.listeners.mouseenter();
const scheduleTooltip = railDoc.getElementById("__whatrust_rail_tooltip");
assert(scheduleTooltip?.textContent === "Scheduled messages" && scheduleTooltip.style.display === "block"
  && scheduledTab.getAttribute("aria-describedby") === scheduleTooltip.id, "hovering Scheduled messages shows its tooltip");
scheduledTab.listeners.mouseleave();
assert(scheduleTooltip.style.display === "none" && !scheduledTab.getAttribute("aria-describedby"), "leaving the button hides its tooltip");
scheduledTab.listeners.focus();
assert(scheduleTooltip.style.display === "block", "keyboard focus shows the Scheduled messages tooltip");
scheduledTab.listeners.blur();
assert(scheduleTooltip.style.display === "none", "leaving keyboard focus hides the tooltip");
let scheduleClickStopped = false;
const clickRail = (tab) => tab.listeners.click({ preventDefault() {}, stopPropagation() { scheduleClickStopped = true; } });
clickRail(scheduledTab);
const leftHost = railDoc.getElementById("__whatrust_todo");
const taskPage = leftHost.shadowRoot.querySelector(".wrap");
const scheduledSlot = leftHost.shadowRoot.querySelector(".schedule-slot");
assert(scheduleClickStopped && scheduledCalls.length === 1 && scheduledCalls[0].container === scheduledSlot, "the rail entry mounts Scheduled messages inside the existing left-column host");
assert(leftHost.style.display === "block" && leftHost.style.left === "70px" && leftHost.style.width === "400px" && leftHost.style.height === "700px", "the host follows the chat-list column bounds");
assert(scheduledCalls[0].options.chatOnly === false && scheduledCalls[0].options.chat === null && scheduledCalls[0].options.missedOnly === false, "the rail entry requests the account-wide schedule view");
assert(scheduledTab.getAttribute("aria-pressed") === "true" && taskPage.hidden && !scheduledSlot.hidden, "Scheduled messages has the active tab treatment and owns the left column");
clickRail(replyTab);
assert(leftHost === railDoc.getElementById("__whatrust_todo") && !taskPage.hidden && scheduledSlot.hidden && scheduledCleanups === 1, "Replies uses the same host and unmounts Scheduled messages");
assert(replyTab.getAttribute("aria-pressed") === "true" && scheduledTab.getAttribute("aria-pressed") === "false", "switching to Replies updates both rail buttons");
clickRail(scheduledTab);
clickRail(todoTab);
assert(todoTab.getAttribute("aria-pressed") === "true" && scheduledSlot.hidden && scheduledCleanups === 2, "To-Do also unmounts Scheduled messages when selected");
clickRail(scheduledTab);
clickRail(scheduledTab);
assert(leftHost.style.display === "none" && scheduledTab.getAttribute("aria-pressed") === "false" && scheduledCleanups === 3, "a second click on Scheduled messages closes the page");
const reviewOptions = { chatOnly: true, chat: { id: "123@c.us", name: "Ada" }, missedOnly: true };
railContext.__wrShowScheduledPage(reviewOptions);
assert(scheduledCalls.at(-1).options === reviewOptions && scheduledTab.getAttribute("aria-pressed") === "true", "a programmatic schedule request selects the rail tab and forwards the requested view");
scheduledCalls.at(-1).close();
assert(leftHost.style.display === "none" && scheduledCleanups === 4, "the schedule page can close its own host");
mountTestRail();
assert(railStack.children.length === 4, "remounting keeps a single Scheduled messages entry");
railContext.__WR_LANG = "pt";
railContext.railTest.paint();
assert(scheduledTab.getAttribute("aria-label") === "Mensagens agendadas", "the Scheduled messages label follows Portuguese localization");
scheduledTab.listeners.mouseenter();
assert(scheduleTooltip.textContent === "Mensagens agendadas", "the tooltip follows Portuguese localization");
scheduledTab.listeners.mouseleave();
railStack.parentNode.removeChild(railStack);
for (let attempt = 0; attempt < 10; attempt++) mountTestRail();
const scheduledFallback = railDoc.getElementById("__whatrust_todo_schedule_fallback");
assert(scheduledFallback.style.display === "inline-flex" && scheduledFallback.textContent === "Mensagens agendadas", "a missing rail exposes the localized scheduled-list fallback");
assert(railDoc.getElementById("__whatrust_todo_fallback").style.bottom === "100px" && scheduledFallback.style.cssText.includes("bottom:12px"), "the fallback puts To-Do above Replies and Scheduled messages below Replies");
clickRail(scheduledFallback);
assert(scheduledCalls.length === 5 && scheduledCalls.at(-1).container === scheduledSlot && scheduledCalls.at(-1).options.chatOnly === false, "the fallback opens the same account-wide schedule page");
railBody.appendChild(railStack);
mountTestRail();
assert(scheduledFallback.style.display === "none" && railStack.children.length === 4, "a recovered rail hides the fallback and restores the entry after Replies");

// A menu that never closes must not leave the fallback labels on screen.
const RealDate = Date;
let railNow = RealDate.now();
railContext.Date = class extends RealDate { static now() { return railNow; } };
const railLog = [];
railContext.__TAURI__ = { core: { invoke: (cmd, args) => { if (cmd === "dlog") railLog.push(args.msg); return Promise.resolve(); } } };
railStack.parentNode.removeChild(railStack);
for (let attempt = 0; attempt < 10; attempt++) mountTestRail();
assert(scheduledFallback.style.display === "inline-flex", "the fallback is on screen before the switcher arrives");
railContext.__whatrustPageBusy = () => true;
railContext.__whatrustPageBusyReason = () => "menu div role=menu";
railTimers.length = 0;
railContext.railTest.schedule();
railBody.appendChild(railStack);
const tick = (ms) => { railNow += ms; railTimers.shift()(); };
tick(200);
assert(scheduledFallback.style.display === "inline-flex", "an open menu can still delay the rail for a moment");
for (let step = 0; step < 11; step++) tick(200);
assert(scheduledFallback.style.display === "none" && railStack.children.length === 4, "a page that stays busy still gets its rail back");
const mountedChildren = railStack.children.slice();
for (let step = 0; step < 200; step++) tick(200);
assert(railStack.children.every((node, i) => node === mountedChildren[i]), "a mounted rail is left alone while the page is busy");
assert(railLog.filter((line) => line === "todo: page work blocked by menu div role=menu").length === 1, "a long block is logged once with its cause");
delete railContext.__whatrustPageBusy;
delete railContext.__whatrustPageBusyReason;
delete railContext.__TAURI__;
railContext.Date = RealDate;
railTimers.length = 0;

delete railContext.__wrMountScheduledPage;
mountTestRail();
assert(!railDoc.getElementById("__whatrust_todo_scheduled") && scheduledFallback.style.display === "none", "removing scheduler availability removes its controls without changing the existing rail entries");
assert(leftHost.style.display === "none" && scheduledCleanups === 5, "scheduler unavailability unmounts the active page");
clickRail(scheduledTab);
assert(scheduledCalls.length === 5 && railStack.children.length === 3, "a stale schedule click safely tolerates an unavailable API");
railStack.parentNode.removeChild(railStack);
for (let attempt = 0; attempt < 10; attempt++) mountTestRail();
assert(railDoc.getElementById("__whatrust_todo_fallback").style.bottom === "12px", "without the scheduler the To-Do fallback returns to its original position");

const nativeRail = new RailEl("header");
nativeRail.getBoundingClientRect = () => box(64, 600);
const nativeUpper = new RailEl("div");
const museWrap = new RailEl("div");
const nativeButton = (label, top) => {
  const button = new RailEl("button");
  button.setAttribute("aria-label", label);
  button.getBoundingClientRect = () => box(40, 40, 12, top);
  return button;
};
const muse = nativeButton("Muse", 210);
const media = nativeButton("Media", 504);
museWrap.append(muse);
nativeUpper.append(nativeButton("Chats", 12), nativeButton("Status", 98), nativeButton("Communities", 146), museWrap);
nativeRail.append(nativeUpper, media, nativeButton("You", 552));
railBody.appendChild(nativeRail);
const originalCreate = railDoc.createElement;
railDoc.createElement = (tag) => {
  const node = originalCreate(tag);
  node.getBoundingClientRect = () => node.getAttribute("data-wr-todo-stack") === "native"
    ? box(64, 180, 0, 250 + (parseInt(node.style.marginTop, 10) || 0)) : null;
  return node;
};
railContext.__wrAttention = { badge: () => ({ count: 0, overdue: false }) };
railContext.__wrMountScheduledPage = () => {};
mountTestRail();
const nativeStack = museWrap.nextElementSibling;
assert(muse.parentNode === museWrap && museWrap.parentNode === nativeUpper && media.parentNode === nativeRail,
  "navigation mount leaves Muse and the other WhatsApp buttons in their native wrappers");
assert(nativeStack?.children.map(node => node.id).join() === "__whatrust_todo_tab,__whatrust_todo_replies,__whatrust_attention_tab,__whatrust_todo_scheduled",
  "all four whatRust shortcuts have their own group below the native controls");
assert(parseFloat(nativeStack?.style.top) > 12 && nativeStack.children.every(node => parseFloat(node.style.height) === 40),
  "the shortcut group clears Muse and keeps its normal size when space permits");
media.getBoundingClientRect = () => box(40, 40, 12, 350);
mountTestRail();
const compactHeight = parseFloat(nativeStack.children[0].style.height);
const compactGap = parseFloat(nativeStack.style.gap);
assert(compactHeight < 40 && compactHeight * 4 + compactGap * 3 <= 82,
  "all four shortcuts shrink into the space between Muse and Media");
media.getBoundingClientRect = () => box(40, 40, 12, 504);
mountTestRail();
assert(nativeStack.children.every(node => parseFloat(node.style.height) === 40),
  "shortcuts return to normal size after the rail grows");
const previousTop = nativeStack.style.top;
mountTestRail();
assert(museWrap.nextElementSibling === nativeStack && nativeStack.style.top === previousTop,
  "remounting keeps the same group and clearance");

const star = { item_ids: ["a", "b"], state: "pending" };
const openStars = [{ id: "a", done: false }, { id: "b", done: false }];
assert(api.starAction(star, openStars) === "inspect", "new tracked messages check for a personal star");
star.state = "adding";
assert(api.starAction(star, openStars) === "add", "interrupted additions resume");
star.state = "owned";
assert(api.starAction(star, [{ id: "a", done: true }, { id: "b", done: false }]) === "", "a shared star stays while another item is open");
assert(api.starAction(star, [{ id: "a", done: true }, { id: "b", done: true }]) === "remove", "the app removes its star after the last item closes");
assert(api.starAction(star, []) === "remove", "deleted items still get cleanup");
star.state = "existing";
assert(api.starAction(star, [{ id: "a", done: true }]) === "reset", "personal stars are preserved on completion");
star.state = "pending";
assert(api.starAction(star, [{ id: "a", done: false }]) === "inspect", "reopening enrolls the message again");
assert(api.starAction(star, []) === "reset", "an unused pending record is removed");

const web = "3EB0" + "A".repeat(18);
assert(api.messageToken("false_15551212@c.us_" + web + "_5511999@c.us") === web, "group suffix is not part of the token");
assert(api.messageToken("true_120363@g.us_" + "D".repeat(32)) === "D".repeat(32), "legacy compound id yields the token");
assert(api.messageToken(web) === web, "a bare message id is its own token");
assert(api.messageToken("123456789@c.us") === "", "a chat id is not a message id");
assert(api.messageToken("false_not-a-jid_" + web) === "", "a compound id without a jid is ignored");
assert(api.chatFromId("false_15551212@c.us_" + web) === "15551212@c.us", "chat jid comes from the compound id");
assert(api.chatFromId(web) === "", "a bare id has no chat jid");
assert(api.normalizeChatId("15551212:14@lid") === "15551212@lid", "a device suffix is the same chat");
assert(api.normalizeChatId("status@broadcast") === "", "a status broadcast is not a chat");
assert(api.chatForMark("", "15551212@c.us") === "15551212@c.us", "a bare message uses the open chat");
assert(
  api.chatForMark("false_15551212:14@lid_" + web, "999@c.us") === "15551212@lid",
  "the message chat wins over the open chat"
);

const plain = api.parsePlain("[12:41, 6/11/2026] Ada: ");
assert(plain.time === "12:41, 6/11/2026" && plain.sender === "Ada", "plain text keeps the clock and sender");

const day = 86400000;
const hour = 3600000;
const now = day + hour;
assert(api.dayStart(now, 0) === day, "utc day starts at midnight");
assert(api.dayStart(now, -60) === now, "utc-1 midnight is the current hour");
assert(api.dayStart(now, 60) === day - hour, "utc+1 midnight was an hour earlier");

const row = new El("div");
row.setAttribute("data-id", "false_15551212@c.us_" + web);
const plainNode = new El("span");
plainNode.setAttribute("data-pre-plain-text", "[12:41, 6/11/2026] Ada: ");
const text = new El("span");
text.setAttribute("class", "selectable-text");
text.textContent = "please send the file";
const voice = new El("div");
voice.setAttribute("data-wr-voice", "1");
voice.textContent = "transcript";
row.appendChild(plainNode);
row.appendChild(text);
row.appendChild(voice);
const extracted = api.extractDom(row);
assert(extracted.msg_token === web, "dom extract keeps the bare token");
assert(extracted.chat_id === "15551212@c.us", "dom extract keeps the chat");
assert(extracted.sender === "Ada", "dom extract reads the sender");
assert(extracted.snippet === "please send the file\ntranscript", "dom extract includes a voice transcript");
assert(extracted.kind === "text", "text plus a transcript stays text");

const tagged = new El("div");
tagged.setAttribute("data-id", "false_15551212@c.us_" + web);
const taggedVoice = new El("div");
taggedVoice.setAttribute("data-wr-voice", "1");
const spoken = new El("div");
spoken.setAttribute("data-wr-voice-text", "1");
spoken.textContent = "transcript";
const summary = new El("ul");
summary.setAttribute("data-wr-voice-summary", "1");
const point = new El("li");
point.textContent = "buy milk";
summary.appendChild(point);
const button = new El("button");
button.textContent = "Add to To-Do";
taggedVoice.appendChild(spoken);
taggedVoice.appendChild(summary);
taggedVoice.appendChild(button);
tagged.appendChild(taggedVoice);
const taggedExtract = api.extractDom(tagged);
assert(taggedExtract.snippet === "transcript\nbuy milk", "tagged voice copy skips the button label");

const dirty = new El("div");
dirty.setAttribute("data-id", web);
const dirtyVoice = new El("div");
dirtyVoice.setAttribute("data-wr-voice", "1");
const dirtyButton = new El("button");
dirtyButton.textContent = "Add to To-Do";
dirtyVoice.appendChild(dirtyButton);
dirty.appendChild(dirtyVoice);
assert(api.extractDom(dirty).snippet === "", "a voice box button is not the transcript");

const bare = new El("div");
bare.setAttribute("data-id", web);
const icon = new El("span");
icon.setAttribute("data-icon", "audio-play");
bare.appendChild(icon);
assert(api.extractDom(bare).kind === "voice", "a play icon marks a voice note");
assert(api.extractDom(bare).msg_id === web, "a bare data-id is stored whole");
globalThis.__whatrustVoiceMessageId = () => "false_15551212@c.us_" + web;
assert(api.extractDom(bare).msg_id === "false_15551212@c.us_" + web, "a bare row uses the matching full message key when available");
globalThis.__whatrustVoiceMessageId = () => "false_15551212@c.us_DIFFERENT";
assert(api.extractDom(bare).msg_id === web, "a full key for a different message is ignored");
delete globalThis.__whatrustVoiceMessageId;
assert(api.extractDom(bare).chat_id === "", "a bare data-id has no chat of its own");
assert(api.extractDom(bare).from_me === false, "a bare id without a bubble class is not treated as yours");

const mine = new El("div");
mine.setAttribute("class", "message-out");
mine.setAttribute("data-id", web);
assert(api.extractDom(mine).from_me === true, "an outgoing bubble is yours when the id is bare");
const theirs = new El("div");
theirs.setAttribute("class", "message-in focusable-list-item");
theirs.setAttribute("data-id", web);
assert(api.extractDom(theirs).from_me === false, "an incoming bubble is theirs");
const outgoing = new El("div");
outgoing.setAttribute("class", "message-out");
const outgoingChild = new El("div");
outgoingChild.setAttribute("data-id", web);
outgoing.appendChild(outgoingChild);
assert(api.extractDom(outgoingChild).from_me === true, "direction comes from the outgoing row");
const legacyMine = new El("div");
legacyMine.setAttribute("data-id", "true_1555@c.us_" + web);
assert(api.extractDom(legacyMine).from_me === true, "a true_ id is your message");
const deviceRow = new El("div");
deviceRow.setAttribute("data-id", "false_15551212:14@lid_" + web + "_1555999:14@lid");
assert(api.extractDom(deviceRow).chat_id === "15551212@lid", "a device suffix on the row is stored as the chat");
assert(api.extractDom(deviceRow).msg_token === web, "the token stays the message id");

const headerChat = new El("header");
headerChat.setAttribute("data-id", "120363@g.us");
const quoted = new El("div");
quoted.setAttribute("data-id", "false_999@c.us_" + web);
const person = new El("div");
person.setAttribute("data-id", "111@c.us");
headerChat.appendChild(quoted);
headerChat.appendChild(person);
const selectedChat = new El("div");
selectedChat.setAttribute("data-id", "15551212:14@lid");
assert(api.chooseOpenChat("1555:8@c.us", headerChat, selectedChat) === "1555@c.us", "the open conversation wins over the header and the chat list");
assert(api.chooseOpenChat("", headerChat, selectedChat) === "120363@g.us", "the open pane's chat wins over the chat list");
assert(api.chooseOpenChat("status@broadcast", headerChat, selectedChat) === "120363@g.us", "a status id is not the open chat");
const headerOnlyMessage = new El("header");
headerOnlyMessage.appendChild(quoted);
assert(api.chooseOpenChat("", headerOnlyMessage, selectedChat) === "15551212@lid", "a nested message id is not the open chat");
assert(api.chooseOpenChat("", headerOnlyMessage, null) === "", "a message id inside the header is not a chat");
const wrapper = new El("div");
const innerMsg = new El("div");
innerMsg.setAttribute("data-id", "false_999@c.us_" + web);
const innerChat = new El("div");
innerChat.setAttribute("data-id", "1555:2@lid");
wrapper.appendChild(innerMsg);
wrapper.appendChild(innerChat);
assert(api.chooseOpenChat("", null, wrapper) === "1555@lid", "a nested chat id is used when the row itself has none");

const app = new El("div");
app.id = "app";
const rail = new El("header");
rail.id = "rail";
rail.getBoundingClientRect = () => box(64, 800, 0);
const chats = new El("button");
chats.setAttribute("aria-label", "Chats");
const meta = new El("button");
meta.setAttribute("aria-label", "Meta AI");
rail.appendChild(chats);
rail.appendChild(meta);
const side = new El("div");
side.id = "side";
side.getBoundingClientRect = () => box(420, 800, 64);
const main = new El("div");
main.id = "main";
const convo = new El("header");
convo.getBoundingClientRect = () => box(64, 800, 500);
convo.appendChild(new El("button"));
convo.appendChild(new El("button"));
main.appendChild(convo);
app.appendChild(rail);
app.appendChild(side);
app.appendChild(main);
const doc = {
  body: app,
  getElementById(id) {
    if (id === "app") return app;
    if (id === "main") return main;
    if (id === "side") return side;
    return null;
  },
};
assert(api.findRail(doc) === rail, "the narrow left rail is chosen over the conversation header");
assert(api.findMetaButton(rail) === meta, "Meta AI is found by its label");
const noMeta = new El("header");
noMeta.getBoundingClientRect = () => box(64, 800, 0);
noMeta.appendChild(new El("button"));
noMeta.appendChild(new El("button"));
assert(api.findMetaButton(noMeta) === null, "a rail without Meta AI has no meta button");
assert(api.chooseAnchor(doc).el === meta && api.chooseAnchor(doc).mode === "rail", "without a switcher the icon follows Meta AI");
const newRail = new El("aside");
newRail.getBoundingClientRect = () => box(64, 800, 0);
const upperTab = new El("div");
upperTab.setAttribute("role", "tab");
upperTab.getBoundingClientRect = () => box(40, 40, 12, 60);
const lowerTab = new El("div");
lowerTab.setAttribute("role", "tab");
lowerTab.getBoundingClientRect = () => box(40, 40, 12, 740);
newRail.appendChild(upperTab);
newRail.appendChild(lowerTab);
rail.getBoundingClientRect = () => box(200, 100, 0);
const wrapperRail = new El("div");
const innerWrapper = new El("div");
innerWrapper.appendChild(newRail);
wrapperRail.appendChild(innerWrapper);
app.appendChild(wrapperRail);
assert(api.findRail(doc) === newRail, "a deeply nested aside with tab controls is recognized as the rail");
assert(api.chooseAnchor(doc).el === upperTab, "without Meta AI shortcuts follow the upper navigation, not the bottom profile controls");
app.removeChild(wrapperRail);
rail.getBoundingClientRect = () => box(64, 800, 0);
const switcher = new El("button");
switcher.id = "__whatrust_accounts";
side.appendChild(switcher);
const controls = new El("span");
controls.id = "__whatrust_controls";
side.appendChild(controls);
const lookup = doc.getElementById;
doc.getElementById = function (id) {
  if (id === "__whatrust_accounts") return switcher;
  if (id === "__whatrust_controls") return controls;
  return lookup(id);
};
assert(api.chooseAnchor(doc).el === switcher && api.chooseAnchor(doc).mode === "switcher", "the account switcher wins over Meta AI");
switcher.parentNode.removeChild(switcher);
assert(api.chooseAnchor(doc).el === meta, "the left rail takes precedence over Windows header controls");
rail.getBoundingClientRect = () => box(200, 100, 0);
assert(api.chooseAnchor(doc).el === controls, "header controls remain available when no rail exists");
rail.getBoundingClientRect = () => box(64, 800, 0);
controls.parentNode.removeChild(controls);
assert(api.anchorPlacement("switcher", "row", 64, 800) === "after", "a narrow rail keeps the button in the column");
assert(api.anchorPlacement("switcher", "row", 420, 59) === "below", "a horizontal header puts the button under the switcher");
assert(api.anchorPlacement("switcher", "column", 420, 400) === "after", "a vertical stack already places it below");
assert(api.anchorPlacement("rail", "row", 420, 59) === "after", "the rail fallback stays in flow");

const switchBox = { top: 332, bottom: 375, left: 17, right: 59, height: 43 };
const onFlower = api.pickClearance(switchBox, 141, 0, [
  { top: 348, bottom: 390, left: 17, right: 59, meta: true },
  { top: 648, bottom: 670, left: 20, right: 52, meta: false },
]);
assert(onFlower.shift === 78, "Meta AI below the switcher's top still pushes the stack down");
assert(onFlower.meta && onFlower.meta.bottom === 390, "the clearance remembers the Meta AI box");
assert(
  api.pickClearance(switchBox, 141, 0, [{ top: 700, bottom: 740, left: 400, right: 460, meta: true }]).shift === 0,
  "Ask Meta AI in the conversation pane is left where it is"
);
assert(api.clearanceFor(332, 375, 0, 141, 640) === 63, "the stack drops to a gap under the flower");
assert(api.clearanceFor(400, 375, 0, 141, 640) === 0, "a stack already below Meta AI stays put");
assert(api.clearanceFor(393, 375, 61, 141, 640) === 63, "measuring after a shift does not add the margin twice");
assert(api.clearanceFor(332, 600, 0, 141, 692) === 219, "the drop stops before the next rail icon");
assert(api.clearanceFor(332, 600, 0, 183, 692) === 177, "the taller Scheduled messages stack reserves clearance before the next rail icon");

const openItem = { id: "a", title: "send file", note: "", done: false, due_at: now - day, priority: "high", created_at: 2, message: { sender: "Ada", chat_name: "Ada", snippet: "file" } };
const todayItem = { id: "b", title: "today", note: "note", done: false, due_at: now, priority: "low", created_at: 3, remind_at: now + 2 * day };
const laterItem = { id: "c", title: "later", note: "", done: false, due_at: now + 3 * day, priority: "normal", created_at: 1 };
const doneItem = { id: "d", title: "done", note: "", done: true, due_at: now, priority: "normal", created_at: 4 };
const loose = { id: "e", title: "loose", note: "", done: false, priority: "normal", created_at: 5 };
const all = [openItem, todayItem, laterItem, doneItem, loose];
assert(api.badgeFor(all, now, 0).count === 2 && api.badgeFor(all, now, 0).overdue === 1, "the badge counts overdue and due today");
assert(api.badgeFor([loose], now, 0).count === 1, "with no due dates the badge counts open items");
assert(api.badgeFor([laterItem], now, 0).count === 0, "a future due date does not light the badge");
assert(api.filterItems(all, "today", "", now, 0).map((item) => item.id).join() === "b", "today is the local day");
assert(api.filterItems(all, "upcoming", "", now, 0).map((item) => item.id).join() === "c", "upcoming is after today");
assert(api.filterItems(all, "done", "", now, 0).length === 1, "done is its own list");
assert(api.filterItems(all, "open", "", now, 0).map((item) => item.id).join("") === "abce", "open is everything not done");
assert(api.filterItems(all, "open", "ada", now, 0).length === 1, "search matches the sender");
assert(api.sectionOf(openItem, now, 0) === "overdue", "a past due date is overdue");
assert(api.sectionOf(todayItem, now, 0) === "today", "a due date today stays in today");
assert(api.sectionOf(laterItem, now, 0) === "upcoming", "a later due date is upcoming");
assert(api.sectionOf(loose, now, 0) === "none", "no date has no section");
const snoozed = { id: "s", title: "s", done: false, due_at: now - day, snooze_until: now + 2 * day, priority: "normal", created_at: 1 };
assert(api.sectionOf(snoozed, now, 0) === "upcoming", "a future snooze leaves the overdue section");
assert(api.filterItems([snoozed], "upcoming", "", now, 0).length === 1, "a future snooze is upcoming");
assert(api.badgeFor([snoozed], now, 0).overdue === 0 && api.badgeFor([snoozed], now, 0).count === 0, "a future snooze does not keep the overdue badge");
const remindSoon = { id: "r", title: "r", done: false, due_at: now + 3 * day, remind_at: now, priority: "normal", created_at: 1 };
assert(api.sectionOf(remindSoon, now, 0) === "today", "an earlier reminder is today");
assert(api.filterItems([remindSoon], "today", "", now, 0).length === 1, "today includes an earlier reminder");
assert(api.filterItems([remindSoon], "upcoming", "", now, 0).length === 0, "upcoming waits until the reminder is past today");
assert(api.badgeFor([remindSoon], now, 0).count === 1 && api.badgeFor([remindSoon], now, 0).overdue === 0, "a reminder today lights the badge");
const woke = { id: "w", title: "w", done: false, due_at: now + 3 * day, snooze_until: now - hour, priority: "normal", created_at: 1 };
assert(api.sectionOf(woke, now, 0) === "upcoming", "an expired snooze falls back to the due date");
const missed = { id: "m", title: "m", done: false, due_at: now + 3 * day, remind_at: now - day, priority: "normal", created_at: 1 };
assert(api.sectionOf(missed, now, 0) === "upcoming", "a missed reminder does not hide a future due date");
const lateLow = { id: "z", title: "z", done: false, due_at: now - day, priority: "low", created_at: 9 };
assert(api.groupItems([lateLow, openItem], now, 0)[0].items.map((item) => item.id).join("") === "az", "overdue keeps high priority first");
assert(api.groupItems(api.filterItems(all, "open", "", now, 0), now, 0).map((group) => group.id + ":" + group.items.map((item) => item.id).join("")).join("|") === "overdue:a|today:b|upcoming:c|none:e", "open groups are overdue, today, upcoming, then no date");
const sorted = api.sortItems([laterItem, openItem, todayItem]).map((item) => item.id).join("");
assert(sorted === "acb", "priority puts high before normal before low");
assert(api.menuActions(null, null, false).join() === "add,remind,owe,waiting", "their message offers owe, then waiting");
assert(api.menuActions(null, null, true).join() === "add,remind,waiting,owe", "your message offers waiting first");
assert(api.menuActions({ id: "a" }, null, false).join() === "open,complete,owe,waiting", "a to-do still opens or completes");
assert(api.menuActions({ id: "a" }, { id: "w", kind: "waiting" }, true).join() === "open,complete,reply-open,reply-clear", "an open watch opens or clears");
const waitingItem = { id: "rw", kind: "waiting", title: "wait", done: false, created_at: 8, fired: true, remind_at: now, message: { chat_id: "1555@c.us", chat_name: "Ada", msg_token: "WAIT", msg_epoch: now - day } };
const oweItem = { id: "ro", kind: "owe", title: "owe", done: false, created_at: 7, message: { chat_id: "1555@lid", chat_name: "Ada", msg_token: "OWE" } };
assert(api.filterItems(all.concat([waitingItem]), "open", "", now, 0).map((item) => item.id).join("") === "abce", "a watch stays off the to-do list");
assert(api.groupItems([waitingItem, openItem], now, 0).map((group) => group.items.map((item) => item.id).join("")).join("|") === "a", "to-do groups leave watches out");
assert(api.badgeFor(all.concat([waitingItem]), now, 0).count === 2, "a watch does not light the to-do badge");
assert(api.replyBadge([waitingItem]).count === 1 && api.replyBadge([waitingItem]).overdue === true, "a fired watch lights the replies badge");
assert(api.replyBadge([oweItem]).overdue === false, "a watch without a fired reminder stays quiet");
assert(api.groupWatches([waitingItem, oweItem, { id: "gone", kind: "waiting", done: true }]).map((group) => group.id + ":" + group.items.map((item) => item.id).join("")).join("|") === "waiting:rw|owe:ro", "replies group into waiting and owe");
assert(api.filterWatches([waitingItem, oweItem], "cleared", "").length === 0, "open watches are not cleared");
assert(api.filterWatches([{ id: "c1", kind: "owe", done: true, title: "done" }], "cleared", "").length === 1, "cleared watches have their own list");
const token = "A".repeat(20);
const doneCopy = { id: "old", done: true, message: { msg_id: token, msg_token: token } };
const openCopy = { id: "new", done: false, message: { msg_id: "false_1@c.us_" + token, msg_token: token } };
const indexed = api.indexMessages([doneCopy, openCopy]);
assert(indexed.open[token].id === "new", "an open copy is the one a new add matches");
assert(indexed.any[token].id === "new", "the open copy wins the message marker");
const onlyDone = api.indexMessages([doneCopy]);
assert(onlyDone.open[token] == null, "a completed message can be added again");
assert(onlyDone.any[token].id === "old", "a completed message still gets a marker");
const watchCopy = { id: "watch", kind: "waiting", done: false, message: { msg_id: "false_1@c.us_" + token, msg_token: token } };
const mixed = api.indexMessages([openCopy, watchCopy]);
assert(mixed.open[token].id === "new", "a watch does not replace the open to-do");
assert(mixed.watches.open[token].id === "watch", "the watch keeps its own index");
const extract = { msg_id: "false_1@c.us_" + token, msg_token: token };
assert(api.lookupMapped(mixed.open, extract).id === "new" && api.isTask(api.lookupMapped(mixed.open, extract)), "the to-do lookup never returns a watch");
assert(api.lookupMapped(mixed.watches.open, extract).id === "watch", "the replies lookup returns the open watch");
const doneTask = { id: "old", done: true };
const openTask = { id: "new", done: false };
const openWatch = { id: "watch", kind: "waiting", done: false };
assert(api.markerChoice(doneTask, null, openWatch).item.id === "watch" && api.markerChoice(doneTask, null, openWatch).replies, "an open watch shows when the to-do is already done");
assert(api.markerChoice(openTask, openTask, openWatch).item.id === "new" && !api.markerChoice(openTask, openTask, openWatch).replies, "an open to-do keeps the message marker");
assert(api.messageChatId({ id: { remote: { _serialized: "1@g.us" }, fromMe: false }, chat: { id: { _serialized: "9@c.us" } }, from: { _serialized: "9@c.us" } }) === "1@g.us", "a group message uses the chat on the key, not the sender");
assert(api.messageChatId({ id: "false_1555@g.us_" + token }) === "1555@g.us", "a string message id still carries its chat");
assert(api.messageChatId({ id: { remote: { _serialized: "15551212:14@lid" }, fromMe: true }, from: { _serialized: "999@c.us" } }) === "15551212@lid", "a device suffix on the key is the same chat");
assert(api.messageChatId({ id: { fromMe: false }, from: { _serialized: "1555:14@c.us" } }) === "1555@c.us", "without a key, the sender is the fallback");
assert(api.messageChatId({ id: { remote: { _serialized: "status@broadcast" }, fromMe: false }, from: { _serialized: "1555@c.us" } }) === "", "a status is not the sender's chat");
assert(api.directChatId({ id: { remote: { _serialized: "1:14@g.us" }, fromMe: false }, from: { _serialized: "9@c.us" } }) === "1@g.us", "marking uses the group on the key, not the sender");
assert(api.directChatId({ id: { fromMe: false }, from: { _serialized: "9@c.us" } }) === "", "marking does not treat the sender as the chat");

const chatOf = (id) => (id === "1555@c.us" || id === "1555@lid" ? "chat-1" : "");
const base = { kind: "waiting", done: false, created_at: now - 1000, message: { chat_id: "1555@c.us", msg_id: "false_1555@c.us_OLD", msg_token: "OLD", msg_epoch: now - day } };
const incoming = { chat_id: "1555@lid", from_me: false, at_ms: now - 500, msg_id: "false_1555@lid_NEW", msg_token: "NEW", type: "chat", live: false, now: now };
assert(api.clearsWatch(base, incoming, chatOf) === true, "a later incoming message clears waiting across lid and c.us");
assert(api.clearsWatch(Object.assign({}, base, { kind: "owe" }), incoming, chatOf) === false, "their message does not clear a reply you owe");
assert(api.clearsWatch(Object.assign({}, base, { kind: "owe" }), Object.assign({}, incoming, { from_me: true, msg_id: "true_1555@lid_MINE", msg_token: "MINE" }), chatOf) === true, "your later message clears a reply you owe");
assert(api.clearsWatch(base, Object.assign({}, incoming, { from_me: true }), chatOf) === false, "your own follow-up does not clear waiting");
assert(api.clearsWatch(base, Object.assign({}, incoming, { at_ms: now - 2 * day }), chatOf) === false, "a message from before you marked it does not clear");
assert(api.clearsWatch(base, Object.assign({}, incoming, { msg_token: "OLD", msg_id: "false_1555@c.us_OLD" }), chatOf) === false, "the marked message does not clear itself");
assert(api.clearsWatch(base, Object.assign({}, incoming, { type: "e2e_notification" }), chatOf) === false, "a protocol notice is not a reply");
assert(api.clearsWatch(base, Object.assign({}, incoming, { chat_id: "999@c.us" }), chatOf) === false, "an unresolved other chat does not clear");
assert(api.clearsWatch(base, Object.assign({}, incoming, { chat_id: "1555@c.us", live: true, at_ms: now - 10 * 60000, now: now }), chatOf) === false, "history loaded with the chat is not a new reply");
assert(api.clearsWatch(base, Object.assign({}, incoming, { chat_id: "1555@c.us", live: true, at_ms: now - 400, now: now }), chatOf) === true, "a recent message after you marked it can clear");
const noChat = () => "";
const storedLid = { kind: "waiting", done: false, created_at: now - 1000, message: { chat_id: "1555@lid", msg_id: "false_1555@lid_OLD", msg_token: "OLD", msg_epoch: now - day } };
const deviceReply = { chat_id: "1555:14@lid", from_me: false, at_ms: now - 500, msg_id: "false_1555@lid_NEW", msg_token: "NEW", type: "chat", live: false, now: now };
assert(api.clearsWatch(storedLid, deviceReply, noChat) === true, "a device suffix is the same chat when a reply arrives");
assert(api.clearsWatch(base, Object.assign({}, incoming, { chat_id: "1555:14@lid" }), chatOf) === true, "a device suffix still resolves through the plain chat id");
const uneven = (id) => (id === "1555@c.us" ? "1555:14@lid" : id === "1555@lid" ? "1555@lid" : "");
assert(api.clearsWatch(base, incoming, uneven) === true, "a device suffix on only one resolved id is still the same chat");

const chevron = new El("span");
chevron.setAttribute("data-icon", "chevron-down");
const oldChevron = new El("span");
oldChevron.setAttribute("data-icon", "down-context");
assert(api.isChevronTarget(chevron) === true, "a chevron icon opens the message menu");
assert(api.isChevronTarget(oldChevron) === true, "the old context icon still counts");
assert(api.isChevronTarget(text) === false, "message text is not the menu chevron");

const menu = new El("ul");
menu.getBoundingClientRect = () => box(220, 160, 80, 90);
function item(top) {
  const row = new El("li");
  row.getBoundingClientRect = () => box(200, 36, 90, top);
  return row;
}
menu.appendChild(item(100));
menu.appendChild(item(140));
assert(api.menuScore(menu, { x: 120, y: 110 }) > 0, "a menu near the click counts");
const far = new El("ul");
far.getBoundingClientRect = () => box(220, 160, 800, 90);
far.appendChild(item(100));
far.appendChild(item(140));
assert(api.menuScore(far, { x: 120, y: 110 }) < 0, "a menu away from the click is ignored");
const shell = new El("div");
shell.id = "app";
shell.getBoundingClientRect = () => box(1200, 800, 0, 0);
assert(api.menuScore(shell, { x: 20, y: 20 }) < 0, "the app shell is not a menu");
const icons = new El("ul");
icons.getBoundingClientRect = () => box(220, 80, 80, 90);
const tinyA = new El("button");
tinyA.getBoundingClientRect = () => box(32, 32, 90, 100);
const tinyB = new El("button");
tinyB.getBoundingClientRect = () => box(32, 32, 130, 100);
icons.appendChild(tinyA);
icons.appendChild(tinyB);
assert(api.menuScore(icons, { x: 100, y: 110 }) < 0, "icon-sized buttons are not menu rows");
const messages = new El("ul");
messages.getBoundingClientRect = () => box(220, 160, 80, 90);
messages.querySelector = function () { return {}; };
messages.appendChild(item(100));
messages.appendChild(item(140));
assert(api.menuScore(messages, { x: 120, y: 110 }) < 0, "a list of messages is not a menu");
const tree = new El("div");
tree.appendChild(menu);
assert(api.findMenu(tree, { x: 120, y: 110 }) === menu, "the open menu is the one near the click");
const smaller = new El("ul");
smaller.getBoundingClientRect = () => box(140, 48, 300, 90);
smaller.appendChild(item(100));
smaller.appendChild(item(140));
tree.appendChild(smaller);
assert(api.findMenu(tree, { x: 120, y: 110 }) === menu, "the menu under the click wins over a smaller menu farther away");

assert(api.themeFromColor("rgba(0, 0, 0, 0)") === null, "transparent black is not a dark background");
assert(api.themeFromColor("transparent") === null, "the transparent keyword is not a sample");
assert(api.themeFromColor("rgb(0, 0, 0)") === "dark", "opaque black is dark");
assert(api.themeFromColor("#111b21") === "dark", "the WhatsApp dark background is dark");
assert(api.themeFromColor("white") === "light", "white is light");
assert(api.themeFromColor("#ffffff") === "light", "hex white is light");

const darkPalette = api.themePalette(true);
const lightPalette = api.themePalette(false);
assert(darkPalette.panel.bg === "#111b21" && darkPalette.panel.fg === "#e9edef" && darkPalette.panel.dim === "#8696a0" && darkPalette.panel.hover === "#202c33", "the dark list keeps WhatsApp's panel colors");
assert(lightPalette.panel.bg === "#ffffff" && lightPalette.panel.fg === "#111b21" && lightPalette.panel.dim === "#667781" && lightPalette.panel.hover === "#f0f2f5", "the light list keeps WhatsApp's panel colors");
assert(darkPalette.popup.bg === "#233138" && darkPalette.popup.btn === "#2a3942" && darkPalette.popup.link === "#7dffb3", "dark popups use the elevated WhatsApp surface");
assert(lightPalette.popup.bg === "#ffffff" && lightPalette.popup.fg === "#111b21" && lightPalette.popup.btn === "#f0f2f5" && lightPalette.popup.link === "#008069", "light popups use a readable undo color");
assert(lightPalette.popup.border === "1px solid #e9edef", "a light popup keeps a visible edge");

const popup = api.popupCss();
assert(popup.indexOf("var(--bg)") !== -1 && popup.indexOf("var(--btn)") !== -1, "popup styles follow the theme variables");
assert(popup.indexOf("#111b21") === -1, "popup styles do not hardcode the dark panel background");
assert(popup.indexOf("button.primary{background:#1daa61;color:#042}") !== -1, "primary buttons stay green in both modes");

function coversMenu(place, rect) {
  const right = place.left + place.width;
  const bottom = place.top + place.height;
  return place.left < rect.right && right > rect.left && place.top < rect.bottom && bottom > rect.top;
}
function onScreen(place, viewW, viewH) {
  return place.left >= 8 && place.top >= 8 && place.left + place.width <= viewW - 8 && place.top + place.height <= viewH - 8;
}
// Large or displaced native menus and very small windows must never push the
// companion outside the viewport, including after the window is resized.
for (const [rect, width, height] of [
  [{ left: 0, top: 0, right: 300, bottom: 320 }, 300, 320],
  [{ left: -400, top: -200, right: -100, bottom: 400 }, 300, 200],
  [{ left: 500, top: 500, right: 800, bottom: 800 }, 100, 70],
  [{ left: 0, top: 0, right: 20, bottom: 20 }, 12, 10],
]) {
  const place = api.placeBesideMenu(rect, 280, 220, width, height);
  assert(place.left >= 0 && place.top >= 0 && place.left + place.width <= width && place.top + place.height <= height,
    "companion remains inside the viewport for " + JSON.stringify({ rect, width, height, place }));
  assert(place.width > 1, "the companion remains usable when there is no space beside the menu");
}
const rightMenu = { left: 900, top: 48, right: 1160, bottom: 760, width: 260, height: 712 };
const besideRight = api.placeBesideMenu(rightMenu, 280, 220, 1280, 800);
assert(besideRight.side === "left", "a menu on the right opens the actions to its left");
assert(!coversMenu(besideRight, rightMenu), "actions beside a tall menu do not cover its rows");
assert(onScreen(besideRight, 1280, 800), "actions beside a right-hand menu stay on screen");
const leftMenu = { left: 16, top: 80, right: 280, bottom: 420, width: 264, height: 340 };
const besideLeft = api.placeBesideMenu(leftMenu, 280, 180, 1280, 800);
assert(besideLeft.side === "right", "a menu on the left opens the actions to its right");
assert(!coversMenu(besideLeft, leftMenu), "actions beside a left-hand menu do not cover its rows");
assert(onScreen(besideLeft, 1280, 800), "actions beside a left-hand menu stay on screen");
const lowMenu = { left: 400, top: 620, right: 660, bottom: 780, width: 260, height: 160 };
const besideLow = api.placeBesideMenu(lowMenu, 280, 200, 1280, 800);
assert(besideLow.side === "left" || besideLow.side === "right", "a menu near the bottom stays beside it");
assert(!coversMenu(besideLow, lowMenu), "actions beside a low menu do not cover its rows");
assert(onScreen(besideLow, 1280, 800), "a tall action list near the bottom stays on screen");
const wideMenu = { left: 8, top: 100, right: 1272, bottom: 400, width: 1264, height: 300 };
const belowWide = api.placeBesideMenu(wideMenu, 280, 80, 1280, 800);
assert(belowWide.side === "below", "a full-width menu uses the free space under it");
assert(!coversMenu(belowWide, wideMenu), "actions under a full-width menu do not cover its rows");
const tightMenu = { left: 148, top: 8, right: 292, bottom: 292, width: 144, height: 284 };
const besideTight = api.placeBesideMenu(tightMenu, 280, 200, 300, 320);
assert(!coversMenu(besideTight, tightMenu), "a narrow gap still keeps the actions off the menu");
assert(onScreen(besideTight, 300, 320), "actions in a narrow window stay on screen");

assert(api.rectsOverlap({ left: 0, right: 10, top: 0, bottom: 10 }, { left: 5, right: 15, top: 5, bottom: 15 }), "touching boxes overlap");
assert(!api.rectsOverlap({ left: 0, right: 10, top: 0, bottom: 10 }, { left: 20, right: 30, top: 20, bottom: 30 }), "separate boxes do not overlap");

const guardRail = new RailEl("header");
guardRail.getBoundingClientRect = () => box(64, 600, 0, 0);
const railIcon = (label, top) => {
  const icon = new RailEl("button");
  icon.setAttribute("aria-label", label);
  icon.getBoundingClientRect = () => box(40, 40, 12, top);
  return icon;
};
const guardMeta = railIcon("Meta AI", 100);
const guardMedia = railIcon("Media", 504);
guardRail.append(guardMeta, guardMedia);
const guardStack = new RailEl("div");
guardStack.setAttribute("data-wr-todo-stack", "native");
guardStack.getBoundingClientRect = () => box(64, 200, 0, 80 + (parseFloat(guardStack.style.marginTop) || 0));
railBody.appendChild(guardStack);
api.guardRailOverlap(guardRail, guardStack);
assert(80 + (parseFloat(guardStack.style.marginTop) || 0) >= 152, "a stack over the Meta AI flower drops below it");
const lowStack = new RailEl("div");
lowStack.setAttribute("data-wr-todo-stack", "native");
lowStack.getBoundingClientRect = () => box(64, 200, 0, 400);
railBody.appendChild(lowStack);
api.guardRailOverlap(guardRail, lowStack);
assert(lowStack.style.maxHeight === "80px", "a stack reaching into Media shrinks instead of covering it");
const bigMeta = railIcon("Meta AI", 100);
bigMeta.getBoundingClientRect = () => box(200, 200, -68, 100);
assert(api.nativeArt(bigMeta, guardStack) !== null, "an oversized Meta AI flower still yields a box to clear");
const bigRail = new RailEl("header");
bigRail.getBoundingClientRect = () => box(64, 600, 0, 0);
bigRail.append(bigMeta, railIcon("Media", 504));
const bigStack = new RailEl("div");
bigStack.setAttribute("data-wr-todo-stack", "native");
bigStack.getBoundingClientRect = () => box(64, 200, 0, 80 + (parseFloat(bigStack.style.marginTop) || 0));
railBody.appendChild(bigStack);
api.guardRailOverlap(bigRail, bigStack);
assert(80 + (parseFloat(bigStack.style.marginTop) || 0) >= 142, "a stack over an unmeasured Meta AI flower still drops below it");
assert(api.hOverlap({ left: 0, right: 64 }, { left: 12, right: 52 }, 8), "the stack shares the rail column");
assert(!api.hOverlap({ left: 70, right: 470 }, { left: 12, right: 52 }, 8), "a side-panel stack does not share the rail column");
const tallRail = new RailEl("header");
tallRail.getBoundingClientRect = () => box(64, 600, 0, 0);
tallRail.append(railIcon("Meta AI", 280), railIcon("Media", 560));
const tallStack = new RailEl("div");
tallStack.setAttribute("data-wr-todo-stack", "1");
tallStack.getBoundingClientRect = () => box(64, 250, 0, 270 + (parseFloat(tallStack.style.marginTop) || 0));
railBody.appendChild(tallStack);
api.guardRailOverlap(tallRail, tallStack);
assert(tallStack.style.marginTop === "72px", "a tall stack still clears a flower its middle has passed");

if (failures) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall todo tests passed");
