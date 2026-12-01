// Run: node --test src-tauri/resources/gap-recovery.test.mjs
//
// The page half of offline recovery: which conversations a gap touches, what
// counts as "missed", and the one-line-per-conversation summary.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("./gap-recovery.js", import.meta.url), "utf8");

function load() {
  const sandbox = { __WHATRUST_GAP_TEST: true, Object, Number, String, Date };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: "gap-recovery.js" });
  return sandbox.__wrGapRecoveryApi;
}

const WATERMARK = 1_700_000_000_000;

// Values from the sandbox carry that realm's Array prototype, so copy them into
// this one before comparing.
const plain = (value) => JSON.parse(JSON.stringify(value));

test("seconds and milliseconds are both read as a moment in time", () => {
  const api = load();
  assert.equal(api.stamp(1_700_000_000), WATERMARK);
  assert.equal(api.stamp(1_700_000_000_000), WATERMARK);
  assert.equal(api.stamp(0), 0);
  assert.equal(api.stamp(null), 0);
  assert.equal(api.stamp(undefined), 0);
});

test("only conversations with activity past the watermark are opened", () => {
  const api = load();
  const list = [
    { id: "111@c.us", t: 1_700_000_500, formattedTitle: "Ana" },
    { id: "222@c.us", t: 1_699_999_000, formattedTitle: "Old" },
    { id: "333@g.us", t: 1_700_000_400, formattedTitle: "Crew" },
    { id: "status@broadcast", t: 1_700_000_900 },
    { id: "444@newsletter", t: 1_700_000_800 },
  ];
  const out = api.candidates(list, WATERMARK, 10);
  assert.deepEqual(
    plain(out.map((c) => c.id)),
    ["111@c.us", "333@g.us"],
    "a direct chat and a group with news; not old, status or newsletter"
  );
  assert.equal(out.truncated, false);
});

test("a conversation the server still owes a message is included even without a local timestamp", () => {
  const api = load();
  // A message delivered to a dead socket never updates the chat's own `t`, so
  // an old timestamp proves nothing. The unread count is what says "the server
  // still owes this device a message".
  const list = [{ id: "555@c.us", unreadCount: 2, t: 1_699_000_000 }];
  const out = api.candidates(list, WATERMARK, 10);
  assert.deepEqual(plain(out.map((c) => c.id)), ["555@c.us"]);
});

test("a read conversation with nothing past the mark is not opened", () => {
  const api = load();
  const list = [{ id: "555@c.us", unreadCount: 0, t: 1_699_000_000 }];
  assert.equal(api.candidates(list, WATERMARK, 10).length, 0);
});

test("the newest conversations are swept first and truncation is reported", () => {
  const api = load();
  const list = [
    { id: "a@c.us", t: 1_700_000_100 },
    { id: "b@c.us", t: 1_700_000_400 },
    { id: "c@c.us", t: 1_700_000_900 },
  ];
  const out = api.candidates(list, WATERMARK, 2);
  assert.deepEqual(plain(out.map((c) => c.id)), ["c@c.us", "b@c.us"]);
  assert.equal(out.truncated, true, "the sweep must not advance past what it skipped");
});

test("duplicate ids are collapsed and malformed entries ignored", () => {
  const api = load();
  const list = [
    { id: "a@c.us", t: 1_700_000_100 },
    { id: "a@c.us", t: 1_700_000_200 },
    { id: null, t: 1_700_000_300 },
    { t: 1_700_000_300 },
  ];
  assert.equal(api.candidates(list, WATERMARK, 10).length, 1);
});

function msg(t, sender, fromMe) {
  return {
    id: { fromMe: !!fromMe, _serialized: (fromMe ? "true_" : "false_") + "x_" + t },
    t,
    notifyName: sender || "",
  };
}

test("messages older than the watermark, and our own, are not missed", () => {
  const api = load();
  const list = [
    msg(WATERMARK + 5000, "Ana"),
    msg(WATERMARK - 5000, "Ana"),
    msg(WATERMARK + 9000, "Me", true),
    msg(WATERMARK + 1000, "Bo"),
  ];
  const out = api.newerThan(list, WATERMARK, 40);
  assert.deepEqual(
    plain(out.map((m) => m.sender)),
    ["Ana", "Bo"],
    "newest first, incoming only, nothing at or before the mark"
  );
});

test("a read is capped so a huge backlog cannot stall the sweep", () => {
  const api = load();
  const list = [];
  for (let i = 0; i < 100; i += 1) list.push(msg(WATERMARK + 1000 + i, "Ana"));
  assert.equal(api.newerThan(list, WATERMARK, 5).length, 5);
});

test("the summary is one entry per conversation, with a count and a cap", () => {
  const api = load();
  const rows = [
    { chat_id: "a@c.us", chat_name: "Ana", sender: "Ana", at: WATERMARK + 3000 },
    { chat_id: "a@c.us", chat_name: "Ana", sender: "Ana", at: WATERMARK + 2000 },
    { chat_id: "a@c.us", chat_name: "Ana", sender: "Ana", at: WATERMARK + 1000 },
    { chat_id: "b@g.us", chat_name: "Crew", sender: "Bo", at: WATERMARK + 500 },
  ];
  const out = api.summarize(rows, 0, 6);
  assert.equal(out.length, 2, "three messages in one chat are one line");
  assert.equal(out[0].chat_id, "a@c.us");
  assert.equal(out[0].count, 3);
  assert.equal(out[1].count, 1);
  assert.equal(out[0].senders[0], "Ana");
});

test("the summary names at most three senders and counts at most 99", () => {
  const api = load();
  const rows = [];
  for (let i = 0; i < 150; i += 1) {
    rows.push({ chat_id: "a@g.us", chat_name: "Crew", sender: "S" + i, at: WATERMARK + i });
  }
  const out = api.summarize(rows, 0, 6);
  assert.equal(out[0].count, api.LIMITS.maxCounted);
  assert.ok(out[0].senders.length <= 3);
});

test("summarize can drop anything at or before a mark", () => {
  const api = load();
  const rows = [
    { chat_id: "a@c.us", chat_name: "Ana", at: WATERMARK },
    { chat_id: "b@c.us", chat_name: "Bo", at: WATERMARK + 1 },
  ];
  const out = api.summarize(rows, WATERMARK, 6);
  assert.deepEqual(plain(out.map((r) => r.chat_id)), ["b@c.us"]);
});

test("a chat without a name falls back to its sender", () => {
  const api = load();
  const out = api.summarize(
    [{ chat_id: "a@c.us", chat_name: "", sender: "Ana", at: WATERMARK + 1 }],
    0,
    6
  );
  assert.equal(out[0].chat_name, "");
  assert.equal(out[0].senders[0], "Ana");
});

test("a connection that is offline or still starting is not swept", () => {
  const api = load();
  assert.equal(api.live(null), false);
  assert.equal(api.live({}), false);
  assert.equal(api.live({ conn: { isOnline: () => false } }), false);
  assert.equal(api.live({ conn: { isMainReady: () => false, isOnline: () => true } }), false);
  assert.equal(api.live({ conn: { isMainReady: () => true, isOnline: () => true } }), true);
  assert.equal(api.live({ conn: { isOnline: () => true } }), true, "no isMainReady is not a veto");
});

test("throwing connection getters count as not live", () => {
  const api = load();
  const hostile = {
    conn: {
      get isOnline() {
        throw new Error("boom");
      },
    },
  };
  assert.equal(api.live(hostile), false, "a throwing getter must not crash the sweep");
});

test("the bridge marks the gap before a recovery reload", () => {
  const bridge = fs.readFileSync(new URL("./bridge.js", import.meta.url), "utf8");
  const recover = bridge.slice(bridge.indexOf("function recoverConnection"));
  const body = recover.slice(0, recover.indexOf("window.__whatrustRecoverConnection"));
  const markAt = body.indexOf("__wrGapMark");
  const reloadAt = body.indexOf("reloadFresh");
  assert.ok(markAt > -1, "recoverConnection must call __wrGapMark");
  assert.ok(markAt < reloadAt, "the gap must be recorded before the page is replaced");
});

test("a live arrival before the sweep cannot hide the gap behind it", () => {
  const api = load();
  let state = { watermark: WATERMARK, floor: 0, gapStart: 0, pending: false };
  state = { ...state, ...api.beginGap(state, WATERMARK + 60_000) };
  assert.equal(api.gapMark(state), WATERMARK, "the sweep starts where the account had got to");
  // A fresh message arrives and moves the live watermark forward.
  state.watermark = WATERMARK + 90_000;
  assert.equal(
    api.gapMark(state),
    WATERMARK,
    "the gap mark must not follow the live watermark, or the missed messages are skipped"
  );
  // A second drop while the gap is still open keeps the original start.
  const again = api.beginGap(state, WATERMARK + 120_000);
  assert.equal(api.gapMark(again), WATERMARK);
  assert.equal(again.gapStart, WATERMARK + 60_000, "the gap starts at the first drop");
});

test("with no gap recorded the sweep mark is simply the watermark", () => {
  const api = load();
  assert.equal(api.gapMark({ watermark: WATERMARK, floor: 0 }), WATERMARK);
  assert.equal(api.gapMark({ watermark: 5, floor: 9 }), 9, "a recorded floor wins");
});

test("the offline indicator records a gap too, so a self-healing socket is still swept", () => {
  const sync = fs.readFileSync(new URL("./sync-status.js", import.meta.url), "utf8");
  assert.match(
    sync,
    /raw === "offline" && typeof target\.__wrGapMark === "function"/,
    "sync-status.js must call __wrGapMark when it decides the session is offline"
  );
});

test("the watermark only ever moves forward after a sweep", () => {
  const api = load();
  const mark = WATERMARK;
  // Forward to the newest recovered message.
  assert.equal(api.advanceWatermark({ watermark: mark }, mark + 5000), mark + 5000);
  // A live arrival pushed it further while the sweep ran: never rewind, or the
  // next sweep would report the same messages again.
  assert.equal(api.advanceWatermark({ watermark: mark + 9000 }, mark + 5000), mark + 9000);
  // Nothing recovered: leave it alone rather than clearing it.
  assert.equal(api.advanceWatermark({ watermark: mark }, 0), mark);
  assert.equal(api.advanceWatermark({ watermark: mark }, mark), mark);
  // A timestamp in the future would otherwise hide every real message.
  assert.equal(api.advanceWatermark({ watermark: mark }, Date.now() + 120_000), mark);
});

test("an unread count that did not grow is not treated as missed", () => {
  const api = load();
  const list = [{ id: "555@c.us", unreadCount: 2, t: 1_699_000_000 }];
  const same = api.candidates(list, WATERMARK, 10, null, { "555@c.us": 2 });
  assert.equal(same.length, 0, "already unread before the gap is not news");
  const grew = api.candidates(list, WATERMARK, 10, null, { "555@c.us": 1 });
  assert.deepEqual(plain(grew.map((c) => c.id)), ["555@c.us"]);
});

test("a conversation that moved is read before an older one whose badge merely grew", () => {
  const api = load();
  const list = [
    { id: "old@c.us", unreadCount: 4, t: 1_600_000_000 },
    { id: "new@c.us", unreadCount: 1, t: 1_700_000_500 },
  ];
  const out = api.candidates(list, WATERMARK, 1, null, { "old@c.us": 1, "new@c.us": 1 });
  assert.equal(out[0].id, "new@c.us");
  assert.equal(out.truncated, true);
});

test("a conversation already read this pass is not read again", () => {
  const api = load();
  const list = [
    { id: "a@c.us", t: 1_700_000_400 },
    { id: "b@c.us", t: 1_700_000_200 },
  ];
  const out = api.candidates(list, WATERMARK, 10, { "a@c.us": true });
  assert.deepEqual(plain(out.map((c) => c.id)), ["b@c.us"]);
  assert.equal(out.truncated, false);
});

test("a healthy session catches the watermark up to the chat list", () => {
  const api = load();
  const pending = { watermark: WATERMARK, pending: true };
  assert.equal(api.noteHealthy(pending, WATERMARK + 50_000, WATERMARK + 80_000), WATERMARK);
  const healthy = { watermark: WATERMARK, pending: false };
  assert.equal(api.noteHealthy(healthy, WATERMARK + 50_000, WATERMARK + 80_000), WATERMARK + 50_000);
  assert.equal(api.noteHealthy({ watermark: 0, pending: false }, 0, WATERMARK), WATERMARK);
  // Never rewind: a short blip must not replay history the user already has.
  assert.equal(api.noteHealthy(healthy, WATERMARK - 1000, WATERMARK + 1), WATERMARK);
});

test("the sweep waits for history to finish arriving, then stops", () => {
  const api = load();
  const limits = api.LIMITS;
  const start = 1_000_000;
  assert.equal(api.catchupReady(0, start, 5, 5, false, limits), false);
  // Too soon, even when the list has not moved.
  assert.equal(api.catchupReady(start, start + limits.stableMs - 1, 5, 5, false, limits), false);
  assert.equal(api.catchupReady(start, start + limits.stableMs, 5, 5, false, limits), true);
  // The list moved: history is still being written.
  assert.equal(api.catchupReady(start, start + limits.stableMs, 6, 5, false, limits), false);
  // A pass that left conversations unread is not settled before the window ends.
  assert.equal(api.catchupReady(start, start + limits.stableMs, 5, 5, true, limits), false);
  assert.equal(api.catchupReady(start, start + limits.catchupMs, 6, 5, true, limits), true);
});

test("messages already read replace a count taken from the unread badge", () => {
  const api = load();
  const badge = { count: 5, certain: false };
  const real = { count: 2, certain: true };
  assert.equal(api.prefer(badge, real).certain, true);
  assert.equal(api.prefer(badge, real).count, 2, "the real messages win even when fewer");
  assert.equal(api.prefer(real, badge).certain, true, "a later badge must not cover messages");
  assert.equal(api.prefer(real, badge).count, 2);
  const more = { count: 4, certain: true };
  assert.equal(api.prefer(real, more).count, 4);
});

test("recovery does not open chats or treat a browser blip as a gap", () => {
  assert.equal(source.includes("openChatBottom"), false);
  assert.equal(source.includes('addEventListener("offline"'), false);
});
