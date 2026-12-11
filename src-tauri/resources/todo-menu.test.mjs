import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Expose the live controller inside the VM; production code remains unchanged.
const source = readFileSync(new URL("./todo.js", import.meta.url), "utf8").replace(
  '  if (document.readyState === "loading")',
  '  root.__menuTest = { armMenuWatch, stopMenuWatch, showCompanionAtPoint, state: function () { return { pending, companion }; } };\n  if (document.readyState === "loading")'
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
  appendChild(node) { this.children.push(node); node.parentElement = this; return node; }
  replaceChildren() { this.children = []; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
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
  MutationObserver: class { observe() {} disconnect() {} },
  setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); }, setInterval() {} };
vm.runInNewContext(source, context);
const api = root.__menuTest;
const emit = (group, type, event) => (group[type] || []).forEach(fn => fn(event));
const extract = { msg_id: "false_1@c.us_ABC", msg_token: "ABC", from_me: false };
const event = (target, extra = {}) => ({ target, button: 0, detail: 1, preventDefault() {}, stopPropagation() {}, ...extra });
api.armMenuWatch(extract, 100, 100, true);
api.showCompanionAtPoint();
let panel = api.state().companion;
assert.equal(panel.style.display, "block");
assert.equal(panel.children.length, 4);
emit(listeners, "keydown", event(panel, { key: "Escape" }));
assert.equal(panel.style.display, "none", "Escape dismisses the custom menu");
assert.equal(api.state().pending, null);
assert.deepEqual(holds.at(-1), ["todo", false]);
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
console.log("message menu lifecycle passed");
