/* Account inbox and WhatsApp message collection for Needs Attention. */
(function () {
  "use strict";
  const root = window;
  if (location.origin !== "https://web.whatsapp.com" || root.__wrAttention) return;
  if (/^\/call\/popout\/?$/.test(location.pathname)) return;

  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const OVERLAP = 2 * MINUTE;
  const PAGE_SIZE = 40;
  const MAX_PAGES = 4;
  const MAX_CHATS = 32;
  const L = (pt, en) => root.__WR_LANG === "en" ? en : pt;
  // Rust rejects a whole request over one unpaired surrogate. With the u flag
  // this class matches only unpaired ones. Older WebViews lack toWellFormed().
  function wellFormed(value) {
    if (typeof value === "string") return value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
    if (Array.isArray(value)) return value.map(wellFormed);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wellFormed(item)]));
  }
  // slice() that does not cut a surrogate pair in half.
  const clip = (text, length) => text.length > length
    ? text.slice(0, /[\uD800-\uDBFF]/.test(text[length - 1]) ? length - 1 : length) : text;
  let boundIdentity = "", identityRequest = null, suspension = Promise.resolve(), observedScope = null, scopeVersion = 0;
  function attentionIdentity() {
    if (typeof root.__wrScheduleIdentity === "function") {
      try { return root.__wrScheduleIdentity() || ""; } catch { return ""; }
    }
    if (typeof root.__wrStandinAccountIdentity !== "function") return null;
    try {
      const identity = root.__wrStandinAccountIdentity() || "";
      return identity.endsWith("@c.us") ? identity : "";
    } catch { return ""; }
  }
  function attentionScope() {
    return { wpp: root.WPP || null, model: root.WPP?.conn || null, identity: attentionIdentity() };
  }
  function sameAttentionScope(scope) {
    return scope.wpp === (root.WPP || null) && scope.model === (root.WPP?.conn || null) && scope.identity === attentionIdentity();
  }
  function syncAttentionScope() {
    const next = attentionScope(), previous = observedScope;
    observedScope = next;
    if (!previous || (previous.wpp === next.wpp && previous.model === next.model && previous.identity === next.identity)) return;
    boundIdentity = "";
    scopeVersion++;
    latestRequest++;
    mutations = 0;
    refreshPending = null;
    snapshot = null;
    clearCollection();
    mounted?.close();
    root.dispatchEvent(new Event("whatrust-attention-update"));
    if (next.identity !== null) {
      suspension = suspension.then(() => root.__TAURI__.core.invoke("attention_suspend", {})).catch(() => {});
    }
  }
  function ensureAttentionIdentity(identity) {
    if (identity === null) return Promise.resolve(true);
    if (!identity) return Promise.resolve(false);
    if (boundIdentity === identity) return Promise.resolve(true);
    if (identityRequest) return identityRequest.then(() => ensureAttentionIdentity(identity));
    identityRequest = suspension.then(() => root.__TAURI__.core.invoke("attention_bind_identity", { identity }))
      .then(() => {
        if (attentionIdentity() !== identity) return false;
        boundIdentity = identity;
        return true;
      }).catch(() => false).finally(() => { identityRequest = null; });
    return identityRequest;
  }
  const invoke = (command, args = {}) => {
    syncAttentionScope();
    const scope = attentionScope();
    return Promise.resolve().then(async () => {
      if (!await ensureAttentionIdentity(scope.identity) || !sameAttentionScope(scope)) throw new Error("identity_unavailable");
      const undoMove = command === "attention_action" && args.action === "undo"
        && snapshot?.items?.some(item => item.id === args.id && item.state === "moved");
      if ((command === "attention_list" || command === "attention_action" || command === "attention_matches" || command === "attention_move" || undoMove) && typeof root.__wrTodoEnsureIdentity === "function") {
        if (!await root.__wrTodoEnsureIdentity() || !sameAttentionScope(scope)) throw new Error("identity_unavailable");
      }
      const safe = wellFormed(args);
      const result = await root.__TAURI__.core.invoke(command, scope.identity === null ? safe : { ...safe, identity: scope.identity });
      if (!sameAttentionScope(scope)) throw new Error("identity_changed");
      return result;
    });
  };
  let snapshot = null;
  let mounted = null;
  let latestRequest = 0;
  let refreshPending;
  let refreshRequest = 0;
  let mutations = 0;
  let wakeTimer;
  let tickPending;
  let tickAgain = false;
  const groupRoster = new Map();

  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, callback, className) {
    const node = el("button", text, className);
    node.type = "button";
    node.addEventListener("click", callback);
    return node;
  }

  function dateLabel(ms) {
    return new Date(ms).toLocaleString(root.__WR_LANG === "en" ? "en" : "pt-BR", {
      dateStyle: "medium", timeStyle: "short",
    });
  }

  function localInput(ms) {
    const date = new Date(ms);
    return new Date(ms - date.getTimezoneOffset() * MINUTE).toISOString().slice(0, 16);
  }

  function showInInbox(item, now) {
    return item.state === "open" && !item.muted
      && !(item.snooze_until > now) && !(item.eligible_at > now)
      && (item.kind !== "waiting" || (item.due_at && item.due_at <= now));
  }

  function needsReview(item) {
    return item.state === "review" || (item.state === "open" && (item.muted || item.review_close));
  }

  function groupByMessage(items) {
    const groups = new Map();
    for (const item of items) {
      const source = item.message;
      const id = source?.msg_id || source?.msg_token;
      const key = source?.chat_id && id ? JSON.stringify([source.chat_id, id]) : item.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return groups;
  }

  function badge() {
    if (!snapshot || root.__whatrustLocked) return { count: 0, overdue: false };
    const now = Date.now();
    const visible = snapshot.items.filter(item => item.actionable ?? (showInInbox(item, now)
      && (item.manual || (snapshot.enabled && snapshot.awake))));
    return { count: groupByMessage(visible).size, overdue: visible.some(item => item.due_at && item.due_at < now) };
  }

  function applyState(value) {
    if (!value || !Array.isArray(value.items)) return;
    const previous = snapshot;
    snapshot = value;
    if (!value.enabled) clearCollection();
    else if (liveQueue.size || lostSince !== null) flushSoon();
    if (value.next_check !== previous?.next_check || value.enabled !== previous?.enabled) {
      clearTimeout(wakeTimer);
      if (value.enabled && value.next_check > Date.now() + 1000) {
        wakeTimer = setTimeout(tick, Math.max(1000, value.next_check - Date.now() - 9000));
      }
    }
    root.dispatchEvent(new Event("whatrust-attention-update"));
    mounted?.render();
  }

  function refresh() {
    syncAttentionScope();
    if (root.__whatrustLocked) {
      latestRequest++;
      refreshPending = null;
      snapshot = null;
      clearCollection(true);
      root.dispatchEvent(new Event("whatrust-attention-update"));
      mounted?.close();
      return Promise.resolve(null);
    }
    if (refreshPending && refreshRequest === latestRequest) return refreshPending;
    if (mutations) return Promise.resolve(snapshot);
    const seq = ++latestRequest;
    const pending = invoke("attention_list").then(value => {
      if (seq !== latestRequest || root.__whatrustLocked) return null;
      applyState(value);
      return value;
    }).catch(() => null).finally(() => { if (refreshPending === pending) refreshPending = null; });
    refreshRequest = seq;
    refreshPending = pending;
    return pending;
  }

  async function mutate(command, args) {
    syncAttentionScope();
    // A slow list response must not undo a user action in the visible inbox.
    const seq = ++latestRequest;
    const version = scopeVersion;
    mutations++;
    try {
      const value = await invoke(command, args);
      if (!root.__whatrustLocked && seq === latestRequest) applyState(value);
      return value;
    } finally {
      if (version === scopeVersion) {
        mutations--;
        if (!mutations) setTimeout(refresh, 0);
      }
    }
  }

  function action(id, name, fields) {
    return mutate("attention_action", { id, action: name, ...fields });
  }

  function mark(message) {
    const copy = {
      msg_id: message.msg_id || "", msg_token: message.msg_token || "",
      chat_id: message.chat_id || null, chat_name: message.chat_name || "",
      sender: message.sender || "", snippet: message.snippet || "",
      msg_timestamp: message.msg_timestamp || null, msg_epoch: message.msg_epoch || null,
      kind: message.kind || "other",
    };
    return action("", "manual", { message: copy });
  }

  const CSS = `
    .attention{height:100%;box-sizing:border-box;display:flex;flex-direction:column;background:var(--bg);color:var(--fg);font:14px/1.4 system-ui,sans-serif;border-inline-end:1px solid var(--line)}
    .attention *{box-sizing:border-box}
    .attention [hidden]{display:none!important}
    .attention header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 12px 6px}
    .attention h1{margin:0;font-size:18px;font-weight:600}
    .attention h2{margin:6px 0;font-size:13px;font-weight:650;overflow-wrap:anywhere}
    .attention h3{margin:0;font-size:14px;overflow-wrap:anywhere}
    .attention p{margin:0}
    .attention button,.attention input,.attention select{color:inherit;background:var(--hover);font:inherit;border:1px solid var(--line);border-radius:8px;padding:6px 9px;max-width:100%}
    .attention button{cursor:pointer}
    .attention button:hover:not(:disabled){filter:brightness(.9)}
    .attention button:disabled{cursor:default;opacity:.6}
    .attention button.primary,.attention button[aria-pressed=true]{background:#f0bd68;border-color:#f0bd68;color:#30230b}
    .attention button.close{background:transparent;border:0;padding:3px 9px;font-size:22px}
    .attention .status{color:var(--dim);padding:0 12px 8px;font-size:12px;display:grid;gap:4px}
    .attention .status:empty{display:none}
    .attention .status button{justify-self:start}
    .attention nav{display:flex;gap:4px;flex-wrap:nowrap;overflow-x:auto;padding:0 12px 10px}
    .attention nav button{flex:1 0 auto;white-space:nowrap;padding:6px 4px}
    .attention nav button,.attention .actions button{font-size:12px}
    .attention .body{padding:0 12px 12px;min-height:0;overflow:auto;flex:1}
    .attention section + section{margin-top:12px}
    .attention article,.attention form{background:var(--bg);padding:11px;border:1px solid var(--line);border-radius:10px;margin:0 0 7px;display:grid;gap:8px}
    .attention blockquote{margin:0;padding:2px 0 2px 8px;border-inline-start:2px solid var(--line);white-space:pre-wrap;overflow-wrap:anywhere}
    .attention .actions{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
    .attention .more-row{display:flex;align-items:flex-start;gap:5px}
    .attention .more-row details{flex:1;min-width:0;padding:0}
    .attention .more-row button.feedback{padding:3px 5px;font-size:12px;line-height:1}
    .attention .muted{color:var(--dim);font-size:12px}
    .attention .due{color:#b9543c;font-weight:650}
    .attention .empty{padding:16px 0;color:var(--dim)}
    .attention label{display:grid;gap:4px}
    .attention .sort{padding:0 12px 10px;font-size:12px;color:var(--dim)}
    .attention .check-search{margin-bottom:10px}
    .attention form{margin:2px 0 0}
    .attention form input,.attention form select{width:100%}
    .attention .error{color:#b9543c;font-weight:600}
    .attention details{padding:0 12px 8px}
    .attention details summary{cursor:pointer;font-size:12px;color:var(--dim)}
    .attention details .actions{margin-top:6px}
    .attention .suggestions{padding:0}
    .attention .suggestion{margin-top:8px;padding-top:8px;border-top:1px solid var(--line);display:grid;gap:8px}
  `;

  function detailTime(item, now) {
    if (item.snooze_until > now) return L("Adiado até ", "Snoozed until ") + dateLabel(item.snooze_until);
    if (item.due_at) return L("Prazo ", "Due ") + dateLabel(item.due_at);
    return "";
  }

  function kindLabel(kind) {
    if (kind === "waiting") return L("Esperando resposta", "Waiting on them");
    if (kind === "reply") return L("Devo uma resposta", "Reply needed");
    return L("Ação pendente", "Action needed");
  }

  function reconcileChildren(parent, nodes) {
    const keep = new Set(nodes);
    for (const child of Array.from(parent.children)) if (!keep.has(child)) child.remove();
    let next = parent.firstElementChild;
    for (const node of nodes) {
      if (node === next) next = next.nextElementSibling;
      else if (node.parentNode === parent && typeof parent.moveBefore === "function") parent.moveBefore(node, next);
      else parent.insertBefore(node, next);
    }
  }

  function cardKey(items, now) {
    return JSON.stringify(items.map(item => [item.id, item.state_version, item.title, item.kind,
      item.state, item.message, item.due_at, item.snooze_until, item.vote, item.manual, item.muted,
      item.review_close, item.unavailable, item.moved_id, item.moved_kind, item.mute_suggested,
      item.auto_resolved, item.resolution_message, item.snooze_until > now, item.due_at < now]));
  }

  function mount(slot, options) {
    let section = "review";
    let sortOrder = "newest";
    let editor = null;
    let statusKey, scopeRenderKey, bodySection;
    let active = true;
    const expandedMessages = new Set();
    let groupsByChat = new Map();
    let cardsByMessage = new Map();
    const style = el("style", CSS);
    const frame = el("div", null, "attention");
    const head = el("header");
    const close = button("×", options.close, "close");
    close.setAttribute("aria-label", L("Fechar", "Close"));
    head.append(el("h1", L("Precisa de atenção", "Needs Attention")), close);
    const status = el("div", null, "status");
    status.setAttribute("role", "status");
    const scope = el("details");
    scope.append(el("summary", L("Cobertura da conversa", "Chat coverage")));
    const scopeBody = el("div", null, "actions");
    scope.append(scopeBody);
    const nav = el("nav");
    nav.setAttribute("aria-label", L("Seções da caixa de entrada", "Inbox sections"));
    const sortLabel = el("label", L("Ordenar por", "Sort by"), "sort");
    const sortSelect = el("select");
    for (const [value, label] of [
      ["newest", L("Mais recentes primeiro", "Newest first")],
      ["oldest", L("Mais antigas primeiro", "Oldest first")],
      ["sender", L("Remetente", "Sender")],
    ]) {
      const option = el("option", label);
      option.value = value;
      sortSelect.append(option);
    }
    sortSelect.value = sortOrder;
    sortSelect.addEventListener("change", () => { sortOrder = sortSelect.value; render(); });
    sortLabel.append(sortSelect);
    const body = el("div", null, "body");
    frame.append(head, status, scope, nav, sortLabel, body);
    slot.replaceChildren(style, frame);

    const tabs = new Map([
      ["review", L("Revisão", "Review")], ["inbox", L("Caixa de entrada", "Inbox")],
      ["waiting", L("Esperando", "Waiting")], ["history", L("Histórico", "History")],
      ["rules", L("Preferências", "Preferences")],
    ].map(([key, label]) => {
      const tab = button(label, () => {
        section = key;
        editor?.remove();
        editor = null;
        body.scrollTop = 0;
        render();
        tab.focus({ preventScroll: true });
      });
      nav.append(tab);
      return [key, tab];
    }));

    const error = () => options.toast(L("Não foi possível salvar essa alteração.", "Could not save that change."));

    function undo(id, version) {
      return action(id, "undo", { expected_version: version }).then(value => {
        if (value?.undo_note) options.toast(L("O item de destino foi mantido.", "The destination item was kept."));
      }).catch(error);
    }

    function accept(id, name, fields, allowUndo = true) {
      return action(id, name, fields).then(value => {
        if (allowUndo) options.toast(L("Alteração salva.", "Change saved."), {
          label: L("Desfazer", "Undo"),
          fn: () => undo(id, value?.items?.find(item => item.id === id)?.state_version),
        });
        return value;
      });
    }

    function renderStatus() {
      const state = snapshot;
      const key = state ? JSON.stringify([state.enabled, state.provider, state.last_checked,
        state.since, state.pending, state.coverage, state.coverage_through, state.pause,
        state.key_configured, state.next_check]) : "loading";
      if (key === statusKey) return;
      statusKey = key;
      status.replaceChildren();
      const text = (line) => status.append(el("p", line));
      if (!state) {
        text(L("Carregando…", "Loading…"));
        return;
      }
      if (!state.enabled) {
        text(L("Verificações automáticas desativadas. Você pode marcar mensagens manualmente.", "Automatic checks are off. You can mark messages manually."));
        status.append(button(L("Abrir configurações", "Open settings"), () => invoke("open_app_panel").catch(error)));
        return;
      }
      const coverage = typeof state.coverage === "string" ? state.coverage : "";
      if (coverage === "offline" || state.coverage?.offline) text(L("WhatsApp desconectado. As verificações serão retomadas após a conexão.", "WhatsApp is offline. Checks resume after reconnecting."));
      const pauses = {
        budget: L("Pausado pelo limite mensal.", "Paused at the monthly limit."),
        credentials: L("Confira a chave da API.", "Check the API key."),
        credit: L("Confira o saldo do provedor.", "Check the provider balance."),
        throttled: L("Limite temporário do provedor.", "Temporary provider rate limit."),
        offline: L("WhatsApp desconectado. As verificações serão retomadas após a conexão.", "WhatsApp is offline. Checks resume after reconnecting."),
        held: L("O provedor não conseguiu processar uma ou mais conversas. Elas continuam na fila e serão tentadas novamente.", "The provider couldn't process one or more chats. They stay queued and will be retried."),
        review: L("Uma parte da conversa precisa de revisão.", "Some conversation history needs review."),
        request: L("O provedor não conseguiu processar a solicitação. As conversas continuam na fila.", "The provider couldn't process the request. Pending chats stay queued."),
        provider: L("Provedor indisponível. As conversas continuam na fila.", "Provider unavailable. Pending chats stay queued."),
      };
      if (state.pause) text(pauses[state.pause] || pauses.provider);
      if (!state.key_configured || state.pause === "request" || state.pause === "held") status.append(button(L("Abrir configurações", "Open settings"), () => invoke("open_app_panel").catch(error)));
    }

    function renderScope() {
      const current = options.activeChat();
      const hidden = !snapshot?.enabled || !current?.id;
      if (scope.hidden !== hidden) scope.hidden = hidden;
      if (scope.hidden) return;
      const excluded = (snapshot.excluded_chats || []).includes(current.id);
      const group = current.id.endsWith("@g.us");
      const allowed = (snapshot.group_chats || []).includes(current.id);
      const key = JSON.stringify([current.id, current.name, excluded, allowed]);
      if (key === scopeRenderKey) return;
      scopeRenderKey = key;
      scopeBody.replaceChildren(el("p", current.name || L("Conversa atual", "Current chat")));
      scopeBody.append(button(excluded ? L("Incluir", "Include chat") : L("Excluir", "Exclude chat"), () => {
        accept("", excluded ? "include_chat" : "exclude_chat", { chat_id: current.id }, false).then(tick).catch(error);
      }));
      if (group) scopeBody.append(button(allowed ? L("Desativar grupo", "Disable group") : L("Ativar grupo", "Enable group"), () => {
        accept("", allowed ? "disable_group" : "enable_group", { chat_id: current.id }, false).then(tick).catch(error);
      }));
      if (group) scopeBody.append(el("p", L("O provedor recebe nomes relevantes, menções e contexto de respostas deste grupo.", "The provider receives relevant names, mentions and reply context from this group.")));
    }

    function setEditor(box, form) {
      editor?.remove();
      editor = form;
      box.append(form);
      form.querySelector("input,select,button")?.focus();
    }

    function field(form, label, input) {
      const node = el("label", label);
      node.append(input);
      form.append(node);
      return input;
    }

    function formControls(form, label, submit) {
      const row = el("div", null, "actions");
      const save = el("button", label, "primary");
      save.type = "submit";
      const cancel = button(L("Cancelar", "Cancel"), () => {
        form.remove();
        editor = null;
        render();
      });
      row.append(save, cancel);
      const hint = el("p", "", "error");
      hint.setAttribute("role", "alert");
      form.append(row, hint);
      form.addEventListener("submit", async event => {
        event.preventDefault();
        save.disabled = true;
        cancel.disabled = true;
        hint.textContent = "";
        try {
          await submit();
          form.remove();
          editor = null;
          render();
        } catch {
          hint.textContent = L("Não foi possível salvar. Tente novamente.", "Could not save. Try again.");
          save.disabled = false;
          cancel.disabled = false;
        }
      });
      return save;
    }

    function editSnooze(box, item, name) {
      const form = el("form");
      const when = el("input");
      when.type = "datetime-local";
      when.required = true;
      when.min = localInput(Date.now() + MINUTE);
      const previous = name === "follow_at" ? item.due_at : item.snooze_until;
      when.value = localInput(previous > Date.now() + MINUTE ? previous : Date.now() + HOUR);
      field(form, name === "follow_at" ? L("Acompanhar em", "Follow up at") : L("Mostrar novamente em", "Show again at"), when);
      formControls(form, L("Salvar", "Save"), () => accept(item.id, name, { until: new Date(when.value).getTime(), expected_version: item.state_version }));
      setEditor(box, form);
    }

    function editMute(box, item) {
      const form = el("form");
      form.append(el("p", L("Ocultar sugestões automáticas deste tipo nesta conversa?", "Hide automatic suggestions of this kind in this chat?")));
      form.append(el("p", [item.message?.chat_name, kindLabel(item.kind)].filter(Boolean).join(" · "), "muted"));
      formControls(form, L("Silenciar", "Mute"), () => accept(item.id, "mute", { expected_version: item.state_version }));
      setEditor(box, form);
    }

    function editMove(box, item, task) {
      const form = el("form");
      const title = el("input");
      title.type = "text";
      title.maxLength = 300;
      title.required = true;
      title.value = item.title;
      field(form, L("Título", "Title"), title);
      const due = el("input");
      const remind = el("input");
      due.type = remind.type = "datetime-local";
      const direction = el("select");
      if (task) {
        if (item.due_at) due.value = localInput(item.due_at);
        field(form, L("Prazo", "Due date"), due);
      } else {
        for (const [key, label] of [["", L("Escolher…", "Choose…")], ["owe", L("Devo uma resposta", "I owe a reply")], ["waiting", L("Esperando resposta", "Waiting on them")]]) {
          const option = el("option", label);
          option.value = key;
          direction.append(option);
        }
        direction.required = true;
        direction.value = item.kind === "waiting" ? "waiting" : item.kind === "reply" ? "owe" : "";
        field(form, L("Direção da resposta", "Reply direction"), direction);
        form.append(el("p", L("Uma nova mensagem na direção escolhida pode encerrar o acompanhamento, mesmo sobre outro assunto.", "A later message in the selected direction can clear the watch, even on another subject."), "muted"));
      }
      field(form, L("Lembrete", "Reminder"), remind);
      const select = el("select");
      const matchField = field(form, L("Salvar como", "Save as"), select).parentElement;
      matchField.hidden = true;
      const notice = el("p", "", "muted");
      form.append(notice);
      const save = formControls(form, L("Salvar", "Save"), async () => {
        const kind = task ? "task" : direction.value;
        const draft = { title: title.value.trim(), kind };
        if (task && due.value) draft.due_at = new Date(due.value).getTime();
        if (remind.value) draft.remind_at = new Date(remind.value).getTime();
        const value = await mutate("attention_move", { id: item.id, draft, existing_id: select.value || null, expected_version: item.state_version });
        const moved = value?.items?.find(entry => entry.id === item.id);
        if (moved?.moved_id) {
          options.openDestination(moved.moved_id, moved.moved_kind || kind);
        }
        options.toast(task ? L("Movido para Tarefas.", "Moved to To-Do.") : L("Movido para Respostas.", "Moved to Replies."), {
          label: L("Desfazer", "Undo"),
          fn: () => undo(item.id, moved?.state_version),
        });
      });
      let matchesSeq = 0;
      const loadMatches = async () => {
        const kind = task ? "task" : direction.value;
        const seq = ++matchesSeq;
        save.disabled = true;
        matchField.hidden = true;
        notice.textContent = "";
        select.replaceChildren();
        if (!kind) return;
        try {
          const matches = await invoke("attention_matches", { id: item.id, kind });
          if (seq !== matchesSeq) return;
          const create = el("option", L("Criar item separado", "Create separate item"));
          create.value = "";
          select.append(create);
          for (const match of matches) {
            const prefix = match.kind === "task" ? "" : (match.kind === "waiting" ? L("Esperando resposta", "Waiting on them") : L("Devo uma resposta", "I owe a reply")) + " · ";
            const option = el("option", L("Usar item existente: ", "Use existing: ") + prefix + match.title);
            option.value = match.id;
            select.append(option);
          }
          matchField.hidden = !matches.length;
          save.disabled = false;
        } catch {
          if (seq !== matchesSeq) return;
          notice.replaceChildren(button(L("Tentar carregar destinos novamente", "Retry checking destinations"), loadMatches));
        }
      };
      select.addEventListener("change", () => {
        const linked = !!select.value;
        title.disabled = due.disabled = remind.disabled = linked;
        notice.textContent = linked ? L("O item existente manterá seus próprios detalhes.", "The existing item will keep its details.") : "";
      });
      direction.addEventListener("change", () => {
        title.disabled = due.disabled = remind.disabled = false;
        loadMatches();
      });
      setEditor(box, form);
      loadMatches();
    }

    function appendSource(box, row, item) {
      const source = item.message;
      if (source?.snippet) box.append(el("blockquote", source.snippet));
      else if (source) box.append(el("p", L("O trecho original não está disponível.", "The original excerpt is unavailable."), "muted"));
      if (!source?.chat_id) return;
      const unavailable = item.unavailable || !(source.msg_id || source.msg_token) || source.kind === "revoked";
      row.append(button(unavailable ? L("Abrir conversa", "Open chat") : L("Abrir mensagem", "Open message"), () => {
        if (unavailable) options.openChat(source.chat_id);
        else options.openMessage(source);
      }));
    }

    function card(item, now, showSource = true) {
      const box = showSource ? el("article") : el("div", null, "suggestion");
      box.setAttribute("data-attention-id", item.id);
      const time = detailTime(item, now);
      box.append(el("p", kindLabel(item.kind) + (time ? " · " + time : ""), time && item.due_at < now ? "muted due" : "muted"));
      const title = item.title || kindLabel(item.kind);
      const normalizedTitle = title.replace(/\s+/g, " ").trim();
      const normalizedSnippet = (item.message?.snippet || "").replace(/\s+/g, " ").trim();
      if (!normalizedTitle || !normalizedSnippet.includes(normalizedTitle)) box.append(el("h3", title));
      const row = el("div", null, "actions");
      if (showSource) appendSource(box, row, item);
      const doAction = (label, name, className, pressed, accessibleLabel, target = row) => {
        const node = button(label, () => {
          node.disabled = true;
          accept(item.id, name, { expected_version: item.state_version }).catch(error).finally(() => { node.disabled = false; });
        }, className);
        if (accessibleLabel) {
          node.setAttribute("aria-label", accessibleLabel);
          node.setAttribute("title", accessibleLabel);
        }
        if (pressed !== undefined) node.setAttribute("aria-pressed", String(pressed));
        target.append(node);
      };
      if (item.state === "moved") {
        if (item.moved_id) row.append(button(L("Abrir destino", "Open destination"), () => options.openDestination(item.moved_id, item.moved_kind)));
        row.append(button(L("Desfazer", "Undo"), () => undo(item.id, item.state_version)));
      } else if (item.state === "done" || item.state === "dismissed") {
        if (item.auto_resolved) {
          box.append(el("p", L("Resolvido automaticamente", "Resolved automatically"), "muted"));
          const later = item.resolution_message;
          if (later?.snippet) box.append(el("blockquote", later.snippet));
          if (later?.chat_id && (later.msg_id || later.msg_token)) {
            row.append(button(L("Abrir mensagem posterior", "Open later message"), () => options.openMessage(later)));
          }
        }
        doAction(L("Reabrir", "Reopen"), "reopen");
      } else {
        if (item.review_close && section === "review") {
          box.append(el("p", L("Uma mensagem posterior pode ter resolvido este item.", "A later message may have resolved this item."), "muted"));
          const later = item.resolution_message;
          if (later?.snippet) box.append(el("blockquote", later.snippet));
          if (later?.chat_id && (later.msg_id || later.msg_token)) {
            row.append(button(L("Abrir mensagem posterior", "Open later message"), () => options.openMessage(later)));
          }
          doAction(L("Já resolvido", "Already handled"), "already_handled", "primary");
          doAction(L("Manter aberto", "Keep open"), "keep_open");
        } else if (item.state === "review" && !item.muted && !item.unavailable) {
          doAction(L("Manter como lembrete", "Keep as reminder"), "keep_open");
        }
        row.append(button(L("Mover para Tarefas", "Move to To-Do"), () => editMove(box, item, true), "primary"));
        row.append(button(L("Mover para acompanhamento", "Move to Follow-up"), () => editMove(box, item, false)));
        doAction(L("Concluir", "Done"), "done");
        row.append(button(L("Adiar…", "Snooze…"), () => editSnooze(box, item, "snooze")));
        if (item.kind === "waiting") row.append(button(L("Definir acompanhamento…", "Set follow-up time…"), () => editSnooze(box, item, "follow_at")));
        doAction(L("Dispensar", "Dismiss"), "dismiss");
        if (!item.manual) {
          const more = el("details");
          more.append(el("summary", L("Mais opções", "More options")));
          const actions = el("div", null, "actions");
          actions.append(button(L("Muito cedo…", "Too soon…"), () => editSnooze(box, item, "too_soon")));
          actions.append(button(L("Já resolvido", "Already handled"), () => accept(item.id, "already_handled", { expected_version: item.state_version }).catch(error)));
          if (!item.muted) actions.append(button(L("Silenciar este tipo", "Mute this kind"), () => editMute(box, item)));
          more.append(actions);
          const moreRow = el("div", null, "more-row");
          moreRow.append(more);
          doAction("👍", "useful", "feedback", item.vote === "useful", L("Útil", "Useful"), moreRow);
          doAction("👎", "not_useful", "feedback", undefined, L("Não é útil", "Not useful"), moreRow);
          box.append(row, moreRow);
        }
      }
      if (!row.parentNode) box.append(row);
      if (item.mute_suggested && !item.muted && item.state !== "moved") {
        box.append(button(L("Silenciar sugestões parecidas…", "Mute similar suggestions…"), () => editMute(box, item)));
      }
      return box;
    }

    function messageCard(key, items, now) {
      if (items.length === 1) return card(items[0], now);
      const box = el("article");
      const row = el("div", null, "actions");
      const source = items.find(item => item.message?.snippet && !item.unavailable) || items[0];
      appendSource(box, row, source);
      if (row.childElementCount) box.append(row);
      const suggestions = el("details", null, "suggestions");
      suggestions.open = expandedMessages.has(key);
      suggestions.addEventListener("toggle", () => {
        if (suggestions.open) expandedMessages.add(key);
        else expandedMessages.delete(key);
      });
      suggestions.append(el("summary", L("Ver sugestões", "See suggestions")));
      for (const item of items) suggestions.append(card(item, now, false));
      box.append(suggestions);
      return box;
    }

    let checkSearch = "";
    let updateChecks;
    let rulesKey;

    function createChecksView() {
      const back = button(L("← Preferências", "← Preferences"), () => {
        section = "rules";
        body.scrollTop = 0;
        render();
      });
      const label = el("label", L("Buscar por conversa ou mensagem", "Search by chat or message"), "check-search");
      const search = el("input");
      search.type = "search";
      search.value = checkSearch;
      label.append(search);
      const results = el("div");
      body.append(back, label, results);
      const outcomes = {
        no_usable_text: L("Sem texto disponível para verificar.", "There was no usable text to check."),
        no_decision: L("O modelo não retornou uma decisão utilizável.", "The model returned no usable decision."),
        no_followup: L("Nenhum lembrete foi criado.", "No reminder was created."),
        already_resolved: L("Uma mensagem posterior respondeu ou cancelou o pedido.", "A later message answered or canceled the request."),
        low_confidence: L("Confiança insuficiente para criar um lembrete.", "Confidence was too low to create a reminder."),
        already_tracked: L("Esta mensagem já está acompanhada em outra lista.", "This message is already tracked elsewhere."),
        existing_reminder: L("Já existe um lembrete para esta mensagem ou tarefa.", "This message or task already has a reminder."),
        question_for_review: L("Enviado à Revisão porque pode haver uma pergunta sem resposta.", "Sent to Review because the question may be unanswered."),
        review: L("Enviado à Revisão porque a decisão foi incerta.", "Sent to Review because the decision was uncertain."),
        reminder: L("Marcado como precisando de atenção.", "Flagged as needing attention."),
        waiting: L("Aguardando outra pessoa.", "Waiting on the other person."),
        delayed: L("Lembrete adiado.", "The reminder was delayed."),
        muted: L("Silenciado pela sua regra para este tipo de lembrete.", "Muted by your rule for this type of reminder."),
      };
      const choices = {
        reply: L("Resposta necessária", "Reply needed"),
        action: L("Ação necessária", "Action needed"),
        waiting: L("Aguardando outra pessoa", "Waiting on them"),
        answered: L("Já respondida", "Already answered"),
        no_reply_needed: L("Resposta desnecessária", "No reply needed"),
        none: L("Nenhuma pendência", "No outstanding work"),
        unclear: L("Indefinido", "Unclear"),
        renew: L("Tarefa retomada", "Work resumed"),
      };
      const providers = { openai: "OpenAI Luna", gemini: "Gemini Decision", jev: "TypeSafe Jev" };
      let decisions = [];
      let rendered = new Map();
      const empty = el("p", "", "empty");
      function renderResults() {
        const query = checkSearch.trim().toLocaleLowerCase();
        const next = new Map();
        const entries = [];
        for (const decision of decisions) {
          const source = decision.message;
          const title = source?.chat_name || L("Conversa", "Chat");
          if (query && ![title, source?.sender, decision.passage].some(value => value?.toLocaleLowerCase().includes(query))) continue;
          const key = JSON.stringify(decision);
          const saved = rendered.get(key)?.shift();
          const entry = saved || el("article");
          if (!next.has(key)) next.set(key, []);
          next.get(key).push(entry);
          entries.push(entry);
          if (saved) continue;
          entry.append(el("h3", title));
          if (decision.passage) entry.append(el("blockquote", decision.passage));
          const outcome = outcomes[decision.outcome];
          if (outcome) entry.append(el("p", outcome));
          const detail = [decision.choice && providers[decision.provider], choices[decision.choice],
            Number.isFinite(decision.probability) && Math.round(decision.probability * 100) + "%", dateLabel(decision.checked_at)];
          entry.append(el("p", detail.filter(Boolean).join(" · "), "muted"));
          if (source?.chat_id && (source.msg_id || source.msg_token)) {
            const actions = el("div", null, "actions");
            actions.append(button(L("Abrir mensagem", "Open message"), () => options.openMessage(source)));
            entry.append(actions);
          }
        }
        rendered = next;
        label.hidden = !decisions.length;
        if (!entries.length) {
          const text = decisions.length ? L("Nenhuma verificação encontrada.", "No matching checks.")
            : L("Ainda não há verificações recentes registradas.", "No recent checks recorded yet.");
          if (empty.textContent !== text) empty.textContent = text;
        }
        reconcileChildren(results, entries.length ? entries : [empty]);
      }
      search.addEventListener("input", () => {
        checkSearch = search.value;
        renderResults();
      });
      return value => { decisions = value; renderResults(); };
    }

    const emptyInbox = el("p", "", "empty");
    const waitingHint = el("p", L("Itens adiados ou aguardando outra pessoa ficam aqui. Quando chegar o horário definido, eles aparecem na Caixa de entrada.", "Snoozed items and items waiting on someone appear here. They move to Inbox when their scheduled time arrives."), "muted waiting-hint");

    function render() {
      if (!active || root.__whatrustLocked || editor?.isConnected) return;
      const state = snapshot;
      const now = Date.now();
      const activeItems = state?.items || [];
      renderStatus();
      renderScope();
      const reviewCount = groupByMessage(activeItems.filter(needsReview)).size;
      const reviewLabel = L("Revisão", "Review");
      const reviewText = reviewCount ? `${reviewLabel} (${reviewCount})` : reviewLabel;
      if (tabs.get("review").textContent !== reviewText) tabs.get("review").textContent = reviewText;
      for (const [key, tab] of tabs) {
        const pressed = String(section === key || (section === "decisions" && key === "rules"));
        if (tab.getAttribute("aria-pressed") !== pressed) tab.setAttribute("aria-pressed", pressed);
      }
      sortLabel.hidden = !state || section === "rules" || section === "decisions";
      const nextSection = state ? section : null;
      if (nextSection !== bodySection) {
        bodySection = nextSection;
        body.replaceChildren();
        groupsByChat.clear();
        cardsByMessage.clear();
        updateChecks = undefined;
        rulesKey = undefined;
      }
      if (!state) return;
      if (section === "decisions") {
        if (!updateChecks) {
          updateChecks = createChecksView();
          const update = updateChecks;
          const loading = el("p", L("Carregando verificações…", "Loading checks…"), "empty");
          body.append(loading);
          invoke("attention_checks").then(decisions => {
            if (!active || section !== "decisions" || updateChecks !== update) return;
            loading.remove();
            update(Array.isArray(decisions) ? decisions : []);
          }).catch(() => {
            if (!active || section !== "decisions" || updateChecks !== update) return;
            loading.textContent = L("Não foi possível carregar as verificações.", "Could not load checks.");
            loading.append(button(L("Tentar novamente", "Try again"), () => {
              section = "rules";
              render();
              section = "decisions";
              render();
            }));
          });
        }
        return;
      }
      if (section === "rules") {
        const rules = state.rules || [];
        const key = JSON.stringify(rules);
        if (rulesKey === key) return;
        rulesKey = key;
        body.replaceChildren();
        body.append(button(L("Verificações", "Checks"), () => {
          section = "decisions";
          body.scrollTop = 0;
          render();
        }));
        if (!rules.length) body.append(el("p", L("Nenhuma regra de silêncio.", "No mute rules."), "empty"));
        for (const rule of rules) {
          const entry = el("article");
          entry.append(el("h3", rule.chat_name || L("Conversa", "Chat")));
          entry.append(el("p", kindLabel(rule.kind), "muted"));
          entry.append(button(L("Remover regra", "Remove rule"), () => accept(rule.id, "unmute", null, false).catch(error)));
          body.append(entry);
        }
        body.append(button(L("Redefinir preferências aprendidas", "Reset learned preferences"), () => {
          const confirm = el("form");
          confirm.append(el("p", L("Remover votos e regras aprendidas desta conta?", "Remove votes and learned rules for this account?")));
          formControls(confirm, L("Redefinir", "Reset"), () => accept("", "reset", null, false));
          setEditor(body, confirm);
        }));
        return;
      }
      const visible = activeItems.filter(item => {
        if (section === "history") return ["done", "dismissed", "moved"].includes(item.state);
        if (item.state !== "open" && item.state !== "review") return false;
        if (section === "review") return needsReview(item);
        if (section === "waiting") return item.state === "open" && !item.muted && !showInInbox(item, now)
          && (item.kind === "waiting" || item.snooze_until > now);
        return showInInbox(item, now) && (item.actionable !== false || !state.awake);
      });
      if (!visible.length) {
        const complete = state.enabled && state.coverage_through && !state.pending && !state.pause
          && !activeItems.some(item => item.state === "review" || item.review_close)
          && (state.coverage === "complete" || (state.coverage && !state.coverage.partial && !state.coverage.offline));
        const text = section === "inbox" && complete ? L("Tudo em dia.", "All caught up.")
          : L("Nenhum item aqui.", "Nothing here yet.");
        if (emptyInbox.textContent !== text) emptyInbox.textContent = text;
        reconcileChildren(body, section === "waiting" ? [waitingHint, emptyInbox] : [emptyInbox]);
        groupsByChat.clear();
        cardsByMessage.clear();
        return;
      }
      visible.sort((a, b) => {
        const time = item => {
          const epoch = Number(item.message?.msg_epoch);
          if (Number.isFinite(epoch) && epoch > 0) return epoch;
          const parsed = Date.parse(item.message?.msg_timestamp || "");
          return Number.isFinite(parsed) ? parsed : 0;
        };
        if (sortOrder === "sender") {
          const sender = item => item.message?.sender || item.message?.chat_name || "";
          const comparison = sender(a).localeCompare(sender(b), root.__WR_LANG === "en" ? "en" : "pt-BR", { sensitivity: "base" });
          if (comparison) return comparison;
        }
        const aTime = time(a), bTime = time(b);
        if (!aTime || !bTime) return aTime ? -1 : bTime ? 1 : 0;
        return sortOrder === "oldest" ? aTime - bTime : bTime - aTime;
      });
      const previousPosition = body.scrollTop;
      const focusRoot = slot.getRootNode?.();
      const focused = focusRoot?.activeElement;
      const groups = new Map();
      const cards = new Map();
      for (const [messageKey, items] of groupByMessage(visible)) {
        const item = items[0];
        const key = messageKey;
        if (!groups.has(key)) {
          const group = groupsByChat.get(key) || { node: el("section"), heading: el("h2") };
          const chat = item.message?.chat_name || L("Conversa", "Chat");
          const sender = item.message?.sender;
          const name = sender && sender !== chat ? `${chat} · ${sender}` : chat;
          if (group.heading.textContent !== name) group.heading.textContent = name;
          groups.set(key, { ...group, children: [group.heading] });
        }
        // The version protects actions from stale updates, but some visible
        // changes (such as a redacted source or a due date passing) don't bump it.
        const keyForCard = cardKey(items, now);
        const previous = cardsByMessage.get(messageKey);
        const card = previous?.key === keyForCard ? previous : { key: keyForCard, node: messageCard(messageKey, items, now) };
        cards.set(messageKey, card);
        groups.get(key).children.push(card.node);
      }
      for (const group of groups.values()) reconcileChildren(group.node, group.children);
      const groupNodes = Array.from(groups.values(), group => group.node);
      reconcileChildren(body, section === "waiting" ? [waitingHint, ...groupNodes] : groupNodes);
      groupsByChat = groups;
      cardsByMessage = cards;
      if (focused?.isConnected && focusRoot.activeElement !== focused && body.contains(focused)) focused.focus({ preventScroll: true });
      if (body.scrollTop !== previousPosition) body.scrollTop = previousPosition;
    }

    const closeView = () => {
      active = false;
      if (mounted?.close === options.close) mounted = null;
      slot.replaceChildren();
    };
    mounted = { render, close: options.close };
    render();
    tick();
    return closeView;
  }

  const liveQueue = new Map();
  let liveTimer;
  let flushPending;
  let collectionEpoch = 0;
  let subscribed;
  const subscriptions = new WeakMap();
  let discovery;
  let offline = false;
  let discoveryRetryAt = 0;
  let lostSince = null;
  let lossVersion = 0;

  function recordLoss(at) {
    lostSince = lostSince === null ? at : Math.min(lostSince, at);
    lossVersion++;
  }

  function clearCollection(preserveRevocations = false) {
    collectionEpoch++;
    if (preserveRevocations) {
      // Lock must discard queued message text. Keep only deletion identifiers
      // for the same account so they can be applied after unlocking.
      for (const [id, row] of liveQueue) {
        if (!row.deleted) {
          recordLoss(row.at_ms);
          liveQueue.delete(id);
        } else {
          liveQueue.set(id, {
            message: { msg_id: id, msg_token: row.message.msg_token, chat_id: row.message.chat_id, kind: "other" },
            at_ms: row.at_ms, from_me: row.from_me, deleted: true,
          });
        }
      }
    } else {
      liveQueue.clear();
      lostSince = null;
      lossVersion++;
    }
    groupRoster.clear();
    clearTimeout(liveTimer);
    liveTimer = null;
    flushPending = null;
    discovery = null;
    discoveryRetryAt = 0;
  }

  function idOf(value) {
    if (!value) return "";
    if (typeof value === "string") return value;
    try {
      if (typeof value._serialized === "string") return value._serialized;
      const out = value.toString?.();
      return out && out !== "[object Object]" ? out : "";
    } catch { return ""; }
  }

  function stamp(value) {
    const time = Number(value);
    if (!Number.isFinite(time) || time <= 0) return 0;
    const ms = Math.round(time < 1e12 ? time * 1000 : time);
    return Number.isSafeInteger(ms) && ms <= 8.64e15 ? ms : 0;
  }

  function canonicalChat(id) {
    return idOf(id).replace(/:\d+@/, "@");
  }

  function chatFor(id) {
    return canonicalChat(id?.remote || /^(?:true|false)_([^_]+)_/.exec(idOf(id))?.[1]);
  }

  function messageToken(id) {
    const rest = /^(?:true|false)_[^_]+_(.+)$/.exec(id)?.[1];
    return rest ? rest.replace(/_[^_@]+@[^_]+$/, "") : "";
  }

  function allowed(chat, state = snapshot) {
    if (!state?.enabled || root.__whatrustLocked || !/@(?:c\.us|s\.whatsapp\.net|lid|g\.us)$/i.test(chat)) return false;
    if ((state.excluded_chats || []).includes(chat)) return false;
    return !chat.endsWith("@g.us") || (state.group_chats || []).includes(chat);
  }

  function safeField(object, key) {
    try { return object?.[key]; } catch { return undefined; }
  }

  function groupContext(raw, data, speakerId, includeRoster = false) {
    const conn = root.WPP?.conn;
    const selfIds = [];
    for (const method of ["getMyUserWid", "getMyUserLid", "getMyUserId"]) {
      try {
        const id = canonicalChat(conn?.[method]?.()).replace(/@s\.whatsapp\.net$/, "@c.us");
        if (id) selfIds.push(id);
      } catch {}
    }
    function person(value, fallbackName = "") {
      const id = canonicalChat(value).replace(/@s\.whatsapp\.net$/, "@c.us");
      if (!id || id.endsWith("@g.us")) return null;
      let contact;
      try { contact = root.WPP?.whatsapp?.ContactStore?.get(value) || root.WPP?.whatsapp?.ContactStore?.get(id); } catch {}
      function humanName(source) {
        if (typeof source !== "string") return "";
        const name = source.replace(/\s+/g, " ").trim();
        if (!name || /^(?:@?\d{6,}|\+?\d[\d\s().-]{5,}|\S+@\S+)$/.test(name)) return "";
        return clip(name, 120);
      }
      const names = [safeField(contact, "name"), safeField(contact, "shortName"), safeField(contact, "pushname"),
        safeField(value, "name"), safeField(value, "pushname"), fallbackName].map(humanName).filter(Boolean);
      const uniqueNames = [...new Set(names)];
      return { id, name: uniqueNames[0] || "", aliases: uniqueNames.slice(1, 3), is_self: selfIds.includes(id) };
    }
    const rawMentions = safeField(raw, "mentionedJidList") ?? safeField(data, "mentionedJidList");
    let mentionList = null;
    if (rawMentions != null) {
      try {
        mentionList = typeof rawMentions !== "string" && typeof rawMentions.length === "number"
          ? Array.from(rawMentions) : [rawMentions];
      } catch { mentionList = null; }
    }
    const mentionPeople = mentionList == null ? null : mentionList.map(value => person(value)).filter(Boolean);
    const mentions = mentionPeople == null ? null : mentionPeople.slice().sort((a, b) => Number(b.is_self) - Number(a.is_self)).slice(0, 12);
    const quoted = safeField(raw, "quotedMsg") || safeField(data, "quotedMsg");
    const quoteKey = safeField(quoted, "id");
    const quoteId = idOf(quoteKey);
    const stanza = safeField(raw, "quotedStanzaID") ?? safeField(data, "quotedStanzaID");
    const quoteKnown = !!quoteId || stanza !== undefined || Object.hasOwn(data, "quotedStanzaID");
    let quotedAuthor = person(safeField(raw, "quotedParticipant") || safeField(data, "quotedParticipant"));
    if (safeField(quoteKey, "fromMe") === true || quoteId.startsWith("true_")) {
      quotedAuthor = { id: selfIds[0] || "", name: "", is_self: true };
    }
    const participants = [];
    const speaker = person(speakerId, safeField(safeField(raw, "sender"), "formattedName") || safeField(raw, "notifyName"));
    if (speaker) participants.push(speaker);
    const metadata = safeField(safeField(raw, "chat"), "groupMetadata");
    const members = safeField(metadata, "participants");
    let models = [];
    try { models = members?.getModelsArray?.() || members?.models || []; } catch {}
    const messageWords = new Set(String(safeField(raw, "body") || safeField(data, "body") || safeField(raw, "caption") || "").toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
    for (const member of models) {
      const candidate = person(safeField(member, "id"));
      const named = candidate && [candidate.name, ...candidate.aliases].some(name => name.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).some(word => word.length >= 2 && messageWords.has(word)));
      if (candidate && (includeRoster || named) && !participants.some(existing => existing.id === candidate.id)) participants.push(candidate);
    }
    let selfName = "";
    try { selfName = clip(String(root.WPP?.profile?.getMyProfileName?.() || ""), 48); } catch {}
    return {
      self_name: selfName, self_identity_known: selfIds.some(id => id.endsWith("@c.us")) && selfIds.some(id => id.endsWith("@lid")), quote_known: quoteKnown, mentions, mentions_incomplete: !!mentionPeople && mentionPeople.length > mentions.length, quoted_author: quotedAuthor,
      quoted_text: quoteId ? clip(String(safeField(quoted, "body") || safeField(quoted, "caption") || ""), 200) : "",
      everyone: (Number(safeField(raw, "nonJidMentions") ?? safeField(data, "nonJidMentions")) & 1) === 1,
      participants: includeRoster ? participants : participants.slice(0, 12), roster_incomplete: true,
    };
  }

  function mapMessage(raw, chatHint, nameHint, edited = false) {
    if (!raw) return null;
    const data = raw.attributes || raw;
    const msgKey = raw.id || data.id;
    const id = idOf(msgKey);
    const token = messageToken(id);
    const chat = chatFor(msgKey) || chatHint;
    const sent = stamp(raw.t || data.t || data.timestamp);
    if (!token || !chat || !sent || !allowed(chat)) return null;
    const format = raw.type || data.type;
    const kinds = { chat: "text", ptt: "voice", audio: "voice", image: "image", video: "video", ptv: "video", document: "document" };
    if (!Object.hasOwn(kinds, format) && format !== "revoked") return null;
    const deleted = format === "revoked";
    const snippet = deleted ? "" : clip(String(raw.caption || data.caption || (format === "chat" ? (raw.body || data.body || "") : "")), 1000);
    if (!deleted && format === "chat" && !snippet.trim()) return null;
    const fromMe = msgKey?.fromMe === true || id.startsWith("true_");
    const quoted = safeField(raw, "quotedMsg") || safeField(data, "quotedMsg");
    const quote = idOf(safeField(quoted, "id") || safeField(raw, "quotedStanzaID") || safeField(data, "quotedStanzaID"));
    const senderObject = safeField(raw, "sender");
    const chatObject = safeField(raw, "chat");
    const sender = fromMe ? L("Você", "You") : clip(String(safeField(senderObject, "formattedName") || safeField(senderObject, "name") || safeField(raw, "notifyName") || safeField(data, "notifyName") || ""), 160);
    const chatName = clip(String(nameHint || safeField(chatObject, "formattedTitle") || safeField(chatObject, "name") || ""), 160);
    const speaker = fromMe ? "" : canonicalChat(safeField(raw, "author") || safeField(data, "author") || safeField(msgKey, "participant") || safeField(raw, "from") || safeField(data, "from")).replace(/@s\.whatsapp\.net$/, "@c.us");
    const duration = Number(safeField(raw, "ephemeralDuration") || safeField(data, "ephemeralDuration") || safeField(chatObject, "ephemeralDuration")) || 0;
    const version = stamp(raw.latestEditSenderTimestampMs || data.latestEditSenderTimestampMs);
    let due = null;
    try {
      if (!deleted && snippet) due = root.__wrAttentionDate?.(snippet, sent, snapshot?.time_zone);
    } catch {
      // Keep the evidence available even when the date parser is unavailable.
    }
    return {
      message: {
        msg_id: id, msg_token: token, chat_id: chat, chat_name: chatName, sender, snippet,
        msg_epoch: sent, kind: kinds[format] || "other",
      },
      at_ms: sent, from_me: fromMe, quoted_id: quote || null, kind: kinds[format] || "other",
      speaker: speaker || null, deleted, unavailable: !deleted && !snippet,
      group_context: chat.endsWith("@g.us") && !deleted ? groupContext(raw, data, speaker) : null,
      edited_at: version || (edited ? Date.now() : null),
      expires_at: duration > 0 && (raw.isEphemeral || data.isEphemeral || data.ephemeralDuration) ? sent + duration * 1000 : null,
      due_at: Number.isFinite(due) ? due : null,
    };
  }

  function connected() {
    const wpp = root.WPP;
    if (!wpp?.isReady || !wpp.chat || root.__whatrustLocked || attentionIdentity() === "") return false;
    try {
      return wpp.conn?.isMainReady?.() !== false && wpp.conn?.isAuthenticated?.() !== false
        && wpp.conn?.isOnline?.() !== false;
    } catch {
      return false;
    }
  }

  async function ingest(messages, coverage) {
    syncAttentionScope();
    if (!snapshot?.enabled || root.__whatrustLocked) return;
    const epoch = collectionEpoch;
    const source = root.WPP;
    const connection = attentionScope();
    const scope = scopeKey(snapshot);
    const allowedMessages = messages.filter(row => allowed(row.message.chat_id));
    const loss = lostSince, lossAtVersion = lossVersion;
    if (!allowedMessages.length && !coverage && loss === null) return;
    const groupIds = [...new Set(allowedMessages.filter(row => row.group_context).map(row => row.message.chat_id))];
    for (const chatId of groupIds) {
      let cached = groupRoster.get(chatId);
      if ((!cached || Date.now() - cached.at > 5 * MINUTE) && root.WPP?.group?.getParticipants) {
        try {
          const models = await bounded(() => root.WPP.group.getParticipants(chatId));
          if (source === root.WPP && epoch === collectionEpoch && Array.isArray(models)) {
            cached = { at: Date.now(), models };
            groupRoster.set(chatId, cached);
          }
        } catch {}
      }
      if (!cached) continue;
      for (const row of allowedMessages.filter(item => item.message.chat_id === chatId && item.group_context)) {
        const synthetic = { chat: { groupMetadata: { participants: { models: cached.models } } } };
        const roster = groupContext(synthetic, synthetic, "", true).participants;
        const text = row.message.snippet.toLocaleLowerCase();
        const words = new Set(text.match(/[\p{L}\p{N}]+/gu) || []);
        const relevant = roster.filter(person => [person.name, ...person.aliases].some(name => name.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).some(word => word.length >= 2 && words.has(word))));
        const incomplete = roster.length !== cached.models.length || roster.some(person => !person.name);
        for (const person of relevant) {
          if (!row.group_context.participants.some(current => current.id === person.id)) row.group_context.participants.push(person);
        }
        row.group_context.roster_incomplete = incomplete || row.group_context.participants.length > 12;
        row.group_context.participants = row.group_context.participants.slice(0, 12);
      }
    }
    if (source !== root.WPP || !sameAttentionScope(connection) || epoch !== collectionEpoch || !snapshot?.enabled || root.__whatrustLocked || scopeKey(snapshot) !== scope) throw new Error("WhatsApp scope changed");
    const currentMessages = allowedMessages.filter(row => allowed(row.message.chat_id));
    await invoke("attention_ingest", { messages: currentMessages, coverage, loss_since: loss });
    if (epoch === collectionEpoch && lossAtVersion === lossVersion) lostSince = null;
  }

  function flushSoon() {
    if (!liveTimer) liveTimer = setTimeout(flush, 350);
  }

  function flush() {
    liveTimer = null;
    if (flushPending) return flushPending;
    if (!snapshot?.enabled || root.__whatrustLocked) return Promise.resolve();
    const sent = [];
    for (const entry of liveQueue) {
      sent.push(entry);
      if (sent.length === PAGE_SIZE) break;
    }
    if (!sent.length && lostSince === null) return Promise.resolve();
    const epoch = collectionEpoch;
    const pending = ingest(sent.map(([, row]) => row)).then(() => {
      if (epoch !== collectionEpoch) return;
      for (const [id, row] of sent) {
        if (liveQueue.get(id) === row) liveQueue.delete(id);
      }
      if (liveQueue.size) flushSoon();
    }).catch(() => {
      if (epoch !== collectionEpoch) return;
      // Keep entries until accepted. Recovery also reads back from the last
      // persisted discovery position if this account view goes away.
      if (!liveTimer) liveTimer = setTimeout(flush, 5000);
    }).finally(() => { if (flushPending === pending) flushPending = null; });
    flushPending = pending;
    return pending;
  }

  function queue(row) {
    syncAttentionScope();
    // A deletion seen while locked or before the first list cannot be replayed
    // later, so hold its identifiers. flush() sends nothing until unlocked.
    if (row?.deleted ? snapshot && !snapshot.enabled : !snapshot?.enabled || root.__whatrustLocked) return;
    if (!row || (!row.deleted && row.at_ms < (snapshot?.backfill_from || snapshot?.since || 0) - OVERLAP)) return;
    const id = row.message.msg_id;
    const previous = liveQueue.get(id);
    if ((!previous?.deleted || row.deleted) && (!previous?.edited_at || (row.edited_at || 0) >= previous.edited_at || row.deleted)) {
      liveQueue.set(id, row);
    }
    if (liveQueue.size > 1000) {
      // Edits and deletions to old messages may not appear in a later history
      // scan. Retain them even under pressure; ordinary messages can be
      // recovered by a backfill, and their loss must be visible until then.
      let discard;
      for (const entry of liveQueue) {
        if (!entry[1].deleted && !entry[1].edited_at) { discard = entry; break; }
      }
      if (discard) {
        liveQueue.delete(discard[0]);
        recordLoss(discard[1].at_ms);
      }
    }
    flushSoon();
  }

  function onRevoke(payload) {
    const reference = payload?.refId || payload?.id;
    const id = idOf(reference);
    const token = messageToken(id);
    const chat = chatFor(reference);
    // Without a snapshot the chat filters are unknown; ingest applies them.
    if (!token || !chat || (snapshot && !root.__whatrustLocked && !allowed(chat))) return;
    queue({
      message: { msg_id: id, msg_token: token, chat_id: chat, kind: "other" },
      at_ms: Date.now(), from_me: id.startsWith("true_"), deleted: true,
    });
  }

  function arm() {
    syncAttentionScope();
    const wpp = root.WPP;
    if (!wpp?.isReady || typeof wpp.on !== "function") return;
    if (subscribed && subscribed !== wpp) clearCollection();
    subscribed = wpp;
    let events = subscriptions.get(wpp);
    if (!events) { events = new Set(); subscriptions.set(wpp, events); }
    const listen = (name, callback) => {
      if (events.has(name)) return;
      wpp.on(name, (...args) => { if (root.WPP === wpp) { syncAttentionScope(); callback(...args); } });
      events.add(name);
    };
    try {
      listen("chat.new_message", raw => {
        if (snapshot?.enabled) queue(mapMessage(raw));
      });
      listen("chat.msg_edited", payload => {
        if (snapshot?.enabled) queue(mapMessage(payload?.msg, undefined, undefined, true));
      });
      listen("chat.msg_revoke", onRevoke);
      const reconnect = online => {
        if (online === false) {
          discovery = null;
          offline = true;
        }
        tick();
      };
      listen("conn.online", reconnect);
      listen("conn.main_ready", reconnect);
      listen("conn.authenticated", reconnect);
      listen("conn.logout", () => { clearCollection(); reconnect(false); });
      listen("conn.require_auth", () => { clearCollection(); reconnect(false); });
    } catch { /* Retry failed registrations on the next check. */ }
  }

  function bounded(job) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WhatsApp history timed out")), 4500);
      Promise.resolve().then(job).then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  function scopeKey(state) {
    return JSON.stringify([state.since, state.backfill_from, state.excluded_chats, state.group_chats]);
  }

  async function startDiscovery(state, source) {
    const now = Date.now();
    const boundary = state.backfill_from || state.catch_up_from || state.since || now;
    const retentionStart = state.oldest_available || 0;
    const oldest = Math.max(state.backfill_from || state.since || 0, boundary - OVERLAP, retentionStart);
    const list = await bounded(() => source.chat.list({ ignoreGroupMetadata: true }));
    if (!Array.isArray(list)) throw new Error("WhatsApp chat list unavailable");
    const chats = [];
    for (const raw of list) {
      const id = canonicalChat(raw.id);
      if (!allowed(id, state)) continue;
      const latest = stamp(raw.t || raw.attributes?.t || raw.lastMessage?.t);
      // A missing timestamp or last-message key is not proof that a chat is
      // empty; WhatsApp may not have populated its summary yet.
      if (latest && latest < oldest) continue;
      chats.push({ id, name: raw.formattedTitle || raw.name || "", cursor: "", oldestAt: Infinity });
    }
    return { through: now, boundary, oldest, chats, index: 0, incomplete: boundary < retentionStart,
      failed: false, scope: scopeKey(state) };
  }

  async function advanceChat(scan, chat, source, epoch) {
    for (let page = 0; page < MAX_PAGES; page++) {
      const options = chat.cursor
        ? { count: PAGE_SIZE, direction: "before", id: chat.cursor }
        : { count: PAGE_SIZE };
      const rawMessages = await bounded(() => source.chat.getMessages(chat.id, options));
      if (source !== root.WPP || epoch !== collectionEpoch) throw new Error("WhatsApp connection changed");
      if (!Array.isArray(rawMessages)) throw new Error("WhatsApp messages unavailable");
      if (!rawMessages.length) return !chat.incomplete && chat.oldestAt <= scan.boundary ? "complete" : "partial";
      let earliest = null;
      const rows = [];
      for (const raw of rawMessages) {
        const id = idOf(raw?.id || raw?.attributes?.id);
        const at = stamp(raw?.t || raw?.attributes?.t || raw?.attributes?.timestamp);
        if (!id || !at) { chat.incomplete = true; continue; }
        if (id !== chat.cursor && (!earliest || at < earliest.at)) earliest = { id, at };
        if (at < scan.oldest) continue;
        const row = mapMessage(raw, chat.id, chat.name);
        if (row) rows.push(row);
      }
      if (snapshot?.enabled && scopeKey(snapshot) === scan.scope && connected()) await ingest(rows);
      else throw new Error("WhatsApp discovery paused");
      if (!earliest || earliest.at > chat.oldestAt) return "partial";
      if (earliest.at <= scan.oldest) return chat.incomplete ? "partial" : "complete";
      if (rawMessages.length < PAGE_SIZE) return !chat.incomplete && earliest.at <= scan.boundary ? "complete" : "partial";
      chat.cursor = earliest.id;
      chat.oldestAt = earliest.at;
    }
    return "more";
  }

  async function collect(state) {
    if (!state?.enabled || root.__whatrustLocked) return;
    syncAttentionScope();
    if (!snapshot?.enabled) return;
    const source = root.WPP, epoch = collectionEpoch, connection = attentionScope();
    const current = () => source === root.WPP && sameAttentionScope(connection) && epoch === collectionEpoch;
    if (!connected()) {
      offline = true;
      discovery = null;
      await ingest([], { through: state.catch_up_from || state.since || 0, partial: true, offline: true });
      return;
    }
    if (offline) {
      offline = false;
      discovery = null;
      discoveryRetryAt = 0;
    }
    // Mark the connection as recovered before potentially slow history reads.
    if (state.pause === "offline") {
      await ingest([], { through: state.catch_up_from || state.since || 0, partial: true });
      await refresh();
      if (!current()) return;
    }
    if (Date.now() < discoveryRetryAt) return;
    if (!discovery || discovery.scope !== scopeKey(state)) {
      const next = await startDiscovery(state, source);
      if (!current()) return;
      discovery = next;
    }
    const scan = discovery;
    const started = Date.now();
    const count = Math.min(MAX_CHATS, scan.chats.length - scan.index);
    for (let checked = 0; scan.index < scan.chats.length && checked < count && Date.now() - started < 40_000; checked++) {
      const chat = scan.chats[scan.index];
      if (!current() || discovery !== scan || !snapshot?.enabled || !connected() || scopeKey(snapshot) !== scan.scope) return;
      let step;
      try {
        step = allowed(chat.id) ? await advanceChat(scan, chat, source, epoch) : "complete";
      } catch {
        // Keep the shared cursor behind any failed read. Other chats can still
        // be discovered in this pass, and a later pass can retry the failure.
        scan.failed = true;
        scan.index++;
        continue;
      }
      if (step === "more") {
        scan.chats.push(scan.chats.splice(scan.index, 1)[0]);
        continue;
      }
      scan.incomplete ||= step === "partial";
      scan.index++;
    }
    if (!current() || discovery !== scan || !snapshot?.enabled || !connected() || scopeKey(snapshot) !== scan.scope) return;
    const exhausted = scan.index === scan.chats.length;
    const finished = exhausted && !scan.failed;
    await ingest([], {
      through: finished ? scan.through : (state.catch_up_from || state.since || 0),
      since: scan.boundary,
      finished,
      partial: !finished || scan.incomplete,
    });
    if (exhausted) {
      discovery = null;
      discoveryRetryAt = Date.now() + MINUTE / 2;
    }
  }

  function tick() {
    if (tickPending) {
      tickAgain = true;
      return tickPending;
    }
    if (!tickPending) tickPending = refresh().then(async state => {
      arm();
      try {
        await collect(state);
      } catch {
        if (state?.enabled) await ingest([], { through: state.catch_up_from || state.since || 0, partial: true, offline: !connected() }).catch(() => {});
      }
    }).finally(() => {
      tickPending = null;
      if (tickAgain) {
        tickAgain = false;
        tick();
      }
    });
    return tickPending;
  }

  if (root.__WHATRUST_TEST) {
    root.__whatrustAttentionApi = { groupContext, mapMessage, ingest, badge, mount, collect, queue, flush, refresh, action, arm, invoke,
      getSnapshot: () => snapshot, setSnapshot: value => { snapshot = value; mounted?.render(); } };
    return;
  }
  root.__wrAttention = { mount, badge, mark, refresh };
  root.__whatrustAttentionRefresh = refresh;
  root.dispatchEvent(new Event("whatrust-attention-ready"));
  root.addEventListener("online", tick);
  root.addEventListener("offline", tick);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
  setInterval(tick, MINUTE);
  setInterval(arm, 5000);
  const ready = () => {
    arm();
    if (!subscribed) setTimeout(ready, 1000);
    else tick();
  };
  ready();
  tick();
})();
