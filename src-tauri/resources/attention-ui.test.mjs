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
    for (const child of children) {
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(name, callback) { this.handlers[name] = callback; }
  querySelector(selector) {
    if (selector === '[aria-pressed="true"]') {
      return descendants(this).find(node => node.attributes["aria-pressed"] === "true") || null;
    }
    return null;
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
