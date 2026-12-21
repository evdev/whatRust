import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.handlers = {};
    this.textContent = "";
    this.scrollTop = 0;
  }
  append(...children) {
    for (const child of children) this.insertBefore(child, null);
  }
  get firstElementChild() { return this.children[0] || null; }
  get nextElementSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] || null; }
  get childElementCount() { return this.children.length; }
  get isConnected() { return !!this.parentNode?.isConnected || this.root === true; }
  insertBefore(child, next) {
    child.remove();
    child.parentNode = this;
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceChildren(...children) { for (const child of [...this.children]) child.remove(); this.append(...children); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(name, callback) { this.handlers[name] = callback; }
  querySelector(selector) {
    return descendants(this).slice(1).find(node => selector.split(",").includes(node.tag)) || null;
  }
  focus() {}
}
function descendants(node) { return [node, ...node.children.flatMap(descendants)]; }

for (const [language, history, resolved, reopen] of [
  ["en", "History", "Resolved automatically", "Reopen"],
  ["pt", "Histórico", "Resolvido automaticamente", "Reabrir"],
]) {
  const calls = [];
  const root = {
    __WHATRUST_TEST: true,
    __WR_LANG: language,
    __TAURI__: { core: { invoke: async (command, args) => { calls.push({ command, args }); } } },
    dispatchEvent() {},
  };
  const document = { createElement: tag => new Element(tag), addEventListener() {} };
  runInNewContext(readFileSync(new URL("./attention.js", import.meta.url), "utf8"), {
    window: root, document, location: { origin: "https://web.whatsapp.com" },
    setTimeout, clearTimeout, Event: class {},
  });
  const api = root.__whatrustAttentionApi;
  api.setSnapshot({ enabled: true, awake: true, key_configured: true, items: [{
    id: "item", state: "done", auto_resolved: true, state_version: 4, kind: "reply",
    title: "Send invoice", message: { chat_id: "123@c.us", msg_id: "source", snippet: "Send invoice" },
    resolution_message: { chat_id: "123@c.us", msg_id: "reply", snippet: "Here is the invoice." },
  }] });
  const slot = new Element("div");
  api.mount(slot, { close() {}, toast() {}, activeChat: () => null,
    openMessage() {}, openChat() {}, openDestination() {} });
  descendants(slot).find(node => node.textContent === history).handlers.click();
  assert.ok(descendants(slot).some(node => node.textContent === resolved));
  assert.ok(descendants(slot).some(node => node.textContent === "Here is the invoice."));
  descendants(slot).find(node => node.textContent === reopen).handlers.click();
  await Promise.resolve();
  await Promise.resolve();
  const action = calls.find(call => call.command === "attention_action");
  assert.equal(action.args.action, "reopen");
  assert.equal(action.args.expected_version, 4);
}

{
  const calls = [];
  const root = { __WHATRUST_TEST: true, __WR_LANG: "en", dispatchEvent() {},
    __TAURI__: { core: { invoke: async (command, args) => { calls.push({ command, args }); } } } };
  const document = { createElement: tag => new Element(tag), addEventListener() {} };
  runInNewContext(readFileSync(new URL("./attention.js", import.meta.url), "utf8"), {
    window: root, document, location: { origin: "https://web.whatsapp.com" }, setTimeout, clearTimeout, Event: class {},
  });
  const api = root.__whatrustAttentionApi;
  const item = (id, source, rank) => ({ id, rank, state: "review", state_version: 1, kind: "reply", title: id,
    message: { chat_id: "123@c.us", msg_id: source, snippet: source } });
  const first = item("first", "source A", 3);
  const second = item("second", "source B", 1);
  const similar = item("similar", "source B", 1);
  const state = { enabled: true, awake: true, key_configured: true, items: [first, second, similar] };
  api.setSnapshot(state);
  const slot = new Element("div");
  slot.root = true;
  api.mount(slot, { close() {}, toast() {}, activeChat: () => null, openMessage() {}, openChat() {}, openDestination() {} });
  const find = text => descendants(slot).find(node => node.textContent === text);
  const review = find("Review (2)");
  const oldCard = find("first").parentNode;
  const positive = descendants(oldCard).find(node => node.getAttribute("aria-label") === "Useful");
  const negative = descendants(oldCard).find(node => node.getAttribute("aria-label") === "Not useful");
  assert.equal(positive.parentNode, negative.parentNode);
  assert.ok(descendants(positive.parentNode).some(node => node.textContent === "More options"));
  assert.equal(positive.parentNode.children.at(-1), negative);
  assert.equal(positive.getAttribute("aria-pressed"), "false");
  assert.equal(find("OpenAI Luna"), undefined);
  api.setSnapshot({ ...state, coverage: "partial" });
  assert.equal(find("Partial coverage. Some messages are still unavailable."), undefined);
  api.setSnapshot({ ...state, pause: "offline" });
  assert.ok(find("WhatsApp is offline. Checks resume after reconnecting."));
  api.setSnapshot(state);
  assert.equal(find("WhatsApp is offline. Checks resume after reconnecting."), undefined);
  const expandable = find("See suggestions").parentNode;
  expandable.open = true;
  expandable.handlers.toggle();
  const body = oldCard.parentNode.parentNode;
  body.scrollTop = 100;
  api.setSnapshot({ ...state, pending: 2, items: structuredClone(state.items) });
  assert.equal(find("first").parentNode, oldCard, "status changes preserve unrelated cards");
  assert.equal(find("Review (2)"), review, "refresh preserves tab controls");
  api.setSnapshot({ ...state, items: [{ ...first, rank: 0 }, second, similar] });
  assert.equal(find("first").parentNode, oldCard, "a rank-only change moves the existing card");
  assert.equal(body.children[0], oldCard.parentNode, "rank changes do not override chronological order");
  assert.equal(find("See suggestions").parentNode, expandable);
  assert.equal(body.scrollTop, 100);
  api.setSnapshot({ ...state, items: [{ ...first, title: "updated", state_version: 2 }, second, similar] });
  assert.equal(oldCard.isConnected, false);
  assert.equal(find("See suggestions").parentNode, expandable, "another card's update preserves expanded suggestions");
  assert.equal(expandable.open, true);
  descendants(find("updated").parentNode).find(node => node.textContent === "Done").handlers.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.find(call => call.command === "attention_action").args.expected_version, 2);
  api.setSnapshot({ ...state, items: [second, similar] });
  assert.equal(find("updated"), undefined, "a removed item leaves the list");
  assert.equal(calls.some(call => call.command === "attention_checks"), false);
  assert.equal(find("Checks"), undefined, "Checks is not a top-level tab");
  find("Waiting").handlers.click();
  assert.ok(find("Snoozed items and items waiting on someone appear here. They move to Inbox when their scheduled time arrives."));
  find("Preferences").handlers.click();
  assert.equal(calls.some(call => call.command === "attention_checks"), false);
  find("Checks").handlers.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.filter(call => call.command === "attention_checks").length, 1);
  find("← Preferences").handlers.click();
  assert.ok(find("Checks"));
}

for (const [label, expected] of [["Useful", "useful"], ["Not useful", "not_useful"]]) {
  const calls = [];
  const root = { __WHATRUST_TEST: true, __WR_LANG: "en", dispatchEvent() {},
    __TAURI__: { core: { invoke: async (command, args) => { calls.push({ command, args }); } } } };
  const document = { createElement: tag => new Element(tag), addEventListener() {} };
  runInNewContext(readFileSync(new URL("./attention.js", import.meta.url), "utf8"), {
    window: root, document, location: { origin: "https://web.whatsapp.com" }, setTimeout, clearTimeout, Event: class {},
  });
  root.__whatrustAttentionApi.setSnapshot({ enabled: true, key_configured: true, items: [{
    id: "vote", state: "review", state_version: 3, kind: "reply", title: "Reply",
  }] });
  const slot = new Element("div");
  root.__whatrustAttentionApi.mount(slot, { close() {}, toast() {}, activeChat: () => null });
  descendants(slot).find(node => node.getAttribute("aria-label") === label).handlers.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.find(call => call.command === "attention_action").args.action, expected);
}

{
  const root = { __WHATRUST_TEST: true, __WR_LANG: "en", dispatchEvent() {},
    __TAURI__: { core: { invoke: async () => {} } } };
  const document = { createElement: tag => new Element(tag), addEventListener() {} };
  runInNewContext(readFileSync(new URL("./attention.js", import.meta.url), "utf8"), {
    window: root, document, location: { origin: "https://web.whatsapp.com" }, setTimeout, clearTimeout, Event: class {},
  });
  const item = (id, chat, sender, time, title, snippet) => ({ id, state: "review", kind: "reply", title,
    message: { chat_id: chat, chat_name: chat, msg_id: id, sender, msg_epoch: time, snippet } });
  root.__whatrustAttentionApi.setSnapshot({ enabled: true, key_configured: true, items: [
    item("old", "A", "Zoe", 1000, "Same message", "Same message"),
    item("new", "A", "Amy", 3000, "A distinct title", "New message"),
    item("middle", "B", "Bob", 2000, "Middle", "Middle message"),
    item("long", "C", "Cat", 4000, "A long repeated excerpt", "A long repeated excerpt followed by the rest of the message"),
  ] });
  const slot = new Element("div"); slot.root = true;
  root.__whatrustAttentionApi.mount(slot, { close() {}, toast() {}, activeChat: () => null });
  const body = descendants(slot).find(node => node.className === "body");
  const ids = () => body.children.map(section => descendants(section).find(node => node.getAttribute("data-attention-id"))?.getAttribute("data-attention-id"));
  assert.deepEqual(ids(), ["long", "new", "middle", "old"], "newest first across chats by default");
  assert.equal(descendants(slot).filter(node => node.textContent === "A long repeated excerpt").length, 0, "an excerpt repeated inside the message is not rendered twice");
  assert.equal(descendants(slot).filter(node => node.textContent === "Same message").length, 1, "identical title and message appear once");
  assert.ok(descendants(slot).some(node => node.textContent === "A distinct title"));
  const select = descendants(slot).find(node => node.tag === "select");
  select.value = "oldest"; select.handlers.change();
  assert.deepEqual(ids(), ["old", "middle", "new", "long"]);
  select.value = "sender"; select.handlers.change();
  assert.deepEqual(ids(), ["new", "middle", "long", "old"]);
}
