// Run: node src-tauri/resources/summary.test.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "summary.js"), "utf8");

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
    this.id = "";
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return Object.hasOwn(this.attrs, key) ? this.attrs[key] : null; }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  get parentElement() { return this.parentNode; }
}

function headerButton(kind, label) {
  const main = new El("div");
  main.id = "main";
  const header = new El("header");
  const button = new El("button");
  button.setAttribute("aria-label", label);
  button.setAttribute("data-icon", kind);
  header.appendChild(button);
  main.appendChild(header);
  return button;
}

globalThis.window = globalThis;
globalThis.location = { origin: "https://web.whatsapp.com" };
globalThis.__WHATRUST_TEST = true;
globalThis.__WR_LANG = "en";
eval(source);
const api = globalThis.__whatrustSummaryApi;

const day = 86400000;
const hour = 3600000;
const now = 10 * day + 10 * hour;
assert(api.dayStart(now, 0) === 10 * day, "utc midnight is the start of today");
assert(api.windowBounds("1h", now, 0).start === now - hour, "last hour rolls back sixty minutes");
assert(api.windowBounds("4h", now, 0).start === now - 4 * hour, "last four hours roll back");
assert(api.windowBounds("7d", now, 0).start === now - 7 * day, "custom days roll back in 24-hour periods");
assert(api.windowBounds("25h", now, 0).start === now - 25 * hour, "custom hours can exceed one day");
assert(api.durationRange("48", "h") === "48h" && api.durationRange("30", "d") === "30d", "custom durations preserve their amount and unit");
assert(!api.durationRange("0", "h") && !api.durationRange("1.5", "d") && !api.durationRange("-1", "h"), "invalid durations are rejected");
assert(api.rangeTitle("30d") === "Last 30 days" && api.rangeTitle("today") === "Today", "new and legacy saved ranges keep meaningful labels");
assert(api.windowBounds("today", now, 0).start === 10 * day, "today starts at local midnight");
assert(api.windowBounds("3d", now, 0).start === now - 72 * hour, "last three days roll back 72 hours");
assert(api.windowBounds("today", now, -60).start === 10 * day + hour, "a negative offset moves midnight");
const near = api.windowBounds("1h", 10 * day + hour, 0);
assert(api.sinceLabel(near.start, near.end, 0) === "00:00", "a range that crosses midnight names the weekday");
assert(api.sinceLabel(day + 2 * hour, day + 3 * hour, 0) === "02:00", "the same day shows only the clock");

const overflow = headerButton("menu", "Menu");
assert(api.inChatHeader(overflow), "the overflow button is in the chat header");
assert(api.controlKind(overflow) === "overflow", "a menu button is the overflow");
const nestedOverflow = headerButton("", "");
const menuIcon = new El("span");
menuIcon.setAttribute("data-icon", "menu");
nestedOverflow.appendChild(menuIcon);
nestedOverflow.querySelectorAll = () => [menuIcon];
assert(api.controlKind(nestedOverflow) === "overflow", "an icon nested inside an unlabeled button identifies the overflow");
const search = headerButton("search", "Search");
assert(api.controlKind(search) === "search", "search is not the overflow");
const video = headerButton("video-call", "Video call");
assert(api.controlKind(video) === "video", "video call is not the overflow");
const chevron = new El("button");
chevron.setAttribute("aria-label", "Message options");
chevron.setAttribute("data-icon", "down-context");
assert(!api.inChatHeader(chevron), "a message chevron is not in the chat header");

const protocol = api.mapMessage({ id: "false_1@c.us_AAA", t: 100, type: "e2e_notification", body: "encrypted" });
assert(protocol === null, "protocol lines are dropped");
const poll = api.mapMessage({ id: "false_1@c.us_POL", t: 150, type: "poll_creation", pollName: "Lunch?" });
assert(poll && poll.text === "[poll] Lunch?", "a poll keeps its question");
const image = api.mapMessage({ id: "false_1@c.us_BBB", t: 200, type: "image", body: "see this" });
assert(image.text === "see this", "a photo keeps only its written caption");
assert(api.mapMessage({ id: "false_1@c.us_IMG", t: 200, type: "image", body: "" }) === null, "an uncaptioned photo is excluded from the transcript");
assert(api.mapMessage({ id: "false_1@c.us_DATA", t: 200, type: "image", body: "data:image/jpeg;base64,AAAA" }) === null, "image data is never treated as a caption");
assert(api.mapMessage({ id: "false_1@c.us_DATA2", t: 200, type: "image", body: "A".repeat(500) }) === null, "encoded image data is excluded");
assert(api.mapMessage({ id: "false_1@c.us_STK", t: 200, type: "sticker" }) === null, "a sticker does not consume the transcript budget");
const clip = api.mapMessage({ id: "false_1@c.us_VID", t: 210, type: "video", body: "see this" });
assert(clip.text === "[video] see this" && clip.caption === "see this", "a video keeps its caption beside the placeholder");
const unnamed = api.mapMessage({ id: "false_1@g.us_CCC", t: 300, type: "chat", body: "hello" });
assert(unnamed.sender === "", "a missing sender is left blank");
const call = api.mapMessage({ id: "false_1@c.us_CALL", t: 180, type: "call_log", body: "Voice call" });
assert(call === null, "a call log is left out of the transcript");
assert(api.displayName({ name: "Ada Lovelace", pushname: "Ada" }, {}) === "Ada Lovelace", "the contact card name wins over the profile name");
assert(api.displayName({ pushname: "Ada" }, {}) === "Ada", "an unsaved contact uses the name they set");
assert(api.displayName({}, { notifyName: "Ada" }) === "Ada", "the message profile name is the fallback");
assert(api.displayName({ name: "+1 555 0100", pushname: "Ada" }, {}) === "Ada", "a phone number is not used as the name");
assert(api.displayName({ mentionName: function () { return "Ada Card"; }, pushname: "Ada" }, {}) === "Ada Card", "a contact-card getter wins");
assert(api.personKey({ id: "false_123@g.us_MESSAGE_456@lid" }) === "456@lid", "a serialized group message id identifies its sender");
const quote = "q".repeat(200);
const replied = api.mapMessage({
  id: "true_1@c.us_DDD",
  t: 400,
  type: "chat",
  body: "yes",
  quotedMsg: { body: quote },
});
assert(replied.from_me && replied.quote.length === 120, "a quote is capped at 120 characters");
assert(api.senderField({ sender: { pushname: "Ada" } }) === "pushname", "the profile name is used when there is no saved name");
assert(api.senderField({ sender: { name: "Ada Lovelace", pushname: "Ada" } }) === "name", "the saved name is the field that wins");

const first = { id: "a", token: "a", at: day + hour, from_me: false, sender: "Ada", text: "morning", quote: "", kind: "chat" };
const second = { id: "b", token: "b", at: day + 26 * hour, from_me: true, sender: "Me", text: "later", quote: "", kind: "chat" };
const built = api.buildTranscript([second, first], day, day + 30 * hour, 80000, 0);
assert(built.text.indexOf("Fri 01:00 Ada: morning") === 0, "the first day names the weekday and the person");
const unnamedLine = api.buildTranscript(
  [{ id: "c", token: "c", at: day + hour, from_me: false, sender: "", text: "hi", quote: "", kind: "chat" }],
  day,
  day + 2 * hour,
  80000,
  0,
);
assert(unnamedLine.text.indexOf("Member") < 0, "a missing name is not called Member");
assert(unnamedLine.text.indexOf("01:00 Unknown sender: hi") >= 0, "a missing name is identified without assigning it to the wrong person");
assert(built.text.indexOf("Sat 02:00 You: later") > 0, "a later day is named and your messages say You");
assert(built.anchor === "b" && built.count === 2 && !built.sampled, "the anchor is the newest message");

const long = [];
for (let n = 0; n < 20; n++) {
  long.push({ id: String(n), token: String(n), at: n + 1, from_me: false, sender: "Ada", text: "x".repeat(20), quote: "", kind: "chat" });
}
const clipped = api.buildTranscript(long, 0, 100, 80, 0);
assert(clipped.sampled, "a transcript past the cap is marked sampled");
assert(clipped.text.length <= 80, "the kept text fits the cap");
assert(clipped.coveredFrom > 1, "sampling drops the oldest messages");
assert(clipped.anchor === "19", "the newest message stays");
const unicode = api.buildTranscript([{ id: "u", token: "u", at: 1, text: "🙂".repeat(100), sender: "", kind: "chat" }], 0, 10, 80, 0);
assert(api.utf8Bytes(unicode.text) <= 80 && unicode.sampled, "the budget counts UTF-8 bytes and truncates oversized messages");
const namedOversize = api.buildTranscript([{ id: "u", token: "u", at: 1, text: "🙂".repeat(100), sender: "Ada", kind: "audio" }], 0, 10, 80, 0);
assert(namedOversize.text.includes("Ada: […] ") && api.utf8Bytes(namedOversize.text) <= 80, "trimming an oversized message preserves the sender and marks the omission");
const multiline = api.buildTranscript([{ id: "m", token: "m", at: 1, text: "first\nsecond", sender: "Ada", kind: "chat" }], 0, 10, 100, 0);
assert(multiline.text.includes("Ada: first\n  second"), "continuation lines remain associated with their sender");
const longMessage = api.mapMessage({ id: "false_1@c.us_LONG", t: 200, type: "chat", body: "z".repeat(5000), sender: { name: "Ada" } });
assert(longMessage.text.length === 5000 && longMessage.sender === "Ada", "long written messages retain their full text and sender");

const wide = [];
for (let n = 0; n < 5; n++) {
  wide.push({ id: String(n), token: String(n), at: n + 1, from_me: false, sender: "Ada", text: "x".repeat(15000), quote: "", kind: "chat" });
}
const one = api.buildTranscript(wide, 0, 100, 80000, 0);
assert(!one.sampled && one.text.split("\n").length === 5, "a normal stretch is one call, not several chunks");
const huge = [];
for (let n = 0; n < 3; n++) {
  huge.push({ id: String(n), token: String(n), at: n + 1, from_me: false, sender: "Ada", text: "x".repeat(200000), quote: "", kind: "chat" });
}
const two = api.buildTranscript(huge, 0, 100, 600000, 0);
assert(two.sampled && two.coveredFrom === 2, "oldest messages beyond the byte budget are dropped");
assert(api.utf8Bytes(two.text) <= 600000, "the sent text fits the byte budget");

const notes = [];
for (let n = 0; n < 501; n++) notes.push({ id: "n" + n, at: n, kind: n % 2 ? "audio" : "ptt", text: "[voice note]" });
notes.push({ id: "chat", at: 3, kind: "chat", text: "hi" });
const keptNotes = api.newestNotes(notes);
assert(keptNotes.length === 500 && keptNotes[0].id === "n1" && keptNotes[499].id === "n500", "only the newest 500 voice notes are requested");
const ordered = api.newestNotes([
  { id: "b", at: 2, kind: "audio", text: "[voice note]" },
  { id: "a", at: 1, kind: "ptt", text: "[voice note]" },
]);
assert(ordered[0].id === "a" && ordered[1].id === "b", "voice notes are requested oldest first");
const crowded = [{ id: "voice", at: 1, kind: "ptt", text: "[voice note]" }];
for (let n = 0; n < 500; n++) crowded.push({ id: "v" + n, at: 1000 + n, kind: n % 2 ? "ptv" : "video", text: "[video]" });
const keptVoice = api.newestNotes(crowded);
assert(keptVoice.length === 500, "voice notes and videos share the 500-message cap");
assert(keptVoice.some((note) => note.id === "voice"), "newer videos do not crowd out a voice note");
assert(keptVoice[0].id === "voice", "the mixed list stays in time order");
const onlyVideos = [];
for (let n = 0; n < 501; n++) onlyVideos.push({ id: "v" + n, at: n, kind: "video", text: "[video]" });
const keptVideos = api.newestNotes(onlyVideos);
assert(keptVideos.length === 500 && keptVideos[0].id === "v1" && keptVideos[499].id === "v500", "videos alone still keep the newest 500");

assert(api.historyStep("", {}, "m2", false) === "next", "the first history page moves backward");
assert(api.historyStep("m2", { m2: true }, "m1", false) === "next", "an older page is progress");
assert(api.historyStep("m2", { m2: true }, "m2", false) === "done", "the same page is the end of the history");
assert(api.historyStep("m2", { m2: true }, "", false) === "done", "a page with no id is the end of the history");
assert(api.historyStep("m2", { m2: true }, "m1", true) === "done", "a page before the window ends the scan");
assert(api.historyStep("m1", { m2: true, m1: true }, "m2", false) === "stall", "a page seen before is not progress");
const paged = Array.from({ length: 20 }, (_, n) => ({ id: "m" + n, t: 1000 + n }));
paged[12].t = 1;
assert(api.oldestEnd(paged).id === "m0" && api.oldestEnd(paged).at === 1002000, "a late message does not become the older end");
assert(api.oldestEnd(paged.slice().reverse()).id === "m0", "a page listed newest first has the same older end");
assert(api.oldestEnd([{ id: "new", t: 5 }, { id: "old", t: 4 }]).id === "old", "two messages are ordered by time");
assert(api.oldestEnd([]).id === "", "an empty page has no end");
assert(api.normalizeChatId("false_1555@c.us_ABCDEF") === "1555@c.us", "a message row still names its chat");
assert(api.describeChat({ id: { toString() { return "1555@c.us"; } }, formattedTitle: "Ada" }).id === "1555@c.us", "a chat id that only prints as text is kept");
const throwing = { id: "1555@g.us" };
Object.defineProperty(throwing, "formattedTitle", { get() { throw new Error("title"); } });
Object.defineProperty(throwing, "contact", { get() { throw new Error("contact"); } });
const described = api.describeChat(throwing);
assert(described && described.id === "1555@g.us" && described.group === true, "a chat is kept when its name cannot be read");
assert(api.describeChat({ then() {}, id: "1555@c.us", formattedTitle: "Ada" }).id === "1555@c.us", "a chat model with then is still a chat");
assert(api.describeChat({ then() {} }) === null, "a promise is not a chat");
const placed = [
  { token: "false_1@c.us_OLD", at: 1000 },
  { token: "false_1@c.us_MID", at: 2000 },
  { token: "false_1@c.us_NEW", at: 3000 },
];
assert(api.summarySlot(placed, { anchor_token: "MID", window_end_ms: 2000 }) === 1, "the summary stays on the last message it covers");
assert(api.summarySlot([{ token: "false_1@c.us_ALBUM", tokens: ["false_1@c.us_CHILD"], at: 2000 }], { anchor_token: "CHILD", window_end_ms: 2000 }) === 0, "a photo inside a grouped message can anchor the summary card");
assert(api.summarySlot(placed, { anchor_token: "MID", window_end_ms: 4000 }, true) === 2, "a confirmed chat tail places the summary after later media in the covered period");
assert(api.summarySlot(placed, { anchor_token: "missing", window_end_ms: 4000 }, false) === -1, "an unconfirmed historical viewport cannot become the chat tail");
assert(api.summarySlot(placed, { anchor_token: "missing", window_end_ms: 2000 }) === 1, "a missing anchor still stops where later messages begin");
assert(api.summarySlot(placed, { anchor_token: "missing", window_end_ms: 500 }) === -1, "a summary above the loaded messages is not pinned to the bottom");
assert(api.summarySlot([
  { token: "false_1@c.us_A", at: 1000 },
  { token: "false_1@c.us_B", at: 1500 },
], { anchor_token: "gone", window_end_ms: 4000 }) === -1, "a summary below the loaded messages stays hidden");
assert(api.summarySlot(placed, { anchor_token: "NEW", window_end_ms: 3000 }) === 2, "a summary with nothing after it stays on its own message");
assert(api.tailCoversSummary({ at: 3000 }, 3500, 4000, true), "a covered hidden message does not prevent placement at the visible chat tail");
assert(!api.tailCoversSummary({ at: 3000 }, 4500, 4000, true), "a newer cached message prevents a historical summary from moving to the tail");
assert(!api.tailCoversSummary({ at: 3000 }, 3500, 4000, false), "a historical viewport is not treated as the chat tail");
const chatView = { clientHeight: 300, scrollHeight: 1000, scrollTop: 700, overflow: "auto" };
const tailNode = { parentElement: chatView };
globalThis.getComputedStyle = (node) => ({ overflowY: node.overflow || "visible" });
assert(api.atChatBottom(tailNode, chatView), "a scrolling main chat can be at the bottom");
chatView.scrollTop = 500;
assert(!api.atChatBottom(tailNode, chatView), "a scrolling main chat above the bottom remains historical");
chatView.scrollTop = 700;
chatView.scrollHeight = 1200;
chatView.querySelectorAll = () => [{ getBoundingClientRect: () => ({ height: 200 }) }];
assert(api.atChatBottom(tailNode, chatView), "a newly inserted summary does not make its own chat tail disappear");
chatView.scrollTop = 450;
assert(!api.atChatBottom(tailNode, chatView), "scrolling above the added summary still leaves the tail");
const shortView = { getBoundingClientRect: () => ({ top: 0, bottom: 500 }) };
const shortTail = { parentElement: shortView, getBoundingClientRect: () => ({ top: 300, bottom: 400, height: 100 }) };
assert(api.atChatBottom(shortTail, shortView), "a short non-scrolling chat is at the bottom");
function fakeRow(top, bottom) {
  return { getBoundingClientRect() { return { top: top, bottom: bottom, left: 0, right: 100, height: bottom - top, width: 100 }; } };
}
assert(api.nearViewport(fakeRow(100, 200)), "a message on screen is close enough to show its summary");
assert(api.nearViewport(fakeRow(-700, -100)), "a message just above the screen is shown before you reach it");
assert(!api.nearViewport(fakeRow(-5000, -4000)), "a message far above the screen waits until you scroll there");
assert(!api.nearViewport(fakeRow(3000, 3200)), "a message far below the screen waits until you scroll there");
for (const text of ["5 unread messages", "1 UNREAD MESSAGE", "3 mensagens não lidas", "2 mensajes no leídos", "4 הודעות שלא נקראו"]) {
  assert(api.unreadMarkerText(text), "the unread marker is recognized: " + text);
}
assert(!api.unreadMarkerText("Today") && !api.unreadMarkerText("12/20/2026") && !api.unreadMarkerText("unread " + "x".repeat(80)), "dates and long text are not the unread marker");
assert(api.unreadMarkerText("4 непрочитанных сообщения", true) && !api.unreadMarkerText("4 непрочитанных сообщения"), "in other languages only the announced count is the marker");
assert(api.markerCount("5 unread messages") === 5 && api.markerCount("1,234 unread messages") === 1234 && api.markerCount("1.234 mensagens não lidas") === 1234, "the marker's number is read with its separators");
assert(api.markerCount("unread messages") === 0, "a marker without digits has no number");
assert(api.windowBounds("unread", now, 0, now - 5 * hour).start === now - 5 * hour, "a missed range starts where it was told to");
const thisYear = new Date().getFullYear();
const at = (...parts) => new Date(...parts).getTime();
const span = (from, to, more) => api.spanLabel({ window_start_ms: from, window_end_ms: to, ...more }).replace(/\s/g, " ");
assert(span(at(thisYear, 5, 3, 13, 5), at(thisYear, 5, 3, 16, 57)) === "Jun 3, 1:05 PM – 4:57 PM", "a one-day summary writes its date once");
assert(span(at(thisYear, 5, 2, 21, 10), at(thisYear, 5, 3, 16, 57)) === "Jun 2, 9:10 PM – Jun 3, 4:57 PM", "a summary across days dates both ends");
assert(span(at(2020, 5, 3, 13, 5), at(2020, 5, 3, 16, 57)).includes("2020"), "an older year is shown");
assert(span(at(thisYear, 5, 3, 9), at(thisYear, 5, 3, 16), { covered_from_ms: at(thisYear, 5, 3, 12) }).startsWith("Jun 3, 9:00 AM"), "a complete summary covers its whole range");
assert(span(at(thisYear, 5, 3, 9), at(thisYear, 5, 3, 16), { covered_from_ms: at(thisYear, 5, 3, 12), sampled: true }).startsWith("Jun 3, 12:00 PM"), "a partial summary shows only what was covered");
assert(source.includes('item.textContent = "• " + point'), "each summary point is drawn with a bullet");
assert(api.summaryColors(false).bg === "rgba(244,229,249,.90)", "light summary cards use a translucent violet tint");
assert(api.summaryColors(true).bg === "rgba(63,42,72,.90)", "dark summary cards use a translucent violet tint");
assert(source.includes("display:block;margin:3px 0"), "each bullet is on its own line");
assert(source.includes("white-space") || source.includes("whiteSpace"), "a fallback card keeps the line breaks");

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
assert(besideRight.side === "left", "a header menu on the right opens the summary to its left");
assert(!coversMenu(besideRight, rightMenu), "the summary menu does not cover a tall header menu");
assert(onScreen(besideRight, 1280, 800), "the summary menu stays on screen beside a right-hand menu");
const leftMenu = { left: 16, top: 80, right: 280, bottom: 420, width: 264, height: 340 };
const besideLeft = api.placeBesideMenu(leftMenu, 280, 180, 1280, 800);
assert(besideLeft.side === "right", "a header menu on the left opens the summary to its right");
assert(!coversMenu(besideLeft, leftMenu), "the summary menu does not cover a left-hand menu");
const wideMenu = { left: 8, top: 100, right: 1272, bottom: 400, width: 1264, height: 300 };
const belowWide = api.placeBesideMenu(wideMenu, 280, 80, 1280, 800);
assert(belowWide.side === "below", "a full-width header menu uses the free space under it");
assert(!coversMenu(belowWide, wideMenu), "the summary menu under a full-width menu does not cover its rows");

function menuFixture(lang = "en", options = {}) {
  class MenuEl extends El {
    constructor(tag) { super(tag); this.style = {}; this.listeners = {}; }
    replaceChildren() { this.children = []; }
    addEventListener(type, handler) { this.listeners[type] = handler; }
    closest(selector) {
      for (let node = this; node; node = node.parentNode) {
        if (selector === "[data-wr-summary-menu]" && node.getAttribute("data-wr-summary-menu")) return node;
        if (selector === "button, [role='button']" && node.tagName === "button") return node;
      }
      return null;
    }
    getBoundingClientRect() { return { left: 1100, top: 48, right: 1132, bottom: 80, width: 32, height: 32 }; }
  }
  const handlers = {};
  const nativeMenu = { getBoundingClientRect() { return { ...rightMenu, bottom: 448, height: 400 }; } };
  const doc = {
    readyState: "loading",
    documentElement: new MenuEl("html"),
    createElement: (tag) => new MenuEl(tag),
    querySelector: () => null,
    querySelectorAll: () => options.noNativeMenu ? [] : [nativeMenu],
    getElementById: () => null,
    addEventListener(type, handler) { (handlers[type] ||= []).push(handler); },
    dispatchEvent(event) { for (const handler of handlers[event.type] || []) handler(event); },
  };
  const calls = [];
  const holds = [];
  let chat = { id: "1555@c.us", formattedTitle: "Ada" };
  let now = 1000;
  let timer = null;
  const context = {
    location: { origin: "https://web.whatsapp.com" },
    __WR_LANG: lang,
    document: doc,
    WPP: { chat: { getActiveChat: () => chat } },
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn) => { timer = fn; return 1; },
    clearTimeout() {},
    KeyboardEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
    __whatrustMenuHold: (key, held) => holds.push([key, held]),
    __whatrustScheduleOpen(onlyChat, current) {
      const companion = doc.documentElement.children[0];
      calls.push({ onlyChat, current, closed: companion.style.display === "none", escaped: escapes.length });
    },
  };
  const escapes = [];
  if (options.bookmarks) context.__wrBookmarkMenu = (host, current, back) => {
    calls.push({ bookmarkChat: current.id });
    const marker = new MenuEl("div"); marker.textContent = "Bookmark list"; host.appendChild(marker);
    context.bookmarkBack = back;
  };
  doc.addEventListener("keydown", (event) => { if (event.key === "Escape") escapes.push(event.type); });
  context.window = context;
  runInNewContext(source, context);
  const main = new MenuEl("div");
  main.id = "main";
  const header = main.appendChild(new MenuEl("header"));
  const button = header.appendChild(new MenuEl("button"));
  if (options.nestedIcon) {
    const icon = button.appendChild(new MenuEl("span"));
    icon.setAttribute("data-icon", "menu");
    button.querySelectorAll = () => [icon];
  } else button.setAttribute("data-icon", "menu");
  const event = (target, detail = 1) => ({ target, detail, clientX: 1110, clientY: 60, preventDefault() {}, stopPropagation() {} });
  doc.dispatchEvent({ type: options.keyboard ? "click" : "pointerdown", ...event(button, options.keyboard ? 0 : 1) });
  return {
    get companion() { return doc.documentElement.children[0]; }, calls, holds,
    advance() { now += 500; const fn = timer; timer = null; if (fn) fn(); },
    setChat(value) { chat = value; },
    pointer(row) { doc.dispatchEvent({ type: "pointerdown", ...event(row) }); },
    keyboard(row) { row.listeners.click(event(row, 0)); },
    headerPointer() { doc.dispatchEvent({ type: "pointerdown", ...event(button) }); },
    headerKeyboard() { doc.dispatchEvent({ type: "click", ...event(button, 0) }); },
  };
}
const menu = menuFixture();
const rows = menu.companion.children;
assert(rows.length === 2 && rows[0].children[0].textContent === "Create summary" && rows[1].children[0].textContent === "Scheduled messages", "scheduled messages sits immediately below Create summary");
menu.pointer(rows[0]);
const ranges = menu.companion.children;
const panel = ranges[0];
const unitButtons = panel.children[3].children;
const amount = panel.children[5];
assert(panel.children[0].textContent === "Summarize chat" && panel.children[1].textContent.includes("how far back"), "the picker explains its purpose");
assert(unitButtons[0].children[0].textContent === "Hours" && unitButtons[1].children[0].textContent === "Days", "the picker offers two distinct units");
assert(amount.value === "1" && unitButtons[0].getAttribute("aria-pressed") === "true", "hours defaults to one and is selected");
assert(amount.min === "1" && amount.step === "1", "the amount input accepts positive whole numbers");
amount.value = "4";
menu.pointer(unitButtons[1]);
assert(amount.value === "1" && amount.getAttribute("aria-label") === "Number of days" && unitButtons[1].getAttribute("aria-pressed") === "true", "days defaults to one and is clearly selected");
amount.value = "3";
menu.keyboard(unitButtons[0]);
assert(amount.value === "4" && unitButtons[0].getAttribute("aria-pressed") === "true", "switching units preserves each amount and works with the keyboard");
assert(panel.children[7].children[0].textContent === "Create summary", "an explicit create button starts the summary");
assert(panel.children[8].children[0].textContent === "Cancel", "the picker has an explicit cancel action");
menu.pointer(panel.children[8]);
assert(menu.companion.style.display === "none" && menu.holds.at(-1)[1] === false, "cancel closes the picker and releases the menu hold");
const toggleMenu = menuFixture();
toggleMenu.headerPointer();
assert(toggleMenu.companion.style.display === "none" && toggleMenu.holds.at(-1)[1] === false, "clicking the header a second time closes the companion and releases its hold");
toggleMenu.headerPointer();
assert(toggleMenu.companion.style.display === "block", "clicking the header again reopens the companion");
const toggleKeyboard = menuFixture("en", { keyboard: true });
toggleKeyboard.headerKeyboard();
assert(toggleKeyboard.companion.style.display === "none", "keyboard activation also toggles the companion closed");
const nestedMenu = menuFixture("en", { nestedIcon: true, noNativeMenu: true });
nestedMenu.advance();
assert(nestedMenu.companion.style.display === "block" && nestedMenu.companion.children[0].children[0].textContent === "Create summary", "a nested menu icon opens the companion even when the native menu cannot be located");
const keyboardHeader = menuFixture("en", { keyboard: true });
assert(keyboardHeader.companion.children[0].children[0].textContent === "Create summary", "keyboard activation of the header menu opens the companion");
const scheduledMenu = menuFixture();
const scheduledRow = scheduledMenu.companion.children[1];
assert(scheduledRow.tagName === "button" && scheduledRow.type === "button", "the scheduled list entry is a native keyboard accessible button");
scheduledMenu.pointer(scheduledRow);
assert(scheduledMenu.calls.length === 1 && scheduledMenu.calls[0].onlyChat === true && scheduledMenu.calls[0].current.id === "1555@c.us" && scheduledMenu.calls[0].current.name === "Ada", "the entry opens only the captured chat's scheduled messages");
assert(scheduledMenu.calls[0].closed && scheduledMenu.calls[0].escaped === 1 && scheduledMenu.holds.at(-1)[1] === false, "native and companion menus close and release their hold before opening the list");
const keyboardMenu = menuFixture();
keyboardMenu.keyboard(keyboardMenu.companion.children[1]);
assert(keyboardMenu.calls.length === 1, "keyboard activation opens the scheduled list");
const translatedMenu = menuFixture("pt");
assert(translatedMenu.companion.children[1].children[0].textContent === "Mensagens agendadas", "the scheduled list entry is localized in Portuguese");
const switchedMenu = menuFixture();
switchedMenu.setChat({ id: "other@g.us", formattedTitle: "Other" });
switchedMenu.pointer(switchedMenu.companion.children[1]);
assert(switchedMenu.calls.length === 0, "a chat switch does not open another chat's scheduled messages");
const unavailableMenu = menuFixture();
unavailableMenu.setChat(null);
unavailableMenu.pointer(unavailableMenu.companion.children[1]);
assert(unavailableMenu.calls.length === 0, "an unavailable active chat cannot open the account-wide list");
const bookmarkMenu = menuFixture("en", { bookmarks: true });
assert(bookmarkMenu.companion.children[2].children[0].textContent === "Bookmarks", "bookmarks appear in the chat menu");
bookmarkMenu.pointer(bookmarkMenu.companion.children[2]);
assert(bookmarkMenu.calls[0].bookmarkChat === "1555@c.us" && bookmarkMenu.companion.children[0].textContent === "Bookmark list", "bookmarks open for the captured chat");
const switchedBookmarks = menuFixture("en", { bookmarks: true });
switchedBookmarks.setChat({ id: "other@g.us" });
switchedBookmarks.pointer(switchedBookmarks.companion.children[2]);
assert(switchedBookmarks.calls.length === 0, "bookmarks refuse a stale chat menu");

if (failures) {
  console.error(failures + " failed");
  process.exit(1);
}
console.log("summary tests passed");
