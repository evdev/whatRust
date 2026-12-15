import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

class Style {
  values = new Map();
  setProperty(name, value, priority = "") { this.values.set(name, { value: String(value), priority }); }
  getPropertyValue(name) { return this.values.get(name)?.value || ""; }
  getPropertyPriority(name) { return this.values.get(name)?.priority || ""; }
  removeProperty(name) { this.values.delete(name); }
}
class Menu {
  constructor(left, top, width, height) {
    Object.assign(this, { left, top, width, height, style: new Style(), isConnected: true, shown: true });
  }
  getClientRects() { return this.shown ? [this.getBoundingClientRect()] : []; }
  getBoundingClientRect() {
    const match = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(this.style.getPropertyValue("transform"));
    const left = this.left + (match ? Number(match[1]) : 0);
    const top = this.top + (match ? Number(match[2]) : 0);
    const width = Math.min(this.width, parseFloat(this.style.getPropertyValue("max-width")) || Infinity);
    const height = Math.min(this.height, parseFloat(this.style.getPropertyValue("max-height")) || Infinity);
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
  querySelector(selector) { return selector === "[data-id]" ? null : {}; }
  closest() { return null; }
  contains(target) { return target === this; }
}
const listeners = {}, windowListeners = {}, timers = new Map();
let menus = [], nextTimer = 0, now = 1000;
const document = {
  querySelectorAll: () => menus,
  addEventListener: (name, callback) => { (listeners[name] ||= []).push(callback); }
};
const window = {
  location: { origin: "https://web.whatsapp.com" }, innerWidth: 400, innerHeight: 300,
  getComputedStyle: () => ({ transform: "none", maxWidth: "none", maxHeight: "none" }),
  addEventListener: (name, callback) => { (windowListeners[name] ||= []).push(callback); }
};
const context = { window, document, Date: class extends Date { static now() { return now; } },
  setTimeout: fn => { const id = ++nextTimer; timers.set(id, fn); return id; },
  clearTimeout: id => timers.delete(id) };
vm.runInNewContext(readFileSync(new URL("./context-menu-bounds.js", import.meta.url), "utf8"), context);
function emit(group, type, event = {}) { for (const handler of group[type] || []) handler(event); }
function tick() { const [id, fn] = timers.entries().next().value; timers.delete(id); fn(); }
function within(menu) {
  const r = menu.getBoundingClientRect();
  assert(r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight, JSON.stringify(r));
}
function open(menu, x, y) {
  emit(listeners, "contextmenu", { clientX: x, clientY: y });
  menus.push(menu);
  tick();
}
const rightBottom = new Menu(350, 250, 200, 180);
rightBottom.style.setProperty("overflow-y", "hidden", "important");
open(rightBottom, 390, 290);
within(rightBottom);
assert.equal(rightBottom.style.getPropertyValue("overflow-y"), "auto");
window.innerWidth = 220; window.innerHeight = 130;
emit(windowListeners, "resize");
within(rightBottom);
assert.equal(rightBottom.style.getPropertyValue("max-height"), "114px", "tall menus can scroll");
rightBottom.shown = false;
tick();
assert.equal(rightBottom.style.getPropertyValue("overflow-y"), "hidden", "native styles are restored on close");
assert.equal(rightBottom.style.getPropertyPriority("overflow-y"), "important");
assert.equal(rightBottom.style.getPropertyValue("transform"), "");
menus = []; window.innerWidth = 400; window.innerHeight = 300;
const topLeft = new Menu(-50, -70, 200, 180);
open(topLeft, 5, 5);
within(topLeft);
emit(listeners, "keydown", { key: "Escape" });
assert.equal(topLeft.style.getPropertyValue("transform"), "");
menus = [];
const existing = new Menu(10, 10, 180, 90);
menus.push(existing);
const fresh = new Menu(370, 260, 700, 600);
open(fresh, 395, 290);
within(fresh);
assert.equal(existing.style.getPropertyValue("max-width"), "", "a previously open menu is not changed");
assert.equal(fresh.style.getPropertyValue("max-width"), "384px");
assert.equal(fresh.style.getPropertyValue("max-height"), "284px");
emit(listeners, "pointerdown", { button: 0, target: {} });
assert.equal(fresh.style.getPropertyValue("max-width"), "", "outside clicks restore the menu");
menus = [];
const reused = new Menu(350, 250, 180, 160);
open(reused, 390, 290);
within(reused);
emit(listeners, "contextmenu", { clientX: 390, clientY: 290 });
tick();
within(reused);
assert.notEqual(reused.style.getPropertyValue("transform"), "", "a second right-click can reuse the same menu element");
reused.style.setProperty("overflow-y", "scroll");
reused.style.setProperty("transform", "translate(12px, 14px)");
emit(listeners, "keydown", { key: "Escape" });
assert.equal(reused.style.getPropertyValue("overflow-y"), "scroll", "dismissal keeps a newer WhatsApp style");
assert.equal(reused.style.getPropertyValue("transform"), "translate(12px, 14px)", "dismissal keeps a newer WhatsApp position");
menus = [];
const veryWide = new Menu(300, 200, 1000, 200);
open(veryWide, 390, 290);
within(veryWide);
assert.equal(veryWide.style.getPropertyValue("max-width"), "384px", "menus wider than 800 pixels are detected and constrained");
emit(listeners, "keydown", { key: "Escape" });
console.log("WhatsApp context menu bounds passed");
