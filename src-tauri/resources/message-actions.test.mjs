import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
const window = { __WHATRUST_TEST: true };
vm.runInNewContext(readFileSync(new URL("./message-actions.js", import.meta.url), "utf8"), {
  window, location: { origin: "https://web.whatsapp.com" }
});
const classify = window.__wrMessageActionClassify;
assert.equal(classify("+1 (303) 555-0123").kind, "phone");
assert.equal(classify("orders+test@example.com").kind, "email");
assert.equal(classify("123 Main St, Denver, CO 80202").kind, "address");
const doors = "I don't understand why we kept on going back to this place. We were there in the beginning of October and we found that 2 doors weren't working properly. It didn't close all the way. So now they got it to close and now it's stuck closed.";
assert.equal(classify(doors), null);
assert.equal(classify("2 doors weren't working properly. It didn't close all the way."), null);
const addressesIn = text => [...window.__wrMessageActionAddresses(text)];
assert.deepEqual(addressesIn(doors), []);
assert.deepEqual(addressesIn("2 doors weren't working properly. It didn't close all the way."), []);
assert.deepEqual(addressesIn("We found that 2 doors weren\u2019t working properly. It didn\u2019t close all the way."), []);
assert.deepEqual(addressesIn("123 Main St, Denver, CO 80202"), ["123 Main St, Denver, CO 80202"]);
assert.deepEqual(addressesIn("1600 Pennsylvania Ave, Washington, DC 20500"), ["1600 Pennsylvania Ave, Washington, DC 20500"]);
assert.deepEqual(addressesIn("1600 Pennsylvania, Washington DC, 20500"), ["1600 Pennsylvania, Washington DC, 20500"]);
assert.deepEqual(addressesIn("1600 Pennsylvania, Washington, DC 20500"), ["1600 Pennsylvania, Washington, DC 20500"]);
assert.deepEqual(addressesIn("1600 Pennsylvania, Washington, DC, 20500"), ["1600 Pennsylvania, Washington, DC, 20500"]);
assert.deepEqual(addressesIn("1600 Pennsylvania, Washington DC 20500"), ["1600 Pennsylvania, Washington DC 20500"]);
assert.deepEqual(addressesIn("1600 pennsylvania, washington dc, 20500"), ["1600 pennsylvania, washington dc, 20500"]);
assert.deepEqual(addressesIn("1600 Pennsylvania, Washington, D.C., 20500"), ["1600 Pennsylvania, Washington, D.C., 20500"]);
assert.deepEqual(addressesIn("Meet at 1600 Pennsylvania, Washington DC, 20500 today"), ["1600 Pennsylvania, Washington DC, 20500"]);
assert.deepEqual(addressesIn("350 5th, New York, NY 10118"), ["350 5th, New York, NY 10118"]);
assert.equal(classify("1600 Pennsylvania, Washington DC, 20500").kind, "address");
assert.deepEqual(addressesIn("123 Main St, Denver, CO 80202-1234"), ["123 Main St, Denver, CO 80202-1234"]);
assert.deepEqual(addressesIn("100 Main St, Salt Lake City, UT 84101"), ["100 Main St, Salt Lake City, UT 84101"]);
assert.deepEqual(addressesIn("800 Capitol St, St. Louis, MO 63101"), ["800 Capitol St, St. Louis, MO 63101"]);
assert.deepEqual(addressesIn("123 Oak Way"), ["123 Oak Way"]);
assert.deepEqual(addressesIn("123 Main Street"), ["123 Main Street"]);
assert.deepEqual(addressesIn("456 Ocean Parkway"), ["456 Ocean Parkway"]);
assert.deepEqual(addressesIn("456 Ocean Pkwy"), ["456 Ocean Pkwy"]);
assert.deepEqual(addressesIn("123 A St"), ["123 A St"]);
assert.deepEqual(addressesIn("123 Mt. Vernon Ave"), ["123 Mt. Vernon Ave"]);
assert.deepEqual(addressesIn("123 N. Main St"), ["123 N. Main St"]);
assert.deepEqual(addressesIn("123 St. James St"), ["123 St. James St"]);
assert.deepEqual(addressesIn("123 Martin Luther King Jr Blvd"), ["123 Martin Luther King Jr Blvd"]);
assert.deepEqual(addressesIn("123 O'Brien St"), ["123 O'Brien St"]);
assert.deepEqual(addressesIn("123 O\u2019Brien St"), ["123 O\u2019Brien St"]);
assert.deepEqual(addressesIn("123 5th Ave"), ["123 5th Ave"]);
assert.deepEqual(addressesIn("123 West 5th Street"), ["123 West 5th Street"]);
assert.deepEqual(addressesIn("Meet at 123 Main St today"), ["123 Main St"]);
assert.deepEqual(addressesIn("I'm at 123 Main St. See you there."), ["123 Main St"]);
assert.deepEqual(addressesIn("123 East St. Louis Ave"), ["123 East St. Louis Ave"]);
assert.deepEqual(addressesIn("123 Main St and 456 Oak Ave"), ["123 Main St", "456 Oak Ave"]);
assert.deepEqual(addressesIn("123 Main St AND 456 Oak Ave, Denver, CO 80202"), ["123 Main St", "456 Oak Ave, Denver, CO 80202"]);
assert.deepEqual(addressesIn(doors + " The shop is at 123 Main St, Denver, CO 80202."), ["123 Main St, Denver, CO 80202"]);
assert.equal(classify("https://example.com/3035550123"), null);
assert.equal(classify("2026-11-25"), null);
assert.equal(classify("441234567890"), null);
assert.equal(classify("+44 20 7946 0958").kind, "phone");
console.log("message action recognition passed");

// Simulate WhatsApp removing its menu during pointerdown on a companion button.
const listeners = {};
const scheduled = [];
const opened = [];
let activeMenu = null;
let panel = null;
let rowId = "message-1";
let selectedInsideRow = false;
const row = { contains: node => node === target || selectedInsideRow, isConnected: true, getAttribute: () => rowId };
const target = { textContent: "+1 (303) 555-0123", closest: () => row };
let selectedText = "";
const selectionNode = {};
const selection = () => ({
  anchorNode: selectionNode, focusNode: selectionNode, rangeCount: 1,
  toString: () => selectedText,
  getRangeAt: () => ({ cloneRange: () => ({ startContainer: selectionNode, endContainer: selectionNode, toString: () => selectedText }) })
});
const makeElement = () => ({
  style: {}, children: [], isConnected: true, handlers: {},
  setAttribute() {},
  appendChild(child) { this.children.push(child); },
  addEventListener(name, handler) { this.handlers[name] = handler; },
  getBoundingClientRect() { return { left: 50, top: 50, right: 250, bottom: 90, width: 200, height: 40 }; },
  getClientRects() { return this.isConnected ? [1] : []; },
  contains() { return false; },
  remove() { this.isConnected = false; }
});
const doc = {
  documentElement: { getAttribute: () => "off" },
  body: { appendChild(node) { panel = node; } },
  createElement: makeElement,
  addEventListener(name, fn) { listeners[name] = fn; },
  querySelectorAll() { return activeMenu ? [activeMenu] : []; }
};
const root = {
  __WR_MESSAGE_ACTIONS: true, __WR_LANG: "en", __whatrustLocked: false,
  getSelection: () => null, open: (url) => opened.push(url)
};
class Observer { observe() {} }
vm.runInNewContext(readFileSync(new URL("./message-actions.js", import.meta.url), "utf8"), {
  window: root, document: doc, location: { origin: "https://web.whatsapp.com" },
  MutationObserver: Observer, innerWidth: 900, innerHeight: 600,
  setTimeout: fn => { scheduled.push(fn); return scheduled.length; }, clearTimeout() {}
});
let suppressed = false;
listeners.pointerdown({ target, button: 0, clientX: 50, clientY: 50,
  preventDefault() { suppressed = true; }, stopPropagation() { suppressed = true; } });
assert.equal(suppressed, false, "WhatsApp receives the original gesture");
activeMenu = makeElement();
activeMenu.textContent = "Copy phone number";
activeMenu.closest = () => null;
scheduled.shift()();
scheduled.shift()();
assert.equal(panel.children.length, 1);
assert.equal(panel.style.maxWidth, "calc(100vw - 16px)", "message actions are constrained to the viewport width");
assert.equal(panel.style.maxHeight, "calc(100vh - 16px)", "message actions are constrained to the viewport height");
assert.deepEqual(panel.children.map(child => child.textContent), ["Open dialer"]);
panel.children[0].handlers.pointerdown({ type: "pointerdown", button: 0, preventDefault() {}, stopPropagation() {} });
assert.deepEqual(opened, ["tel:+13035550123"]);
assert.equal(panel.isConnected, false);
assert.equal(activeMenu.isConnected, true, "WhatsApp menu is untouched");
activeMenu = null;
listeners.pointerdown({ target, button: 0, clientX: 50, clientY: 50 });
activeMenu = makeElement();
activeMenu.textContent = "Copy phone number";
activeMenu.closest = () => null;
scheduled.shift()();
scheduled.shift()();
target.textContent = "+1 (303) 555-0199";
panel.children[0].handlers.pointerdown({ type: "pointerdown", button: 0, preventDefault() {}, stopPropagation() {} });
assert.equal(opened.length, 1, "editing the phone number invalidates the old action");
target.textContent = "+1 (303) 555-0123";
console.log("message action menu interaction passed");
activeMenu = makeElement();
activeMenu.textContent = "ReplyReply privatelyCopyReactForward";
activeMenu.closest = () => null;
selectedInsideRow = true;
selectedText = "123 Main St, Denver, CO";
root.getSelection = selection;
listeners.pointerdown({ target, button: 2, clientX: 50, clientY: 50,
  preventDefault() { throw new Error("WhatsApp gesture was suppressed"); },
  stopPropagation() { throw new Error("WhatsApp gesture was suppressed"); } });
assert.equal(scheduled.length, 0, "right-clicking an address does not add a menu");
assert.equal(activeMenu.isConnected, true, "WhatsApp menu remains intact");
console.log("address right-click leaves WhatsApp menu alone");
activeMenu = makeElement();
activeMenu.textContent = "Reply Copy Forward";
activeMenu.closest = () => null;
selectedText = "test+sample@example.com";
listeners.pointerdown({ target, button: 2, clientX: 50, clientY: 50,
  preventDefault() { throw new Error("WhatsApp gesture was suppressed"); },
  stopPropagation() { throw new Error("WhatsApp gesture was suppressed"); } });
scheduled.shift()();
scheduled.shift()();
assert.equal(panel.children[0].textContent, "Compose email");
panel.children[0].handlers.pointerdown({ type: "pointerdown", button: 0, preventDefault() {}, stopPropagation() {} });
assert.equal(opened[1], "mailto:test%2Bsample@example.com");
listeners.pointerdown({ target, button: 2, clientX: 50, clientY: 50 });
scheduled.shift()();
scheduled.shift()();
selectedText = "changed@example.com";
panel.children[0].handlers.pointerdown({ type: "pointerdown", button: 0, preventDefault() {}, stopPropagation() {} });
assert.equal(opened.length, 2, "editing the selected email invalidates the old action");
selectedText = "test+sample@example.com";
listeners.pointerdown({ target, button: 2, clientX: 50, clientY: 50 });
scheduled.shift()();
scheduled.shift()();
rowId = "message-2";
panel.children[0].handlers.pointerdown({ type: "pointerdown", button: 0, preventDefault() {}, stopPropagation() {} });
assert.equal(opened.length, 2, "a recycled message cannot run its old menu action");
listeners.pointerdown({ target, button: 2, clientX: 50, clientY: 50 });
scheduled.shift()();
rowId = "message-3";
const previousPanel = panel;
scheduled.shift()();
assert.equal(panel, previousPanel, "a recycled message cannot show a delayed menu action");
console.log("email action beside existing menu passed");

// Highlighting must leave the original text nodes and native links in place.
const storedHighlights = new Map();
const decorationListeners = {};
const clickedUrls = [];
const checkedDates = [];
const reviewed = [];
let reviewAvailable;
const scans = [];
const observers = [];
const mutations = [];
const decorationTimers = new Map();
let nextDecorationTimer = 0, sessionMonitor, decorationIdentity = "111@c.us";
const scroller = { nodeType: 1, clientHeight: 480, overflowY: "auto", parentElement: null, closest: () => null };
const bodySelector = "[data-id] [data-pre-plain-text] .selectable-text";
function makeBody(text) {
  const body = { nodeType: 1, parentElement: scroller, isConnected: true,
    matches: selector => selector === bodySelector || selector === ".selectable-text",
    querySelectorAll: () => [], closest: selector => selector === bodySelector ? body : null };
  body.text = { nodeType: 3, nodeValue: text, isConnected: true, parentElement: body };
  return body;
}
const visible = makeBody("1600 Pennsylvania Ave, Washington, DC 20500 | 845-285-2800");
const approaching = makeBody("123 Main St | 303-555-0123");
const distant = makeBody("456 Elm St | 202-555-0190");
const rows = [visible, approaching, distant];
let main = { contains: element => element === scroller || rows.includes(element), querySelectorAll: () => rows };
let resize;
class Intersection {
  constructor(callback, options) { this.callback = callback; this.options = options; this.targets = new Set(); observers.push(this); }
  observe(body) { this.targets.add(body); }
  unobserve(body) { this.targets.delete(body); }
  disconnect() { this.targets.clear(); }
  move(...entries) { this.callback(entries.map(([target, isIntersecting]) => ({ target, isIntersecting }))); }
}
class Changes extends Observer {
  constructor(callback) { super(); mutations.push(callback); }
  disconnect() {}
}
const decorationDoc = {
  documentElement: { getAttribute: () => "off", appendChild() {} },
  body: { appendChild() {} },
  createElement: makeElement,
  getElementById: () => main,
  createTreeWalker(body) { scans.push(body); let done = false; return { nextNode() { if (done) return null; done = true; return body.text; } }; },
  createRange() { return { setStart(node, offset) { this.node = node; this.start = offset; }, setEnd(node, offset) { this.end = offset; }, getClientRects() { return [{ left: 10, right: 200, top: 10, bottom: 30 }]; } }; },
  caretRangeFromPoint() { return { startContainer: visible.text, startOffset: 8 }; },
  addEventListener(name, fn) { decorationListeners[name] = fn; },
  querySelectorAll: () => []
};
const decorationWindow = {
  __WR_MESSAGE_ACTIONS: true, CSS: { highlights: storedHighlights }, Highlight: Set, IntersectionObserver: Intersection,
  ResizeObserver: class extends Observer { constructor(callback) { super(); resize = callback; } disconnect() {} },
  getComputedStyle: element => ({ overflowY: element.overflowY || "visible" }), addEventListener() {},
  __wrMediaAccountIdentity: () => decorationIdentity, setInterval(fn) { sessionMonitor = fn; },
  getSelection: () => ({ isCollapsed: true }), open: url => clickedUrls.push(url),
  __wrCalendarActions: {
    matches(text) {
      checkedDates.push(text);
      return {
        found: text.startsWith("December") ? [{ kind: "calendar", start: 0, end: text.length, phrase: text }] : [],
        needsSent: false
      };
    },
    review(match, available) { reviewed.push(match.phrase); reviewAvailable = available; },
    dismiss() {}
  }
};
vm.runInNewContext(readFileSync(new URL("./message-actions.js", import.meta.url), "utf8"), {
  window: decorationWindow, document: decorationDoc, location: { origin: "https://web.whatsapp.com" },
  MutationObserver: Changes, NodeFilter: { SHOW_TEXT: 4 },
  setTimeout: (fn, ms) => { const id = ++nextDecorationTimer; decorationTimers.set(id, { fn, ms }); return id; },
  clearTimeout: id => decorationTimers.delete(id)
});
assert.equal(scans.length, 0, "opening chat only registers bodies, it does not read their text");
assert.equal(observers[0].options.root, scroller, "the margin applies to the inner chat scrollport");
assert.equal(observers[0].options.rootMargin, "480px 0px");
observers[0].move([visible, true], [approaching, true], [distant, false]);
assert.deepEqual(scans, [visible, approaching]);
assert.deepEqual(checkedDates, [visible.text.nodeValue, approaching.text.nodeValue]);
const highlighted = () => [...storedHighlights.get("whatrust-message-actions")].map(range => range.node.nodeValue.slice(range.start, range.end));
assert.deepEqual(highlighted(), ["1600 Pennsylvania Ave, Washington, DC 20500", "845-285-2800", "123 Main St", "303-555-0123"]);
const addressClick = { button: 0, detail: 1, clientX: 30, clientY: 20, target: { closest: selector => selector === "#main [data-id]" ? {} : null }, preventDefault() { throw Error("native action suppressed"); }, stopPropagation() { throw Error("native action suppressed"); } };
decorationListeners.click(addressClick);
assert.deepEqual(clickedUrls, ["https://www.google.com/maps/search/?api=1&query=1600%20Pennsylvania%20Ave%2C%20Washington%2C%20DC%2020500"]);
const originalAddressText = visible.text.nodeValue;
visible.text.nodeValue = "123 Main St";
decorationListeners.click(addressClick);
assert.equal(clickedUrls.length, 1, "an edit invalidates the old address before the mutation observer runs");
visible.text.nodeValue = originalAddressText;
decorationListeners.click({ ...addressClick, clientY: 50 });
assert.equal(clickedUrls.length, 1, "clicks outside the address do not open Maps");
decorationWindow.getSelection = () => ({ isCollapsed: false, toString: () => "selected text" });
decorationListeners.click(addressClick);
assert.equal(clickedUrls.length, 1, "selecting text does not open Maps");

const updateBodies = mutations[0];
distant.text.nodeValue = "789 Walnut Ave";
approaching.text.nodeValue = "125 Main St";
updateBodies([{ type: "characterData", target: distant.text }, { type: "characterData", target: approaching.text }]);
assert.deepEqual(scans, [visible, approaching, approaching], "an edit scans that bubble only if it is in the buffer");
observers[0].move([visible, false], [approaching, false], [distant, true]);
assert.deepEqual(highlighted(), ["789 Walnut Ave"], "a scroll jump only activates the destination and drops previous highlights");
decorationWindow.getSelection = () => ({ isCollapsed: true });
decorationListeners.click(addressClick);
assert.equal(clickedUrls.length, 1, "a scrolled-out address no longer has a click action");
observers[0].move([visible, true]);
assert.deepEqual(scans, [visible, approaching, approaching, distant], "scrolling back reuses matches for unchanged bubbles");
assert.equal(highlighted().length, 3);

const newMessage = makeBody("987 High St");
rows.push(newMessage);
rows.splice(rows.indexOf(approaching), 1);
updateBodies([{ type: "childList", target: scroller, addedNodes: [newMessage], removedNodes: [approaching] }]);
assert.deepEqual([...observers[0].targets], [visible, distant, newMessage]);
assert.equal(scans.length, 4, "a newly loaded offscreen message is registered without parsing it");
scroller.clientHeight = 640;
resize();
assert.equal(observers[1].options.rootMargin, "640px 0px");
observers[0].move([newMessage, true]);
assert.equal(scans.length, 4, "stale intersection notifications are ignored after resize");
observers[1].move([newMessage, true]);
assert.equal(scans.at(-1), newMessage);

visible.text.nodeValue = "December 4, 2026 at 3 PM";
updateBodies([{ type: "characterData", target: visible.text }]);
decorationListeners.click(addressClick);
assert.deepEqual(reviewed, [visible.text.nodeValue], "the exact calendar highlight opens the review");
assert.equal(clickedUrls.length, 1, "review does not launch an external handler");
visible.text.nodeValue = "I don't understand why we kept on going back to this place. We were there in the beginning of October and we found that 2 doors weren't working properly. It didn't close all the way. So now they got it to close and now it's stuck closed.";
updateBodies([{ type: "characterData", target: visible.text }]);
assert.equal(highlighted().some(text => text.includes("doors")), false, "a sentence about doors is not underlined as an address");
assert.equal(highlighted().includes("789 Walnut Ave"), true, "a real street address stays underlined");
assert.equal(highlighted().includes("987 High St"), true, "a real street address stays underlined");

// WhatsApp can reuse one rendered body for another message. A sent-date
// lookup from the previous row must not anchor the replacement's dates.
let sourceId = "false_456@c.us_FIRST";
const sourceRow = { nodeType: 1, getAttribute: () => sourceId, closest: () => null, querySelectorAll: () => [visible] };
const originalContains = main.contains;
main.contains = element => element === sourceRow || originalContains(element);
visible.closest = selector => selector === "[data-id]" ? sourceRow : selector === bodySelector ? visible : null;
let activeScopeChat = "456@c.us";
decorationWindow.WPP = { chat: { getActiveChat: () => ({ id: { _serialized: activeScopeChat } }) } };
const dateReads = [], dateParses = [];
decorationWindow.__wrCalendarActions.matches = (text, lang, sent) => {
  if (text !== "tomorrow at 3 PM") return { found: [], needsSent: false };
  dateParses.push(sent ? sent.toISOString() : null);
  return { found: sent ? [{ kind: "calendar", start: 0, end: text.length, phrase: text }] : [], needsSent: !sent };
};
decorationWindow.__wrCalendarActions.sentDate = () => new Promise(resolve => dateReads.push(resolve));
visible.text.nodeValue = "tomorrow at 3 PM";
updateBodies([{ type: "characterData", target: visible.text }]);
assert.equal(dateReads.length, 1);
sourceId = "false_456@c.us_SECOND";
updateBodies([{ type: "attributes", attributeName: "data-id", target: sourceRow }]);
assert.equal(dateReads.length, 2, "recycling a row starts a new sent-date lookup even if the text is unchanged");
dateReads[0](new Date("2026-01-01T12:00:00Z"));
await Promise.resolve();
assert.equal(dateParses.includes("2026-01-01T12:00:00.000Z"), false, "the previous message's late lookup is ignored");
dateReads[1](new Date("2026-02-01T12:00:00Z"));
await Promise.resolve();
assert.equal(dateParses.at(-1), "2026-02-01T12:00:00.000Z");
decorationListeners.click(addressClick);
assert.equal(reviewAvailable(), true, "the date preview belongs to the current message");
activeScopeChat = "789@c.us";
assert.equal(reviewAvailable(), false, "switching chats invalidates a preview even if the original row remains mounted");
activeScopeChat = "456@c.us";
assert.equal(reviewAvailable(), false, "a preview invalidated by a chat switch stays invalid");
decorationIdentity = "222@c.us";
assert.equal(reviewAvailable(), false, "a login switch immediately invalidates a date preview");
decorationIdentity = "111@c.us";
assert.equal(reviewAvailable(), false, "a switched-away preview does not become valid again");
sourceId = "false_456@c.us_THIRD";
assert.equal(reviewAvailable(), false, "a date preview is invalid as soon as its message is recycled");
updateBodies([{ type: "attributes", attributeName: "data-id", target: sourceRow }]);
assert.equal(dateParses.at(-1), null, "a recycled row does not reuse a completed sent-date lookup");
assert.equal(dateReads.length, 3);
dateReads[2](new Date("2026-03-01T12:00:00Z"));
await Promise.resolve();
assert.equal(dateParses.at(-1), "2026-03-01T12:00:00.000Z");
decorationListeners.click(addressClick);
assert.equal(reviewAvailable(), true);
visible.text.nodeValue = "tomorrow at 4 PM";
assert.equal(reviewAvailable(), false, "editing a message invalidates its old date preview");
sourceId = "false_456@c.us_FOURTH";
visible.text.nodeValue = "tomorrow at 3 PM";
updateBodies([{ type: "characterData", target: visible.text }]);
dateReads[3](null);
await Promise.resolve();
let [retryId, retry] = [...decorationTimers.entries()][0];
assert.equal(retry.ms, 1000, "a temporary missing timestamp schedules a retry");
decorationTimers.delete(retryId); retry.fn();
assert.equal(dateReads.length, 5);
dateReads[4](new Date("2026-04-01T12:00:00Z"));
await Promise.resolve();
assert.equal(dateParses.at(-1), "2026-04-01T12:00:00.000Z", "a later timestamp activates the relative date");
sourceId = "false_456@c.us_FIFTH";
updateBodies([{ type: "attributes", attributeName: "data-id", target: sourceRow }]);
dateReads[5](null);
await Promise.resolve();
assert.equal(decorationTimers.size, 1);
observers[1].move([visible, false]);
assert.equal(decorationTimers.size, 0, "leaving the viewport cancels the pending timestamp retry");
observers[1].move([visible, true]);
dateReads[6](null);
await Promise.resolve();
sourceId = "false_456@c.us_SIXTH";
[retryId, retry] = [...decorationTimers.entries()][0];
decorationTimers.delete(retryId); retry.fn();
assert.equal(dateReads.length, 7, "a recycled row never retries the previous message's lookup");
updateBodies([{ type: "attributes", attributeName: "data-id", target: sourceRow }]);
for (const delay of [1000, 3000, 10000]) {
  dateReads.at(-1)(null);
  await Promise.resolve();
  [retryId, retry] = [...decorationTimers.entries()][0];
  assert.equal(retry.ms, delay);
  decorationTimers.delete(retryId); retry.fn();
}
dateReads.at(-1)(null);
await Promise.resolve();
assert.equal(decorationTimers.size, 0, "timestamp retries are bounded when the message stays unavailable");
sourceId = "false_456@c.us_SEVENTH";
updateBodies([{ type: "attributes", attributeName: "data-id", target: sourceRow }]);
const timedOutRead = dateReads.at(-1);
let [timeoutId, lookupTimeout] = [...decorationTimers.entries()][0];
assert.equal(lookupTimeout.ms, 5000, "a timestamp lookup cannot block retries indefinitely");
decorationTimers.delete(timeoutId); lookupTimeout.fn();
[retryId, retry] = [...decorationTimers.entries()][0];
assert.equal(retry.ms, 1000);
decorationTimers.delete(retryId); retry.fn();
dateReads.at(-1)(new Date("2026-05-01T12:00:00Z"));
await Promise.resolve();
assert.equal(dateParses.at(-1), "2026-05-01T12:00:00.000Z");
timedOutRead(new Date("2026-01-01T12:00:00Z"));
await Promise.resolve();
assert.equal(dateParses.at(-1), "2026-05-01T12:00:00.000Z", "a late lookup cannot replace the newer timestamp");
visible.text.nodeValue = "1600 Pennsylvania Ave";
updateBodies([{ type: "characterData", target: visible.text }]);
sourceId = "false_456@c.us_EIGHTH";
decorationListeners.click(addressClick);
assert.equal(clickedUrls.length, 1, "a recycled message cannot open its previous address before the observer runs");

decorationIdentity = "222@c.us";
decorationListeners.click(addressClick);
assert.equal(clickedUrls.length, 1, "an old address cannot open after a login switch");
sessionMonitor();
assert.equal(observers[1].targets.size, 0, "a login switch drops old message tracking");
main = null;
updateBodies([{ type: "childList", target: decorationDoc.documentElement, addedNodes: [], removedNodes: [] }]);
assert.equal(observers[1].targets.size, 0);
assert.deepEqual(highlighted(), [], "switching away from the chat clears its highlights");
decorationWindow.__wrMessageActionsPrefs(false);
assert.equal(storedHighlights.size, 0);
console.log("address and phone recognition checks nearby messages and caches unchanged results");
let readyCallback;
const earlyDoc = { documentElement: null, addEventListener(name, callback) { assert.equal(name, "DOMContentLoaded"); readyCallback = callback; } };
vm.runInNewContext(readFileSync(new URL("./message-actions.js", import.meta.url), "utf8"), {
  window: {}, document: earlyDoc, location: { origin: "https://web.whatsapp.com" }
});
assert.equal(typeof readyCallback, "function", "initialization waits for the document");
console.log("early injection waits for the document");
