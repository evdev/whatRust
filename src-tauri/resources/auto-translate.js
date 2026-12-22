/* Per-chat incoming-message translation. WhatsApp remains the source of message history. */
(function () {
  "use strict";
  var root = typeof window !== "undefined" ? window : globalThis;
  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;
  var doc = root.document;
  var states = Object.create(null);
  var pending = Object.create(null);
  // Keep a bounded working set of completed messages in this webview. The
  // database remains authoritative after a restart or an edited message.
  var completed = new Map();
  var COMPLETED_LIMIT = 512;
  var COMPLETED_TEXT_LIMIT = 4096;
  var cacheEpoch = 0;
  var stateRevision = 0;
  // Chats whose history was read to the end: { generation, scope, through, at }.
  // Until the next full pass only messages near `through` are read again.
  var swept = Object.create(null);
  var FULL_SCAN_MS = 10 * 60 * 1000;
  var SCAN_OVERLAP_MS = 10 * 60 * 1000;
  var VOICE_WAIT_MS = 60 * 60 * 1000;
  // Failed messages, kept in memory only: { generation, text, failures, attempts, retryAt, seen }.
  var failed = new Map();
  var FAILED_LIMIT = 512;
  var MAX_ATTEMPTS = 3;
  var MAX_BACKOFF_MS = 10 * 60 * 1000;
  // This many failures in a row looks like an outage, not like bad messages.
  var FAILURE_RUN_LIMIT = 3;
  var translations = 0;
  // Errors that every message would get. They never count against one message.
  var GLOBAL_ERRORS = /^(locked|unavailable|identity_unavailable|identity_changed|forbidden|no_key|cli_missing|cli_auth|cli_flags|busy|settings_changed|disabled|rate_limit)\b/;
  var MESSAGE_ERRORS = /^(llm_rejected|llm_truncated|too_long|invalid_response|empty_response|bad_request)\b/;
  var scanning = null;
  var refreshRequested = false;
  var watching = null;
  var watched = new WeakSet();
  var promptChat = "";
  var promptHost = null;
  var promptRequest = null;
  var mountedInfo = null;
  var scopeWpp = root.WPP || null;
  var scopeIdentity = accountIdentity();
  // A finished message is cached by its target and source text. Changing the
  // target language must not reuse the previous language from this cache.
  var scopeKey = "";

  function errorCode(error) {
    return String(typeof error === "string" ? error : error && error.message || "");
  }
  // Offline, rate limit, and provider faults share one code ("llm"), so such a
  // failure only counts as an attempt if another translation succeeded since
  // this message last failed. Until then it just waits longer between tries.
  function noteFailure(key, generation, text, error) {
    var code = errorCode(error);
    if (GLOBAL_ERRORS.test(code)) return;
    var previous = failed.get(key);
    if (previous && (previous.generation !== generation || previous.text !== text)) previous = null;
    var failures = (previous ? previous.failures : 0) + 1;
    var counts = MESSAGE_ERRORS.test(code) || !!previous && translations > previous.seen;
    failed.delete(key);
    if (failed.size >= FAILED_LIMIT) failed.delete(failed.keys().next().value);
    failed.set(key, {
      generation: generation, text: text, failures: failures,
      attempts: (previous ? previous.attempts : 0) + (counts ? 1 : 0),
      // The first retry is due at the next scan.
      retryAt: failures < 2 ? 0 : Date.now() + Math.min(MAX_BACKOFF_MS, 30000 * Math.pow(2, failures - 1)),
      seen: translations,
    });
  }
  function accountIdentity() {
    if (typeof root.__wrMediaAccountIdentity !== "function") return null;
    try { return root.__wrMediaAccountIdentity() || ""; } catch (_) { return ""; }
  }
  function syncScope() {
    var wpp = root.WPP || null, identity = accountIdentity();
    if (wpp !== scopeWpp || identity !== scopeIdentity) {
      scopeWpp = wpp; scopeIdentity = identity;
      cacheEpoch++; stateRevision++;
      states = Object.create(null); pending = Object.create(null); swept = Object.create(null); completed.clear(); failed.clear();
      scanning = null; refreshRequested = false;
      clearPrompt();
      if (mountedInfo) mountedInfo.control.remove();
      mountedInfo = null;
    }
    return !!wpp && (identity === null || !!identity);
  }

  function beforeAnchor(control, anchor) {
    if (!anchor || control.parentElement !== anchor.parentElement) return false;
    for (var next = control.nextElementSibling; next; next = next.nextElementSibling) if (next === anchor) return true;
    return false;
  }

  function infoIsSettled() {
    if (root.__whatrustLocked || !syncScope()) return false;
    var item = mountedInfo;
    if (!item || item.chat !== activeChat() || !item.control.isConnected || !item.panel.isConnected || item.awaitingMembers) return false;
    return !item.anchor || (item.anchor.isConnected && beforeAnchor(item.control, item.anchor));
  }

  function L(pt, en) { return root.__WR_LANG === "en" ? en : pt; }
  function invoke(command, args) {
    var core = root.__TAURI__ && root.__TAURI__.core;
    if (typeof root.__wrVoiceInvoke === "function") return root.__wrVoiceInvoke(command, args);
    return core && core.invoke ? core.invoke(command, args || {}) : Promise.reject(new Error("unavailable"));
  }
  function wid(value) {
    if (!value) return "";
    return typeof value === "string" ? value : value._serialized || "";
  }
  function activeChat() {
    try { return canonicalChat(wid(root.WPP.chat.getActiveChat().id)); } catch (_) { return ""; }
  }
  // The page is told when translation settings change. A different target,
  // provider, or model invalidates cached results and prompts a fresh scan.
  root.__whatrustAutoTranslateScope = function (next) {
    var key = next && typeof next === "object" ? String(next.translation_key || "") + "\u0000" + String(next.target || "") : "";
    if (key === scopeKey) return;
    scopeKey = key;
    cacheEpoch++;
    stateRevision++;
    completed.clear();
    failed.clear();
    swept = Object.create(null);
    pending = Object.create(null);
    scanning = null;
    refreshRequested = false;
    clearPrompt();
    refresh();
  };
  function messageId(message) {
    return wid(message && (message.id || (message.attributes && message.attributes.id)));
  }
  // `1555:14@lid` and `1555@lid` are the same chat. The stored key, the scan,
  // and the open chat must agree, or a translation is saved under one id and
  // looked up under the other.
  function canonicalChat(value) {
    var raw = String(value || "").trim();
    if (!raw) return "";
    var match = /^(?:true|false)_([^_]+@[^_]+)_/.exec(raw);
    if (match) raw = match[1];
    var at = raw.lastIndexOf("@");
    if (at <= 0 || at === raw.length - 1) return "";
    var local = raw.slice(0, at);
    var host = raw.slice(at + 1).toLowerCase();
    var colon = local.indexOf(":");
    if (colon > 0) local = local.slice(0, colon);
    // A status broadcast is not a chat, and a second colon is not a host.
    if (!local || !host || host === "broadcast" || host.indexOf(":") !== -1) return "";
    return local + "@" + host;
  }
  function messageChat(message, id) {
    return canonicalChat(id)
      || canonicalChat(wid(message && message.id && message.id.remote))
      || canonicalChat(wid(message && message.chat && message.chat.id));
  }
  function messageTime(message) {
    var value = Number(message && (message.t || message.timestamp || (message.attributes && message.attributes.t))) || 0;
    return value > 0 && value < 1e12 ? value * 1000 : value;
  }
  function incoming(message, id) {
    return /^false_/.test(id) && !(message && message.id && message.id.fromMe);
  }
  function messageText(message) {
    var attrs = message && message.attributes || {};
    var type = message && message.type || attrs.type || "";
    if (type === "ptt" || type === "audio") return null;
    if (type && type !== "chat" && type !== "text") return "";
    return String(message && (message.body || message.text) || attrs.body || "");
  }
  // Resolves to "voice" when the note has no transcript yet, "retry" when the
  // message must be offered again, "backoff" when an earlier failure is still
  // waiting, and nothing when it needs no more work.
  async function processMessage(message, expectedChat, live) {
    if (root.__whatrustLocked || !syncScope()) return;
    var id = messageId(message);
    if (!incoming(message, id)) return;
    var chat = messageChat(message, id);
    var state = states[chat];
    var at = messageTime(message);
    if (!state || !state.enabled || chat !== expectedChat || !at || at < Math.floor(state.since_ms / 1000) * 1000) return;
    var key = chat + "\n" + id;
    var initialText = messageText(message);
    if (pending[key]) {
      // Preserve an edit seen while the previous version is translating.
      // Repeated scans of the same text need no additional work.
      if (initialText !== null) pending[key].latest = { message: message, live: live };
      return "retry";
    }
    var work = pending[key] = { text: initialText, latest: null };
    var epoch = cacheEpoch;
    function currentWork() {
      if (root.__whatrustLocked || !syncScope() || epoch !== cacheEpoch) return false;
      var current = states[chat];
      return !!current && current.enabled && current.generation === state.generation;
    }
    try {
      var text = initialText;
      if (text === null) text = await invoke("voice_transcript_text", { id: id });
      if (!currentWork()) return "retry";
      if (!text || !String(text).trim()) return initialText === null ? "voice" : undefined;
      text = String(text);
      var cached = completed.get(key);
      if (cached && cached.generation === state.generation && cached.text === text
          && cached.scope === scopeKey) return;
      if (cached) completed.delete(key);
      var failure = failed.get(key);
      if (failure && failure.generation === state.generation && failure.text === text) {
        if (failure.attempts >= MAX_ATTEMPTS) return;
        if (Date.now() < failure.retryAt) return "backoff";
      }
      var result;
      try {
        result = await invoke("auto_translate_message", { chatId: chat, id: id, text: text, timestampMs: at });
      } catch (error) {
        if (currentWork()) noteFailure(key, state.generation, text, error);
        throw error;
      }
      if (result && result.done) failed.delete(key);
      if (result && result.translation) translations++;
      // WhatsApp may mutate a message model in place without emitting another
      // event. Never paint the previous version over the edited message.
      var latest = work.latest || { message: message, live: live };
      if (initialText !== null && messageText(latest.message) !== initialText) {
        work.latest = latest;
        return "retry";
      }
      work.latest = null;
      if (result && result.done && currentWork() && text.length <= COMPLETED_TEXT_LIMIT) {
        if (completed.has(key)) completed.delete(key);
        // Catch-up visits older pages repeatedly. Once full, preserve the
        // newest working set instead of evicting it on every historical scan.
        if (live && completed.size >= COMPLETED_LIMIT) completed.delete(completed.keys().next().value);
        if (completed.size < COMPLETED_LIMIT) completed.set(key, { generation: state.generation, text: text, scope: scopeKey });
      }
      if (result && result.translation && currentWork() && typeof root.__whatrustTranslationChanged === "function") root.__whatrustTranslationChanged(chat, id, result.translation);
      return result && result.done ? undefined : "retry";
    } finally {
      if (pending[key] === work) delete pending[key];
      var latestWork = work.latest || { message: message, live: live };
      if (currentWork() && work.text !== null && messageText(latestWork.message) !== work.text) {
        processMessage(latestWork.message, expectedChat, latestWork.live).catch(function () {});
      }
    }
  }
  root.__wrAutoTranslateLockChanged = function () {
    if (root.__whatrustLocked) {
      cacheEpoch++; completed.clear(); failed.clear(); swept = Object.create(null); scanning = null; refreshRequested = false; clearPrompt();
      if (mountedInfo) mountedInfo.control.remove();
      mountedInfo = null;
    }
    else refresh();
  };
  async function scanChat(chat, state) {
    var api = root.WPP && root.WPP.chat;
    if (!api || typeof api.getMessages !== "function") return;
    var before = state.cursor || "";
    var seen = Object.create(null);
    var epoch = cacheEpoch;
    var floor = Math.floor(state.since_ms / 1000) * 1000;
    var last = swept[chat];
    var full = !last || last.generation !== state.generation || last.scope !== scopeKey || Date.now() - last.at >= FULL_SCAN_MS || Date.now() < last.at;
    if (!full && !before) floor = Math.max(floor, last.through - SCAN_OVERLAP_MS);
    // A pass that resumes from a cursor has not read the newest messages.
    var fromNewest = !before, settled = true, newest = 0, waiting = Infinity, failureRun = 0;
    function finished() {
      if (!fromNewest) return;
      if (!settled) { delete swept[chat]; return; }
      swept[chat] = { generation: state.generation, scope: scopeKey, through: Math.min(newest || floor, waiting, Date.now()), at: full ? Date.now() : last.at };
    }
    function current() { return !root.__whatrustLocked && syncScope() && epoch === cacheEpoch && states[chat] === state; }
    for (var page = 0; page < 20; page++) {
      if (!current()) return;
      var args = before ? { count: 100, direction: "before", id: before } : { count: 100 };
      var messages = await api.getMessages(chat, args);
      if (!current()) return;
      if (!Array.isArray(messages) || !messages.length) {
        if (state.cursor) await invoke("auto_translate_cursor", { chatId: chat, generation: state.generation, beforeId: null });
        state.cursor = null;
        if (current()) finished();
        return;
      }
      var oldest = null;
      for (var i = 0; i < messages.length; i++) {
        if (!current()) return;
        var item = messages[i], id = messageId(item), at = messageTime(item);
        if (id && at && (!oldest || at < oldest.at)) oldest = { id: id, at: at };
        if (!id || seen[id]) continue;
        seen[id] = true;
        if (at < floor) continue;
        newest = Math.max(newest, at);
        var outcome;
        try {
          outcome = await processMessage(item, chat);
          if (outcome !== "backoff") failureRun = 0;
        } catch (error) {
          // Stop on errors that would hit every message. Otherwise skip this
          // one so that it cannot hold back the messages after it.
          if (GLOBAL_ERRORS.test(errorCode(error)) || ++failureRun >= FAILURE_RUN_LIMIT) throw error;
          outcome = "backoff";
        }
        if (outcome === "retry") settled = false;
        // Keep a failed message in range of the next incremental pass.
        else if (outcome === "backoff") waiting = Math.min(waiting, at);
        // A recent voice note may still be transcribing. Keep it in range.
        else if (outcome === "voice" && Date.now() - at < VOICE_WAIT_MS) waiting = Math.min(waiting, at);
      }
      if (!oldest || oldest.at < floor || oldest.id === before || messages.length < 100) {
        if (state.cursor) await invoke("auto_translate_cursor", { chatId: chat, generation: state.generation, beforeId: null });
        state.cursor = null;
        if (current()) finished();
        return;
      }
      before = oldest.id;
      await invoke("auto_translate_cursor", { chatId: chat, generation: state.generation, beforeId: before });
      if (!current()) return;
      state.cursor = before;
    }
  }
  async function refresh() {
    if (!syncScope()) return;
    if (scanning) { refreshRequested = true; return; }
    if (!root.WPP || !root.WPP.isReady || root.__whatrustLocked) return;
    var scan = scanning = {};
    var revision = stateRevision, epoch = cacheEpoch;
    try {
      var next = await invoke("auto_translate_chats") || Object.create(null);
      if (!syncScope() || revision !== stateRevision || epoch !== cacheEpoch || root.__whatrustLocked) return;
      states = next;
      completed.forEach(function (item, key) {
        var chat = key.slice(0, key.indexOf("\n")), state = states[chat];
        if (!state || !state.enabled || state.generation !== item.generation) completed.delete(key);
      });
      var chats = Object.keys(states);
      for (var i = 0; i < chats.length; i++) {
        try { await scanChat(chats[i], states[chats[i]]); } catch (_) { /* Retry on the next scan. */ }
      }
    } catch (_) { /* Account or app may be locked while it loads. */ }
    finally {
      if (scanning === scan) {
        scanning = null;
        if (refreshRequested) { refreshRequested = false; refresh(); }
      }
    }
  }
  function arm() {
    syncScope();
    var wpp = root.WPP;
    if (wpp && wpp.isReady && typeof wpp.on === "function" && !watched.has(wpp)) {
      try {
        wpp.on("chat.new_message", function (message) {
          if (root.WPP !== wpp) return;
          var id = messageId(message);
          var chat = messageChat(message, id);
          processMessage(message, chat, true).catch(function () {});
        });
        wpp.on("chat.active_chat", function (chat) {
          if (root.WPP !== wpp) return;
          if (typeof root.__whatrustReplacementChatChanged === "function") root.__whatrustReplacementChatChanged(wid(chat && (chat.id || chat)));
        });
        watched.add(wpp);
      } catch (_) {}
    }
    watching = wpp && wpp.isReady && watched.has(wpp) ? wpp : null;
    refresh();
    root.setTimeout(arm, watching ? 30000 : 1000);
  }
  async function setEnabled(chat, enabled) {
    if (root.__whatrustLocked || !syncScope()) throw new Error("account_unavailable");
    var epoch = cacheEpoch;
    function current() { return !root.__whatrustLocked && syncScope() && epoch === cacheEpoch; }
    var boundaryIds = [];
    if (enabled) {
      var api = root.WPP && root.WPP.chat;
      if (!api || typeof api.getMessages !== "function") throw new Error("history_unavailable");
      var before = "";
      for (var page = 0; page < 5; page++) {
        var args = before ? { count: 100, direction: "before", id: before } : { count: 100 };
        var recent = await api.getMessages(chat, args);
        if (!current()) throw new Error("account_unavailable");
        if (!Array.isArray(recent)) throw new Error("history_unavailable");
        var oldest = null;
        recent.forEach(function (item) {
          var id = messageId(item), at = messageTime(item);
          if (id) boundaryIds.push(id);
          if (id && at && (!oldest || at < oldest.at)) oldest = { id: id, at: at };
        });
        if (recent.length < 100 || !oldest || oldest.at < Math.floor(Date.now() / 1000) * 1000) break;
        if (oldest.id === before || page === 4) throw new Error("history_unavailable");
        before = oldest.id;
      }
    }
    if (!current()) throw new Error("account_unavailable");
    var activationMs = Date.now();
    var state = await invoke("auto_translate_set", { chatId: chat, enabled: enabled, offered: true, activationMs: activationMs, boundaryIds: boundaryIds });
    if (!current()) throw new Error("account_unavailable");
    stateRevision++;
    if (state.enabled) states[chat] = state;
    else delete states[chat];
    refresh();
    return state;
  }
  function clearPrompt(request) {
    if (request && promptRequest !== request) return;
    if (promptHost) promptHost.remove();
    promptHost = null; promptChat = ""; promptRequest = null;
  }
  root.__whatrustOfferAutoTranslate = function (chat) {
    if (root.__whatrustLocked || !syncScope() || !chat || promptChat || activeChat() !== chat) return;
    promptChat = chat;
    var request = promptRequest = { epoch: cacheEpoch };
    function current() {
      return !root.__whatrustLocked && syncScope() && promptRequest === request &&
        request.epoch === cacheEpoch && activeChat() === chat;
    }
    invoke("auto_translate_state", { chatId: chat }).then(function (state) {
      if (!current() || !state || state.offered) { clearPrompt(request); return; }
      var host = doc.createElement("div");
      host.setAttribute("role", "dialog");
      host.setAttribute("aria-label", L("Traduzir automaticamente", "Always translate"));
      host.style.cssText = "position:fixed;z-index:100010;right:20px;top:80px;max-width:340px;padding:16px;background:var(--panel-background,#fff);color:var(--primary,#111);border-radius:12px;box-shadow:0 4px 20px #0005;font:14px system-ui";
      var line = doc.createElement("p");
      line.textContent = L("Traduzir automaticamente novas mensagens recebidas nesta conversa?", "Automatically translate new incoming messages in this chat?");
      host.appendChild(line);
      function button(label, enabled) {
        var node = doc.createElement("button");
        node.type = "button";
        node.textContent = label;
        node.style.cssText = "padding:8px;margin-right:8px;cursor:pointer";
        node.addEventListener("click", function () {
          node.disabled = true;
          if (!current()) { clearPrompt(request); return; }
          setEnabled(chat, enabled).then(function () { clearPrompt(request); }).catch(function () { if (current()) node.disabled = false; });
        });
        host.appendChild(node);
      }
      button(L("Traduzir sempre", "Always translate"), true);
      button(L("Agora não", "Not now"), false);
      doc.body.appendChild(host);
      promptHost = host;
    }).catch(function () { clearPrompt(request); });
  };
  function infoInsertionPoint(panel, isGroup) {
    var headings = panel.querySelectorAll ? panel.querySelectorAll("h1,h2,[role=heading]") : [];
    var members = null;
    var about = null;
    for (var i = 0; i < headings.length; i++) {
      if (/^\s*[\d,.]+\s+(?:members|membros|participantes)\s*$/i.test(headings[i].textContent || "")) { members = headings[i]; break; }
      if (/^\s*(?:about|sobre|recado)\s*$/i.test(headings[i].textContent || "")) about = headings[i];
    }
    var items = panel.querySelectorAll("button,[role=button]");
    var description = null;
    var media = null;
    for (var j = 0; j < items.length; j++) {
      var node = items[j];
      var label = [node.textContent, node.getAttribute("aria-label"), node.getAttribute("data-testid")].join(" ");
      if (/group.description|descri(?:ção|cao).*grupo|descri(?:pción|pcion).*grupo/i.test(label)) description = node;
      if (/media,? links and docs|m[ií]dia,? links e docs|m[ií]dia,? links e documentos/i.test(label)) media = node;
    }
    var anchor = isGroup ? members : media;
    var preceding = isGroup ? description : about;
    if (!anchor) return null;
    if (preceding) {
      while (anchor.parentElement && anchor.parentElement !== panel && !anchor.parentElement.contains(preceding)) anchor = anchor.parentElement;
    } else {
      while (anchor.parentElement && anchor.parentElement !== panel && anchor.parentElement.children.length === 1) anchor = anchor.parentElement;
    }
    return anchor.parentElement ? { parent: anchor.parentElement, before: anchor } : null;
  }
  function mountInfo() {
    if (!doc.querySelectorAll || root.__whatrustLocked || !syncScope()) return;
    var chat = activeChat();
    if (promptHost && chat !== promptChat) {
      clearPrompt();
    }
    if (!chat) return;
    var headings = doc.querySelectorAll("h1,h2,[role=heading]");
    for (var i = 0; i < headings.length; i++) {
      var heading = headings[i];
      if (!/^(group info|contact info|dados do grupo|dados do contato|informações do grupo|informações do contato)$/i.test(String(heading.textContent || "").trim())) continue;
      var container = heading.closest('[role="dialog"],[data-testid*="drawer"],[aria-label="Group info"],[aria-label="Contact info"]') || heading.parentElement && heading.parentElement.parentElement;
      if (!container || !container.querySelector) continue;
      var isGroup = /group|grupo/i.test(heading.textContent || "");
      var existing = container.querySelector("[data-wr-auto-translate]");
      if (existing && existing.getAttribute("data-wr-auto-translate") !== chat) existing.remove();
      else if (existing) {
        var desired = infoInsertionPoint(container, isGroup);
        if (desired && !beforeAnchor(existing, desired.before)) desired.parent.insertBefore(existing, desired.before);
        mountedInfo = { chat: chat, panel: container, control: existing, anchor: desired && desired.before,
          awaitingMembers: !desired };
        continue;
      }
      (function (parent, chatId, isGroup) {
        var epoch = cacheEpoch;
        function current() { return !root.__whatrustLocked && syncScope() && epoch === cacheEpoch && activeChat() === chatId; }
        invoke("auto_translate_state", { chatId: chatId }).then(function (state) {
          if (!current() || !parent.isConnected || parent.querySelector("[data-wr-auto-translate]")) return;
          var label = doc.createElement("div");
          label.setAttribute("data-wr-auto-translate", chatId);
          label.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:16px;margin:8px 0;padding:18px 24px;background:var(--panel-background,transparent);color:var(--primary,inherit);font:15px/1.4 system-ui";
          var text = doc.createElement("span");
          text.textContent = L("Traduzir sempre", "Always translate");
          text.style.cssText = "font-weight:600";
          var description = doc.createElement("div");
          description.textContent = L("Traduzir mensagens recebidas nesta conversa", "Translate incoming messages in this chat");
          description.style.cssText = "font-size:13px;font-weight:400;color:var(--secondary,inherit);margin-top:2px";
          text.appendChild(description);
          var toggle = doc.createElement("button");
          toggle.type = "button";
          toggle.setAttribute("role", "switch");
          toggle.setAttribute("aria-label", L("Traduzir sempre", "Always translate"));
          var knob = doc.createElement("span");
          knob.style.cssText = "display:block;width:18px;height:18px;border-radius:50%;background:white;box-shadow:0 1px 3px #0004;transition:transform .15s";
          toggle.appendChild(knob);
          function paint(enabled) {
            toggle.setAttribute("aria-checked", enabled ? "true" : "false");
            toggle.style.cssText = "display:flex;align-items:center;flex:none;width:44px;height:26px;padding:4px;border:0;border-radius:999px;cursor:pointer;background:" + (enabled ? "#00a884" : "#8696a0");
            knob.style.transform = enabled ? "translateX(18px)" : "translateX(0)";
          }
          paint(!!state.enabled);
          toggle.addEventListener("click", function () {
            if (!current() || !label.isConnected) return;
            var previous = toggle.getAttribute("aria-checked") === "true";
            paint(!previous);
            toggle.disabled = true;
            setEnabled(chatId, !previous).catch(function () { paint(previous); }).finally(function () { toggle.disabled = false; });
          });
          label.appendChild(text);
          label.appendChild(toggle);
          var point = infoInsertionPoint(parent, isGroup);
          if (point) point.parent.insertBefore(label, point.before);
          else parent.appendChild(label);
          mountedInfo = { chat: chatId, panel: parent, control: label, anchor: point && point.before, awaitingMembers: !point };
        }).catch(function () {});
      })(container, chat, isGroup);
    }
  }
  if (typeof MutationObserver === "function" && doc.documentElement) {
    var timer = 0;
    new (root.__wrPageObserver || MutationObserver)(function () {
      if (timer || infoIsSettled()) return;
      timer = root.setTimeout(function () { timer = 0; mountInfo(); }, 300);
    }).observe(doc.documentElement, { childList: true, subtree: true, wrIgnore: ["composer", "chats", "messages"], wrVisible: true });
  }
  if (root.__WHATRUST_TEST) root.__whatrustAutoTranslateTest = { refresh: refresh, mountInfo: mountInfo, processMessage: processMessage, setEnabled: setEnabled, arm: arm };
  root.setTimeout(arm, 1000);
})();
