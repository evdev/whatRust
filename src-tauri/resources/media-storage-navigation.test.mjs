import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function fixture() {
  const calls = [];
  const root = { location: { origin: "https://web.whatsapp.com" }, setTimeout, clearTimeout,
    WPP: { isReady: true, conn: { isAuthenticated: () => true, getMyUserWid: () => ({ _serialized: "123@s.whatsapp.net" }) },
      whatsapp: { Socket: { state: "CONNECTED" } }, chat: {
        get: id => id === "456@c.us" ? { formattedTitle: "  Alice  " } : null,
        openChatAt: async (...args) => { calls.push(args); return true; },
      } } };
  runInNewContext(readFileSync(new URL("./media-storage-navigation.js", import.meta.url), "utf8"), root);
  return { root, calls };
}

test("identity normalizes phone IDs, waits for a phone ID, and rejects unavailable sessions", async () => {
  const { root } = fixture();
  assert.equal(root.__wrMediaAccountIdentity(), "123@c.us");
  root.WPP.conn.getMyUserWid = () => null;
  root.WPP.conn.getMyUserLid = () => ({ _serialized: "789@lid" });
  assert.equal(root.__wrMediaAccountIdentity(), "");
  root.WPP.whatsapp.Socket.state = "UNPAIRED";
  assert.equal(root.__wrMediaAccountIdentity(), "");
  root.WPP.whatsapp.Socket.state = "CONNECTED";
  root.__whatrustLocked = true;
  assert.equal(root.__wrMediaAccountIdentity(), "");
  assert.equal(root.__wrStandinAccountIdentity(), "");
  root.WPP.conn.getMyUserId = () => "123@c.us";
  assert.equal(root.__wrStandinAccountIdentity(), "123@c.us");
  root.WPP.contact = { getPnLidEntry: async () => ({ phoneNumber: "123@c.us", lid: "789@lid" }) };
  assert.equal(await root.__wrVerifyLegacyAccountIdentity(), "789@lid");
  assert.equal(root.__wrLegacyAccountIdentity(), "789@lid");
  root.__whatrustLocked = false;
  root.WPP.conn.isAuthenticated = () => false;
  assert.equal(root.__wrMediaAccountIdentity(), "");
  assert.equal(root.__wrStandinAccountIdentity(), "");
});

test("background identity waits for a stable phone even when a LID arrives first", async () => {
  const { root } = fixture();
  root.WPP.conn.getMyUserWid = () => "789@lid";
  root.WPP.conn.getMyUserLid = () => "789@lid";
  assert.equal(root.__wrStandinAccountIdentity(), "");
  assert.equal(root.__wrLegacyAccountIdentity(), "");
  root.WPP.conn.getMyUserId = () => "123@c.us";
  assert.equal(root.__wrStandinAccountIdentity(), "123@c.us");
  root.WPP.contact = { getPnLidEntry: async () => ({ phoneNumber: "123@c.us", lid: "789@lid" }) };
  assert.equal(await root.__wrVerifyLegacyAccountIdentity(), "789@lid");
  assert.equal(root.__wrLegacyAccountIdentity(), "789@lid");
  root.WPP.conn.isAuthenticated = () => false;
  assert.equal(root.__wrLegacyAccountIdentity(), "");
});

test("legacy LIDs are ignored unless WhatsApp confirms the phone mapping", async () => {
  const { root } = fixture();
  root.WPP.conn.getMyUserLid = () => "789@lid";
  root.WPP.contact = { getPnLidEntry: async () => ({ phoneNumber: "123@c.us", lid: "888@lid" }) };
  assert.equal(await root.__wrVerifyLegacyAccountIdentity(), "");
  assert.equal(root.__wrLegacyAccountIdentity(), "");
  root.WPP.contact.getPnLidEntry = async () => ({ phoneNumber: "999@c.us", lid: "789@lid" });
  assert.equal(await root.__wrVerifyLegacyAccountIdentity(), "");
  assert.equal(root.__wrLegacyAccountIdentity(), "");
});

test("a late LID lookup cannot migrate a different signed-in account", async () => {
  const { root } = fixture();
  let finish;
  root.WPP.conn.getMyUserLid = () => "789@lid";
  root.WPP.contact = { getPnLidEntry: () => new Promise(resolve => { finish = resolve; }) };
  const pending = root.__wrVerifyLegacyAccountIdentity();
  await Promise.resolve();
  root.WPP.conn.getMyUserWid = () => "222@c.us";
  finish({ phoneNumber: "123@c.us", lid: "789@lid" });
  assert.equal(await pending, "");
  assert.equal(root.__wrLegacyAccountIdentity(), "");
});

test("later verification notifies listeners only once", async () => {
  const { root } = fixture();
  const events = [];
  root.Event = class { constructor(type) { this.type = type; } };
  root.dispatchEvent = event => events.push(event.type);
  root.WPP.conn.getMyUserLid = () => "789@lid";
  let ready = false;
  root.WPP.contact = { getPnLidEntry: async () => ready ? { phoneNumber: "123@c.us", lid: "789@lid" } : null };
  assert.equal(await root.__wrVerifyLegacyAccountIdentity(), "");
  ready = true;
  assert.equal(await root.__wrVerifyLegacyAccountIdentity(), "789@lid");
  assert.equal(await root.__wrVerifyLegacyAccountIdentity(), "789@lid");
  assert.deepEqual(events, ["whatrust-legacy-identity-verified"]);
});

test("concurrent verification sends one identity notification", async () => {
  const { root } = fixture();
  const events = [];
  let finish;
  const lookup = new Promise(resolve => { finish = resolve; });
  root.Event = class { constructor(type) { this.type = type; } };
  root.dispatchEvent = event => events.push(event.type);
  root.WPP.conn.getMyUserLid = () => "789@lid";
  root.WPP.contact = { getPnLidEntry: () => lookup };
  const first = root.__wrVerifyLegacyAccountIdentity(), second = root.__wrVerifyLegacyAccountIdentity();
  finish({ phoneNumber: "123@c.us", lid: "789@lid" });
  assert.equal(await first, "789@lid");
  assert.equal(await second, "789@lid");
  assert.deepEqual(events, ["whatrust-legacy-identity-verified"]);
});

test("chat names come from local models and invalid IDs are rejected", () => {
  const { root } = fixture();
  assert.equal(root.__wrMediaChatName("456@s.whatsapp.net"), "Alice");
  assert.equal(root.__wrMediaChatName("javascript:alert(1)"), "");
  root.WPP.chat.get = () => ({ formattedTitle: "456@c.us" });
  assert.equal(root.__wrMediaChatName("456@c.us"), "");
});

test("voice requests carry their login for JSON and binary payloads", async () => {
  const { root } = fixture(), calls = [];
  root.__TAURI__ = { core: { invoke: async (...args) => { calls.push(args); return "ok"; } } };
  const bytes = new Uint8Array([1, 2, 3]);
  assert.equal(await root.__wrVoiceInvoke("transcribe_voice", bytes), "ok");
  assert.equal(calls[0][1], bytes);
  assert.equal(calls[0][2].headers["x-whatrust-identity"], "123@c.us");
  await root.__wrVoiceInvoke("search_transcripts", { query: "hello" });
  assert.equal(calls[1][2].headers["x-whatrust-identity"], "123@c.us");
});

test("voice requests reject a login or connection switch before and after dispatch", async () => {
  const { root } = fixture();
  let calls = 0, finish;
  root.__TAURI__ = { core: { invoke: () => { calls++; return new Promise(resolve => { finish = resolve; }); } } };
  const notSent = root.__wrVoiceInvoke("search_transcripts", { query: "hello" });
  root.WPP.conn.getMyUserWid = () => "999@c.us";
  await assert.rejects(notSent, /identity_changed/);
  assert.equal(calls, 0);
  const pending = root.__wrVoiceInvoke("search_transcripts", { query: "hello" });
  await Promise.resolve();
  root.WPP.conn = { ...root.WPP.conn };
  finish("old result");
  await assert.rejects(pending, /identity_changed/);
});

test("opening validates message and chat, and rejects account changes during navigation", async () => {
  const { root, calls } = fixture();
  assert.equal(await root.__whatrustOpenMediaMessage("false_456@c.us_ABC", "456@c.us"), true);
  assert.deepEqual(calls, [["456@c.us", "false_456@c.us_ABC"]]);
  assert.equal(await root.__whatrustOpenMediaMessage("false_456@c.us_ABC", "999@c.us"), false);
  assert.equal(await root.__whatrustOpenMediaMessage("false_bad@c.us_ABC", "bad@c.us"), false);
  assert.equal(await root.__whatrustOpenMediaMessage("false_456@c.us_bad id", "456@c.us"), false);
  assert.equal(calls.length, 1);
  root.WPP.chat.openChatAt = async () => { root.WPP.conn.getMyUserWid = () => "999@c.us"; return true; };
  assert.equal(await root.__whatrustOpenMediaMessage("false_456@c.us_ABC", "456@c.us"), false);
});

test("opening rejects results from a replaced connection or chat API", async () => {
  for (const replace of ["connection", "model", "chat"]) {
    const { root } = fixture();
    let finish;
    root.WPP.chat.openChatAt = () => new Promise(resolve => { finish = resolve; });
    const pending = root.__whatrustOpenMediaMessage("false_456@c.us_ABC", "456@c.us");
    if (replace === "connection") root.WPP = { ...root.WPP };
    else if (replace === "model") root.WPP.conn = { ...root.WPP.conn };
    else root.WPP.chat = { ...root.WPP.chat };
    finish(true);
    assert.equal(await pending, false, replace);
  }
});

test("the news reader knows the account from WhatsApp's own storage when WA-JS is missing or not connected", () => {
  const { root } = fixture(), connected = root.WPP;
  let side = {}, code = null, stored = '"123:7@c.us"';
  root.document = { getElementById: id => id === "side" ? side : null, querySelector: () => code };
  root.localStorage = { getItem: key => key === "last-wid-md" ? stored : null };
  assert.equal(root.__wrNewsAccountIdentity(), "123@c.us");
  root.WPP = undefined;
  assert.equal(root.__wrNewsAccountIdentity(), "123@c.us");
  assert.equal(root.__wrMediaAccountIdentity(), "", "other features still wait for WhatsApp");
  side = null; assert.equal(root.__wrNewsAccountIdentity(), "", "no chat list"); side = {};
  code = {}; assert.equal(root.__wrNewsAccountIdentity(), "", "a code to scan"); code = null;
  root.__whatrustLocked = true; assert.equal(root.__wrNewsAccountIdentity(), "", "locked"); root.__whatrustLocked = false;
  for (const bad of [null, "not json", '"789@lid"', '{"a":1}']) { stored = bad; assert.equal(root.__wrNewsAccountIdentity(), "", String(bad)); }
  stored = '"123:7@c.us"';
  root.WPP = connected; connected.conn.isAuthenticated = () => false;
  assert.equal(root.__wrNewsAccountIdentity(), "123@c.us", "registered but not connected yet");
  connected.whatsapp.Socket.state = "UNPAIRED"; assert.equal(root.__wrNewsAccountIdentity(), "", "signed out");
});
