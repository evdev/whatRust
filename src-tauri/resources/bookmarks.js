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
  let renaming = null;
  let writes = Promise.resolve();
  const unavailable = new Set();
  const actions = new WeakMap();
  // Ids the last request treated as one direct chat.
  let oneChat = [];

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
    if (oneChat.includes(left) && oneChat.includes(right)) return true;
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
  // The other id (phone or LID) of a direct chat, so a bookmark saved under
  // one is still listed when WhatsApp opens the chat under the other.
  function chatAliases(chat) {
    const found = [];
    const other = /@c\.us$/.test(chat) ? /@lid$/ : /@lid$/.test(chat) ? /@c\.us$/ : null;
    if (!other) return Promise.resolve(found);
    function add(source) {
      if (!source) return;
      [source.id, source.lid, source.phoneNumber].forEach(function (value) {
        const id = normalize(value);
        if (other.test(id) && !found.includes(id)) found.push(id);
      });
    }
    try { const model = root.WPP.chat.get(chat); add(model); add(model && model.contact); } catch (_) {}
    const contact = root.WPP && root.WPP.contact;
    if (found.length || !contact || typeof contact.getPnLidEntry !== "function") return Promise.resolve(found);
    let timer;
    return Promise.race([
      Promise.resolve().then(function () { return contact.getPnLidEntry(chat); }),
      new Promise(function (resolve) { timer = setTimeout(resolve, 1000); })
    ]).then(add).catch(function () {}).then(function () { clearTimeout(timer); return found; });
  }
  function invoke(action, chat, item, name) {
    const expectedIdentity = identity();
    const epoch = lockEpoch;
    if (!expectedIdentity || !key(chat) || activeChat() !== chat) return Promise.reject(new Error("context_changed"));
    const wpp = root.WPP, model = wpp && wpp.conn;
    const verify = typeof root.__wrVerifyLegacyAccountIdentity === "function" ? root.__wrVerifyLegacyAccountIdentity() : Promise.resolve();
    return Promise.resolve(verify).catch(() => "").then(function () { return chatAliases(chat); }).then(function (aliases) {
      if (lockEpoch !== epoch || !key(chat) || identity() !== expectedIdentity || activeChat() !== chat || root.WPP !== wpp || (wpp && wpp.conn) !== model) throw new Error("context_changed");
      oneChat = aliases.length ? [chat].concat(aliases) : [];
      return root.__TAURI__.core.invoke("bookmarks", { request: { action: action, chat_id: chat, chat_aliases: aliases,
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
  function svgIcon(path, size, filled) {
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText = "flex:none;display:block;width:" + size + "px;height:" + size + "px";
    const shape = doc.createElementNS("http://www.w3.org/2000/svg", "path");
    shape.setAttribute("d", path);
    if (filled) shape.setAttribute("fill", "currentColor");
    else {
      shape.setAttribute("fill", "none");
      shape.setAttribute("stroke", "currentColor");
      shape.setAttribute("stroke-width", "2");
      shape.setAttribute("stroke-linecap", "round");
      shape.setAttribute("stroke-linejoin", "round");
    }
    svg.appendChild(shape);
    return svg;
  }
  function menuStyles() {
    if (doc.getElementById("__whatrust_bookmark_menu_style")) return;
    const style = doc.createElement("style");
    style.id = "__whatrust_bookmark_menu_style";
    style.textContent = [
      "[data-wr-bookmark-menu] [data-wr-bookmark-row],[data-wr-bookmark-menu] [data-wr-bookmark-back],[data-wr-bookmark-menu] [data-wr-bookmark-tool]{transition:background .12s ease,color .12s ease}",
      "[data-wr-bookmark-menu] [data-wr-bookmark-row]:hover{background:#8696a022!important}",
      "[data-wr-bookmark-menu] [data-wr-bookmark-back]:hover,[data-wr-bookmark-menu] [data-wr-bookmark-back]:focus-visible,[data-wr-bookmark-menu] [data-wr-bookmark-tool]:hover,[data-wr-bookmark-menu] [data-wr-bookmark-tool]:focus-visible{background:#8696a033!important}",
      "[data-wr-bookmark-menu] [data-wr-bookmark-remove]:hover,[data-wr-bookmark-menu] [data-wr-bookmark-remove]:focus-visible{background:#e5484d1f!important;color:#e11d48!important}",
      "[data-wr-bookmark-menu] [data-wr-bookmark-open]:focus-visible,[data-wr-bookmark-menu] [data-wr-bookmark-back]:focus-visible,[data-wr-bookmark-menu] [data-wr-bookmark-tool]:focus-visible{outline:2px solid #1daa61;outline-offset:-2px}",
      "[data-wr-bookmark-menu] [data-wr-bookmark-retry]:hover{background:#8696a022!important}",
      "@media (prefers-reduced-motion:reduce){[data-wr-bookmark-menu] [data-wr-bookmark-row],[data-wr-bookmark-menu] [data-wr-bookmark-back],[data-wr-bookmark-menu] [data-wr-bookmark-tool]{transition:none}}"
    ].join("");
    doc.documentElement.appendChild(style);
  }
  let tooltipTarget = null;
  function themeColors() {
    let dark = false;
    try {
      if (root.matchMedia) dark = !!root.matchMedia("(prefers-color-scheme: dark)").matches;
      const sample = doc.querySelector("#main header") || doc.getElementById("main") || doc.body;
      const bg = sample ? root.getComputedStyle(sample).backgroundColor || "" : "";
      const nums = bg.match(/[\d.]+/g);
      const alpha = nums && nums.length >= 4 ? Number(nums[3]) : 1;
      if (nums && nums.length >= 3 && alpha > 0.5) {
        const lum = (Number(nums[0]) * 299 + Number(nums[1]) * 587 + Number(nums[2]) * 114) / 1000;
        dark = lum < 140;
      }
    } catch (_) {}
    return dark
      ? { bg: "#233138", fg: "#e9edef", field: "#2a3942", line: "#8696a0", danger: "#ff8b8b" }
      : { bg: "#ffffff", fg: "#111b21", field: "#ffffff", line: "#d1d7db", danger: "#c0392b" };
  }
  function hideTooltip(button) {
    if (button && tooltipTarget !== button) return;
    const tip = doc.getElementById("__whatrust_bookmark_tooltip");
    if (tip) tip.style.display = "none";
    if (tooltipTarget) tooltipTarget.removeAttribute("aria-describedby");
    tooltipTarget = null;
  }
  function showTooltip(button) {
    const label = button.getAttribute("aria-label") || "";
    if (!label || !button.isConnected) return;
    let tip = doc.getElementById("__whatrust_bookmark_tooltip");
    if (!tip) {
      tip = doc.createElement("div");
      tip.id = "__whatrust_bookmark_tooltip";
      tip.setAttribute("role", "tooltip");
      tip.style.cssText = "position:fixed;z-index:100008;display:none;pointer-events:none;max-width:220px;padding:6px 9px;border-radius:6px;background:#111b21;color:#fff;font:12px/1.3 system-ui;box-shadow:0 2px 8px #0006";
      doc.documentElement.appendChild(tip);
      root.addEventListener("scroll", function () { hideTooltip(); }, true);
    }
    if (tooltipTarget && tooltipTarget !== button) tooltipTarget.removeAttribute("aria-describedby");
    tip.textContent = label;
    tip.style.display = "block";
    const rect = button.getBoundingClientRect();
    const width = tip.offsetWidth || 0;
    const height = tip.offsetHeight || 0;
    const viewWidth = root.innerWidth || 0;
    const viewHeight = root.innerHeight || 0;
    let left = rect.left + rect.width / 2 - width / 2;
    left = Math.max(8, Math.min(left, viewWidth - width - 8));
    let top = rect.bottom + 6;
    if (top + height > viewHeight - 8) top = Math.max(8, rect.top - height - 6);
    tip.style.left = left + "px";
    tip.style.top = top + "px";
    button.setAttribute("aria-describedby", tip.id);
    tooltipTarget = button;
  }
  function attachTooltip(button) {
    if (button.__wrBookmarkTooltip) return;
    button.__wrBookmarkTooltip = true;
    button.removeAttribute("title");
    button.addEventListener("mouseenter", function () { showTooltip(button); });
    button.addEventListener("mouseleave", function () { hideTooltip(button); });
    button.addEventListener("focus", function () { showTooltip(button); });
    button.addEventListener("blur", function () { hideTooltip(button); });
  }
  function cardStyles() {
    if (doc.getElementById("__whatrust_bookmark_card_style")) return;
    const style = doc.createElement("style");
    style.id = "__whatrust_bookmark_card_style";
    style.textContent = [
      "[data-wr-bookmark-card] [data-wr-bookmark-tool]{transition:background .12s ease,color .12s ease}",
      "[data-wr-bookmark-card] [data-wr-bookmark-tool]:hover,[data-wr-bookmark-card] [data-wr-bookmark-tool]:focus-visible{background:#8696a033!important}",
      "[data-wr-bookmark-card] [data-wr-bookmark-remove]:hover,[data-wr-bookmark-card] [data-wr-bookmark-remove]:focus-visible{background:#e5484d1f!important;color:#e11d48!important}",
      "[data-wr-bookmark-card] [data-wr-bookmark-tool]:focus-visible{outline:2px solid #1daa61;outline-offset:-2px}",
      "@media (prefers-reduced-motion:reduce){[data-wr-bookmark-card] [data-wr-bookmark-tool]{transition:none}}"
    ].join("");
    doc.documentElement.appendChild(style);
  }
  function toolButton(label, path, action) {
    const node = button(label, function () { hideTooltip(node); action(); });
    const hidden = doc.createElement("span");
    hidden.textContent = label;
    hidden.style.cssText = "position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
    node.textContent = "";
    node.append(svgIcon(path, 15, false), hidden);
    node.setAttribute("aria-label", label);
    node.setAttribute("data-wr-bookmark-tool", "1");
    node.style.cssText = "box-sizing:border-box;position:relative;display:grid;place-items:center;width:28px;height:28px;margin:1px;padding:0;border:0;border-radius:7px;background:transparent;color:inherit;cursor:pointer;align-self:center;overflow:hidden";
    attachTooltip(node);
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
    if (modal && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeModal(); return; }
    const input = renaming && renaming.input;
    if (!input || event.target !== input || event.isComposing) return;
    if (event.key !== "Enter" && event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter") saveRename();
    else cancelRename();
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
  function canRenameTo(value, original) {
    const name = String(value || "").trim();
    return !!name && name !== String(original || "").trim();
  }
  function captureDraft() {
    const input = renaming && renaming.input;
    if (!renaming || renaming.saving || !input || !input.isConnected) return;
    renaming.draft = input.value;
    if (doc.activeElement === input && typeof input.selectionStart === "number") {
      renaming.caret = input.selectionStart;
      renaming.caretEnd = input.selectionEnd;
    }
  }
  function dropCard(token) {
    const main = doc.getElementById("main");
    if (!main || !token) return;
    main.querySelectorAll("[data-wr-bookmark-card]").forEach(function (card) {
      if (card.getAttribute("data-wr-bookmark-card") === token) card.remove();
    });
  }
  function focusRenameButton(token, where) {
    const scope = where === "menu" && menuContext && menuContext.panel && menuContext.panel.isConnected ? menuContext.panel : doc.getElementById("main");
    if (!scope) return;
    const pencil = Array.from(scope.querySelectorAll("[data-wr-bookmark-rename]")).find(function (node) {
      return node.getAttribute("data-wr-bookmark-rename") === token;
    });
    if (pencil && pencil.focus) pencil.focus({ preventScroll: true });
  }
  function focusRenameInput(input) {
    if (!renaming || !input) return;
    const select = renaming.select;
    const caret = renaming.caret;
    const caretEnd = renaming.caretEnd;
    renaming.select = false;
    input.focus({ preventScroll: true });
    if (select) input.select();
    else if (typeof caret === "number") {
      const end = typeof caretEnd === "number" ? caretEnd : caret;
      input.setSelectionRange(Math.min(caret, input.value.length), Math.min(end, input.value.length));
    }
  }
  function keepHighlight(session) {
    session.select = true;
    if (session.input && session.input.isConnected) focusRenameInput(session.input);
  }
  function syncCheck(node, value, original) {
    const ready = canRenameTo(value, original);
    node.style.opacity = ready ? "1" : ".38";
    node.style.color = ready ? "#008069" : "#8696a0";
    node.style.cursor = ready ? "pointer" : "default";
    if (ready) node.removeAttribute("aria-disabled");
    else node.setAttribute("aria-disabled", "true");
  }
  function renameValue(session) {
    const active = doc.activeElement;
    if (active && active.getAttribute && active.getAttribute("data-wr-bookmark-input") === session.token) return active.value;
    if (session.input && session.input.isConnected) return session.input.value;
    return session.draft || "";
  }
  function saveRename() {
    const session = renaming;
    if (!session || session.saving) return;
    const name = String(renameValue(session) || "").trim();
    if (!canRenameTo(name, session.original)) { keepHighlight(session); return; }
    if (!inContext(session.chat, session.captured)) { cancelRename(); watch(); return; }
    session.saving = true;
    if (session.input) session.input.readOnly = true;
    renaming = null;
    change("rename", session.chat, session.item, name).then(function () {
      focusRenameButton(session.token, session.where);
    }).catch(function (err) {
      const text = String(err && err.message || err || "");
      if (text.includes("context_changed") || !inContext(session.chat, session.captured)) return;
      session.saving = false;
      session.draft = name;
      session.select = true;
      renaming = session;
      notify(text.includes("already_bookmarked") ? L("Esta mensagem já tem um marcador.", "This message already has a bookmark.") : L("Não foi possível salvar.", "Could not save."));
      showRename();
    });
  }
  function cancelRename() {
    const session = renaming;
    if (!session || session.saving) return;
    renaming = null;
    hideTooltip();
    if (session.where === "card") dropCard(session.token);
    paint();
    if (session.where === "menu" && session.done) session.done();
    focusRenameButton(session.token, session.where);
  }
  function showRename() {
    if (!renaming) return;
    if (renaming.where === "card") dropCard(renaming.token);
    paint();
    if (renaming && renaming.where === "menu" && renaming.done) renaming.done();
  }
  function startRename(where, chat, item, captured, done) {
    if (!inContext(chat, captured)) { watch(); return; }
    closeModal();
    hideTooltip();
    const previous = renaming;
    renaming = {
      token: item.msg_token,
      original: String(item.name || ""),
      draft: String(item.name || ""),
      chat: chat,
      captured: captured,
      where: where,
      item: item,
      done: done || null,
      select: true,
      caret: null,
      caretEnd: null,
      saving: false,
      input: null,
      check: null
    };
    if (previous && previous.where === "card") dropCard(previous.token);
    if (where === "card") dropCard(item.msg_token);
    paint();
    if (where === "menu" && done) done();
    else if (previous && previous.where === "menu" && previous.done) previous.done();
  }
  function renameField(session) {
    const colors = themeColors();
    const input = doc.createElement("input");
    input.setAttribute("data-wr-bookmark-input", session.token);
    input.setAttribute("aria-label", L("Renomear marcador", "Rename bookmark"));
    input.maxLength = 100;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = session.draft != null ? session.draft : session.original;
    input.style.cssText = session.where === "menu"
      ? "box-sizing:border-box;width:100%;min-width:0;flex:1;margin:0;padding:6px 8px;border:1px solid #008069;border-radius:8px;background:" + colors.field + ";color:" + colors.fg + ";font:600 13px/1.3 ui-sans-serif,system-ui,sans-serif"
      : "box-sizing:border-box;width:" + Math.min(80, Math.max(4, input.value.length)) + "ch;max-width:46vw;min-width:4ch;margin:0;padding:2px 6px;border:1px solid #008069;border-radius:6px;background:#fff;color:#174737;font:700 13px system-ui";
    session.input = input;
    function hold(event) { event.stopPropagation(); }
    input.addEventListener("pointerdown", hold);
    input.addEventListener("mousedown", hold);
    input.addEventListener("click", hold);
    input.addEventListener("keydown", function (event) { if (event.key !== "Enter" && event.key !== "Escape") event.stopPropagation(); });
    input.addEventListener("focus", function () { if (renaming === session) session.input = input; });
    input.addEventListener("input", function () {
      if (renaming !== session) return;
      session.input = input;
      session.draft = input.value;
      if (session.where === "card") input.style.width = Math.min(80, Math.max(4, input.value.length)) + "ch";
      doc.querySelectorAll("[data-wr-bookmark-save]").forEach(function (node) {
        if (node.getAttribute("data-wr-bookmark-save") === session.token) syncCheck(node, input.value, session.original);
      });
    });
    return input;
  }
  function checkButton(session) {
    const node = toolButton(L("Salvar", "Save"), "M20 6 9 17l-5-5", saveRename);
    node.setAttribute("data-wr-bookmark-save", session.token);
    syncCheck(node, session.draft != null ? session.draft : session.original, session.original);
    session.check = node;
    return node;
  }
  function cancelButton(session) {
    const node = toolButton(L("Cancelar", "Cancel"), "M18 6 6 18M6 6l12 12", cancelRename);
    node.setAttribute("data-wr-bookmark-cancel", session.token);
    return node;
  }
  function menuEditor() {
    const session = renaming;
    const line = doc.createElement("div");
    line.setAttribute("data-wr-bookmark-row", "1");
    line.style.cssText = "display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;column-gap:2px;border-radius:8px;min-width:0;max-width:100%;padding:2px 0";
    const wrap = doc.createElement("div");
    wrap.style.cssText = "grid-column:1;display:flex;align-items:center;gap:8px;min-width:0;padding:2px 4px 2px 8px";
    const mark = svgIcon("M6 3h12v18l-6-4-6 4z", 15, true);
    mark.style.cssText += ";color:#008069";
    const field = renameField(session);
    wrap.append(mark, field);
    const save = checkButton(session);
    const cancel = cancelButton(session);
    save.style.gridColumn = "2";
    cancel.style.gridColumn = "3";
    line.append(wrap, save, cancel);
    return line;
  }
  function editName(chat, item, isNew, done) {
    closeModal();
    hideTooltip();
    const colors = themeColors();
    const captured = key(chat);
    const overlay = doc.createElement("div");
    modal = overlay;
    overlay.id = "__whatrust_bookmark_dialog";
    overlay.restoreFocus = doc.activeElement;
    overlay.restoreToken = item.msg_token;
    overlay.style.cssText = "position:fixed;inset:0;z-index:100009;background:#0008;display:flex;align-items:center;justify-content:center;padding:20px";
    const form = doc.createElement("form");
    form.noValidate = true;
    form.setAttribute("role", "dialog"); form.setAttribute("aria-modal", "true");
    form.setAttribute("aria-label", isNew ? L("Nome do marcador", "Bookmark name") : L("Renomear marcador", "Rename bookmark"));
    form.style.cssText = "box-sizing:border-box;background:" + colors.bg + ";color:" + colors.fg + ";padding:20px;border-radius:12px;width:min(360px,100%);font:14px system-ui;box-shadow:0 8px 32px #0006";
    const label = doc.createElement("label");
    label.textContent = isNew ? L("Nome do marcador", "Bookmark name") : L("Renomear marcador", "Rename bookmark");
    label.htmlFor = "__wr_bookmark_name";
    label.style.cssText = "display:block;font-weight:700";
    const input = doc.createElement("input");
    input.id = label.htmlFor; input.maxLength = 100; input.autocomplete = "off"; input.value = isNew ? "" : item.name;
    input.style.cssText = "box-sizing:border-box;display:block;width:100%;margin:12px 0;padding:10px;border:1px solid " + colors.line + ";border-radius:8px;background:" + colors.field + ";color:" + colors.fg + ";font:14px system-ui";
    const error = doc.createElement("div"); error.setAttribute("role", "alert");
    error.style.cssText = "min-height:18px;margin:-4px 0 12px;color:" + colors.danger + ";font-size:13px";
    const cancel = button(L("Cancelar", "Cancel"), closeModal);
    cancel.style.cssText = "border:0;border-radius:8px;padding:8px 14px;background:transparent;color:inherit;font:14px system-ui;cursor:pointer";
    const save = doc.createElement("button"); save.type = "submit"; save.textContent = L("Salvar", "Save");
    save.style.cssText = "border:0;border-radius:8px;padding:8px 14px;background:#008069;color:white;font:14px system-ui;cursor:pointer";
    const actionsRow = doc.createElement("div");
    actionsRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px";
    actionsRow.append(cancel, save);
    form.append(label, input, error, actionsRow); overlay.appendChild(form); doc.documentElement.appendChild(overlay);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      if (save.disabled) return;
      const name = input.value.trim();
      if (!name) {
        error.textContent = L("Digite um nome.", "Enter a name.");
        input.setAttribute("aria-invalid", "true");
        input.focus();
        return;
      }
      input.removeAttribute("aria-invalid");
      if (!isNew && name === String(item.name || "").trim()) { closeModal(); return; }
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
    overlay.addEventListener("pointerdown", function (event) {
      if (event.target !== overlay) return;
      event.preventDefault(); event.stopPropagation(); closeModal();
    });
    overlay.addEventListener("keydown", function (event) { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeModal(); } });
    input.focus(); input.select();
  }
  function remove(chat, item, done) { change("remove", chat, item).then(function () { if (done) done(); }).catch(fail); }
  function rows() {
    const main = doc.getElementById("main");
    return main ? Array.from(main.querySelectorAll("[data-id]")) : [];
  }
  function shown(row) {
    try {
      const style = root.getComputedStyle(row);
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    } catch (_) { return true; }
    const rect = row.getBoundingClientRect();
    return !!rect && rect.width > 0 && rect.height > 0;
  }
  // WhatsApp repeats a message id on nested wrappers and on hidden copies.
  // The mark has to sit on the visible inner row; the outer copy is covered
  // after the conversation is opened again.
  function messageRows(item, among) {
    const matches = (among || rows()).filter(function (row) { return matchesMessage(item, row.getAttribute("data-id")); });
    const leaves = matches.filter(function (row) {
      return !matches.some(function (other) { return other !== row && row.contains(other); });
    });
    const visible = leaves.filter(shown);
    return visible.length ? visible : leaves;
  }
  function findRow(item) {
    const found = messageRows(item);
    return found.length ? found[found.length - 1] : null;
  }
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
    captureDraft();
    if (renaming && !entries.some(function (item) { return item.msg_token === renaming.token; })) renaming = null;
    cardStyles();
    if (valid && root.__whatrustPageBusy && root.__whatrustPageBusy()) { schedulePaint(); return; }
    const byToken = new Map((valid ? entries : []).map(function (item) { return [item.msg_token, item]; }));
    const places = new Map();
    if (valid && entries.length) {
      const byRowToken = new Map();
      rows().forEach(function (row) {
        const id = token(row.getAttribute("data-id"));
        if (byRowToken.has(id)) byRowToken.get(id).push(row); else byRowToken.set(id, [row]);
      });
      entries.forEach(function (item) { places.set(item.msg_token, messageRows(item, byRowToken.get(item.msg_token) || [])); });
    }
    main.querySelectorAll("[data-wr-bookmark-card]").forEach(function (card) {
      const parent = card.parentElement;
      const item = byToken.get(card.getAttribute("data-wr-bookmark-card"));
      const spot = item && (places.get(item.msg_token) || []).indexOf(parent) !== -1;
      if (!spot || !matchesMessage(item, parent.getAttribute("data-id")) || card.getAttribute("data-wr-bookmark-name") !== item.name || card.getAttribute("data-wr-bookmark-lang") !== (root.__WR_LANG || "")) {
        if (parent) preserveScroll(parent, function () { card.remove(); });
        else card.remove();
      }
    });
    if (!valid) return;
    entries.forEach(function (item) {
      (places.get(item.msg_token) || []).forEach(function (row) {
        if (Array.from(row.children).some(function (child) { return child.getAttribute("data-wr-bookmark-card") === item.msg_token; })) return;
        const card = doc.createElement("div");
        card.setAttribute("data-wr-bookmark-card", item.msg_token);
        card.setAttribute("data-wr-bookmark-name", item.name);
        card.setAttribute("data-wr-bookmark-lang", root.__WR_LANG || "");
        card.style.cssText = "box-sizing:border-box;display:flex;align-items:center;gap:8px;margin:5px auto;padding:5px 8px;width:fit-content;max-width:90%;border-radius:8px;background:#d9f3e6;color:#174737;font:13px system-ui";
        const icon = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
        icon.setAttribute("viewBox", "0 0 24 24"); icon.setAttribute("width", "16"); icon.setAttribute("height", "16"); icon.setAttribute("aria-hidden", "true"); icon.style.flex = "none";
        const shape = doc.createElementNS("http://www.w3.org/2000/svg", "path"); shape.setAttribute("d", "M6 3h12v18l-6-4-6 4z"); shape.setAttribute("fill", "none"); shape.setAttribute("stroke", "currentColor"); shape.setAttribute("stroke-width", "2"); shape.setAttribute("stroke-linejoin", "round"); icon.appendChild(shape);
        const captured = currentKey;
        const editing = renaming && renaming.where === "card" && renaming.token === item.msg_token;
        const controls = doc.createElement("div"); controls.style.cssText = "display:flex;flex-direction:row;align-items:center;flex:none";
        if (editing) {
          const field = renameField(renaming);
          controls.append(checkButton(renaming), cancelButton(renaming));
          card.append(icon, field, controls);
        } else {
          const name = doc.createElement("span"); name.textContent = item.name; name.style.cssText = "min-width:0;overflow-wrap:anywhere;font-weight:700";
          const rename = toolButton(L("Renomear", "Rename"), "M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z", function () {
            if (inContext(chat, captured)) startRename("card", chat, item, captured, null); else watch();
          });
          rename.setAttribute("data-wr-bookmark-rename", item.msg_token);
          const removeButton = toolButton(L("Remover", "Remove"), "M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13", function () {
            if (inContext(chat, captured)) remove(chat, item); else watch();
          });
          removeButton.setAttribute("data-wr-bookmark-remove", "1");
          controls.append(rename, removeButton);
          card.append(icon, name, controls);
        }
        preserveScroll(row, function () { row.insertBefore(card, row.firstChild); });
        if (editing && renaming && renaming.input) focusRenameInput(renaming.input);
      });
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
    currentKey = next; entries = []; ++generation; ++jumpGeneration; renaming = null; closeModal();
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
    menuStyles();
    const chat = normalize(chatInfo && chatInfo.id), captured = key(chat);
    const panel = doc.createElement("div");
    panel.setAttribute("data-wr-bookmark-menu", "1");
    panel.style.cssText = "box-sizing:border-box;width:100%;max-width:100%;padding:4px;max-height:60vh;overflow:auto;font:13px/1.35 ui-sans-serif,system-ui,sans-serif";
    host.appendChild(panel);
    menuContext = { close: close, panel: panel, host: host };
    function leave() { menuContext = null; close(); }
    function backButton() {
      const node = button(L("← Voltar", "← Back"), function () { menuContext = null; back(); });
      node.setAttribute("data-wr-bookmark-back", "1");
      node.style.cssText = "box-sizing:border-box;flex:none;border:0;border-radius:7px;margin:0;padding:5px 8px;background:transparent;color:inherit;font:600 12px/1 ui-sans-serif,system-ui,sans-serif;cursor:pointer";
      return node;
    }
    function header(backControl) {
      const bar = doc.createElement("div");
      bar.style.cssText = "display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;padding:1px 2px 6px;margin:0 2px 4px;box-shadow:inset 0 -1px 0 #8696a033";
      const title = doc.createElement("div");
      title.textContent = L("Marcadores", "Bookmarks");
      title.style.cssText = "min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:700;font-size:13px;letter-spacing:-.01em";
      bar.append(backControl, title);
      return bar;
    }
    function render() {
      if (!panel.isConnected || captured !== key(chat) || activeChat() !== chat) return;
      captureDraft();
      if (renaming && renaming.where === "menu" && !entries.some(function (item) { return item.msg_token === renaming.token; })) renaming = null;
      const restoreFocus = panel.contains(doc.activeElement);
      const editingMenu = renaming && renaming.where === "menu";
      panel.replaceChildren();
      const backControl = backButton();
      panel.appendChild(header(backControl));
      if (!entries.length) {
        const empty = doc.createElement("div");
        empty.style.cssText = "display:flex;flex-direction:column;align-items:center;gap:6px;padding:14px 8px 12px;text-align:center";
        const mark = svgIcon("M6 3h12v18l-6-4-6 4z", 18, true);
        mark.style.color = "#008069";
        const caption = doc.createElement("div");
        caption.textContent = L("Nenhum marcador nesta conversa.", "No bookmarks in this chat.");
        caption.style.cssText = "font:12px/1.4 ui-sans-serif,system-ui,sans-serif;opacity:.68";
        empty.append(mark, caption);
        panel.appendChild(empty);
      }
      entries.forEach(function (item) {
        if (renaming && renaming.where === "menu" && renaming.token === item.msg_token) {
          panel.appendChild(menuEditor());
          return;
        }
        const line = doc.createElement("div");
        line.setAttribute("data-wr-bookmark-row", "1");
        line.style.cssText = "display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:stretch;column-gap:2px;border-radius:8px;min-width:0;max-width:100%";
        const sent = sentAt(item);
        const gone = deleted(item) || unavailable.has(captured + "|" + item.msg_token);
        const detail = [];
        if (sent) detail.push(new Date(sent).toLocaleDateString());
        if (gone) detail.push(L("Mensagem indisponível. Tente novamente.", "Message unavailable. Try again."));
        const open = button(item.name, function () { jump(chat, item, captured, leave); });
        open.setAttribute("data-wr-bookmark-open", "1");
        open.title = L("Abrir", "Open");
        if (detail.length) open.setAttribute("aria-label", item.name + " — " + detail.join(" · "));
        const clip = doc.createElement("span");
        clip.textContent = item.name;
        clip.style.cssText = "position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
        open.textContent = "";
        open.appendChild(clip);
        open.style.cssText = "box-sizing:border-box;position:relative;grid-column:1;grid-row:1 / span 2;z-index:1;width:100%;min-width:0;align-self:stretch;margin:0;padding:0;border:0;border-radius:8px;background:transparent;cursor:pointer;overflow:hidden";
        const face = doc.createElement("div");
        face.setAttribute("aria-hidden", "true");
        face.style.cssText = "grid-column:1;grid-row:1;z-index:2;pointer-events:none;display:flex;align-items:center;gap:8px;min-width:0;padding:" + (detail.length ? "7px 4px 1px 8px" : "8px") + ";font:600 13px/1.3 ui-sans-serif,system-ui,sans-serif";
        const name = doc.createElement("span");
        name.textContent = item.name;
        name.style.cssText = "min-width:0;flex:1;overflow-wrap:anywhere";
        const mark = svgIcon("M6 3h12v18l-6-4-6 4z", 15, true);
        mark.style.cssText += ";color:#008069";
        const chevron = svgIcon("M9 6l6 6-6 6", 16, false);
        chevron.style.cssText += ";opacity:.72";
        face.append(mark, name, chevron);
        line.append(open, face);
        if (detail.length) {
          const meta = doc.createElement("div");
          meta.setAttribute("aria-hidden", "true");
          meta.textContent = detail.join(" · ");
          meta.title = meta.textContent;
          meta.style.cssText = "grid-column:1;grid-row:2;z-index:2;pointer-events:none;min-width:0;margin:0;padding:0 8px 7px 31px;overflow-wrap:anywhere;font:11px/1.35 ui-sans-serif,system-ui,sans-serif;opacity:.62";
          line.appendChild(meta);
        }
        const rename = toolButton(L("Renomear", "Rename"), "M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z", function () {
          if (inContext(chat, captured)) startRename("menu", chat, item, captured, render); else watch();
        });
        rename.setAttribute("data-wr-bookmark-rename", item.msg_token);
        rename.style.gridColumn = "2";
        rename.style.gridRow = "1 / span 2";
        rename.style.alignSelf = "center";
        const removeButton = toolButton(L("Remover", "Remove"), "M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13", function () {
          if (inContext(chat, captured)) remove(chat, item, render); else watch();
        });
        removeButton.setAttribute("data-wr-bookmark-remove", "1");
        removeButton.style.gridColumn = "3";
        removeButton.style.gridRow = "1 / span 2";
        removeButton.style.alignSelf = "center";
        line.append(rename, removeButton);
        panel.appendChild(line);
      });
      if (resize) resize();
      const editor = editingMenu ? panel.querySelector("[data-wr-bookmark-input]") : null;
      if (editor) focusRenameInput(editor);
      else if (restoreFocus) backControl.focus({ preventScroll: true });
    }
    menuContext.render = render;
    if (!captured || activeChat() !== chat) { close(); return; }
    function load() {
      panel.replaceChildren();
      const backControl = backButton();
      panel.appendChild(header(backControl));
      backControl.focus({ preventScroll: true });
      const status = doc.createElement("div");
      status.textContent = L("Carregando…", "Loading…");
      status.style.cssText = "padding:10px 8px;font-size:12px;opacity:.68";
      panel.appendChild(status);
      refresh(chat).then(render).catch(function () {
        if (!panel.isConnected || !inContext(chat, captured)) return;
        status.textContent = L("Não foi possível carregar os marcadores.", "Could not load bookmarks.");
        const retry = button(L("Tentar novamente", "Try again"), load);
        retry.setAttribute("data-wr-bookmark-retry", "1");
        retry.style.cssText += ";display:block;width:100%;max-width:100%;border-radius:8px;margin-top:2px;font-weight:600;text-align:center";
        panel.appendChild(retry);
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
  const Observer = root.__wrPageObserver || (typeof MutationObserver === "function" && MutationObserver);
  // This can run before <html> exists, and observing a missing node throws,
  // which would also skip the timer below.
  if (typeof Observer === "function") new Observer(schedulePaint).observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-id"], wrIgnore: ["composer", "chats"], wrVisible: true });
  setInterval(watch, 1000); watch();
})(window);
