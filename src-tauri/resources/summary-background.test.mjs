import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./summary.js", import.meta.url), "utf8").replace(
  '  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);',
  '  root.testSummary = { start: start, begin: begin, watchChat: watchChat, ensureEntries: ensureEntries, paintBlock: paintBlock, entries: function () { return entries; } };\n  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);'
);

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

function fixture(options = {}) {
  class Element {
    constructor() { this.children = []; this.style = {}; this.attrs = {}; }
    setAttribute(key, value) { this.attrs[key] = value; }
    getAttribute(key) { return this.attrs[key]; }
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; }
    removeChild(child) { this.children = this.children.filter((item) => item !== child); child.parentNode = null; }
    replaceChildren() { this.children = []; }
    addEventListener(type, callback) { this[type] = callback; }
  }
  const document = {
    readyState: "loading", documentElement: new Element(), body: null,
    createElement: () => new Element(), getElementById: () => null,
    querySelector: () => null, addEventListener() {},
  };
  let chat = { id: "1@c.us", formattedTitle: "Ada", msgs: { models: options.loaded || [] }, ...(options.chat || {}) }, identity = "account-a";
  const history = deferred();
  const model = deferred();
  const calls = [];
  let stored = [];
  let page = 0;
  const context = {
    document, location: { origin: "https://web.whatsapp.com" }, __WR_LANG: "en",
    __wrMediaAccountIdentity: () => identity,
    setTimeout, clearTimeout, setInterval,
    WPP: { contact: { get: (id) => Promise.resolve((options.contacts || {})[id] || null) }, chat: { getActiveChat: () => chat, getMessages: () => {
      if (++page === 1) return history.promise;
      if (options.throwAfterFirst) throw new Error("offline");
      return options.failAfterFirst ? Promise.reject(new Error("offline")) : Promise.resolve([]);
    } } },
    __TAURI__: { core: { invoke(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === "chat_summary_consent") return options.consent || Promise.resolve({ consented: true, transcript_bytes: 160 });
      if (cmd === "chat_summary_token_count") return Promise.resolve({ tokens_with_margin: Math.ceil(Buffer.byteLength(args.text, "utf8") / 4), budget: options.tokenBudget || 6000 });
      if (cmd === "chat_summary_delete" && options.deleteSummary) return options.deleteSummary;
      if (cmd === "voice_transcripts") return Promise.resolve(options.transcripts || []);
      if (cmd === "summarize_chat") return model.promise;
      if (cmd === "chat_summary_save") {
        stored = [{ id: "cs-1", chat_id: "1@c.us", range: "1h", points: ["Saved"], updated_at: 1, ...(options.saved || {}) }];
        return Promise.resolve(stored[0]);
      }
      if (cmd === "chat_summaries") return typeof options.loadSummaries === "function" ? options.loadSummaries(identity) : options.loadSummaries || Promise.resolve(stored.filter((item) => item.chat_id === args.chat_id));
      return Promise.resolve();
    } } },
  };
  context.window = context;
  runInNewContext(source, context);
  const api = context.testSummary;
  api.watchChat();
  return {
    api, history, model, calls, document, context,
    setIdentity(value) { identity = value; },
    replaceConnection() { context.WPP = { ...context.WPP, chat: { ...context.WPP.chat } }; },
    switchTo(value) { chat = value; api.watchChat(); },
    card() { return document.documentElement.children.find((el) => el.id === "__whatrust_summary_card"); },
    message() { return { id: "false_1@c.us_A", t: Math.floor(Date.now() / 1000) - 60, type: "chat", body: "Hello" }; },
  };
}

test("corrupt summary storage blocks model requests and offers a retry", async () => {
  let corrupt = true, reads = 0;
  const f = fixture({ loadSummaries: () => {
    reads++;
    return corrupt ? Promise.reject("summary_storage_corrupt") : Promise.resolve([]);
  } });
  await flush();
  assert.match(f.card().children[0].textContent, /Saved summaries could not be read/);
  f.api.begin("1h");
  await flush();
  assert.equal(f.calls.filter(call => call.cmd === "chat_summary_consent").length, 0);
  assert.equal(f.calls.filter(call => call.cmd === "summarize_chat").length, 0);
  corrupt = false;
  const retry = f.card().children[1].children.find(button => button.textContent === "Try again");
  assert.ok(retry);
  retry.click({ preventDefault() {}, stopPropagation() {} });
  await flush();
  assert.equal(reads, 2);
  assert.equal(f.card().style.display, "none");
  f.api.begin("1h");
  await flush();
  assert.equal(f.calls.filter(call => call.cmd === "chat_summary_consent").length, 1);
  f.history.resolve([]);
  await flush();
});

test("a custom interval uses the model budget and reports partial coverage", async () => {
  const f = fixture();
  f.api.begin("7d");
  await flush();
  const newest = f.message();
  newest.body = "N".repeat(130);
  const older = { ...f.message(), id: "false_1@c.us_B", t: newest.t - 3600, body: "O".repeat(130) };
  f.history.resolve([older, newest]);
  await flush();
  const request = f.calls.find((call) => call.cmd === "summarize_chat").args;
  assert.equal(request.range, "7d");
  assert.equal(request.sampled, true);
  assert.equal(request.partial_reason, "context");
  assert.equal(request.message_count, 1);
  assert.ok(request.transcript.includes("N".repeat(130)));
  assert.ok(Buffer.byteLength(request.transcript, "utf8") <= 160);
  assert.equal(request.covered_from_ms, newest.t * 1000);
  f.model.resolve(42);
  await flush();
});

test("cancel while checking model context does not start a summary later", async () => {
  const consent = deferred();
  const f = fixture({ consent: consent.promise });
  f.api.begin("1d");
  assert.equal(f.card().children[0].textContent, "Checking the model…");
  f.card().children[1].children[0].click({ preventDefault() {}, stopPropagation() {} });
  consent.resolve({ consented: true, transcript_bytes: 20000 });
  await flush();
  assert.equal(f.card().style.display, "none");
  assert.equal(f.calls.some((call) => call.cmd === "summarize_chat"), false);
});

test("a delayed summary list cannot restore a deleted summary", async () => {
  const loading = deferred();
  const f = fixture({ loadSummaries: loading.promise });
  const entry = { id: "cs-1", chat_id: "1@c.us", range: "1h", points: ["Old"], updated_at: 1 };
  const row = f.document.createElement("div");
  f.api.paintBlock(row, entry);
  const box = row.children[0];
  const actions = box.children[3];
  actions.children[2].click({ preventDefault() {}, stopPropagation() {} });
  await flush();
  loading.resolve([entry]);
  await flush();
  assert.equal(f.api.entries().length, 0);
  assert.equal(row.children.length, 0);
});

test("a delete from an old login cannot change the new login's summary or warning", async () => {
  for (const fail of [false, true]) {
    const deletion = deferred();
    const old = { id: "cs-1", chat_id: "1@c.us", range: "1h", points: ["Old"], updated_at: 1 };
    const current = { ...old, points: ["Current"] };
    const f = fixture({ deleteSummary: deletion.promise, loadSummaries: identity => Promise.resolve([identity === "account-a" ? old : current]) });
    await flush();
    const row = f.document.createElement("div");
    f.api.paintBlock(row, old);
    row.children[0].children[3].children[2].click({ preventDefault() {}, stopPropagation() {} });
    f.setIdentity("account-b");
    f.api.watchChat();
    await flush();
    if (fail) deletion.reject("summary_storage_corrupt"); else deletion.resolve();
    await flush();
    assert.equal(f.api.entries()[0].points[0], "Current");
    assert.equal(row.children.length, 1);
    assert.ok(!f.card() || f.card().style.display === "none");
  }
});

test("a delete begun before locking cannot remove the reloaded summary", async () => {
  const deletion = deferred();
  const entry = { id: "cs-1", chat_id: "1@c.us", range: "1h", points: ["Saved"], updated_at: 1 };
  const f = fixture({ deleteSummary: deletion.promise, loadSummaries: () => Promise.resolve([entry]) });
  await flush();
  const row = f.document.createElement("div");
  f.api.paintBlock(row, entry);
  row.children[0].children[3].children[2].click({ preventDefault() {}, stopPropagation() {} });
  f.context.__whatrustLocked = true;
  f.context.__wrChatSummaryLockChanged();
  f.context.__whatrustLocked = false;
  f.context.__wrChatSummaryLockChanged();
  await flush();
  deletion.resolve();
  await flush();
  assert.equal(f.api.entries()[0].points[0], "Saved");
  assert.equal(row.children.length, 1);
});

test("a summary list from before locking cannot replace the reloaded list", async () => {
  const oldList = deferred();
  const old = { id: "cs-1", chat_id: "1@c.us", range: "1h", points: ["Old"], updated_at: 1 };
  const current = { ...old, points: ["Current"], updated_at: 2 };
  let loads = 0;
  const f = fixture({ loadSummaries: () => ++loads === 1 ? oldList.promise : Promise.resolve([current]) });
  f.context.__whatrustLocked = true;
  f.context.__wrChatSummaryLockChanged();
  f.context.__whatrustLocked = false;
  f.context.__wrChatSummaryLockChanged();
  await flush();
  oldList.resolve([old]);
  await flush();
  assert.equal(f.api.entries()[0].points[0], "Current");
});

test("an old list completion cannot release a newer load for the same chat", async () => {
  const oldList = deferred(), newList = deferred();
  let loads = 0;
  const f = fixture({ loadSummaries: () => ++loads === 1 ? oldList.promise : newList.promise });
  f.context.__whatrustLocked = true;
  f.context.__wrChatSummaryLockChanged();
  f.context.__whatrustLocked = false;
  f.context.__wrChatSummaryLockChanged();
  oldList.resolve([]);
  await flush();
  f.api.ensureEntries();
  await flush();
  assert.equal(loads, 2);
  newList.resolve([]);
  await flush();
});

test("photos do not consume the summary budget but can anchor its card", async () => {
  const f = fixture();
  f.api.start({ id: "1@c.us", name: "Ada" }, "1d", 20000);
  const message = f.message();
  const photo = { id: "false_1@c.us_PHOTO123", t: message.t + 10, type: "image", body: "" };
  f.history.resolve([message, photo]);
  await flush();
  const request = f.calls.find((call) => call.cmd === "summarize_chat").args;
  assert.equal(request.message_count, 1);
  assert.equal(request.sampled, false);
  assert.equal(request.anchor_token, "PHOTO123");
  assert.ok(!request.transcript.includes("[image]"));
});

test("large summaries can include more than two thousand short messages", async () => {
  const f = fixture({ tokenBudget: 100000 });
  const now = Math.floor(Date.now() / 1000) - 10;
  f.api.start({ id: "1@c.us", name: "Ada" }, "1d", 20480, 100000);
  f.history.resolve(Array.from({ length: 2200 }, (_, i) => ({ id: "false_1@c.us_" + i, t: now - i, type: "chat", body: "Hello", sender: { name: "Ada" } })));
  await flush();
  const request = f.calls.find((call) => call.cmd === "summarize_chat").args;
  assert.equal(request.message_count, 2200);
  assert.equal(request.sampled, false);
});

test("a large model budget can use a transcript above one megabyte", async () => {
  const f = fixture({ tokenBudget: 500000 });
  f.api.start({ id: "1@c.us", name: "Ada" }, "1d", 20480, 500000);
  f.history.resolve([{ ...f.message(), body: "word ".repeat(220000), sender: { name: "Ada" } }]);
  await flush();
  const request = f.calls.find((call) => call.cmd === "summarize_chat").args;
  assert.ok(Buffer.byteLength(request.transcript, "utf8") > 1000000);
  assert.equal(request.sampled, false);
});

test("token counting retains more than the old byte cap and trims oldest messages when necessary", async () => {
  const f = fixture({ tokenBudget: 8000 });
  const t = Math.floor(Date.now() / 1000) - 30;
  f.api.start({ id: "1@c.us", name: "Ada" }, "1d", 20480, 8000);
  f.history.resolve([0, 1, 2, 3].map((n) => ({ id: "false_1@c.us_" + n, t: t + n, type: "chat", body: String(n).repeat(10000), sender: { name: "Ada" } })));
  await flush();
  const request = f.calls.find((call) => call.cmd === "summarize_chat").args;
  assert.equal(request.sampled, true);
  assert.equal(request.message_count, 3);
  assert.ok(request.transcript.length > 20480);
  assert.ok(!request.transcript.includes("0".repeat(100)));
  assert.ok(request.transcript.includes("3".repeat(100)));
});

test("a single oversized message keeps its sender when fitted by token count", async () => {
  const f = fixture({ tokenBudget: 1000 });
  f.api.start({ id: "1@c.us", name: "Ada" }, "1d", 20480, 1000);
  f.history.resolve([{ ...f.message(), body: "x".repeat(20000), sender: { name: "Ada" } }]);
  await flush();
  const request = f.calls.find((call) => call.cmd === "summarize_chat").args;
  assert.equal(request.sampled, true);
  assert.match(request.transcript, /Ada: \[…\]/);
  assert.ok(Buffer.byteLength(request.transcript, "utf8") <= 4000);
});

test("long written text, captions and audio and video transcripts keep their sender", async () => {
  const t = Math.floor(Date.now() / 1000) - 100;
  const voiceText = "voice ".repeat(900) + "voice end";
  const videoText = "video ".repeat(900) + "video end";
  const caption = "caption ".repeat(400) + "caption end";
  const written = "written ".repeat(400) + "written end";
  const f = fixture({
    chat: { id: "1@g.us", formattedTitle: "Group", isGroup: true },
    transcripts: [{ id: "false_1@g.us_VOICE", text: voiceText }, { id: "false_1@g.us_VIDEO", text: videoText }],
  });
  f.api.start({ id: "1@g.us", name: "Group", group: true }, "1d", 50000);
  f.history.resolve([
    { id: "false_1@g.us_TEXT", t, type: "chat", body: written, sender: { name: "Alice" } },
    { id: "false_1@g.us_VOICE", t: t + 1, type: "ptt", sender: { name: "Bob" } },
    { id: "false_1@g.us_VIDEO", t: t + 2, type: "video", body: caption, sender: { name: "Carol" } },
    { id: "false_1@g.us_PHOTO", t: t + 3, type: "image", body: "photo caption", sender: { name: "Dana" } },
    { id: "true_1@g.us_OWN", t: t + 4, type: "chat", body: "my reply", fromMe: true },
  ]);
  await flush();
  const request = f.calls.find((call) => call.cmd === "summarize_chat").args;
  assert.ok(request.transcript.includes("Alice: " + written));
  assert.ok(request.transcript.includes("Bob: " + voiceText));
  assert.ok(request.transcript.includes("Carol: " + caption + " — " + videoText));
  assert.ok(request.transcript.includes("Dana: photo caption"));
  assert.ok(request.transcript.includes("You: my reply"));
  assert.equal(request.sampled, false);
});

test("group senders can be resolved from the participant in a serialized message id", async () => {
  const f = fixture({
    chat: { id: "1@g.us", formattedTitle: "Group", isGroup: true },
    contacts: { "456@lid": { name: "Alice" } },
  });
  f.api.start({ id: "1@g.us", name: "Group", group: true }, "1d", 20000);
  f.history.resolve([{ id: "false_1@g.us_TEXT_456@lid", t: Math.floor(Date.now() / 1000) - 5, type: "chat", body: "hello" }]);
  await flush();
  assert.match(f.calls.find((call) => call.cmd === "summarize_chat").args.transcript, /Alice: hello/);
});

test("an interrupted history scan stays partial when cached rows reach outside the range", async () => {
  const time = Math.floor(Date.now() / 1000);
  const olderCached = { id: "false_1@c.us_C", t: time - 3600, type: "chat", body: "older cached" };
  const outside = { id: "false_1@c.us_D", t: time - 90000, type: "chat", body: "outside" };
  const f = fixture({ failAfterFirst: true, loaded: [olderCached, outside] });
  f.api.start({ id: "1@c.us", name: "Ada" }, "1d", 20000);
  f.history.resolve([f.message()]);
  await flush();
  const request = f.calls.find((call) => call.cmd === "summarize_chat").args;
  assert.equal(request.sampled, true);
  assert.equal(request.partial_reason, "history");
  assert.equal(request.message_count, 1);
  assert.ok(!request.transcript.includes("older cached"), "a disconnected cached stretch cannot imply continuous coverage");
});

test("a synchronous history error does not leave the summary stuck", async () => {
  const f = fixture({ throwAfterFirst: true });
  f.api.start({ id: "1@c.us", name: "Ada" }, "1d", 20000);
  f.history.resolve([f.message()]);
  await flush();
  assert.equal(f.calls.find((call) => call.cmd === "summarize_chat").args.sampled, true);
});

test("the fallback summary card shows its partial coverage", async () => {
  const now = Date.now();
  const f = fixture({ saved: { sampled: true, range: "7d", covered_from_ms: now - 3600000, window_start_ms: now - 604800000, window_end_ms: now } });
  f.api.start({ id: "1@c.us", name: "Ada" }, "7d", 20000);
  f.history.resolve([f.message()]);
  await flush();
  f.model.resolve(42);
  await flush();
  assert.match(f.card().children[0].textContent, /Partial coverage/);
  assert.match(f.card().children[0].textContent, /Last 7 days/);
});

test("navigation during collection and generation still saves to the original chat", async () => {
  const f = fixture();
  f.api.start({ id: "1@c.us", name: "Ada", group: false }, "1h");
  f.switchTo({ id: "2@c.us", formattedTitle: "Ben" });
  assert.equal(f.card().style.display, "none");
  f.history.resolve([f.message()]);
  await flush();
  assert.equal(f.calls.find((call) => call.cmd === "summarize_chat").args.chat_id, "1@c.us");
  assert.equal(f.card().style.display, "none", "progress does not appear in another chat");
  f.switchTo({ id: "1@c.us", formattedTitle: "Ada" });
  assert.equal(f.card().children[0].textContent, "Summarizing…");
  f.switchTo({ id: "2@c.us", formattedTitle: "Ben" });
  f.model.resolve(42);
  await flush();
  assert.equal(f.calls.find((call) => call.cmd === "chat_summary_save").args.draftId, 42);
  assert.equal(f.card().style.display, "none");
  f.switchTo({ id: "1@c.us", formattedTitle: "Ada" });
  await flush();
  assert.equal(f.api.entries().find((entry) => entry.id === "cs-1").points[0], "Saved");
});

test("cancel after returning prevents saving a pending refresh", async () => {
  const f = fixture();
  f.api.start({ id: "1@c.us", name: "Ada", group: false }, "1h");
  f.history.resolve([f.message()]);
  await flush();
  f.switchTo({ id: "2@c.us", formattedTitle: "Ben" });
  f.switchTo({ id: "1@c.us", formattedTitle: "Ada" });
  f.card().children[1].children[0].click({ preventDefault() {}, stopPropagation() {} });
  f.model.resolve(42);
  await flush();
  assert.equal(f.calls.some((call) => call.cmd === "chat_summary_save"), false);
});

test("a changed account or connection stops collection before the model request", async () => {
  for (const change of [f => f.setIdentity("account-b"), f => f.replaceConnection()]) {
    const f = fixture();
    f.api.start({ id: "1@c.us", name: "Ada", group: false }, "1h");
    change(f);
    f.history.resolve([f.message()]);
    await flush();
    assert.equal(f.calls.some(call => call.cmd === "summarize_chat"), false);
    assert.equal(f.card().style.display, "none");
  }
});

test("a changed account or connection cannot save a pending model result", async () => {
  for (const change of [f => f.setIdentity("account-b"), f => f.replaceConnection()]) {
    const f = fixture();
    f.api.start({ id: "1@c.us", name: "Ada", group: false }, "1h");
    f.history.resolve([f.message()]);
    await flush();
    assert.ok(f.calls.some(call => call.cmd === "summarize_chat"));
    change(f);
    f.model.resolve(42);
    await flush();
    assert.equal(f.calls.some(call => call.cmd === "chat_summary_save"), false);
    assert.equal(f.card().style.display, "none");
  }
});

test("locking then unlocking cannot revive an in-flight summary", async () => {
  const f = fixture();
  f.api.start({ id: "1@c.us", name: "Ada", group: false }, "1h");
  f.history.resolve([f.message()]);
  await flush();
  f.context.__whatrustLocked = true;
  f.context.__wrChatSummaryLockChanged();
  f.context.__whatrustLocked = false;
  f.model.resolve(42);
  await flush();
  assert.equal(f.calls.some(call => call.cmd === "chat_summary_save"), false);
  assert.equal(f.card().style.display, "none");
});

test("a stale consent response cannot start a summary", async () => {
  const consent = deferred(), f = fixture({ consent: consent.promise });
  f.api.begin("1h");
  f.setIdentity("account-b");
  consent.resolve({ consented: true, transcript_bytes: 20000 });
  await flush();
  assert.equal(f.calls.some(call => call.cmd === "summarize_chat"), false);
  assert.equal(f.card().style.display, "none");
});


test("switching logins clears cached summaries and ignores a stale load", async () => {
  const oldLoad = deferred();
  const f = fixture({ loadSummaries: identity => identity === "account-a" ? oldLoad.promise : Promise.resolve([]) });
  f.setIdentity("account-b");
  f.api.watchChat();
  await flush();
  oldLoad.resolve([{ id: "cs-old", chat_id: "1@c.us", points: ["private"] }]);
  await flush();
  assert.equal(f.api.entries().length, 0);
  assert.equal(f.calls.filter(call => call.cmd === "chat_summaries").length, 2);
});


test("unlocking reloads summaries cleared while locked", async () => {
  const f = fixture({ loadSummaries: () => Promise.resolve([{ id: "cs-1", chat_id: "1@c.us" }]) });
  await flush();
  assert.equal(f.api.entries().length, 1);
  f.context.__whatrustLocked = true;
  f.api.watchChat();
  assert.equal(f.api.entries().length, 0);
  f.context.__whatrustLocked = false;
  f.api.watchChat();
  await flush();
  assert.equal(f.api.entries().length, 1);
});
