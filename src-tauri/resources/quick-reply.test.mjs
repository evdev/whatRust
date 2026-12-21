import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("./quick-reply.js", import.meta.url), "utf8");
const listeners = {};
const timers = new Map();
let nextTimer = 0;
let shortcut;
const events = [];

function element(attributes = {}, rect = {}) {
  const children = [];
  const handlers = {};
  const node = {
    id: attributes.id,
    style: {},
    isConnected: true,
    children,
    handlers,
    appendChild(child) { children.push(child); child.parentElement = this; },
    contains(other) { return this === other || children.some(child => child.contains(other)); },
    getAttribute(name) { return attributes[name] ?? null; },
    getBoundingClientRect() { return rect; },
    setAttribute(name, value) { attributes[name] = value; },
    matches(selector) {
      return selector.split(", ").some(part => ({
        "#main": attributes.id === "main",
        '[role="row"]': attributes.role === "row",
        "[data-id]": "data-id" in attributes,
        "[aria-label]": "aria-label" in attributes,
        "[title]": "title" in attributes,
        "[data-icon]": "data-icon" in attributes,
        button: attributes.tag === "button",
        ".selectable-text": attributes.class === "selectable-text"
      })[part]);
    },
    closest(selector) {
      return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
    },
    querySelectorAll(selector) {
      return children.flatMap(child => [
        ...child.matches(selector) ? [child] : [],
        ...child.querySelectorAll(selector)
      ]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
    addEventListener(type, fn) { handlers[type] = fn; },
    dispatchEvent(event) { events.push({ event, target: this }); }
  };
  return node;
}

const document = {
  documentElement: element(),
  createElement(tag) { return shortcut = element({ tag }); },
  createElementNS(_namespace, tag) { return element({ tag }); },
  querySelector() { return null; },
  getElementById(id) { return this.documentElement.querySelector("#" + id); },
  addEventListener(type, fn) { listeners[type] = fn; }
};
const window = {
  __WR_LANG: "en",
  innerWidth: 1000,
  innerHeight: 600,
  getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", getPropertyValue: () => "" }),
  addEventListener() {}
};
vm.runInNewContext(source, {
  window, document, location: { origin: "https://web.whatsapp.com" },
  MouseEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
  setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer; },
  clearTimeout(id) { timers.delete(id); }
});

function runTimers() {
  for (const [id, fn] of [...timers]) {
    if (timers.delete(id)) fn();
  }
}
function move(from, to) {
  if (from) listeners.mouseout({ target: from, relatedTarget: to });
  listeners.mouseover({ target: to, relatedTarget: from });
}
function messageRow(id, left, top, reactionLeft) {
  const wrapper = element();
  const box = { left, right: left + 60, top, bottom: top + 32 };
  const row = element({ role: "row" }, box);
  const msg = element({ "data-id": id }, box);
  const text = element({ class: "selectable-text" }, box);
  const reaction = element({ tag: "button", "aria-label": "React", title: "React" }, {
    left: reactionLeft, right: reactionLeft + 32, top, bottom: top + 32, width: 32, height: 32
  });
  wrapper.appendChild(row);
  row.appendChild(msg);
  msg.appendChild(text);
  return { wrapper, msg, text, reaction };
}

const main = element({ id: "main" });
const list = element();
document.documentElement.appendChild(main);
main.appendChild(list);
const incoming = messageRow("false_1@c.us_ABC", 30, 40, 100);
const outgoing = messageRow("BAREID", 166, 74, 126);
list.appendChild(incoming.wrapper);
list.appendChild(outgoing.wrapper);
incoming.wrapper.appendChild(incoming.reaction);

move(null, incoming.text);
runTimers();
assert.equal(shortcut.style.display, "flex", "finds a reaction outside the accessible row");
assert.match(shortcut.children[0].children[0].style.cssText, /fill:currentColor/, "the reply icon follows the theme color");
assert.match(shortcut.style.cssText, /background:#fff/, "the icon has a contrasting background");
assert.equal(shortcut.style.left, "136px", "incoming Reply sits to the right of React");
assert.equal(shortcut.style.top, "40px");
const forward = element({ tag: "button", "aria-label": "Forward media" }, {
  left: 136, right: 168, top: 40, bottom: 72, width: 32, height: 32
});
incoming.wrapper.appendChild(forward);
move(incoming.text, outgoing.text);
move(outgoing.text, incoming.text);
runTimers();
assert.equal(shortcut.style.left, "172px", "incoming Reply clears the forward button");
move(incoming.text, forward);
runTimers();
assert.equal(shortcut.style.display, "flex", "Reply stays visible while crossing the forward button");
move(forward, incoming.text);
forward.setAttribute("aria-label", "unrelated");
move(incoming.text, incoming.reaction);
runTimers();
assert.equal(shortcut.style.display, "flex", "Reply stays visible while crossing the reaction control");
move(incoming.reaction, shortcut);
runTimers();
assert.equal(shortcut.style.display, "flex", "Reply stays visible when moving from React to Reply");
move(shortcut, incoming.text);

move(incoming.text, outgoing.text);
assert.equal(shortcut.style.display, "none", "clears Reply from the old row immediately");
runTimers();
assert.equal(shortcut.style.display, "none", "ignores the old reaction while the new one is mounting");
outgoing.wrapper.appendChild(outgoing.reaction);
const outgoingForward = element({ tag: "button", "aria-label": "Forward media" }, {
  left: 90, right: 122, top: 74, bottom: 106, width: 32, height: 32
});
outgoing.wrapper.appendChild(outgoingForward);
runTimers();
assert.equal(shortcut.style.display, "flex");
assert.equal(shortcut.style.top, "74px", "Reply follows the newly hovered message");
assert.equal(shortcut.style.left, "54px", "outgoing Reply clears the forward button to the left");

move(outgoing.text, incoming.text);
move(incoming.text, outgoing.text);
runTimers();
assert.equal(shortcut.style.top, "74px", "rapid moves use the latest hover only");

const click = { preventDefault() {}, stopPropagation() {} };
shortcut.handlers.click(click);
assert.equal(events.length, 1);
assert.equal(events[0].target, outgoing.msg, "clicking Reply quotes the currently hovered message");
assert.equal(events[0].event.type, "dblclick", "uses the direct reply gesture");
assert.equal(events[0].event.detail, 2);
assert.equal(events[0].event.bubbles, true);

move(null, incoming.text);
runTimers();
incoming.msg.setAttribute("data-id", "false_1@c.us_REUSED");
shortcut.handlers.click(click);
assert.equal(events.length, 1, "a recycled row cannot quote a different message");
move(null, incoming.text);
runTimers();
incoming.msg.setAttribute("data-id", "false_1@c.us_REUSED_AGAIN");
listeners.mouseover({ target: incoming.text, relatedTarget: incoming.text });
runTimers();
shortcut.handlers.click(click);
assert.equal(events.length, 2, "a new hover on a recycled row binds the new message");
assert.equal(events[1].target, incoming.msg);

const delayed = messageRow("false_1@c.us_DELAYED", 30, 120, 100);
list.appendChild(delayed.wrapper);
move(null, delayed.text);
for (let i = 0; i < 15; i++) runTimers();
assert.equal(shortcut.style.display, "none", "an absent reaction control hides the shortcut");
delayed.wrapper.appendChild(delayed.reaction);
listeners.mouseover({ target: delayed.text, relatedTarget: delayed.msg });
runTimers();
assert.equal(shortcut.style.display, "flex", "another hover retries after a late reaction control appears");
delayed.reaction.isConnected = false;
delayed.wrapper.children.splice(delayed.wrapper.children.indexOf(delayed.reaction), 1);
const replacement = element({ tag: "button", "aria-label": "React" }, {
  left: 118, right: 150, top: 120, bottom: 152, width: 32, height: 32
});
delayed.wrapper.appendChild(replacement);
listeners.mouseover({ target: delayed.text, relatedTarget: delayed.msg });
runTimers();
assert.equal(shortcut.style.left, "154px", "a replaced reaction control moves the shortcut to its new position");
const edge = messageRow("true_1@c.us_EDGE", 40, 180, 4);
edge.wrapper.appendChild(edge.reaction);
list.appendChild(edge.wrapper);
move(delayed.text, edge.text);
runTimers();
assert.equal(shortcut.style.left, "4px", "the shortcut stays on screen when React is near the left edge");
assert.equal(shortcut.style.top, "144px", "the shortcut moves above the control when there is no space beside it");
move(null, outgoing.text);
runTimers();
window.__whatrustLocked = true;
shortcut.handlers.click(click);
assert.equal(events.length, 2, "a locked window cannot open reply mode");
console.log("quick reply tests passed");
