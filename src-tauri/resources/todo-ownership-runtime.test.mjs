import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./todo.js", import.meta.url), "utf8")
  .replace("  function paintBadge() {", "  function paintBadge() { return;")
  .replace("  function paintMarkers() {", "  function paintMarkers() { return;")
  .replace("  root.__whatrustTodoAlarm = function (payload) {",
    "  root.testOwnership = { arm: armReplyWatch, catchup: runCatchup, syncStars: syncStars }; return;\n  root.__whatrustTodoAlarm = function (payload) {");

const flush = () => new Promise(resolve => setImmediate(resolve));

test("relinking only watches and stars messages belonging to the current login", async () => {
  let identity = "111@c.us";
  const calls = [];
  const items = [
    { id: "one", kind: "waiting", done: false, created_at: 1, message: { chat_id: "1@c.us", msg_id: "false_1@c.us_ONE" } },
    { id: "two", kind: "waiting", done: false, created_at: 1, message: { chat_id: "2@c.us", msg_id: "false_2@c.us_TWO" } },
  ];
  const snapshot = current => ({ items, stars: [
    { item_ids: ["one"], state: "adding", message: items[0].message },
    { item_ids: ["two"], state: "adding", message: items[1].message },
  ], message_identity: [current === "111@c.us" ? 1 : 2], message_owners: { one: [1], two: [2] } });
  const document = { getElementById: () => null, querySelector: () => null };
  const root = { location: { origin: "https://web.whatsapp.com", pathname: "/" }, document,
    __wrStandinAccountIdentity: () => identity,
    __wrLegacyAccountIdentity: () => "999@lid",
    WPP: { isReady: true, on() {}, chat: { get: () => null,
      getMessages: async id => { calls.push(["history", identity, id]); return []; },
      getMessageById: async id => { calls.push(["lookup", identity, id]); return {}; },
      starMessage: async id => { calls.push(["star", identity, id]); },
    } },
    __TAURI__: { core: { invoke: async (cmd, args) => {
      if (cmd === "todo_bind_identity") { calls.push(["bind", args.identity, args.legacy_identity]); return snapshot(args.identity); }
      if (cmd === "todo_star_state") { calls.push(["record", args.identity, args.item_id]); return {}; }
      return {};
    } } },
  };
  root.window = root;
  runInNewContext(source, { window: root, document, setTimeout: () => 1, clearTimeout() {} });
  root.testOwnership.arm();
  await flush();
  assert.ok(calls.some(call => call[0] === "bind" && call[1] === "111@c.us" && call[2] === "999@lid"));
  assert.ok(calls.some(call => call[0] === "history" && call[2] === "1@c.us"));
  assert.ok(calls.some(call => call[0] === "star" && call[2] === "false_1@c.us_ONE"));
  assert.ok(!calls.some(call => String(call[2]).includes("2@c.us")));

  calls.length = 0;
  identity = "222@c.us";
  root.testOwnership.arm();
  await flush();
  assert.ok(calls.some(call => call[0] === "history" && call[2] === "2@c.us"));
  assert.ok(calls.some(call => call[0] === "star" && call[2] === "false_2@c.us_TWO"));
  assert.ok(!calls.some(call => String(call[2]).includes("1@c.us")));
});
