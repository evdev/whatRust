import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./autoreply.js", import.meta.url), "utf8").replace(
  "  setInterval(paint, 2000);",
  "  root.testAutoreply = { applySnapshot: applySnapshot, ensureIdentity: ensureIdentity, refresh: refresh, storageCorrupt: function () { return storageCorrupt; }, canSendNow: canSendNow, loadRecent: loadRecent, pageOlder: pageOlder, sendText: sendText, turn: turn, catchUp: catchUp, armWatch: armWatch, onMessage: onMessage, setChat: setChat, setLoaded: function () { stateLoaded = true; } }; return;\n  setInterval(paint, 2000);"
);

function fixture(options = {}) {
  const calls = [], listeners = {};
  const snapshot = {
    enabled: true,
    privacy_ack: true,
    chats: (options.ids || ["1@c.us"]).map((id) => ({ id, status: "armed", armed_at_ms: 10, tokens: [], answered_tokens: [], aliases: options.aliases || [] })),
  };
  const context = {
    location: { origin: "https://web.whatsapp.com" },
    document: { getElementById: () => null, querySelector: () => null },
    setTimeout: (fn, ms) => ms >= 60000 ? setTimeout(fn, ms) : setImmediate(fn),
    clearTimeout: (timer) => { clearTimeout(timer); clearImmediate(timer); },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    WPP: { isReady: true, on() {}, chat: {
      getMessages: options.getMessages || (() => Promise.resolve([])),
      sendTextMessage: options.send || (() => Promise.resolve({ id: "true_1@c.us_SENT", ack: 1 })),
      ...(options.generate ? { generateMessageID: options.generate } : {}),
    }, whatsapp: options.whatsapp },
    __TAURI__: { core: { invoke(cmd, args) {
      calls.push({ cmd, args });
      if (options.invoke) {
        const result = options.invoke(cmd, args, snapshot);
        if (result !== undefined) return result;
      }
      if (cmd === "autoreply_send_state") return Promise.resolve(true);
      if (cmd === "autoreply_state") return Promise.resolve(snapshot);
      if (cmd === "autoreply_bind_identity") return Promise.resolve(snapshot);
      if (cmd === "autoreply_turn") return Promise.resolve({ kind: "idle" });
      return Promise.resolve();
    } } },
  };
  if (options.identity) context.__wrStandinAccountIdentity = options.identity;
  context.window = context;
  runInNewContext(source, context);
  context.testAutoreply.applySnapshot(snapshot);
  context.testAutoreply.setLoaded();
  return { api: context.testAutoreply, calls, context, listeners };
}

test("corrupt stand-in state blocks replies and recovers after repair", async () => {
  let corrupt = true;
  const f = fixture({ invoke(cmd) {
    if (cmd === "autoreply_state" && corrupt) return Promise.reject(new Error("standin_storage_corrupt"));
  } });
  await f.api.refresh();
  assert.equal(f.api.storageCorrupt(), true);
  assert.equal(f.api.canSendNow("1@c.us", 10), false);
  assert.equal(await f.api.sendText("1@c.us", { text: "Hello", turn_id: "turn-1" }, [], 10), false);
  corrupt = false;
  await f.api.refresh();
  assert.equal(f.api.storageCorrupt(), false);
  assert.equal(f.api.canSendNow("1@c.us", 10), true);
});

test("a corrupt store during login binding remains visible as an error", async () => {
  let corrupt = true;
  const f = fixture({ identity: () => "111@c.us", invoke(cmd) {
    if (cmd === "autoreply_bind_identity" && corrupt) return Promise.reject("standin_storage_corrupt");
  } });
  assert.equal(await f.api.ensureIdentity(), false);
  assert.equal(f.api.storageCorrupt(), true);
  corrupt = false;
  assert.equal(await f.api.ensureIdentity(), true);
  assert.equal(f.api.storageCorrupt(), false);
});

test("a human reply while storage is damaged is paused after recovery", async () => {
  let corrupt = true;
  const f = fixture({ invoke(cmd, args, snapshot) {
    if (cmd === "autoreply_state" && corrupt) return Promise.reject("standin_storage_corrupt");
    if (cmd === "autoreply_pause_self") {
      if (corrupt) return Promise.reject("standin_storage_corrupt");
      snapshot.chats[0].status = "paused";
      snapshot.chats[0].pause_reason = "self";
      return Promise.resolve(snapshot);
    }
  } });
  await f.api.refresh();
  f.api.onMessage({ id: "true_1@c.us_HUMAN", type: "chat", body: "I will reply", t: Date.now() });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.api.canSendNow("1@c.us", 10), false);
  corrupt = false;
  await f.api.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_pause_self").length, 2);
  assert.equal(f.api.canSendNow("1@c.us", 10), false);
});

test("recovery does not pause a newer arm generation", async () => {
  let corrupt = true;
  const f = fixture({ invoke(cmd, args, snapshot) {
    if (cmd === "autoreply_state" && corrupt) return Promise.reject("standin_storage_corrupt");
    if (cmd === "autoreply_state") { snapshot.chats[0].armed_at_ms = 11; return Promise.resolve(snapshot); }
    if (cmd === "autoreply_pause_self") return Promise.reject("standin_storage_corrupt");
  } });
  await f.api.refresh();
  f.api.onMessage({ id: "true_1@c.us_HUMAN", type: "chat", body: "Reply", t: Date.now() });
  await new Promise(resolve => setImmediate(resolve));
  corrupt = false;
  await f.api.refresh();
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_pause_self").length, 1);
  assert.equal(f.api.canSendNow("1@c.us", 11), true);
});

test("synchronous history failures fall back without leaving the chat busy", async () => {
  const f = fixture({ getMessages() { throw new Error("not ready"); } });
  assert.equal((await f.api.loadRecent("1@c.us")).length, 0);
  assert.equal((await f.api.pageOlder("1@c.us")).length, 0);
  const incoming = [{ id: "false_1@c.us_A", msg_token: "A", timestamp_ms: Date.now(), text: "Hello" }];
  await f.api.turn("1@c.us", "Ada", incoming, 0, []);
  await f.api.turn("1@c.us", "Ada", incoming, 0, []);
  assert.equal(f.calls.filter((call) => call.cmd === "autoreply_turn").length, 2);
});

test("a synchronous catch-up failure does not stop other chats and is retried", async () => {
  const attempted = [];
  const f = fixture({ ids: ["1@c.us", "2@c.us"], getMessages(id) {
    attempted.push(id);
    if (id === "1@c.us" && attempted.filter((value) => value === id).length === 1) throw new Error("not ready");
    return Promise.resolve([]);
  } });
  f.api.catchUp();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(attempted, ["1@c.us", "2@c.us", "1@c.us"]);
});

test("a stalled catch-up lookup is retried and its late result is ignored", async () => {
  let resolveFirst;
  let attempts = 0;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  const f = fixture({ getMessages() { return ++attempts === 1 ? first : Promise.resolve([]); } });
  f.api.catchUp();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  resolveFirst([{ id: "false_1@c.us_LATE", t: Math.floor(Date.now() / 1000), type: "chat", body: "Late" }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls.filter((call) => call.cmd === "autoreply_turn").length, 0);
});

test("catch-up pauses after a human reply instead of answering later messages", async () => {
  const now = Math.floor(Date.now() / 1000);
  const f = fixture({ getMessages: async () => [
    { id: "true_1@c.us_HUMAN", fromMe: true, type: "chat", body: "I will handle it", t: now - 1 },
    { id: "false_1@c.us_LATER", type: "chat", body: "Thank you", t: now },
  ] });
  f.api.catchUp();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_pause_self").length, 1);
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_turn").length, 0);
  assert.equal(f.api.canSendNow("1@c.us", 10), false);
});

test("catch-up does not mistake a saved stand-in reply for a human reply", async () => {
  const now = Math.floor(Date.now() / 1000);
  const f = fixture({ getMessages: async () => [
    { id: "true_1@c.us_AUTO", fromMe: true, type: "chat", body: "Automatic", t: now },
  ] });
  f.api.applySnapshot({ enabled: true, privacy_ack: true, chats: [
    { id: "1@c.us", status: "armed", armed_at_ms: 10, tokens: ["AUTO"] },
  ] });
  f.api.catchUp();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_pause_self").length, 0);
  assert.equal(f.api.canSendNow("1@c.us", 10), true);
});

test("a late human-pause response cannot overwrite an explicit resume", async () => {
  let finishPause;
  const f = fixture({ invoke(cmd) {
    if (cmd === "autoreply_pause_self") return new Promise(resolve => { finishPause = resolve; });
    if (cmd === "autoreply_set_chat") return Promise.resolve({ enabled: true, privacy_ack: true, chats: [
      { id: "1@c.us", status: "armed", armed_at_ms: 11 },
    ] });
  } });
  f.api.onMessage({ id: "true_1@c.us_HUMAN", type: "chat", body: "Reply", t: Date.now() });
  assert.equal(f.calls.find(call => call.cmd === "autoreply_pause_self").args.armed_at_ms, 10);
  f.api.setChat({ id: "1@c.us", name: "Ada", chat: {} }, "resume", false);
  await new Promise(resolve => setImmediate(resolve));
  finishPause({ enabled: true, privacy_ack: true, chats: [
    { id: "1@c.us", status: "paused", pause_reason: "self", armed_at_ms: 10 },
  ] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.api.canSendNow("1@c.us", 11), true);
});

test("replacement connections get one listener and obsolete catch-up results are ignored", async () => {
  let finishOld;
  const f = fixture({ getMessages: () => new Promise(resolve => { finishOld = resolve; }) });
  const oldHandlers = {}, newHandlers = {};
  f.context.WPP.on = (name, fn) => { (oldHandlers[name] ||= []).push(fn); };
  f.api.armWatch();
  await new Promise(resolve => setImmediate(resolve));
  const previous = f.context.WPP;
  f.context.WPP = { ...previous, chat: { ...previous.chat, getMessages: async () => [] },
    on(name, fn) { (newHandlers[name] ||= []).push(fn); } };
  f.api.armWatch();
  f.api.armWatch();
  finishOld([{ id: "false_1@c.us_OBSOLETE", t: Math.floor(Date.now() / 1000), type: "chat", body: "Old" }]);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_turn").length, 0);
  oldHandlers["chat.new_message"][0]({ id: "true_1@c.us_OLD", type: "chat", body: "Old", t: Date.now() });
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_pause_self").length, 0, "old events cannot pause the new session");
  assert.equal(newHandlers["chat.new_message"].length, 1);
  newHandlers["chat.new_message"][0]({ id: "true_1@c.us_HUMAN", type: "chat", body: "Reply", t: Date.now() });
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_pause_self").length, 1, "new events still pause the stand-in");
});

test("explicit WhatsApp send failures do not record a reply as sent", async () => {
  for (const sendMsgResult of [{ messageSendResult: 2 }, 2, "ERROR_NETWORK"]) {
    const f = fixture({
      whatsapp: { enums: { SendMsgResult: { OK: 1, ERROR_NETWORK: 2 } } },
      send: () => Promise.resolve({ id: "true_1@c.us_SENT", ack: 0, sendMsgResult }),
    });
    await assert.rejects(f.api.sendText("1@c.us", { text: "Hello", turn_id: "turn" }, [], 10));
    assert.equal(f.calls.some((call) => call.cmd === "autoreply_record_sent"), false);
  }
});

test("an accepted WhatsApp send is recorded", async () => {
  const f = fixture({
    whatsapp: { enums: { SendMsgResult: { OK: 1 } } },
    send: () => Promise.resolve({ id: "true_1@c.us_SENT", ack: 1, sendMsgResult: { messageSendResult: 1 } }),
  });
  assert.equal(await f.api.sendText("1@c.us", { text: "Hello", turn_id: "turn" }, [], 10), true);
  assert.equal(f.calls.filter((call) => call.cmd === "autoreply_record_sent").length, 1);
});

test("uncertain acknowledgements pause instead of recording a send", async () => {
  for (const sent of [
    { id: "true_1@c.us_SENT", ack: 0 },
    { id: "true_1@c.us_SENT" },
    { id: "true_2@c.us_SENT", ack: 1 },
    { id: "true_1@c.us_SENT", ack: 1, sendMsgResult: 1 },
  ]) {
    const f = fixture({ send: () => Promise.resolve(sent) });
    await assert.rejects(f.api.sendText("1@c.us", { text: "Hello", turn_id: "turn-1" }, [], 10), /delivery_uncertain/);
    assert.deepEqual(f.calls.filter(call => call.cmd === "autoreply_send_state").map(call => call.args.action), ["reserve", "uncertain"]);
    assert.equal(f.calls.some(call => call.cmd === "autoreply_record_sent"), false);
  }
});

test("a login change during a send leaves the original reservation paused", async () => {
  let resolveSend;
  let identity = "111@c.us";
  const f = fixture({ identity: () => identity, send: () => new Promise(resolve => { resolveSend = resolve; }) });
  await f.api.ensureIdentity();
  const sending = f.api.sendText("1@c.us", { text: "Hello", turn_id: "turn-1" }, [], 10);
  while (!resolveSend) await new Promise(resolve => setImmediate(resolve));
  identity = "222@c.us";
  resolveSend({ id: "true_1@c.us_SENT", ack: 1 });
  assert.equal(await sending, false);
  assert.deepEqual(f.calls.filter(call => call.cmd === "autoreply_send_state").map(call => call.args.action), ["reserve"]);
  assert.equal(f.calls.some(call => call.cmd === "autoreply_record_sent"), false);
});

test("a changed agent requires confirmation before an AI turn can send", async () => {
  let sends = 0;
  const f = fixture({ send: () => { sends++; return Promise.resolve({ id: "true_1@c.us_SENT", ack: 1 }); } });
  f.api.applySnapshot({ enabled: true, privacy_ack: false, chats: [
    { id: "1@c.us", status: "armed", armed_at_ms: 10, reply_mode: "ai" },
  ] });
  assert.equal(await f.api.sendText("1@c.us", { text: "Hello", turn_id: "turn" }, [], 10), false);
  assert.equal(sends, 0);
  const incoming = [{ id: "false_1@c.us_ONE", msg_token: "ONE", timestamp_ms: Date.now(), text: "Hello" }];
  await f.api.turn("1@c.us", "Ada", incoming, 0, []);
  assert.equal(f.calls.some(call => call.cmd === "autoreply_turn"), false);
});

test("a reply is not sent after its WhatsApp connection changes while state is checked", async () => {
  let resolveState;
  let sends = 0;
  const state = new Promise(resolve => { resolveState = resolve; });
  let snapshot;
  const f = fixture({
    send: () => { sends++; return Promise.resolve({ id: "true_1@c.us_SENT", ack: 1 }); },
    invoke(cmd, args, current) {
      snapshot = current;
      if (cmd === "autoreply_state") return state;
    },
  });
  const sending = f.api.sendText("1@c.us", { text: "Automatic", turn_id: "turn" }, [], 10);
  await new Promise(resolve => setImmediate(resolve));
  f.context.WPP = { ...f.context.WPP };
  resolveState(snapshot);
  assert.equal(await sending, false);
  assert.equal(sends, 0);
  assert.equal(f.calls.some(call => call.cmd === "autoreply_record_sent"), false);
});

test("a late model reply cannot send on a replacement connection", async () => {
  let finishTurn;
  let sends = 0;
  const result = new Promise(resolve => { finishTurn = resolve; });
  const f = fixture({
    send: () => { sends++; return Promise.resolve({ id: "true_1@c.us_SENT", ack: 1 }); },
    invoke(cmd) { if (cmd === "autoreply_turn") return result; },
  });
  const incoming = [{ id: "false_1@c.us_ONE", msg_token: "ONE", timestamp_ms: Date.now(), text: "Hello" }];
  const pending = f.api.turn("1@c.us", "Ada", incoming, 0, []);
  for (let i = 0; i < 4 && !f.calls.some(call => call.cmd === "autoreply_turn"); i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_turn").length, 1);
  f.context.WPP = { ...f.context.WPP };
  finishTurn({ kind: "send", text: "Hello", turn_id: "turn" });
  await pending;
  assert.equal(sends, 0);
});

test("an account change on the same connection stops a pending reply", async () => {
  let identity = "111@c.us";
  let finishTurn;
  let sends = 0;
  const model = new Promise(resolve => { finishTurn = resolve; });
  const f = fixture({
    identity: () => identity,
    send: () => { sends++; return Promise.resolve({ id: "true_1@c.us_SENT", ack: 1 }); },
    invoke(cmd) { if (cmd === "autoreply_turn") return model; },
  });
  assert.equal(await f.api.ensureIdentity(), true);
  const incoming = [{ id: "false_1@c.us_ONE", msg_token: "ONE", timestamp_ms: Date.now(), text: "Hello" }];
  const pending = f.api.turn("1@c.us", "Ada", incoming, 0, []);
  for (let i = 0; i < 4 && !f.calls.some(call => call.cmd === "autoreply_turn"); i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_turn").length, 1);
  identity = "222@c.us";
  assert.equal(await f.api.ensureIdentity(), true);
  finishTurn({ kind: "send", text: "Hello", turn_id: "turn" });
  await pending;
  assert.equal(sends, 0);
  assert.deepEqual(f.calls.filter(call => call.cmd === "autoreply_bind_identity").map(call => call.args.identity), ["111@c.us", "222@c.us"]);
});

test("an old login's turn cannot block or release the new login's turn", async () => {
  let identity = "111@c.us", finishOld, finishNew;
  const oldResult = new Promise(resolve => { finishOld = resolve; });
  const newResult = new Promise(resolve => { finishNew = resolve; });
  let requests = 0;
  const f = fixture({ identity: () => identity, invoke(cmd) {
    if (cmd === "autoreply_turn") return ++requests === 1 ? oldResult : newResult;
  } });
  await f.api.ensureIdentity();
  const incoming = [{ id: "false_1@c.us_ONE", msg_token: "ONE", timestamp_ms: Date.now(), text: "Hello" }];
  const old = f.api.turn("1@c.us", "Ada", incoming, 0, []);
  while (requests < 1) await new Promise(resolve => setImmediate(resolve));
  identity = "222@c.us";
  await f.api.ensureIdentity();
  const current = f.api.turn("1@c.us", "Ada", incoming, 0, []);
  while (requests < 2) await new Promise(resolve => setImmediate(resolve));
  finishOld({ kind: "idle" });
  await old;
  const duplicate = f.api.turn("1@c.us", "Ada", incoming, 0, []);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 2);
  finishNew({ kind: "idle" });
  await Promise.all([current, duplicate]);
});

test("a manual message still pauses a chat while delivery is pending", () => {
  const f = fixture();
  f.api.applySnapshot({ enabled: true, privacy_ack: true, chats: [
    { id: "1@c.us", status: "paused", pause_reason: "delivery", armed_at_ms: 10 },
  ] });
  f.api.onMessage({ id: "true_1@c.us_HUMAN", type: "chat", body: "Reply", t: Date.now() });
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_pause_self").length, 1);
});

test("identity binding serializes a second login behind an in-flight first binding", async () => {
  let identity = "111@c.us";
  let finishFirst;
  const first = new Promise(resolve => { finishFirst = resolve; });
  const f = fixture({ identity: () => identity, invoke(cmd, args) {
    if (cmd === "autoreply_bind_identity" && args.identity === "111@c.us") return first;
  } });
  const old = f.api.ensureIdentity();
  for (let i = 0; i < 3; i++) await Promise.resolve();
  identity = "222@c.us";
  const next = f.api.ensureIdentity();
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_bind_identity").length, 1);
  finishFirst();
  assert.equal(await old, true);
  assert.equal(await next, true);
  assert.deepEqual(f.calls.filter(call => call.cmd === "autoreply_bind_identity").map(call => call.args.identity), ["111@c.us", "222@c.us"]);
});

test("rules paused during identity binding do not schedule a reply", async () => {
  const f = fixture({ identity: () => "111@c.us", invoke(cmd, args, snapshot) {
    if (cmd === "autoreply_bind_identity") {
      snapshot.chats[0].status = "paused";
      snapshot.chats[0].pause_reason = "identity";
      return Promise.resolve(snapshot);
    }
  } });
  assert.equal(await f.api.ensureIdentity(), true);
  f.api.setLoaded();
  f.api.onMessage({ id: "false_1@c.us_NEW", type: "chat", body: "Hello", t: Date.now() });
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.some(call => call.cmd === "autoreply_turn"), false);
});

test("an unavailable WhatsApp login cannot start a reply", async () => {
  const f = fixture({ identity: () => "" });
  assert.equal(await f.api.ensureIdentity(), false);
  assert.equal(await f.api.sendText("1@c.us", { text: "Hello", turn_id: "turn" }, [], 10), false);
  assert.equal(f.calls.some(call => call.cmd === "autoreply_turn"), false);
});

test("sign-out suspends the old turn before binding a new login", async () => {
  let identity = "111@c.us";
  let finishSuspend;
  const suspend = new Promise(resolve => { finishSuspend = resolve; });
  const f = fixture({ identity: () => identity, invoke(cmd) {
    if (cmd === "autoreply_suspend") return suspend;
  } });
  assert.equal(await f.api.ensureIdentity(), true);
  identity = "";
  assert.equal(await f.api.ensureIdentity(), false);
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_suspend").length, 1);
  identity = "222@c.us";
  const next = f.api.ensureIdentity();
  assert.equal(f.calls.filter(call => call.cmd === "autoreply_bind_identity").length, 1);
  finishSuspend();
  assert.equal(await next, true);
  assert.deepEqual(f.calls.filter(call => call.cmd === "autoreply_bind_identity").map(call => call.args.identity), ["111@c.us", "222@c.us"]);
});

test("a human reply matching an in-flight stand-in message still pauses it", async () => {
  let resolveSend;
  let sendOptions;
  const sent = new Promise((resolve) => { resolveSend = resolve; });
  const f = fixture({
    aliases: ["2@lid"],
    generate: () => Promise.resolve("true_1@c.us_AUTO"),
    send: (chat, text, options) => { sendOptions = options; return sent; },
    invoke: (cmd) => cmd === "autoreply_pause_self" ? new Promise(() => {}) : undefined,
  });
  const sending = f.api.sendText("1@c.us", { text: "Okay", turn_id: "turn" }, [], 10);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sendOptions.messageId, "true_1@c.us_AUTO");
  f.api.onMessage({ id: "true_2@lid_AUTO", type: "chat", body: "Okay", t: Date.now() });
  assert.equal(f.calls.filter((call) => call.cmd === "autoreply_pause_self").length, 0);
  f.api.onMessage({ id: "true_2@lid_HUMAN", type: "chat", body: "Okay", t: Date.now() });
  assert.equal(f.calls.filter((call) => call.cmd === "autoreply_pause_self").length, 1);
  resolveSend({ id: "true_1@c.us_AUTO", ack: 1 });
  assert.equal(await sending, true);
});

test("phone and LID events for one chat share a single reply batch", async () => {
  const f = fixture({ aliases: ["2@lid"] });
  const t = Math.floor(Date.now() / 1000);
  f.api.onMessage({ id: "false_1@c.us_ONE", type: "chat", body: "First", t });
  f.api.onMessage({ id: "false_2@lid_TWO", type: "chat", body: "Second", t });
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  const turns = f.calls.filter((call) => call.cmd === "autoreply_turn");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].args.chat_id, "1@c.us");
  assert.deepEqual(Array.from(turns[0].args.incoming_ids), ["false_1@c.us_ONE", "false_2@lid_TWO"]);
});

test("a manual reply blocks a waiting automatic send before its pause is saved", async () => {
  let resolveState;
  const state = new Promise((resolve) => { resolveState = resolve; });
  const pause = new Promise(() => {});
  let sends = 0;
  let snapshot;
  const f = fixture({
    send: () => { sends++; return Promise.resolve({ id: "true_1@c.us_SENT", ack: 1 }); },
    invoke(cmd, args, current) {
      snapshot = current;
      if (cmd === "autoreply_state") return state;
      if (cmd === "autoreply_pause_self") return pause;
      if (cmd === "autoreply_set_chat") return Promise.resolve(current);
    },
  });
  const sending = f.api.sendText("1@c.us", { text: "Automatic", turn_id: "turn" }, [], 10);
  await new Promise((resolve) => setImmediate(resolve));
  f.api.onMessage({ id: "true_1@c.us_HUMAN", type: "chat", body: "I'll answer", t: Date.now() });
  resolveState(snapshot);
  assert.equal(await sending, false);
  assert.equal(sends, 0);
  assert.equal(f.calls.filter((call) => call.cmd === "autoreply_pause_self").length, 1);

  // Neither an old response nor a settings edit can undo the local pause.
  f.api.applySnapshot(snapshot);
  assert.equal(await f.api.sendText("1@c.us", { text: "Automatic" }, [], 10), false);
  snapshot.chats[0].armed_at_ms = 11;
  f.api.applySnapshot(snapshot);
  assert.equal(await f.api.sendText("1@c.us", { text: "Automatic" }, [], 11), false);
  f.api.setChat({ id: "1@c.us", name: "Ada" }, "resume", false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await f.api.sendText("1@c.us", { text: "Automatic" }, [], 11), true);
  assert.equal(sends, 1);
});


test("stand-in edits and snapshots carry the login that initiated them", async () => {
  let current = "111@c.us";
  const f = fixture({ identity: () => current, invoke: (cmd, args, snapshot) => cmd === "autoreply_set_chat" ? Promise.resolve(snapshot) : undefined });
  await f.api.ensureIdentity();
  f.api.setChat({ id: "1@c.us", name: "Ada" }, "resume", false);
  await new Promise(resolve => setImmediate(resolve));
  const edit = f.calls.find(call => call.cmd === "autoreply_set_chat");
  assert.equal(edit.args.expected_identity, "111@c.us");
  current = "222@c.us";
  await f.api.ensureIdentity();
  f.api.setChat({ id: "1@c.us", name: "Ada" }, "resume", false);
  await new Promise(resolve => setImmediate(resolve));
  const edits = f.calls.filter(call => call.cmd === "autoreply_set_chat");
  assert.equal(edits[1].args.expected_identity, "222@c.us");
});


test("a login switch while reading a legacy LID cannot bind the wrong alias", async () => {
  let identity = "111@c.us";
  const f = fixture({ identity: () => identity });
  let first = true;
  f.context.__wrLegacyAccountIdentity = () => { if (first) { first = false; identity = "222@c.us"; return "999@lid"; } return ""; };
  assert.equal(await f.api.ensureIdentity(), true);
  const binds = f.calls.filter(call => call.cmd === "autoreply_bind_identity");
  assert.equal(binds.length, 1);
  assert.equal(binds[0].args.identity, "222@c.us");
  assert.equal(binds[0].args.legacyIdentity, null);
});


test("a later verified legacy LID triggers a safe rebind", async () => {
  const f = fixture({ identity: () => "111@c.us" });
  f.context.__wrVerifyLegacyAccountIdentity = () => Promise.resolve("");
  assert.equal(await f.api.ensureIdentity(), true);
  f.context.__wrVerifyLegacyAccountIdentity = () => Promise.resolve("999@lid");
  f.listeners["whatrust-legacy-identity-verified"]();
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  const binds = f.calls.filter(call => call.cmd === "autoreply_bind_identity");
  assert.equal(binds.length, 2);
  assert.equal(binds[0].args.legacyIdentity, null);
  assert.equal(binds[1].args.legacyIdentity, "999@lid");
});
