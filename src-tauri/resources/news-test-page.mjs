/* A small stand-in for WhatsApp Web and news.rs, shared by the news reader's
 * browser tests. Rows open their chat on mousedown and clear its count, as
 * WhatsApp does. */
import { readFileSync } from "node:fs";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const source = read("./news.js").replace(/  if \(!root\.location \|\| root\.location\.origin[^\n]*\n/, "");
if (source.includes("location.origin")) throw new Error("The origin check was not removed");

export function page(script, { theme = "dark" } = {}) {
  return `<!doctype html><meta charset="utf-8"><style>
body{margin:0;font:15px -apple-system,Roboto,sans-serif;${theme === "dark" ? "background:#161717;color:#fafafa" : "background:#fff;color:#0a0a0a"}}
#app{display:flex;height:100vh}#rail{width:64px}#side{width:352px;${theme === "dark" ? "background:#161717" : "background:#fff"}}#side input{width:300px;margin:12px}
[role=listitem]{display:flex;gap:12px;align-items:center;height:72px;padding:0 14px}[role=listitem] i{width:46px;height:46px;border-radius:50%;background:#0f5c63;flex:none}.name{display:flex;width:240px}.name span[title]{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#area{flex:1;position:relative}#main{position:absolute;inset:0;z-index:100}#main header{height:60px}pre{position:fixed;bottom:0;right:0;margin:0;font-size:9px}
</style><div id="app"><nav id="rail"><button id="calls">C</button></nav><div id="side"><input id="search"><div id="pane-side"></div></div><div id="area"></div></div>
<script>
window.__WHATRUST_TEST = true; window.__WR_LANG = "en"; window.__whatrustLocked = false;
const NEWS = "120363001@newsletter", GROUP = "120363002@g.us", FRIEND = "15550001@c.us";
const NOW = Date.now(), listeners = {}, starListeners = [], logs = [], calls = { files: [], read: [], star: [], forward: [], opened: [], mail: [], copied: [], interrupt: [], speak: [] };
const speech = { delay: 20, fail: false, prefs: { rate: 1, auto_next: false, voices: {} }, voices: { en: [{ id: "ava", name: "Ava (Premium)", lang: "en-US", quality: 3 }, { id: "sam", name: "Samantha", lang: "en-US", quality: 1 }] } };
let who = "15559999@c.us", active = "", breakRows = false, rowsKnow = true, starsWork = true;
class Model { constructor(values) { Object.assign(this, values); } }
const message = (chat, n, body, more = {}) => ({ id: { _serialized: "false_" + chat + "_MSG" + String(n).padStart(4, "0") + (chat.endsWith("@g.us") ? "_15550002@c.us" : ""), fromMe: false }, type: "chat", t: Math.floor((NOW - (100 - n) * 60000) / 1000), body, star: false, notifyName: "Ana", ...more });
const models = {
  [NEWS]: new Model({ id: { _serialized: NEWS }, name: "Harbor City News", unreadCount: 3, history: [] }),
  [GROUP]: new Model({ id: { _serialized: GROUP }, name: "Building updates", unreadCount: 1, history: [] }),
  [FRIEND]: new Model({ id: { _serialized: FRIEND }, name: "Maya", unreadCount: 0, history: [] }),
};
for (let n = 1; n <= 6; n++) models[NEWS].history.push(message(NEWS, n, "Story number " + n + "\\nDetails of story " + n + " with more words."));
models[GROUP].history.push(message(GROUP, 1, "Water off Thursday"), message(GROUP, 2, "Lift repaired"));
const emit = (name, value) => (listeners[name] || []).forEach(run => run(value));
const find = id => { for (const chat of Object.values(models)) { const found = chat.history.find(item => item.id._serialized === id); if (found) return found; } throw new Error("missing"); };
function openChat(id) {
  active = id; models[id].unreadCount = 0; calls.opened.push(id);
  document.getElementById("area").innerHTML = '<div id="main"><header><span dir="auto">' + models[id].name + '</span></header><div>bubbles</div></div>';
  drawRows(); emit("chat.active_chat", models[id]);
}
let markWorks = true, historyReads = 0;
function closeChat() { active = ""; document.getElementById("area").innerHTML = ""; emit("chat.active_chat", null); }
function drawRows() {
  const pane = document.getElementById("pane-side"); pane.replaceChildren();
  for (const chat of Object.values(models)) {
    const row = document.createElement("div"); row.setAttribute("role", "listitem"); row.dataset.test = chat.id._serialized;
    row.innerHTML = '<i></i><div><div class="name"><span dir="auto" title=""></span></div><small></small></div>';
    const title = row.querySelector("span"); title.textContent = title.title = chat.name; row.querySelector("small").textContent = chat.unreadCount ? chat.unreadCount + " unread" : "";
    if (!breakRows) title["__reactFiber$test"] = { memoizedProps: { title: chat.name }, return: { memoizedProps: { chat: rowsKnow === false ? undefined : chat }, return: { memoizedProps: {}, stateNode: row, return: { memoizedProps: {}, stateNode: pane, return: { memoizedProps: { chat: models[FRIEND] }, return: null } } } } };
    row.addEventListener("mousedown", () => openChat(chat.id._serialized));
    pane.append(row);
  }
}
window.__wrNewsAccountIdentity = () => who;
window.WPP = { isReady: true, on: (name, run) => (listeners[name] ||= []).push(run), chat: {
  get: id => models[id], getActiveChat: () => models[active], closeChat: async () => { closeChat(); return true; },
  getMessages: async (id, options) => { historyReads++; const all = models[id].history; const end = options.id ? all.findIndex(item => item.id._serialized === options.id) : all.length; return all.slice(Math.max(0, end - options.count), end); },
  getMessageById: async id => find(id), markIsRead: async id => { calls.read.push(id); if (markWorks) { models[id].unreadCount = 0; drawRows(); } },
  starMessage: async (id, on) => { calls.star.push([id, on]); if (starsWork) find(id).star = on; }, openChatBottom: async id => openChat(id),
  openChatAt: async (id, msg) => { openChat(id); calls.opened.push(msg); }, forwardMessages: async (to, ids) => { calls.forward.push([to, ids[0]]); },
  downloadMedia: async id => fetch(find(id).picture).then(reply => reply.blob()),
}, whatsapp: { MsgStore: { get: id => { try { return find(id); } catch (_) {} }, on: (name, run) => starListeners.push(run) }, Cmd: {},
  ChatStore: { getModelsArray: () => [models[GROUP], models[FRIEND]] }, NewsletterStore: { getModelsArray: () => [models[NEWS]] } } };
// The rules of news.rs, in memory.
const saved = {};
let mailApp = "copied";
let revision = 0, delayReply = () => 0, failNext = "";
window.__TAURI__ = { core: { invoke: async (command, args) => {
  if (command === "dlog") { logs.push(args.msg); return; }
  if (command === "news_email") {
    const size = new DataView(args.buffer).getUint32(0, true), head = JSON.parse(new TextDecoder().decode(args.slice(4, 4 + size)));
    if (args.length === 4 + size) { calls.mail.push(head.url); return "text"; }
    calls.files.push({ ...head, size: args.length - 4 - size }); return mailApp;
  }
  if (command === "news_popout") {
    own.actions.push(args.action);
    if (args.action === "open") { const was = own.blocked; own.blocked = false; window.__wrNewsPopoutRetry(); own.blocked = was; }
    if (args.action === "close" && args.id === own.id) closeOwn();
    return;
  }
  if (command === "media_interruption_event") { calls.interrupt.push(args.event); return; }
  if (command === "news_listen") {
    if (args.save) speech.prefs = structuredClone(args.save);
    const voices = speech.voices[/[\u0590-\u05ff]/.test(args.text) ? "he" : "en"] || [], lang = /[\u0590-\u05ff]/.test(args.text) ? "he" : "en";
    return { lang, voices, voice: (voices.find(one => one.id === speech.prefs.voices[lang]) || voices[0] || {}).id || "", prefs: structuredClone(speech.prefs) };
  }
  if (command === "news_speak") {
    calls.speak.push([args.voice, args.text]); await wait(speech.delay);
    if (speech.fail) throw "speech_failed";
    // A tenth of a second for each letter, 100 samples a second.
    const size = args.text.length * 20, file = new Uint8Array(44 + size), data = new DataView(file.buffer);
    [["RIFF", 0], ["WAVEfmt ", 8], ["data", 36]].forEach(([word, at]) => [...word].forEach((letter, i) => { file[at + i] = letter.charCodeAt(0); }));
    data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 1, true); data.setUint32(24, 100, true); data.setUint16(34, 16, true); data.setUint32(40, size, true);
    return btoa(String.fromCharCode(...file));
  }
  if (command !== "news") throw new Error("unexpected " + command);
  const request = structuredClone(args.request), account = saved[who] ||= {}, id = request.chat_id;
  if (request.expected_identity !== who) throw "bad_request";
  const reply = { revision: ++revision, chats: [], items: [], more: false, changed: [] };
  let feed = account[id];
  if (failNext === request.action) { failNext = ""; throw "news_storage: disk full"; }
  const put = (item, isRead) => { const have = feed.items.find(old => old.id === item.id);
    if (!have) { feed.items.push({ ...item, read: isRead, saved: !!item.starred, starred: !!item.starred }); return; }
    if (item.starred !== null && item.starred !== have.starred) have.saved = have.starred = item.starred;
    Object.assign(have, { text: item.text, link: item.link }); };
  if (request.action === "tag" && !(feed && feed.tagged)) {
    const items = request.items.sort((a, b) => b.sent_at - a.sent_at);
    feed = account[id] = { items: feed ? feed.items : [], tagged: true, layout: "magazine", clear_count: true, order: feed && feed.order || "newest", scroll_read: feed ? feed.scroll_read : true, name: request.name, before: items[0] ? items[0].sent_at : NOW, filled_to: feed ? feed.filled_to : items[0] ? items[0].sent_at : NOW };
    items.forEach((item, at) => put(item, at >= request.unread));
  } else if (request.action !== "chats" && !(feed && feed.tagged)) throw "not_tagged";
  if (request.action === "untag") feed.tagged = false;
  if (request.action === "ingest") request.items.forEach(item => put(item, item.sent_at < Math.min(feed.before, request.unread_from || Infinity)));
  if (request.action === "filled") feed.filled_to = Math.max(feed.filled_to, request.at);
  if (request.action === "mark") feed.items.forEach(item => { if (request.ids.includes(item.id)) item.read = request.read; });
  if (request.action === "mark_all") feed.items.forEach(item => { if (!item.read) { item.read = true; reply.changed.push(item.id); } });
  if (request.action === "save") feed.items.find(item => item.id === request.id).saved = request.saved;
  if (request.action === "starred") feed.items.find(item => item.id === request.id).starred = request.starred;
  if (request.action === "remove") feed.items = feed.items.filter(item => !request.ids.some(gone => item.id === gone || item.id.startsWith(gone + "_")));
  if (request.action === "settings") { if (request.layout) feed.layout = request.layout; if (request.order) feed.order = request.order; if (typeof request.scroll_read === "boolean") feed.scroll_read = request.scroll_read; if (request.clear_count !== undefined && request.clear_count !== null) feed.clear_count = request.clear_count; }
  if (request.action === "list") {
    const past = (a, b) => (a.sent_at - b.sent_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) * (request.order === "oldest" ? 1 : -1);
    const all = feed.items.filter(item => ({ all: true, unread: !item.read, read: item.read, saved: item.saved })[request.filter]).filter(item => item.text.toLowerCase().includes((request.query || "").toLowerCase()))
      .sort(past).filter(item => !request.after || past(item, request.after) > 0);
    reply.items = structuredClone(all.slice(0, request.limit)); reply.more = all.length > request.limit;
  }
  reply.chats = Object.entries(account).filter(([, value]) => value.tagged).map(([chat_id, value]) => ({ chat_id, name: value.name, unread: value.items.filter(item => !item.read).length, filled_to: value.filled_to, layout: value.layout, clear_count: value.clear_count, order: value.order, scroll_read: value.scroll_read }));
  await wait(delayReply(request));
  return reply;
} } };
// The reader's own window: a frame stands in for it, opened and closed as window.rs does.
const own = { frame: null, blocked: false, opened: 0, actions: [], width: 860 };
const ownDoc = () => own.frame && own.frame.contentDocument, ownUi = () => { const node = ownDoc() && ownDoc().getElementById("__whatrust_news"); return node && node.shadowRoot; };
function closeOwn() { const id = own.id; if (!own.frame) return; own.frame.remove(); own.frame = null; window.__wrNewsPopoutClosed(id); }
window.open = url => {
  if (!url.startsWith("about:blank#whatrust-news-popout-")) { calls.mail.push(url); return; }
  if (own.blocked || own.frame) return null;
  own.opened++; own.id = url.slice(-32); own.frame = document.createElement("iframe");
  own.frame.style.cssText = "position:fixed;left:0;top:0;border:0;z-index:99999;height:700px;width:" + own.width + "px"; document.body.append(own.frame);
  const inner = own.frame.contentWindow; inner.open = link => { calls.mail.push(link); };
  Object.defineProperty(inner.navigator, "clipboard", { value: { writeText: async text => { calls.copied.push(text); } } });
  // Headless Chrome under virtual time can stop drawing frames, and then its own observer never reports.
  inner.IntersectionObserver = class { constructor(run) { this.run = run; this.on = new Set(); } observe(node) { this.on.add(node); setTimeout(() => { if (this.on.has(node)) this.run([{ target: node, isIntersecting: node.ownerDocument === inner.document && node.isConnected }]); }, 20); } unobserve(node) { this.on.delete(node); } disconnect() { this.on.clear(); } };
  return inner;
};
Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { calls.copied.push(text); } } });
drawRows();
const wait = (ms = 60) => new Promise(done => setTimeout(done, ms));
const until = async (test, what, ms = 4000) => { const end = Date.now() + ms; while (!test()) { if (Date.now() > end) throw new Error("timed out: " + what); await wait(30); } };
const check = (ok, what) => { if (!ok) throw new Error(what); };
const host = () => document.getElementById("__whatrust_news"), ui = () => host() && host().shadowRoot;
const row = id => document.querySelector('[data-test="' + id + '"]');
function press(node) {
  const box = node.getBoundingClientRect(), at = { bubbles: true, cancelable: true, composed: true, button: 0, detail: 1, clientX: box.left + 20, clientY: box.top + 10 };
  node.dispatchEvent(new PointerEvent("pointerdown", at)); node.dispatchEvent(new MouseEvent("mousedown", at)); node.dispatchEvent(new PointerEvent("pointerup", at)); node.dispatchEvent(new MouseEvent("mouseup", at)); node.dispatchEvent(new MouseEvent("click", at));
}
const titles = () => [...ui().querySelectorAll(".row .t")].map(node => node.textContent);
const byText = text => [...ui().querySelectorAll("button")].find(node => node.textContent.trim() === text);
const byLabel = (text, within) => [...(within || ui()).querySelectorAll("button")].find(node => node.getAttribute("aria-label") === text);
const count = () => ui().querySelector(".count").textContent;
const toastText = () => { const node = document.getElementById("__whatrust_news_toast"); return node ? node.textContent : ""; };
const key = name => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
</script><script>${source}</script><script>${script}</script>`;
}
