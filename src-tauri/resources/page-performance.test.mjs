import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

test("device icons rescan only for conversation changes and scrolling", () => {
  const listeners = {};
  const timers = [];
  let observer, observedOptions;
  const main = { contains: node => !!node.inChat, querySelectorAll: () => [] };
  const document = {
    documentElement: {},
    getElementById: () => main,
    addEventListener: (name, fn) => { listeners[name] = fn; },
  };
  const context = {
    location: { origin: "https://web.whatsapp.com" }, document,
    setTimeout: fn => { timers.push(fn); },
    MutationObserver: class { constructor(fn) { observer = fn; } observe(node, options) { observedOptions = options; } },
  };
  context.window = context;
  runInNewContext(readFileSync(new URL("./device.js", import.meta.url), "utf8"), context);
  assert.equal(observedOptions.attributes, true);
  assert.ok(observedOptions.attributeFilter.includes("data-id"), "recycled message IDs are observed");
  assert.equal(observedOptions.characterData, true, "timestamp text changes are observed");
  observer([{ target: { inChat: false, contains: () => false } }]);
  listeners.scroll({ target: { inChat: false } });
  assert.equal(timers.length, 0, "group info changes and scrolling do not scan messages");
  observer([{ target: { inChat: true } }]);
  assert.equal(timers.length, 1, "message changes still trigger a scan");
  timers.shift()();
  listeners.scroll({ target: { inChat: true, querySelector: () => ({}) } });
  assert.equal(timers.length, 1, "scrolling the message list still triggers a scan");
  timers.shift()();
  observer([{ target: { contains: node => node === main } }]);
  assert.equal(timers.length, 1, "replacing the conversation still triggers a scan");
});

test("summary placement ignores unrelated DOM changes", () => {
  const listeners = {};
  const timers = [];
  let observer;
  const main = { contains: node => !!node.inChat, querySelectorAll: () => [] };
  const document = {
    readyState: "loading", documentElement: {},
    getElementById: () => main,
    addEventListener: (name, fn) => { listeners[name] = fn; },
  };
  const context = {
    location: { origin: "https://web.whatsapp.com" }, document,
    WPP: { isReady: true, chat: { getActiveChat: () => null } },
    setTimeout: fn => { timers.push(fn); }, setInterval() {},
    MutationObserver: class { constructor(fn) { observer = fn; } observe() {} },
  };
  context.window = context;
  runInNewContext(readFileSync(new URL("./summary.js", import.meta.url), "utf8"), context);
  listeners.DOMContentLoaded();
  observer([{ target: { inChat: false, contains: () => false } }]);
  assert.equal(timers.length, 0, "group info updates do not repaint message summaries");
  observer([{ target: { inChat: true } }]);
  assert.equal(timers.length, 1, "message changes still repaint summaries");
  timers.shift()();
  observer([{ target: { contains: node => node === main } }]);
  assert.equal(timers.length, 1, "replacing the conversation still repaints summaries");
});

test("stand-in placement watches conversation and sidebar changes", () => {
  const timers = [];
  let observer;
  const main = { contains: node => !!node.inChat, querySelectorAll: () => [] };
  const side = { contains: node => !!node.inSide, querySelector: () => null };
  const document = {
    body: {}, addEventListener() {},
    getElementById: id => id === "main" ? main : id === "pane-side" ? side : null,
  };
  const context = {
    location: { origin: "https://web.whatsapp.com" }, document,
    addEventListener() {}, setTimeout: fn => { timers.push(fn); }, setInterval() {}, clearInterval() {},
    MutationObserver: class { constructor(fn) { observer = fn; } observe() {} },
  };
  context.window = context;
  runInNewContext(readFileSync(new URL("./autoreply.js", import.meta.url), "utf8"), context);
  observer([{ target: { contains: () => false } }]);
  assert.equal(timers.length, 0, "group info changes do not rescan stand-in marks");
  observer([{ target: { inChat: true } }]);
  assert.equal(timers.length, 1, "conversation changes still trigger placement");
  timers.shift()();
  observer([{ target: { inSide: true } }]);
  assert.equal(timers.length, 1, "sidebar selection changes can still update the fallback chat");
  timers.shift()();
  observer([{ target: { contains: node => node === main } }]);
  assert.equal(timers.length, 1, "replacing the conversation still triggers placement");
});

test("the integration adapter reads the message list once per refresh", () => {
  let scans = 0, observer;
  const timers = [];
  const main = { querySelectorAll: () => { scans++; return []; } };
  const document = {
    body: {}, documentElement: {},
    getElementById: id => id === "main" ? main : null,
    querySelectorAll: () => [], addEventListener() {},
  };
  const context = {
    __WHATRUST_WINDOWS__: true, __WHATRUST_NO_OVERLAY: true,
    location: { origin: "https://web.whatsapp.com" }, document,
    __TAURI__: { core: { invoke: async () => null } },
    addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({ matches: false }),
    setTimeout: fn => { timers.push(fn); return timers.length; }, setInterval() {},
    MutationObserver: class { constructor(fn) { if (!observer) observer = fn; } observe() {} takeRecords() {} },
  };
  context.window = context;
  runInNewContext(readFileSync(new URL("./integration.js", import.meta.url), "utf8"), context);
  assert.equal(scans, 1, "startup shares one message-list read between reporting and the adapter");
  observer([{ target: {} }]);
  timers.shift()();
  assert.equal(scans, 2, "later refreshes also read the message list once");
});
