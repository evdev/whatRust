import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// The supplied message timestamp and the parser must share the same Date constructor.
const page = vm.createContext({ location: { origin: "https://web.whatsapp.com" }, window: {}, Date });
for (const script of ["calendar-chrono.js", "calendar-actions.js"]) {
  vm.runInContext(readFileSync(new URL(script, import.meta.url), "utf8"), page);
}
const { matches, sentDate } = page.window.__wrCalendarActions;
const sent = new Date(2026, 10, 26, 9);

function draft(text, lang = "en", reference) {
  const result = matches(text, lang, reference);
  assert.equal(result.found.length, 1, text);
  const event = result.found[0];
  assert.equal(text.slice(event.start, event.end), event.phrase);
  return { ...event.draft };
}

assert.deepEqual(draft("Meet December 4, 2026 at 3 PM"), {
  start: "2026-12-04T15:00:00", end: "2026-12-04T15:30:00", zone: "local"
});
assert.deepEqual(draft("2026-12-04T15:00+02:30"), {
  start: "2026-12-04T15:00:00", end: "2026-12-04T15:30:00", zone: "+02:30"
});
assert.equal(draft("December 4, 2026 at 15:00 UTC").zone, "+00:00");
assert.equal(draft("tomorrow at 3 PM", "en", sent).start, "2026-11-27T15:00:00");
assert.equal(draft("Friday from 3 to 4 PM", "en", sent).end, "2026-11-27T16:00:00");
assert.equal(draft("January 4 at 3 PM", "en", sent).start, "2027-01-04T15:00:00");
assert.equal(draft("amanhã às 15:00", "pt", sent).start, "2026-11-27T15:00:00");
assert.equal(draft("4 de dezembro de 2026 às 15:00 UTC", "pt").zone, "+00:00");
assert.equal(matches("tomorrow at 3 PM", "en").needsSent, true);
assert.equal(matches("tomorrow at 3 PM", "en").found.length, 0);
assert.equal(matches("January 4 at 3 PM", "en").found.length, 0);
for (const text of [
  "12/4 at 3 PM", "Friday at 3", "Friday at 3:00", "just at 3 PM", "December 4, 2026",
  "February 30, 2027 at 3 PM", "December 4, 2026 at 3 PM - 4", "December 4, 2026 at 3 PM PST",
]) {
  assert.equal(matches(text, "en", sent).found.length, 0, text);
}
assert.equal(matches("sexta-feira das 15:00 às 16:00", "pt", sent).found.length, 0);

const due = page.window.__wrAttentionDate;
const sourceTime = Date.parse("2026-11-27T05:00:00Z");
assert.equal(due("Tomorrow at 3 PM", sourceTime, "America/Denver"), Date.parse("2026-11-27T22:00:00Z"));
assert.equal(due("amanhã às 15:00", sourceTime, "America/Denver"), Date.parse("2026-11-27T22:00:00Z"));
assert.equal(due("by Friday", sourceTime, "America/Denver"), null);
assert.equal(due("2026-11-01T01:30", sourceTime, "America/Denver"), null, "repeated wall time");
assert.equal(due("2026-03-08T02:30", sourceTime, "America/Denver"), null, "skipped wall time");

let id = "true_42@g.us_FIXTURE";
page.window.WPP = { chat: { getMessageById: async (key) => {
  assert.equal(key, id);
  return { attributes: { t: sent.getTime() / 1000 } };
} } };
const body = { closest: () => ({ getAttribute: () => id }) };
assert.equal((await sentDate(body)).getTime(), sent.getTime());
const pending = sentDate(body);
id = "false_42@g.us_RECYCLED";
assert.equal(await pending, null, "metadata from a recycled message must not anchor another event");

let resolveLookup, account = "111@c.us";
page.window.__wrMediaAccountIdentity = () => account;
page.window.WPP = { conn: {}, chat: { getMessageById: () => new Promise(resolve => { resolveLookup = resolve; }) } };
id = "true_42@g.us_STABLE";
const switched = sentDate(body);
account = "222@c.us";
resolveLookup({ t: sent.getTime() / 1000 });
assert.equal(await switched, null, "a timestamp from an old login cannot anchor the new login's message");
account = "111@c.us";
const replaced = sentDate(body);
page.window.WPP.conn = {};
resolveLookup({ t: sent.getTime() / 1000 });
assert.equal(await replaced, null, "a timestamp from an old connection is discarded");

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.handlers = {}; this.disabled = false; }
  append(...nodes) { this.children.push(...nodes); }
  attachShadow() { return this.shadow = new Element("shadow"); }
  setAttribute() {}
  addEventListener(name, callback) { this.handlers[name] = callback; }
  focus() {}
  showModal() {}
  close() {}
  remove() { this.removed = true; }
  reportValidity() { return true; }
}
let dialog, calls = [];
page.document = {
  activeElement: new Element("button"),
  createElement: tag => new Element(tag),
  body: { append(element) { dialog = element; } },
};
page.window.__WR_LANG = "en";
page.window.__TAURI__ = { core: { invoke: async (...args) => { calls.push(args); return true; } } };
const event = { draft: { start: "2026-12-04T15:00:00", end: "2026-12-04T15:30:00", zone: "+00:00" } };
let available = true;
page.window.__wrCalendarActions.review(event, () => available);
let form = dialog.children[0].shadow.children.find(node => node.tag === "form");
available = false;
await form.handlers.submit({ preventDefault() {} });
assert.equal(dialog.removed, true, "a stale preview is dismissed when submitted");
assert.equal(calls.length, 0, "a stale preview never reaches the calendar command");
available = true;
page.window.__wrCalendarActions.review(event, () => available);
form = dialog.children[0].shadow.children.find(node => node.tag === "form");
await form.handlers.submit({ preventDefault() {} });
// The event handler starts an asynchronous handoff without returning it.
await new Promise(resolve => setImmediate(resolve));
assert.equal(calls[0][0], "calendar_event", "an unchanged preview can still be exported");
assert.equal(dialog.removed, true);
let finishHandoff;
page.window.__TAURI__.core.invoke = (...args) => { calls.push(args); return new Promise(resolve => { finishHandoff = resolve; }); };
page.window.__wrCalendarActions.review(event, () => available);
const firstDialog = dialog;
form = firstDialog.children[0].shadow.children.find(node => node.tag === "form");
form.handlers.submit({ preventDefault() {} });
const token = calls.at(-1)[1].previewToken;
assert.equal(page.window.__wrCalendarPreviewCurrent(token), true, "the active reviewed preview authorizes the native handoff");
available = false;
assert.equal(page.window.__wrCalendarPreviewCurrent(token), false, "a changed message invalidates the native handoff");
available = true;
page.window.__wrCalendarActions.review(event, () => available);
const nextDialog = dialog;
assert.equal(page.window.__wrCalendarPreviewCurrent(token), false, "an older file picker cannot use a replacement preview");
finishHandoff(true);
await new Promise(resolve => setImmediate(resolve));
assert.equal(nextDialog.removed, undefined, "the older result cannot dismiss the replacement preview");
console.log("calendar recognition and sent timestamps passed");
