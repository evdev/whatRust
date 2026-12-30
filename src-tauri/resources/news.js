/* Reads a group or channel as news: one page of stories per chat, each with
 * its own read mark.
 *
 * WhatsApp clears a chat's unread count as soon as the chat is opened on any
 * device. The marks here live in WhatRust (news.rs) and only change when the
 * user changes them in the reader. The reader covers the conversation area
 * without opening the chat underneath, so WhatsApp's own count and read
 * receipts are left alone until every story has been read.
 *
 * Nothing happens until a chat is tagged from its menu ("Read as news").
 */
(function (root) {
  "use strict";
  if (!root.location || root.location.origin !== "https://web.whatsapp.com" || /^\/call\/popout\/?$/.test(root.location.pathname)) return;
  const doc = root.document;
  const L = (pt, en) => root.__WR_LANG === "en" ? en : pt;
  const HOST_ID = "__whatrust_news";
  const PILL_ID = "__whatrust_news_pill";
  const PAGE = 40;
  const DAY = 86400000;
  const CHANNEL_CHECK_MS = 15 * 60000;

  // Tagged chats of the signed-in account, by chat id.
  let chats = new Map();
  let loadedFor = "";
  let loading = false;
  let retryAt = 0;
  // Changes with the lock and the account. Late results of an older one are dropped.
  let epoch = 0;
  // Replies can arrive out of order. Only the newest one sets the counts.
  let revision = 0;
  let view = null;
  // WhatsApp's count just before an untagged chat was opened. Opening clears it.
  let countBeforeOpen = null;
  let listClick = null;
  let nativeWanted = "";
  /* The reader can stand in a window of its own, view.pop. That window is
   * empty: this page draws into it, so everything here works there too. */
  const home = () => view && view.pop ? view.pop.win : root;
  const paper = () => view && view.pop ? view.pop.doc : doc;
  const asleep = () => paper().hidden;

  // ---- WhatsApp helpers -------------------------------------------------

  function field(object, name) {
    try {
      const value = object[name];
      return value === undefined && object.attributes ? object.attributes[name] : value;
    } catch (_) { return undefined; }
  }
  function wid(value) {
    if (typeof value === "string") return value;
    if (!value) return "";
    if (value._serialized) return String(value._serialized);
    if (value.user && value.server) return value.user + "@" + value.server;
    if (value.id) return wid(value.id);
    const text = String(value);
    return text === "[object Object]" ? "" : text;
  }
  function chatId(value) {
    let id = "";
    try { id = wid(value); } catch (_) {}
    const match = /^([^@:\s]+)(?::\d+)?@([a-z.]+)$/i.exec(id);
    return match ? match[1] + "@" + match[2].toLowerCase() : "";
  }
  const eligible = id => /@(g\.us|newsletter)$/.test(id);
  const isChannel = id => /@newsletter$/.test(id);
  const kindOf = id => isChannel(id) ? "channel" : "group";
  function chatOfMessage(id) {
    const match = /^(?:true|false)_([^_]+)_./.exec(id);
    return match ? chatId(match[1]) : "";
  }
  function identity() {
    try { return typeof root.__wrNewsAccountIdentity === "function" ? root.__wrNewsAccountIdentity() || "" : ""; }
    catch (_) { return ""; }
  }
  // Enough for the stories saved here. ready() is for work that needs WhatsApp.
  const usable = () => !root.__whatrustLocked && !!identity();
  function ready() { return !!(root.WPP && root.WPP.isReady && root.WPP.chat && !root.__whatrustLocked && identity()); }
  function model(id) { try { return root.WPP.chat.get(id) || null; } catch (_) { return null; } }
  function activeChat() { try { return chatId(root.WPP.chat.getActiveChat()); } catch (_) { return ""; } }
  function chatName(id, raw) {
    raw = raw || model(id);
    const meta = raw && (field(raw, "newsletterMetadata") || field(raw, "groupMetadata"));
    return String(raw && (field(raw, "formattedTitle") || field(raw, "name")) || meta && (field(meta, "name") || field(meta, "subject")) ||
      chats.has(id) && chats.get(id).name || "").replace(/\s+/g, " ").trim();
  }
  function unreadCount(id) { const raw = model(id); return raw && Math.max(0, Number(field(raw, "unreadCount")) || 0) || 0; }
  // Counts and yes/no results only. Never a name, an id, or message text.
  function log(message) {
    try { root.__TAURI__.core.invoke("dlog", { msg: ("news: " + message).slice(0, 240) }).catch(() => {}); } catch (_) {}
  }
  function bounded(promise, ms) {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })])
      .finally(() => clearTimeout(timer));
  }

  function call(action, chat, args) {
    const who = identity(), at = epoch;
    if (!who || root.__whatrustLocked) return Promise.reject(new Error("context_changed"));
    return root.__TAURI__.core.invoke("news", { request: Object.assign({ action, chat_id: chat || "", expected_identity: who }, args) }).then(reply => {
      if (at !== epoch || root.__whatrustLocked || identity() !== who) throw new Error("context_changed");
      if (reply.revision < revision) return reply;
      revision = reply.revision;
      chats = new Map(reply.chats.map(item => [item.chat_id, item]));
      watchPage();
      paintRows();
      paintCounts();
      return reply;
    });
  }

  // ---- Messages to stories ----------------------------------------------

  const KINDS = { chat: "text", image: "image", video: "video", ptv: "video", gif: "gif", ptt: "audio", audio: "audio", document: "document",
    poll_creation: "poll", location: "location", vcard: "contact", multi_vcard: "contact" };
  function stamp(value) {
    value = Number(value) || 0;
    return value > 0 && value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const looksEncoded = text => /^(?:data:|blob:)/i.test(text) || (text.length > 128 && /^[A-Za-z0-9+/=\r\n]+$/.test(text));
  function webLink(value) {
    try { const url = new URL(String(value || "")); return /^https?:$/.test(url.protocol) ? url.href : ""; } catch (_) { return ""; }
  }
  const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
  function trimUrl(url) {
    url = url.replace(/[.,;:!?'*_~]+$/, "");
    if (/\)$/.test(url) && !url.includes("(")) url = url.slice(0, -1);
    return url;
  }
  function star(raw, id) {
    const own = field(raw, "star");
    if (starring.has(id)) return null;
    if (typeof own === "boolean") return own;
    try { const loaded = root.WPP.whatsapp.MsgStore.get(id); return loaded ? !!field(loaded, "star") : null; } catch (_) { return null; }
  }
  /* A story, { removed: id } for a deleted message, or null for anything that
   * is not a post (reactions, stickers, group notices, view-once media). */
  function toItem(raw) {
    if (!raw) return null;
    let id = "";
    try { id = wid(field(raw, "id")); } catch (_) {}
    const chat = chatOfMessage(id), type = String(field(raw, "type") || "");
    if (!eligible(chat)) return null;
    if (type === "revoked") return { removed: id, chat };
    const kind = KINDS[type], sent = stamp(field(raw, "t") || field(raw, "timestamp"));
    if (!kind || !sent || field(raw, "isViewOnce") || field(raw, "viewOnce") || field(raw, "isViewOnceV2")) return null;
    const read = name => { const value = field(raw, name); return typeof value === "string" ? value.trim() : ""; };
    let text = kind === "poll" ? read("pollName") || read("body") : kind === "text" ? read("body") : read("caption") || read("body");
    if (kind === "location" || kind === "contact" || (kind !== "text" && looksEncoded(text))) text = kind === "text" ? text : read("caption");
    if (looksEncoded(text) && kind !== "text") text = "";
    if (kind === "document" && !text) text = read("filename");
    if (kind === "text" && !text) return null;
    let link = "", title = "";
    if (kind === "text") {
      const found = text.match(URL_RE);
      const first = found ? trimUrl(found[0]) : "";
      link = webLink(read("matchedText")) || webLink(read("canonicalUrl")) || webLink(/^www\./i.test(first) ? "https://" + first : first);
      if (link) title = read("title");
    }
    const span = Number(field(raw, "ephemeralDuration")) || 0;
    const from = stamp(field(raw, "ephemeralStartTimestamp")) || sent;
    const sender = field(raw, "sender");
    return { chat, id, sent_at: sent, kind, text, link, link_title: title,
      author: isChannel(chat) ? "" : String(sender && (field(sender, "formattedName") || field(sender, "name")) || field(raw, "notifyName") || "").slice(0, 160),
      expires_at: span > 0 && !field(raw, "isKept") ? from + span * 1000 : null, starred: star(raw, id) };
  }

  function loadedMessages(chat) {
    try { const raw = model(chat), list = raw.msgs || raw.attributes.msgs; return (list.getModelsArray ? list.getModelsArray() : list.models || []).slice(); }
    catch (_) { return []; }
  }
  // One page of history without opening the chat. `before` is a message id.
  // `rows.complete` is false when WhatsApp's own history could not be read.
  async function history(chat, count, before) {
    const options = { count, direction: "before" };
    if (before) options.id = before;
    let rows = [], error = "";
    try { rows = await bounded(root.WPP.chat.getMessages(chat, options), 20000) || []; }
    catch (reason) { error = reason && (reason.code || reason.name) || "error"; }
    let source = "history";
    if (!rows.length && !before) {
      const loaded = loadedMessages(chat);
      if (loaded.length || error) { rows = loaded; source = "memory"; }
    }
    if (!before || error) log("read " + kindOf(chat) + " messages=" + rows.length + " from=" + source + (error ? " error=" + String(error).replace(/[^\w.-]/g, "").slice(0, 40) : ""));
    rows = [...rows];
    reach(chat, rows);
    rows.complete = !error && source === "history";
    return rows;
  }
  /* The older end of a page. WhatsApp keeps messages in the order they arrived,
   * so one that came late sits among newer ones with an old time. The time of
   * the end is therefore taken from a few messages, not from one. */
  function olderEnd(rows) {
    const known = rows.map(raw => ({ at: stamp(field(raw, "t")), id: wid(field(raw, "id")) })).filter(one => one.at && one.id);
    if (!known.length) return { at: Infinity, id: "" };
    const size = Math.min(5, Math.ceil(known.length / 2)), middle = some => some.map(one => one.at).sort((a, b) => a - b)[Math.floor(some.length / 2)];
    const first = middle(known.slice(0, size)), last = middle(known.slice(-size));
    return last < first ? { at: last, id: known[known.length - 1].id } : { at: first, id: known[0].id };
  }
  const newestOf = rows => rows.reduce((max, raw) => Math.max(max, stamp(field(raw, "t"))), 0);
  // The time of the newest message read from each chat, story or not.
  const reached = new Map();
  const reach = (chat, rows) => reached.set(chat, Math.max(reached.get(chat) || 0, newestOf(rows)));
  const plain = items => items.map(({ chat, ...item }) => item);
  async function save(chat, rows) {
    const found = rows.map(toItem).filter(item => item && item.chat === chat);
    const items = found.filter(item => !item.removed), removed = found.filter(item => item.removed).map(item => item.removed);
    for (let i = 0; i < items.length; i += 400) await call("ingest", chat, { items: plain(items.slice(i, i + 400)) });
    if (removed.length) await remove(chat, removed);
    return items;
  }
  async function remove(chat, ids) {
    await call("remove", chat, { ids });
    const now = view;
    if (!now || now.chat !== chat) return;
    const gone = item => ids.some(id => item.id === id || item.id.startsWith(id + "_"));
    if (!now.items.some(gone)) return;
    const reading = now.story && !gone(now.story);
    now.items = now.items.filter(item => !gone(item));
    if (reading) { paintStoryNav(); return; }
    now.story = null;
    render();
  }

  // The newest stories, reaching back past every unread one. A busy channel can
  // have over a thousand, and reading from the oldest one needs them all.
  async function collect(chat, unread) {
    const at = epoch, want = Math.min(4000, Math.max(80, unread + 30)), found = new Map();
    for (let before = "", seen = new Set(); ;) {
      const rows = await history(chat, Math.min(450, want), before);
      if (at !== epoch) return null;
      rows.map(toItem).forEach(item => { if (item && !item.removed && item.chat === chat) found.set(item.id, item); });
      const end = olderEnd(rows);
      if (!end.id || seen.has(end.id) || found.size >= want) break;
      seen.add(end.id);
      before = end.id;
    }
    return [...found.values()].sort((a, b) => b.sent_at - a.sent_at).slice(0, 5000);
  }

  /* Fill what arrived while the app was closed or offline. `filled_to` is how
   * far history is known to be complete. A live message can be saved before
   * the older ones it follows, so the newest story cannot tell that. */
  const filling = new Map(), MOST_FILLED = 20000;
  function fill(chat) {
    if (filling.has(chat)) return filling.get(chat);
    if (!root.WPP) return Promise.resolve();
    const at = epoch;
    const work = (async () => {
      const target = chats.get(chat).filled_to;
      const seen = new Set();
      let before = "", newest = 0, whole = true;
      // Usually little is new. After a long absence the pages get larger.
      for (let read = 0; ;) {
        const rows = await history(chat, read < 200 ? 50 : 200, before);
        if (at !== epoch || !chats.has(chat)) return;
        await save(chat, rows);
        whole = whole && rows.complete;
        newest = Math.max(newest, newestOf(rows));
        const end = olderEnd(rows);
        if (!rows.complete || !end.id || seen.has(end.id) || end.at <= target) break;
        read += rows.length;
        // Left as it is, or every later check would read all of this again.
        if (read >= MOST_FILLED) { log("fill stopped at " + read + ", " + kindOf(chat)); break; }
        seen.add(end.id);
        before = end.id;
      }
      if (whole && newest > target) await call("filled", chat, { at: newest });
      await refreshOpen(chat);
    })().catch(() => {}).finally(() => { if (filling.get(chat) === work) filling.delete(chat); });
    filling.set(chat, work);
    return work;
  }

  // New and edited messages, saved in small groups.
  const queue = new Map();
  let queueTimer = 0;
  function enqueue(raw) {
    if (!chats.size) return;
    let id = "";
    try { id = wid(field(raw, "id")); } catch (_) {}
    if (!chats.has(chatOfMessage(id))) return;
    queue.set(id, raw);
    if (!queueTimer) queueTimer = setTimeout(flush, 500);
  }
  async function flush() {
    queueTimer = 0;
    const batch = [...queue.values()];
    queue.clear();
    const byChat = new Map();
    batch.forEach(raw => {
      const chat = chatOfMessage(wid(field(raw, "id")));
      byChat.set(chat, (byChat.get(chat) || []).concat([raw]));
    });
    for (const [chat, rows] of byChat) {
      if (!chats.has(chat)) continue;
      try {
        const items = await save(chat, rows);
        reach(chat, rows);
        if (items.length) { log("live " + kindOf(chat) + " saved=" + items.length); await refreshOpen(chat); if (view && view.chat === chat && !asleep()) clearCount(chat); }
      } catch (_) { /* The next fill reads the same messages from history. */ }
    }
  }

  /* WhatsApp does not announce every new message: a channel's posts can turn up
   * only in its chat. So watch what the chat itself says is newest, and read
   * the history when that moves ahead of what was announced. */
  const noticed = new Map(), checking = new Map();
  function chatSigns(chat) {
    const raw = model(chat);
    if (!raw) return null;
    const last = loadedMessages(chat).pop();
    return { key: wid(field(raw, "lastReceivedKey")), at: Math.max(stamp(field(raw, "t")), last ? stamp(field(last, "t")) : 0), unread: unreadCount(chat) };
  }
  let openCheck = 0;
  function notice() {
    chats.forEach((_, chat) => {
      const now = chatSigns(chat), old = noticed.get(chat);
      if (!now) return;
      noticed.set(chat, now);
      if (old && (now.key !== old.key || now.at > old.at || now.unread > old.unread)) readNew(chat, now.at > old.at ? now.at : 0);
    });
    // A channel being read is also looked at every minute, whatever its chat says.
    if (view && !asleep() && isChannel(view.chat) && Date.now() - openCheck > 60000) { openCheck = Date.now(); fill(view.chat); }
  }
  // `at` is the time of the message to look for, or 0 when that is not known.
  async function readNew(chat, at) {
    // What comes in during a check is looked for right after it.
    if (checking.has(chat)) { checking.get(chat).push(at); return; }
    const later = [], started = epoch;
    checking.set(chat, later);
    try {
      // The chat can change a moment before its message can be read.
      for (const pause of [1000, 3000, 8000]) {
        await new Promise(done => setTimeout(done, pause));
        if (epoch !== started || !chats.has(chat)) return;
        if (at && reached.get(chat) >= at) break;
        const had = chats.get(chat).unread;
        await fill(chat);
        if (epoch !== started || !chats.has(chat)) return;
        if (chats.get(chat).unread > had) {
          log("noticed " + kindOf(chat) + " stories=" + (chats.get(chat).unread - had));
          if (view && view.chat === chat && !asleep()) clearCount(chat);
        }
        if (!at || reached.get(chat) >= at) break;
      }
    } finally { if (checking.get(chat) === later) checking.delete(chat); }
    if (later.length) readNew(chat, later.includes(0) ? 0 : Math.max(...later));
  }

  const listening = new WeakSet();
  function listen() {
    const wpp = root.WPP;
    if (!wpp || !wpp.isReady || typeof wpp.on !== "function" || listening.has(wpp)) return;
    listening.add(wpp);
    const on = (name, run) => { try { wpp.on(name, value => { if (root.WPP === wpp && !root.__whatrustLocked) run(value); }); } catch (_) {} };
    on("chat.new_message", enqueue);
    on("chat.msg_edited", event => enqueue(event && event.msg));
    on("chat.msg_revoke", event => {
      let id = "";
      try { id = wid(event.refId || event.id); } catch (_) {}
      const chat = chatOfMessage(id);
      if (chats.has(chat)) remove(chat, [id]).catch(() => {});
    });
    on("chat.active_chat", chat => onActive(chatId(chat)));
    on("conn.main_ready", () => fillAll());
    on("conn.online", online => { if (online !== false) fillAll(); });
    try {
      // Stars set on the phone arrive as a change on the message.
      wpp.whatsapp.MsgStore.on("change:star", message => {
        if (root.WPP !== wpp || !chats.size) return;
        const id = wid(field(message, "id")), chat = chatOfMessage(id);
        if (!chats.has(chat) || starring.has(id)) return;
        log("star changed in WhatsApp, " + kindOf(chat));
        enqueue(message);
      });
    } catch (_) {}
  }
  function fillAll(only) {
    let chain = Promise.resolve();
    chats.forEach((_, id) => { if (!only || only(id)) chain = chain.then(() => fill(id)); });
    return chain;
  }

  /* WhatsApp's data can turn up long after the saved stories were shown. Then
   * bring in what is new, once for each time it does. */
  let filledWith = null;
  function connected() {
    if (!loadedFor || !ready() || filledWith === root.WPP) return;
    filledWith = root.WPP;
    nameCache = { at: 0, names: new Map() };
    channelCheck = Date.now();
    if (view) {
      if (!view.pop) putAway(view);
      // Older history could not be asked for until now.
      view.olderDone = false;
      if (view.items.length && !view.query && /^(?:all|read)$/.test(view.filter)) view.more = true;
    }
    fillAll();
  }

  // ---- Lifecycle ---------------------------------------------------------

  function reset() {
    epoch++;
    closeReader(true);
    hidePill();
    chats = new Map();
    loadedFor = "";
    filledWith = null;
    retryAt = 0;
    countBeforeOpen = null;
    queue.clear();
    filling.clear();
    noticed.clear();
    checking.clear();
    reached.clear();
    pictures.forEach(url => URL.revokeObjectURL(url));
    pictures.clear();
    paintRows();
    watchPage();
  }
  let channelCheck = 0;
  function tick() {
    const who = identity();
    // WhatsApp can lose its identity for a moment while it reconnects. Another
    // account, or no chat list, means this one is gone.
    if (loadedFor && (root.__whatrustLocked || (who && who !== loadedFor) || !doc.getElementById("side"))) reset();
    if (!usable()) return;
    if (ready()) listen();
    if (!loadedFor && !loading && Date.now() >= retryAt) {
      loading = true;
      call("chats").then(() => {
        loadedFor = who;
        if (chats.size) log("chats=" + chats.size + (ready() ? "" : " from=saved"));
        connected();
      }).catch(() => { retryAt = Date.now() + 15000; }).finally(() => { loading = false; });
    }
    connected();
    if (loadedFor) bringBack();
    if (!chats.size) return;
    if (view && view.pop && view.pop.win.closed) closeReader();
    if (Date.now() - channelCheck > CHANNEL_CHECK_MS) { channelCheck = Date.now(); fillAll(isChannel); }
    notice();
    if (!doc.hidden) onActive(activeChat());
    if (view && !asleep()) place();
  }
  root.__wrNewsLockChanged = () => { if (root.__whatrustLocked) reset(); else tick(); };
  setInterval(tick, 2000);

  /* Turn a chat into news and show it. Called from the chat's own menu. */
  let starting = false;
  async function start(chat) {
    if (chats.has(chat)) { openReader(chat); return; }
    if (!eligible(chat) || !ready()) return;
    if (starting) return;
    listen();
    starting = true;
    toast(L("Carregando as notícias…", "Loading stories…"), null, 60000, true);
    const unread = countBeforeOpen && countBeforeOpen.chat === chat ? countBeforeOpen.count : unreadCount(chat);
    try {
      const at = epoch;
      const items = await collect(chat, unread);
      if (!items || at !== epoch) return;
      await call("tag", chat, { name: chatName(chat), unread, items: plain(items) });
      log("tagged " + kindOf(chat) + " stories=" + items.length + " unread=" + unread);
      hideToast();
      openReader(chat);
    } catch (error) {
      if (!/context_changed/.test(String(error && error.message))) toast(L("Não foi possível abrir como notícias. Tente de novo.", "Could not open this chat as news. Try again."), null, 0, true);
      else hideToast();
    } finally { starting = false; }
  }
  root.__wrNews = { eligible, start, tagged: id => chats.has(id) };

  // ---- Chat list ---------------------------------------------------------

  function modelIn(props) {
    if (!props || typeof props !== "object") return "";
    for (const name of ["chat", "newsletter", "channel", "conversation", "data", "item"]) {
      let value;
      try { value = props[name]; } catch (_) { continue; }
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const id = chatId(field(value, "id"));
      if (id) return id;
      const inner = field(value, "chat") || field(value, "newsletter") || field(value, "data");
      const nested = inner && typeof inner === "object" ? chatId(field(inner, "id")) : "";
      if (nested) return nested;
    }
    return "";
  }
  function titleOf(row) {
    const title = row.querySelector("span[title]") || row.querySelector("span[dir='auto']");
    return title ? { node: title, text: (title.getAttribute("title") || title.textContent || "").replace(/\s+/g, " ").trim() } : null;
  }
  // The chat a list row shows: what React rendered the row from, or its name
  // when only one chat has it. Components around the row are not searched,
  // since they can hold some other chat, such as the open one.
  function rowChat(row) {
    const title = titleOf(row);
    if (!title || !title.text) return "";
    const key = Object.keys(title.node).find(name => /^__react(?:Fiber|InternalInstance)/.test(name));
    let fiber = key && title.node[key];
    for (let step = 0; fiber && step < 60; step++, fiber = fiber.return) {
      const node = fiber.stateNode;
      if (node && node.nodeType === 1 && node !== row && node.contains(row)) break;
      let id = "";
      try { id = modelIn(fiber.memoizedProps); } catch (_) {}
      if (id) return id;
    }
    return chatByName(title.text);
  }
  let nameCache = { at: 0, names: new Map() };
  function chatByName(name) {
    if (Date.now() - nameCache.at > 30000) nameCache = { at: Date.now(), names: new Map() };
    if (nameCache.names.has(name)) return nameCache.names.get(name);
    let found = [];
    try {
      const store = root.WPP.whatsapp;
      [store.ChatStore, store.NewsletterStore].forEach(list => {
        if (list) list.getModelsArray().forEach(raw => { if (chatName("", raw) === name) found.push(chatId(raw)); });
      });
    } catch (_) { found = []; }
    // Without WhatsApp's lists, a tagged chat whose name only one row shows.
    if (!root.WPP) {
      found = [...chats.values()].filter(chat => chat.name === name).map(chat => chat.chat_id);
      const same = [...doc.querySelectorAll("#side span[title]")].filter(node => (node.getAttribute("title") || "").replace(/\s+/g, " ").trim() === name);
      if (new Set(same.map(node => node.closest(ROW))).size !== 1) return "";
    }
    const id = found.length === 1 ? found[0] : "";
    nameCache.names.set(name, id);
    return id;
  }
  const ROW = "[role='listitem'], [role='row'], [data-testid='cell-frame-container']";
  function rowOf(target) {
    if (!target || !target.closest || target.closest("#main, footer, [role='dialog'], [id^='__whatrust']")) return null;
    let row = target.closest(ROW);
    for (let outer = row; outer; outer = outer.parentElement && outer.parentElement.closest(ROW)) row = outer;
    if (row) return row;
    // The channel list has used plain elements without a list role.
    for (let node = target, step = 0; node && step < 10; step++, node = node.parentElement) {
      const box = node.getBoundingClientRect();
      if (box.height > 120) return null;
      if (box.height >= 44 && box.width >= 180 && node.querySelector("span[title]")) return node;
    }
    return null;
  }
  function searching() {
    const side = doc.getElementById("side");
    const box = side && side.querySelector("input, [contenteditable='true']");
    return !!box && !!String(box.value || box.textContent || "").trim();
  }

  let bypass = false;
  let swallow = false;
  function onPointer(event) {
    if (bypass || root.__whatrustLocked) return;
    if (event.type !== "pointerdown") {
      // The rest of the press that opened the reader.
      // WhatsApp may already have redrawn the row under the pointer.
      if (swallow && event.detail !== 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.type === "click") swallow = false;
        return;
      }
      if (event.type !== "click" || event.detail !== 0) return;
    }
    if (event.type === "pointerdown") swallow = false;
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target = event.target, row = rowOf(target);
    if (!row) {
      // Another part of WhatsApp was chosen in the bar beside the chat list.
      if (view && !view.pop && target && target.closest && !target.closest("[id^='__whatrust'], [data-whatrust]") && event.clientX > 0 && event.clientX < view.edge) closeReader();
      return;
    }
    // A control inside the row, such as its menu arrow.
    const control = target.closest("button, [role='button']");
    if (control && control !== row && row.contains(control) && control.getBoundingClientRect().width < row.getBoundingClientRect().width / 2) return;
    const chat = rowChat(row);
    if (chat && chats.has(chat) && !searching()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === "pointerdown") swallow = true;
      openReader(chat, row);
      return;
    }
    listClick = { at: Date.now(), search: searching() };
    countBeforeOpen = chat && eligible(chat) ? { chat, count: activeChat() === chat && countBeforeOpen && countBeforeOpen.chat === chat ? countBeforeOpen.count : unreadCount(chat) } : null;
    if (!view || !view.pop) closeReader();
  }
  ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(name => root.addEventListener(name, onPointer, true));

  function onActive(id) {
    // In its own window the reader stays, whatever chat is open here.
    if (view && !view.pop) {
      if (id && id !== view.under) closeReader();
      else if (!id) view.under = "";
      if (view) return;
    }
    if (id && chats.has(id)) {
      if (nativeWanted !== id && listClick && !listClick.search && Date.now() - listClick.at < 1500) {
        // The row was not recognised, so WhatsApp opened the chat itself.
        log("click missed, " + kindOf(id));
        listClick = null;
        openReader(id);
        return;
      }
      showPill(id);
    } else { if (id) nativeWanted = ""; hidePill(); }
  }

  let observer = null, rowTimer = 0;
  function watchPage() {
    if (!chats.size) { if (observer) { observer.disconnect(); observer = null; } return; }
    if (observer || !doc.documentElement) return;
    observer = new (root.__wrPageObserver || root.MutationObserver)(() => {
      if (!rowTimer) rowTimer = setTimeout(() => { rowTimer = 0; paintRows(); if (view && !asleep()) place(); }, 250);
    });
    observer.observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ["title"], wrIgnore: ["composer", "messages"], wrVisible: true });
  }
  function paintRows() {
    if (doc.hidden && chats.size) return;
    const seen = new Set();
    if (chats.size) {
      const rows = doc.querySelectorAll(ROW);
      for (let i = 0; i < rows.length && i < 200; i++) {
        const row = rows[i];
        if (row.closest("#main, [role='dialog']") || row.parentElement && row.parentElement.closest(ROW)) continue;
        const id = rowChat(row), chat = chats.get(id);
        const title = chat && titleOf(row);
        if (!title || !title.node.parentElement) continue;
        let chip = row.querySelector("[data-wr-news-chip]");
        if (!chip) {
          chip = doc.createElement("span");
          chip.setAttribute("data-wr-news-chip", "");
          chip.setAttribute("dir", "ltr");
          chip.style.cssText = "display:inline-flex;align-items:center;gap:3px;flex:none;margin-inline-start:6px;vertical-align:middle;font:600 12px/16px -apple-system,'Segoe UI',Roboto,sans-serif";
          chip.append(icon("news", 15), doc.createElement("span"));
          title.node.after(chip);
        }
        const label = chat.unread ? String(chat.unread > 999 ? "999+" : chat.unread) : "";
        if (chip.lastChild.textContent !== label) chip.lastChild.textContent = label;
        const color = chat.unread ? "#1daa61" : "#8696a0";
        if (chip.dataset.color !== color) { chip.dataset.color = color; chip.style.color = color; }
        const hint = chat.unread ? countLabel(chat.unread) : L("Abre no leitor", "Opens in the reader");
        if (chip.getAttribute("aria-label") !== hint) { chip.setAttribute("aria-label", hint); chip.setAttribute("role", "img"); }
        seen.add(chip);
        const open = !!view && !view.pop && view.chat === id;
        if (row.hasAttribute("data-wr-news-open") !== open) {
          row.toggleAttribute("data-wr-news-open", open);
          row.style.backgroundColor = open ? "rgba(134,150,160,.2)" : "";
        }
      }
    }
    doc.querySelectorAll("[data-wr-news-chip]").forEach(chip => {
      if (seen.has(chip)) return;
      const row = chip.closest("[data-wr-news-open]");
      if (row) { row.removeAttribute("data-wr-news-open"); row.style.removeProperty("background-color"); }
      chip.remove();
    });
  }

  // ---- Small UI parts ----------------------------------------------------

  const ICONS = {
    check: "M4 12l5 5L20 6", checks: "M2 13l4 4L16 7M12 16l1 1L22 7", back: "M15 5l-7 7 7 7", up: "M6 15l6-6 6 6", down: "M6 9l6 6 6-6",
    copy: "M9 9h11v11H9zM5 15H4V4h11v1", mail: "M3 6h18v12H3zM3 7l9 7 9-7", fwd: "M14 6l6 6-6 6M20 12H10a6 6 0 0 0-6 6", book: "M6 4h12v17l-6-5-6 5z",
    newest: "M7 4v16M3 16l4 4 4-4M14 6h7M14 12h5M14 18h3", oldest: "M7 20V4M3 8l4-4 4 4M14 6h3M14 12h5M14 18h7",
    expanded: "M4 4h16v8H4zM4 16h16M4 20h11", titles: "M4 6h16M4 12h16M4 18h16", magazine: "M4 5h5v5H4zM13 6h7M13 9h5M4 14h5v5H4zM13 15h7M13 18h5", cards: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
    bubble: "M5 5h14v10H10l-5 4z", news: "M4 5h13v14H6a2 2 0 0 1-2-2zM17 9h3v8a2 2 0 0 1-2 2M7 9h7M7 12h7M7 15h4", more: "M12 5v.01M12 12v.01M12 19v.01",
    search: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM15.5 15.5L20 20", play: "M8 5l11 7-11 7z", close: "M6 6l12 12M18 6L6 18",
    plus: "M12 5v14M5 12h14", minus: "M5 12h14",
    listen: "M4 15v-3a8 8 0 0 1 16 0v3M4 14h3v6H5a1 1 0 0 1-1-1zM20 14h-3v6h2a1 1 0 0 0 1-1z", pause: "M8 5v14M16 5v14", before: "M6 5v14M19 5L9 12l10 7z", after: "M18 5v14M5 5l10 7-10 7z", turn: "M12 4.5a8 8 0 1 1-7.6 5.5M12 4.5L9 1.5M12 4.5L9 7.5",
    pop: "M14 4h6v6M20 4l-8 8M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
    dock: "M20 4l-8 8M12 6v6h6M18 15v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4"
  };
  function icon(name, size) {
    const ns = "http://www.w3.org/2000/svg", svg = doc.createElementNS(ns, "svg"), path = doc.createElementNS(ns, "path");
    Object.entries({ viewBox: "0 0 24 24", width: size, height: size, "aria-hidden": "true", fill: "none", stroke: "currentColor",
      "stroke-width": name === "more" ? 3 : 1.8, "stroke-linecap": "round", "stroke-linejoin": "round" }).forEach(([key, value]) => svg.setAttribute(key, value));
    path.setAttribute("d", ICONS[name]);
    svg.append(path);
    return svg;
  }
  function el(tag, options, ...children) {
    const node = doc.createElement(tag);
    Object.entries(options || {}).forEach(([key, value]) => {
      if (value === undefined || value === null || value === false) return;
      if (key === "text") node.textContent = value;
      else if (key === "on") Object.entries(value).forEach(([name, run]) => node.addEventListener(name, run));
      else node.setAttribute(key, value === true ? "" : value);
    });
    node.append(...children.filter(child => child !== null && child !== undefined && child !== false));
    return node;
  }
  function button(cls, label, run, ...children) {
    const node = el("button", { type: "button", class: cls, on: { click: event => { event.stopPropagation(); run(event); } } }, ...children);
    if (label) { node.setAttribute("aria-label", label); node.title = label; }
    return node;
  }
  const iconButton = (name, label, run, size) => button("ib", label, run, icon(name, size || 20));

  const CSS = `
:host{all:initial;position:fixed;display:block;contain:layout style}
:host([hidden]){display:none}
.all{position:absolute;inset:0;display:flex;flex-direction:column}
.wr,.ear{--pane:#fff;--up:#f4f2ef;--fg:#0a0a0a;--body:#2b2b2b;--dim:#636261;--line:#0000001a;--hov:#0000000a;--ac:#178c50;--on:#d9fdd3;--onfg:#15603e;--link:#027eb5;color-scheme:light;background:var(--pane);color:var(--fg);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",sans-serif;-webkit-font-smoothing:antialiased;container-type:inline-size;filter:var(--wr-transcript-idle-filter,none)}
.wr{position:relative;flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.wr[data-theme=dark],.ear[data-theme=dark]{--pane:#1d1f1f;--up:#2e2f2f;--fg:#fafafa;--body:#dedfdf;--dim:#a5a8a8;--line:#ffffff1a;--hov:#ffffff12;--ac:#21c063;--on:#103529;--onfg:#d9fdd3;--link:#53bdeb;color-scheme:dark}
*{box-sizing:border-box}[hidden]{display:none!important}
button{font:inherit;color:inherit;background:none;border:0;cursor:pointer;text-align:start;padding:0}
button:focus-visible,a:focus-visible,input:focus-visible{outline:2px solid var(--ac);outline-offset:1px}.scroll:focus{outline:none}
.ib{width:40px;height:40px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--dim)}.ib:hover{background:var(--hov);color:var(--fg)}.ib:disabled{opacity:.35;cursor:default}
.ib.on{color:var(--ac)}.ib.on.solid path{fill:currentColor}
.act{height:44px;padding:0 16px;border-radius:22px;border:1px solid var(--line);display:inline-flex;align-items:center;gap:9px;font-size:14px;font-weight:500;white-space:nowrap}.act:hover{background:var(--hov)}.act.small{height:38px}.act.bare{border-color:transparent;padding:0 14px 0 8px}.act.main{background:var(--ac);color:var(--pane);border-color:transparent}.act:disabled{opacity:.5;cursor:default}
header{display:flex;align-items:center;gap:12px;padding:12px 20px;border-bottom:1px solid var(--line);flex:none}
.avatar{width:40px;height:40px;border-radius:50%;background:var(--on);color:var(--onfg);display:flex;align-items:center;justify-content:center;font-weight:600;flex:none;overflow:hidden}.avatar img{width:100%;height:100%;object-fit:cover}
.who{flex:1;min-width:0}h1{margin:0;font-size:16px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.count{font-size:13px;color:var(--dim)}
.bar{padding:14px 16px 6px;flex:none}.bar>div,.list{max-width:900px;margin:0 auto}.bar>div{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:0 12px}
.chip{height:34px;padding:0 13px;border-radius:17px;border:1px solid var(--line);color:var(--dim);font-size:14px;font-weight:500;white-space:nowrap}.chip:hover{background:var(--hov)}.chip[aria-pressed=true]{background:var(--on);color:var(--onfg);border-color:transparent}
.right{margin-inline-start:auto;display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:4px}.segs{display:flex;gap:2px;margin-inline-end:8px}
.seg{height:32px;width:36px;border-radius:8px;display:flex;align-items:center;justify-content:center;color:var(--dim)}.seg:hover{background:var(--hov)}.seg[aria-pressed=true]{background:var(--up);color:var(--fg)}
.find{flex:1 0 100%;display:flex;align-items:center;gap:10px;height:40px;border-radius:20px;background:var(--up);color:var(--dim);padding:0 6px 0 14px}.find input{flex:1;min-width:0;font:inherit;font-size:14px;color:var(--fg);background:none;border:0;outline:0}.find .ib{width:32px;height:32px}
.scroll{overflow-anchor:none;flex:1;min-height:0;overflow:auto;padding:0 16px 32px;overscroll-behavior:contain}
.over{position:relative;height:0;z-index:2;display:flex;justify-content:center;flex:none}.fresh{position:absolute;top:8px;height:36px;padding:0 16px 0 12px;border-radius:18px;background:var(--ac);color:var(--pane);display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600;white-space:nowrap;box-shadow:0 2px 10px #0005}
h2{margin:18px 12px 6px;font-size:14px;font-weight:600;color:var(--dim)}
.row{position:relative;border-radius:12px}.row:hover{background:var(--hov)}.tools{display:flex;opacity:0}.row:hover .tools,.row:focus-within .tools{opacity:1}@media(hover:none){.tools{opacity:1}}
.dot{width:8px;height:8px;border-radius:50%;background:var(--ac);flex:none}.read .dot{background:transparent}
.t{font-weight:600;overflow-wrap:anywhere}.read .t{font-weight:400;color:var(--dim)}.read .pic{opacity:.6}
.snip{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:var(--dim);overflow-wrap:anywhere}
.t,.snip,.pic,.text,.linkcard{filter:var(--wr-transcript-preview-filter,none)}.t:hover,.snip:hover,.pic:hover,.text:hover,.linkcard:hover{filter:none}h1,.avatar,.by{filter:var(--wr-transcript-name-filter,none)}h1:hover,.avatar:hover,.by:hover{filter:none}
.when{font-size:13px;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pic{position:relative;flex:none;overflow:hidden;border-radius:8px;background:var(--up);color:var(--dim);display:flex;align-items:center;justify-content:center}.pic img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.pic.photo{cursor:zoom-in}.pic.photo:focus-visible{outline:2px solid var(--ac);outline-offset:2px}
.badge{position:relative;z-index:1;width:40px;height:40px;border-radius:50%;background:#0009;color:#fff;display:flex;align-items:center;justify-content:center}
.magazine .row{display:flex;gap:18px;padding:14px 12px;align-items:flex-start}.magazine .main{flex:1;min-width:0}.magazine .open{width:100%;display:block}
.head{display:flex;gap:10px;align-items:baseline}.head .t{flex:1;min-width:0}.head .dot{transform:translateY(-1px)}.magazine .t{font-size:17px;line-height:1.3}.magazine .snip{margin:5px 0 0;margin-inline-start:18px;font-size:14.5px;line-height:1.5}
.foot{display:flex;align-items:center;min-height:40px}.foot .when{margin-inline-end:auto}.magazine .foot{margin-top:2px;padding-inline-start:18px}.magazine .pic{width:164px;height:112px}
.titles .row{display:flex;gap:12px;padding:2px 12px;align-items:center;min-height:46px}.titles .open{flex:1;min-width:0;padding:8px 0;display:flex;gap:12px;align-items:center}.titles .t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.titles .when{width:66px;text-align:end}
.cards .day{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:16px;padding:6px 12px 14px}.cards .row{border:1px solid var(--line);overflow:hidden;display:flex;flex-direction:column}.cards .pic{width:100%;height:140px;border-radius:0}.cards .open{padding:14px 14px 4px;display:flex;flex-direction:column;justify-content:flex-start;flex:1}.cards .t{font-size:16px;line-height:1.3}.cards .snip{margin-top:6px;font-size:14px;-webkit-line-clamp:7}.cards .haspic .snip{-webkit-line-clamp:2}.cards .foot{flex-wrap:wrap;padding:0 6px 6px 14px}
.expanded.list{max-width:704px}.expanded .row,.expanded .row:hover{border-radius:0;background:none;padding:26px 12px 14px}.expanded section>h2{margin-top:22px}.expanded .day .row+.row,.expanded section+section .row:first-child{border-top:1px solid var(--line)}.expanded .head .dot{transform:translateY(-3px)}.expanded .t{margin:0;font-size:22px;line-height:1.25;font-weight:700;letter-spacing:-.005em;user-select:text;-webkit-user-select:text}.expanded .read .t{font-weight:700;color:var(--fg)}.expanded .read .dot{display:block}.expanded .read .pic{opacity:1}.expanded .foot{margin:2px 0 12px}.expanded .tools{opacity:1;margin-inline-end:-8px}
.end{min-height:calc(100vh - 130px);padding:56px 20px;text-align:center;color:var(--dim)}.end b{display:block;font-size:18px;font-weight:600;color:var(--fg)}.end p{margin:6px 0 0}
.empty{padding:96px 20px;text-align:center}.empty b{font-size:22px;font-weight:600}.empty p{margin:8px 0 20px;color:var(--dim)}.wait{padding:28px;text-align:center;color:var(--dim);font-size:14px}
.top{display:flex;align-items:center;gap:2px;padding:8px 16px;flex:none}.top i{flex:1}.top u{width:1px;height:22px;background:var(--line);margin:0 8px}
article.story{max-width:640px;margin:0 auto;padding:12px 8px 48px}.story h2{margin:8px 0 10px;font-size:29px;line-height:1.2;font-weight:700;letter-spacing:-.01em;color:var(--fg);text-wrap:balance;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text}
.meta{font-size:14px;color:var(--dim);margin-bottom:16px}.acts{display:flex;gap:6px;margin:-6px 0 16px}.acts .act{height:30px;padding:0 11px;gap:6px;font-size:13px}
.story .pic,.expanded .pic{width:100%;min-height:180px;border-radius:12px;margin-bottom:22px}.story .pic img,.expanded .pic img{position:static;height:auto;max-height:70vh;object-fit:contain}.story .pic .badge,.expanded .pic .badge{position:absolute;width:60px;height:60px;inset:0;margin:auto}.story .pic video,.story .pic audio,.expanded .pic video,.expanded .pic audio{width:100%;max-height:70vh}.story .pic.sound,.expanded .pic.sound{min-height:72px}
/* Clear of the engines' own buttons in the corners. */
.pic .pop{position:absolute;z-index:1;top:8px;inset-inline-end:60px;width:36px;height:36px;border-radius:50%;background:#0009;color:#fff;display:flex;align-items:center;justify-content:center;opacity:0;transition:opacity .15s}.pic:hover .pop,.pic .pop:focus-visible{opacity:1}
.text p{margin:0 0 16px;font-size:17px;line-height:1.6;color:var(--body);overflow-wrap:anywhere;user-select:text;-webkit-user-select:text}.text a,.linkcard small{color:var(--link)}.text code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.92em}
.linkcard{display:block;width:100%;border-radius:12px;background:var(--up);padding:14px 16px;margin:4px 0 20px}.linkcard b{display:block;font-weight:600;overflow-wrap:anywhere}.linkcard small{font-size:14px;overflow-wrap:anywhere}
.menu{position:absolute;top:58px;right:16px;width:300px;padding:8px;border-radius:14px;background:var(--pane);border:1px solid var(--line);box-shadow:0 8px 28px #0006;z-index:3}.menu button{display:flex;align-items:center;gap:12px;width:100%;min-height:44px;padding:8px 14px;border-radius:8px;font-size:14px}.menu button:hover{background:var(--hov)}.menu span{flex:1}.menu.here{right:auto;width:auto;white-space:nowrap}.menu button:disabled{opacity:.5;cursor:default}.sw{width:36px;height:20px;border-radius:10px;background:var(--dim);position:relative;flex:none}.sw::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff}.sw.on{background:var(--ac)}.sw.on::after{left:18px}
.veil{position:absolute;inset:0;background:#0007;z-index:4;display:flex;align-items:center;justify-content:center}.pick{width:min(420px,calc(100% - 32px));max-height:min(560px,calc(100% - 48px));background:var(--pane);border-radius:16px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 16px 48px #0008}.pick h3{margin:0;font-size:17px;padding:18px 20px 12px}.pick .find{flex:none;margin:0 16px 8px}.pick .names{flex:1;overflow:auto;padding:0 8px;min-height:120px}.pick label{display:flex;align-items:center;gap:12px;padding:0 12px;min-height:44px;border-radius:8px;cursor:pointer}.pick label:hover{background:var(--hov)}.pick label span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.pick input[type=checkbox]{width:18px;height:18px;accent-color:var(--ac);flex:none}.pick footer{display:flex;align-items:center;gap:8px;justify-content:flex-end;padding:12px 16px;border-top:1px solid var(--line)}.pick footer p{flex:1;margin:0;font-size:13px;color:var(--dim)}
.ear{flex:none;border-top:1px solid var(--line)}.deck{display:flex;align-items:center;gap:14px;padding:10px 16px}.art{width:72px;height:72px;border-radius:8px;background:var(--on);color:var(--onfg);display:flex;align-items:center;justify-content:center;overflow:hidden;flex:none;filter:var(--wr-transcript-preview-filter,none)}.art img{width:100%;height:100%;object-fit:cover}.art:hover,.track:hover{filter:none}
.lines{flex:1;min-width:0}.line{display:flex;align-items:center;gap:4px;min-height:36px}.track{flex:1;min-width:0;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;filter:var(--wr-transcript-preview-filter,none)}
.ear select{font:inherit;font-size:13px;color:var(--fg);background:var(--up);border:0;border-radius:8px;height:30px;padding:0 6px;max-width:170px;margin-inline-start:6px}.ear label{display:flex;align-items:center;gap:7px;font-size:13px;color:var(--dim);white-space:nowrap;margin-inline-start:12px;cursor:pointer}.ear input[type=checkbox]{width:16px;height:16px;margin:0;accent-color:var(--ac)}
.ear .ib{width:36px;height:36px;color:var(--fg)}.ear .ib.go{background:var(--ac);color:var(--pane);margin:0 4px}.ear .ib.go:hover{background:var(--ac);filter:brightness(1.08)}.jump{position:relative}.jump b{position:absolute;inset:3px 0 0;display:flex;align-items:center;justify-content:center;font-size:8px;font-weight:700}.jump.on svg{transform:scaleX(-1)}
.ear input[type=range]{flex:1;min-width:60px;margin:0 8px;accent-color:var(--ac);height:20px;cursor:pointer}.ear time{font-size:12px;color:var(--dim);font-variant-numeric:tabular-nums;min-width:34px;text-align:center}.ear .say{font-size:13px;color:var(--dim)}
@container (max-width:800px){.line.top1{flex-wrap:wrap}.line.top1 .track{flex:1 0 calc(100% - 44px);order:-2}.line.top1 .shut{order:-1}.line.top1 label{margin-inline-start:6px;margin-inline-end:auto}}
@container (max-width:480px){.art{display:none}.deck{padding:8px 12px}.line{flex-wrap:wrap;justify-content:center}.ear input[type=range]{flex:1 0 calc(100% - 110px)}}
@container (max-width:620px){header{padding:12px}.bar{padding:10px 4px 4px}.scroll{padding:0 4px 24px}.magazine .pic{width:104px;height:78px}.story h2{font-size:24px}.expanded .t{font-size:20px}.act.fold span{display:none}.act.fold{padding:0 12px}}
@container (max-width:470px){.acts .act span{display:none}.acts .act{padding:0 10px}}
@container (max-width:860px){.bar .fold span{display:none}.bar .fold{padding:0 12px}}
@media (prefers-reduced-motion:no-preference){.tools{transition:opacity .1s}}`;

  function theme() {
    try {
      for (const sample of [doc.getElementById("side"), doc.querySelector("#main header"), doc.body]) {
        const rgb = sample && root.getComputedStyle(sample).backgroundColor.match(/[\d.]+/g);
        if (rgb && rgb.length >= 3 && (rgb.length < 4 || +rgb[3] > 0.5)) return (rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000 < 140 ? "dark" : "light";
      }
      return root.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    } catch (_) { return "light"; }
  }

  // ---- Text --------------------------------------------------------------

  const MARKS = { "*": "b", "_": "i", "~": "s", "`": "code" };
  const MARK_RE = /(^|[\s\p{P}\p{S}])(?:```([\s\S]+?)```|([*_~`])(?=\S)([^\n]*?\S)\3(?=$|[\s\p{P}\p{S}]))/u;
  // WhatsApp's inline marks and links as small parts: [{ text, tags, url }].
  function parts(text, tags) {
    tags = tags || [];
    const out = [];
    let last = 0;
    const plainText = value => {
      for (let match; value && (match = MARK_RE.exec(value)); value = value.slice(match.index + match[0].length)) {
        const at = match.index + match[1].length;
        if (at) out.push({ text: value.slice(0, at), tags });
        const block = match[2] !== undefined, tag = block ? "code" : MARKS[match[3]];
        if (tag === "code") out.push({ text: block ? match[2] : match[4], tags: tags.concat(tag) });
        else out.push(...parts(match[4], tags.concat(tag)));
      }
      if (value) out.push({ text: value, tags });
    };
    for (const found of text.matchAll(URL_RE)) {
      const url = trimUrl(found[0]), href = webLink(/^www\./i.test(url) ? "https://" + url : url);
      if (!href) continue;
      plainText(text.slice(last, found.index));
      out.push({ text: url, tags, url: href });
      last = found.index + url.length;
    }
    plainText(text.slice(last));
    return out;
  }
  const strip = text => parts(text).map(part => part.text).join("");
  function rich(text) {
    const box = doc.createDocumentFragment();
    text.split(/\n{2,}/).forEach(block => {
      if (!block.trim()) return;
      const p = el("p", { dir: "auto" });
      parts(block).forEach(part => {
        let node = doc.createDocumentFragment();
        part.text.split("\n").forEach((line, i) => { if (i) node.append(el("br")); node.append(line); });
        if (part.url) { const link = el("a", { href: part.url, rel: "noopener noreferrer", target: "_blank" }); link.append(node); node = link; }
        part.tags.forEach(tag => { const wrap = el(tag); wrap.append(node); node = wrap; });
        p.append(node);
      });
      box.append(p);
    });
    return box;
  }
  const KIND_NAMES = () => ({ image: L("Foto", "Photo"), video: L("Vídeo", "Video"), gif: "GIF", audio: L("Mensagem de voz", "Voice message"), document: L("Documento", "Document"),
    poll: L("Enquete", "Poll"), location: L("Localização", "Location"), contact: L("Contato", "Contact"), text: L("Mensagem", "Message") });
  /* WhatsApp posts have no headline. A short first line serves as the title
   * and is not repeated below it; otherwise the opening words are shown and
   * the text follows in full. */
  function headline(item) {
    const text = (item.text || "").trim();
    if (!text) return { title: KIND_NAMES()[item.kind], rest: "" };
    const lines = text.split("\n");
    const first = strip(lines[0]).trim();
    if (first && first.length <= 120 && !/^\s*(?:https?:\/\/|www\.)\S+\s*$/i.test(lines[0])) return { title: first, rest: lines.slice(1).join("\n").trim() };
    if (item.link_title && !first.replace(URL_RE, "").trim()) return { title: item.link_title, rest: text };
    const sentence = /^.{20,120}?[.!?…](?=\s)/.exec(first);
    if (sentence) return { title: sentence[0], rest: text };
    if (first.length <= 100) return { title: first, rest: lines.slice(1).join("\n").trim() ? text : "" };
    return { title: first.slice(0, 100).replace(/\s+\S*$/, "") + "…", rest: text };
  }
  const lang = () => root.__WR_LANG === "en" ? undefined : "pt-BR";
  const clock = at => new Date(at).toLocaleTimeString(lang(), { hour: "numeric", minute: "2-digit" });
  function dayName(at) {
    const date = new Date(at), today = new Date();
    const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(date.getFullYear(), date.getMonth(), date.getDate())) / DAY);
    if (days === 0) return L("Hoje", "Today");
    if (days === 1) return L("Ontem", "Yesterday");
    return date.toLocaleDateString(lang(), Object.assign({ weekday: "long", day: "numeric", month: "long" }, date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }));
  }
  const countLabel = n => n ? (n === 1 ? L("1 notícia não lida", "1 unread story") : L(n + " notícias não lidas", n + " unread stories")) : L("Nenhuma notícia não lida", "No unread stories");

  // ---- Pictures ----------------------------------------------------------

  const pictures = new Map();
  const wanted = [];
  let fetching = 0;
  const hasPicture = item => /^(?:image|video|gif)$/.test(item.kind);
  function preview(raw) {
    const media = field(raw, "mediaData");
    for (const value of [field(raw, "body"), field(raw, "thumbnail"), media && field(media, "preview")]) {
      if (typeof value !== "string" || value.length < 64 || value.length > 200000) continue;
      if (/^data:image\//.test(value)) return value;
      if (/^\/9j\/[A-Za-z0-9+/=]+$/.test(value)) return "data:image/jpeg;base64," + value;
    }
    return "";
  }
  function keepPicture(id, url) {
    pictures.set(id, url);
    if (pictures.size > 80) { const [old, stale] = pictures.entries().next().value; pictures.delete(old); URL.revokeObjectURL(stale); }
  }
  async function download(item) { return bounded(root.WPP.chat.downloadMedia(item.id), 60000); }
  function show(box, url, alt) {
    let img = box.querySelector("img");
    if (!img) { img = el("img", { alt }); box.prepend(img); }
    const now = view, height = box.offsetHeight;
    // A photo that grows above the reading place must not push it down.
    img.onload = () => {
      const grown = box.offsetHeight - height;
      if (view === now && grown && now.scroll && now.scroll.contains(box) && box.getBoundingClientRect().top < now.scroll.getBoundingClientRect().top) now.scroll.scrollTop += grown;
      img.onload = null;
    };
    img.src = url;
  }
  let pictureLogged = false;
  // One download per photo, however often the list is redrawn meanwhile.
  const downloads = new Map();
  function photo(item) {
    if (downloads.has(item.id)) return downloads.get(item.id);
    const at = epoch;
    const work = download(item).then(blob => {
      if (at !== epoch || !blob || !/^image\//.test(blob.type)) return "";
      const url = URL.createObjectURL(blob);
      keepPicture(item.id, url);
      return url;
    }).finally(() => downloads.delete(item.id));
    downloads.set(item.id, work);
    return work;
  }
  /* A video's own picture is tiny. A sharp one is its first frame, taken from
   * the copy WhatsApp already has. Only with the setting on is a video of a
   * modest size downloaded for it. */
  const FRAME_DOWNLOAD_LIMIT = 16 * 1024 * 1024;
  let downloadFrames = root.__WR_NEWS_VIDEO_FRAMES === true;
  // For the automatic reconnect: a reload would stop a video in the reader.
  root.__wrNewsPlaying = () => !!view && [...view.frame.querySelectorAll("video, audio")].some(node => !node.paused && !node.muted);
  root.__wrNewsPrefs = enabled => {
    if (downloadFrames === !!enabled) return;
    downloadFrames = !!enabled;
    if (!downloadFrames || !view || !view.seen || !view.scroll) return;
    // Look again at the videos already on the page.
    view.scroll.querySelectorAll(".pic").forEach(box => {
      const item = view.boxes.get(box);
      if (item && item.kind !== "image" && !pictures.has(item.id)) view.seen.observe(box);
    });
  };
  function mayDownload(raw) {
    const media = field(raw, "mediaData"), size = Number(field(raw, "size")) || Number(media && field(media, "size")) || 0;
    return downloadFrames && size > 0 && size <= FRAME_DOWNLOAD_LIMIT;
  }
  // Fast scrolling passes many videos. Leave those until they are back in view.
  function passedBy(box) {
    if (!view || !view.scroll || !view.scroll.contains(box)) return false;
    const at = box.getBoundingClientRect(), page = view.scroll.getBoundingClientRect();
    if (at.bottom > page.top - 600 && at.top < page.bottom + 600) return false;
    if (view.seen) view.seen.observe(box);
    return true;
  }
  async function savedVideo(raw) {
    const media = field(raw, "mediaData"), store = root.WPP.whatsapp || {};
    const hash = media && field(media, "filehash") || field(raw, "filehash");
    const type = String(media && field(media, "mimetype") || field(raw, "mimetype") || "video/mp4");
    try { const blob = field(media, "mediaBlob").forceToBlob(); if (blob && blob.size) return blob; } catch (_) {}
    if (!hash) return null;
    try { if (store.MediaBlobCache.has(hash)) { const blob = await store.MediaBlobCache.get(hash); if (blob && blob.size) return blob; } } catch (_) {}
    let data = null;
    try { data = await bounded(Promise.resolve(store.LruMediaStore.get(hash)), 15000); } catch (_) {}
    const bytes = data instanceof ArrayBuffer ? data : data && data.buffer instanceof ArrayBuffer ? data : null;
    return bytes && bytes.byteLength ? new Blob([bytes], { type }) : null;
  }
  async function firstFrame(blob) {
    const url = URL.createObjectURL(blob), video = paper().createElement("video");
    const happens = (name, ms) => bounded(new Promise((done, fail) => {
      video.addEventListener(name, done, { once: true });
      video.addEventListener("error", () => fail(new Error("video")), { once: true });
    }), ms);
    try {
      video.muted = true;
      video.playsInline = true;
      video.preload = "auto";
      const loaded = happens("loadeddata", 10000);
      video.src = url;
      await loaded;
      // Safari's engine can hold back the first picture until it has to seek.
      const sought = happens("seeked", 5000);
      video.currentTime = Math.min(0.05, (video.duration || 0) / 2);
      await sought;
      const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
      const canvas = doc.createElement("canvas");
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
      return await new Promise(done => canvas.toBlob(done, "image/jpeg", 0.85));
    } finally {
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
    }
  }
  // One video at a time, since each is read into memory whole.
  let frames = Promise.resolve(), frameLogged = false;
  // Safari's engine loads no video in a hidden page, so those wait for it to show.
  let framesWaiting = [], hiddenAt = 0;
  function framesAwake() {
    if (asleep()) { hiddenAt = Date.now(); return; }
    const boxes = framesWaiting;
    framesWaiting = [];
    if (view && view.seen) boxes.forEach(box => { if (box.isConnected && view.boxes.has(box)) view.seen.observe(box); });
  }
  doc.addEventListener("visibilitychange", framesAwake);
  function still(raw, item, box) {
    const at = epoch;
    const work = frames.then(async () => {
      if (asleep()) { framesWaiting.push(box); return ""; }
      if (at !== epoch || !box.isConnected || passedBy(box)) return "";
      if (pictures.has(item.id)) return pictures.get(item.id);
      const video = await savedVideo(raw) || (mayDownload(raw) ? await download(item) : null);
      if (!video || at !== epoch) return "";
      if (asleep()) { framesWaiting.push(box); return ""; }
      const started = Date.now();
      let frame = null;
      try { frame = await firstFrame(video); }
      catch (error) {
        if (!asleep() && hiddenAt < started) throw error;
        // Hidden partway. If the page is back already, nothing else will ask again.
        if (asleep()) framesWaiting.push(box); else if (view && view.seen && view.boxes.has(box)) view.seen.observe(box);
        return "";
      }
      if (!frame || at !== epoch) return "";
      const url = URL.createObjectURL(frame);
      keepPicture(item.id, url);
      return url;
    });
    frames = work.then(url => {
      if (url && !frameLogged) { frameLogged = true; log("video frame ok=true"); }
    }, error => {
      if (!frameLogged) { frameLogged = true; log("video frame ok=false error=" + String(error && error.message).replace(/[^\w.-]/g, "").slice(0, 40)); }
    });
    return work;
  }
  async function loadPicture({ box, item }) {
    const at = epoch, alt = headline(item).title;
    if (pictures.has(item.id)) { show(box, pictures.get(item.id), alt); return; }
    let ok = false;
    try {
      const raw = await bounded(root.WPP.chat.getMessageById(item.id), 15000), small = preview(raw);
      if (at !== epoch || !box.isConnected) return;
      if (small) show(box, small, alt);
      if (item.kind === "image") {
        const url = await photo(item);
        if (url) { show(box, url, alt); ok = true; }
      } else {
        ok = !!small;
        // Not waited for, so photos go on loading. Without a frame the small
        // picture stays, and a video being played is left alone.
        still(raw, item, box).then(url => { if (url && box.isConnected && !box.querySelector("video")) show(box, url, alt); }, () => {});
      }
    } catch (_) { /* WhatsApp no longer has it. The story still reads fine. */ }
    if (!pictureLogged) { pictureLogged = true; log("picture ok=" + ok + ", " + kindOf(chatOfMessage(item.id))); }
  }
  function nextPicture() {
    while (fetching < 3 && wanted.length) {
      const job = wanted.pop();
      if (!job.box.isConnected) continue;
      fetching++;
      loadPicture(job).finally(() => { fetching--; nextPicture(); });
    }
  }
  function pictureBox(item) {
    const box = el("div", { class: "pic" });
    if (item.kind !== "image") box.append(el("span", { class: "badge" }, icon("play", 20)));
    else {
      Object.entries({ class: "pic photo", role: "button", tabindex: 0, title: L("Ver a foto inteira", "View full photo"), "aria-label": L("Ver a foto inteira", "View full photo") }).forEach(([name, value]) => box.setAttribute(name, value));
      box.addEventListener("click", () => openPhoto(item, box));
      box.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openPhoto(item, box); } });
    }
    if (pictures.has(item.id)) show(box, pictures.get(item.id), "");
    else if (view.seen) { view.seen.observe(box); view.boxes.set(box, item); }
    return box;
  }

  // ---- One photo, full size ----------------------------------------------

  const PHOTO_CSS = `
:host{all:initial;position:fixed;inset:0;z-index:100001;display:block}
.ph{position:absolute;inset:0;display:flex;flex-direction:column;background:#0b0c0c;color:#fff;font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;filter:var(--wr-transcript-idle-filter,none)}
.top{display:flex;align-items:center;gap:4px;height:60px;padding:0 16px 0 20px;flex:none}.top b{flex:1;min-width:0;font-size:15px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.top output{width:52px;text-align:center;font-variant-numeric:tabular-nums}
button{all:unset;box-sizing:border-box;width:40px;height:40px;border-radius:50%;display:flex;align-items:center;justify-content:center;cursor:pointer}button:hover{background:#ffffff24}button:focus-visible{outline:2px solid #21c063}button:disabled{opacity:.35;cursor:default}
.stage{position:relative;flex:1;min-height:0;margin:0 16px 16px;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none}
.top b,.stage img{filter:var(--wr-transcript-preview-filter,none)}.top b:hover,.stage img:hover{filter:none}
.stage img{position:absolute;left:0;top:0;max-width:none;transform-origin:0 0;cursor:zoom-in}.zoomed img{cursor:grab}.stage.held img{cursor:grabbing}
.note{position:absolute;left:50%;bottom:16px;transform:translateX(-50%);padding:8px 16px;border-radius:18px;background:#000b}[hidden]{display:none!important}
@media (prefers-reduced-motion:no-preference){.eased img{transition:transform .16s ease-out}}`;
  let photoView = null;
  function closePhoto() {
    if (!photoView) return;
    const old = photoView;
    photoView = null;
    old.win.removeEventListener("resize", old.fit);
    old.host.remove();
    if (!view) return;
    // The list may have been redrawn meanwhile.
    if (old.from.isConnected) old.from.focus({ preventScroll: true }); else if (view.scroll) view.scroll.focus({ preventScroll: true });
  }
  function openPhoto(item, from) {
    closePhoto();
    const title = headline(item).title, at = epoch;
    const host = el("div", { id: "__whatrust_news_photo", role: "dialog", "aria-modal": "true", "aria-label": title });
    const img = el("img", { alt: title, draggable: "false", hidden: true }), note = el("div", { class: "note", role: "status", text: L("Carregando a foto…", "Loading photo…") });
    const stage = el("div", { class: "stage" }, img, note), level = el("output");
    // scale is screen pixels for one pixel of the photo; x and y place its corner.
    const now = photoView = { host, from, win: home(), fit: () => {} };
    let width = 0, height = 0, scale = 1, least = 1, most = 1, x = 0, y = 0, sharp = false;
    const zoomed = () => scale > least * 1.001;
    const inside = (value, size, room) => size <= room ? (room - size) / 2 : Math.min(0, Math.max(room - size, value));
    const paint = eased => {
      x = inside(x, width * scale, stage.clientWidth);
      y = inside(y, height * scale, stage.clientHeight);
      stage.classList.toggle("eased", !!eased);
      stage.classList.toggle("zoomed", zoomed());
      img.style.transform = "translate(" + x + "px," + y + "px) scale(" + scale + ")";
      level.textContent = sharp ? Math.round(scale * 100) + "%" : "";
      out.disabled = !width || !zoomed();
      closer.disabled = !width || scale >= most * 0.999;
    };
    // The point under px, py stays where it is.
    const zoom = (to, px, py, eased) => {
      if (!width) return;
      const next = Math.min(most, Math.max(least, to));
      if (px === undefined) { px = stage.clientWidth / 2; py = stage.clientHeight / 2; }
      x = px - (px - x) * next / scale;
      y = py - (py - y) * next / scale;
      scale = next;
      paint(eased);
    };
    const pan = (dx, dy) => { x += dx; y += dy; paint(); };
    now.fit = () => {
      if (!width) return;
      const whole = !zoomed(), room = Math.min(stage.clientWidth / width, stage.clientHeight / height);
      // Only the small picture shown while loading is stretched.
      least = sharp ? Math.min(1, room) : room;
      most = Math.max(least * 6, 4);
      scale = whole ? least : Math.min(most, Math.max(least, scale));
      paint();
    };
    const place = event => { const box = stage.getBoundingClientRect(); return [event.clientX - box.left, event.clientY - box.top]; };
    const out = iconButton("minus", L("Diminuir", "Zoom out"), () => zoom(scale / 1.5, undefined, undefined, true));
    const closer = iconButton("plus", L("Ampliar", "Zoom in"), () => zoom(scale * 1.5, undefined, undefined, true));
    const close = iconButton("close", L("Fechar", "Close"), closePhoto, 22);
    const buttons = [out, closer, close];

    let held = null;
    stage.addEventListener("pointerdown", event => {
      if (event.button || event.ctrlKey || held) return;
      held = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
      try { stage.setPointerCapture(event.pointerId); } catch (_) {}
    });
    stage.addEventListener("pointermove", event => {
      if (!held || event.pointerId !== held.id) return;
      const dx = event.clientX - held.x, dy = event.clientY - held.y;
      if (!held.moved && Math.hypot(dx, dy) < 5) return;
      held.moved = true;
      held.x = event.clientX;
      held.y = event.clientY;
      stage.classList.add("held");
      pan(dx, dy);
    });
    const release = event => {
      if (!held || event.pointerId !== held.id) return;
      const moved = held.moved;
      held = null;
      stage.classList.remove("held");
      if (moved || event.type !== "pointerup") return;
      const [px, py] = place(event);
      if (width && px >= x && px <= x + width * scale && py >= y && py <= y + height * scale) zoom(zoomed() ? least : Math.max(1, least * 2.5), px, py, true);
      // A click beside the photo closes it, once the click has ended here
      // rather than on the page below.
      else setTimeout(() => { if (photoView === now) closePhoto(); }, 0);
    };
    stage.addEventListener("pointerup", release);
    stage.addEventListener("pointercancel", release);
    // A pinch comes as a wheel turn with Ctrl in Chrome's engine, and as
    // gesture events in Safari's.
    host.addEventListener("wheel", event => {
      event.preventDefault();
      event.stopPropagation();
      const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1;
      if (event.ctrlKey || event.metaKey) zoom(scale * Math.exp(-Math.max(-60, Math.min(60, event.deltaY * unit)) * 0.01), ...place(event));
      else if (zoomed()) pan(-event.deltaX * unit, -event.deltaY * unit);
    }, { passive: false });
    let began = 1;
    host.addEventListener("gesturestart", event => { event.preventDefault(); began = scale; });
    host.addEventListener("gesturechange", event => { event.preventDefault(); if (event.scale > 0) zoom(began * event.scale, ...place(event)); });
    host.addEventListener("gestureend", event => event.preventDefault());
    ["click", "dblclick", "pointerdown", "mousedown", "pointerup", "mouseup", "contextmenu"].forEach(name => host.addEventListener(name, event => event.stopPropagation()));

    now.key = event => {
      const key = event.key, step = 80;
      if (key === "Escape") closePhoto();
      else if (key === "+" || key === "=") zoom(scale * 1.5, undefined, undefined, true);
      else if (key === "-") zoom(scale / 1.5, undefined, undefined, true);
      else if (key === "0") zoom(least, undefined, undefined, true);
      else if (key === "ArrowLeft") pan(step, 0);
      else if (key === "ArrowRight") pan(-step, 0);
      else if (key === "ArrowUp") pan(0, step);
      else if (key === "ArrowDown") pan(0, -step);
      else if (key === "Tab") {
        const open = buttons.filter(node => !node.disabled), here = open.indexOf(host.shadowRoot.activeElement);
        open[(here + (event.shiftKey ? open.length - 1 + (here < 0) : 1)) % open.length].focus();
      } else return false;
      return true;
    };

    const draw = (url, full) => new Promise((done, fail) => {
      const next = new Image();
      next.onerror = fail;
      next.onload = () => {
        if (photoView !== now || !next.naturalWidth) { done(); return; }
        // Zoomed in already on the small one: stay at the same place.
        if (width) scale *= width / next.naturalWidth;
        least *= width ? width / next.naturalWidth : 1;
        width = next.naturalWidth;
        height = next.naturalHeight;
        sharp = full;
        img.src = url;
        img.hidden = false;
        now.fit();
        done();
      };
      next.src = url;
    });
    const shadow = host.attachShadow({ mode: "open" });
    shadow.append(el("style", { text: PHOTO_CSS }), el("div", { class: "ph" }, el("div", { class: "top" }, el("b", { dir: "auto", text: title }), out, level, closer, close), stage));
    paint();
    paper().body.append(host);
    now.win.addEventListener("resize", now.fit);
    close.focus({ preventScroll: true });
    (async () => {
      const small = from.querySelector("img");
      if (!pictures.has(item.id) && small && small.src) await draw(small.src, false).catch(() => {});
      let ok = false;
      try {
        const url = pictures.get(item.id) || await photo(item);
        if (url && at === epoch) { await draw(url, true); ok = true; }
      } catch (_) { /* WhatsApp no longer has it. */ }
      if (photoView !== now) return;
      log("photo opened ok=" + ok);
      note.hidden = ok;
      if (!ok) note.textContent = width ? L("A foto em tamanho real não está mais disponível.", "The full-size photo is no longer available.") : L("Esta foto não está mais disponível.", "This photo is no longer available.");
    })();
  }

  // ---- Reader ------------------------------------------------------------

  const FILTERS = () => [["unread", L("Não lidas", "Unread")], ["all", L("Todas", "All")], ["read", L("Lidas", "Read")], ["saved", L("Salvas", "Saved")]];

  function column(row) {
    // The list's own column: the widest ancestor before the page itself.
    let node = row || doc.getElementById("side");
    if (!node) return null;
    const width = node.getBoundingClientRect().width;
    while (node.parentElement && node.parentElement !== doc.body && node.parentElement.getBoundingClientRect().width <= width * 1.35) node = node.parentElement;
    return node;
  }
  function area() {
    const main = doc.getElementById("main"), box = main && main.getBoundingClientRect();
    if (!view.column || !view.column.isConnected || !view.column.getBoundingClientRect().width) view.column = column();
    const side = view.column && view.column.getBoundingClientRect();
    const right = side && side.left > root.innerWidth / 2;
    view.edge = side && !right ? side.left : 0;
    if (box && box.width > 200) return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    if (!side || side.width > root.innerWidth - 240) return { left: 0, top: 0, right: root.innerWidth, bottom: root.innerHeight };
    return { left: right ? 0 : side.right, right: right ? side.left : root.innerWidth, top: Math.max(0, side.top), bottom: root.innerHeight };
  }
  /* WhatsApp's menus open under the reader, whatever its z-index: it has to
   * stand above the whole page, and they are part of that page. So the reader
   * is cut out where one is open, which also lets the menu take the clicks. */
  const MODAL = "[role='dialog'], [aria-modal='true'], [data-animate-modal-popup]";
  function openMenus(box) {
    const side = doc.getElementById("side"), found = new Set();
    const over = node => {
      if (node.closest("[id^='__whatrust'], #pane-side") || node.closest(MODAL) || node.querySelector("[data-id], " + MODAL) || side && node.contains(side)) return null;
      const at = node.getBoundingClientRect();
      return at.width >= 40 && at.height >= 20 && at.width <= 640 && at.height <= root.innerHeight && at.right > box.left + 8 && at.left < box.right - 8 && at.bottom > box.top && at.top < box.bottom ? at : null;
    };
    doc.querySelectorAll("[role='menu'], [role='listbox'], ul").forEach(node => {
      if (node.closest("#main, #side") || root.getComputedStyle(node).visibility === "hidden" || !over(node)) return;
      // Its background and corners can belong to a box just around it.
      let panel = node;
      for (let up = node.parentElement; up && over(up); up = up.parentElement) {
        const a = panel.getBoundingClientRect(), b = up.getBoundingClientRect();
        if (b.width > a.width + 48 || b.height > a.height + 48) break;
        panel = up;
      }
      if (panel !== node || node.matches("[role]") || /^(?:absolute|fixed)$/.test(root.getComputedStyle(node).position)) found.add(panel);
    });
    // Anything else small that crosses the reader's edge floats too, since the
    // page's own columns end there.
    const right = box.left < 10 && box.right < root.innerWidth - 10, edge = right ? box.right : box.left;
    if (edge > 10) for (let y = box.top + 10; y < box.bottom; y += 20) {
      const stack = doc.elementsFromPoint(right ? edge - 9 : edge + 9, y), top = stack.find(node => !node.closest("[id^='__whatrust']"));
      let floating = null;
      for (let up = top; up && up !== doc.body; up = up.parentElement) {
        const rect = up.closest("#side") ? null : over(up);
        if (rect && rect.left < edge - 8 && rect.right > edge + 8) floating = up;
      }
      if (floating) found.add(floating);
    }
    return [...found].filter(node => ![...found].some(other => other !== node && other.contains(node)));
  }
  function cutHoles(box) {
    const menus = openMenus(box), holes = menus.map(node => {
      const at = node.getBoundingClientRect(), radius = Math.min(parseFloat(root.getComputedStyle(node).borderTopLeftRadius) || 0, at.width / 2, at.height / 2);
      const l = at.left - box.left, t = at.top - box.top, r = at.right - box.left, b = at.bottom - box.top, c = "A" + radius + " " + radius + " 0 0 1 ";
      return "M" + (l + radius) + " " + t + "H" + (r - radius) + c + r + " " + (t + radius) + "V" + (b - radius) + c + (r - radius) + " " + b + "H" + (l + radius) + c + l + " " + (b - radius) + "V" + (t + radius) + c + (l + radius) + " " + t + "Z";
    });
    // Where a submenu overlaps its menu the two cuts would cancel out.
    menus.forEach((node, i) => menus.slice(i + 1).forEach(other => {
      const a = node.getBoundingClientRect(), b = other.getBoundingClientRect();
      const l = Math.max(a.left, b.left) - box.left, t = Math.max(a.top, b.top) - box.top, r = Math.min(a.right, b.right) - box.left, e = Math.min(a.bottom, b.bottom) - box.top;
      if (r > l && e > t) holes.push("M" + l + " " + t + "H" + r + "V" + e + "H" + l + "Z");
    }));
    const clip = holes.length ? "path(evenodd, \"M0 0H" + (box.right - box.left) + "V" + (box.bottom - box.top) + "H0Z" + holes.join("") + "\")" : "";
    if (view.clip !== clip) { view.clip = clip; view.host.style.clipPath = clip; }
    return holes.length > 0;
  }
  // Follow a menu while it opens, moves and closes.
  let following = 0, followUntil = 0;
  function followMenus() {
    if (!view || view.pop) return;
    followUntil = Date.now() + 700;
    if (following) return;
    let last = 0;
    const step = now => {
      following = 0;
      if (!view || view.pop || view.host.hidden) return;
      // Every frame only while a menu is open. Looking for one can wait a bit.
      let open = !!view.clip;
      if (open || now - last > 70) { last = now; open = cutHoles(area()); }
      if (open || Date.now() < followUntil) following = root.requestAnimationFrame(step);
    };
    following = root.requestAnimationFrame(step);
  }
  ["pointerdown", "click", "contextmenu"].forEach(name => root.addEventListener(name, followMenus, true));
  // The keys that open or close a menu, not every letter typed.
  root.addEventListener("keydown", event => { if (/^(?:Enter| |Escape|ContextMenu|F10|ArrowDown)$/.test(event.key)) followMenus(); }, true);

  function place() {
    if (!view) return;
    if (view.pop) { dress(view); return; }
    const box = area(), style = view.host.style;
    const next = [box.left, box.top, box.right - box.left, box.bottom - box.top].map(Math.round);
    ["left", "top", "width", "height"].forEach((name, i) => { if (style[name] !== next[i] + "px") style[name] = next[i] + "px"; });
    cutHoles(box);
    const now = theme();
    if (view.frame.dataset.theme !== now) view.frame.dataset.theme = now;
    if (ear) ear.bar.dataset.theme = now;
    // A WhatsApp dialog must stay reachable. Most open above the reader.
    const covers = [...doc.querySelectorAll("[role='dialog'], [data-animate-modal-popup]")].some(node => {
      if (node.closest("[id^='__whatrust']") || !node.getClientRects().length) return false;
      const at = node.getBoundingClientRect();
      const left = Math.max(at.left, box.left), right = Math.min(at.right, box.right), top = Math.max(at.top, box.top), bottom = Math.min(at.bottom, box.bottom);
      if (right - left < 40 || bottom - top < 40) return false;
      return view.host.hidden || doc.elementFromPoint((left + right) / 2, (top + bottom) / 2) === view.host;
    });
    if (view.host.hidden !== covers) view.host.hidden = covers;
    if (covers || view.raised) return;
    const x = (box.left + box.right) / 2, y = (box.top + box.bottom) / 2;
    for (const z of [1, 101, 201, 1001, 10001]) {
      style.zIndex = z;
      if (doc.elementFromPoint(x, y) === view.host) { view.raised = true; break; }
    }
    if (!view.placed) { view.placed = true; log("shown over=" + (doc.getElementById("main") ? "chat" : "empty") + " visible=" + !!view.raised + " z=" + style.zIndex + " width=" + next[2]); }
  }

  // `own` is a new window to show it in. A reader that already has one keeps it.
  function openReader(chat, row, own) {
    if (!chats.has(chat) || !usable()) return;
    if (view && view.chat === chat) { if (view.pop) bringForward(); else if (view.story) { view.story = null; render(); } return; }
    const pop = own || view && view.pop || null;
    closeReader(false, pop);
    hidePill();
    hideToast();
    nativeWanted = "";
    listClick = null;
    const host = el("div", { id: HOST_ID, role: "region", "aria-label": L("Leitor de notícias", "News reader") });
    const shadow = host.attachShadow({ mode: "open" });
    const frame = el("div", { class: "wr" }), all = el("div", { class: "all" }, frame);
    shadow.append(el("style", { text: CSS }), all);
    // A video or voice message started here takes over from the story being read.
    frame.addEventListener("play", pauseListening, true);
    frame.addEventListener("click", closeMenu, true);
    // WhatsApp must not treat typing or clicks here as its own.
    ["click", "dblclick", "pointerdown", "mousedown", "pointerup", "mouseup", "contextmenu"].forEach(name => host.addEventListener(name, event => {
      // An open WhatsApp menu closes on a click outside it, such as this one.
      if (!view || !view.clip) event.stopPropagation();
    }));
    const now = view = { chat, host, frame, column: column(row), filter: "unread", query: "", items: [], more: false, busy: false, story: null,
      under: "", scrollTop: 0, olderDone: false, picture: rowPicture(row), boxes: new WeakMap(), seen: null, edge: 0, menuClosed: 0, typed: "", cards: new WeakMap(), stories: new WeakMap(), fresh: new Set(), pop, resume: null };
    if (!pop) putAway(now);
    watchPictures(now);
    if (pop) fillWindow(now);
    paper().body.append(host);
    root.addEventListener("resize", place);
    root.addEventListener("resize", settle);
    render();
    place();
    paintRows();
    setTimeout(() => { if (view === now) place(); }, 300);
    load(true).then(() => fill(chat)).then(() => clearCount(chat));
    if (pop) { remember(chat); if (!own) bringForward(); }
  }
  // Pictures are loaded once they come near the part of the page in view.
  function watchPictures(now) {
    if (now.seen) now.seen.disconnect();
    now.seen = null;
    const Observer = home().IntersectionObserver;
    if (typeof Observer !== "function") return;
    const seen = now.seen = new Observer(entries => {
      entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        seen.unobserve(entry.target);
        wanted.push({ box: entry.target, item: now.boxes.get(entry.target) });
      });
      nextPicture();
    }, { rootMargin: "300px" });
  }
  // An open group behind the reader could take what is typed. The channel
  // being read has no message box, and can stay.
  function putAway(now, all) {
    const active = activeChat();
    if (!active) return;
    now.under = active;
    if (active === now.chat && isChannel(active) && !all) return;
    try { Promise.resolve(root.WPP.chat.closeChat()).then(() => { log("closed open chat=" + (activeChat() !== active) + ", " + kindOf(active)); if (view === now) place(); }, () => {}); } catch (_) {}
  }
  // `keep` is a window that goes on to show another chat.
  function closeReader(gone, keep) {
    if (!view) return;
    const old = view;
    closePhoto();
    stopListening();
    // After a lock or an account change the marks have nowhere safe to go.
    if (gone) skimmed = []; else { if (!old.pop || !old.pop.win.closed) passed(old); sendPassed(); }
    view = null;
    if (old.seen) old.seen.disconnect();
    root.removeEventListener("resize", place);
    root.removeEventListener("resize", settle);
    old.host.remove();
    if (old.pop && old.pop !== keep) { remember(""); closeWindow(old.pop); }
    wanted.length = 0;
    paintRows();
  }

  // ---- Its own window ----------------------------------------------------

  const POP_URL = "about:blank#whatrust-news-popout-", POP_KEY = "__whatrust_news_window";
  const askWindow = (action, pop) => native("news_popout", { action, id: pop ? pop.id : "" });
  const closeWindow = pop => { if (pop.watch) pop.watch.disconnect(); askWindow("close", pop).catch(() => {}); };
  const bringForward = () => { askWindow("front", view.pop).catch(() => {}); };
  // The chat in the window, so that it comes back after the page is loaded again.
  function remember(chat) {
    try { if (chat) root.sessionStorage.setItem(POP_KEY, chat); else root.sessionStorage.removeItem(POP_KEY); } catch (_) {}
  }

  function newWindow() {
    if (root.__whatrustLocked) return null;
    const id = [...root.crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const pop = { id };
    try {
      pop.win = root.open(POP_URL + id, "_blank", "popup,width=860,height=760");
      if (!pop.win) return null;
      pop.doc = pop.win.document;
      furnish(pop);
      return pop;
    } catch (_) { closeWindow(pop); return null; }
  }
  // The engine blocks a window that no click asked for. The app can run the
  // script that opens it instead.
  let retry = null;
  function windowWithoutClick() {
    return new Promise(done => {
      const finish = pop => { clearTimeout(timer); retry = null; done(pop); };
      const timer = setTimeout(finish, 3000, null);
      retry = () => finish(newWindow());
      askWindow("open").catch(() => finish(null));
    });
  }
  root.__wrNewsPopoutRetry = () => { if (retry) retry(); };
  root.__wrNewsPopoutClosed = id => { if (view && view.pop && view.pop.id === id) closeReader(); };

  function furnish(pop) {
    const { win, doc: page } = pop, html = page.documentElement;
    pop.blur = page.createElement("style");
    const style = page.createElement("style");
    style.textContent = "html,body{margin:0;height:100%;overflow:hidden}";
    page.head.append(style, pop.blur);
    html.lang = root.__WR_LANG === "en" ? "en" : "pt-BR";
    const mine = () => view && view.pop === pop;
    win.addEventListener("keydown", event => {
      if (!mine()) return;
      const held = /Mac/.test(root.navigator.platform || "") ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey, key = event.key.toLowerCase();
      // Loading this window again would leave it empty.
      if (key === "f5" || held && key === "r") { event.preventDefault(); return; }
      if (held && key === "w") { event.preventDefault(); closeReader(); return; }
      onKey(event);
      if (event.defaultPrevented || !held || event.altKey) return;
      const zoom = { "+": "in", "=": "in", "-": "out", "0": "reset" }[key];
      if (zoom) { event.preventDefault(); native("zoom_step", { action: zoom }).catch(() => {}); }
    }, true);
    win.addEventListener("pointerdown", awayFromHere, true);
    win.addEventListener("blur", closeHere);
    win.addEventListener("resize", () => { if (mine()) settle(); });
    page.addEventListener("visibilitychange", () => { if (mine()) { framesAwake(); awake(); } });
    // The engine's own menu offers to load the page again. It is of use only
    // on what can be copied.
    win.addEventListener("contextmenu", event => {
      const on = event.composedPath()[0];
      if (!on.closest || !on.closest(".text, .t, .linkcard, a, img, input")) event.preventDefault();
    }, true);
    // If that happens anyway, the reader is gone with the old page.
    win.addEventListener("pagehide", () => setTimeout(() => { if (mine() && (win.closed || win.document !== page)) closeReader(); }, 0));
    // Someone reading there is using the app: it neither blurs nor reconnects.
    ["mousemove", "mousedown", "keydown", "wheel", "touchstart"].forEach(name => win.addEventListener(name, () => {
      if (name !== "mousemove") root.__wrNewsInput = Date.now();
      if (root.__whatrustPrivacy) root.__whatrustPrivacy.onActivity();
    }, { capture: true, passive: true }));
    // Privacy blur is set on the page. The window follows it.
    const from = doc.documentElement, names = ["data-wr-privacy", "data-wr-idle"];
    const follow = () => {
      names.forEach(name => { if (from.hasAttribute(name)) html.setAttribute(name, from.getAttribute(name)); else html.removeAttribute(name); });
      const css = root.__whatrustPrivacy && root.__whatrustPrivacy.css ? root.__whatrustPrivacy.css() : "";
      if (pop.blur.textContent !== css) pop.blur.textContent = css;
      if (mine()) dress(view);
    };
    pop.watch = new root.MutationObserver(follow);
    pop.watch.observe(from, { attributes: true, attributeFilter: names });
    follow();
  }
  // The window's colors and name. Nothing can blur the name in a title bar.
  function dress(now) {
    const look = theme(), html = now.pop.doc.documentElement;
    if (now.frame.dataset.theme !== look) now.frame.dataset.theme = look;
    if (ear) ear.bar.dataset.theme = look;
    html.style.background = look === "dark" ? "#1d1f1f" : "#fff";
    html.style.colorScheme = look;
    const hidden = root.__whatrustPrivacy && root.__whatrustPrivacy.masksNotifications();
    const name = !hidden && chatName(now.chat) || L("Notícias", "News");
    if (now.pop.doc.title !== name) now.pop.doc.title = name;
  }
  function fillWindow(now) {
    now.clip = "";
    now.host.hidden = false;
    now.host.style.cssText = "left:0;top:0;width:100%;height:100%";
  }
  /* The same reader goes to its window or back, with its list, open story and
   * reading aloud. Moving it resets how far it was scrolled. */
  function moveTo(pop) {
    const now = view;
    closePhoto();
    closeHere();
    if (now.menu) toggleMenu();
    if (!now.showing) passed(now);
    now.resume = { top: now.scroll ? now.scroll.scrollTop : 0, keep: now.showing ? null : anchor(now) };
    now.pop = pop;
    now.focused = false;
    if (pop) fillWindow(now); else { now.host.style.cssText = ""; now.raised = now.placed = false; }
    watchPictures(now);
    paper().body.append(now.host);
    place();
    render();
    paintRows();
  }
  let opening = false;
  async function popOut() {
    const now = view;
    if (opening || now.pop) return;
    opening = true;
    let pop = null;
    try { pop = newWindow() || await windowWithoutClick(); } finally { opening = false; }
    log("own window ok=" + !!pop);
    if (!pop) { toast(L("Não foi possível abrir a janela.", "Could not open the window.")); return; }
    if (view !== now) { closeWindow(pop); return; }
    moveTo(pop);
    remember(now.chat);
    // The channel can be open behind the reader. Leave this page free.
    if (activeChat() === now.chat) putAway(now, true);
  }
  function putBack() {
    const now = view, pop = now.pop;
    if (!pop) return;
    putAway(now);
    moveTo(null);
    remember("");
    closeWindow(pop);
    askWindow("chats").catch(() => {});
  }
  // Once for each time the page is loaded.
  let broughtBack = false;
  async function bringBack() {
    if (broughtBack) return;
    broughtBack = true;
    let chat = "";
    try { chat = root.sessionStorage.getItem(POP_KEY) || ""; } catch (_) {}
    if (!chat || view && view.pop) return;
    const pop = chats.has(chat) && !view ? await windowWithoutClick() : null;
    log("own window back ok=" + !!pop);
    if (pop && !view && chats.has(chat) && usable()) { openReader(chat, null, pop); return; }
    if (pop) closeWindow(pop);
    if (!view || !view.pop) remember("");
  }

  function rowPicture(row) {
    const img = row && row.querySelector("img");
    return img && /^(?:https:|blob:|data:image\/)/.test(img.src) ? img.src : "";
  }

  /* Unread and saved stories can be read in the order they happened. The
   * other lists reach back through the whole history, so they start at the
   * newest story. */
  const canSort = now => /^(?:unread|saved)$/.test(now.filter);
  const oldestFirst = now => canSort(now) && (chats.get(now.chat) || {}).order === "oldest";
  const compare = (a, b) => a.sent_at - b.sent_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const cursor = item => item ? { sent_at: item.sent_at, id: item.id } : null;
  function listing(now, last, limit) {
    return { filter: now.filter, query: now.query, order: oldestFirst(now) ? "oldest" : "newest", after: cursor(last), limit };
  }

  async function load(first) {
    const now = view;
    if (!now || now.busy && !first) return;
    const ask = now.ask = {};
    now.busy = true;
    now.failed = false;
    if (first) { now.past = ""; now.olderDone = false; }
    const last = first ? null : now.items[now.items.length - 1];
    try {
      const args = listing(now, last, PAGE);
      let reply = await call("list", now.chat, args);
      if (view !== now || now.ask !== ask) return;
      // Past the end of what is saved: read an older page from WhatsApp.
      if (!first && !reply.items.length && !now.olderDone && !now.query && /^(?:all|read)$/.test(now.filter)) {
        const oldest = now.items[now.items.length - 1];
        // How far back this list has read. Stories it leaves out, such as unread
        // ones in the list of read ones, must not be asked for again.
        now.past = now.past || (oldest ? oldest.id : "");
        const shown = new Set(now.items.map(item => item.id));
        // A page can hold only reactions, stickers or notices, and hundreds of
        // unread stories can lie before the next read one.
        for (let page = 0; now.past && !reply.items.length && page < 80; page++) {
          const rows = await history(now.chat, 50, now.past);
          if (view !== now || now.ask !== ask) return;
          const stored = await save(now.chat, rows);
          const end = olderEnd(rows).id;
          now.past = end === now.past ? "" : end;
          // A message that came late has an old time and ends the list, while
          // newer ones are still being read. Those belong above it.
          const above = stored.filter(item => last && !shown.has(item.id) && compare(item, last) > 0).map(item => item.sent_at);
          reply = await call("list", now.chat, above.length ? listing(now, { sent_at: Math.max(...above) + 1, id: "" }, 100) : args);
          if (view !== now || now.ask !== ask) return;
          reply.items = reply.items.filter(item => !shown.has(item.id));
        }
        if (!reply.items.length) now.olderDone = true;
      }
      if (first) now.items = [];
      const known = new Set(now.items.map(item => item.id));
      now.items.push(...reply.items.filter(item => !known.has(item.id)));
      if (!first) now.items.sort(args.order === "oldest" ? compare : (a, b) => compare(b, a));
      now.more = reply.more || (!now.olderDone && !now.query && /^(?:all|read)$/.test(now.filter) && now.items.length > 0);
    } catch (error) {
      if (view !== now || now.ask !== ask) return;
      now.failed = true;
      now.more = false;
    }
    now.busy = false;
    if (!now.story) redraw(); else paintStoryNav();
    if (now.missed) { now.missed = false; refreshOpen(now.chat).catch(() => {}); }
  }
  // New or edited stories while the reader is open. Stories already on screen
  // keep their place, including ones that no longer match the filter.
  async function refreshOpen(chat) {
    const now = view;
    if (!now || now.chat !== chat) return;
    if (now.busy) { now.missed = true; return; }
    const ask = now.ask;
    const upward = oldestFirst(now), end = upward && now.items[now.items.length - 1];
    let reply = await call("list", chat, listing(now, null, 100));
    // New stories belong at the end, so read on to where the list stops.
    let found = reply.items;
    while (end && view === now && now.ask === ask && reply.more && compare(found[found.length - 1], end) <= 0) {
      const next = await call("list", chat, listing(now, found[found.length - 1], 100));
      // The oldest reply decides whether a mark made here is newer.
      reply = Object.assign(next, { revision: reply.revision });
      found = found.concat(next.items);
    }
    if (view !== now) return;
    if (now.ask !== ask) { now.missed = now.busy; return; }
    const known = new Map(now.items.map(item => [item.id, item]));
    const oldest = now.items.length && now.more ? now.items[now.items.length - 1].sent_at : 0;
    let changed = false;
    // A story past this one was not there before. While there are more pages,
    // the end of an oldest first list is not known.
    const edge = upward ? !now.more && end : now.items[0];
    if (upward) now.more = reply.more;
    found.forEach(item => {
      const have = known.get(item.id);
      if (!have) { if (upward || item.sent_at >= oldest) { now.items.push(item); changed = true; if (edge && compare(item, edge) > 0) now.fresh.add(item.id); } return; }
      // A mark saved or still being saved here can be newer than this reply.
      const names = ["text", "kind", "link", "link_title"].concat(have.saving || have.marked > reply.revision ? [] : ["saved", "read"]);
      names.forEach(name => { if (have[name] !== item[name]) { have[name] = item[name]; changed = true; if (name !== "saved" && name !== "read") now.cards.delete(have); else if (have.paint) have.paint(); } });
    });
    if (!changed) return;
    now.items.sort(upward ? compare : (a, b) => compare(b, a));
    if (!now.story) redraw();
    else paintStoryNav();
  }

  function paintCounts() {
    if (!view || !view.count) return;
    const chat = chats.get(view.chat);
    if (!chat) { closeReader(); return; }
    view.count.textContent = countLabel(chat.unread);
    if (view.markAll) view.markAll.disabled = !chat.unread;
  }

  function header() {
    const name = chatName(view.chat) || L("Notícias", "News");
    const avatar = el("span", { class: "avatar", "aria-hidden": "true" });
    if (view.picture) avatar.append(el("img", { src: view.picture, alt: "" })); else avatar.textContent = [...name][0] || "";
    view.count = el("div", { class: "count", role: "status" });
    return el("header", {}, avatar, el("div", { class: "who" }, el("h1", { dir: "auto", text: name }), view.count),
      button("act small fold", L("Ver como conversa", "Chat view"), () => openNative(view.chat, view.story && view.story.id), icon("bubble", 18), el("span", { text: L("Ver conversa", "Chat view") })),
      view.pop ? iconButton("dock", L("Voltar para a janela do WhatsApp", "Put back in the WhatsApp window"), putBack) : iconButton("pop", L("Abrir o leitor em outra janela", "Open the reader in its own window"), popOut),
      iconButton("more", L("Opções", "Options"), () => { if (Date.now() - view.menuClosed > 50) toggleMenu(); }));
  }
  function toggleMenu() {
    if (view.menu) { view.menu.remove(); view.menu = null; view.menuClosed = Date.now(); return; }
    const chat = chats.get(view.chat), now = view;
    const choice = (name, label, done) => {
      const flip = el("i", { class: "sw" + (chat[name] ? " on" : "") });
      return el("button", { type: "button", role: "switch", "aria-checked": String(chat[name]), on: { click: event => {
        const on = !chats.get(now.chat)[name], target = event.currentTarget;
        call("settings", now.chat, { [name]: on }).then(() => { flip.classList.toggle("on", on); target.setAttribute("aria-checked", String(on)); if (done && view === now) done(); }, failed);
      } } }, el("span", { text: label }), flip);
    };
    view.menu = el("div", { class: "menu" },
      chat.layout === "expanded" && !now.story && choice("scroll_read", L("Marcar como lidas ao rolar a página", "Mark stories read as I scroll past them"), () => redraw()),
      choice("clear_count", L("Zerar a contagem do WhatsApp ao abrir", "Clear WhatsApp's count when I open this chat")),
      button("", "", () => { const id = now.chat; call("untag", id).then(() => { closeReader(); toast(L("Este chat voltou ao normal", "This chat is back to normal")); }, failed); }, icon("bubble", 19), el("span", { text: L("Parar de ler como notícias", "Stop reading as news") })));
    view.frame.append(view.menu);
  }
  function closeMenu(event) { if (view && view.menu && !view.menu.contains(event.composedPath()[0])) toggleMenu(); }
  const failed = error => { if (!/context_changed/.test(String(error && error.message))) toast(L("Não foi possível salvar. Tente de novo.", "Could not save that. Try again.")); };

  // The first story in view, so new ones above it do not move the page.
  function anchor(now) {
    if (!now.scroll || now.scroll.scrollTop < 4) return null;
    const top = now.scroll.getBoundingClientRect().top;
    const node = [...now.scroll.querySelectorAll(".row")].find(row => row.getBoundingClientRect().bottom > top);
    return node && { id: node.dataset.story, offset: node.getBoundingClientRect().top - top };
  }
  const restore = (now, keep) => {
    const row = keep && [...now.scroll.querySelectorAll(".row")].find(node => node.dataset.story === keep.id);
    if (row) now.scroll.scrollTop += row.getBoundingClientRect().top - now.scroll.getBoundingClientRect().top - keep.offset;
    settle();
  };
  /* New stories go into the list already on screen, so a playing video, a
   * selection and an open dialog are left alone. */
  function redraw() {
    const now = view;
    if (!now || asleep() || now.resume || now.showing || !now.list || !now.list.isConnected || now.shape !== shape(now)) { render(); return; }
    passed(now);
    const keep = anchor(now);
    fillList(now);
    paintCounts();
    restore(now, keep);
    paintFresh(now);
    nearEnd();
  }
  // New stories can go in out of sight, above the place being read or at the
  // end of an oldest first list. Say so until they have been on screen.
  function paintFresh(now) {
    if (now.fresh.size) {
      const box = now.scroll.getBoundingClientRect(), there = new Set();
      now.scroll.querySelectorAll(".row").forEach(row => {
        const id = row.dataset.story;
        if (!now.fresh.has(id)) return;
        const at = row.getBoundingClientRect();
        if (at.bottom <= box.top || at.top >= box.bottom) there.add(id);
      });
      now.fresh = !oldestFirst(now) && now.scroll.scrollTop < 4 ? new Set() : there;
    }
    const count = now.fresh.size;
    now.pill.hidden = !count;
    now.pill.lastChild.textContent = count === 1 ? L("1 notícia nova", "1 new story") : L(count + " notícias novas", count + " new stories");
  }
  // Jumping past stories is not reading them.
  function showFresh(now) {
    const first = [...now.scroll.querySelectorAll(".row")].find(row => now.fresh.has(row.dataset.story));
    if (!oldestFirst(now)) now.scroll.scrollTop = 0;
    else if (first) now.scroll.scrollTop += first.getBoundingClientRect().top - now.scroll.getBoundingClientRect().top;
    settle();
    now.fresh.clear();
    paintFresh(now);
    now.scroll.focus({ preventScroll: true });
  }

  // ---- Reading by scrolling ----------------------------------------------

  const layoutOf = now => (chats.get(now.chat) || {}).layout || "magazine";
  // The first story whose end is still below the top edge, or their number.
  function firstShown(now) {
    const rows = now.scroll.querySelectorAll(".row"), top = now.scroll.getBoundingClientRect().top + 2;
    let low = 0, high = rows.length;
    while (low < high) {
      const at = (low + high) >> 1;
      if (rows[at].getBoundingClientRect().bottom > top) high = at; else low = at + 1;
    }
    return { rows, at: low };
  }
  const readable = now => now && !now.showing && now.scroll && now.scroll.clientHeight > 0 && layoutOf(now) === "expanded";
  // The page moved without the reader scrolling, so nothing was passed.
  function settle() { if (view) view.at = readable(view) ? firstShown(view).at : null; }
  let skimmed = [], skimTimer = 0;
  function passed(now) {
    if (!readable(now)) return;
    const { rows, at } = firstShown(now), from = now.at;
    now.at = at;
    if (from === null || from === undefined || !(chats.get(now.chat) || {}).scroll_read) return;
    for (let i = from; i < at; i++) {
      const item = now.stories.get(rows[i]);
      // One marked unread by hand stays unread.
      if (!item || item.read || item.kept) continue;
      item.read = true;
      item.saving = (item.saving || 0) + 1;
      if (item.paint) item.paint();
      skimmed.push({ item, chat: now.chat });
    }
    if (skimmed.length && !skimTimer) skimTimer = setTimeout(sendPassed, 400);
  }
  function sendPassed() {
    clearTimeout(skimTimer);
    skimTimer = 0;
    const batch = skimmed;
    if (!batch.length) return;
    skimmed = [];
    const chat = batch[0].chat;
    call("mark", chat, { ids: batch.map(({ item }) => item.id), read: true }).then(reply => {
      batch.forEach(({ item }) => { item.saving--; item.marked = reply.revision; });
    }, error => {
      batch.forEach(({ item }) => { item.saving--; item.read = false; if (item.paint) item.paint(); });
      failed(error);
    });
  }
  // J and K in the expanded list go from story to story.
  function stepList(by) {
    const now = view, { rows, at } = firstShown(now);
    if (!rows.length) return;
    const edge = now.scroll.getBoundingClientRect().top;
    const inside = rows[at] && rows[at].getBoundingClientRect().top < edge - 2;
    const next = rows[Math.max(0, by > 0 ? at + 1 : inside ? at : at - 1)];
    if (next) now.scroll.scrollTop += next.getBoundingClientRect().top - edge;
    else if (by > 0) now.scroll.scrollTop = now.scroll.scrollHeight;
  }
  function currentStory() {
    if (view.story || !readable(view)) return view.story;
    const { rows, at } = firstShown(view);
    // A last line still showing at the top is not the story being read.
    const top = view.scroll.getBoundingClientRect().top;
    const row = rows[at + 1] && rows[at].getBoundingClientRect().bottom < top + 60 ? rows[at + 1] : rows[at];
    return row ? view.stories.get(row) : null;
  }

  function render(jump) {
    const now = view;
    if (!now) return;
    if (asleep()) { now.dirty = true; return; }
    now.dirty = false;
    // Moved to another window: the place kept there counts, not this one.
    const back = now.resume;
    now.resume = null;
    if (back) { jump = true; if (!now.story && !now.showing) now.scrollTop = back.top; }
    closeHere();
    if (!jump) passed(now);
    const wasList = now.scroll && !now.showing, keep = wasList && !jump && !now.story ? anchor(now) : null;
    if (wasList && !jump) now.scrollTop = now.scroll.scrollTop;
    const focus = now.frame.getRootNode().activeElement;
    const typing = now.search && focus === now.search, caret = typing ? now.search.selectionStart : 0;
    const menu = now.menu, veil = now.picker && !now.showing && !now.story ? now.veil : null;
    if (!veil) now.picker = now.veil = null;
    now.search = now.markAll = null;
    if (now.seen) now.seen.disconnect();
    now.showing = now.story;
    now.frame.replaceChildren(header(), ...(now.story ? storyPage() : listPage()));
    now.frame.append(...[menu, veil].filter(Boolean));
    paintCounts();
    if (now.story) { if (back) now.scroll.scrollTop = back.top; now.scroll.focus({ preventScroll: true }); return; }
    now.scroll.scrollTop = now.scrollTop;
    restore(now, keep || back && back.keep);
    paintFresh(now);
    if (veil) { now.focused = true; nearEnd(); return; }
    if (typing && now.search) { now.search.focus(); now.search.setSelectionRange(caret, caret); }
    else if (focus || !now.focused) now.scroll.focus({ preventScroll: true });
    now.focused = true;
    nearEnd();
  }
  function awake() {
    if (view && !asleep()) { if (view.dirty) render(); clearCount(view.chat); }
    if (!doc.hidden && chats.size) paintRows();
  }
  doc.addEventListener("visibilitychange", awake);

  function setFilter(filter) {
    Object.assign(view, { filter, story: null, scrollTop: 0, items: [], more: false, fresh: new Set() });
    load(true);
    render(true);
  }
  function listPage() {
    const now = view, chat = chats.get(now.chat) || { layout: "magazine" };
    const layouts = [["titles", L("Só títulos", "Titles only")], ["magazine", L("Revista", "Magazine")], ["cards", L("Cartões", "Cards")], ["expanded", L("Notícias completas", "Expanded")]];
    now.markAll = button("act small", L("Marcar todas como lidas", "Mark all read"), markAll, icon("checks", 18), el("span", { text: L("Marcar todas como lidas", "Mark all read") }));
    const tools = el("div", { class: "right" }, iconButton("search", L("Buscar nas notícias", "Search stories"), () => { now.finding = !now.finding; now.typed = ""; if (!now.finding && now.query) { now.query = ""; setFilter(now.filter); } else render(); if (now.search) now.search.focus(); }),
      el("div", { class: "segs", role: "group", "aria-label": L("Visual", "Layout") }, ...layouts.map(([name, label]) => {
        const node = button("seg", label, () => { call("settings", now.chat, { layout: name }).then(() => { if (view === now) render(); }, failed); }, icon(name, 19));
        node.setAttribute("aria-pressed", String(chat.layout === name));
        return node;
      })), now.markAll);
    if (canSort(now)) {
      const upward = oldestFirst(now), label = upward ? L("Mais antigas primeiro", "Oldest first") : L("Mais recentes primeiro", "Newest first");
      const sort = button("act small bare fold", label + ". " + (upward ? L("Mostrar as mais recentes primeiro", "Show newest first") : L("Mostrar as mais antigas primeiro", "Show oldest first")), () => {
        // Another click can come before the first one is saved.
        if (now.sorting) return;
        now.sorting = true;
        call("settings", now.chat, { order: upward ? "newest" : "oldest" }).then(() => { if (view === now) setFilter(now.filter); }, failed).finally(() => { now.sorting = false; });
      }, icon(upward ? "oldest" : "newest", 18), el("span", { text: upward ? L("Mais antigas", "Oldest first") : L("Mais recentes", "Newest first") }));
      tools.prepend(sort);
    }
    const bar = el("div", { class: "bar" }, el("div", {}, ...FILTERS().map(([name, label]) => {
      const node = button("chip", "", () => setFilter(name), label);
      node.setAttribute("aria-pressed", String(now.filter === name));
      return node;
    }), tools, now.finding && findBox()));
    now.list = el("div", { class: "list " + chat.layout });
    now.shape = shape(now);
    now.cards = new WeakMap();
    fillList(now);
    now.scroll = el("div", { class: "scroll", tabindex: "-1", on: { scroll: () => { closeHere(); passed(now); paintFresh(now); nearEnd(); } } }, now.list);
    now.pill = button("fresh", "", () => showFresh(now), icon(oldestFirst(now) ? "newest" : "oldest", 16), el("span", { role: "status" }));
    now.pill.hidden = true;
    return [bar, el("div", { class: "over" }, now.pill), now.scroll];
  }
  // What the list page was drawn for, other than its stories.
  const shape = now => [now.filter, layoutOf(now), oldestFirst(now), now.finding, scrollReads(now)].join();
  const scrollReads = now => layoutOf(now) === "expanded" && !!(chats.get(now.chat) || {}).scroll_read;
  function fillList(now) {
    const layout = layoutOf(now), days = [];
    now.items.forEach(item => {
      const name = dayName(item.sent_at);
      if (!days.length || days[days.length - 1].name !== name) days.push({ name, nodes: [] });
      let node = now.cards.get(item);
      if (!node) { node = layout === "expanded" ? wholeStory(item) : card(item, layout); now.cards.set(item, node); now.stories.set(node, item); }
      days[days.length - 1].nodes.push(node);
    });
    const old = new Map([...now.list.children].filter(node => node.dataset.day).map(node => [node.dataset.day, node]));
    const parts = days.map(({ name, nodes }) => {
      const section = old.get(name) || el("section", { "data-day": name }, el("h2", { text: name }), el("div", { class: "day" }));
      arrange(section.lastChild, nodes);
      return section;
    });
    if (!now.items.length) parts.push(now.busy ? el("div", { class: "wait", text: L("Carregando…", "Loading…") }) : now.failed ? failure() : emptyState());
    now.tail = el("div", { class: "wait", text: L("Carregando…", "Loading…"), hidden: !(now.items.length && now.more) });
    parts.push(now.tail);
    // Room for the last story to be scrolled past like the others.
    if (scrollReads(now) && now.items.length && !now.more && now.filter !== "read") parts.push(el("div", { class: "end" }, el("b", { text: L("Isso é tudo", "That's everything") }), el("p", { text: L("Continue rolando para marcar as últimas como lidas.", "Keep scrolling to mark the last stories as read.") })));
    arrange(now.list, parts);
  }
  // Put these children in this order without moving those already in place.
  function arrange(parent, nodes) {
    const wanted = new Set(nodes);
    [...parent.childNodes].forEach(node => { if (!wanted.has(node)) node.remove(); });
    nodes.forEach((node, at) => { if (parent.childNodes[at] !== node) parent.insertBefore(node, parent.childNodes[at] || null); });
  }
  function nearEnd() {
    const now = view;
    if (now && !now.story && now.more && !now.busy && now.scroll.scrollHeight - now.scroll.scrollTop - now.scroll.clientHeight < 700) load(false);
  }
  function findBox() {
    const now = view;
    now.search = el("input", { type: "search", maxlength: 160, placeholder: L("Buscar nas notícias", "Search stories"), "aria-label": L("Buscar nas notícias", "Search stories"), on: {
      // A story can arrive and redraw this field between two letters.
      input: event => { now.typed = event.target.value; clearTimeout(now.typing); now.typing = setTimeout(() => { if (view !== now || !now.finding) return; now.query = now.typed.trim(); if (now.scroll) now.scroll.scrollTop = 0; load(true); }, 250); },
      keydown: event => { event.stopPropagation(); if (event.key === "Escape") { now.finding = false; now.typed = ""; if (now.query) { now.query = ""; setFilter(now.filter); } else render(); } } } });
    now.search.value = now.typed;
    return el("div", { class: "find" }, icon("search", 18), now.search);
  }
  function failure() {
    return el("div", { class: "empty" }, el("b", { text: L("Não foi possível carregar as notícias", "Could not load stories") }), el("p"), button("act", "", () => { load(true); render(); }, L("Tentar de novo", "Try again")));
  }
  function emptyState() {
    const now = view;
    const [title, detail] = now.query ? [L("Nada encontrado", "No matching stories"), L("Tente outra palavra.", "Try another word.")] : {
      saved: [L("Nada salvo ainda", "Nothing saved yet"), L("Salve uma notícia para encontrá-la aqui depois.", "Save a story to find it here later.")],
      read: [L("Nada lido ainda", "Nothing read yet"), L("As notícias que você abrir aparecem aqui.", "Stories you open will be listed here.")],
      unread: [L("Você está em dia", "You're all caught up"), L("As próximas notícias aparecem aqui quando chegarem.", "New stories will appear here as they arrive.")],
      all: [L("Nenhuma notícia ainda", "No stories yet"), L("As próximas notícias aparecem aqui quando chegarem.", "New stories will appear here as they arrive.")]
    }[now.filter];
    return el("div", { class: "empty" }, el("b", { text: title }), el("p", { text: detail }), now.filter !== "all" && !now.query && button("act", "", () => setFilter("all"), L("Mostrar todas", "Show all stories")));
  }

  // Buttons that every place showing a story shares.
  function marks(item, node) {
    const paint = () => {
      node.classList.toggle("read", item.read);
      saved.classList.toggle("on", item.saved);
      read.classList.toggle("on", item.read);
      [[saved, item.saved ? L("Remover das salvas", "Remove from saved") : L("Salvar para depois", "Save for later")], [read, item.read ? L("Marcar como não lida", "Mark as unread") : L("Marcar como lida", "Mark as read")]]
        .forEach(([target, label]) => { target.title = label; target.setAttribute("aria-label", label); });
    };
    const saved = iconButton("book", " ", () => setSaved(item, !item.saved));
    saved.classList.add("solid");
    const read = iconButton("check", " ", () => { setRead(item, !item.read); });
    item.paint = paint;
    paint();
    return { saved, read };
  }
  function card(item, layout) {
    const text = headline(item), picture = layout !== "titles" && hasPicture(item);
    const node = el("article", { class: "row" + (picture ? " haspic" : ""), "data-story": item.id });
    const { saved, read } = marks(item, node);
    if (layout === "titles" || layout === "magazine") node.addEventListener("contextmenu", event => hereMenu(event, item));
    const tools = el("div", { class: "tools" }, saved, iconButton("copy", L("Copiar mensagem", "Copy message"), () => copy(item)), iconButton("mail", L("Enviar por e-mail", "Share by email"), () => email(item)), iconButton("fwd", L("Encaminhar no WhatsApp", "Forward on WhatsApp"), () => forward(item)), read);
    const title = el("span", { class: "t", dir: "auto", text: text.title }), dot = el("span", { class: "dot", "aria-hidden": "true" });
    const open = () => openStory(item);
    if (layout === "titles") {
      node.append(button("open", "", open, dot, title), tools, el("span", { class: "when", text: clock(item.sent_at) }));
      return node;
    }
    const lead = strip(text.rest).replace(/\s+/g, " ").trim().slice(0, 600);
    const main = button("open", "", open, el("span", { class: "head" }, dot, title), lead && el("span", { class: "snip", dir: "auto", text: lead }));
    const foot = el("div", { class: "foot" }, el("span", { class: "when by", text: clock(item.sent_at) + (item.author ? " · " + item.author : "") }), tools);
    const image = picture && pictureBox(item);
    // A photo opens on its own. A video's picture leads to the story that plays it.
    if (image && item.kind !== "image") image.addEventListener("click", open);
    if (layout === "cards") node.append(...[image, main, foot].filter(Boolean));
    else node.append(...[el("div", { class: "main" }, main, foot), image].filter(Boolean));
    return node;
  }

  // A story in the expanded list, with nothing left to open.
  function wholeStory(item) {
    const text = headline(item), node = el("article", { class: "row", "data-story": item.id });
    const { saved, read } = marks(item, node);
    node.append(el("div", { class: "head" }, el("h3", { class: "t", dir: "auto", text: text.title }), el("span", { class: "dot", "aria-hidden": "true" })),
      el("div", { class: "foot" }, el("span", { class: "when by", text: clock(item.sent_at) + (item.author ? " · " + item.author : "") }),
        el("div", { class: "tools" }, listenButton(item, true), saved, iconButton("copy", L("Copiar mensagem", "Copy message"), () => copy(item)), iconButton("mail", L("Enviar por e-mail", "Share by email"), () => email(item)), iconButton("fwd", L("Encaminhar no WhatsApp", "Forward on WhatsApp"), () => forward(item)), read)));
    storyBody(item, text, node);
    return node;
  }

  function openStory(item) {
    if (!view.story && view.scroll) view.scrollTop = view.scroll.scrollTop;
    view.story = item;
    render();
    if (!item.read) setRead(item, true, true);
  }
  function closeStory() { view.story = null; render(); }
  function step(by) {
    const at = view.items.indexOf(view.story), next = view.items[at + by];
    if (next) openStory(next);
  }
  function paintStoryNav() {
    if (!view || !view.story || !view.nav) return;
    const at = view.items.indexOf(view.story);
    view.nav[0].disabled = at <= 0;
    view.nav[1].disabled = at < 0 || at >= view.items.length - 1;
    if (at >= view.items.length - 5 && view.more && !view.busy) load(false);
  }
  function storyPage() {
    const now = view, item = now.story, text = headline(item);
    const article = el("article", { class: "story" });
    // One line at any width: short words, and only the icons when it is narrow.
    const act = (name, word, label, run) => { const node = button("act", "", run, icon(name, 16), el("span", { text: word })); node.title = label; node.setAttribute("aria-label", label); return node; };
    const { saved, read } = marks(item, el("div"));
    now.nav = [iconButton("up", L("Notícia anterior (K)", "Previous story (K)"), () => step(-1)), iconButton("down", L("Próxima notícia (J)", "Next story (J)"), () => step(1))];
    const top = el("div", { class: "top" }, button("act bare", "", closeStory, icon("back", 20), L("Notícias", "Stories")), el("i"), saved, read, el("u"), ...now.nav);
    article.append(el("h2", { class: "t", dir: "auto", text: text.title }),
      el("div", { class: "meta by", text: dayName(item.sent_at) + L(" às ", " at ") + clock(item.sent_at) + (item.author ? " · " + item.author : "") }),
      el("div", { class: "acts" }, listenButton(item), act("copy", L("Copiar", "Copy"), L("Copiar mensagem", "Copy message"), () => copy(item)), act("mail", L("E-mail", "Email"), L("Enviar por e-mail", "Share by email"), () => email(item)),
        act("fwd", L("Encaminhar", "Forward"), L("Encaminhar no WhatsApp", "Forward on WhatsApp"), () => forward(item))));
    storyBody(item, text, article);
    now.scroll = el("div", { class: "scroll", tabindex: "-1" }, article);
    setTimeout(() => { if (view === now) paintStoryNav(); }, 0);
    return [top, now.scroll];
  }
  // The photo, text and link of a story, on its own page or in the list.
  function storyBody(item, text, article) {
    if (hasPicture(item)) { const box = pictureBox(item); if (item.kind !== "image") playable(box, item, "video"); article.append(box); }
    if (item.kind === "audio") { const box = el("div", { class: "pic sound" }, el("span", { class: "badge" }, icon("play", 20))); playable(box, item, "audio"); article.append(box); }
    if (text.rest) { const body = el("div", { class: "text" }); body.append(rich(text.rest)); article.append(body); }
    if (/^(?:poll|location|contact|document)$/.test(item.kind)) article.append(button("act", "", () => openNative(view.chat, item.id), icon("bubble", 18), L("Abrir na conversa", "Open in chat view")));
    if (item.link) {
      let site = item.link;
      try { site = new URL(item.link).hostname.replace(/^www\./, ""); } catch (_) {}
      article.append(button("linkcard", "", () => home().open(item.link, "_blank", "noopener"), el("b", { dir: "auto", text: item.link_title || L("Abrir o link", "Open the link") }), el("small", { text: site })));
    }
    article.addEventListener("click", event => {
      const link = event.target.closest && event.target.closest("a[href]");
      if (link) { event.preventDefault(); home().open(link.href, "_blank", "noopener"); }
    });
  }
  function playable(box, item, tag) {
    const play = el("button", { type: "button", class: "badge", "aria-label": L("Reproduzir", "Play") }, icon("play", 26));
    box.querySelector(".badge").replaceWith(play);
    play.addEventListener("click", async () => {
      play.disabled = true;
      try {
        const blob = await download(item);
        if (!box.isConnected) return;
        const url = URL.createObjectURL(blob);
        keepPicture("play " + item.id, url);
        // Made in the page that shows it: Safari's engine loads nothing for a hidden one.
        const player = paper().createElement(tag);
        player.controls = true;
        player.src = url;
        box.replaceChildren(player);
        if (tag === "video") poppable(box, player, blob);
        player.play().catch(() => {});
      } catch (_) { play.disabled = false; toast(L("Este arquivo não está mais disponível. Tente na conversa.", "This file is not available here. Try it in chat view.")); }
    });
  }

  /* The app's own pop-out window can go anywhere on any screen, and opens where
   * the last one was left. The engine's picture in picture snaps to a corner,
   * so its button in the video controls opens our window too. */
  function poppable(box, player, blob) {
    const state = () => ({ time: player.currentTime || 0, rate: player.playbackRate, volume: player.volume, muted: player.muted, paused: player.paused });
    const popOut = async now => {
      let opened = false;
      try { opened = !!root.__wrVideoPopoutPlay && await root.__wrVideoPopoutPlay(blob, now); } catch (_) {}
      log("video popout ok=" + opened);
      if (opened) player.pause();
      else toast(L("Não foi possível abrir a janela do vídeo.", "Could not open the video window."));
    };
    /* Safari's engine sends both events for one press. The first comes while
     * its window is still opening and can't be closed yet; by the second, this
     * player is already paused. */
    let popped = false;
    const leave = () => {
      const page = player.ownerDocument;
      if (page.pictureInPictureElement) page.exitPictureInPicture().catch(() => {});
      else if (player.webkitPresentationMode === "picture-in-picture") player.webkitSetPresentationMode("inline");
    };
    player.addEventListener("webkitpresentationmodechanged", () => {
      if (player.webkitPresentationMode !== "picture-in-picture") return;
      popped = true;
      popOut(state());
      setTimeout(leave, 1500);
    });
    player.addEventListener("enterpictureinpicture", () => {
      const now = state(), done = popped;
      popped = false;
      leave();
      if (!done) popOut(now);
    });
    box.append(button("pop", L("Abrir em outra janela", "Open in separate window"), () => popOut(state()), icon("pop", 18)));
  }

  // ---- Listening ---------------------------------------------------------

  /* The app turns a story into recordings a few sentences long, with a voice
   * of the system. The first starts playing at once. Whenever playback reaches
   * the end of what it has, it goes on with everything made since, so the
   * whole story can be rewound like one recording. */
  const SKIP = 15, SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5], AFTER_TITLE = 0.6, AFTER_STORY = 0.8;
  let ear = null;
  // Also those written without https, such as t.me/news. What stands before
  // one is matched too: WebKit before macOS 13.3 cannot look behind.
  const LINK_RE = new RegExp(URL_RE.source + "|(^|[^\\p{L}\\p{N}@.-])(?:[a-z0-9-]+\\.)+[a-z]{2,}/[^\\s<>\"]*", "giu");
  function unlinked(line) {
    const rest = line.replace(LINK_RE, (_, before) => (before || "") + " ");
    // "Read more:" has nothing to say without its link.
    return rest !== line && rest.length < 60 && /[:：]\s*$/.test(rest) ? "" : rest;
  }
  function spoken(item) {
    const lines = item.text ? emailText(item).split("\n") : [];
    if (item.link_title && headline(item).title === item.link_title) lines.unshift(item.link_title);
    return lines.map(line => unlinked(line).replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\u{1F3FB}-\u{1F3FF}\u200d\ufe0f\u20e3]/gu, " ").replace(/[*_~`|<>#^=•▪►▶➤■□●○◆━─═]+/g, " ").replace(/\s+/g, " ").trim())
      .filter(line => /[\p{L}\p{N}]/u.test(line))
      // A headline has no full stop, and would run into the text.
      .map(line => /[\p{L}\p{N})"'״”’»]$/u.test(line) ? line + "." : line).join("\n");
  }
  /* Whole sentences, the first few words soon and then larger parts. The
   * headline is a part of its own, for the pause after it. */
  function portions(whole) {
    const end = whole.indexOf("\n"), titled = end > 0 && end <= 300, text = titled ? whole.slice(end + 1) : whole, out = [];
    let part = "";
    (text.match(/[^]*?(?:[.!?…]+["'”’»)]*(?=\s|$)|[。！？]|\n|$)\s*/g) || []).forEach(sentence => {
      for (let rest = sentence; rest; ) {
        let piece = rest.slice(0, 1500);
        if (piece.length < rest.length) piece = piece.slice(0, piece.lastIndexOf(" ") + 1) || piece;
        rest = rest.slice(piece.length);
        if (part && part.length + piece.length > (out.length ? 700 : 260)) { out.push(part); part = ""; }
        part += piece;
      }
    });
    if (part.trim()) out.push(part);
    return { titled, parts: titled ? [whole.slice(0, end), ...out] : out };
  }
  const native = (command, args) => root.__TAURI__.core.invoke(command, args);
  const interrupt = event => { try { native("media_interruption_event", { event, id: "news" }).catch(() => {}); } catch (_) {} };

  function speechOf(item) {
    const { titled, parts } = portions(spoken(item)), sound = [];
    const speech = { id: item.id, info: null, made: 0, done: false, error: "", stopped: false, changed: () => {}, length: () => 0, total: () => 0, blob: null, first: null };
    let rate = 0, bytes = 0, letters = 0;
    const all = parts.join("").length;
    speech.length = () => rate ? bytes / 2 / rate : 0;
    speech.total = () => speech.done || !letters ? speech.length() : speech.length() * all / letters;
    speech.blob = () => {
      const head = new DataView(new ArrayBuffer(44)), word = (at, text) => [...text].forEach((letter, i) => head.setUint8(at + i, letter.charCodeAt(0)));
      word(0, "RIFF"); head.setUint32(4, 36 + bytes, true); word(8, "WAVEfmt "); head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, 1, true);
      head.setUint32(24, rate, true); head.setUint32(28, rate * 2, true); head.setUint16(32, 2, true); head.setUint16(34, 16, true); word(36, "data"); head.setUint32(40, bytes, true);
      return new Blob([head, ...sound], { type: "audio/wav" });
    };
    const take = file => {
      const data = new DataView(file.buffer);
      let at = 12;
      while (at + 8 <= file.length && String.fromCharCode(...file.subarray(at, at + 4)) !== "data") at += 8 + data.getUint32(at + 4, true) + data.getUint32(at + 4, true) % 2;
      if (at + 8 >= file.length || data.getUint16(22, true) !== 1 || data.getUint16(34, true) !== 16) throw new Error("sound");
      rate = data.getUint32(24, true);
      const samples = file.subarray(at + 8, at + 8 + Math.min(data.getUint32(at + 4, true), file.length - at - 8) & ~1);
      sound.push(samples);
      bytes += samples.length;
    };
    const quiet = seconds => { const samples = new Uint8Array(Math.round(rate * seconds) * 2); sound.push(samples); bytes += samples.length; };
    const work = async some => {
      try {
        if (!speech.info) speech.info = await native("news_listen", { text: spoken(item).slice(0, 4000), save: null });
        if (!speech.info.voice) throw new Error("voice");
        while (speech.made < parts.length && !speech.stopped && (!some || !speech.made)) {
          const text = parts[speech.made], file = await native("news_speak", { text, voice: speech.info.voice });
          if (speech.stopped) return;
          take(Uint8Array.from(root.atob(file), letter => letter.charCodeAt(0)));
          letters += text.length;
          speech.made++;
          speech.done = speech.made === parts.length;
          if (speech.done) quiet(AFTER_STORY); else if (titled && speech.made === 1) quiet(AFTER_TITLE);
          speech.changed();
        }
      } catch (error) {
        speech.error = String(error && error.message) === "voice" ? "voice" : "failed";
        speech.changed();
      }
    };
    // One at a time: the start of a story made ahead, then the rest of it.
    let last = Promise.resolve();
    speech.make = some => { last = last.then(() => speech.done || speech.error || speech.stopped ? null : work(some)); return last; };
    return speech;
  }

  function listenButton(item, small) {
    if (!spoken(item)) return null;
    const node = small ? iconButton("listen", " ", () => listenTo(item)) : button("act", "", () => listenTo(item), icon("listen", 16), el("span"));
    node.dataset.listen = item.id;
    paintListen(node);
    return node;
  }
  function paintListen(node) {
    const mine = ear && ear.item.id === node.dataset.listen, playing = mine && ear.wanted;
    const label = playing ? L("Pausar a leitura", "Pause reading") : mine ? L("Continuar a leitura", "Resume reading") : L("Ouvir a notícia", "Listen to story");
    const words = node.querySelector("span");
    if (words) words.textContent = playing ? L("Pausar", "Pause") : mine ? L("Continuar", "Resume") : L("Ouvir", "Listen");
    node.title = label;
    node.setAttribute("aria-label", label);
    node.querySelector("svg").replaceWith(icon(playing ? "pause" : "listen", words ? 16 : 20));
    node.classList.toggle("on", !!mine);
  }
  const time = seconds => { seconds = Math.max(0, Math.round(seconds)); const s = String(seconds % 60).padStart(2, "0"), m = Math.floor(seconds / 60); return m < 60 ? m + ":" + s : Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0") + ":" + s; };

  function listenTo(item) {
    if (ear && ear.item.id === item.id) { ear.toggle(); return; }
    if (!ear) openPlayer();
    ear.read(item);
  }
  function pauseListening() { if (ear) ear.pause(); }
  root.__wrNewsPause = pauseListening;
  root.__wrNewsListening = () => !!ear && ear.wanted;
  root.__wrNewsPrivacyChanged = () => { if (ear && ear.announce) ear.announce(); };
  root.addEventListener("pagehide", () => { if (ear) interrupt("end"); });
  function stopListening() {
    if (!ear) return;
    const old = ear;
    ear = null;
    old.close();
    if (view) view.frame.querySelectorAll("[data-listen]").forEach(paintListen);
  }

  function openPlayer() {
    // Not in the page: a list that is drawn again would stop it.
    const audio = doc.createElement("audio");
    const now = ear = { item: null, wanted: false };
    let speech = null, ahead = null, turn = 0, url = "", loaded = 0, waiting = false, ended = false, between = false, dragging = false, known = false, early = {}, prefs = { rate: 1, auto_next: false, voices: {} };

    const art = el("span", { class: "art", "aria-hidden": "true" }), track = button("track", "", () => { if (view && now.item) openStory(now.item); });
    track.dir = "auto";
    const auto = el("input", { type: "checkbox", on: { change: () => { prefer({ auto_next: auto.checked }); prepare(); } } });
    const speed = el("select", { "aria-label": L("Velocidade", "Speed"), title: L("Velocidade", "Speed"), on: { change: () => { prefer({ rate: Number(speed.value) }); audio.defaultPlaybackRate = audio.playbackRate = prefs.rate; place(); } } }, ...SPEEDS.map(value => el("option", { value, text: value.toLocaleString(lang()) + "×" })));
    const voice = el("select", { "aria-label": L("Voz", "Voice"), title: L("Voz", "Voice"), on: { change: () => {
      if (voice.value === "more") {
        voice.value = speech.info.voice;
        toast(L("Para vozes melhores, abra Ajustes do Sistema, Acessibilidade, Conteúdo Falado, e baixe uma voz Premium em Voz do Sistema. Ela aparece aqui depois.", "For better voices, open System Settings, Accessibility, Spoken Content, and download a Premium voice under System Voice. It then appears here."), null, 15000);
        return;
      }
      prefs.voices = Object.assign({}, prefs.voices, { [speech.info.lang]: voice.value });
      drop(ahead);
      ahead = null;
      // The story starts again in the new voice once that choice is saved.
      keep().then(() => { if (ear === now) now.read(now.item, true); });
    } } });
    const jump = (label, by, cls) => { const node = iconButton("turn", label, () => seek(audio.currentTime + by), 24); node.classList.add("jump"); if (cls) node.classList.add(cls); node.append(el("b", { text: String(SKIP), "aria-hidden": "true" })); return node; };
    const before = iconButton("before", L("Notícia anterior", "Previous story"), () => step(-1)), after = iconButton("after", L("Próxima notícia", "Next story"), () => step(1));
    const go = iconButton("play", " ", () => now.toggle());
    go.classList.add("go");
    const at = el("time"), full = el("time"), slide = el("input", { type: "range", min: 0, max: 1, step: "any", value: 0, "aria-label": L("Posição", "Position"), on: {
      input: () => { dragging = true; at.textContent = time(Number(slide.value)); },
      change: () => { dragging = false; seek(Number(slide.value)); } } });
    const shut = iconButton("close", L("Parar de ouvir", "Stop listening"), stopListening, 18), say = el("span", { class: "say", role: "status" });
    shut.classList.add("shut");
    now.bar = el("section", { class: "ear", "aria-label": L("Leitura em voz alta", "Reading aloud"), "data-theme": theme() }, el("div", { class: "deck" }, art, el("div", { class: "lines" },
      el("div", { class: "line top1" }, track, say, el("label", {}, auto, L("Seguir para a próxima", "Continue to next story")), speed, voice, shut),
      el("div", { class: "line" }, before, jump(L("Voltar 15 segundos", "Back 15 seconds"), -SKIP), go, jump(L("Avançar 15 segundos", "Forward 15 seconds"), SKIP, "on"), after, at, slide, full))));
    view.frame.after(now.bar);

    const keep = () => native("news_listen", { text: "", save: prefs }).catch(failed);
    // What is chosen before the saved choices are here is saved with them.
    const prefer = choice => { Object.assign(prefs, choice); if (known) keep(); else Object.assign(early, choice); };
    const drop = old => { if (old) { old.stopped = true; old.changed = () => {}; } };
    const media = root.navigator.mediaSession;
    const controls = { play: () => now.play(), pause: () => now.pause(), stop: stopListening, previoustrack: () => step(-1), nexttrack: () => step(1),
      seekbackward: ask => seek(audio.currentTime - (ask && ask.seekOffset || SKIP)), seekforward: ask => seek(audio.currentTime + (ask && ask.seekOffset || SKIP)), seekto: ask => seek(ask.seekTime) };
    const control = on => Object.entries(controls).forEach(([name, run]) => { try { media.setActionHandler(name, on ? run : null); } catch (_) { /* Not every engine has them all. */ } });

    function place() {
      const total = speech ? Math.max(speech.total(), audio.currentTime) : 0;
      if (!dragging) { slide.max = total || 1; slide.value = audio.currentTime; at.textContent = time(audio.currentTime); }
      full.textContent = time(total);
      try { if (total) media.setPositionState({ duration: total, position: Math.min(total, audio.currentTime), playbackRate: audio.playbackRate || 1 }); } catch (_) {}
    }
    function paint() {
      go.replaceChildren(icon(now.wanted ? "pause" : "play", 20));
      go.title = now.wanted ? L("Pausar", "Pause") : L("Reproduzir", "Play");
      go.setAttribute("aria-label", go.title);
      say.textContent = now.wanted && (waiting || !loaded) ? L("Preparando…", "Getting ready…") : "";
      try { media.playbackState = now.wanted ? "playing" : "paused"; } catch (_) {}
      if (view) view.frame.querySelectorAll("[data-listen]").forEach(paintListen);
      place();
    }
    function voices() {
      const { info } = speech, better = info.voices.length && info.voices[0].quality < 3 && onMac();
      // Later ones can be older than a change made here.
      if (!known) {
        prefs = Object.assign({}, info.prefs, early);
        known = true;
        if (Object.keys(early).length) keep();
      }
      auto.checked = prefs.auto_next;
      if (!SPEEDS.includes(prefs.rate)) prefs.rate = 1;
      speed.value = prefs.rate;
      audio.defaultPlaybackRate = audio.playbackRate = prefs.rate;
      const places = new Set(info.voices.map(one => one.lang));
      voice.replaceChildren(...info.voices.map(one => el("option", { value: one.id, text: one.name + (places.size > 1 ? " · " + one.lang : "") })), ...(better ? [el("option", { value: "more", text: L("Vozes melhores…", "Better voices…") })] : []));
      voice.value = info.voice;
    }
    // Play what there is by now, from this second on.
    function attach(from) {
      const old = url;
      waiting = false;
      loaded = speech.length();
      url = URL.createObjectURL(speech.blob());
      audio.src = url;
      if (from > 0) audio.addEventListener("loadedmetadata", () => { audio.currentTime = Math.min(from, loaded); place(); }, { once: true });
      if (old) URL.revokeObjectURL(old);
      if (now.wanted) start();
    }
    function start() { audio.play().catch(error => { if (ear === now && String(error && error.name) !== "AbortError") { now.wanted = false; paint(); } }); }
    function seek(to) {
      if (!speech || !loaded || !Number.isFinite(to)) return;
      to = Math.max(0, Math.min(speech.length(), to));
      // Already on the way to the next story.
      if (between && to > loaded - 0.05) { place(); return; }
      ended = between = false;
      if (to > loaded - 0.05 && speech.length() > loaded) { attach(to); paint(); return; }
      audio.currentTime = Math.min(to, loaded);
      // At the end of what there is, the next part starts the sound again.
      if (waiting && to > loaded - 0.05) { place(); return; }
      waiting = false;
      if (now.wanted && audio.paused) start();
      paint();
    }
    function heard() {
      if (ear !== now) return;
      if (speech.length() > loaded + 0.01) { attach(loaded); paint(); return; }
      if (speech.error) { now.pause(); toast(L("A leitura parou. Tente de novo.", "The reading stopped. Try again.")); return; }
      if (!speech.done) { waiting = true; paint(); return; }
      ended = true;
      if (prefs.auto_next) { step(1, true); return; }
      finish();
    }
    function finish() { ended = true; between = false; now.wanted = false; interrupt("end"); paint(); }

    // The start of the next story is made ahead, so it follows at once.
    function prepare() {
      if (!speech || !speech.done || !prefs.auto_next || ahead || !view) return;
      const next = neighbour(1);
      if (next) { ahead = speechOf(next); ahead.make(true); }
    }
    // The nearest story with something to read, also after the list changed.
    function neighbour(by) {
      const items = view.items, here = items.findIndex(item => item.id === now.item.id), way = oldestFirst(view) ? 1 : -1;
      const order = by > 0 ? items : items.slice().reverse();
      const rest = here >= 0 ? order.slice((by > 0 ? here : items.length - 1 - here) + 1) : order.filter(item => compare(item, now.item) * way * by > 0);
      return rest.find(item => spoken(item));
    }
    async function step(by, alone) {
      if (!view) return;
      const mine = ++turn, showing = view;
      between = !!alone;
      let next = neighbour(by);
      // Older stories are loaded a page at a time.
      for (let tries = 0; !next && by > 0 && showing.more && tries < 20; tries++) {
        if (showing.busy) await new Promise(done => setTimeout(done, 200)); else await load(false);
        if (ear !== now || mine !== turn || view !== showing) return;
        // Paused meanwhile: Play goes on from here. Or rewound, to hear more
        // of this story.
        if (alone && (!now.wanted || !between)) return;
        next = neighbour(by);
      }
      if (next) { now.read(next); return; }
      // This story can have ended while the next one was looked for.
      if (alone || ended && now.wanted) finish();
      if (!alone) toast(by > 0 ? L("Não há mais notícias", "No more stories") : L("Esta é a primeira notícia", "This is the first story"));
    }
    // The page follows the voice, unless the person is looking at another story.
    function follow(item) {
      const from = now.item;
      if (view.story) { if (from && view.story.id === from.id) { openStory(item); return; } }
      else if (readable(view)) {
        const row = [...view.scroll.querySelectorAll(".row")].find(node => node.dataset.story === item.id);
        if (from && row) {
          view.scroll.scrollTop += row.getBoundingClientRect().top - view.scroll.getBoundingClientRect().top;
          // The stories jumped over were not read.
          settle();
        }
      }
      if (!item.read) setRead(item, true, true);
    }
    async function describe(item, mine) {
      const title = headline(item).title, name = chatName(view.chat) || L("Notícias", "News");
      track.textContent = track.title = title;
      const show = (picture, square) => {
        art.replaceChildren(picture ? el("img", { src: picture, alt: "" }) : icon("news", 28));
        now.announce = () => announce(picture, square);
        now.announce();
      };
      // The system shows this outside the page, where nothing can blur it.
      const announce = (picture, square) => {
        const hidden = !!(root.__whatrustPrivacy && root.__whatrustPrivacy.masksNotifications());
        try { media.metadata = new root.MediaMetadata({ title: hidden ? L("Notícia", "News story") : title, artist: hidden ? "WhatRust" : name, album: L("Notícias", "News"), artwork: hidden ? [] : square ? [{ src: square, sizes: "512x512", type: "image/jpeg" }] : picture ? [{ src: picture }] : [] }); } catch (_) {}
      };
      control(true);
      show(view.picture, "");
      if (!hasPicture(item)) return;
      try {
        let picture = pictures.get(item.id) || "";
        if (!picture && item.kind === "image") picture = await photo(item).catch(() => "");
        if (!picture) picture = preview(await bounded(root.WPP.chat.getMessageById(item.id), 15000));
        if (!picture) return;
        // Media controls show a square, and may ask for it after ours is gone.
        const img = new Image();
        await new Promise((done, fail) => { img.onload = done; img.onerror = fail; img.src = picture; });
        const canvas = doc.createElement("canvas"), side = Math.min(img.naturalWidth, img.naturalHeight);
        canvas.width = canvas.height = 512;
        canvas.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 512, 512);
        const square = canvas.toDataURL("image/jpeg", 0.85);
        if (ear === now && mine === turn) show(square, square);
      } catch (_) { /* The chat's own picture stays. */ }
    }

    // What would talk over the story: a video on the page, a voice message, or
    // a video in its own window.
    function hush() {
      if (view) view.frame.querySelectorAll("video, audio").forEach(node => node.pause());
      if (root.__wrMediaInterruption) root.__wrMediaInterruption.pauseVoice();
      if (root.__wrVideoPopoutPause) root.__wrVideoPopoutPause();
    }

    now.read = (item, again) => {
      const mine = ++turn;
      drop(speech);
      audio.pause();
      loaded = 0;
      waiting = ended = between = dragging = false;
      if (!again) follow(item);
      hush();
      now.item = item;
      now.wanted = true;
      // Before the sound starts, so that what is paused can't be this.
      interrupt("begin");
      if (ahead && ahead.id === item.id) speech = ahead; else { drop(ahead); speech = speechOf(item); }
      ahead = null;
      const own = speech;
      describe(item, mine);
      own.changed = () => {
        if (ear !== now || speech !== own) return;
        if (own.error && !own.made) {
          log("listen ok=false reason=" + own.error);
          now.wanted = false;
          interrupt("end");
          paint();
          toast(own.error === "voice" ? L("Este computador não tem uma voz para o idioma desta notícia.", "This computer has no voice for this story's language.") : L("Não foi possível ler esta notícia em voz alta.", "Could not read this story aloud."));
          return;
        }
        if (!loaded && own.made) { voices(); attach(0); log("listen ok=true voice=" + (own.info.voices.find(one => one.id === own.info.voice) || {}).quality); }
        else if (waiting) { if (own.error) heard(); else attach(loaded); }
        paint();
        prepare();
      };
      if (own.made || own.error) own.changed();
      own.make();
      paint();
    };
    now.play = () => {
      if (!now.item || now.wanted) return;
      // After an error the story is made again from the start.
      if (!speech || speech.error) { now.read(now.item, true); return; }
      now.wanted = true;
      if (between) { step(1, true); paint(); return; }
      hush();
      interrupt("begin");
      control(true);
      if (ended) { ended = false; audio.currentTime = 0; }
      if (loaded && !waiting) start();
      paint();
    };
    now.pause = () => {
      if (!now.wanted) return;
      now.wanted = false;
      audio.pause();
      interrupt("pause");
      paint();
    };
    now.toggle = () => { if (now.wanted) now.pause(); else now.play(); };
    now.close = () => {
      turn++;
      drop(speech);
      drop(ahead);
      audio.pause();
      // Safari's engine lists a stopped player in the system's media controls,
      // under the site's address, unless it is muted. It has to live long enough
      // for the engine to notice.
      audio.muted = true;
      setTimeout(() => { audio.muted = true; }, 10000);
      audio.removeAttribute("src");
      audio.load();
      if (url) URL.revokeObjectURL(url);
      control(false);
      try { media.metadata = null; media.playbackState = "none"; } catch (_) {}
      interrupt("end");
      now.bar.remove();
    };
    audio.addEventListener("timeupdate", place);
    audio.addEventListener("ended", heard);
    // The system can pause it too, such as when headphones are unplugged.
    audio.addEventListener("pause", () => { if (ear === now && now.wanted && !audio.ended && loaded && !audio.seeking) setTimeout(() => { if (ear === now && now.wanted && audio.paused && !audio.ended && !waiting && loaded) now.pause(); }, 300); });
    audio.addEventListener("error", () => { if (ear === now && audio.getAttribute("src")) { log("listen player error"); now.pause(); } });
  }

  // ---- Actions -----------------------------------------------------------

  function saving(item, work) {
    item.saving = (item.saving || 0) + 1;
    return work.then(reply => { item.marked = reply.revision; return reply; }).finally(() => { item.saving--; });
  }
  function setRead(item, read, quiet) {
    const now = view, before = item.read;
    item.read = read;
    item.kept = !read;
    if (item.paint) item.paint();
    saving(item, call("mark", now.chat, { ids: [item.id], read })).then(() => { if (!quiet) toast(read ? L("Marcada como lida", "Marked as read") : L("Marcada como não lida", "Marked as unread")); },
      error => { item.read = before; if (item.paint) item.paint(); failed(error); });
  }
  function markAll() {
    const now = view, chat = now.chat;
    call("mark_all", chat).then(reply => {
      const ids = new Set(reply.changed);
      const paint = (read, at) => { now.items.forEach(item => { if (ids.has(item.id)) { item.read = read; item.marked = at; if (item.paint) item.paint(); } }); };
      paint(true, reply.revision);
      const n = ids.size;
      toast(n === 1 ? L("1 notícia marcada como lida", "1 story marked as read") : L(n + " notícias marcadas como lidas", n + " stories marked as read"), async () => {
        try {
          const all = [...ids];
          let last = 0;
          for (let i = 0; i < all.length; i += 1000) last = (await call("mark", chat, { ids: all.slice(i, i + 1000), read: false })).revision;
          paint(false, last);
          // The filter may have changed since, and left these stories out.
          await refreshOpen(chat);
        } catch (error) { failed(error); }
      });
    }, failed);
  }
  async function markMany(chat, items, read) {
    const before = items.map(item => ({ item, read: item.read, kept: item.kept }));
    items.forEach(item => { item.read = read; item.kept = false; item.saving = (item.saving || 0) + 1; if (item.paint) item.paint(); });
    let done = 0;
    try {
      while (done < items.length) {
        const part = items.slice(done, done + 1000), reply = await call("mark", chat, { ids: part.map(item => item.id), read });
        part.forEach(item => { item.marked = reply.revision; });
        done += part.length;
      }
    } catch (error) {
      before.slice(done).forEach(({ item, read, kept }) => { item.read = read; item.kept = kept; if (item.paint) item.paint(); });
      throw error;
    } finally { items.forEach(item => { item.saving--; }); }
  }
  /* Right-click in the lists that run from top to bottom: mark this story and
   * every one above it, in the order and filter on screen. */
  function hereMenu(event, item) {
    event.preventDefault();
    const now = view, chat = now.chat;
    if (now.menu) toggleMenu();
    closeHere();
    // Settled now, so a story that comes in above meanwhile stays unread.
    const items = now.items.slice(0, now.items.indexOf(item) + 1).filter(one => !one.read);
    const pick = button("", "", () => {
      closeHere();
      const left = items.filter(one => !one.read), n = left.length;
      markMany(chat, left, true).then(() => {
        toast(n === 1 ? L("1 notícia marcada como lida", "1 story marked as read") : L(n + " notícias marcadas como lidas", n + " stories marked as read"), () => {
          // The filter may have changed since, and left these stories out.
          markMany(chat, left, false).then(() => refreshOpen(chat)).catch(failed);
        });
      }, failed);
    }, icon("checks", 19), el("span", { text: L("Marcar todas como lidas até aqui", "Mark all as read until here") }));
    pick.disabled = !items.length;
    now.here = el("div", { class: "menu here", role: "menu" }, pick);
    pick.setAttribute("role", "menuitem");
    now.frame.append(now.here);
    const box = now.frame.getBoundingClientRect(), row = event.currentTarget.getBoundingClientRect();
    // The keyboard's menu key gives no place of its own.
    const x = event.clientX || row.left + 40, y = event.clientY || row.top + 20;
    now.here.style.left = Math.max(8, Math.min(x - box.left, box.width - now.here.offsetWidth - 8)) + "px";
    now.here.style.top = Math.max(8, Math.min(y - box.top, box.height - now.here.offsetHeight - 8)) + "px";
    pick.focus({ preventScroll: true });
  }
  function closeHere() {
    if (!view || !view.here) return;
    const focused = view.here.contains(view.host.shadowRoot.activeElement);
    view.here.remove();
    view.here = null;
    if (focused && view.scroll) view.scroll.focus({ preventScroll: true });
  }
  function awayFromHere(event) { if (view && view.here && !event.composedPath().includes(view.here)) closeHere(); }
  root.addEventListener("pointerdown", awayFromHere, true);
  root.addEventListener("blur", closeHere);

  /* Opening a news chat clears WhatsApp's own count at once, as opening any
   * chat does. The marks here are separate and stay. */
  const clearing = new Map();
  // A chat marked unread by hand has a count below zero.
  const hasCount = chat => !!Number(field(model(chat), "unreadCount"));
  function clearCount(chat) {
    if (clearing.has(chat)) return clearing.get(chat);
    const now = chats.get(chat), count = unreadCount(chat), at = epoch;
    if (!now || !now.clear_count || !hasCount(chat) || !ready()) return Promise.resolve();
    const work = (async () => {
      // WhatsApp knows of more unread than is saved here. Its count is the only
      // record of which ones, so bring them in before it goes.
      if (count > now.unread) await catchUp(chat, count);
      if (at !== epoch || !chats.has(chat)) return;
      let by = "command";
      try { await bounded(Promise.resolve(root.WPP.chat.markIsRead(chat)), 15000); } catch (_) {}
      const cleared = await waitFor(() => !hasCount(chat), 1500), own = !!(view && view.pop);
      // From its own window, only while nothing else is going on in this page.
      if (!cleared && at === epoch && isChannel(chat) && view && view.chat === chat && !(own && (activeChat() || doc.hasFocus()))) {
        // Otherwise let WhatsApp open it behind the reader, which clears it.
        // A channel has no message box there that could take what is typed.
        by = "opening";
        view.under = chat;
        listClick = null;
        nativeWanted = chat;
        if (await openInWhatsApp(chat)) await waitFor(() => !hasCount(chat), 4000);
        if (own) { if (view && view.pop && activeChat() === chat) putAway(view, true); }
        else if (view && view.chat === chat && !view.picker && !view.finding) view.scroll.focus({ preventScroll: true });
      }
      if (at === epoch) log("cleared count=" + !hasCount(chat) + " by=" + by + ", " + kindOf(chat));
    })().catch(() => {}).finally(() => { if (clearing.get(chat) === work) clearing.delete(chat); });
    clearing.set(chat, work);
    return work;
  }
  async function catchUp(chat, count) {
    const items = await collect(chat, count);
    if (!items || !chats.has(chat)) return;
    const incoming = items.filter(item => !item.id.startsWith("true_")).slice(0, count), last = incoming[incoming.length - 1];
    if (!last) return;
    const before = chats.get(chat).unread;
    for (let i = 0; i < items.length; i += 400) await call("ingest", chat, { items: plain(items.slice(i, i + 400)), unread_from: last.sent_at });
    if (chats.get(chat).unread > before) log("caught up stories=" + (chats.get(chat).unread - before) + ", " + kindOf(chat));
    await refreshOpen(chat);
  }

  // Saved stories are also starred in WhatsApp, so the phone has them. A star
  // WhatsApp refuses does not undo the save.
  const starring = new Map();
  function setSaved(item, saved) {
    const chat = view.chat;
    item.saved = saved;
    if (item.paint) item.paint();
    saving(item, call("save", chat, { id: item.id, saved })).then(() => {
      toast(saved ? L("Notícia salva", "Saved") : L("Removida das salvas", "Removed from saved"));
      const work = (starring.get(item.id) || Promise.resolve()).then(async () => {
        await bounded(root.WPP.chat.starMessage(item.id, saved), 15000);
        await new Promise(done => setTimeout(done, 1500));
        const message = await bounded(root.WPP.chat.getMessageById(item.id), 15000);
        const ok = !!field(message, "star") === saved;
        log("star " + (saved ? "added" : "removed") + " ok=" + ok + ", " + kindOf(chat));
        if (ok) await call("starred", chat, { id: item.id, starred: saved });
      }).catch(() => log("star failed, " + kindOf(chat))).finally(() => { if (starring.get(item.id) === work) starring.delete(item.id); });
      starring.set(item.id, work);
    }, error => { item.saved = !saved; if (item.paint) item.paint(); failed(error); });
  }

  async function writeClipboard(text) {
    try { await home().navigator.clipboard.writeText(text); return true; } catch (_) {}
    const box = el("textarea", { style: "position:fixed;opacity:0" });
    box.value = text;
    paper().body.append(box);
    box.select();
    let ok = false;
    try { ok = paper().execCommand("copy"); } catch (_) {}
    box.remove();
    return ok;
  }
  // The whole message as sent, or what stands for a photo without a caption.
  const fullText = item => item.text || item.link || KIND_NAMES()[item.kind];
  function copy(item) {
    writeClipboard(fullText(item)).then(ok => toast(ok ? L("Mensagem copiada", "Message copied") : L("Não foi possível copiar", "Could not copy the message")));
  }
  function mailto(item, limit) {
    const enc = value => encodeURIComponent(value.replace(/\r?\n/g, "\r\n"));
    const subject = enc(headline(item).title.slice(0, 160));
    let body = emailText(item);
    if (item.link && !WHATSAPP_LINK.test(item.link) && !body.includes(item.link) && !body.includes(item.link.replace(/\/$/, ""))) body += "\n\n" + item.link;
    let url = "mailto:?subject=" + subject + "&body=" + enc(body);
    if (url.length <= limit) return { url, cut: false };
    const chars = [...body];
    let low = 0, high = chars.length;
    while (low < high) { const middle = Math.ceil((low + high) / 2); if (enc(chars.slice(0, middle).join("") + "…").length + subject.length + 24 <= limit) low = middle; else high = middle - 1; }
    url = "mailto:?subject=" + subject + "&body=" + enc(chars.slice(0, low).join("") + "…");
    return { url, cut: true };
  }
  // Invites and chat links open nothing for someone outside the chat.
  const WHATSAPP_LINK = /(?:https?:\/\/)?(?:(?:chat|api|web|www)\.)?(?:whatsapp\.com|wa\.me)\/[^\s<>"]*/i;
  function emailText(item) {
    const all = new RegExp(WHATSAPP_LINK.source, "gi"), out = [];
    strip(fullText(item)).split("\n").forEach(line => {
      if (!WHATSAPP_LINK.test(line)) { out.push(line); return; }
      const rest = line.replace(all, "").replace(/\s+/g, " ").trim();
      // "Join our group: link" goes as a whole. A sentence keeps its words.
      if (rest.length > 60) { out.push(rest); return; }
      if (/[\p{L}\p{N}]/u.test(rest)) return;
      let last = out.length - 1;
      while (last > 0 && !out[last].trim()) last--;
      // The invitation can also stand on the line above its link.
      if (last > 0 && out[last].length <= 80 && /(?::|[^\p{L}\p{N}\s.!?…,;)"'״׳%])\s*$/u.test(out[last])) out.length = last;
    });
    return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  const onMac = () => /Mac/.test(root.navigator.platform || "");
  const MAX_MAIL_FILE = 25 * 1024 * 1024;
  const FILE_NAMES = () => ({ image: L("A foto", "The photo"), video: L("O vídeo", "The video"), gif: L("O GIF", "The GIF"), audio: L("O áudio", "The audio"), document: L("O documento", "The document") });
  const ENDINGS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "application/pdf": "pdf" };
  async function fileName(item, blob) {
    if (item.kind === "document") {
      try { const name = field(await bounded(root.WPP.chat.getMessageById(item.id), 15000), "filename"); if (typeof name === "string" && name.trim()) return name.trim().slice(-120); } catch (_) {}
    }
    const ending = ENDINGS[blob.type.split(";")[0].trim().toLowerCase()];
    return (headline(item).title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60).trim() || "story") + (ending ? "." + ending : "");
  }
  // The head's length, the head, then the file. See news_mail.rs.
  async function sendMail(head, blob) {
    const text = new TextEncoder().encode(JSON.stringify(head)), file = blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array(0);
    const bytes = new Uint8Array(4 + text.length + file.length);
    new DataView(bytes.buffer).setUint32(0, text.length, true);
    bytes.set(text, 4);
    bytes.set(file, 4 + text.length);
    return root.__TAURI__.core.invoke("news_email", bytes);
  }
  let mailing = false;
  async function emailFile(item) {
    if (mailing) return;
    mailing = true;
    const at = epoch, name = FILE_NAMES()[item.kind], url = mailto(item, 12000).url;
    let result = "failed";
    toast(L("Preparando o e-mail…", "Getting the email ready…"), null, 90000);
    try {
      const blob = await download(item);
      if (at !== epoch) return;
      if (!blob || !blob.size) throw new Error("empty");
      if (blob.size > MAX_MAIL_FILE) result = "large";
      else result = await sendMail({ subject: headline(item).title.slice(0, 160), body: emailText(item), name: await fileName(item, blob) }, blob);
    } catch (_) { /* The words can still go without it. */ }
    finally { mailing = false; }
    log("email file=" + result + ", " + item.kind + ", " + kindOf(chatOfMessage(item.id)));
    if (at !== epoch) return;
    if (result === "attached") { toast(name + L(" vai junto no rascunho", " is attached to the draft")); return; }
    toast(name + (result === "copied" ? L(" foi copiado. No e-mail, clique no texto e pressione ⌘V para anexar.", " is copied. In the email, click in the message and press ⌘V to add it.")
      : result === "large" ? L(" passa de 25 MB, o limite do e-mail. O rascunho tem só o texto.", " is over 25 MB, too big for email. The draft has only the text.")
        : L(" não está disponível. O rascunho tem só o texto.", " is not available. The draft has only the text.")), null, 30000);
    // Time to read that before the mail app comes to the front.
    await new Promise(done => setTimeout(done, 1500));
    if (at === epoch) sendMail({ subject: "", body: "", url }).catch(failed);
  }
  function email(item) {
    if (onMac() && FILE_NAMES()[item.kind]) { emailFile(item); return; }
    // Windows hands the address over on a command line of about 2,000 characters.
    const mail = mailto(item, root.__WHATRUST_WINDOWS__ ? 1900 : 12000);
    const open = () => home().open(mail.url, "_blank", "noopener");
    if (!mail.cut) { open(); toast(L("Abrindo um rascunho no seu e-mail", "Opening a draft in your mail app")); return; }
    // Both need the click that asked for them, so neither waits for the other.
    const copied = writeClipboard(emailText(item));
    open();
    copied.then(ok => { toast(ok ? L("A notícia é longa. O texto completo foi copiado para você colar no e-mail.", "This story is long. The full text was copied, so you can paste it into the email.") : L("A notícia é longa. O e-mail tem só o começo.", "This story is long. The email has only its beginning.")); });
  }

  function forward(item) {
    const now = view, picked = new Set();
    let all = [];
    try { all = root.WPP.whatsapp.ChatStore.getModelsArray(); } catch (_) {}
    const choices = all.map(raw => ({ id: chatId(raw), name: chatName("", raw), raw }))
      .filter(chat => /@(?:c\.us|lid|g\.us)$/.test(chat.id) && chat.name && chat.id !== now.chat && !field(chat.raw, "isReadOnly"));
    const names = el("div", { class: "names" }), note = el("p", { role: "status" });
    const close = () => { veil.remove(); if (view === now) { now.picker = now.veil = null; now.scroll.focus({ preventScroll: true }); } };
    const send = button("act small main", "", async () => {
      send.disabled = true;
      let sent = 0;
      for (const id of [...picked]) {
        try { await bounded(root.WPP.chat.forwardMessages(id, [item.id], { displayCaptionText: true }), 30000); sent++; picked.delete(id); } catch (_) {}
      }
      log("forwarded=" + sent + " failed=" + picked.size + ", " + kindOf(now.chat));
      if (picked.size) { note.textContent = L("Algumas conversas não receberam a mensagem.", "Some chats did not get the message."); draw(); return; }
      close();
      toast(L("Mensagem encaminhada", "Message forwarded"));
    }, L("Encaminhar", "Forward"));
    const search = el("input", { type: "search", placeholder: L("Buscar conversas", "Search chats"), "aria-label": L("Buscar conversas", "Search chats"), on: { input: () => draw() } });
    function draw() {
      const query = search.value.trim().toLowerCase();
      const shown = choices.filter(chat => picked.has(chat.id) || !query || chat.name.toLowerCase().includes(query)).slice(0, 60);
      names.replaceChildren(...shown.map(chat => {
        const box = el("input", { type: "checkbox", on: { change: () => {
          if (box.checked && picked.size >= 5) { box.checked = false; note.textContent = L("Até 5 conversas por vez.", "Up to 5 chats at a time."); return; }
          if (box.checked) picked.add(chat.id); else picked.delete(chat.id);
          note.textContent = "";
          send.disabled = !picked.size;
        } } });
        box.checked = picked.has(chat.id);
        return el("label", {}, box, el("span", { class: "by", dir: "auto", text: chat.name }));
      }));
      send.disabled = !picked.size;
    }
    const veil = el("div", { class: "veil", on: { click: event => { if (event.target === veil) close(); }, keydown: event => { event.stopPropagation(); if (event.key === "Escape") close(); } } },
      el("div", { class: "pick", role: "dialog", "aria-modal": "true", "aria-label": L("Encaminhar para", "Forward to") }, el("h3", { text: L("Encaminhar para", "Forward to") }), el("div", { class: "find" }, icon("search", 18), search), names,
        el("footer", {}, note, button("act small", "", close, L("Cancelar", "Cancel")), send)));
    draw();
    now.picker = close;
    now.veil = veil;
    now.frame.append(veil);
    search.focus();
  }

  // ---- Chat view ---------------------------------------------------------

  const waitFor = async (test, ms) => { for (let spent = 0; spent < ms; spent += 100) { if (test()) return true; await new Promise(done => setTimeout(done, 100)); } return test(); };
  // The way that opened the chat, or nothing.
  async function openInWhatsApp(chat, message) {
    const wpp = root.WPP, raw = model(chat), here = () => activeChat() === chat;
    const row = [...doc.querySelectorAll(ROW)].find(node => !node.closest("#main") && rowChat(node) === chat);
    const ways = [];
    if (message) ways.push(["message", () => wpp.chat.openChatAt(chat, message)]);
    ways.push(["chat", () => wpp.chat.openChatBottom(chat)], ["direct", () => wpp.whatsapp.Cmd.openChatBottom({ chat: raw })], ["row", () => pressRow(row)]);
    for (const [name, open] of ways) {
      try { await bounded(Promise.resolve(open()), 8000); } catch (_) { continue; }
      if (await waitFor(here, 1500)) return name;
    }
    return "";
  }
  async function openNative(chat, message) {
    const own = !!(view && view.pop);
    if (own) askWindow("chats").catch(() => {}); else closeReader();
    nativeWanted = chat;
    const by = await openInWhatsApp(chat, message);
    if (by) { log("chat view by=" + by + ", " + kindOf(chat)); showPill(chat); return; }
    log("chat view failed, " + kindOf(chat));
    nativeWanted = "";
    toast(L("Não foi possível abrir a conversa.", "Could not open the chat view."), null, 0, own);
    if (!own) openReader(chat);
  }
  function pressRow(row) {
    if (!row) throw new Error("no row");
    const target = titleOf(row).node, box = target.getBoundingClientRect();
    bypass = true;
    try {
      [["pointerdown", root.PointerEvent], ["mousedown", root.MouseEvent], ["pointerup", root.PointerEvent], ["mouseup", root.MouseEvent], ["click", root.MouseEvent]].forEach(([name, Type]) =>
        target.dispatchEvent(new Type(name, { bubbles: true, cancelable: true, composed: true, button: 0, detail: 1, clientX: box.left + 2, clientY: box.top + 2, view: root })));
    } finally { bypass = false; }
  }

  // The way back from the ordinary conversation.
  function showPill(chat) {
    const main = doc.getElementById("main"), top = main && main.querySelector("header");
    if (!main || doc.hidden) return;
    let pill = doc.getElementById(PILL_ID);
    if (!pill || pill.dataset.chat !== chat) {
      if (pill) pill.remove();
      pill = el("button", { id: PILL_ID, type: "button", "data-chat": chat, style: "position:fixed;z-index:101;display:flex;align-items:center;gap:8px;height:36px;padding:0 14px;border:0;border-radius:18px;background:#1daa61;color:#fff;font:500 14px -apple-system,'Segoe UI',Roboto,sans-serif;cursor:pointer;box-shadow:0 2px 10px #0005;transform:translateX(-50%)" },
        icon("news", 18), el("span", { text: L("Ler como notícias", "Read as news") }));
      pill.addEventListener("click", event => { event.stopPropagation(); openReader(chat); });
      doc.body.append(pill);
    }
    const box = main.getBoundingClientRect(), under = (top ? top.getBoundingClientRect().bottom : box.top + 60) + 10;
    pill.style.left = Math.round(box.left + box.width / 2) + "px";
    pill.style.top = Math.round(under) + "px";
  }
  function hidePill() { const pill = doc.getElementById(PILL_ID); if (pill) pill.remove(); }

  let toastTimer = 0, toasted = null;
  function hideToast() { clearTimeout(toastTimer); if (toasted) toasted.remove(); toasted = null; }
  // `here` is for what was asked for in this page, not in the reader's window.
  function toast(message, undo, ms, here) {
    hideToast();
    const page = here ? doc : paper(), box = view && page === paper() ? view.host.getBoundingClientRect() : { left: 0, width: root.innerWidth };
    const node = toasted = el("div", { id: "__whatrust_news_toast", role: "status", style: "position:fixed;z-index:100010;bottom:" + (24 + (ear ? ear.bar.offsetHeight : 0)) + "px;left:" + Math.round(box.left + box.width / 2) + "px;transform:translateX(-50%);display:flex;align-items:center;gap:12px;min-height:44px;max-width:min(520px,calc(100vw - 32px));box-sizing:border-box;padding:8px 16px;border-radius:10px;background:#233138;color:#fff;font:14px/1.4 -apple-system,'Segoe UI',Roboto,sans-serif;box-shadow:0 4px 18px #0005" }, el("span", { text: message }));
    if (undo) node.append(el("button", { type: "button", text: L("Desfazer", "Undo"), style: "border:0;background:none;color:#21c063;font:inherit;font-weight:700;cursor:pointer;padding:6px 8px", on: { click: () => { hideToast(); undo(); } } }));
    page.body.append(node);
    toastTimer = setTimeout(hideToast, ms || (undo ? 7000 : 3000));
  }

  function onKey(event) {
    if (photoView) {
      if (event.isComposing) return;
      // With Cmd or Ctrl only the zoom keys are taken, in place of the app's own.
      const held = event.metaKey || event.ctrlKey || event.altKey;
      if (held && (event.altKey || !/^[-+=0]$/.test(event.key))) return;
      if (photoView.key(event)) event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!view || view.host.hidden || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    if (view.picker || view.clip) return;
    const focus = paper().activeElement;
    if (focus && focus !== view.host && (focus.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(focus.tagName))) return;
    const inner = view.host.shadowRoot.activeElement;
    // Letters typed in a menu of the player choose from it.
    if (inner && (inner === view.search || inner.tagName === "SELECT")) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key, story = currentStory(), whole = readable(view);
    if (key === "Escape") { if (view.here) closeHere(); else if (view.menu) toggleMenu(); else if (view.story) closeStory(); else if (!view.pop) closeReader(); else return; }
    else if (whole && (key === "j" || key === "k")) stepList(key === "j" ? 1 : -1);
    else if (key === "j") { if (story) step(1); else if (view.items[0]) openStory(view.items[0]); }
    else if (key === "k" && story) step(-1);
    else if (key === "m" && story) setRead(story, !story.read);
    else if (key === "s" && story) setSaved(story, !story.saved);
    else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  root.addEventListener("keydown", event => { if (!view || !view.pop) onKey(event); }, true);

  const relang = root.__wrRelang;
  root.__wrRelang = function () {
    if (relang) relang.apply(this, arguments);
    hidePill();
    if (view) render();
    paintRows();
  };

  if (root.__WHATRUST_TEST) root.__wrNewsApi = { toItem, headline, parts, strip, mailto, tick, state: () => ({ chats, view }) };
})(window);
