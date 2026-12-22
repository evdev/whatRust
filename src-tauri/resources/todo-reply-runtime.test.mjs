import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./todo.js", import.meta.url), "utf8")
  .replace("  function applySignal(signal) {", "  function applySignal(signal) { root.testSignals.push(signal); return;")
  .replace("  root.__whatrustTodoAlarm = function (payload) {",
    "  root.testReply = { arm: armReplyWatch, catchup: runCatchup, clearWatch: clearWatch, flushClears: flushClears, syncStars: syncStars, withExtract: withExtract, setItems: value => { items = value; boundTodoIdentity = replyIdentity() || ''; boundTodoFingerprint = '1'; messageOwners = Object.fromEntries(value.map(item => [item.id, [1]])); }, setStars: value => { stars = value; } }; return;\n  root.__whatrustTodoAlarm = function (payload) {");

function fixture(getMessages, options = {}) {
  const handlers = {}, signals = [];
  const document = { getElementById: () => null, querySelector: () => null };
  const root = { location: { origin: "https://web.whatsapp.com", pathname: "/" }, document, testSignals: signals,
    WPP: { isReady: true, on(name, fn) { (handlers[name] ||= []).push(fn); },
      chat: { get: () => null, getMessages } },
    __TAURI__: { core: { invoke: options.invoke || (async () => ({})) } },
  };
  if (options.identity) root.__wrStandinAccountIdentity = options.identity;
  root.window = root;
  runInNewContext(source, { window: root, document, setTimeout: () => 1, clearTimeout() {} });
  return { root, api: root.testReply, handlers, signals };
}

const watch = id => ({ id, kind: "waiting", done: false, message: { chat_id: `${id}@c.us` } });
const message = token => ({ id: `false_1@c.us_${token}`, type: "chat", t: Date.now() });
const flush = () => new Promise(resolve => setImmediate(resolve));

test("a new connection replaces the reply listener and invalidates old catch-up", async () => {
  let finishOld;
  const f = fixture(() => new Promise(resolve => { finishOld = resolve; }));
  f.api.setItems([watch("1")]);
  f.api.arm();
  await flush();
  const old = f.root.WPP, nextHandlers = {};
  f.root.WPP = { isReady: true, on(name, fn) { (nextHandlers[name] ||= []).push(fn); },
    chat: { get: () => null, getMessages: async () => [] } };
  f.api.arm(); f.api.arm();
  finishOld([message("OLD_HISTORY")]);
  await flush();
  f.handlers["chat.new_message"][0](message("OLD_EVENT"));
  assert.equal(f.signals.length, 0, "the obsolete connection cannot clear a watch");
  assert.equal(nextHandlers["chat.new_message"].length, 1);
  nextHandlers["chat.new_message"][0](message("NEW_EVENT"));
  assert.equal(f.signals.length, 1, "the replacement connection remains live");
  f.root.WPP = old;
  f.api.arm();
  assert.equal(f.handlers["chat.new_message"].length, 1, "returning to an emitter does not duplicate it");
});

test("a queued clear does not clear a watch reopened during lock", async () => {
  const calls = [];
  const f = fixture(async () => [], { invoke(cmd, args) {
    if (cmd === "todo_toggle_done") calls.push({ cmd, args });
    return Promise.reject("locked");
  } });
  const old = { ...watch("1"), created_at: 100, message: { chat_id: "1@c.us", msg_id: "false_1@c.us_OLD", msg_epoch: 50 } };
  f.api.setItems([old]);
  f.api.clearWatch(old, false);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.watch_guard.created_at, 100);
  f.api.setItems([{ ...old, created_at: 101 }]);
  f.api.flushClears();
  await flush();
  assert.equal(calls.length, 1);
});

test("a queued clear stays with the WhatsApp login that observed it", async () => {
  let identity = "111@c.us";
  const calls = [];
  const f = fixture(async () => [], { identity: () => identity, invoke(cmd, args) {
    if (cmd === "todo_toggle_done") calls.push({ cmd, args });
    return Promise.reject("locked");
  } });
  const item = { ...watch("1"), created_at: 100, message: { chat_id: "1@c.us", msg_id: "false_1@c.us_OLD", msg_epoch: 50 } };
  f.api.setItems([item]);
  f.api.clearWatch(item, false);
  await flush();
  identity = "222@c.us";
  f.api.flushClears();
  await flush();
  assert.equal(calls.length, 1);
});

test("a queued clear retries the same watch after unlock", async () => {
  const calls = [];
  const f = fixture(async () => [], { invoke(cmd, args) {
    if (cmd !== "todo_toggle_done") return Promise.resolve();
    calls.push(args);
    return calls.length === 1 ? Promise.reject("locked") : new Promise(() => {});
  } });
  const item = { ...watch("1"), created_at: 100, message: { chat_id: "1@c.us", msg_id: "old", msg_epoch: 50 } };
  f.api.setItems([item]);
  f.api.clearWatch(item, false);
  await flush();
  f.api.flushClears();
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].watch_guard.created_at, 100);
});

test("catch-up from the previous login is ignored on the same connection", async () => {
  let identity = "111@c.us", finishOld;
  const f = fixture(() => new Promise(resolve => { finishOld = resolve; }), { identity: () => identity });
  f.api.setItems([watch("1")]);
  f.api.arm();
  await flush();
  const old = finishOld;
  identity = "222@c.us";
  f.api.setItems([watch("1")]);
  f.api.arm();
  await flush();
  old([message("OLD_HISTORY")]);
  await flush();
  assert.equal(f.signals.length, 0);
  finishOld([message("NEW_HISTORY")]);
  await flush();
  assert.equal(f.signals.length, 1);
});

test("an in-flight star lookup cannot modify a replacement login", async () => {
  let identity = "111@c.us", finishLookup;
  const calls = [];
  const f = fixture(async () => [], { identity: () => identity, invoke(cmd, args) {
    if (cmd === "todo_star_state") calls.push(args);
    return Promise.resolve({});
  } });
  f.root.WPP.chat.getMessageById = () => new Promise(resolve => { finishLookup = resolve; });
  f.root.WPP.chat.starMessage = (...args) => { calls.push(args); return Promise.resolve(); };
  f.api.setItems([watch("1")]);
  f.api.setStars([{ item_ids: ["1"], state: "adding", message: { msg_id: "false_1@c.us_OLD" } }]);
  f.api.syncStars();
  await flush();
  identity = "222@c.us";
  finishLookup({});
  await flush();
  assert.equal(calls.length, 0);
});

test("a star already sent on an obsolete connection does not update local ownership", async () => {
  let finishStar;
  const calls = [];
  const f = fixture(async () => [], { identity: () => "111@c.us", invoke(cmd, args) {
    if (cmd === "todo_star_state") calls.push(args);
    return Promise.resolve({});
  } });
  f.root.WPP.chat.getMessageById = async () => ({});
  f.root.WPP.chat.starMessage = () => new Promise(resolve => { finishStar = resolve; });
  f.api.setItems([watch("1")]);
  f.api.setStars([{ item_ids: ["1"], state: "adding", message: { msg_id: "false_1@c.us_OLD" } }]);
  f.api.syncStars();
  await flush();
  f.root.WPP = { isReady: true };
  finishStar();
  await flush();
  assert.equal(calls.length, 0);
});

test("a star on the same authenticated connection records ownership", async () => {
  const calls = [];
  const f = fixture(async () => [], { identity: () => "111@c.us", invoke(cmd, args) {
    if (cmd === "todo_star_state") calls.push(args.state);
    return Promise.resolve({});
  } });
  f.root.WPP.chat.getMessageById = async () => ({});
  f.root.WPP.chat.starMessage = async (id, enabled) => { calls.push(enabled); };
  f.api.setItems([watch("1")]);
  f.api.setStars([{ item_ids: ["1"], state: "adding", message: { msg_id: "false_1@c.us_OLD" } }]);
  f.api.syncStars();
  await flush();
  assert.deepEqual(calls, [true, "owned"]);
});

test("automatic stars wait for an authenticated login", async () => {
  const f = fixture(async () => [], { identity: () => "" });
  let calls = 0;
  f.root.WPP.chat.getMessageById = async () => { calls++; return {}; };
  f.root.WPP.chat.starMessage = async () => { calls++; };
  f.api.setItems([watch("1")]);
  f.api.setStars([{ item_ids: ["1"], state: "adding", message: { msg_id: "false_1@c.us_OLD" } }]);
  f.api.syncStars();
  await flush();
  assert.equal(calls, 0);
});

test("message actions do not follow an enrichment into another login", async () => {
  let identity = "111@c.us", finishLookup, actions = 0;
  const f = fixture(async () => [], { identity: () => identity });
  f.root.WPP.chat.getMessageById = () => new Promise(resolve => { finishLookup = resolve; });
  f.api.withExtract({ msg_id: "false_1@c.us_OLD", msg_token: "OLD", chat_id: "1@c.us" }, () => { actions++; });
  await flush();
  identity = "222@c.us";
  finishLookup({});
  await flush();
  assert.equal(actions, 0);
});

test("adding a voice summary waits for enrichment without crossing logins", async () => {
  let identity = "111@c.us", finishLookup;
  const calls = [];
  const f = fixture(async () => [], { identity: () => identity, invoke(cmd) { calls.push(cmd); return Promise.resolve({}); } });
  f.root.WPP.chat.getMessageById = () => new Promise(resolve => { finishLookup = resolve; });
  f.root.__whatrustTodoFromVoice({ id: "false_1@c.us_OLD", summary: "Follow up", transcript: "Call back" });
  await flush();
  identity = "222@c.us";
  finishLookup({});
  await flush();
  assert.ok(!calls.includes("todo_add"));
});

test("a synchronous history error does not stop another chat and is retryable", async () => {
  const attempts = [];
  const f = fixture(id => {
    attempts.push(id);
    if (id === "1@c.us" && attempts.filter(value => value === id).length === 1) throw new Error("not ready");
    return [];
  });
  f.api.setItems([watch("1"), watch("2")]);
  f.api.arm();
  await flush();
  f.api.catchup();
  await flush();
  assert.deepEqual(attempts, ["1@c.us", "2@c.us", "1@c.us"]);
});

test("only the user's own reply clears a reply they owe", async () => {
  const cleared = [];
  const document = { getElementById: () => null, querySelector: () => null };
  const root = { location: { origin: "https://web.whatsapp.com", pathname: "/" }, document,
    WPP: { chat: { get: () => null } },
    __TAURI__: { core: { invoke: async (cmd, args) => { if (cmd === "todo_toggle_done") cleared.push(args.id); return {}; } } },
  };
  root.window = root;
  const live = readFileSync(new URL("./todo.js", import.meta.url), "utf8").replace("  root.__whatrustTodoAlarm = function (payload) {",
    "  root.testOwe = { signal: applySignal, setItems: value => { items = value; } }; return;\n  root.__whatrustTodoAlarm = function (payload) {");
  runInNewContext(live, { window: root, document, setTimeout: () => 1, clearTimeout() {} });
  const item = { id: "1", kind: "owe", done: false, created_at: 1, message: { chat_id: "1@c.us", msg_token: "THEIRS" } };
  root.testOwe.setItems([item]);
  const reply = token => ({ chat_id: "1@c.us", from_me: true, at_ms: 100, msg_id: token, msg_token: token, type: "chat" });
  for (const sent of [true, null]) {
    root.__wrStandinSent = () => sent;
    root.testOwe.signal(reply("AUTO"));
  }
  assert.deepEqual(cleared, []);
  root.__wrStandinSent = () => false;
  root.testOwe.signal(reply("MINE"));
  await flush();
  assert.deepEqual(cleared, ["1"]);
});
