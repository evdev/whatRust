import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./page-watch.js", import.meta.url), "utf8");
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const natives = [], listeners = {};
  const document = { hidden: false, documentElement: { nodeType: 1, closest: () => null }, addEventListener: (name, fn) => { listeners[name] = fn; } };
  const context = {
    location: { origin: "https://web.whatsapp.com" }, document, setTimeout,
    MutationObserver: class {
      constructor(fn) { this.fn = fn; this.pending = []; natives.push(this); }
      observe(node, options) { this.node = node; this.options = options; }
      disconnect() {}
      takeRecords() { const records = this.pending; this.pending = []; return records; }
    },
  };
  context.window = context;
  runInNewContext(source, context);
  const add = (options, fn) => {
    const batches = [];
    const observer = new context.__wrPageObserver(fn || (records => batches.push(records)));
    observer.observe(document.documentElement, { subtree: true, ...options });
    return { observer, batches };
  };
  return { context, document, listeners, natives, add, emit: records => natives[0].fn(records) };
}

// `inside` is the selector of the region holding the node.
const node = (inside, isRoot) => {
  const el = { nodeType: 1 };
  el.closest = selector => inside && selector.includes(inside) ? (isRoot ? el : {}) : null;
  return el;
};
const change = (target, type = "childList", attributeName = null) => ({ type, target, attributeName });

test("all subscribers share one native observer with their combined options", () => {
  const f = fixture();
  f.add({ childList: true });
  f.add({ attributes: true, attributeFilter: ["data-id"] });
  f.add({ characterData: true, attributes: true, attributeFilter: ["hidden", "data-id"] });
  assert.equal(f.natives.length, 1);
  assert.equal(f.natives[0].node, f.document, "the document exists before <html> does");
  assert.deepEqual([...f.natives[0].options.attributeFilter], ["data-id", "hidden"]);
  assert.equal(f.natives[0].options.characterData, true);
});

test("each subscriber receives only the kinds of change it asked for", () => {
  const f = fixture();
  const list = f.add({ childList: true }), ids = f.add({ attributes: true, attributeFilter: ["data-id"] });
  f.emit([change(node()), change(node(), "characterData"), change(node(), "attributes", "data-id"), change(node(), "attributes", "hidden")]);
  assert.deepEqual(list.batches.flat().map(r => r.type), ["childList"]);
  assert.deepEqual(ids.batches.flat().map(r => r.attributeName), ["data-id"]);
});

test("ignored regions skip their contents but not their replacement or a recycled row", () => {
  const f = fixture();
  const sub = f.add({ childList: true, characterData: true, attributes: true, attributeFilter: ["data-id"], wrIgnore: ["composer", "messages"] });
  f.emit([change(node("#main footer"))]);
  const text = { nodeType: 3, parentElement: node("#main footer") };
  f.emit([change(text, "characterData")]);
  f.emit([change(node("#main [data-id]"))]);
  assert.equal(sub.batches.length, 0);
  f.emit([change(node("#main footer", true))]);
  f.emit([change(node("#main [data-id]", true), "attributes", "data-id")]);
  f.emit([change(node("#pane-side"))]);
  assert.equal(sub.batches.length, 3);
});

test("the member list in group info is not the chat list", () => {
  const f = fixture();
  const sub = f.add({ childList: true, wrIgnore: ["chats"] });
  // WhatsApp uses the id twice; only the chat list is inside #side.
  const within = (...selectors) => ({ nodeType: 1, closest: selector => selectors.includes(selector) ? {} : null });
  f.emit([change(within("#pane-side", "#side #pane-side"))]);
  assert.equal(sub.batches.length, 0);
  f.emit([change(within("#pane-side"))]);
  assert.equal(sub.batches.length, 1);
});

test("drawing waits while hidden and catches up once; other work continues", () => {
  const f = fixture();
  const draw = f.add({ childList: true, wrVisible: true }), sync = f.add({ childList: true });
  f.document.hidden = true;
  f.emit([change(node())]);
  f.emit([change(node())]);
  assert.equal(draw.batches.length, 0);
  assert.equal(sync.batches.length, 2, "a hidden account keeps working");
  f.document.hidden = false;
  f.listeners.visibilitychange();
  assert.equal(draw.batches.length, 1);
  assert.equal(draw.batches[0][0].target, f.document.documentElement);
  f.listeners.visibilitychange();
  assert.equal(draw.batches.length, 1, "nothing was missed the second time");
});

test("takeRecords drops only the caller's own records", async () => {
  const f = fixture();
  const one = f.add({ childList: true }), two = f.add({ childList: true });
  f.natives[0].pending = [change(node())];
  assert.equal(one.observer.takeRecords().length, 1);
  await settle();
  assert.equal(one.batches.length, 0);
  assert.equal(two.batches.length, 1);
});

test("a failing subscriber does not stop the others, and disconnect ends delivery", async () => {
  const f = fixture();
  const thrown = [];
  f.context.setTimeout = fn => { try { fn(); } catch (error) { thrown.push(error.message); } };
  f.add({ childList: true }, () => { throw new Error("broken"); });
  const ok = f.add({ childList: true });
  f.emit([change(node())]);
  assert.equal(ok.batches.length, 1);
  assert.deepEqual(thrown, ["broken"]);
  ok.observer.disconnect();
  f.emit([change(node())]);
  assert.equal(ok.batches.length, 1);
});
