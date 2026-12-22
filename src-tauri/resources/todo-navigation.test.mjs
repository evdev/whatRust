import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./todo.js", import.meta.url), "utf8")
  .replace("  function closePanel() {", "  function closePanel() { root.panelCloses++; return;")
  .replace("  function showToast(text, action) {", "  function showToast(text, action) { root.notices.push(text); return;")
  .replace(
  "  root.__whatrustTodoAlarm = function (payload) {",
  "  root.testNavigation = { jumpTo: jumpTo, openAttentionMessage: openAttentionMessage, openAttentionChat: openAttentionChat, findRow: findRow, openBottom: openBottom, highlight: highlight, tokenBase: tokenBase, idParts: idParts, setOwner: (id, owner) => { boundTodoIdentity = replyIdentity(); boundTodoFingerprint = '1'; messageOwners[id] = owner; } }; return;\n  root.__whatrustTodoAlarm = function (payload) {"
);

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function flush() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

function fixture(openAt = () => Promise.resolve(true)) {
  let chat = "1@c.us", identity = "account-a", rows = [];
  const calls = [], timers = [];
  const main = { children: [], querySelectorAll: () => rows };
  const document = {
    getElementById: id => id === "main" ? main : null,
    createElement: () => ({ style: {}, appendChild() {}, replaceChildren() {}, querySelector: () => null }),
    createTextNode: text => ({ textContent: text }),
    documentElement: { appendChild() {} },
  };
  const root = {
    location: { origin: "https://web.whatsapp.com", pathname: "/" }, document,
    __WR_LANG: "en", notices: [], panelCloses: 0, __wrMediaAccountIdentity: () => identity, __wrStandinAccountIdentity: () => identity,
    WPP: { isReady: true, chat: {
      getActiveChat: () => ({ id: chat }),
      get: () => null,
      openChatAt: (target, id) => { calls.push(["at", target, id]); return openAt(target, id); },
      openChatBottom: target => { calls.push(["bottom", target]); return Promise.resolve(true); },
    } },
  };
  root.window = root;
  runInNewContext(source, { window: root, document, setTimeout: fn => { timers.push(fn); }, clearTimeout() {} });
  return { api: root.testNavigation, root, calls, setChat: value => { chat = value; },
    setIdentity: value => { identity = value; }, setRows: value => { rows = value; }, runTimers: () => timers.splice(0).forEach(fn => fn()) };
}

const item = (chat, token) => ({ message: { chat_id: chat, msg_id: `false_${chat}_${token}`, msg_token: token } });

test("attention message navigation keeps the panel open, including chat fallback", async () => {
  const f = fixture(() => Promise.resolve(false));
  f.root.panelCloses = 0;
  f.api.openAttentionMessage(item("2@c.us", "AAA").message);
  for (let i = 0; i < 12; i++) await flush();
  assert.equal(f.root.panelCloses, 0);
  assert.deepEqual(f.calls.at(-1), ["bottom", "2@c.us"]);
  f.api.openAttentionChat("4@c.us");
  await flush();
  assert.deepEqual(f.calls.at(-1), ["bottom", "4@c.us"]);
  assert.equal(f.root.panelCloses, 0);

  f.api.jumpTo(item("3@c.us", "BBB"));
  assert.equal(f.root.panelCloses, 1, "other navigation retains its existing behavior");
});

test("an older failed jump cannot retry after a newer jump", async () => {
  const first = deferred();
  const f = fixture((chat) => chat === "2@c.us" ? first.promise : Promise.resolve(true));
  f.api.jumpTo(item("2@c.us", "AAA"));
  await flush();
  f.api.jumpTo(item("3@c.us", "BBB"));
  await flush();
  first.reject(new Error("not found"));
  await flush();
  assert.deepEqual(f.calls.map(call => call[1]), ["2@c.us", "3@c.us"]);
});

test("a pending jump stops retrying after chat, account, or lock changes", async () => {
  for (const change of [f => f.setChat("4@c.us"), f => f.setIdentity("account-b"), f => { f.root.__whatrustLocked = true; }]) {
    const first = deferred(), f = fixture(() => first.promise);
    f.api.jumpTo(item("2@c.us", "AAA"));
    await flush();
    change(f);
    first.reject(new Error("not found"));
    await flush();
    assert.equal(f.calls.length, 1);
  }
});

test("an item owned by another login cannot open or highlight a message", async () => {
  const f = fixture(), target = { ...item("1@c.us", "AAA"), id: "old" };
  let highlights = 0;
  f.api.setOwner("old", [2]);
  f.setRows([{ getAttribute: () => "AAA", style: {}, scrollIntoView() { highlights++; } }]);
  f.api.jumpTo(target);
  await flush();
  assert.equal(highlights, 0);
  assert.equal(f.calls.length, 0);
  assert.match(f.root.notices[0], /unavailable/);

  f.api.setOwner("old", [1]);
  f.api.jumpTo(target);
  assert.equal(highlights, 1);
});

test("a jump cannot highlight an old row when WhatsApp is signed out", () => {
  const f = fixture();
  let highlights = 0;
  f.setRows([{ getAttribute: () => "AAA", style: {}, scrollIntoView() { highlights++; } }]);
  f.setIdentity("");
  f.api.jumpTo(item("1@c.us", "AAA"));
  assert.equal(highlights, 0);
});

test("a jump only highlights a matching row in its own chat", () => {
  const f = fixture();
  const row = { getAttribute: () => "AAA" };
  f.setRows([row]);
  assert.equal(f.api.findRow(item("2@c.us", "AAA")), null);
  f.setChat("2@c.us");
  assert.equal(f.api.findRow(item("2@c.us", "AAA")), row);
  assert.equal(f.api.findRow({ message: { chat_id: "2@c.us", msg_id: "", msg_token: "" } }), null);
});

test("an unsuccessful jump still falls back to the intended chat", async () => {
  const f = fixture(() => Promise.resolve(false));
  f.api.jumpTo(item("2@c.us", "AAA"));
  for (let i = 0; i < 4; i++) await flush();
  const attempts = f.calls.filter(call => call[0] === "at");
  assert.ok(attempts.length >= 2, "the saved id and its direction are both tried");
  assert.equal(new Set(attempts.map(call => call[2])).size, attempts.length, "no candidate is tried twice");
  assert.deepEqual(f.calls.at(-1), ["bottom", "2@c.us"]);
});

test("an outgoing jump tries both the suffixed and unsuffixed key", async () => {
  const f = fixture(() => Promise.resolve(false));
  const outgoing = { message: { chat_id: "2@c.us", msg_id: "true_2@c.us_AAA_out", msg_token: "AAA_out" } };
  f.api.jumpTo(outgoing);
  for (let i = 0; i < 12; i++) await flush();
  const tried = f.calls.filter(call => call[0] === "at").map(call => call[2]);
  assert.ok(tried.some(id => /^true_2@c\.us_/.test(id)), "the saved outgoing direction is tried");
  assert.ok(tried.length >= 2, "a failed key is followed by another candidate");
  assert.deepEqual(f.calls.at(-1), ["bottom", "2@c.us"]);
});

test("only an outgoing token may carry the _out suffix", () => {
  const f = fixture();
  assert.equal(f.api.tokenBase("true_2@c.us_ABC123DEF456_out"), "ABC123DEF456");
  assert.equal(f.api.tokenBase("true_2@c.us_ABC123DEF456"), "ABC123DEF456");
  // An incoming token that happens to end in _out is a different message.
  assert.equal(f.api.tokenBase("false_2@c.us_ABC123DEF456_out"), "ABC123DEF456_out");
  const parts = f.api.idParts("true_2@c.us_ABC123DEF456");
  assert.equal(parts.direction, "true");
  assert.equal(parts.chat, "2@c.us");
  assert.equal(parts.participant, "");
});

test("a jump does not highlight another message that shares the token", () => {
  const f = fixture();
  let highlights = 0;
  f.setRows([{ getAttribute: () => "true_1@c.us_AAA", style: {}, scrollIntoView() { highlights++; } }]);
  f.setChat("1@c.us");
  // The saved item is an incoming message; the visible row is the outgoing
  // message that happens to use the same token.
  f.api.jumpTo({ message: { chat_id: "1@c.us", msg_id: "false_1@c.us_AAA", msg_token: "AAA" } });
  assert.equal(highlights, 0);
});

test("removing a jump highlight preserves a newer message style", () => {
  const f = fixture(), row = { style: { boxShadow: "original" } };
  f.api.highlight(row);
  row.style.boxShadow = "new style";
  f.runTimers();
  assert.equal(row.style.boxShadow, "new style");
  f.api.highlight(row);
  f.runTimers();
  assert.equal(row.style.boxShadow, "new style");
});
