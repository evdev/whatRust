/* Private message bookmarks, scoped to the signed-in account and chat. */
(function (root) {
  "use strict";
  if (!root.location || root.location.origin !== "https://web.whatsapp.com" || /^\/call\/popout\/?$/.test(root.location.pathname)) return;
  const doc = root.document;
  const L = (pt, en) => root.__WR_LANG === "en" ? en : pt;
  let currentKey = "";
  let entries = [];
  let generation = 0;
  let jumpGeneration = 0;
  let lockEpoch = 0;
  let repaintTimer = 0;
  let modal = null;
  let menuContext = null;
  let writes = Promise.resolve();
  const unavailable = new Set();
  const actions = new WeakMap();

  function identity() { return typeof root.__wrMediaAccountIdentity === "function" ? root.__wrMediaAccountIdentity() : ""; }
  function wid(value) {
    if (typeof value === "string") return value;
    if (!value) return "";
    if (value._serialized) return String(value._serialized);
    if (value.user && value.server) return String(value.user) + "@" + String(value.server);
    if (value.id) return wid(value.id);
    const text = String(value);
    return text === "[object Object]" ? "" : text;
  }
  function normalize(value) {
    const raw = wid(value);
    const match = /^([^@:\s]+)(?::\d+)?@(c\.us|s\.whatsapp\.net|lid|g\.us|newsletter)$/.exec(raw);
    return match ? match[1] + "@" + (match[2] === "s.whatsapp.net" ? "c.us" : match[2]) : "";
  }
  function activeChat() {
    try { return normalize(root.WPP.chat.getActiveChat()); } catch (_) { return ""; }
  }
  function key(chat) { const who = identity(); return !root.__whatrustLocked && who && chat ? who + "|" + chat : ""; }
  function inContext(chat, expected) { return !!expected && key(chat) === expected && activeChat() === chat; }
  function token(id) {
    if (typeof id !== "string") return "";
    const match = /^(?:true|false)_[^_]+_(.+)$/.exec(id);
    if (match) {
      const value = match[1].replace(/_[^_@]+@[^_]+$/, "");
      return id.startsWith("true_") ? value.replace(/_out$/, "") : value;
    }
    return /^[0-9A-Za-z]{16,80}$/.test(id) ? id : "";
  }
  function messageParts(id) {
    const match = /^(true|false)_([^_]+)_(.+)$/.exec(id || "");
    if (!match) return null;
    const participant = /_([^_@]+@[^_]+)$/.exec(match[3]);
    return { direction: match[1], chat: match[2], participant: participant ? participant[1] : "" };
  }
  function sameChat(left, right) {
    left = normalize(left); right = normalize(right);
    if (!left || !right) return false;
    if (left === right) return true;
    try {
      const get = root.WPP && root.WPP.chat && root.WPP.chat.get;
      if (typeof get !== "function") return false;
      const a = get.call(root.WPP.chat, left), b = get.call(root.WPP.chat, right);
      const resolvedA = normalize(a), resolvedB = normalize(b);
      return !!resolvedA && resolvedA === resolvedB;
    } catch (_) { return false; }
  }
  function matchesMessage(item, id) {
    if (token(id) !== item.msg_token) return false;
    const row = messageParts(id), saved = messageParts(item.msg_id);
    if (!row) return true;
    if (!sameChat(row.chat, item.chat_id)) return false;
    if (!saved) return true;
    if (row.direction !== saved.direction) return false;
    if (row.participant && saved.participant && !sameChat(row.participant, saved.participant)) return false;
    return true;
  }
  function invoke(action, chat, item, name) {
    const expectedIdentity = identity();
    const epoch = lockEpoch;
    if (!expectedIdentity || !key(chat) || activeChat() !== chat) return Promise.reject(new Error("context_changed"));
    const wpp = root.WPP, model = wpp && wpp.conn;
    const verify = typeof root.__wrVerifyLegacyAccountIdentity === "function" ? root.__wrVerifyLegacyAccountIdentity() : Promise.resolve();
    return Promise.resolve(verify).catch(() => "").then(function () {
      if (lockEpoch !== epoch || !key(chat) || identity() !== expectedIdentity || activeChat() !== chat || root.WPP !== wpp || (wpp && wpp.conn) !== model) throw new Error("context_changed");
      return root.__TAURI__.core.invoke("bookmarks", { request: { action: action, chat_id: chat,
        expected_identity: expectedIdentity,
        msg_token: item ? item.msg_token : null, msg_id: item ? item.msg_id : null, sent_at: item ? item.sent_at || null : null, name: name == null ? null : name } });
    }).then(function (result) {
      if (lockEpoch !== epoch || !key(chat) || identity() !== expectedIdentity || root.WPP !== wpp || (wpp && wpp.conn) !== model) throw new Error("context_changed");
      return result;
    });
  }
  function update(items, chat, requestKey) {
    if (key(chat) !== requestKey || activeChat() !== chat) return false;
    entries = items;
    currentKey = requestKey;
    paint();
    if (menuContext && menuContext.render) menuContext.render();
    return true;
  }
  function refresh(chat) {
    const requestKey = key(chat);
    const seq = ++generation;
    if (!requestKey) return Promise.reject(new Error("identity_unavailable"));
    return invoke("list", chat).then(function (items) {
      if (seq === generation) update(items, chat, requestKey);
      return items;
    });
  }
  function change(action, chat, item, name) {
    const requestKey = key(chat);
    const epoch = lockEpoch;
    ++generation;
    const request = writes.then(function () {
      if (!requestKey || epoch !== lockEpoch || requestKey !== key(chat) || activeChat() !== chat) throw new Error("context_changed");
      return invoke(action, chat, item, name);
    }).then(function (items) {
      if (action === "add" || action === "remove") unavailable.delete(requestKey + "|" + item.msg_token);
      if (requestKey === key(chat) && activeChat() === chat) {
        ++generation;
        update(items, chat, requestKey);
      }
      return items;
    }).catch(function (error) {
      // A pending list was invalidated when this write started. If the write
      // fails, replace that list so existing bookmarks do not stay hidden.
      if (epoch !== lockEpoch) throw new Error("context_changed");
      loadChat(chat, requestKey);
      throw error;
    });
    writes = request.catch(function () {});
    return request;
  }
  function notify(message) {
    const el = doc.createElement("div");
    el.id = "__whatrust_bookmark_notice";
    el.textContent = message;
    el.style.cssText = "position:fixed;z-index:100010;left:50%;bottom:32px;transform:translateX(-50%);background:#233138;color:white;border-radius:8px;padding:10px 16px;font:14px system-ui;box-shadow:0 4px 18px #0005";
    doc.documentElement.appendChild(el);
    setTimeout(function () { el.remove(); }, 4000);
  }
  function fail(error) {
    const text = String(error && error.message || error || "");
    if (text.includes("context_changed")) return;
    notify(text.includes("already_bookmarked") ? L("Esta mensagem já tem um marcador.", "This message already has a bookmark.") : L("Não foi possível salvar o marcador.", "Could not save the bookmark."));
  }
  function button(label, action) {
    const node = doc.createElement("button");
    node.type = "button";
    node.textContent = label;
    node.setAttribute("data-wr-bookmark-action", "1");
    node.style.cssText = "box-sizing:border-box;border:0;border-radius:6px;padding:7px 9px;background:transparent;color:inherit;font:13px system-ui;cursor:pointer;text-align:start";
    actions.set(node, action);
    return node;
  }
  function dispatch(event) {
    if (event.type === "click" && event.detail !== 0) return;
    if (event.type === "pointerdown" && event.button !== 0) return;
    const path = event.composedPath ? event.composedPath() : [event.target];
    const node = path.find(function (el) { return actions.has(el); });
    if (!node) return;
    event.preventDefault(); event.stopPropagation();
    if (event.type === "pointerdown" && node.focus) node.focus({ preventScroll: true });
    actions.get(node)();
  }
  root.addEventListener("pointerdown", dispatch, true);
  root.addEventListener("click", dispatch, true);
  root.addEventListener("keydown", function (event) {
    if (modal && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeModal(); }
  }, true);

  function closeModal() {
    if (!modal) return;
    let focus = modal.restoreFocus;
    const target = modal.restoreToken;
    modal.remove(); modal = null;
    if ((!focus || !focus.isConnected) && target) {
      focus = Array.from(doc.querySelectorAll("[data-wr-bookmark-rename]")).find(function (node) {
        return node.getAttribute("data-wr-bookmark-rename") === target;
      });
    }
    if (focus && focus.isConnected && focus.focus) focus.focus({ preventScroll: true });
  }
  function editName(chat, item, isNew, done) {
    closeModal();
    const captured = key(chat);
    const overlay = doc.createElement("div");
    modal = overlay;
    overlay.id = "__whatrust_bookmark_dialog";
    overlay.restoreFocus = doc.activeElement;
    overlay.restoreToken = item.msg_token;
    overlay.style.cssText = "position:fixed;inset:0;z-index:100009;background:#0008;display:flex;align-items:center;justify-content:center;padding:20px";
    const form = doc.createElement("form");
    form.setAttribute("role", "dialog"); form.setAttribute("aria-modal", "true");
    form.setAttribute("aria-label", isNew ? L("Nome do marcador", "Bookmark name") : L("Renomear marcador", "Rename bookmark"));
    form.style.cssText = "box-sizing:border-box;background:#233138;color:#e9edef;padding:20px;border-radius:12px;width:min(360px,100%);font:14px system-ui;box-shadow:0 8px 32px #0006";
    const label = doc.createElement("label");
    label.textContent = isNew ? L("Nome do marcador", "Bookmark name") : L("Renomear marcador", "Rename bookmark");
    label.htmlFor = "__wr_bookmark_name";
    const input = doc.createElement("input");
    input.id = label.htmlFor; input.required = true; input.maxLength = 100; input.value = isNew ? "" : item.name;
    input.style.cssText = "box-sizing:border-box;display:block;margin:12px 0;width:100%;padding:10px;border:1px solid #8696a0;border-radius:6px;font:14px system-ui";
    const error = doc.createElement("div"); error.setAttribute("role", "alert");
    const cancel = button(L("Cancelar", "Cancel"), closeModal);
    const save = doc.createElement("button"); save.type = "submit"; save.textContent = L("Salvar", "Save");
    save.style.cssText = "border:0;border-radius:6px;padding:8px 14px;background:#008069;color:white;cursor:pointer";
    form.append(label, input, error, cancel, save); overlay.appendChild(form); doc.documentElement.appendChild(overlay);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      const name = input.value.trim();
      if (!name) { error.textContent = L("Digite um nome.", "Enter a name."); input.focus(); return; }
      if (captured !== key(chat) || activeChat() !== chat) { closeModal(); return; }
      save.disabled = true;
      change(isNew ? "add" : "rename", chat, item, name).then(function () {
        if (done) done();
        if (modal === overlay) closeModal();
      }).catch(function (err) {
        if (modal !== overlay) return;
        save.disabled = false;
        error.textContent = String(err).includes("already_bookmarked") ? L("Esta mensagem já tem um marcador.", "This message already has a bookmark.") : L("Não foi possível salvar.", "Could not save.");
      });
    });
    overlay.addEventListener("keydown", function (event) { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeModal(); } });
    input.focus(); input.select();
  }
  function remove(chat, item, done) { change("remove", chat, item).then(function () { if (done) done(); }).catch(fail); }
  function rows() {
    const main = doc.getElementById("main");
    return main ? Array.from(main.querySelectorAll("[data-id]")) : [];
  }
  function findRow(item) { return rows().find(function (row) { return matchesMessage(item, row.getAttribute("data-id")); }); }
  function deleted(item) {
    try {
      const chat = root.WPP.chat.getActiveChat();
      const collection = chat && chat.msgs;
      const models = collection && (typeof collection.getModelsArray === "function" ? collection.getModelsArray() : collection.models || collection._models) || [];
      const message = models.find(function (model) {
        const id = model && model.id;
        return id && matchesMessage(item, wid(id));
      });
      const fields = message && (message.attributes || message);
      return !!(message && (message.isRevoked || message.type === "revoked" || fields.isRevoked || fields.type === "revoked"));
    } catch (_) { return false; }
  }
  function sentAt(item) {
    if (item.sent_at) return item.sent_at;
    try {
      const chat = root.WPP.chat.getActiveChat();
      const collection = chat && chat.msgs;
      const models = collection && (typeof collection.getModelsArray === "function" ? collection.getModelsArray() : collection.models || collection._models) || [];
      const message = models.find(function (model) { return model && model.id && matchesMessage(item, wid(model.id)); });
      const fields = message && (message.attributes || message);
      let time = Number(message && (message.t || message.timestamp) || fields && (fields.t || fields.timestamp) || 0);
      if (time > 0 && time < 1e12) time *= 1000;
      return time > 0 && time <= 253402300799999 ? time : 0;
    } catch (_) { return 0; }
  }
  // Older bookmarks may only contain the row's bare token. Group message keys
  // also need the sender, so recover the real key from WhatsApp's history.
  async function historyKey(chat, item, wpp, current) {
    if (!wpp || !wpp.chat) return "";
    function keyOf(message) {
      const id = message && (message.id || (message.attributes && message.attributes.id));
      const full = wid(id);
      return /^(true|false)_/.test(full) && matchesMessage(item, full) ? full : "";
    }
    try {
      const model = wpp.chat.getActiveChat();
      const collection = model && model.msgs;
      const loaded = collection && (typeof collection.getModelsArray === "function" ? collection.getModelsArray() : collection.models || collection._models) || [];
      for (const message of loaded) { const id = keyOf(message); if (id) return id; }
    } catch (_) {}
    if (typeof wpp.chat.getMessages !== "function") return "";
    const deadline = Date.now() + 20000;
    let cursor = "", cursorAt = Infinity;
    for (let page = 0; page < 250 && Date.now() < deadline; page++) {
      if (!current()) return "";
      let timer, batch;
      try {
        const options = cursor ? { count: 100, direction: "before", id: cursor } : { count: 100 };
        batch = await Promise.race([
          Promise.resolve().then(function () { return wpp.chat.getMessages(chat, options); }),
          new Promise(function (_, reject) { timer = setTimeout(function () { reject(new Error("timeout")); }, Math.min(5000, Math.max(1, deadline - Date.now()))); })
        ]);
      } catch (_) { return ""; } finally { clearTimeout(timer); }
      if (!current() || !Array.isArray(batch) || !batch.length) return "";
      let oldest = "", oldestAt = Infinity;
      for (const message of batch) {
        const found = keyOf(message);
        if (found) return found;
        const fields = message && (message.attributes || message);
        const at = Number(message && (message.t || message.timestamp) || fields && (fields.t || fields.timestamp) || 0);
        const id = wid(message && (message.id || fields && fields.id));
        if (id && at && at < oldestAt) { oldest = id; oldestAt = at; }
      }
      if (!oldest || oldest === cursor || oldestAt > cursorAt) return "";
      cursor = oldest; cursorAt = oldestAt;
    }
    return "";
  }
  function jump(chat, item, captured, close) {
    const seq = ++jumpGeneration, wpp = root.WPP;
    const current = () => seq === jumpGeneration && root.WPP === wpp && inContext(chat, captured);
    if (!inContext(chat, captured)) { watch(); return; }
    const targetKey = captured + "|" + item.msg_token;
    if (close) close();
    function show() {
      if (!current()) return false;
      if (deleted(item)) return false;
      const row = findRow(item);
      if (!row) return false;
      unavailable.delete(targetKey);
      const card = Array.from(row.children).find(function (child) { return child.getAttribute("data-wr-bookmark-card") === item.msg_token; });
      (card || row).scrollIntoView({ block: "center", behavior: "smooth" });
      return true;
    }
    if (deleted(item)) { unavailable.add(targetKey); notify(L("Mensagem indisponível. O marcador foi mantido.", "Message unavailable. The bookmark was kept.")); return; }
    if (show()) return;
    if (!wpp || !wpp.isReady || !wpp.chat || typeof wpp.chat.openChatAt !== "function") { unavailable.add(targetKey); notify(L("Mensagem indisponível. Tente novamente.", "Message unavailable. Try again.")); return; }
    const ids = [];
    if (/^(true|false)_/.test(item.msg_id)) ids.push(item.msg_id);
    ids.push("false_" + chat + "_" + item.msg_token, "true_" + chat + "_" + item.msg_token);
    (async function () {
      async function tryIds(candidates) {
        for (const id of [...new Set(candidates)]) {
          if (!current()) return false;
          try {
            let timer;
            const opened = await Promise.race([
              Promise.resolve().then(function () { return wpp.chat.openChatAt(chat, id); }),
              new Promise(function (_, reject) { timer = setTimeout(function () { reject(new Error("timeout")); }, 5000); })
            ]).finally(function () { clearTimeout(timer); });
            if (opened === false && !show()) continue;
            for (let i = 0; i < 12; i++) {
              if (show()) return true;
              if (!current()) return false;
              await new Promise(function (resolve) { setTimeout(resolve, 250); });
            }
          } catch (_) {}
        }
        return false;
      }
      if (await tryIds(ids)) return;
      if (!current()) return;
      const recovered = await historyKey(chat, item, wpp, current);
      if (recovered && !ids.includes(recovered) && await tryIds([recovered])) return;
      if (current()) { unavailable.add(targetKey); notify(L("Mensagem indisponível. O marcador foi mantido.", "Message unavailable. The bookmark was kept.")); }
    })();
  }
  function preserveScroll(row, change) {
    const main = doc.getElementById("main");
    let scroller = row.parentElement;
    while (scroller && scroller !== main) {
      const overflow = root.getComputedStyle(scroller).overflowY;
      if ((overflow === "auto" || overflow === "scroll" || overflow === "overlay") && scroller.scrollHeight > scroller.clientHeight) break;
      scroller = scroller.parentElement;
    }
    if (!scroller || !scroller.clientHeight) { change(); return; }
    const rowTop = row.getBoundingClientRect().top;
    const above = rowTop < scroller.getBoundingClientRect().top;
    const oldHeight = scroller.scrollHeight;
    const oldScrollTop = scroller.scrollTop;
    change();
    if (above) scroller.scrollTop = oldScrollTop + scroller.scrollHeight - oldHeight;
  }
  function paint() {
    const chat = activeChat();
    const main = doc.getElementById("main");
    if (!main) return;
    const valid = currentKey && currentKey === key(chat);
    if (valid && root.__whatrustPageBusy && root.__whatrustPageBusy()) return;
    const byToken = new Map((valid ? entries : []).map(function (item) { return [item.msg_token, item]; }));
    main.querySelectorAll("[data-wr-bookmark-card]").forEach(function (card) {
      const parent = card.parentElement;
      const item = parent && byToken.get(token(parent.getAttribute("data-id")));
      if (!item || !matchesMessage(item, parent.getAttribute("data-id")) || card.getAttribute("data-wr-bookmark-card") !== item.msg_token || card.getAttribute("data-wr-bookmark-name") !== item.name || card.getAttribute("data-wr-bookmark-lang") !== (root.__WR_LANG || "")) {
        if (parent) preserveScroll(parent, function () { card.remove(); });
        else card.remove();
      }
    });
    if (!valid) return;
    const seen = new Set();
    rows().forEach(function (row) {
      const item = byToken.get(token(row.getAttribute("data-id")));
      if (!item || !matchesMessage(item, row.getAttribute("data-id")) || seen.has(item.msg_token)) return;
      seen.add(item.msg_token);
      if (Array.from(row.children).some(function (child) { return child.getAttribute("data-wr-bookmark-card") === item.msg_token; })) return;
      const card = doc.createElement("div");
      card.setAttribute("data-wr-bookmark-card", item.msg_token);
      card.setAttribute("data-wr-bookmark-name", item.name);
      card.setAttribute("data-wr-bookmark-lang", root.__WR_LANG || "");
      card.style.cssText = "box-sizing:border-box;display:flex;align-items:center;gap:8px;margin:5px auto;padding:5px 8px;width:fit-content;max-width:90%;border-radius:8px;background:#d9f3e6;color:#174737;font:13px system-ui";
      const icon = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
      icon.setAttribute("viewBox", "0 0 24 24"); icon.setAttribute("width", "16"); icon.setAttribute("height", "16"); icon.setAttribute("aria-hidden", "true"); icon.style.flex = "none";
      const shape = doc.createElementNS("http://www.w3.org/2000/svg", "path"); shape.setAttribute("d", "M6 3h12v18l-6-4-6 4z"); shape.setAttribute("fill", "none"); shape.setAttribute("stroke", "currentColor"); shape.setAttribute("stroke-width", "2"); shape.setAttribute("stroke-linejoin", "round"); icon.appendChild(shape);
      const name = doc.createElement("span"); name.textContent = item.name; name.style.cssText = "min-width:0;overflow-wrap:anywhere;font-weight:700";
      const captured = currentKey;
      const rename = button(L("Renomear", "Rename"), function () {
        if (inContext(chat, captured)) editName(chat, item, false); else watch();
      });
      rename.setAttribute("data-wr-bookmark-rename", item.msg_token);
      const controls = doc.createElement("div"); controls.style.cssText = "display:flex;flex-direction:column;align-items:stretch;flex:none";
      const removeButton = button(L("Remover", "Remove"), function () {
        if (inContext(chat, captured)) remove(chat, item); else watch();
      });
      [rename, removeButton].forEach(function (control) { control.style.cssText += ";font-size:10px;line-height:1.2;padding:3px 5px"; });
      controls.append(rename, removeButton); card.append(icon, name, controls);
      preserveScroll(row, function () { row.insertBefore(card, row.firstChild); });
    });
  }
  function schedulePaint() { if (!repaintTimer) repaintTimer = setTimeout(function () { repaintTimer = 0; paint(); }, 200); }
  function loadChat(chat, expected) {
    if (currentKey !== expected || !inContext(chat, expected)) return;
    const epoch = lockEpoch;
    refresh(chat).catch(function () { setTimeout(function () { if (epoch === lockEpoch) loadChat(chat, expected); }, 2000); });
  }
  function watch() {
    const chat = activeChat(); const next = key(chat);
    if (next === currentKey) { schedulePaint(); return; }
    currentKey = next; entries = []; ++generation; ++jumpGeneration; closeModal();
    if (menuContext) {
      const context = menuContext; menuContext = null;
      if (context.panel.isConnected && context.host.style.display !== "none") context.close();
    }
    paint();
    if (next) loadChat(chat, next);
  }
  root.__wrBookmarkAdd = function (extract, chatId) {
    const chat = normalize(chatId), msgId = extract.msg_id || "";
    let msgToken = extract.msg_token;
    if (msgId.startsWith("true_") && msgToken === token(msgId) + "_out") msgToken = token(msgId);
    const item = { chat_id: chat, msg_token: msgToken, msg_id: msgId };
    const epoch = Number(extract.msg_epoch);
    item.sent_at = Number.isFinite(epoch) && epoch > 0 && epoch <= 253402300799999 ? Math.round(epoch) : sentAt(item) || null;
    if (!chat || activeChat() !== chat || !key(chat) || !item.msg_token) return;
    editName(chat, item, true);
  };
  root.__wrBookmarkMenu = function (host, chatInfo, back, close, resize) {
    const chat = normalize(chatInfo && chatInfo.id), captured = key(chat);
    const panel = doc.createElement("div"); panel.style.cssText = "box-sizing:border-box;width:100%;padding:6px;max-height:60vh;overflow:auto"; host.appendChild(panel);
    menuContext = { close: close, panel: panel, host: host };
    function leave() { menuContext = null; close(); }
    function backButton() { return button(L("← Voltar", "← Back"), function () { menuContext = null; back(); }); }
    function render() {
      if (!panel.isConnected || captured !== key(chat) || activeChat() !== chat) return;
      const restoreFocus = panel.contains(doc.activeElement);
      panel.replaceChildren();
      const backControl = backButton();
      panel.appendChild(backControl);
      const title = doc.createElement("div"); title.textContent = L("Marcadores", "Bookmarks"); title.style.cssText = "padding:8px;font-weight:600"; panel.appendChild(title);
      if (!entries.length) { const empty = doc.createElement("div"); empty.textContent = L("Nenhum marcador nesta conversa.", "No bookmarks in this chat."); empty.style.padding = "8px"; panel.appendChild(empty); }
      entries.forEach(function (item) {
        const line = doc.createElement("div"); line.style.cssText = "border-top:1px solid #8696a044;padding:4px 0";
        const open = button(item.name, function () { jump(chat, item, captured, leave); }); open.style.cssText += ";display:block;width:100%;overflow-wrap:anywhere;font-weight:600";
        line.appendChild(open);
        const sent = sentAt(item);
        if (sent) {
          const date = doc.createElement("div"); date.textContent = new Date(sent).toLocaleDateString(); date.style.cssText = "padding:0 9px;font-size:12px;opacity:.7"; line.appendChild(date);
        }
        if (deleted(item) || unavailable.has(captured + "|" + item.msg_token)) {
          const status = doc.createElement("div"); status.textContent = L("Mensagem indisponível. Tente novamente.", "Message unavailable. Try again."); status.style.cssText = "padding:0 9px;font-size:12px"; line.appendChild(status);
        }
        const rename = button(L("Renomear", "Rename"), function () {
          if (inContext(chat, captured)) editName(chat, item, false, render); else watch();
        });
        rename.setAttribute("data-wr-bookmark-rename", item.msg_token);
        const controls = doc.createElement("div"); controls.style.cssText = "display:flex;flex-direction:column;align-items:flex-start";
        const removeButton = button(L("Remover", "Remove"), function () {
          if (inContext(chat, captured)) remove(chat, item, render); else watch();
        });
        [rename, removeButton].forEach(function (control) { control.style.cssText += ";font-size:10px;line-height:1.2;padding:3px 9px"; });
        controls.append(rename, removeButton); line.appendChild(controls);
        panel.appendChild(line);
      });
      if (resize) resize();
      if (restoreFocus) backControl.focus({ preventScroll: true });
    }
    menuContext.render = render;
    if (!captured || activeChat() !== chat) { close(); return; }
    function load() {
      panel.replaceChildren();
      const backControl = backButton();
      panel.appendChild(backControl);
      backControl.focus({ preventScroll: true });
      const status = doc.createElement("div"); status.textContent = L("Carregando…", "Loading…"); status.style.padding = "8px"; panel.appendChild(status);
      refresh(chat).then(render).catch(function () {
        if (!panel.isConnected || !inContext(chat, captured)) return;
        status.textContent = L("Não foi possível carregar os marcadores.", "Could not load bookmarks.");
        panel.appendChild(button(L("Tentar novamente", "Try again"), load));
        if (resize) resize();
      });
    }
    load();
  };
  root.addEventListener("whatrust-legacy-identity-verified", function () {
    const chat = activeChat();
    if (chat && identity()) refresh(chat).catch(function () {});
  });
  root.__wrBookmarksLockChanged = function () {
    ++lockEpoch;
    ++generation;
    ++jumpGeneration;
    writes = Promise.resolve();
    watch();
  };
  const previousRelang = root.__wrRelang;
  root.__wrRelang = function () {
    if (typeof previousRelang === "function") previousRelang();
    schedulePaint();
  };
  if (typeof MutationObserver === "function") new MutationObserver(schedulePaint).observe(doc.documentElement, { childList: true, subtree: true });
  setInterval(watch, 1000); watch();
})(window);
