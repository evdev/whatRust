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
  var scanning = false;
  var watching = false;
  var promptChat = "";
  var promptHost = null;
  var mountedInfo = null;

  function beforeAnchor(control, anchor) {
    if (!anchor || control.parentElement !== anchor.parentElement) return false;
    for (var next = control.nextElementSibling; next; next = next.nextElementSibling) if (next === anchor) return true;
    return false;
  }

  function infoIsSettled() {
    var item = mountedInfo;
    if (!item || item.chat !== activeChat() || !item.control.isConnected || !item.panel.isConnected || item.awaitingMembers) return false;
    return !item.anchor || (item.anchor.isConnected && beforeAnchor(item.control, item.anchor));
  }

  function L(pt, en) { return root.__WR_LANG === "en" ? en : pt; }
  function invoke(command, args) {
    var core = root.__TAURI__ && root.__TAURI__.core;
    return core && core.invoke ? core.invoke(command, args || {}) : Promise.reject(new Error("unavailable"));
  }
  function wid(value) {
    if (!value) return "";
    return typeof value === "string" ? value : value._serialized || "";
  }
  function activeChat() {
    try { return wid(root.WPP.chat.getActiveChat().id); } catch (_) { return ""; }
  }
  function messageId(message) {
    return wid(message && (message.id || (message.attributes && message.attributes.id)));
  }
  function messageChat(message, id) {
    var match = /^(?:true|false)_([^_]+@[^_]+)_/.exec(id);
    return match ? match[1] : wid(message && message.id && message.id.remote) || wid(message && message.chat && message.chat.id);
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
  async function processMessage(message, expectedChat, live) {
    if (root.__whatrustLocked) return;
    var id = messageId(message);
    if (!incoming(message, id)) return;
    var chat = messageChat(message, id);
    var state = states[chat];
    var at = messageTime(message);
    if (!state || !state.enabled || chat !== expectedChat || !at || at < Math.floor(state.since_ms / 1000) * 1000) return;
    var key = chat + "\n" + id;
    if (pending[key]) return;
    pending[key] = true;
    var epoch = cacheEpoch;
    try {
      var text = messageText(message);
      if (text === null) text = await invoke("voice_transcript_text", { id: id });
      if (!text || !String(text).trim()) return;
      text = String(text);
      var cached = completed.get(key);
      if (cached && cached.generation === state.generation && cached.text === text) return;
      if (cached) completed.delete(key);
      var result = await invoke("auto_translate_message", { chatId: chat, id: id, text: text, timestampMs: at });
      var current = states[chat];
      if (result && result.done && !root.__whatrustLocked && epoch === cacheEpoch && current && current.enabled && current.generation === state.generation && text.length <= COMPLETED_TEXT_LIMIT) {
        if (completed.has(key)) completed.delete(key);
        // Catch-up visits older pages repeatedly. Once full, preserve the
        // newest working set instead of evicting it on every historical scan.
        if (live && completed.size >= COMPLETED_LIMIT) completed.delete(completed.keys().next().value);
        if (completed.size < COMPLETED_LIMIT) completed.set(key, { generation: state.generation, text: text });
      }
      if (result && result.translation && !root.__whatrustLocked && epoch === cacheEpoch && current && current.enabled && current.generation === state.generation && typeof root.__whatrustTranslationChanged === "function") root.__whatrustTranslationChanged(chat, id, result.translation);
    } finally {
      delete pending[key];
    }
  }
  root.__wrAutoTranslateLockChanged = function () {
    if (root.__whatrustLocked) { cacheEpoch++; completed.clear(); }
  };
  async function scanChat(chat, state) {
    var api = root.WPP && root.WPP.chat;
    if (!api || typeof api.getMessages !== "function") return;
    var before = state.cursor || "";
    var seen = Object.create(null);
    for (var page = 0; page < 20; page++) {
      var args = before ? { count: 100, direction: "before", id: before } : { count: 100 };
      var messages = await api.getMessages(chat, args);
      if (!Array.isArray(messages) || !messages.length) {
        if (state.cursor) await invoke("auto_translate_cursor", { chatId: chat, generation: state.generation, beforeId: null });
        state.cursor = null;
        return;
      }
      var oldest = null;
      for (var i = 0; i < messages.length; i++) {
        var item = messages[i], id = messageId(item), at = messageTime(item);
        if (id && at && (!oldest || at < oldest.at)) oldest = { id: id, at: at };
        if (!id || seen[id]) continue;
        seen[id] = true;
        await processMessage(item, chat);
      }
      if (!oldest || oldest.at < Math.floor(state.since_ms / 1000) * 1000 || oldest.id === before || messages.length < 100) {
        if (state.cursor) await invoke("auto_translate_cursor", { chatId: chat, generation: state.generation, beforeId: null });
        state.cursor = null;
        return;
      }
      before = oldest.id;
      await invoke("auto_translate_cursor", { chatId: chat, generation: state.generation, beforeId: before });
      state.cursor = before;
    }
  }
  async function refresh() {
    if (scanning || !root.WPP || !root.WPP.isReady || root.__whatrustLocked) return;
    scanning = true;
    try {
      states = await invoke("auto_translate_chats") || Object.create(null);
      completed.forEach(function (item, key) {
        var chat = key.slice(0, key.indexOf("\n")), state = states[chat];
        if (!state || !state.enabled || state.generation !== item.generation) completed.delete(key);
      });
      var chats = Object.keys(states);
      for (var i = 0; i < chats.length; i++) {
        try { await scanChat(chats[i], states[chats[i]]); } catch (_) { /* Retry on the next scan. */ }
      }
    } catch (_) { /* Account or app may be locked while it loads. */ }
    finally { scanning = false; }
  }
  function arm() {
    if (!watching && root.WPP && root.WPP.isReady && typeof root.WPP.on === "function") {
      try {
        root.WPP.on("chat.new_message", function (message) {
          var id = messageId(message);
          var chat = messageChat(message, id);
          processMessage(message, chat, true).catch(function () {});
        });
        root.WPP.on("chat.active_chat", function (chat) {
          if (typeof root.__whatrustReplacementChatChanged === "function") root.__whatrustReplacementChatChanged(wid(chat && (chat.id || chat)));
        });
        watching = true;
      } catch (_) {}
    }
    refresh();
    root.setTimeout(arm, watching ? 30000 : 1000);
  }
  async function setEnabled(chat, enabled) {
    var boundaryIds = [];
    if (enabled) {
      var api = root.WPP && root.WPP.chat;
      if (!api || typeof api.getMessages !== "function") throw new Error("history_unavailable");
      var before = "";
      for (var page = 0; page < 5; page++) {
        var args = before ? { count: 100, direction: "before", id: before } : { count: 100 };
        var recent = await api.getMessages(chat, args);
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
    var activationMs = Date.now();
    var state = await invoke("auto_translate_set", { chatId: chat, enabled: enabled, offered: true, activationMs: activationMs, boundaryIds: boundaryIds });
    if (state.enabled) states[chat] = state;
    else delete states[chat];
    refresh();
    return state;
  }
  root.__whatrustOfferAutoTranslate = function (chat) {
    if (!chat || promptChat || activeChat() !== chat) return;
    promptChat = chat;
    invoke("auto_translate_state", { chatId: chat }).then(function (state) {
      if (!state || state.offered || activeChat() !== chat) { promptChat = ""; return; }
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
          if (activeChat() !== chat) { host.remove(); promptHost = null; promptChat = ""; return; }
          setEnabled(chat, enabled).then(function () { host.remove(); promptHost = null; promptChat = ""; }).catch(function () { node.disabled = false; });
        });
        host.appendChild(node);
      }
      button(L("Traduzir sempre", "Always translate"), true);
      button(L("Agora não", "Not now"), false);
      doc.body.appendChild(host);
      promptHost = host;
    }).catch(function () { promptChat = ""; });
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
    if (!doc.querySelectorAll || root.__whatrustLocked) return;
    var chat = activeChat();
    if (promptHost && chat !== promptChat) {
      promptHost.remove();
      promptHost = null;
      promptChat = "";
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
        invoke("auto_translate_state", { chatId: chatId }).then(function (state) {
          if (!parent.isConnected || activeChat() !== chatId || parent.querySelector("[data-wr-auto-translate]")) return;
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
    new MutationObserver(function () {
      if (timer || infoIsSettled()) return;
      timer = root.setTimeout(function () { timer = 0; mountInfo(); }, 300);
    }).observe(doc.documentElement, { childList: true, subtree: true });
  }
  if (root.__WHATRUST_TEST) root.__whatrustAutoTranslateTest = { refresh: refresh, mountInfo: mountInfo, processMessage: processMessage };
  root.setTimeout(arm, 1000);
})();
