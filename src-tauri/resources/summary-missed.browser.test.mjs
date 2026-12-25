/* The Summarize button beside WhatsApp's unread marker, in a real layout. The
 * stand-in page builds the marker as WhatsApp does and, like it, removes the
 * marker 2.5 seconds after the end of the chat is seen. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));
const read = name => readFileSync(new URL(name, import.meta.url), "utf8").replace(/  if \(!root\.location \|\| root\.location\.origin[^\n]*\n/, "");

export function page(script, { theme = "dark", unread = 14, total = 40, business = false, marker = true } = {}) {
  return `<!doctype html><meta charset="utf-8"><style>
body{margin:0;font:14px system-ui;${theme === "dark" ? "background:#161717;color:#fafafa" : "background:#f5f1eb;color:#0a0a0a"}}
#main{position:fixed;inset:0;display:flex;flex-direction:column}#main header{height:58px;flex:none;padding:18px;box-sizing:border-box;${theme === "dark" ? "background:#161717" : "background:#fff"}}
#scroll{flex:1;overflow-y:auto;min-height:0}#main footer{height:60px;flex:none}
[data-id]{padding:4px 60px}.bubble{display:inline-block;padding:8px 12px;border-radius:8px;${theme === "dark" ? "background:#242626" : "background:#fff"}}
.marker{display:flex;justify-content:center;padding:8px;margin:8px 0;background:#8881}.pill{display:inline-block;overflow:hidden;white-space:nowrap;padding:5px 12px;border-radius:8px;font-size:12px;${theme === "dark" ? "background:#1d1f1f;color:#aaa" : "background:#fff;color:#555"}}
pre{position:fixed;bottom:0;right:0;margin:0}</style><div id="app"></div><pre id="result">PENDING</pre><script>
window.__WR_LANG = "en"; window.__whatrustLocked = false;
const FRIEND = "1@c.us", OTHER = "2@c.us", TOTAL = ${total}, UNREAD = ${unread}, MARKER = ${marker}, now = Math.floor(Date.now() / 1000);
const calls = [], errors = []; let active = FRIEND, stored = [], sequence = 0, finishModel = null, consented = true, bottoms = 0;
window.addEventListener("error", event => errors.push(event.message));
window.addEventListener("unhandledrejection", event => errors.push(String(event.reason)));
const message = (chat, n) => ({ id: { _serialized: "false_" + chat + "_MSG" + String(n).padStart(6, "0"), fromMe: false }, type: "chat", t: now - (TOTAL - n) * 60 - 30, body: n % 9 === 0 ? "How many unread messages do you have?" : "Message number " + n, notifyName: "Ana" });
const chats = { [FRIEND]: null, [OTHER]: null };
for (const id of Object.keys(chats)) { const list = Array.from({ length: TOTAL }, (_, i) => message(id, i + 1)); chats[id] = { id: { _serialized: id }, formattedTitle: id === FRIEND ? "Weekend plans" : "Maya", t: list.at(-1).t, all: list, msgs: { models: list } }; }
function addRow(item) {
  const row = document.createElement("div"); row.setAttribute("role", "row");
  row.innerHTML = '<div data-id="' + item.id._serialized + '"><div class="bubble"></div></div>'; row.querySelector(".bubble").textContent = item.body;
  document.getElementById("scroll").append(row); return row;
}
function openChat(id, upTo = TOTAL) {
  active = id; const chat = chats[id]; chat.msgs.models = chat.all.slice(0, upTo);
  document.getElementById("app").innerHTML = '<div id="main"><header><span dir="auto">' + chat.formattedTitle + '</span></header><div id="scroll"></div><footer></footer></div>';
  chat.msgs.models.forEach((item, i) => {
    if (id === FRIEND && MARKER && UNREAD && i === TOTAL - UNREAD) { const marker = document.createElement("div"); marker.className = "marker"; marker.innerHTML = '<span class="pill" aria-live="polite"><span></span></span>'; marker.firstChild.firstChild.textContent = UNREAD + (UNREAD === 1 ? " unread message" : " unread messages"); document.getElementById("scroll").append(marker); }
    addRow(item);
  });
  const marker = document.querySelector(".marker"); if (marker) document.getElementById("scroll").scrollTop = marker.offsetTop - 150;
}
const seen = new WeakSet();
setInterval(() => { const box = scroll(), marker = theirs(); if (marker && !seen.has(marker) && box.scrollHeight - box.clientHeight - box.scrollTop < 50) { seen.add(marker); setTimeout(() => marker.remove(), 2500); } }, 200);
const theirs = () => $("#scroll > .marker:not([data-wr-chat-summary])"), ours = () => $('[data-wr-chat-summary="missed-line"]');
// Opening a chat clears its count, which WhatsApp announces with the old one.
let countChanged = null, known = Infinity;
function openUnread(id, count) { openChat(id); scroll().scrollTop = 1e9; countChanged(chats[id], 0, count); }
window.WPP = { isReady: true, profile: { isBusiness: () => ${business} }, whatsapp: { ChatStore: { on: (name, run) => { if (name === "change:unreadCount") countChanged = run; } } }, contact: { get: async () => null }, chat: { get: id => chats[id], getActiveChat: () => chats[active],
  openChatBottom: async id => { bottoms++; openChat(id); document.getElementById("scroll").scrollTop = 1e9; },
  getMessages: async (id, options) => { const all = chats[id].all, end = options.id ? all.findIndex(item => item.id._serialized === options.id) : all.length; return all.slice(Math.max(0, end - options.count, all.length - known), end); } } };
const POINTS = ["Ana wants to leave at nine on Saturday and take the coast road.", "Ben can drive but needs the car back by six.", "Nobody has booked lunch yet; Ana asked for ideas."];
window.points = POINTS;
window.__TAURI__ = { core: { invoke: async (cmd, args) => {
  calls.push({ cmd, args });
  if (cmd === "chat_summary_consent") return { consented, provider: "Test", transcript_bytes: 100000 };
  if (cmd === "voice_transcripts") return [];
  if (cmd === "chat_summaries") return stored.filter(item => item.chat_id === args.chat_id);
  if (cmd === "summarize_chat") return new Promise((resolve, reject) => finishModel = error => error ? reject(error) : resolve(++sequence));
  if (cmd === "chat_summary_save") { const from = calls.findLast(call => call.cmd === "summarize_chat").args; const entry = { ...from, id: "cs-1", points: window.points, updated_at: ++sequence }; delete entry.transcript; stored = [entry]; return entry; }
  if (cmd === "chat_summary_delete") stored = [];
} } };
const $ = selector => document.querySelector(selector), scroll = () => $("#scroll");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what) { for (let i = 0; i < 100; i++) { const value = check(); if (value) return value; await wait(60); } throw Error("timed out: " + what); }
const check = (ok, what) => { if (!ok) throw Error(what); };
const requests = () => calls.filter(call => call.cmd === "summarize_chat");
const button = () => $('[data-wr-chat-summary="missed"]'), saved = () => $('[data-wr-summary-block="cs-1"]'), live = () => $('[data-wr-summary-block="live"]');
const floating = () => { const card = $("#__whatrust_summary_card"); return card && card.style.display !== "none" ? card : null; };
const gap = () => scroll().scrollHeight - scroll().clientHeight - scroll().scrollTop;
const press = (node, text) => [...node.querySelectorAll("button")].find(item => item.textContent === text).click();
</script><script>${read("./page-watch.js").replace(/  if \(!root\.location[^\n]*\n/, "")}</script><script>openChat(FRIEND);</script><script>${read("./summary.js")}</script><script>
(async () => { try { ${script}; check(!errors.length, errors.join()); document.getElementById("result").textContent = "PASS"; } catch (error) { document.getElementById("result").textContent = "FAIL " + error.message; } })();
</script>`;
}

function run(script, options) {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-missed-"));
  try {
    const file = join(dir, "page.html");
    writeFileSync(file, page(script, options));
    const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", "--window-size=900,700", `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=30000", "--dump-dom", pathToFileURL(file).href], { encoding: "utf8", timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "PASS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("the button summarizes exactly the missed messages at the end of the chat", { skip: !chrome }, () => run(`
  const before = await until(button, "button");
  check(before.closest(".marker"), "the button is not in the marker");
  check(Math.abs(before.getBoundingClientRect().top - $(".pill").getBoundingClientRect().top) < 14, "the button is not beside the count");
  check(document.querySelectorAll('[data-wr-chat-summary="missed"]').length === 1, "a message that says unread got a button");
  check(gap() > 200, "the test page did not start above the end");
  before.click();
  await until(() => requests().length, "request");
  check(live() && live().textContent.includes("Summarizing"), "progress is not in the chat");
  check(!floating(), "a floating card is also shown"); check(gap() < 4, "the chat did not scroll to the end: " + gap());
  const sent = requests()[0].args;
  check(sent.range === "unread" && sent.message_count === UNREAD, "covered " + sent.message_count);
  check(sent.window_start_ms === chats[FRIEND].all[TOTAL - UNREAD].t * 1000, "wrong start");
  finishModel();
  await until(saved, "card"); await wait(700);
  check(!live() && !floating(), "progress stayed"); check(gap() < 4, "the card is not in view: " + gap());
  check(saved().closest("[data-id]") === [...document.querySelectorAll("[data-id]")].at(-1), "the card is not under the newest message");
  check(/^\\w+ \\d+, \\d+:\\d\\d/.test(saved().firstChild.textContent), "no time at the top: " + saved().firstChild.textContent);
  check(saved().children[1].textContent === "What you missed · " + UNREAD + " messages", saved().children[1].textContent);
  scroll().scrollTop = 0; await wait(500); button().click(); await until(() => gap() < 4, "return to the card"); await wait(300);
  check(requests().length === 1, "an up to date summary was requested again");
  press(saved(), "Refresh"); await until(() => requests().length === 2, "refresh");
  check(requests()[1].args.window_start_ms === sent.window_start_ms, "refresh lost the start");
`));

test("a message that arrives meanwhile keeps the progress last and the card in place", { skip: !chrome }, () => run(`
  (await until(button, "button")).click(); await until(() => requests().length, "request");
  await wait(1500);
  const item = { ...message(FRIEND, 99), t: Math.floor(Date.now() / 1000) + 5 }; chats[FRIEND].all.push(item); chats[FRIEND].msgs.models = chats[FRIEND].all; chats[FRIEND].t = item.t;
  const row = addRow(item); scroll().scrollTop = 1e9;
  await until(() => row.contains(live()), "progress to follow");
  finishModel(); await until(saved, "card");
  check(saved().closest("[data-id]").getAttribute("data-id").endsWith("MSG000040"), "the card moved past what it covers");
`));

test("only the stretch around the unread messages is loaded", { skip: !chrome }, () => run(`
  openChat(FRIEND, 30); (await until(button, "button")).click();
  await until(() => requests().length, "request"); check(bottoms === 1, "the end was not opened: " + bottoms);
  check(requests()[0].args.message_count === UNREAD, "covered " + requests()[0].args.message_count); check(live() && gap() < 4, "progress is not at the end");
`));

test("scrolling away is respected and the summary is offered", { skip: !chrome }, () => run(`
  (await until(button, "button")).click(); await until(() => requests().length, "request");
  scroll().scrollTop = 0; await wait(400); finishModel(); await until(floating, "ready card");
  check(floating().textContent.includes("ready") && scroll().scrollTop === 0, "the chat was moved");
  press(floating(), "Show"); await until(() => saved() && gap() < 4, "card"); check(!floating(), "the ready card stayed");
`));

test("a long summary opens at its top", { skip: !chrome }, () => run(`
  window.points = Array.from({ length: 48 }, (_, i) => "Point " + i + " about something that matters.");
  (await until(button, "button")).click(); await until(() => requests().length, "request"); finishModel(); await until(saved, "card"); await wait(900);
  const top = saved().getBoundingClientRect().top - scroll().getBoundingClientRect().top;
  check(top >= 0 && top < 40, "the top of the summary is at " + top);
`));

test("errors, cancel, consent and chat changes", { skip: !chrome }, () => run(`
  consented = false; (await until(button, "button")).click();
  await until(() => live() && live().textContent.includes("sends the messages"), "consent"); check(!requests().length, "sent without consent");
  press(live(), "Create summary"); await until(() => requests().length, "request"); finishModel("llm_failed");
  await until(() => live() && live().textContent.includes("did not respond"), "error"); press(live(), "Close"); check(!live(), "the error stayed");
  consented = true; button().click(); await until(() => requests().length === 2, "second request"); press(live(), "Cancel"); check(!live(), "cancel left the progress");
  finishModel(); await wait(600); check(!saved() && !calls.some(call => call.cmd === "chat_summary_save"), "a cancelled summary was saved");
  button().click(); await until(() => requests().length === 3, "third request");
  openChat(OTHER); await wait(900); check(!live() && !floating() && !button(), "something followed into another chat");
  finishModel(); await wait(600); check(!saved() && !floating(), "the card is in another chat");
  openChat(FRIEND); await until(button, "button again"); scroll().scrollTop = 1e9; await until(saved, "the card in its own chat");
`));

test("one missed message or none has no button, and a rewritten marker gets it back", { skip: !chrome }, () => {
  run(`await wait(1500); check(!button(), "one message has a button");`, { unread: 1 });
  run(`await wait(1500); check(!button(), "no marker but a button");`, { unread: 0 });
  run(`await until(button, "button"); $(".pill span").textContent = "15 unread messages"; await wait(100); await until(button, "button after a rewrite");
    window.__whatrustLocked = true; __wrChatSummaryLockChanged(); await wait(500); check(!button() && !ours(), "the button stayed while locked");
    window.__whatrustLocked = false; __wrChatSummaryLockChanged(); await until(button, "button after unlocking");`);
});

test("the button outlives WhatsApp's marker without moving the chat", { skip: !chrome }, () => run(`
  await until(button, "button"); const place = button().getBoundingClientRect().top, first = document.querySelector('[data-id$="MSG000027"]'), row = first.getBoundingClientRect().top;
  const was = theirs(); was.remove(); await wait(0);
  check(ours() && button().closest("[data-wr-chat-summary='missed-line']"), "the button went with the marker");
  check(button().getBoundingClientRect().top === place && first.getBoundingClientRect().top === row, "the chat jumped");
  check(ours().nextElementSibling === first.parentElement && !ours().querySelector("[aria-live]"), "the copy is misplaced");
  const older = document.createElement("div"); older.setAttribute("role", "row"); older.innerHTML = '<div data-id="false_1@c.us_MSG0000AA"></div>'; scroll().insertBefore(older, first.parentElement);
  await until(() => ours().nextElementSibling === first.parentElement, "the copy to follow its message");
  button().click(); await until(() => requests().length, "request"); check(requests()[0].args.message_count === UNREAD, "covered " + requests()[0].args.message_count);
  finishModel(); await until(saved, "card"); await wait(4000); check(document.querySelectorAll('[data-wr-chat-summary="missed"]').length === 1, "buttons: " + document.querySelectorAll('[data-wr-chat-summary="missed"]').length);
  openChat(OTHER); await wait(1000); check(!ours() && !button(), "the copy followed into another chat");
`));

test("a short chat keeps its button, and a real marker replaces the copy", { skip: !chrome }, () => run(`
  await until(button, "button"); await until(() => !theirs(), "WhatsApp to remove its marker"); await wait(1500);
  check(button() && button().closest(".marker") === ours(), "the button is gone");
  const marker = ours().cloneNode(true); marker.removeAttribute("data-wr-chat-summary"); marker.querySelector("button").remove(); marker.querySelector(".pill").setAttribute("aria-live", "polite"); marker.querySelector(".pill span").textContent = "2 unread messages";
  scroll().insertBefore(marker, document.querySelector('[data-id$="MSG000005"]').parentElement);
  await until(() => theirs().contains(button()), "the new marker's button"); check(!ours(), "the old copy stayed");
  button().click(); await until(() => requests().length, "request"); check(requests()[0].args.message_count === 2, "covered " + requests()[0].args.message_count);
`, { total: 6, unread: 3 }));

const quiet = { business: true, marker: false };

test("a business chat without WhatsApp's marker gets its own line in view", { skip: !chrome }, () => run(`
  await wait(500); check(!button(), "a line without unread messages"); openChat(OTHER); await wait(900);
  openUnread(FRIEND, UNREAD); scroll().scrollTop = 500; await until(button, "button"); await wait(400);
  const seen = () => { const place = ours().getBoundingClientRect(), view = scroll().getBoundingClientRect(); return place.top >= view.top && place.bottom < view.top + 120 && Math.abs(place.left + place.right - view.left - scroll().clientWidth) < 24; };
  check(ours().textContent.startsWith(UNREAD + " unread messages"), ours().textContent); check(seen(), "the line is not at the top of the chat");
  scroll().scrollTop = 1e9; await wait(500); check(seen() && button(), "the line scrolled away");
  button().click(); await until(() => requests().length, "request");
  check(requests()[0].args.message_count === UNREAD && requests()[0].args.window_start_ms === chats[FRIEND].all[TOTAL - UNREAD].t * 1000, "covered " + requests()[0].args.message_count);
  await wait(500); check(live() && !ours() && gap() < 4, "the line stayed beside the progress");
  finishModel(); await until(saved, "card"); await wait(700); check(!ours() && !button(), "the line stayed beside the card");
  press(saved(), "Delete"); await until(button, "the line after deleting the card");
  press(ours(), "✕"); await wait(700); check(!ours(), "the line did not close");
  openChat(OTHER); await wait(1000); check(!ours() && !button(), "the line followed into another chat");
  openChat(FRIEND); await wait(2500); check(!button(), "a chat already read has a line");
`, quiet));

test("the line does not wait for history, and sits above messages on screen", { skip: !chrome }, () => {
  run(`await wait(500); openChat(OTHER); await wait(900); known = 1; const before = Date.now(); openUnread(FRIEND, UNREAD); await until(button, "button"); check(Date.now() - before < 3000, "the line was late");
    check(ours().textContent.startsWith(UNREAD + " "), ours().textContent); button().click(); await until(() => live() && live().textContent.includes("Reading"), "progress"); check(!requests().length, "sent too little");
    known = Infinity; await until(() => requests().length, "request"); check(requests()[0].args.message_count === UNREAD, "covered " + requests()[0].args.message_count);`, quiet);
  run(`await wait(500); openChat(OTHER); await wait(900); known = 1; openUnread(FRIEND, UNREAD); (await until(button, "button")).click(); await until(live, "progress"); press(live(), "Cancel"); known = Infinity;
    await wait(5000); check(!requests().length && !live(), "a cancelled summary went on"); check(button(), "no way to ask again");`, quiet);
  run(`await wait(500); openChat(OTHER); await wait(900); openUnread(FRIEND, TOTAL + 20); (await until(button, "button")).click(); await until(() => requests().length, "request"); check(requests()[0].args.message_count === TOTAL, "covered " + requests()[0].args.message_count);`, quiet);
  run(`await wait(500); openChat(OTHER); await wait(900); openUnread(FRIEND, 3); await until(button, "button"); await wait(400);
    const first = document.querySelector('[data-id$="MSG000038"]').parentElement; check(ours().nextElementSibling === first, "not above the first missed message");
    button().click(); await until(() => requests().length, "request"); check(requests()[0].args.message_count === 3, "covered " + requests()[0].args.message_count);`, quiet);
});

test("messages that arrived late do not cut a long history short", { skip: !chrome }, () => {
  const late = `const all = chats[FRIEND].all; for (const n of [295, 280, 150]) { all[n].t = now - 90 * 86400; all[n].body = "Late " + n; } all[290].type = "gp2"; all[290].t = now - 200 * 86400;`;
  run(`${late} await wait(500); openChat(OTHER); await wait(900); openUnread(FRIEND, UNREAD); (await until(button, "button")).click(); await until(() => requests().length, "request");
    const sent = requests()[0].args; check(sent.window_start_ms === all[TOTAL - UNREAD - 1].t * 1000, "wrong start"); check(sent.message_count === UNREAD - 3 && !sent.sampled, "covered " + sent.message_count + " " + sent.sampled);`, { ...quiet, unread: 250, total: 300 });
  run(`await wait(500); openChat(OTHER); await wait(900); openUnread(FRIEND, 900); (await until(button, "button")).click(); for (let i = 0; i < 5 && !requests().length; i++) await wait(2000); await until(() => requests().length, "request");
    const sent = requests()[0].args; check(sent.message_count === TOTAL && sent.partial_reason === "history", "covered " + sent.message_count + " " + sent.partial_reason);`, { ...quiet, unread: 250, total: 300 });
});

test("no own line in personal accounts, for one message, or beside WhatsApp's marker", { skip: !chrome }, () => {
  run(`await wait(500); openChat(OTHER); await wait(900); openUnread(FRIEND, UNREAD); await wait(5000); check(!button(), "a personal account got a line");`, { marker: false });
  run(`await wait(500); openChat(OTHER); await wait(900); openUnread(FRIEND, 1); await wait(5000); check(!button(), "one message got a line");`, quiet);
  run(`await wait(500); openChat(OTHER); await wait(900); openUnread(FRIEND, UNREAD); await until(button, "button"); await wait(5000);
    check(document.querySelectorAll('[data-wr-chat-summary="missed"]').length === 1 && button().closest(".marker"), "WhatsApp's marker lost its place");`, { business: true });
});
