import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const contacts = new Map([["222@c.us", { name: "Sam" }], ["333@c.us", { name: "Alex Green" }], ["444@c.us", { name: "Alex White" }], ["555@c.us", { name: "Daniel Robert", shortName: "Dan" }]]);
const calls = [];
const window = {
  __WHATRUST_TEST: true,
  __WR_LANG: "en",
  WPP: {
    conn: { getMyUserWid: () => "111@c.us", getMyUserLid: () => "777@lid" },
    profile: { getMyProfileName: () => "Alex" },
    whatsapp: { ContactStore: { get: id => contacts.get(id) } },
    group: { getParticipants: async () => [{ id: "222@c.us" }, { id: "333@c.us" }, { id: "444@c.us" }, { id: "555@c.us" }] },
  },
  __TAURI__: { core: { invoke: async (command, args) => calls.push({ command, args }) } },
};
runInNewContext(readFileSync(new URL("./attention.js", import.meta.url), "utf8"), {
  window, location: { origin: "https://web.whatsapp.com" }, setTimeout, clearTimeout,
});
const api = window.__whatrustAttentionApi;
const sharedSource = { chat_id: "123@c.us", msg_id: "false_123@c.us_MESSAGE1" };
api.setSnapshot({ enabled: true, awake: true, items: [
  { state: "done", auto_resolved: true, actionable: false, message: sharedSource },
  { state: "open", actionable: true, message: sharedSource },
] });
assert.equal(api.badge().count, 1, "a resolved sibling does not hide another open item");
api.setSnapshot({ enabled: true, awake: true, items: [
  { state: "done", auto_resolved: true, actionable: false, message: sharedSource },
] });
assert.equal(api.badge().count, 0, "resolved items do not count in the badge");
api.setSnapshot({ enabled: true, group_chats: ["123@g.us"] });
const raw = {
  id: { _serialized: "false_123@g.us_MESSAGE1", remote: "123@g.us", participant: "222@c.us" },
  t: 1700000000, type: "chat", body: "@111 please confirm", author: "222@c.us",
  mentionedJidList: ["111@s.whatsapp.net"], quotedParticipant: "777@lid",
};
Object.defineProperty(raw, "quotedMsg", { get() { throw new Error("missing quote"); } });
const mappedVideo = api.mapMessage({ ...raw, type: "ptv", caption: "Watch this" });
assert.equal(mappedVideo.kind, "video");
assert.equal(mappedVideo.message.snippet, "Watch this");
const mapped = api.mapMessage(raw);
assert.equal(mapped.group_context.mentions[0].is_self, true);
assert.equal(mapped.group_context.quoted_author.is_self, true);
assert.equal(mapped.group_context.participants[0].name, "Sam");
assert.equal(mapped.group_context.self_name, "Alex");
assert.equal(mapped.group_context.self_identity_known, true);
const withoutLid = window.WPP.conn.getMyUserLid;
window.WPP.conn.getMyUserLid = () => { throw new Error("not ready"); };
assert.equal(api.mapMessage(raw).group_context.self_identity_known, false);
window.WPP.conn.getMyUserLid = withoutLid;
raw.mentionedJidList = { 0: "222@c.us", 1: "111@c.us", length: 2 };
assert.equal(api.mapMessage(raw).group_context.mentions.length, 2);
raw.mentionedJidList = Array.from({ length: 13 }, (_, index) => `${index + 200}@c.us`);
raw.mentionedJidList.push("111@c.us");
const manyTags = api.mapMessage(raw).group_context;
assert.equal(manyTags.mentions_incomplete, true);
assert.equal(manyTags.mentions.some(person => person.is_self), true);
raw.mentionedJidList = ["222@c.us"];
assert.equal(api.mapMessage(raw).group_context.mentions[0].is_self, false);
raw.body = "Alex, can you confirm?";
const named = api.mapMessage(raw);
await api.ingest([named]);
const participants = calls[0].args.messages[0].group_context.participants;
assert.equal(participants.filter(person => person.name.startsWith("Alex ")).length, 2);
assert.equal(calls[0].args.messages[0].group_context.roster_incomplete, false);
raw.body = "Dan, can you confirm?";
await api.ingest([api.mapMessage(raw)]);
const dan = calls[1].args.messages[0].group_context.participants.find(person => person.name === "Daniel Robert");
assert.equal(dan.aliases[0], "Dan");
api.setSnapshot({ enabled: true, group_chats: [] });
assert.equal(api.mapMessage(raw), null);
await api.ingest([named]);
assert.equal(calls.length, 2);

// A recovered connection must be reported before the history scan completes.
const recoveryCalls = [];
const recoveredState = { enabled: true, pause: "offline", since: 123, items: [] };
const recoveryWindow = {
  __WHATRUST_TEST: true,
  WPP: { isReady: true, conn: {}, chat: { list: async () => {
    assert.equal(recoveryCalls[0].command, "attention_ingest");
    assert.equal(recoveryCalls[0].args.coverage.offline, undefined);
    assert.equal(recoveryCalls[1].command, "attention_list");
    return [];
  } } },
  __TAURI__: { core: { invoke: async (command, args) => {
    recoveryCalls.push({ command, args });
    if (command === "attention_list") return { ...recoveredState, pause: "" };
  } } },
  dispatchEvent() {},
};
runInNewContext(readFileSync(new URL("./attention.js", import.meta.url), "utf8"), {
  window: recoveryWindow, location: { origin: "https://web.whatsapp.com" }, setTimeout, clearTimeout, Event: class {},
});
recoveryWindow.__whatrustAttentionApi.setSnapshot(recoveredState);
await recoveryWindow.__whatrustAttentionApi.collect(recoveredState);
assert.equal(recoveryCalls[0].args.coverage.partial, true);
console.log("Needs Attention group collection tests passed");
