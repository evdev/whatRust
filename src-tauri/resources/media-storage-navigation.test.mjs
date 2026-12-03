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

test("identity normalizes phone IDs, falls back to LID, and rejects unavailable sessions", () => {
  const { root } = fixture();
  assert.equal(root.__wrMediaAccountIdentity(), "123@c.us");
  root.WPP.conn.getMyUserWid = () => null;
  root.WPP.conn.getMyUserLid = () => ({ _serialized: "789@lid" });
  assert.equal(root.__wrMediaAccountIdentity(), "789@lid");
  root.WPP.whatsapp.Socket.state = "UNPAIRED";
  assert.equal(root.__wrMediaAccountIdentity(), "");
  root.WPP.whatsapp.Socket.state = "CONNECTED";
  root.__whatrustLocked = true;
  assert.equal(root.__wrMediaAccountIdentity(), "");
  root.__whatrustLocked = false;
  root.WPP.conn.isAuthenticated = () => false;
  assert.equal(root.__wrMediaAccountIdentity(), "");
});

test("chat names come from local models and invalid IDs are rejected", () => {
  const { root } = fixture();
  assert.equal(root.__wrMediaChatName("456@s.whatsapp.net"), "Alice");
  assert.equal(root.__wrMediaChatName("javascript:alert(1)"), "");
  root.WPP.chat.get = () => ({ formattedTitle: "456@c.us" });
  assert.equal(root.__wrMediaChatName("456@c.us"), "");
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
