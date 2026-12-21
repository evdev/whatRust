// Run: node --test src-tauri/resources/gap-recovery.test.mjs
//
// The page half of offline recovery: which conversations a gap touches, what
// counts as "missed", and the one-line-per-conversation summary.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("./gap-recovery.js", import.meta.url), "utf8");
function launch(root) {
  if (!root.__wrScheduleIdentity) root.__wrScheduleIdentity = () => "111@c.us";
  vm.runInNewContext(source, root, { filename: "gap-recovery.js" });
}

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
  assert.equal(api.catchupReady(0, start, start, false, limits), false);
  // Too soon, even when the list has not moved.
  assert.equal(api.catchupReady(start, start + limits.stableMs - 1, start, false, limits), false);
  assert.equal(api.catchupReady(start, start + limits.stableMs, start, false, limits), true);
  // A recent list change starts a fresh quiet period.
  assert.equal(api.catchupReady(start, start + limits.stableMs, start + limits.stableMs - 1, false, limits), false);
  assert.equal(api.catchupReady(start, start + limits.stableMs, 0, false, limits), false);
  // A pass that left conversations unread must complete even after the window.
  assert.equal(api.catchupReady(start, start + limits.stableMs, start, true, limits), false);
  assert.equal(api.catchupReady(start, start + limits.catchupMs, start + limits.catchupMs, true, limits), false);
  assert.equal(api.catchupReady(start, start + limits.catchupMs, start + limits.catchupMs, false, limits), true);
});

test("recovery revisits a chat as history arrives and waits for a full quiet period", async () => {
  let now = WATERMARK + 5000;
  class ClockDate extends Date { static now() { return now; } }
  let latest = WATERMARK, other = 0, messages = [], reads = 0;
  const reports = [], storage = new Map();
  const root = {
    location: { origin: "https://web.whatsapp.com" },
    Date: ClockDate, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: () => 1, clearTimeout() {}, setInterval() {}, addEventListener() {},
    __TAURI__: { core: { invoke: async (command, args) => { if (command === "gap_recovery_report") reports.push(args); } } },
    WPP: {
      conn: { isOnline: () => true, isMainReady: () => true }, on() {},
      chat: {
        list: async () => [{ id: "111@c.us", t: latest, formattedTitle: "Ana" },
          ...(other ? [{ id: "222@c.us", t: other, formattedTitle: "Bo" }] : [])],
        getMessages: async id => { reads++; return id === "111@c.us" ? messages : [msg(other, "Bo")]; },
      },
    },
  };
  root.window = root; root.globalThis = root;
  launch(root);
  await new Promise(resolve => setImmediate(resolve));
  root.__wrGapMark();
  latest = WATERMARK + 1000; messages = [msg(latest, "Ana")];
  await root.__wrGapSweep();
  now += 16_000;
  latest = WATERMARK + 2000; messages = [msg(latest, "Ana"), msg(WATERMARK + 1000, "Ana")];
  await root.__wrGapSweep();
  assert.equal(reads, 2, "a second pass reads the same chat after more history arrives");
  now += 31_000;
  other = WATERMARK + 1500;
  await root.__wrGapSweep();
  assert.equal(reports.length, 0, "a change during catch-up restarts the quiet period");
  now += 15_000;
  await root.__wrGapSweep();
  assert.equal(reports.length, 0, "a different chat changing without a new overall maximum also restarts the quiet period");
  now += 30_000;
  await root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports.length, 1);
  assert.equal(reports[0].identity, "111@c.us");
  assert.equal(reports[0].chats[0].count, 2, "the summary includes the later message");
  assert.equal(root.__wrGapInspect().pending, false);
});

test("repeated sweeps page through every chat before revisiting the first", async () => {
  class ClockDate extends Date { static now() { return WATERMARK + 5000; } }
  let list = [{ id: "old@c.us", t: WATERMARK }];
  const reads = [], storage = new Map();
  const root = {
    location: { origin: "https://web.whatsapp.com" }, Date: ClockDate, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: () => 1, clearTimeout() {}, setInterval() {}, addEventListener() {},
    __TAURI__: { core: { invoke: async () => {} } },
    WPP: {
      conn: { isOnline: () => true, isMainReady: () => true }, on() {},
      chat: { list: async () => list, getMessages: async id => { reads.push(id); return [msg(WATERMARK + 1000, id)]; } },
    },
  };
  root.window = root; root.globalThis = root;
  launch(root);
  await new Promise(resolve => setImmediate(resolve));
  root.__wrGapMark();
  list = Array.from({ length: 41 }, (_, i) => ({ id: `${i}@c.us`, t: WATERMARK + 1000 }));
  await root.__wrGapSweep();
  assert.equal(reads.length, 40);
  await root.__wrGapSweep();
  assert.equal(new Set(reads).size, 41, "the last chat is visited before any repeats");
  assert.equal(reads.length, 41);
  await root.__wrGapSweep();
  assert.equal(reads.length, 81, "a new pass starts after the full list has been visited");
});

test("slow reads do not let the catch-up deadline skip remaining chats", async () => {
  let now = WATERMARK + 5000;
  class ClockDate extends Date { static now() { return now; } }
  let list = [{ id: "old@c.us", t: WATERMARK }];
  const reads = [], reports = [], storage = new Map();
  const root = {
    location: { origin: "https://web.whatsapp.com" }, Date: ClockDate, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: () => 1, clearTimeout() {}, setInterval() {}, addEventListener() {},
    __TAURI__: { core: { invoke: async (command, args) => { if (command === "gap_recovery_report") reports.push(args); } } },
    WPP: {
      conn: { isOnline: () => true, isMainReady: () => true }, on() {},
      chat: { list: async () => list, getMessages: async id => { reads.push(id); now += 4000; return [msg(WATERMARK + 1000, id)]; } },
    },
  };
  root.window = root; root.globalThis = root;
  launch(root);
  await new Promise(resolve => setImmediate(resolve));
  root.__wrGapMark();
  list = Array.from({ length: 41 }, (_, i) => ({ id: `${i}@c.us`, t: WATERMARK + 1000 }));
  await root.__wrGapSweep();
  assert.equal(reads.length, 40);
  assert.equal(root.__wrGapInspect().pending, true);
  assert.equal(reports.length, 0, "the first truncated pass must not report or advance the watermark");
  await root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(new Set(reads).size, 41);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].chats.length, 41, "the report includes the final chat");
});

test("failed reads do not starve later chats or close a truncated sweep", async () => {
  let now = WATERMARK + 5000;
  class ClockDate extends Date { static now() { return now; } }
  let list = [{ id: "old@c.us", t: WATERMARK }];
  const reads = [], storage = new Map(), reports = [];
  const root = {
    location: { origin: "https://web.whatsapp.com" }, Date: ClockDate, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: () => 1, clearTimeout() {}, setInterval() {}, addEventListener() {},
    __TAURI__: { core: { invoke: async (command, args) => { if (command === "gap_recovery_report") reports.push(args); } } },
    WPP: {
      conn: { isOnline: () => true, isMainReady: () => true }, on() {},
      chat: { list: async () => list, getMessages: async id => {
        reads.push(id);
        if (id !== "40@c.us") throw new Error("unavailable");
        return [msg(WATERMARK + 1000, id)];
      } },
    },
  };
  root.window = root; root.globalThis = root;
  launch(root);
  await new Promise(resolve => setImmediate(resolve));
  root.__wrGapMark();
  list = Array.from({ length: 41 }, (_, i) => ({ id: `${i}@c.us`, t: WATERMARK + 1000 }));
  now += 121_000;
  await root.__wrGapSweep();
  await root.__wrGapSweep();
  assert.ok(reads.includes("40@c.us"));
  assert.equal(root.__wrGapInspect().pending, true);
  assert.equal(reports.length, 0);
});

function reconnectFixture(storage = new Map(), start = WATERMARK + 5000, identity = null) {
  let now = start, online = true, latest = WATERMARK, unread = 0, messages = [], read;
  class ClockDate extends Date { static now() { return now; } }
  const reports = [];
  let report = async args => { reports.push(args); };
  const root = {
    location: { origin: "https://web.whatsapp.com" }, Date: ClockDate, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: () => 1, clearTimeout() {}, setInterval() {}, addEventListener() {},
    __TAURI__: { core: { invoke: async (command, args) => { if (command === "gap_recovery_report") await report(args); } } },
    WPP: {
      conn: { isOnline: () => online, isMainReady: () => true }, on() {},
      chat: {
        list: async () => [{ id: "111@c.us", t: latest, unreadCount: unread, formattedTitle: "Ana" }],
        getMessages: () => read ? read() : Promise.resolve(messages),
      },
    },
  };
  if (identity) root.__wrScheduleIdentity = identity;
  root.window = root; root.globalThis = root;
  launch(root);
  return { root, reports, storage, advance: ms => { now += ms; }, time: () => now,
    online: value => { online = value; }, unread: value => { unread = value; }, history: (at, rows) => { latest = at; messages = rows; },
    read: fn => { read = fn; }, report: fn => { report = fn; } };
}

test("a login change on the same connection isolates pending recovery and saved baselines", async () => {
  let identity = "111@c.us", release;
  const f = reconnectFixture(new Map(), WATERMARK + 5000, () => identity);
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  f.read(() => new Promise(resolve => { release = resolve; }));
  const oldSweep = f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  identity = "222@c.us";
  release([msg(WATERMARK + 1000, "Ana")]);
  await oldSweep;
  assert.equal(f.reports.length, 0);
  assert.equal(f.root.__wrGapInspect().pending, false);
  assert.equal(f.root.__wrGapInspect().watermark, 0);
  assert.equal(JSON.parse(f.storage.get("__wr_gap:111@c.us")).pending, true);

  identity = "111@c.us";
  f.read(() => Promise.resolve([msg(WATERMARK + 1000, "Ana")]));
  await f.root.__wrGapSweep();
  assert.equal(f.root.__wrGapInspect().pending, true);
  assert.equal(f.root.__wrGapInspect().floor, WATERMARK);
  f.advance(46_000);
  await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].chats[0].count, 1);
});

test("recovery waits for a verified login and does not reuse an unscoped legacy baseline", async () => {
  let identity = "";
  const storage = new Map([["__wr_gap", JSON.stringify({ watermark: WATERMARK, floor: WATERMARK, pending: true, gapStart: WATERMARK + 1 })]]);
  const f = reconnectFixture(storage, WATERMARK + 5000, () => identity);
  await new Promise(resolve => setImmediate(resolve));
  await f.root.__wrGapSweep();
  assert.equal(f.reports.length, 0);
  identity = "222@c.us";
  await f.root.__wrGapSweep();
  assert.equal(f.root.__wrGapInspect().pending, false);
  assert.equal(f.root.__wrGapInspect().watermark, 0);
  assert.equal(f.reports.length, 0);
});

test("a temporary authentication loss preserves the same login's pending gap", async () => {
  let identity = "111@c.us";
  const f = reconnectFixture(new Map(), WATERMARK + 5000, () => identity);
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  identity = "";
  await f.root.__wrGapSweep();
  assert.equal(f.root.__wrGapInspect().pending, true);
  identity = "111@c.us";
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  await f.root.__wrGapSweep();
  f.advance(46_000);
  await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 1);
  assert.equal(f.root.__wrGapInspect().pending, false);
});

test("a late report from an old login cannot update the new login's recovery state", async () => {
  let identity = "111@c.us", finishReport;
  const f = reconnectFixture(new Map(), WATERMARK + 5000, () => identity);
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  f.report(args => { f.reports.push(args); return new Promise(resolve => { finishReport = resolve; }); });
  await f.root.__wrGapSweep();
  f.advance(46_000);
  await f.root.__wrGapSweep();
  assert.equal(f.reports.length, 1);
  identity = "222@c.us";
  await f.root.__wrGapSweep();
  finishReport();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.root.__wrGapInspect().pending, false);
  assert.equal(f.root.__wrGapInspect().watermark, 0);
  assert.equal(JSON.parse(f.storage.get("__wr_gap:111@c.us")).pending, true);
});

test("failed and malformed chat reads keep the gap open until history can be read", async () => {
  for (const failedRead of [() => Promise.reject(new Error("unavailable")), () => Promise.resolve(null)]) {
    const f = reconnectFixture();
    await new Promise(resolve => setImmediate(resolve));
    f.root.__wrGapMark();
    f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
    f.read(failedRead);
    await f.root.__wrGapSweep();
    f.advance(121_000);
    await f.root.__wrGapSweep();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.root.__wrGapInspect().pending, true);
    assert.equal(f.reports.length, 0);

    f.read(() => Promise.resolve([msg(WATERMARK + 1000, "Ana")]));
    await f.root.__wrGapSweep();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.reports.length, 1);
    assert.equal(f.reports[0].chats[0].count, 1);
    assert.equal(f.root.__wrGapInspect().pending, false);
  }
});

test("a second disconnect invalidates an in-flight history sweep and restarts catch-up", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  let finishRead;
  f.read(() => new Promise(resolve => { finishRead = resolve; }));
  const oldSweep = f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  f.advance(130_000); f.online(false); f.root.__wrGapMark();
  finishRead([msg(WATERMARK + 1000, "Ana")]);
  await oldSweep;
  assert.equal(f.root.__wrGapInspect().pending, true, "the obsolete sweep cannot close the gap");
  assert.equal(f.root.__wrGapInspect().floor, WATERMARK, "the original recovery floor is preserved");
  assert.equal(f.reports.length, 0);
  f.online(true); f.read(null);
  f.history(WATERMARK + 2000, [msg(WATERMARK + 2000, "Ana"), msg(WATERMARK + 1000, "Ana")]);
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].chats[0].count, 2);
});

test("a disconnect while a report is in flight retains a new gap", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  let finishReport;
  f.report(args => { f.reports.push(args); return new Promise(resolve => { finishReport = resolve; }); });
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  assert.equal(f.reports.length, 1);
  f.advance(1000); f.online(false); f.root.__wrGapMark();
  const secondDrop = f.time();
  finishReport(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.root.__wrGapInspect().pending, true, "the old report cannot clear the new outage");
  assert.equal(f.root.__wrGapInspect().floor, WATERMARK);
  assert.equal(f.root.__wrGapInspect().gapStart, secondDrop, "the next report gets a distinct scope");
  f.online(true);
  f.report(async args => { f.reports.push(args); });
  f.history(WATERMARK + 2000, [msg(WATERMARK + 2000, "Ana"), msg(WATERMARK + 1000, "Ana")]);
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 2);
  assert.equal(f.reports[1].chats[0].count, 1, "the first report's message is not counted again");
  assert.notEqual(f.reports[0].scope, f.reports[1].scope);
  assert.equal(f.root.__wrGapInspect().pending, false);
});

test("overlapping recovery remembers reported IDs across a reload and retains older late history", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  const first = { id: { _serialized: "false_111@c.us_FIRST_333@c.us" }, t: WATERMARK + 2000, notifyName: "Ana" };
  f.history(WATERMARK + 2000, [first]);
  let finishReport;
  f.report(args => { f.reports.push(args); return new Promise(resolve => { finishReport = resolve; }); });
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  f.advance(1000); f.online(false); f.root.__wrGapMark();
  finishReport(); await new Promise(resolve => setImmediate(resolve));
  const restored = reconnectFixture(f.storage, f.time());
  const firstAlias = { ...first, id: { _serialized: "false_111@c.us_FIRST" } };
  const late = { id: { _serialized: "false_111@c.us_LATE" }, t: WATERMARK + 1000, notifyName: "Ana" };
  restored.history(WATERMARK + 2000, [firstAlias, late]);
  await restored.root.__wrGapSweep();
  restored.advance(46_000); await restored.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restored.reports.length, 1);
  assert.equal(restored.reports[0].chats[0].count, 1, "the already-reported alias is excluded but older late history remains");
  assert.deepEqual(JSON.parse(f.storage.get("__wr_gap:111@c.us")).reported, {}, "reported IDs are cleared when recovery finishes");
});

test("a provisional chat without a timestamp does not move the watermark to now", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  // The unread count grew, but the chat carries no message timestamp and its
  // history is not in the store yet.
  f.unread(2);
  f.root.WPP.chat.list = async () => [{ id: "111@c.us", t: 0, unreadCount: 2, formattedTitle: "Ana" }];
  f.read(() => Promise.resolve([]));
  f.report(async args => { f.reports.push(args); });
  await f.root.__wrGapSweep();
  f.advance(121_000);
  await f.root.__wrGapSweep();
  await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].chats[0].count, 2, "the growth is still reported");
  assert.equal(f.root.__wrGapInspect().watermark, WATERMARK,
    "an unread chat with no timestamp must not move the watermark to now");
});

test("a provisional chat is named before chats whose messages were read", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 5000, [msg(WATERMARK + 5000, "Ana")]);
  f.unread(1);
  f.report(async args => { f.reports.push(args); });
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].chats[0].count, 1);
});

test("overlapping provisional reports count only new unread growth", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.unread(2); f.history(WATERMARK + 1000, []);
  let finishReport;
  f.report(args => { f.reports.push(args); return new Promise(resolve => { finishReport = resolve; }); });
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  await f.root.__wrGapSweep();
  assert.equal(f.reports[0].chats[0].count, 2);
  f.advance(1000); f.online(false); f.root.__wrGapMark();
  finishReport(); await new Promise(resolve => setImmediate(resolve));
  f.online(true); f.unread(3);
  f.report(async args => { f.reports.push(args); });
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 2);
  assert.equal(f.reports[1].chats[0].count, 1, "the prior unread count is a baseline for the next report");
});

test("a failed overlapping report does not mark its messages as already reported", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  let rejectReport;
  f.report(args => { f.reports.push(args); return new Promise((resolve, reject) => { rejectReport = reject; }); });
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  f.online(false); f.root.__wrGapMark();
  rejectReport(new Error("temporary failure"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(f.storage.get("__wr_gap:111@c.us")).reported, {});
  f.online(true);
  f.report(async args => { f.reports.push(args); });
  f.history(WATERMARK + 2000, [msg(WATERMARK + 2000, "Ana"), msg(WATERMARK + 1000, "Ana")]);
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 2);
  assert.equal(f.reports[1].chats[0].count, 2, "both messages remain in the successful report");
});

test("repeated report failures keep the recovery pending until a later success", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  f.report(async args => { f.reports.push(args); throw new Error("temporary IPC failure"); });
  await f.root.__wrGapSweep();
  f.advance(46_000);
  await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 3; i++) {
    f.advance(70_000);
    await f.root.__wrGapSweep();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(f.reports.length, 4);
  assert.equal(f.root.__wrGapInspect().pending, true);
  assert.equal(f.root.__wrGapInspect().floor, WATERMARK);

  f.report(async args => { f.reports.push(args); });
  f.advance(70_000);
  await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 5);
  assert.equal(f.reports.at(-1).chats[0].count, 1);
  assert.equal(f.root.__wrGapInspect().pending, false);
});

test("a report waits until native code has recorded the same login", async () => {
  let recorded = "222@c.us";
  const f = reconnectFixture(new Map(), WATERMARK + 5000, () => "111@c.us");
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  f.report(async args => {
    f.reports.push(args);
    if (args.identity !== recorded) throw new Error("identity_changed");
  });
  await f.root.__wrGapSweep();
  f.advance(46_000);
  await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].identity, "111@c.us");
  assert.equal(f.root.__wrGapInspect().pending, true);

  recorded = "111@c.us";
  f.advance(5_000);
  await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 2);
  assert.equal(f.root.__wrGapInspect().pending, false);
});

test("recovery stays pending while native notification submission is unfinished", async () => {
  const f = reconnectFixture();
  let complete;
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  f.report(args => { f.reports.push(args); return new Promise(resolve => { complete = resolve; }); });
  await f.root.__wrGapSweep();
  f.advance(46_000);
  await f.root.__wrGapSweep();
  assert.equal(f.reports.length, 1);
  assert.equal(f.root.__wrGapInspect().pending, true);
  complete();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.root.__wrGapInspect().pending, false);
});

test("a late healthy chat-list snapshot cannot replace a newer unread baseline", async () => {
  class ClockDate extends Date { static now() { return WATERMARK + 5000; } }
  const storage = new Map(), pendingLists = [];
  let interval, reads = 0;
  const root = {
    location: { origin: "https://web.whatsapp.com" }, Date: ClockDate, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: () => 1, clearTimeout() {}, setInterval: fn => { interval = fn; }, addEventListener() {},
    __TAURI__: { core: { invoke: async () => {} } },
    WPP: {
      conn: { isOnline: () => true, isMainReady: () => true }, on() {},
      chat: { list: () => ++reads === 1 ? Promise.resolve([{ id: "111@c.us", t: WATERMARK }])
        : new Promise(resolve => pendingLists.push(resolve)) },
    },
  };
  root.window = root; root.globalThis = root;
  launch(root);
  await new Promise(resolve => setImmediate(resolve));
  interval(); interval();
  pendingLists[1]([{ id: "111@c.us", t: WATERMARK + 2000, unreadCount: 3 }]);
  await new Promise(resolve => setImmediate(resolve));
  pendingLists[0]([{ id: "111@c.us", t: WATERMARK + 1000, unreadCount: 1 }]);
  await new Promise(resolve => setImmediate(resolve));
  const saved = JSON.parse(storage.get("__wr_gap:111@c.us"));
  assert.equal(saved.watermark, WATERMARK + 2000);
  assert.equal(saved.unread["111@c.us"], 3, "the old response must not lower the unread baseline");
});

test("a healthy snapshot from a replaced connection cannot establish a baseline", async () => {
  let finish, interval;
  const storage = new Map();
  const root = {
    location: { origin: "https://web.whatsapp.com" }, Date, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: () => 1, clearTimeout() {}, setInterval: fn => { interval = fn; }, addEventListener() {},
    __TAURI__: { core: { invoke: async () => {} } },
    WPP: { conn: { isOnline: () => true, isMainReady: () => true }, on() {},
      chat: { list: () => new Promise(resolve => { finish = resolve; }) } },
  };
  root.window = root; root.globalThis = root;
  launch(root);
  root.WPP = { conn: { isOnline: () => true, isMainReady: () => true }, on() {},
    chat: { list: async () => [{ id: "111@c.us", t: WATERMARK }] } };
  finish([{ id: "111@c.us", t: WATERMARK + 5000, unreadCount: 8 }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(root.__wrGapInspect().watermark, 0);
  interval(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(root.__wrGapInspect().watermark, WATERMARK);
});

test("connection replacement starts a gap and ignores old connection events", async () => {
  let interval;
  const oldEvents = {}, nextEvents = {}, storage = new Map();
  class ClockDate extends Date { static now() { return WATERMARK + 5000; } }
  const makeWpp = events => ({ conn: { isOnline: () => true, isMainReady: () => true },
    on(name, fn) { (events[name] ||= []).push(fn); },
    chat: { list: async () => [{ id: "111@c.us", t: WATERMARK }] } });
  const root = { location: { origin: "https://web.whatsapp.com" }, Date: ClockDate, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: () => 1, clearTimeout() {}, setInterval: fn => { interval = fn; }, addEventListener() {},
    __TAURI__: { core: { invoke: async () => {} } }, WPP: makeWpp(oldEvents),
  };
  root.window = root; root.globalThis = root;
  launch(root);
  await new Promise(resolve => setImmediate(resolve));
  root.WPP = makeWpp(nextEvents);
  interval();
  assert.equal(root.__wrGapInspect().pending, true);
  assert.equal(root.__wrGapInspect().floor, WATERMARK);
  oldEvents['chat.new_message'][0]({ id: 'false_111@c.us_OLD', t: WATERMARK + 2000 });
  assert.equal(root.__wrGapInspect().watermark, WATERMARK, "an old event cannot advance the watermark");
  nextEvents['chat.new_message'][0]({ id: 'false_111@c.us_NEW', t: WATERMARK + 1000 });
  assert.equal(root.__wrGapInspect().watermark, WATERMARK + 1000);
  interval();
  assert.equal(nextEvents['chat.new_message'].length, 1);
});

test("an in-flight sweep from a replaced connection cannot report or close the gap", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  let finishRead;
  f.read(() => new Promise(resolve => { finishRead = resolve; }));
  const old = f.root.__wrGapSweep();
  await Promise.resolve(); await Promise.resolve();
  const previous = f.root.WPP;
  f.root.WPP = { ...previous, chat: { ...previous.chat, getMessages: async () => [msg(WATERMARK + 1000, "Ana")] } };
  f.advance(130_000);
  finishRead([msg(WATERMARK + 1000, "Ana")]);
  await old;
  assert.equal(f.reports.length, 0);
  assert.equal(f.root.__wrGapInspect().pending, true);
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reports.length, 1, "the replacement can complete recovery");
});

test("a report finishing after a connection swap keeps the new gap pending", async () => {
  const f = reconnectFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.root.__wrGapMark();
  f.history(WATERMARK + 1000, [msg(WATERMARK + 1000, "Ana")]);
  let finishReport;
  f.report(() => new Promise(resolve => { finishReport = resolve; }));
  await f.root.__wrGapSweep();
  f.advance(46_000); await f.root.__wrGapSweep();
  const previous = f.root.WPP;
  f.root.WPP = { ...previous, chat: { ...previous.chat } };
  finishReport();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.root.__wrGapInspect().pending, true);
  assert.equal(f.root.__wrGapInspect().floor, WATERMARK);
});

test("invalid chat lists neither erase a healthy baseline nor close a pending recovery", async () => {
  let now = WATERMARK + 5000;
  let list = [{ id: "111@c.us", t: WATERMARK, unreadCount: 2 }];
  let interval;
  class ClockDate extends Date { static now() { return now; } }
  const storage = new Map(), reports = [];
  const root = {
    location: { origin: "https://web.whatsapp.com" }, Date: ClockDate, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: () => 1, clearTimeout() {}, setInterval: fn => { interval = fn; }, addEventListener() {},
    __TAURI__: { core: { invoke: async (command, args) => { if (command === "gap_recovery_report") reports.push(args); } } },
    WPP: {
      conn: { isOnline: () => true, isMainReady: () => true }, on() {},
      chat: { list: async () => list, getMessages: async () => [msg(WATERMARK + 1000, "Ana")] },
    },
  };
  root.window = root; root.globalThis = root;
  launch(root);
  await new Promise(resolve => setImmediate(resolve));
  list = null;
  interval();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(storage.get("__wr_gap:111@c.us")).unread["111@c.us"], 2);
  root.__wrGapMark();
  await root.__wrGapSweep();
  now += 125_000;
  await root.__wrGapSweep();
  assert.equal(root.__wrGapInspect().pending, true, "invalid lists cannot close the gap after the deadline");
  assert.equal(reports.length, 0);
  list = [{ id: "111@c.us", t: WATERMARK + 1000, unreadCount: 3 }];
  await root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports.length, 1, "a valid later snapshot is recovered");
  assert.equal(root.__wrGapInspect().pending, false);
});

test("a stalled chat-list request times out and a later sweep can recover", async () => {
  let now = WATERMARK + 5000, resolveStalled;
  class ClockDate extends Date { static now() { return now; } }
  const storage = new Map(), reports = [], timers = [];
  let list = () => Promise.resolve([{ id: "111@c.us", t: WATERMARK }]);
  const root = {
    location: { origin: "https://web.whatsapp.com" }, Date: ClockDate, Object, Number, String, Promise,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimeout: timer => { timer.cleared = true; }, setInterval() {}, addEventListener() {},
    __TAURI__: { core: { invoke: async (command, args) => { if (command === "gap_recovery_report") reports.push(args); } } },
    WPP: {
      conn: { isOnline: () => true, isMainReady: () => true }, on() {},
      chat: { list: () => list(), getMessages: async () => [msg(WATERMARK + 1000, "Ana")] },
    },
  };
  root.window = root; root.globalThis = root;
  launch(root);
  await new Promise(resolve => setImmediate(resolve));
  root.__wrGapMark();
  list = () => new Promise(resolve => { resolveStalled = resolve; });
  const pending = root.__wrGapSweep();
  const deadline = timers.find(timer => !timer.cleared && timer.ms === 4000);
  assert.ok(deadline);
  deadline.fn();
  await pending;
  assert.equal(root.__wrGapInspect().pending, true);
  resolveStalled([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(root.__wrGapInspect().pending, true, "the late result cannot close the gap");
  list = () => Promise.resolve([{ id: "111@c.us", t: WATERMARK + 1000 }]);
  now += 125_000;
  await root.__wrGapSweep();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports.length, 1);
  assert.equal(root.__wrGapInspect().pending, false);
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
