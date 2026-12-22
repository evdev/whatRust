import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./bookmarks.js", import.meta.url), "utf8").replace(
  "  setInterval(watch, 1000); watch();",
  "  root.testBookmarks = { watch: watch, change: change, jump: jump, entries: function () { return entries; } }; watch();"
);

test("a failed write reloads a list invalidated while bookmarks were opening", async () => {
  let resolveFirst;
  let listCalls = 0;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  const saved = [{ chat_id: "1@c.us", msg_token: "EXISTING123456789", name: "Existing" }];
  const context = {
    location: { origin: "https://web.whatsapp.com", pathname: "/" },
    document: { getElementById: () => null },
    addEventListener() {}, setTimeout, clearTimeout,
    __wrMediaAccountIdentity: () => "account",
    WPP: { chat: { getActiveChat: () => ({ id: "1@c.us" }) } },
    __TAURI__: { core: { invoke(command, { request }) {
      if (request.action === "list") return ++listCalls === 1 ? first : Promise.resolve(saved);
      return Promise.reject(new Error("write failed"));
    } } },
  };
  context.window = context;
  runInNewContext(source, context);
  await assert.rejects(context.testBookmarks.change("add", "1@c.us", { msg_token: "NEW1234567890123" }, "New"));
  resolveFirst([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listCalls, 2);
  assert.equal(context.testBookmarks.entries()[0].name, "Existing");
});

test("a newer jump or replacement connection cancels an older bookmark navigation", async () => {
  for (const replaceConnection of [false, true]) {
    const calls = [], pending = [];
    const context = {
      location: { origin: "https://web.whatsapp.com", pathname: "/" },
      document: { getElementById: () => null }, addEventListener() {},
      setTimeout: () => 1, clearTimeout() {},
      __wrMediaAccountIdentity: () => "account",
      WPP: { isReady: true, chat: { getActiveChat: () => ({ id: "1@c.us" }),
        openChatAt: (chat, id) => { calls.push(id); return new Promise(resolve => pending.push(resolve)); } } },
      __TAURI__: { core: { invoke: async () => [] } },
    };
    context.window = context;
    runInNewContext(source, context);
    const item = token => ({ chat_id: "1@c.us", msg_id: `false_1@c.us_${token}`, msg_token: token });
    context.testBookmarks.jump("1@c.us", item("FIRST"), "account|1@c.us");
    await Promise.resolve(); await Promise.resolve();
    if (replaceConnection) context.WPP = { ...context.WPP, chat: { ...context.WPP.chat } };
    else {
      context.testBookmarks.jump("1@c.us", item("SECOND"), "account|1@c.us");
      await Promise.resolve(); await Promise.resolve();
    }
    pending[0](false);
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.deepEqual(calls, replaceConnection ? ["false_1@c.us_FIRST"] : ["false_1@c.us_FIRST", "false_1@c.us_SECOND"]);
  }
});

test("locking invalidates old lists and lets new writes run without waiting", async () => {
  let finishOldList, finishOldWrite;
  const oldList = new Promise(resolve => { finishOldList = resolve; });
  const oldWrite = new Promise(resolve => { finishOldWrite = resolve; });
  const actions = [];
  let lists = 0, writes = 0;
  const context = {
    location: { origin: "https://web.whatsapp.com", pathname: "/" },
    document: { getElementById: () => null }, addEventListener() {},
    setTimeout, clearTimeout,
    __wrMediaAccountIdentity: () => "account",
    WPP: { chat: { getActiveChat: () => ({ id: "1@c.us" }) } },
    __TAURI__: { core: { invoke(command, { request }) {
      actions.push(request.action);
      if (request.action === "list") return ++lists === 1 ? oldList : Promise.resolve([]);
      return ++writes === 1 ? oldWrite : Promise.resolve([{ name: "New", msg_token: "NEW" }]);
    } } },
  };
  context.window = context;
  runInNewContext(source, context);
  const previous = context.testBookmarks.change("add", "1@c.us", { msg_token: "OLD" }, "Old");
  while (writes < 1) await new Promise(resolve => setImmediate(resolve));
  context.__whatrustLocked = true;
  context.__wrBookmarksLockChanged();
  context.__whatrustLocked = false;
  context.__wrBookmarksLockChanged();
  await context.testBookmarks.change("add", "1@c.us", { msg_token: "NEW" }, "New");
  assert.equal(writes, 2);
  finishOldList([{ name: "Stale list", msg_token: "STALE" }]);
  finishOldWrite([{ name: "Stale write", msg_token: "OLD" }]);
  await assert.rejects(previous, /context_changed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.testBookmarks.entries()[0].name, "New");
  assert.equal(actions.filter(action => action === "add").length, 2);
});

test("locking cancels an in-flight bookmark jump", async () => {
  let finish;
  const calls = [];
  const context = {
    location: { origin: "https://web.whatsapp.com", pathname: "/" },
    document: { getElementById: () => null }, addEventListener() {},
    setTimeout, clearTimeout, __wrMediaAccountIdentity: () => "account",
    WPP: { isReady: true, chat: { getActiveChat: () => ({ id: "1@c.us" }),
      openChatAt: (chat, id) => { calls.push(id); return new Promise(resolve => { finish = resolve; }); } } },
    __TAURI__: { core: { invoke: async () => [] } },
  };
  context.window = context;
  runInNewContext(source, context);
  context.testBookmarks.jump("1@c.us", { msg_id: "false_1@c.us_OLD", msg_token: "OLD" }, "account|1@c.us");
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  context.__whatrustLocked = true;
  context.__wrBookmarksLockChanged();
  context.__whatrustLocked = false;
  context.__wrBookmarksLockChanged();
  finish(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["false_1@c.us_OLD"]);
});

test("the page watcher starts even when the script runs before <html> exists", () => {
  let observed;
  const document = { documentElement: null, getElementById: () => null };
  const context = {
    location: { origin: "https://web.whatsapp.com", pathname: "/" }, document,
    addEventListener() {}, setTimeout: () => 1, clearTimeout() {},
    MutationObserver: class { observe(node) { if (!node) throw new TypeError("not a Node"); observed = node; } },
  };
  context.window = context;
  runInNewContext(source, context);
  assert.equal(observed, document);
  assert.ok(context.testBookmarks, "setup continues past the watcher");
});
