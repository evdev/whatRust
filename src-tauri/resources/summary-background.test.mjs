import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./summary.js", import.meta.url), "utf8").replace(
  '  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);',
  '  root.testSummary = { start: start, watchChat: watchChat, entries: function () { return entries; } };\n  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);'
);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

function fixture() {
  class Element {
    constructor() { this.children = []; this.style = {}; this.attrs = {}; }
    setAttribute(key, value) { this.attrs[key] = value; }
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; }
    replaceChildren() { this.children = []; }
    addEventListener(type, callback) { this[type] = callback; }
  }
  const document = {
    readyState: "loading", documentElement: new Element(), body: null,
    createElement: () => new Element(), getElementById: () => null,
    querySelector: () => null, addEventListener() {},
  };
  let chat = { id: "1@c.us", formattedTitle: "Ada" };
  const history = deferred();
  const model = deferred();
  const calls = [];
  let stored = [];
  let page = 0;
  const context = {
    document, location: { origin: "https://web.whatsapp.com" }, __WR_LANG: "en",
    setTimeout, clearTimeout, setInterval,
    WPP: { chat: { getActiveChat: () => chat, getMessages: () => ++page === 1 ? history.promise : Promise.resolve([]) } },
    __TAURI__: { core: { invoke(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === "summarize_chat") return model.promise;
      if (cmd === "chat_summary_save") {
        stored = [{ id: "cs-1", chat_id: "1@c.us", range: "1h", points: ["Saved"], updated_at: 1 }];
        return Promise.resolve(stored[0]);
      }
      if (cmd === "chat_summaries") return Promise.resolve(stored.filter((item) => item.chat_id === args.chat_id));
      return Promise.resolve();
    } } },
  };
  context.window = context;
  runInNewContext(source, context);
  const api = context.testSummary;
  api.watchChat();
  return {
    api, history, model, calls, document,
    switchTo(value) { chat = value; api.watchChat(); },
    card() { return document.documentElement.children.find((el) => el.id === "__whatrust_summary_card"); },
    message() { return { id: "false_1@c.us_A", t: Math.floor(Date.now() / 1000) - 60, type: "chat", body: "Hello" }; },
  };
}

test("navigation during collection and generation still saves to the original chat", async () => {
  const f = fixture();
  f.api.start({ id: "1@c.us", name: "Ada", group: false }, "1h");
  f.switchTo({ id: "2@c.us", formattedTitle: "Ben" });
  assert.equal(f.card().style.display, "none");
  f.history.resolve([f.message()]);
  await flush();
  assert.equal(f.calls.find((call) => call.cmd === "summarize_chat").args.chat_id, "1@c.us");
  assert.equal(f.card().style.display, "none", "progress does not appear in another chat");
  f.switchTo({ id: "1@c.us", formattedTitle: "Ada" });
  assert.equal(f.card().children[0].textContent, "Summarizing…");
  f.switchTo({ id: "2@c.us", formattedTitle: "Ben" });
  f.model.resolve(42);
  await flush();
  assert.equal(f.calls.find((call) => call.cmd === "chat_summary_save").args.draftId, 42);
  assert.equal(f.card().style.display, "none");
  f.switchTo({ id: "1@c.us", formattedTitle: "Ada" });
  await flush();
  assert.equal(f.api.entries().find((entry) => entry.id === "cs-1").points[0], "Saved");
});

test("cancel after returning prevents saving a pending refresh", async () => {
  const f = fixture();
  f.api.start({ id: "1@c.us", name: "Ada", group: false }, "1h");
  f.history.resolve([f.message()]);
  await flush();
  f.switchTo({ id: "2@c.us", formattedTitle: "Ben" });
  f.switchTo({ id: "1@c.us", formattedTitle: "Ada" });
  f.card().children[1].children[0].click({ preventDefault() {}, stopPropagation() {} });
  f.model.resolve(42);
  await flush();
  assert.equal(f.calls.some((call) => call.cmd === "chat_summary_save"), false);
});
