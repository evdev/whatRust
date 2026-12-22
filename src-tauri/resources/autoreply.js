/* Stand-in replies for one 1:1 chat. Search stays in this page. Sending is
 * only done with text that Rust returned as a send. */
(function () {
  "use strict";
  var root = typeof window !== "undefined" ? window : globalThis;
  if (!root.__WHATRUST_TEST && (!root.location || root.location.origin !== "https://web.whatsapp.com")) return;

  var FRESH_MS = 180000;
  var ARM_SLACK_MS = 5000;
  var MAX_BATCH_MS = 30000;
  var HISTORY_CAP = 500;
  var HISTORY_CHAT_CAP = 8;

  function fold(value) {
    return String(value || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }

  function chatFromId(id) {
    var match = /^(?:true|false)_([^_]+@[^_]+)_/.exec(id || "");
    return match ? match[1] : "";
  }

  function normalizeChatId(value) {
    var raw = String(value || "").trim();
    if (!raw || raw.length > 180) return "";
    var compound = chatFromId(raw);
    if (compound) raw = compound;
    var at = raw.lastIndexOf("@");
    if (at <= 0 || at === raw.length - 1) return "";
    var local = raw.slice(0, at);
    var host = raw.slice(at + 1).toLowerCase();
    var colon = local.indexOf(":");
    if (colon > 0) local = local.slice(0, colon);
    if (!local || !host || /[\s_@]/.test(local) || /[\s_@:]/.test(host)) return "";
    if (host === "broadcast") return "";
    return local + "@" + host;
  }

  function isDirectId(id) {
    return /@(c\.us|lid|s\.whatsapp\.net)$/.test(normalizeChatId(id));
  }

  function widText(value) {
    if (!value) return "";
    if (typeof value === "string") return value;
    if (typeof value._serialized === "string") return value._serialized;
    if (typeof value.toString === "function") {
      try {
        var text = String(value.toString());
        if (text && text !== "[object Object]") return text;
      } catch (e) {}
    }
    return "";
  }

  function messageChatId(msg) {
    if (!msg || msg.isGroupMsg) return "";
    if (msg.chat && (msg.chat.isGroup || msg.chat.groupMetadata)) return "";
    var id = msg.id;
    var raw = "";
    if (typeof id === "string") raw = chatFromId(id);
    if (!raw && id) raw = widText(id.remote);
    if (!raw && msg.chat) raw = widText(msg.chat.id);
    if (/@g\.us|@broadcast|@newsletter/.test(String(raw))) return "";
    var direct = normalizeChatId(raw);
    if (isDirectId(direct)) return direct;
    var fallback = widText(id && id.fromMe ? msg.to : msg.from);
    if (/@g\.us|@broadcast|@newsletter/.test(String(fallback))) return "";
    direct = normalizeChatId(fallback);
    return isDirectId(direct) ? direct : "";
  }

  function sameMessage(a, b) {
    if (!a || !b) return false;
    if (a.id && a.id === b.id) return true;
    return !!(a.msg_token && a.msg_token === b.msg_token);
  }

  function isFresh(at, armed, now) {
    at = Number(at) || 0;
    armed = Number(armed) || 0;
    now = Number(now) || 0;
    return at + ARM_SLACK_MS >= armed && now - at <= FRESH_MS && now - at >= -15000;
  }

  function isStandinEcho(token, text, tokens, inflight, now) {
    now = now || Date.now();
    if (token && tokens && tokens.indexOf(token) !== -1) return true;
    if (!inflight || now > inflight.until) return false;
    if (token && inflight.token) return token === inflight.token;
    return fold(text) === fold(inflight.text);
  }

  function searchMessages(list, query, limit) {
    var parts = fold(query).split(/\s+/).filter(Boolean);
    var cap = Math.max(1, Math.min(10, Number(limit) || 5));
    var hits = [];
    if (!parts.length) return hits;
    for (var i = 0; i < list.length && hits.length < cap; i++) {
      var text = fold(list[i] && list[i].text);
      var matched = parts.every(function (part) { return text.indexOf(part) !== -1; });
      if (!matched) continue;
      var from = Math.max(0, i - 2);
      var to = Math.min(list.length, i + 3);
      var around = [];
      for (var n = from; n < to; n++) {
        around.push({
          id: list[n].id || "",
          from_me: !!list[n].from_me,
          text: String(list[n].text || "").slice(0, 500),
        });
      }
      hits.push({ id: list[i].id || "", around: around });
    }
    return hits;
  }

  function attrOf(el, name) {
    if (!el || typeof el.getAttribute !== "function") return "";
    return el.getAttribute(name) || "";
  }

  function listed(el, selector) {
    if (!el || typeof el.querySelectorAll !== "function") return [];
    return Array.prototype.slice.call(el.querySelectorAll(selector));
  }

  // Header buttons only. A video-call control is the anchor; the menu and the
  // voice call must not match, or the pill lands on top of them.
  function isVideoCallControl(el) {
    if (!el || typeof el.getAttribute !== "function") return false;
    var tag = String(el.tagName || "").toLowerCase();
    var itself = tag === "button" || attrOf(el, "role") === "button";
    if (!itself && listed(el, "button,[role=button]").length > 1) return false;
    var bits = [
      attrOf(el, "data-icon"),
      attrOf(el, "data-testid"),
      attrOf(el, "aria-label"),
      attrOf(el, "title"),
    ];
    listed(el, "[data-icon],[data-testid]").forEach(function (node) {
      bits.push(
        attrOf(node, "data-icon"),
        attrOf(node, "data-testid"),
        attrOf(node, "aria-label"),
        attrOf(node, "title")
      );
    });
    var text = fold(bits.join(" "));
    if (!/\S/.test(text)) return false;
    if (/video-note|status-video|gif/.test(text)) return false;
    if (/video-?call|videocam|video-refreshed|ic-video|wds-ic-video/.test(text)) return true;
    if (/video/.test(text) && /call|chamada|ligar|ligac|llamada/.test(text)) return true;
    if (/(^|[^a-z])video([^a-z]|$)/.test(text)) return true;
    return false;
  }

  function videoCallButton(doc) {
    var header = doc.querySelector("#main header");
    if (!header) return null;
    var buttons = listed(header, "button,[role=button]");
    for (var i = 0; i < buttons.length; i++) {
      var el = buttons[i];
      if (typeof el.closest === "function" && el.closest("[data-whatrust-standin]")) continue;
      if (isVideoCallControl(el)) return el;
    }
    return null;
  }

  function initialCannedText(chatText, defaultText) { return chatText || defaultText || ""; }

  function replySettingsChanged(row, selectedMode, text, hours) {
    var initialMode = row.reply_mode === "canned" ? (row.canned_text ? "custom" : "default") : "ai";
    if (selectedMode !== initialMode) return true;
    if (selectedMode === "custom" && text.trim() !== row.canned_text) return true;
    if (selectedMode === "ai") return false;
    var saved = row.canned_hours || null;
    return !!hours !== !!saved || (!!hours && (hours.start !== saved.start || hours.end !== saved.end));
  }

  function withinCannedHours(hours, date) {
    if (!hours) return true;
    function minute(value) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value || "")) return -1;
      return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    }
    var start = minute(hours.start), end = minute(hours.end);
    var now = date.getHours() * 60 + date.getMinutes();
    return start >= 0 && end >= 0 && (start < end ? now >= start && now < end : start > end && (now >= start || now < end));
  }

  function canSendForTurn(enabled, row, armedAt) {
    return !!enabled && !!row && row.status === "armed" && !!armedAt && row.armed_at_ms === armedAt;
  }

  function agentConsentText(backend, level, host) {
    if (root.__WR_LANG === "pt-BR") {
      var translated = "As mensagens desta conversa serão enviadas para " + backend + ". O nível de ferramentas selecionado (" + level + ") é uma instrução, não um limite imposto. O agente pode usar as ferramentas disponíveis, agir e guardar uma cópia. Configure as permissões no próprio agente.";
      return host ? translated + " Servidor do webhook: " + host + "." : translated;
    }
    var text = "Messages in this chat go to " + backend + ". The selected tool level (" + level + ") is an instruction, not an enforced limit. The agent may use its available tools, act, and keep a copy. Configure its permissions in the agent.";
    return host ? text + " Webhook host: " + host + "." : text;
  }

  if (root.__WHATRUST_TEST) {
    root.__whatrustAutoreplyApi = {
      normalizeChatId: normalizeChatId,
      isDirectId: isDirectId,
      isFresh: isFresh,
      canSendForTurn: canSendForTurn,
      agentConsentText: agentConsentText,
      withinCannedHours: withinCannedHours,
      initialCannedText: initialCannedText,
      replySettingsChanged: replySettingsChanged,
      isStandinEcho: isStandinEcho,
      searchMessages: searchMessages,
      messageChatId: messageChatId,
      sameMessage: sameMessage,
      mapMessage: mapMessage,
      isContent: isContent,
      historyLine: historyLine,
      messageToken: messageToken,
      fold: fold,
      isVideoCallControl: isVideoCallControl,
      videoCallButton: videoCallButton,
      blockedChat: blockedChat,
    };
    return;
  }

  var prefs = { canned_default: "", enabled: false, delay_secs: 10, voice: false, video: false, backend: "the API", backend_id: "api", agent: false, grok_host: "" };
  var chats = {};
  var privacyAck = false;
  var timers = {};
  var batchStart = {};
  var pending = {};
  var inflight = {};
  var busy = {};
  // A local outgoing message immediately blocks the chat, even while the
  // asynchronous pause command is still being persisted.
  var selfPausedAt = {};
  var history = {};
  var historyOrder = [];

  function touchHistory(chatId) {
    if (!chatId) return;
    var next = [];
    for (var i = 0; i < historyOrder.length; i++) {
      if (historyOrder[i] !== chatId && history[historyOrder[i]]) next.push(historyOrder[i]);
    }
    next.push(chatId);
    var protect = activeChat();
    var protectId = protect && protect.id;
    while (next.length > HISTORY_CHAT_CAP) {
      var index = -1;
      for (var n = 0; n < next.length; n++) {
        var candidate = next[n];
        if (candidate === protectId || busy[candidate] || inflight[candidate] || timers[candidate] || pending[candidate]) continue;
        index = n;
        break;
      }
      if (index < 0) break;
      var drop = next.splice(index, 1)[0];
      delete history[drop];
    }
    historyOrder = next;
  }
  var host = null;
  var shadow = null;
  var panelHost = null;
  var panelShadow = null;
  var bannerHost = null;
  var HOST_STYLE = "display:flex;align-items:center;flex:0 1 auto;min-width:0;margin-inline-end:6px";
  var open = false;
  var watching = null;
  var watched = new WeakSet();
  var watchEpoch = 0;
  var menuQuietUntil = 0;

  var mine = {};
  var mineAt = 0;
  var recentSends = {};
  var answered = {};
  var bannerTimer = null;
  var boundIdentity = "";
  var identityRequest = null;
  var storageCorrupt = false;
  var storageIdentity = null;

  function currentIdentity() {
    if (typeof root.__wrStandinAccountIdentity !== "function") return null;
    try { return root.__wrStandinAccountIdentity() || ""; } catch (_) { return ""; }
  }

  function identityReady() {
    var identity = currentIdentity();
    return identity === null || (!!identity && identity === boundIdentity);
  }

  function resetIdentityWork() {
    if (storageIdentity !== currentIdentity()) {
      storageCorrupt = false;
      storageIdentity = null;
    }
    Object.keys(timers).forEach(function (id) { clearTimeout(timers[id]); });
    timers = {};
    pending = {};
    batchStart = {};
    inflight = {};
    busy = {};
    selfPausedAt = {};
    recentSends = {};
    answered = {};
    history = {};
    historyOrder = [];
    mine = {};
    mineAt = 0;
    chats = {};
    privacyAck = false;
    prefs.enabled = false;
    caughtUp = false;
    stateLoaded = false;
  }

  function ensureIdentity() {
    var identity = currentIdentity();
    if (identity === null) return Promise.resolve(true);
    if (!identity) {
      if (boundIdentity) {
        boundIdentity = "";
        resetIdentityWork();
        if (!identityRequest) {
          identityRequest = invoke("autoreply_suspend").catch(function () {}).finally(function () { identityRequest = null; });
        }
      }
      return Promise.resolve(false);
    }
    if (identity === boundIdentity) return Promise.resolve(true);
    if (identityRequest) return identityRequest.then(ensureIdentity);
    boundIdentity = "";
    resetIdentityWork();
    var connection = root.WPP, model = connection && connection.conn;
    var verify = typeof root.__wrVerifyLegacyAccountIdentity === "function"
      ? Promise.resolve().then(function () { return root.__wrVerifyLegacyAccountIdentity(); })
      : Promise.resolve().then(function () { return typeof root.__wrLegacyAccountIdentity === "function" ? root.__wrLegacyAccountIdentity() : ""; });
    identityRequest = verify.then(function (legacyIdentity) {
      if (root.WPP !== connection || (connection && connection.conn) !== model || currentIdentity() !== identity) throw new Error("identity_changed");
      return invoke("autoreply_bind_identity", { identity: identity, legacyIdentity: legacyIdentity || null });
    }).then(function (snapshot) {
      if (currentIdentity() !== identity) return false;
      boundIdentity = identity;
      if (snapshot) applySnapshot(snapshot);
      return true;
    }).catch(function (error) {
      if (currentIdentity() === identity && root.WPP === connection) markStorageError(error);
      return false;
    }).finally(function () { identityRequest = null; });
    return identityRequest.then(function (ready) {
      return currentIdentity() !== identity ? ensureIdentity() : ready;
    });
  }

  if (typeof root.addEventListener === "function") root.addEventListener("whatrust-legacy-identity-verified", function () {
    if (!boundIdentity || boundIdentity !== currentIdentity()) return;
    boundIdentity = "";
    ensureIdentity();
  });

  function invoke(cmd, args) {
    var tauri = root.__TAURI__;
    if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return Promise.reject("no_tauri");
    if (cmd.indexOf("autoreply_") === 0 && cmd !== "autoreply_bind_identity" && cmd !== "autoreply_suspend" && !identityReady()) {
      return Promise.reject("identity_unavailable");
    }
    var identity = currentIdentity();
    if (["autoreply_state", "autoreply_set_chat", "autoreply_set_access", "autoreply_set_reply_mode", "autoreply_pause_self", "autoreply_get_chat_doc", "autoreply_save_chat_doc", "autoreply_reset_chat_doc", "autoreply_open_chat_doc"].indexOf(cmd) !== -1) {
      args = Object.assign({}, args || {}, { expected_identity: identity || "" });
    }
    return tauri.core.invoke(cmd, args === undefined ? {} : args).then(function (result) {
      if (identity !== currentIdentity()) throw new Error("identity_changed");
      return result;
    });
  }

  function rememberMine() {
    var conn = root.WPP && root.WPP.conn;
    if (!conn) return;
    if (mineAt && Date.now() - mineAt < 30000) return;
    var found = false;
    ["getMyUserId", "getMyUserLid", "getMyUserWid"].forEach(function (name) {
      if (typeof conn[name] !== "function") return;
      try {
        var id = normalizeChatId(widText(conn[name]()));
        if (id) {
          mine[id] = true;
          found = true;
        }
      } catch (e) {}
    });
    // Only hold the answer for a while once it is known; before WhatsApp is
    // ready there is nothing to cache, so try again on the next call.
    if (found) mineAt = Date.now();
  }

  function isMine(id) {
    rememberMine();
    return !!mine[normalizeChatId(id)];
  }

  // Some builds store these as booleans, others as methods. A method is
  // truthy by itself, which would hide Stand-in on every chat.
  function callFlag(obj, name) {
    if (!obj) return false;
    var value;
    try { value = obj[name]; } catch (e) { return false; }
    if (typeof value !== "function") return !!value;
    try { return !!value.call(obj); } catch (e) { return false; }
  }

  function blockedChat(chat) {
    if (!chat) return false;
    var id = normalizeChatId(widText(chat.id));
    var title = String(chat.formattedTitle || chat.name || "").trim();
    if (/^meta ai$/i.test(title)) return true;
    if (isDirectId(id)) return false;
    if (/@(g\.us|broadcast|newsletter)$/.test(id)) return true;
    if (callFlag(chat, "isGroup")) return true;
    var wid = chat.id;
    if (callFlag(wid, "isGroup") || callFlag(wid, "isPSA") || callFlag(wid, "isNewsletter") || callFlag(wid, "isBroadcast")) return true;
    var meta = chat.groupMetadata;
    return !!(meta && typeof meta !== "function");
  }

  // Every token sent this session: the saved list is only as new as the last
  // state load, and recentSends expires after a few seconds.
  var sentTokens = {};

  // Did the stand-in send this message? null while the saved list is unloaded.
  root.__wrStandinSent = function (chatId, token, text) {
    if (token && (sentTokens[token] || standinTokens()[token])) return true;
    var chat = normalizeChatId(chatId);
    var sending = Object.keys(inflight).some(function (id) {
      var flight = inflight[id];
      if (token && flight.token) return token === flight.token;
      var row = rowFor(chat);
      return (id === chat || (!!row && row === rowFor(id))) && isStandinEcho(token, text, [], flight, Date.now());
    });
    if (sending) return true;
    return stateLoaded || storageCorrupt ? false : null;
  };

  function rememberSend(chatId, text, token) {
    if (token) sentTokens[token] = true;
    var bag = recentSends[chatId] || (recentSends[chatId] = []);
    bag.push({ text: text, token: token || "", until: Date.now() + 20000 });
    if (bag.length > 8) bag.shift();
  }

  function isOurSend(chatId, token, text) {
    var stale = inflight[chatId];
    if (stale && Date.now() > stale.until) delete inflight[chatId];
    var record = rowFor(chatId) || {};
    // Prefer the reserved message token. Text is a fallback when WhatsApp
    // cannot provide an id before the send or the event has no token.
    if (isStandinEcho(token, text, record.tokens || [], inflight[chatId], Date.now())) {
      return true;
    }
    var now = Date.now();
    var bag = recentSends[chatId] || [];
    for (var i = 0; i < bag.length; i++) {
      if (now > bag[i].until) continue;
      if (token && bag[i].token && token === bag[i].token) return true;
    }
    return false;
  }

  // WhatsApp emits a message twice when its type settles, so one picture could
  // otherwise be answered twice once the first reply is already out. A queued
  // marker suppresses the duplicate event while the answer is being written; a
  // final marker, only after a real outcome, keeps the message closed.
  function rememberAnswered(chatId, msgs, ttlMs, final) {
    var bag = answered[chatId] || (answered[chatId] = []);
    var until = Date.now() + (ttlMs || 600000);
    (msgs || []).forEach(function (msg) {
      if (!msg || (!msg.id && !msg.msg_token)) return;
      bag.push({ id: msg.id || "", token: msg.msg_token || "", until: until, final: !!final });
    });
    if (bag.length > 60) bag.splice(0, bag.length - 60);
  }

  function forgetAnswered(chatId, msgs) {
    var bag = answered[chatId] || [];
    (msgs || []).forEach(function (msg) {
      if (!msg) return;
      for (var i = bag.length - 1; i >= 0; i--) {
        if (bag[i].final) continue;
        if ((msg.id && bag[i].id === msg.id) || (msg.msg_token && bag[i].token === msg.msg_token)) {
          bag.splice(i, 1);
        }
      }
    });
  }

  function alreadyAnswered(chatId, msg, finalOnly) {
    var saved = (rowFor(chatId) || {}).answered_tokens || [];
    if (msg.msg_token && saved.indexOf(msg.msg_token) !== -1) return true;
    var bag = answered[chatId] || [];
    var now = Date.now();
    for (var i = 0; i < bag.length; i++) {
      if (now > bag[i].until) continue;
      if (finalOnly && !bag[i].final) continue;
      if (bag[i].id && bag[i].id === msg.id) return true;
      if (bag[i].token && msg.msg_token && bag[i].token === msg.msg_token) return true;
    }
    return false;
  }

  function messageToken(value) {
    if (typeof value !== "string" || !value) return "";
    var legacy = /^(?:true|false)_([^_]+@[^_]+)_(.+)$/.exec(value);
    if (legacy) {
      var rest = legacy[2];
      var cut = rest.lastIndexOf("_");
      if (cut > 0 && /^[^_@]+@[^_]+$/.test(rest.slice(cut + 1))) return rest.slice(0, cut);
      return rest;
    }
    if (/^[0-9A-Za-z]{16,80}$/.test(value)) return value;
    return "";
  }

  function applySnapshot(snapshot) {
    if (!snapshot) return;
    var recovering = storageCorrupt;
    storageCorrupt = false;
    storageIdentity = null;
    prefs.enabled = !!snapshot.enabled;
    prefs.delay_secs = snapshot.delay_secs || prefs.delay_secs;
    prefs.voice = !!snapshot.voice;
    prefs.video = !!snapshot.video;
    prefs.backend = snapshot.backend || prefs.backend;
    prefs.backend_id = snapshot.backend_id || "api";
    if (typeof snapshot.canned_default === "string") prefs.canned_default = snapshot.canned_default;
    prefs.agent = !!snapshot.agent;
    prefs.grok_host = snapshot.grok_host || "";
    privacyAck = !!snapshot.privacy_ack;
    var next = {};
    (snapshot.chats || []).forEach(function (chat) {
      if (!chat || !chat.id) return;
      next[chat.id] = chat;
      (chat.aliases || []).forEach(function (alias) { next[alias] = chat; });
    });
    chats = next;
    if (recovering) {
      // A human reply may have arrived while the damaged file prevented its
      // pause from being saved. Keep the local block and persist it now.
      Object.keys(selfPausedAt).forEach(function (id) {
        var row = rowFor(id), marker = selfPausedAt[id];
        if (!row || !marker || marker.reason !== "human") return;
        if (marker.armedAt !== row.armed_at_ms) { delete selfPausedAt[id]; return; }
        if (row.status === "armed" || (row.status === "paused" && row.pause_reason === "delivery")) pauseForHuman(id);
      });
    }
    if (!prefs.enabled) {
      Object.keys(timers).forEach(function (id) { clearTimeout(timers[id]); });
      timers = {};
      pending = {};
      batchStart = {};
    }
    paint();
  }

  var stateLoaded = false;
  var caughtUp = false;

  function markStorageError(error) {
    if (String(error && error.message || error).indexOf("standin_storage_corrupt") === -1) return;
    storageCorrupt = true;
    storageIdentity = currentIdentity();
    Object.keys(timers).forEach(function (id) { clearTimeout(timers[id]); });
    timers = {};
    pending = {};
    batchStart = {};
    stateLoaded = false;
    caughtUp = false;
    paint(true);
  }

  function refresh() {
    var identity = currentIdentity(), connection = root.WPP;
    return ensureIdentity().then(function (ready) {
      if (!ready) return null;
      return invoke("autoreply_state");
    }).then(function (snapshot) {
      if (!snapshot || !identityReady()) return;
      var first = !stateLoaded;
      stateLoaded = true;
      applySnapshot(snapshot);
      if (first) {
        armWatch();
        catchUp();
      }
      return snapshot;
    }).catch(function (error) {
      if (currentIdentity() === identity && root.WPP === connection) markStorageError(error);
    });
  }

  root.__whatrustStandinPrefs = function (next) {
    if (!next) return;
    prefs.enabled = !!next.enabled;
    prefs.delay_secs = next.delay_secs || 10;
    prefs.voice = !!next.voice;
    prefs.video = !!next.video;
    prefs.backend = next.backend || prefs.backend;
    prefs.backend_id = next.backend_id || prefs.backend_id;
    if (typeof next.canned_default === "string") prefs.canned_default = next.canned_default;
    if (typeof next.agent === "boolean") prefs.agent = next.agent;
    if (typeof next.grok_host === "string") prefs.grok_host = next.grok_host;
    if (typeof next.privacy_ack === "boolean") privacyAck = next.privacy_ack;
    if (!prefs.enabled) {
      Object.keys(timers).forEach(function (id) { clearTimeout(timers[id]); });
      timers = {};
      pending = {};
      batchStart = {};
    }
    paint();
  };

  function headerTitle() {
    if (typeof document === "undefined" || !document.querySelector) return "";
    var header = document.querySelector("#main header");
    if (!header || !header.querySelector) return "";
    var title = header.querySelector("span[dir='auto'], span[title]");
    var text = title && (title.getAttribute("title") || title.textContent) || "";
    return String(text).replace(/\s+/g, " ").trim().slice(0, 160);
  }

  function firstDirectId(node) {
    if (!node || !node.querySelectorAll) return "";
    var rows = node.querySelectorAll("[data-id]");
    for (var i = 0; i < rows.length && i < 40; i++) {
      var id = normalizeChatId(rows[i].getAttribute("data-id"));
      if (isDirectId(id)) return id;
    }
    return "";
  }

  // The header is already on screen before WPP can name the chat. The second
  // account often hits that gap (its data store asks for the keychain first),
  // and Stand-in would otherwise stay missing beside the video call.
  function domDirectChat() {
    if (typeof document === "undefined" || !document.getElementById) return null;
    var id = firstDirectId(document.getElementById("main"));
    if (!id) {
      var side = document.getElementById("pane-side") || document.getElementById("side");
      var selected = side && side.querySelector ? side.querySelector('[aria-selected="true"]') : null;
      var node = selected;
      for (var n = 0; node && n < 6 && !id; n++) {
        var raw = normalizeChatId(node.getAttribute && node.getAttribute("data-id"));
        id = isDirectId(raw) ? raw : "";
        if (!id) id = firstDirectId(node);
        node = node.parentElement;
      }
    }
    if (!isDirectId(id) || isMine(id)) return null;
    var name = headerTitle() || id;
    if (/^meta ai$/i.test(name)) return null;
    return { id: id, name: name, chat: null };
  }

  function activeChat() {
    var wpp = root.WPP;
    if (wpp && wpp.chat && typeof wpp.chat.getActiveChat === "function") {
      try {
        var chat = wpp.chat.getActiveChat();
        if (chat && typeof chat.then !== "function") {
          var id = normalizeChatId(widText(chat.id));
          // An unreadable id still leaves the open chat in the header.
          // A parsed group or broadcast must not fall through to that.
          if (id && !isDirectId(id)) return null;
          if (isDirectId(id) && !blockedChat(chat) && !isMine(id)) {
            var name = chat.formattedTitle || chat.name || chat.contact && (chat.contact.pushname || chat.contact.name) || headerTitle() || id;
            return { id: id, name: String(name).slice(0, 160), chat: chat };
          }
          if (isDirectId(id)) return null;
        }
      } catch (e) {}
    }
    return domDirectChat();
  }

  function rowFor(id) {
    return chats[id] || null;
  }

  function statusOf(id) {
    var row = rowFor(id);
    if (row && row.status === "armed" && pausedBySelf(id)) return "paused";
    return row && row.status || "off";
  }

  function pausedBySelf(id) {
    var row = rowFor(id);
    return !!(row && selfPausedAt[row.id || id]);
  }

  function canSendNow(id, armedAt) {
    var row = rowFor(id);
    return !storageCorrupt && identityReady() && !pausedBySelf(id) && !!row && (row.reply_mode === "canned" || privacyAck) &&
      canSendForTurn(prefs.enabled, row, armedAt);
  }

  function ensureHost() {
    if (host) return;
    host = document.createElement("div");
    host.setAttribute("data-whatrust-standin", "1");
    shadow = host.attachShadow({ mode: "open" });
    var style = document.createElement("style");
    style.textContent = ":host{all:initial}button{font:13px/1.2 system-ui} .pill{border:0;border-radius:999px;padding:6px 10px;cursor:pointer;background:#1daa61;color:#042;white-space:nowrap}";
    shadow.appendChild(style);
    host.addEventListener("click", function (event) { event.stopPropagation(); });
  }

  function panelTheme() {
    var sample = document.querySelector("#main header") || document.body;
    var color = "";
    try { color = sample ? getComputedStyle(sample).backgroundColor || "" : ""; } catch (e) {}
    var rgb = String(color).match(/[\d.]+/g);
    if (!rgb || rgb.length < 3) {
      return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    var lum = 0.2126 * +rgb[0] + 0.7152 * +rgb[1] + 0.0722 * +rgb[2];
    return lum > 150 ? "light" : "dark";
  }

  function accessWord(value) {
    if (root.__WR_LANG === "pt-BR") {
      if (value === "read") return "Consultas";
      if (value === "full") return "Todas as ferramentas";
      return "Somente memória";
    }
    if (value === "read") return "Lookups";
    if (value === "full") return "Full tools";
    return "Memory only";
  }

  function ensurePanel() {
    if (panelHost) return;
    panelHost = document.createElement("div");
    panelHost.setAttribute("data-whatrust-standin-panel", "1");
    panelHost.style.cssText = "position:fixed;z-index:100003;display:none;box-sizing:border-box";
    panelShadow = panelHost.attachShadow({ mode: "open" });
    var style = document.createElement("style");
    style.textContent = [
      ":host{all:initial}",
      ".panel{--bg:#fff;--fg:#111b21;--muted:#667781;--line:rgba(17,27,33,.1);--field:#f3f5f6;--hover:rgba(17,27,33,.06);--accent:#0b8f5a;--on:#fff;--shadow:0 18px 48px rgba(17,27,33,.16);box-sizing:border-box;width:100%;max-height:min(520px,calc(100vh - 88px));overflow:auto;padding:16px;border:1px solid var(--line);border-radius:18px;background:var(--bg);color:var(--fg);box-shadow:var(--shadow);font:13px/1.45 ui-sans-serif,system-ui,sans-serif;color-scheme:light}",
      ".panel[data-theme=dark]{--bg:#1e2a30;--fg:#e9edef;--muted:#8b9da6;--line:rgba(255,255,255,.08);--field:#2a3942;--hover:rgba(255,255,255,.07);--accent:#1daa61;--on:#042;--shadow:0 18px 50px rgba(0,0,0,.46);color-scheme:dark}",
      "button,textarea{font:inherit;color:inherit}",
      ".head{display:flex;align-items:flex-start;gap:8px}",
      ".head-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
      ".canned-preview{white-space:pre-wrap;overflow-wrap:anywhere;padding:10px 12px;border-radius:10px;background:var(--field);margin-top:8px}",
      ".titles{min-width:0;flex:1}",
      ".title{font-size:15px;font-weight:600;letter-spacing:-.015em}",
      ".sub{display:flex;align-items:center;gap:6px;margin-top:3px;color:var(--muted);font-size:12px}",
      ".dot{width:7px;height:7px;border-radius:50%;background:var(--muted);flex:none}",
      ".dot[data-state=armed]{background:var(--accent)}",
      ".dot[data-state=paused]{background:#e3a008}",
      ".close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;margin-block-start:-4px;margin-inline-end:-4px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--muted);cursor:pointer}",
      ".close:hover{background:var(--hover);color:var(--fg)}",
      ".close:focus-visible,.btn:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:2px}",
      ".hint{margin-top:14px;padding:10px 12px;border-radius:12px;background:var(--field);color:var(--muted);font-size:12px}",
      ".row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:14px}",
      ".btn{border:0;border-radius:10px;padding:8px 12px;background:var(--field);color:var(--fg);font-weight:600;cursor:pointer}",
      ".btn:hover{background:var(--hover)}",
      ".btn.primary{background:var(--accent);color:var(--on)}",
      ".btn.primary:hover{filter:brightness(1.06)}",
      ".btn.ghost{background:transparent;color:var(--muted);font-weight:550}",
      ".btn.ghost:hover{background:var(--hover);color:var(--fg)}",
      ".btn:disabled{opacity:.4;cursor:default;filter:none}",
      ".field{display:block;margin-top:16px}",
      ".field span{display:block;margin-bottom:6px;color:var(--muted);font-size:12px;font-weight:600}",
      "textarea{width:100%;min-height:108px;resize:vertical;box-sizing:border-box;border:1px solid var(--line);border-radius:12px;padding:10px 12px;background:var(--field);color:var(--fg)}",
      "textarea::placeholder{color:var(--muted)}",
      ".foot{margin-top:10px}",
      ".foot .primary{margin-inline-end:auto}",
      ".confirm{margin-top:12px;padding:12px;border-radius:12px;background:var(--field)}",
      ".confirm p{margin:0;font-size:12.5px}",
      ".confirm .btn{margin-top:10px}",
      "select,input{display:block;width:100%;box-sizing:border-box;margin-top:6px;border:1px solid var(--line);border-radius:10px;padding:8px 10px;background:var(--field);color:var(--fg)}",
      "[hidden]{display:none!important}.hours-check{display:flex;align-items:center;gap:8px;margin-top:10px}.hours-check input{width:auto;margin:0}.hours-times{display:flex;gap:10px}.hours-times label{flex:1;min-width:0}.hours-times span{margin-top:8px}"
    ].join("");
    panelShadow.appendChild(style);
    panelHost.addEventListener("mousedown", function (event) { event.stopPropagation(); });
    panelHost.addEventListener("click", function (event) { event.stopPropagation(); });
    document.documentElement.appendChild(panelHost);
    if (!ensurePanel.bound) {
      ensurePanel.bound = true;
      document.addEventListener("mousedown", function (event) {
        if (!open || !panelHost || panelHost.style.display === "none") return;
        var target = event.target;
        if (target && host && (target === host || (host.contains && host.contains(target)))) return;
        if (target && (target === panelHost || (panelHost.contains && panelHost.contains(target)))) return;
        open = false;
        paint(true);
      }, true);
      window.addEventListener("keydown", function (event) {
        if (!open || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        open = false;
        paint(true);
      }, true);
    }
  }

  function hideStandin() {
    if (host && host.parentNode) host.remove();
    if (panelHost) panelHost.style.display = "none";
  }

  // Sit in the header's own row, immediately before the video call, so the
  // name and the menu keep their space. A fixed corner would cover the menu.
  function headerSlot(button) {
    var point = button;
    var el = button;
    while (el && el.parentElement) {
      var parent = el.parentElement;
      if (parent === document.body || parent === document.documentElement) break;
      var style;
      try { style = getComputedStyle(parent); } catch (e) { break; }
      var row = style.display === "flex" || style.display === "inline-flex";
      var dir = style.flexDirection || "row";
      if (row && dir.indexOf("column") !== 0) {
        var controls = 0;
        for (var i = 0; i < parent.children.length; i++) {
          var child = parent.children[i];
          if (child === host) continue;
          if (child.matches && child.matches("button,[role=button]")) controls++;
          else if (child.querySelector && child.querySelector("button,[role=button],[data-icon]")) controls++;
        }
        if (controls >= 2) return el;
      }
      if (String(parent.tagName || "").toLowerCase() === "header") break;
      el = parent;
    }
    return point;
  }

  function rightClusterButton(doc) {
    var header = doc.querySelector("#main header");
    if (!header || typeof header.getBoundingClientRect !== "function") return null;
    var box = header.getBoundingClientRect();
    if (box.width < 160) return null;
    var buttons = listed(header, "button,[role=button]");
    var best = null;
    var bestLeft = Infinity;
    var limit = box.left + box.width * 0.55;
    for (var i = 0; i < buttons.length; i++) {
      var el = buttons[i];
      if (typeof el.closest === "function" && el.closest("[data-whatrust-standin]")) continue;
      if (typeof el.getBoundingClientRect !== "function") continue;
      var rect = el.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 20 || rect.width > 64 || rect.height > 64) continue;
      if (rect.left < limit) continue;
      if (rect.left < bestLeft) {
        best = el;
        bestLeft = rect.left;
      }
    }
    return best;
  }

  function placeHost() {
    // Once the pill is in the header, leave it there. Moving or removing it
    // while a message menu is opening rewrites the header and that menu closes.
    var headerNow = document.querySelector("#main header");
    if (host && headerNow && headerNow.contains && headerNow.contains(host)) return true;
    var slot = videoCallButton(document) || rightClusterButton(document);
    if (!slot || !slot.parentNode) return false;
    var header = document.querySelector("#main header");
    if (!header || (header.contains && !header.contains(slot))) return false;
    var anchor = headerSlot(slot);
    if (!anchor || !anchor.parentNode || (anchor.contains && anchor.contains(host))) return false;
    if (host.parentNode !== anchor.parentNode || host.nextElementSibling !== anchor) {
      anchor.parentNode.insertBefore(host, anchor);
    }
    if (host.getAttribute("style") !== HOST_STYLE) host.setAttribute("style", HOST_STYLE);
    return true;
  }

  function syncPanel() {
    if (!open || !panelHost || !shadow) return;
    var pill = shadow.querySelector(".pill");
    if (!pill || !pill.getBoundingClientRect) return;
    var rect = pill.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    var width = Math.min(360, Math.max(240, window.innerWidth - 16));
    var right = window.innerWidth - rect.right;
    if (right < 8) right = 8;
    if (right + width > window.innerWidth - 8) right = Math.max(8, window.innerWidth - 8 - width);
    panelHost.style.display = "block";
    panelHost.style.top = Math.round(rect.bottom + 8) + "px";
    panelHost.style.right = Math.round(right) + "px";
    panelHost.style.width = Math.round(width) + "px";
    panelHost.style.left = "auto";
  }

  function pageBlocked() {
    return (typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy()) || Date.now() < menuQuietUntil;
  }

  // A click inside the pill retargets to the host at the document, so a
  // listener has to walk the composed path to see that it was ours.
  function ownStandinEvent(event) {
    var path = event && typeof event.composedPath === "function" ? event.composedPath() : [];
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (!node || typeof node.getAttribute !== "function") continue;
      if (node.getAttribute("data-whatrust-standin") || node.getAttribute("data-whatrust-standin-panel")) return true;
    }
    return false;
  }

  function paint(immediate) {
    if (!identityReady() && !storageCorrupt) { hideStandin(); return; }
    // This only draws the pill and panel. The next tick after the page is
    // shown catches up; replies do not depend on it.
    if (document.hidden && !immediate) return;
    if (!open) {
      var stale = panelShadow && panelShadow.querySelector(".panel");
      if (stale) stale.remove();
      if (panelHost) panelHost.style.display = "none";
    }
    var blocked = pageBlocked();
    // Once the pill is in the header, leave it while a WhatsApp menu is open.
    // Rewriting the header closes that menu. A hold must not be what keeps
    // the pill from appearing in the first place. Opening this panel is
    // itself a click, so that click does not wait.
    if (blocked && !immediate && host && host.parentNode) return;
    var current = activeChat();
    if (!current) {
      if (!blocked) hideStandin();
      return;
    }
    ensureHost();
    if (blocked) {
      if (!host || !host.parentNode) return;
    } else if (!placeHost()) {
      hideStandin();
      return;
    }
    var status = statusOf(current.id);
    var chatRow = rowFor(current.id) || {};
    var access = chatRow.access || "memory";
    var replyMode = chatRow.reply_mode || "ai";
    var needsConsent = prefs.enabled && status === "armed" && replyMode !== "canned" && !privacyAck;
    var shown = (storageCorrupt ? "error:" : "") + (prefs.enabled ? "on:" : "off:") + status + ":" + (chatRow.pause_reason || "") + ":" + needsConsent + ":" + (prefs.agent ? access : "") + ":" + (prefs.backend_id || "") + ":" + replyMode + ":" + (chatRow.canned_text || "") + ":" + JSON.stringify(chatRow.canned_hours || null);
    var label = storageCorrupt ? "Stand-in: Error" : needsConsent ? "Stand-in: Confirm" : prefs.enabled && status === "armed"
      ? "Stand-in: On"
      : prefs.enabled && status === "paused"
        ? "Stand-in: Paused"
        : "Stand-in: Off";
    var existing = shadow.querySelector(".pill");
    if (!existing) {
      existing = document.createElement("button");
      existing.className = "pill";
      existing.type = "button";
      existing.addEventListener("click", function () { open = !open; paint(true); });
      shadow.appendChild(existing);
    }
    if (existing.textContent !== label) existing.textContent = label;
    var panel = panelShadow && panelShadow.querySelector(".panel");
    if (!open) {
      if (panel) panel.remove();
      if (panelHost) panelHost.style.display = "none";
      if (!blocked && !immediate) setTimeout(markStandin, 0);
      return;
    }
    ensurePanel();
    panel = panelShadow.querySelector(".panel");
    syncPanel();
    if (!panel) {
      panel = document.createElement("div");
      panel.className = "panel";
      panelShadow.appendChild(panel);
    }
    panel.dataset.theme = panelTheme();
    // After the panel is in the document. The scan walks every message, so a
    // click does not run it; the next refresh does, once the window is up.
    if (!blocked && !immediate) setTimeout(markStandin, 0);
    if (panel.dataset.chat === current.id && panel.dataset.status === shown) {
      var preview = panel.querySelector(".canned-preview");
      if (preview) preview.textContent = prefs.canned_default;
      return;
    }
    panel.dataset.chat = current.id;
    panel.dataset.status = shown;
    panel.innerHTML = "";
    var head = document.createElement("div");
    head.className = "head";
    var titles = document.createElement("div");
    titles.className = "titles";
    var title = document.createElement("div");
    title.className = "title";
    title.textContent = "Stand-in";
    var sub = document.createElement("div");
    sub.className = "sub";
    var dot = document.createElement("i");
    dot.className = "dot";
    dot.setAttribute("data-state", status === "armed" || status === "paused" ? status : "off");
    var subText = document.createElement("span");
    subText.textContent = storageCorrupt
      ? (root.__WR_LANG === "pt-BR" ? "Não foi possível ler os dados do assistente." : "Could not read stand-in data.")
      : !prefs.enabled
      ? "Off in Settings"
      : needsConsent
        ? (root.__WR_LANG === "pt-BR" ? "Confirme o serviço selecionado para continuar" : "Confirm the selected backend to continue")
      : status === "paused" && chatRow.pause_reason === "delivery"
        ? (root.__WR_LANG === "pt-BR" ? "Não foi possível confirmar o envio. Confira a conversa antes de retomar." : "Delivery could not be confirmed. Check this chat before resuming.")
      : status === "paused" && chatRow.pause_reason === "identity"
        ? (root.__WR_LANG === "pt-BR" ? "Revise as instruções desta conversa antes de retomar nesta conta" : "Review this chat's instructions before resuming for this login")
      : status === "armed"
        ? "Replying in this chat"
        : status === "paused"
          ? "Paused in this chat"
          : "Off for this chat";
    sub.appendChild(dot);
    sub.appendChild(subText);
    titles.appendChild(title);
    titles.appendChild(sub);
    var close = document.createElement("button");
    close.type = "button";
    close.className = "close";
    close.setAttribute("aria-label", "Close");
    close.title = "Close";
    close.appendChild(closeGlyph());
    close.addEventListener("click", function () { open = false; paint(true); });
    head.appendChild(titles);
    if (storageCorrupt) {
      head.appendChild(close);
      panel.appendChild(head);
      var storageHint = document.createElement("div");
      storageHint.className = "hint";
      storageHint.textContent = root.__WR_LANG === "pt-BR" ? "Os arquivos foram preservados. Corrija os dados antes de retomar." : "The files were preserved. Repair the data before resuming.";
      panel.appendChild(storageHint);
      return;
    }
    var headActions = document.createElement("div");
    headActions.className = "head-actions";
    function button(text, kind, fn) {
      var el = document.createElement("button");
      el.type = "button";
      el.className = "btn" + (kind ? " " + kind : "");
      el.textContent = text;
      el.addEventListener("click", fn);
      headActions.appendChild(el);
    }
    if (status === "armed") {
      if (needsConsent) button("Review and continue", "primary", function () { confirmArm(current, "resume"); });
      button("Pause", "", function () { setChat(current, "pause", false); });
    } else if (status === "paused") {
      button("Resume", "primary", function () { confirmArm(current, "resume"); });
      button("Turn off", "ghost", function () { setChat(current, "off", false); });
    } else {
      button("Turn on", "primary", function () { confirmArm(current); });
    }
    head.appendChild(headActions);
    head.appendChild(close);
    panel.appendChild(head);
    if (!prefs.enabled) {
      var hint = document.createElement("div");
      hint.className = "hint";
      hint.textContent = "Turn on Allow stand-in in Settings before it can reply.";
      panel.appendChild(hint);
    }
    var modeField = document.createElement("div");
    modeField.className = "field";
    var modeLabel = document.createElement("span"); modeLabel.textContent = "Reply type";
    var modeSelect = document.createElement("select"); modeSelect.setAttribute("aria-label", "Reply type");
    [["ai", "AI reply"], ["default", "Default canned reply"], ["custom", "Custom canned reply"]].forEach(function (pair) {
      var opt = document.createElement("option"); opt.value = pair[0]; opt.textContent = pair[1]; modeSelect.appendChild(opt);
    });
    modeSelect.value = replyMode === "canned" ? (chatRow.canned_text ? "custom" : "default") : "ai";
    var cannedArea = document.createElement("textarea"); cannedArea.setAttribute("aria-label", "Custom canned reply");
    cannedArea.maxLength = 10000; cannedArea.placeholder = "Write a reply for this chat"; cannedArea.value = initialCannedText(chatRow.canned_text, prefs.canned_default);
    var cannedPreview = document.createElement("div"); cannedPreview.className = "canned-preview";
    cannedPreview.setAttribute("aria-label", "Default canned reply"); cannedPreview.textContent = prefs.canned_default;
    cannedArea.hidden = modeSelect.value !== "custom";
    var hoursBox = document.createElement("div");
    var hoursLabel = document.createElement("label"); hoursLabel.className = "hours-check";
    var hoursCheck = document.createElement("input"); hoursCheck.type = "checkbox"; hoursCheck.checked = !!chatRow.canned_hours;
    var hoursTitle = document.createElement("span"); hoursTitle.textContent = "Only send canned replies during these hours";
    hoursLabel.appendChild(hoursCheck); hoursLabel.appendChild(hoursTitle); hoursBox.appendChild(hoursLabel);
    var hoursTimes = document.createElement("div"); hoursTimes.className = "hours-times";
    function timeField(label, value) {
      var wrap = document.createElement("label"), title = document.createElement("span"), input = document.createElement("input");
      title.textContent = label; input.type = "time"; input.value = value; input.setAttribute("aria-label", label);
      wrap.appendChild(title); wrap.appendChild(input); hoursTimes.appendChild(wrap); return input;
    }
    var hoursStart = timeField("From", chatRow.canned_hours ? chatRow.canned_hours.start : "09:00");
    var hoursEnd = timeField("Until", chatRow.canned_hours ? chatRow.canned_hours.end : "17:00");
    hoursBox.appendChild(hoursTimes);
    var hoursHint = document.createElement("span"); hoursHint.textContent = "Every day, in this computer’s local time. The end time is excluded."; hoursBox.appendChild(hoursHint);
    function showHours() {
      hoursBox.hidden = modeSelect.value === "ai"; hoursTimes.hidden = !hoursCheck.checked; hoursHint.hidden = !hoursCheck.checked;
      cannedArea.hidden = modeSelect.value !== "custom"; cannedPreview.hidden = modeSelect.value !== "default";
      if (field && actions) { field.hidden = modeSelect.value !== "ai"; actions.hidden = modeSelect.value !== "ai"; if (modeSelect.value === "ai") loadInstructions(); }
    }
    var customEdited = false;
    modeSelect.addEventListener("change", function () {
      if (modeSelect.value === "custom" && !chatRow.canned_text && !customEdited) cannedArea.value = prefs.canned_default;
      showHours();
    });
    cannedArea.addEventListener("input", function () { customEdited = true; });
    hoursCheck.addEventListener("change", showHours); showHours();
    var saveMode = document.createElement("button"); saveMode.type = "button"; saveMode.className = "btn"; saveMode.textContent = "Save reply type";
    saveMode.addEventListener("click", function () {
      if (modeSelect.value === "custom" && !cannedArea.value.trim()) { showBanner(current.id, "Enter a custom canned reply."); return; }
      if (modeSelect.value !== "ai" && hoursCheck.checked && (!hoursStart.value || !hoursEnd.value || hoursStart.value === hoursEnd.value)) { showBanner(current.id, "Choose two different valid times."); return; }
      var hours = modeSelect.value === "ai" ? (chatRow.canned_hours || null) : (hoursCheck.checked ? { start: hoursStart.value, end: hoursEnd.value } : null);
      invoke("autoreply_set_reply_mode", { chat_id: current.id, mode: modeSelect.value === "ai" ? "ai" : "canned", text: modeSelect.value === "custom" ? cannedArea.value : (modeSelect.value === "ai" ? (chatRow.canned_text || "") : ""), canned_hours: hours }).then(function (snapshot) { applySnapshot(snapshot); paint(true); }).catch(function (error) { showBanner(current.id, docError(error, "Could not save the reply type.")); });
    });
    var unsaved = document.createElement("span");
    unsaved.textContent = "Save reply type to apply your changes."; unsaved.hidden = true;
    function checkUnsaved() {
      var selectedHours = hoursCheck.checked ? { start: hoursStart.value, end: hoursEnd.value } : null;
      var changed = replySettingsChanged(chatRow, modeSelect.value, cannedArea.value, selectedHours);
      headActions.querySelectorAll("button").forEach(function (el) { el.disabled = changed && (el.textContent === "Turn on" || el.textContent === "Resume"); });
      unsaved.hidden = !changed;
    }
    [modeSelect, cannedArea, hoursCheck, hoursStart, hoursEnd].forEach(function (el) {
      el.addEventListener("input", checkUnsaved); el.addEventListener("change", checkUnsaved);
    });
    modeField.appendChild(modeLabel); modeField.appendChild(modeSelect); modeField.appendChild(cannedPreview); modeField.appendChild(cannedArea); modeField.appendChild(hoursBox); modeField.appendChild(saveMode); modeField.appendChild(unsaved); panel.appendChild(modeField);
    if (prefs.agent && replyMode === "ai") {
      var accessField = document.createElement("label");
      accessField.className = "field";
      var accessLabel = document.createElement("span");
      accessLabel.textContent = root.__WR_LANG === "pt-BR" ? "Instruções de ferramentas para o agente" : "Tool instructions for the agent";
      var accessSelect = document.createElement("select");
      accessSelect.setAttribute("aria-label", accessLabel.textContent);
      [["memory", accessWord("memory")], ["read", accessWord("read")], ["full", accessWord("full")]].forEach(function (pair) {
        var opt = document.createElement("option");
        opt.value = pair[0];
        opt.textContent = pair[1];
        if (pair[0] === access) opt.selected = true;
        accessSelect.appendChild(opt);
      });
      var confirmTools = document.createElement("input");
      confirmTools.type = "text";
      confirmTools.placeholder = "Type allow tools";
      confirmTools.setAttribute("aria-label", "Type allow tools");
      confirmTools.hidden = true;
      var applyTools = document.createElement("button");
      applyTools.type = "button";
      applyTools.className = "btn";
      applyTools.textContent = "Use full tools";
      applyTools.hidden = true;
      accessSelect.addEventListener("change", function () {
        if (accessSelect.value === "full" && access !== "full") {
          confirmTools.hidden = false;
          applyTools.hidden = false;
          return;
        }
        confirmTools.hidden = true;
        applyTools.hidden = true;
        if (accessSelect.value === access) return;
        setAccess(current, accessSelect.value, "");
      });
      applyTools.addEventListener("click", function () {
        setAccess(current, "full", confirmTools.value);
      });
      accessField.appendChild(accessLabel);
      accessField.appendChild(accessSelect);
      var accessNotice = document.createElement("small");
      accessNotice.textContent = root.__WR_LANG === "pt-BR"
        ? "Estas são instruções, não limites impostos. Configure as permissões no agente; ele ainda poderá usar as ferramentas disponíveis."
        : "These are instructions, not enforced limits. Configure tool permissions in the agent; it may still use its available tools.";
      accessField.appendChild(accessNotice);
      accessField.appendChild(confirmTools);
      accessField.appendChild(applyTools);
      panel.appendChild(accessField);
    }
    var field = document.createElement("label");
    field.className = "field";
    var fieldLabel = document.createElement("span");
    fieldLabel.textContent = "Instructions for this chat";
    var area = document.createElement("textarea");
    area.placeholder = "How to reply to this person";
    area.setAttribute("aria-label", "Instructions for this chat");
    field.appendChild(fieldLabel);
    field.appendChild(area);
    panel.appendChild(field);
    var actions = document.createElement("div");
    actions.className = "row foot";
    function action(text, kind, fn) {
      var el = document.createElement("button");
      el.type = "button";
      el.className = "btn" + (kind ? " " + kind : "");
      el.textContent = text;
      el.addEventListener("click", fn);
      actions.appendChild(el);
      return el;
    }
    var save = action("Save", "primary", function () {
      invoke("autoreply_save_chat_doc", { chat_id: current.id, text: area.value })
        .catch(function (error) { showBanner(current.id, docError(error, "Could not save the instructions. Try again.")); });
    });
    action("Open file", "ghost", function () {
      invoke("autoreply_open_chat_doc", { chat_id: current.id })
        .catch(function (error) { showBanner(current.id, docError(error, "Could not open the instructions.")); });
    });
    var reset = action("Reset", "ghost", function () {
      invoke("autoreply_reset_chat_doc", { chat_id: current.id }).then(function (text) {
        area.value = text || "";
      }).catch(function (error) {
        showBanner(current.id, docError(error, "Could not reset the instructions."));
      });
    });
    // Saving before the file has loaded would replace it with an empty box.
    [save, reset].forEach(function (el) { el.disabled = true; });
    var instructionsLoaded = false;
    function loadInstructions() {
      if (instructionsLoaded) return;
      instructionsLoaded = true;
      invoke("autoreply_get_chat_doc", { chat_id: current.id }).then(function (text) {
        if (!panel.contains(area)) return;
        area.value = text || "";
        [save, reset].forEach(function (el) { el.disabled = false; });
      }).catch(function (error) {
        if (!panel.contains(area)) return;
        instructionsLoaded = false;
        showBanner(current.id, docError(error, "Could not read the instructions."));
      });
    }
    panel.appendChild(actions);
    showHours();
  }

  function classText(el) {
    if (!el) return "";
    return typeof el.className === "string" ? el.className : "";
  }

  function hasClass(el, name) {
    return (" " + classText(el) + " ").indexOf(" " + name + " ") !== -1;
  }

  function nestedMessage(node, main) {
    var parent = node.parentElement;
    while (parent && parent !== main) {
      if (messageToken(parent.getAttribute && parent.getAttribute("data-id") || "")) return true;
      parent = parent.parentElement;
    }
    return false;
  }

  function standinTokens() {
    var known = {};
    Object.keys(chats).forEach(function (id) {
      var list = chats[id] && chats[id].tokens || [];
      for (var i = 0; i < list.length; i++) if (list[i]) known[list[i]] = true;
    });
    var now = Date.now();
    Object.keys(recentSends).forEach(function (id) {
      var bag = recentSends[id] || [];
      for (var i = 0; i < bag.length; i++) {
        if (bag[i].token && now <= bag[i].until) known[bag[i].token] = true;
      }
    });
    return known;
  }

  function sentByStandin(row, token, known) {
    if (!token || !known[token]) return false;
    var cur = row;
    for (var i = 0; cur && i < 8; i++) {
      if (hasClass(cur, "message-in")) return false;
      if (hasClass(cur, "message-out")) return true;
      cur = cur.parentElement;
    }
    var id = row.getAttribute("data-id") || "";
    return id.indexOf("false_") !== 0;
  }

  function markHost(row) {
    var cur = row;
    for (var i = 0; cur && i < 8; i++) {
      if (hasClass(cur, "message-out")) return cur;
      cur = cur.parentElement;
    }
    return row;
  }

  function aiMark() {
    var mark = document.createElement("span");
    mark.setAttribute("data-wr-standin-mark", "1");
    mark.title = "Sent by the stand-in";
    mark.setAttribute("aria-label", "Sent by the stand-in");
    mark.style.cssText = "flex:none;align-self:flex-end;display:inline-flex;align-items:center;justify-content:center;height:14px;margin-block-end:3px;margin-inline-end:6px;padding:0 3px;border:1px solid #1daa61;border-radius:4px;color:#1daa61;background:transparent;font:600 9px/14px system-ui;letter-spacing:.02em;user-select:none;pointer-events:none";
    mark.textContent = "AI";
    return mark;
  }

  // The token list is the record of what this app sent. The mark sits beside
  // the bubble, in the row's own layout, so it does not cover the words.
  function markStandin() {
    if (Date.now() < menuQuietUntil) return;
    var main = document.getElementById("main");
    if (!main || !main.querySelectorAll) return;
    var known = standinTokens();
    // Old marks stay while the feature is off, so only an empty list and no
    // marks mean there is nothing to add or remove.
    if (!Object.keys(known).length && !main.querySelectorAll("[data-wr-standin-mark]").length) return;
    var rows = main.querySelectorAll("[data-id]");
    var seen = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (nestedMessage(row, main)) continue;
      var token = messageToken(row.getAttribute("data-id") || "");
      if (!sentByStandin(row, token, known)) continue;
      var host = markHost(row);
      var mark = null;
      var kids = host.children || [];
      for (var k = 0; k < kids.length; k++) {
        if (kids[k].getAttribute && kids[k].getAttribute("data-wr-standin-mark")) mark = kids[k];
      }
      if (!mark) mark = aiMark();
      if (mark.parentNode !== host || host.firstElementChild !== mark) host.insertBefore(mark, host.firstChild);
      seen.push(mark);
    }
    var marks = main.querySelectorAll("[data-wr-standin-mark]");
    for (var j = 0; j < marks.length; j++) {
      if (seen.indexOf(marks[j]) === -1 && marks[j].parentNode) marks[j].parentNode.removeChild(marks[j]);
    }
  }

  function confirmArm(current, action) {
    action = action || "arm";
    if (privacyAck || (rowFor(current.id) || {}).reply_mode === "canned") {
      setChat(current, action, false);
      return;
    }
    ensureHost();
    ensurePanel();
    var panel = panelShadow.querySelector(".panel");
    if (!panel) {
      open = true;
      paint(true);
      panel = panelShadow && panelShadow.querySelector(".panel");
    }
    if (!panel) return;
    var note = document.createElement("div");
    note.className = "confirm";
    var copy = document.createElement("p");
    var where = prefs.backend;
    var level = accessWord((rowFor(current.id) && rowFor(current.id).access) || "memory");
    if (prefs.agent) {
      copy.textContent = agentConsentText(where, level, prefs.backend_id === "grok_bot" ? prefs.grok_host : "");
    } else {
      copy.textContent = "Messages in this chat will be sent to " + where + ".";
    }
    var yes = document.createElement("button");
    yes.type = "button";
    yes.className = "btn primary";
    yes.textContent = "Continue";
    yes.addEventListener("click", function () { setChat(current, action, true); });
    var old = panel.querySelector(".confirm");
    if (old) old.remove();
    note.appendChild(copy);
    note.appendChild(yes);
    var head = panel.querySelector(".head");
    if (head && head.nextSibling) panel.insertBefore(note, head.nextSibling);
    else panel.appendChild(note);
  }

  function closeGlyph() {
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("width", "14");
    svg.setAttribute("height", "14");
    svg.setAttribute("aria-hidden", "true");
    var path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.6");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("d", "M4 4l8 8M12 4L4 12");
    svg.appendChild(path);
    return svg;
  }

  function relatedIds(chat) {
    var found = [];
    function add(value) {
      var id = normalizeChatId(widText(value));
      if (isDirectId(id) && found.indexOf(id) === -1) found.push(id);
    }
    if (!chat) return found;
    add(chat.id);
    add(chat.lid);
    add(chat.phoneNumber);
    if (chat.contact) {
      add(chat.contact.id);
      add(chat.contact.phoneNumber);
      add(chat.contact.lid);
    }
    return found;
  }

  function setChat(current, action, ack) {
    var priorRow = rowFor(current.id);
    var pauseKey = priorRow && priorRow.id || current.id;
    var priorPause = selfPausedAt[pauseKey];
    invoke("autoreply_set_chat", {
      chat_id: current.id,
      chat_name: current.name,
      aliases: relatedIds(current.chat).filter(function (id) { return id !== current.id; }),
      action: action,
      ack_privacy: !!ack,
    }).then(function (snapshot) {
      if ((action === "arm" || action === "resume") && selfPausedAt[pauseKey] === priorPause) {
        delete selfPausedAt[pauseKey];
      }
      applySnapshot(snapshot);
      open = true;
      paint(true);
    }).catch(function (error) {
      showBanner(current.id, docError(error, "Could not change the stand-in. Try again."));
    });
  }

  function setAccess(current, access, confirm) {
    invoke("autoreply_set_access", {
      chat_id: current.id,
      access: access,
      confirm: confirm || "",
    }).then(function (snapshot) {
      applySnapshot(snapshot);
      open = true;
      paint(true);
    }).catch(function (error) {
      showBanner(current.id, docError(error, "Could not change what the agent may do."));
    });
  }

  function docError(error, fallback) {
    var text = typeof error === "string" ? error : String(error || "");
    invoke("dlog", { msg: ("stand-in: " + text).slice(0, 240) }).catch(function () {});
    if (text === "locked") return "Unlock whatRust to change the stand-in.";
    if (text && text !== "[object Object]" && text.length <= 200) return text;
    return fallback;
  }

  function showBanner(chatId, text) {
    if (!bannerHost) {
      bannerHost = document.createElement("div");
      bannerHost.style.cssText = "position:fixed;top:56px;left:50%;transform:translateX(-50%);z-index:100004;background:#111b21;color:#e9edef;padding:12px;border-radius:12px;max-width:420px;overflow-wrap:anywhere";
      document.documentElement.appendChild(bannerHost);
    }
    bannerHost.innerHTML = "";
    var line = document.createElement("div");
    line.textContent = text;
    var openChat = document.createElement("button");
    openChat.type = "button";
    openChat.textContent = "Open chat";
    openChat.addEventListener("click", function () {
      var wpp = root.WPP;
      if (wpp && wpp.chat && typeof wpp.chat.openChatBottom === "function") {
        Promise.resolve(wpp.chat.openChatBottom(chatId)).catch(function () {});
      }
      if (bannerTimer) clearTimeout(bannerTimer);
      bannerTimer = null;
      bannerHost.style.display = "none";
    });
    bannerHost.appendChild(line);
    bannerHost.appendChild(openChat);
    bannerHost.style.display = "block";
    if (bannerTimer) clearTimeout(bannerTimer);
    bannerTimer = setTimeout(function () {
      bannerTimer = null;
      bannerHost.style.display = "none";
    }, 30000);
  }

  function mapMessage(msg) {    var id = typeof msg.id === "string" ? msg.id : widText(msg.id);
    var at = Number(msg.t || msg.timestamp || 0);
    if (at > 0 && at < 1e12) at *= 1000;
    var type = msg.type || "";
    var text = msg.body || msg.caption || "";
    // A media message's body is its caption, and the reply often depends on the
    // picture itself, so say so instead of letting the model read the caption
    // as the whole message.
    if (/image|video|document|sticker/.test(type) || type === "ptv") {
      var caption = String(msg.body || msg.caption || "").trim();
      text = caption ? "[" + type + "] " + caption : "[" + type + "]";
    }
    var quoted = "";
    try {
      if (msg.quotedMsg) quoted = msg.quotedMsg.body || msg.quotedMsg.caption || "";
    } catch (e) {}
    return {
      id: id,
      msg_token: messageToken(id),
      from_me: !!(msg.id && msg.id.fromMe) || String(id).indexOf("true_") === 0,
      timestamp_ms: at,
      quoted_snippet: String(quoted).slice(0, 240),
      kind: type || "text",
      text: String(text || "").slice(0, 2000),
    };
  }

  // One line per message, so its text cannot pose as another sender's line.
  function historyLine(msg) {
    return (msg.from_me ? "me" : "them") + ": " + String(msg.text || "").replace(/[\n\r\v\f\u0085\u2028\u2029]+/g, " ");
  }

  function loadRecent(chatId) {
    var wpp = root.WPP;
    if (!wpp || !wpp.chat || typeof wpp.chat.getMessages !== "function") return Promise.resolve([]);
    return Promise.resolve().then(function () { return wpp.chat.getMessages(chatId, { count: prefs.agent ? 40 : 25 }); }).then(function (list) {
      return (list || []).map(mapMessage).filter(function (msg) { return msg.id; })
        .sort(function (a, b) { return a.timestamp_ms - b.timestamp_ms; });
    }).catch(function () { return []; });
  }

  function pageOlder(chatId) {
    var have = history[chatId] || [];
    if (have.length >= HISTORY_CAP) return Promise.resolve(have);
    var wpp = root.WPP;
    var identity = currentIdentity();
    var oldest = have[0] && have[0].id;
    if (!wpp || !wpp.chat || typeof wpp.chat.getMessages !== "function") return Promise.resolve(have);
    var args = { count: 100, direction: "before" };
    if (oldest) args.id = oldest;
    return Promise.resolve().then(function () { return wpp.chat.getMessages(chatId, args); }).then(function (list) {
      if (root.WPP !== wpp || currentIdentity() !== identity || !identityReady()) return [];
      var mapped = (list || []).map(mapMessage).filter(function (msg) { return msg.id; });
      var seen = {};
      have.forEach(function (msg) { seen[msg.id] = true; });
      var merged = mapped.filter(function (msg) { return !seen[msg.id]; }).concat(have);
      merged.sort(function (a, b) { return a.timestamp_ms - b.timestamp_ms; });
      if (merged.length > HISTORY_CAP) merged = merged.slice(merged.length - HISTORY_CAP);
      history[chatId] = merged;
      touchHistory(chatId);
      return merged;
    }).catch(function () { return have; });
  }

  function waitVoice(messages) {
    if (!prefs.voice) return Promise.resolve(messages);
    var voice = messages.filter(function (msg) {
      return !msg.from_me && /ptt|audio|voice/.test(msg.kind) && !msg.text;
    });
    if (!voice.length) return Promise.resolve(messages);
    var deadline = Date.now() + 45000;
    function poll(msg) {
      if (Date.now() > deadline) return Promise.resolve();
      return invoke("voice_lookup", { id: msg.id }).then(function (view) {
        if (view && view.status === "ready" && view.text) {
          msg.text = view.text;
          return;
        }
        if (view && view.status === "disabled") return;
        return new Promise(function (resolve) {
          setTimeout(function () { poll(msg).then(resolve); }, 1500);
        });
      }).catch(function () {});
    }
    return Promise.all(voice.map(poll)).then(function () { return messages; });
  }

  function attachVideo(messages) {
    if (!prefs.video) return Promise.resolve(messages);
    var videos = (messages || []).filter(function (msg) {
      return msg && !msg.from_me && (msg.kind === "video" || msg.kind === "ptv");
    });
    if (!videos.length) return Promise.resolve(messages);
    return Promise.all(videos.map(function (msg) {
      return invoke("voice_lookup", { id: msg.id }).then(function (view) {
        if (!view || view.status !== "ready" || !view.text) return;
        var caption = "";
        var matched = /^\[(?:video|ptv)\]\s*([\s\S]*)$/.exec(msg.text || "");
        if (matched) caption = matched[1].trim();
        var spoken = String(view.text).trim();
        msg.text = (caption ? caption + " — " + spoken : spoken).slice(0, 2000);
      }).catch(function () {});
    })).then(function () { return messages; });
  }

  async function sendText(chatId, step, pendingMsgs, armedAt, expectedConnection) {
    var wpp = expectedConnection || root.WPP;
    var identity = currentIdentity();
    if (root.WPP !== wpp || currentIdentity() !== identity || !identityReady()) return false;
    if (!wpp || !wpp.chat || typeof wpp.chat.sendTextMessage !== "function") {
      throw new Error("WhatsApp is still opening");
    }
    if (!canSendNow(chatId, armedAt)) return false;
    var wait = Math.max(1500, Math.min(4000, String(step.text || "").length * 25));
    if (typeof wpp.chat.markIsComposing === "function") {
      Promise.resolve().then(function () { return wpp.chat.markIsComposing(chatId, wait); }).catch(function () {});
    }
    await new Promise(function (resolve) { setTimeout(resolve, wait); });
    if (root.WPP !== wpp || currentIdentity() !== identity || !identityReady()) return false;
    var reservedId = "";
    if (typeof wpp.chat.generateMessageID === "function") {
      reservedId = await new Promise(function (resolve) {
        var timer = setTimeout(function () { resolve(""); }, 1500);
        Promise.resolve().then(function () { return wpp.chat.generateMessageID(chatId); }).then(function (id) {
          clearTimeout(timer);
          var value = widText(id);
          var prefix = "true_" + chatId + "_";
          resolve(value.indexOf(prefix) === 0 && value.length > prefix.length ? value : "");
        }, function () { clearTimeout(timer); resolve(""); });
      });
    }
    if (root.WPP !== wpp || currentIdentity() !== identity || !identityReady()) return false;
    var snapshot;
    try { snapshot = await invoke("autoreply_state"); }
    catch (error) {
      if (currentIdentity() !== identity || !identityReady()) return false;
      throw error;
    }
    if (root.WPP !== wpp || currentIdentity() !== identity || !identityReady()) return false;
    applySnapshot(snapshot);
    if (!canSendNow(chatId, armedAt)) {
      return false;
    }
    if ((step.turn_id || "").indexOf("canned-") === 0 && !withinCannedHours((rowFor(chatId) || {}).canned_hours, new Date())) {
      await invoke("autoreply_record_outside_hours", {
        identity: identity, chat_id: chatId, armed_at_ms: armedAt,
        incoming_tokens: (pendingMsgs || []).map(function (msg) { return msg.msg_token || messageToken(msg.id); })
      });
      return false;
    }
    var claim = { identity: identity, chat_id: chatId, armed_at_ms: armedAt, turn_id: step.turn_id || "", action: "reserve" };
    if (!await invoke("autoreply_send_state", claim)) return false;
    function canContinue() {
      var row = rowFor(chatId);
      return !storageCorrupt && identityReady() && root.WPP === wpp && currentIdentity() === identity && prefs.enabled &&
        !pausedBySelf(chatId) && row && row.armed_at_ms === armedAt && (row.reply_mode === "canned" || privacyAck) &&
        (row.status === "armed" || (row.status === "paused" && row.pause_reason === "delivery"));
    }
    if (!canContinue()) {
      await invoke("autoreply_send_state", Object.assign({}, claim, { action: "not_started" })).catch(function () {});
      return false;
    }
    var flight = { text: step.text, token: messageToken(reservedId), until: Date.now() + 60000, turn_id: step.turn_id };
    inflight[chatId] = flight;
    var token;
    var submitted = false;
    try {
      var options = { createChat: false, waitForAck: true };
      if (reservedId) options.messageId = reservedId;
      if (reservedId && typeof root.__whatrustAutomatedSend === "function") root.__whatrustAutomatedSend(reservedId);
      var sent = await new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { reject(new Error("delivery_timeout")); }, 60000);
        Promise.resolve().then(function () {
          if (!canContinue()) throw new Error("not_started");
          submitted = true;
          return wpp.chat.sendTextMessage(chatId, step.text, options);
        }).then(function (value) {
          clearTimeout(timer); resolve(value);
        }, function (error) { clearTimeout(timer); reject(error); });
      });
      if (root.WPP !== wpp || currentIdentity() !== identity || !identityReady()) return false;
      var id = sent && widText(sent.id);
      var prefix = "true_" + chatId + "_";
      var ack = sent && sent.ack;
      var enums = wpp.whatsapp && wpp.whatsapp.enums;
      var ackCodes = enums && enums.ACK;
      var result = sent && sent.sendMsgResult;
      var code = result && typeof result === "object" ? result.messageSendResult : result;
      if (!id || (reservedId ? id !== reservedId : id.indexOf(prefix) !== 0 || id.length <= prefix.length) ||
          !Number.isInteger(ack) || ack < 1 || ack > 4 ||
          (ackCodes && ["SENT", "RECEIVED", "READ", "PLAYED"].some(function (name, index) {
            return ackCodes[name] != null && ackCodes[name] !== index + 1;
          })) || (result != null && (!enums || !enums.SendMsgResult || enums.SendMsgResult.OK == null || code !== enums.SendMsgResult.OK))) {
        throw new Error("delivery_uncertain");
      }
      token = messageToken(id);
      rememberSend(chatId, step.text, token);
    } catch (error) {
      if (!submitted) {
        await invoke("autoreply_send_state", Object.assign({}, claim, { action: "not_started" })).catch(function () {});
        return false;
      }
      if (root.WPP === wpp && currentIdentity() === identity && identityReady()) {
        var pausedRow = rowFor(chatId);
        selfPausedAt[pausedRow && pausedRow.id || chatId] = {};
        // The message may have been delivered. Record what this turn answered
        // so resuming does not send a second reply for the same message and a
        // canned turn still starts its two-hour interval.
        rememberAnswered(chatId, pendingMsgs, 600000, true);
        await invoke("autoreply_send_state", Object.assign({}, claim, { action: "uncertain",
          incoming_tokens: (pendingMsgs || []).map(function (msg) { return msg.msg_token || messageToken(msg.id); }) })).catch(function () {});
      }
      throw new Error("delivery_uncertain");
    } finally {
      if (inflight[chatId] === flight) delete inflight[chatId];
    }
    rememberAnswered(chatId, pendingMsgs, 600000, true);
    await invoke("autoreply_record_sent", {
      identity: identity,
      chat_id: chatId,
      turn_id: step.turn_id || "",
      msg_token: token,
      incoming_tokens: (pendingMsgs || []).map(function (msg) { return msg.msg_token || messageToken(msg.id); }),
      text: step.text,
    }).catch(function () {
      if (root.WPP !== wpp || currentIdentity() !== identity || !identityReady()) return;
      var pausedRow = rowFor(chatId);
      selfPausedAt[pausedRow && pausedRow.id || chatId] = {};
      showBanner(chatId, root.__WR_LANG === "pt-BR" ? "Resposta enviada, mas o estado não foi salvo. Confira a conversa antes de retomar." : "Reply sent, but its state could not be saved. Check this chat before resuming.");
    });
    return true;
  }

  function runTool(chatId, step) {
    if (step.name === "get_earlier_messages") {
      return pageOlder(chatId).then(function (list) {
        var count = Math.max(1, Math.min(25, step.count || 15));
        var end = list.length;
        if (step.before_id) {
          var at = -1;
          for (var i = 0; i < list.length; i++) if (list[i].id === step.before_id) at = i;
          if (at >= 0) end = at;
        }
        return list.slice(Math.max(0, end - count), end).map(function (msg) {
          return historyLine(msg);
        }).join("\n");
      });
    }
    return pageOlder(chatId).then(function () { return pageOlder(chatId); }).then(function (list) {
      var hits = searchMessages(list, step.query || "", step.limit || 5);
      if (!hits.length && list.length < HISTORY_CAP) {
        return pageOlder(chatId).then(function (more) {
          return searchMessages(more, step.query || "", step.limit || 5);
        });
      }
      return hits;
    }).then(function (hits) {
      return hits.map(function (hit) {
        return hit.around.map(function (msg) {
          return historyLine(msg);
        }).join("\n");
      }).join("\n---\n");
    });
  }

  function turn(chatId, name, pendingMsgs, round, exchanges, expectedArmedAt, expectedConnection) {
    if (expectedConnection && root.WPP !== expectedConnection) return Promise.resolve();
    if (busy[chatId] && round === 0) return Promise.resolve();
    busy[chatId] = true;
    var busyScope = busy;
    var armedAt = expectedArmedAt || (rowFor(chatId) || {}).armed_at_ms;
    var connection = expectedConnection || root.WPP;
    var identity = currentIdentity();
    return loadRecent(chatId).then(function (loaded) {
      if (root.WPP !== connection || currentIdentity() !== identity || !identityReady()) return null;
      var messages = loaded.slice();
      // Keep anything an earlier search round already paged in, so a second
      // search does not start over from the newest 25 and re-fetch the same
      // pages.
      (history[chatId] || []).forEach(function (have) {
        if (!messages.some(function (msg) { return sameMessage(msg, have); })) messages.push(have);
      });
      (pendingMsgs || []).forEach(function (msg) {
        if (!messages.some(function (have) { return sameMessage(have, msg); })) messages.push(msg);
      });
      messages.sort(function (a, b) { return a.timestamp_ms - b.timestamp_ms; });
      if (messages.length > HISTORY_CAP) messages = messages.slice(messages.length - HISTORY_CAP);
      history[chatId] = messages.slice();
      touchHistory(chatId);
      var incomingIds = [];
      var incoming = [];
      messages.forEach(function (have) {
        if ((pendingMsgs || []).some(function (msg) { return sameMessage(have, msg); })) {
          incomingIds.push(have.id);
          incoming.push(have);
        }
      });
      if (!round && !incomingIds.length) return { messages: messages, incomingIds: incomingIds, skip: true };
      if ((rowFor(chatId) || {}).reply_mode === "canned") return { messages: messages, incomingIds: incomingIds };
      return waitVoice(incoming).then(function () {
        return attachVideo(incoming);
      }).then(function () {
        return { messages: messages, incomingIds: incomingIds };
      });
    }).then(function (ready) {
      if (!ready || root.WPP !== connection || currentIdentity() !== identity || !identityReady()) return null;
      if (ready.skip || !canSendNow(chatId, armedAt)) {
        forgetAnswered(chatId, pendingMsgs);
        return refresh();
      }
      return invoke("autoreply_turn", {
        identity: identity,
        chat_id: chatId,
        chat_name: name,
        messages: ready.messages,
        incoming_ids: ready.incomingIds,
        exchanges: exchanges || [],
        round: round || 0,
      });
    }).then(function (step) {
      if (root.WPP !== connection || currentIdentity() !== identity || !identityReady()) return;
      if (!step || step.kind === "idle") return refresh();
      if (step.kind === "tool" && round < 3) {
        return runTool(chatId, step).then(function (text) {
          if (root.WPP !== connection || currentIdentity() !== identity || !identityReady()) return;
          var next = (exchanges || []).slice();
          next.push({ role: "assistant", content: JSON.stringify(step) });
          // Rust frames this in <search_results> when it rebuilds the prompt.
          next.push({ role: "user", content: String(text || "").slice(0, 8000) });
          return turn(chatId, name, pendingMsgs, round + 1, next, armedAt, connection);
        });
      }
      if (step.kind === "send") {
        return sendText(chatId, step, pendingMsgs, armedAt, connection).then(function (sent) {
          if (root.WPP !== connection || currentIdentity() !== identity || !identityReady()) return;
          if (!sent) forgetAnswered(chatId, pendingMsgs);
        }).catch(function (error) {
          if (root.WPP !== connection || currentIdentity() !== identity || !identityReady()) return;
          forgetAnswered(chatId, pendingMsgs);
          showBanner(chatId, error && error.message === "delivery_uncertain"
            ? (root.__WR_LANG === "pt-BR" ? "Não foi possível confirmar o envio. Confira a conversa antes de retomar." : "Delivery could not be confirmed. Check this chat before resuming.")
            : (root.__WR_LANG === "pt-BR" ? "A resposta automática não foi enviada." : "The stand-in could not send the reply."));
        }).then(refresh);
      }
      if (step.kind === "skip" || step.kind === "paused") {
        rememberAnswered(chatId, pendingMsgs, 600000, true);
        showBanner(chatId, step.reason || "The stand-in stayed quiet.");
        return refresh();
      }
      // Idle or an unexpected step: allow the message to be retried.
      forgetAnswered(chatId, pendingMsgs);
      return refresh();
    }).catch(function () {
      if (root.WPP !== connection || currentIdentity() !== identity || !identityReady()) return;
      forgetAnswered(chatId, pendingMsgs);
      return refresh();
    }).then(function () { busyScope[chatId] = false; });
  }

  // Only something a person sent can be answered. Call logs, security and group
  // notices, deleted messages and not-yet-decrypted placeholders cannot.
  function isContent(kind) {
    return /^(text|chat|image|video|ptv|ptt|audio|document|sticker|vcard|multi_vcard|location|live_location|poll_creation|list|list_response|buttons_response|template_button_reply|interactive|interactive_response|template|buttons|order|product|event_creation|groups_v4_invite)$/.test(kind);
  }

  function schedule(chatId, name, msg) {
    if (!isContent(msg.kind)) return;
    if (!stateLoaded) {
      refresh().then(function () {
        if (stateLoaded) schedule(chatId, name, msg);
      });
      return;
    }
    if (!prefs.enabled || statusOf(chatId) !== "armed" || pausedBySelf(chatId)) return;
    if (!msg.id && !msg.msg_token) return;
    if (alreadyAnswered(chatId, msg)) return;
    // The event only fires for a new message, so a missing timestamp means the
    // field has not settled yet; treat it as now instead of dropping the reply.
    if (!(msg.timestamp_ms > 0)) msg.timestamp_ms = Date.now();
    var armed = (rowFor(chatId) || {}).armed_at_ms || 0;
    if (!armed || !canSendNow(chatId, armed) || !isFresh(msg.timestamp_ms, armed, Date.now())) return;
    // Recorded now, so the second event WhatsApp emits for the same message
    // cannot queue a second answer while the first one is still being written.
    rememberAnswered(chatId, [msg], 120000);
    var bag = pending[chatId];
    if (!bag || bag.connection !== root.WPP || bag.identity !== currentIdentity()) {
      bag = pending[chatId] = { name: name, msgs: [], connection: root.WPP, identity: currentIdentity() };
    }
    if (name) bag.name = name;
    if (!bag.msgs.some(function (have) { return sameMessage(have, msg); })) bag.msgs.push(msg);
    bag.msgs.sort(function (a, b) { return a.timestamp_ms - b.timestamp_ms; });
    if (!batchStart[chatId]) batchStart[chatId] = Date.now();
    if (timers[chatId]) clearTimeout(timers[chatId]);
    var delay = Math.max(5, Math.min(60, prefs.delay_secs || 10)) * 1000;
    if (Date.now() - batchStart[chatId] > MAX_BATCH_MS) delay = 0;
    timers[chatId] = setTimeout(function () { fire(chatId); }, delay);
  }

  function fire(chatId) {
    delete timers[chatId];
    var bag = pending[chatId];
    if (!bag || !bag.msgs.length) return;
    if (bag.connection !== root.WPP || bag.identity !== currentIdentity() || !identityReady()) {
      delete pending[chatId];
      delete batchStart[chatId];
      return;
    }
    if (busy[chatId]) {
      timers[chatId] = setTimeout(function () { fire(chatId); }, 2000);
      return;
    }
    // Drop anything the turn already answered while this batch waited.
    var msgs = bag.msgs
      .filter(function (msg) { return !alreadyAnswered(chatId, msg, true); })
      .slice(-25);
    delete pending[chatId];
    delete batchStart[chatId];
    if (!msgs.length) return;
    turn(chatId, bag.name, msgs, 0, [], undefined, bag.connection);
  }

  function pauseForHuman(chatId) {
    var scope = busy, connection = root.WPP, identity = currentIdentity();
    var row = rowFor(chatId);
    var key = row && row.id || chatId;
    var marker = row && { reason: "human", armedAt: row.armed_at_ms };
    if (marker) selfPausedAt[key] = marker;
    paint();
    if (timers[chatId]) clearTimeout(timers[chatId]);
    delete timers[chatId];
    delete pending[chatId];
    delete batchStart[chatId];
    invoke("autoreply_pause_self", { chat_id: chatId, armed_at_ms: marker && marker.armedAt }).then(function (snapshot) {
      if (busy !== scope || root.WPP !== connection || currentIdentity() !== identity || !identityReady() || selfPausedAt[key] !== marker) return;
      applySnapshot(snapshot);
      showBanner(chatId, "The stand-in paused because you replied.");
    }).catch(function () {});
  }

  function onMessage(msg) {
    if (!identityReady()) { refresh(); return; }
    if (msg && blockedChat(msg.chat)) return;
    var mapped = mapMessage(msg || {});
    var chatId = messageChatId(msg);
    if (!isDirectId(chatId) || isMine(chatId)) return;
    // WhatsApp can report the same direct chat by its phone JID or LID. Keep
    // its queue, in-flight send and pause state under the saved chat key.
    var knownChat = rowFor(chatId);
    if (knownChat && isDirectId(knownChat.id)) chatId = knownChat.id;
    var name = "";
    var current = activeChat();
    if (current && (current.id === chatId || relatedIds(current.chat).indexOf(chatId) !== -1)) name = current.name;
    if (mapped.from_me) {
      if (isOurSend(chatId, mapped.msg_token, mapped.text)) return;
      var row = rowFor(chatId);
      if (statusOf(chatId) !== "armed" && !(row && row.status === "paused" && row.pause_reason === "delivery")) return;
      pauseForHuman(chatId);
      return;
    }
    schedule(chatId, name, mapped);
  }

  function armWatch() {
    var wpp = root.WPP;
    if (storageCorrupt || !identityReady()) { refresh(); return; }
    if (!wpp || !wpp.isReady || typeof wpp.on !== "function") {
      return;
    }
    if (!watched.has(wpp)) {
      try {
        wpp.on("chat.new_message", function (message) {
          if (root.WPP === wpp) onMessage(message);
        });
        watched.add(wpp);
      } catch (e) {
        return;
      }
    }
    if (watching !== wpp) {
      if (watching) {
        Object.keys(timers).forEach(function (id) { clearTimeout(timers[id]); });
        timers = {};
        pending = {};
        batchStart = {};
        history = {};
        historyOrder = [];
        mine = {};
        mineAt = 0;
      }
      watching = wpp;
      watchEpoch++;
      caughtUp = false;
    }
    catchUp();
  }

  // Messages that arrive while WhatsApp is still opening never emit
  // chat.new_message to a listener that was not attached yet. Once the saved
  // armed chats are known, look at the newest ones and answer any that are
  // still fresh.
  function catchUp() {
    if (caughtUp || !stateLoaded || !prefs.enabled) return;
    var wpp = root.WPP;
    if (!wpp || !wpp.isReady || !wpp.chat || typeof wpp.chat.getMessages !== "function") return;
    var epoch = watchEpoch;
    var ids = [];
    Object.keys(chats).forEach(function (id) {
      var row = chats[id];
      if (!row || row.status !== "armed" || !row.id || ids.indexOf(row.id) !== -1) return;
      ids.push(row.id);
    });
    caughtUp = true;
    var retryUntil = Date.now() + FRESH_MS;
    function scan(id, armedAt) {
      if (epoch !== watchEpoch || root.WPP !== wpp || !canSendNow(id, armedAt)) return;
      var request = new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { reject(new Error("history_timeout")); }, 5000);
        Promise.resolve().then(function () { return wpp.chat.getMessages(id, { count: 5 }); }).then(function (list) {
          clearTimeout(timer);
          resolve(list);
        }, function (error) { clearTimeout(timer); reject(error); });
      });
      request.then(function (list) {
        if (epoch !== watchEpoch || root.WPP !== wpp || !canSendNow(id, armedAt)) return;
        var name = (chats[id] && chats[id].name) || "";
        var messages = (list || []).map(mapMessage);
        if (messages.some(function (msg) {
          return msg.from_me && msg.timestamp_ms > armedAt && !isOurSend(id, msg.msg_token, msg.text);
        })) {
          pauseForHuman(id);
          return;
        }
        var lastOutgoing = messages.reduce(function (at, msg) {
          return msg.from_me ? Math.max(at, msg.timestamp_ms) : at;
        }, 0);
        messages.forEach(function (msg) {
          // With second-resolution timestamps, an incoming message from the
          // same second as an outgoing one is ambiguous. Leave it alone.
          if (msg.from_me || msg.timestamp_ms <= lastOutgoing) return;
          schedule(id, name, msg);
        });
      }).catch(function () {
        if (epoch === watchEpoch && root.WPP === wpp && Date.now() < retryUntil && canSendNow(id, armedAt)) {
          setTimeout(function () { scan(id, armedAt); }, 5000);
        }
      });
    }
    ids.forEach(function (id) {
      scan(id, (rowFor(id) || {}).armed_at_ms);
    });
  }

  function watchPlacement() {
    if (watchPlacement.started) return;
    if (!document.body) {
      setTimeout(watchPlacement, 200);
      return;
    }
    watchPlacement.started = true;
    var timer = 0;
    function noteMenuGesture(event) {
      if (ownStandinEvent(event)) return;
      var target = event && event.target;
      if (!target || !target.closest || !target.closest("#main")) return;
      menuQuietUntil = Date.now() + 1000;
    }
    document.addEventListener("pointerdown", noteMenuGesture, true);
    document.addEventListener("contextmenu", noteMenuGesture, true);
    var observer = new (root.__wrPageObserver || MutationObserver)(function (records) {
      var main = document.getElementById("main");
      var side = document.getElementById("pane-side") || document.getElementById("side");
      if (main && !records.some(function (record) {
        var target = record.target;
        return target === main || main.contains(target) || (target.contains && target.contains(main)) ||
          (side && (target === side || side.contains(target) || (target.contains && target.contains(side))));
      })) return;
      if (timer) return;
      timer = setTimeout(function () {
        timer = 0;
        var held = (typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy()) || Date.now() < menuQuietUntil;
        if (held && host && host.parentNode) return;
        markStandin();
        if (!activeChat()) {
          hideStandin();
          return;
        }
        ensureHost();
        if (!placeHost()) {
          if (!host || !host.parentNode) hideStandin();
        } else if (open) syncPanel();
      }, 200);
    });
    observer.observe(document.body, { childList: true, subtree: true, wrIgnore: ["composer"], wrVisible: true });
    window.addEventListener("resize", function () { if (open) syncPanel(); });
  }

  setInterval(paint, 2000);
  setInterval(armWatch, 5000);
  watchPlacement();
  // The first ask often runs before the app can answer. Keep asking until the
  // saved stand-in state, including which chats are armed, has loaded.
  var bootTries = 0;
  var bootTimer = setInterval(function () {
    if (stateLoaded || bootTries > 120) {
      clearInterval(bootTimer);
      return;
    }
    bootTries += 1;
    refresh();
  }, 1000);
  refresh();
})();
