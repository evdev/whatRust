(function (root) {
  "use strict";
  const core = root.__wrMediaStorageCore;
  if (!core || root.__whatrustOpenMediaStorage) return;
  const doc = root.document;
  const megabyte = 1_000_000;
  const largeMin = 10;
  let active;
  let cleanup;
  let voiceConversion;
  const cleanupLeaseMs = 10000;
  const L = (pt, en) => root.__WR_LANG === "en" ? en : pt;
  const el = (tag, text, attrs = {}) => { const n = doc.createElement(tag); if (text) n.textContent = text; for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
  const btn = (text, attrs = {}) => el("button", text, { type: "button", ...attrs });
  const labels = () => ({ photo: L("Foto", "Photo"), video: L("Vídeo", "Video"), voice: L("Mensagem de voz", "Voice message") });
  function size(bytes) {
    if (bytes == null) return L("Tamanho indisponível", "Size unavailable");
    const unit = bytes >= 1_000_000_000 ? [1_000_000_000, "GB"] :
      bytes >= megabyte ? [megabyte, "MB"] : bytes >= 1000 ? [1000, "KB"] : [1, "B"];
    return `${(bytes / unit[0]).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit[1]}`;
  }
  function api() {
    const w = root.WPP, store = w?.whatsapp?.LruMediaStore;
    try {
      if (!doc.getElementById("pane-side") || !w?.isReady || !w.conn?.isMainReady?.() ||
          typeof w.indexdb?.getMessagesFromRowId !== "function" || typeof store?.del !== "function" ||
          typeof store.has !== "function" || typeof store.get !== "function") return null;
      return { store, read: options => w.indexdb.getMessagesFromRowId(options) };
    } catch { return null; }
  }
  const cardGap = 8;
  const minimumCardWidth = 148;
  const minimumCardHeight = 100;
  const css = `
    dialog{color-scheme:light dark;color:var(--primary,light-dark(#111b21,#f1f4f5));background:var(--panel-background,light-dark(#fff,#202c33));font:14px/1.4 system-ui;width:min(1050px,calc(100vw - 24px));height:min(850px,calc(100vh - 24px));max-height:calc(100vh - 24px);box-sizing:border-box;border:1px solid #8696a05e;border-radius:14px;padding:18px;box-shadow:0 12px 42px #0005}
    dialog::backdrop{background:#0008} [hidden]{display:none!important} .layout{height:100%;display:flex;flex-direction:column;gap:8px;min-height:0} header,.toolbar,.selection,.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap} header h2{font-size:20px;margin:0;flex:1} p{margin:0} .account,small,.meta{color:var(--secondary,#8696a0)} .toolbar{gap:6px} button,input,select{font:inherit;color:inherit} button,select,input:not([type=checkbox]){box-sizing:border-box;border:1px solid #8696a066;padding:7px 10px;border-radius:8px;background:#8696a014} button{cursor:pointer} button:hover:not(:disabled){background:#8696a02c} button:disabled{opacity:.5;cursor:default} button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid #00a884;outline-offset:2px} input[type=checkbox]{accent-color:#00a884;width:18px;height:18px} .active{border-color:#00a884;background:#00a88425} .danger{background:#a72c38;color:white;border-color:transparent;font-weight:600} .selection{padding:8px 10px;background:#8696a014;border-radius:8px} .selection > span{flex:1;min-width:0} details{border:1px solid #8696a050;border-radius:8px;padding:7px 10px} summary{cursor:pointer} .filters{display:flex;gap:8px;flex-wrap:wrap;padding-top:8px} .filters label{display:grid;gap:3px;flex:1;min-width:125px} .meta{font-size:12px;display:block}.review-list{max-height:34vh;overflow:auto;padding:0;list-style:none}.review-list label{display:flex;gap:8px;padding:6px;overflow-wrap:anywhere}.overlay{position:absolute;inset:0;z-index:2;background:var(--panel-background,light-dark(#fff,#202c33));border-radius:14px;padding:18px;display:flex;flex-direction:column;gap:10px;overflow:auto}.overlay header{display:flex}.media{flex:1;min-height:0;display:grid;place-items:center;background:#0002;border-radius:8px}.media img,.media video{max-width:100%;max-height:60vh}.media audio{max-width:100%}.return{position:fixed;z-index:2147483646;bottom:20px;right:20px;background:#00a884;color:#071b16;padding:10px;border:0;border-radius:8px;box-shadow:0 3px 14px #0005;cursor:pointer} @media(max-width:500px){dialog{padding:12px}}
    .toolbar [aria-pressed=true]{border-color:#00a884;background:#00a88425}
    .layout{overflow:auto}
    .layout > p:empty{display:none}
    .account{overflow-wrap:anywhere}
    .gallery{display:grid;grid-template-columns:repeat(var(--columns,1),minmax(0,1fr));grid-template-rows:repeat(var(--rows,1),minmax(0,1fr));gap:${cardGap}px;flex:1;min-height:${minimumCardHeight}px;overflow:hidden}
    .gallery:empty{min-height:0}
    .tile{position:relative;overflow:hidden;min-width:0;border:1px solid #8696a059;border-radius:9px;background:light-dark(#dce3e6,#243038)}
    .tile:has(input:checked){border-color:#00a884;outline:2px solid #00a884;outline-offset:-2px}
    .preview-button{position:absolute;inset:0;display:block;width:100%;height:100%;padding:0;border:0;border-radius:0;overflow:hidden;background:transparent}
    .preview-button img{width:100%;height:100%;object-fit:cover}
    .preview-button:focus-visible{outline-offset:-3px}
    .tile-select{position:absolute;z-index:2;top:5px;left:5px;display:grid;place-items:center;width:26px;height:26px;border-radius:6px;background:#10191bd4;color-scheme:dark;cursor:pointer}
    .tile-select input{margin:0;width:16px;height:16px;cursor:pointer}
    .tile-caption{position:absolute;z-index:1;right:0;bottom:0;left:0;min-width:0;border:0;border-radius:0;padding:12px 7px 4px;text-align:start;color:#fff;background:linear-gradient(180deg,transparent,#10191bdd 46%,#10191bf5);font-size:11px;line-height:1.25}
    .tile-caption:hover:not(:disabled),.tile-caption:focus-visible{background:linear-gradient(180deg,transparent,#10191bf2 46%,#10191b)}
    .tile-caption:focus-visible{outline-offset:-3px}
    .tile-caption-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:5px;align-items:baseline}
    .tile-caption-row:first-child{font-size:12px;font-weight:600}
    .tile-caption-row + .tile-caption-row{color:#e3eaed}
    .tile-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .tile-datum{white-space:nowrap;font-variant-numeric:tabular-nums}
    .selection .actions{margin-inline-start:auto}
    .selection .pager{gap:5px;white-space:nowrap}
    .overlay h2,.overlay p{overflow-wrap:anywhere}
    .media-kind{display:inline-flex;align-items:center;gap:6px;border-radius:50px;padding:7px 12px;background:#8696a021}
    .review-list li+li{border-top:1px solid #8696a035}.review-list img{object-fit:cover;border-radius:5px}
    .report-details ul{max-height:120px;overflow:auto;margin:0;padding-inline-start:24px}
    .pager{display:flex;justify-content:center;align-items:center;gap:10px;min-height:35px}
    .type-badge{position:absolute;right:5px;top:5px;border-radius:5px;padding:2px 6px;color:white;background:#152229dc;font-size:11px;pointer-events:none}
    .voice-card{position:absolute;inset:28px 4px 36px;display:flex;align-items:center;justify-content:center;gap:3px}
    .voice-card audio{width:100%;min-width:0;height:32px}
    .voice-card button{font-size:11px;line-height:1.25;padding:4px 5px}
    .voice-card p{font-size:11px;text-align:center}
    .voice-card:has(button) p{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  `;
  function open(account, accountId) {
    if (root.__whatrustLocked || !doc.body) return false;
    cancelCleanup();
    if (active) {
      if (active.account === account && active.accountId === accountId && active.canResume()) {
        active.resume();
        return true;
      }
      active.destroy();
    }
    let initial, identity;
    const host = el("div", "", { "data-whatrust": "media-storage" }), shadow = host.attachShadow({ mode: "open" });
    const panel = el("dialog", "", { "aria-labelledby": "media-title" }), layout = el("div", "", { class: "layout" });
    const header = el("header"), title = el("h2", L("Revisar mídia local do WhatRust", "WhatRust local media review"), { id: "media-title" }), close = btn(L("Fechar", "Close"));
    const accountName = el("p", account, { class: "account" });
    accountName.hidden = !account;
    header.append(title, accountName, close);
    const toolbar = el("div", "", { class: "toolbar", "aria-label": L("Filtros rápidos", "Quick filters") });
    const large = btn(L("Arquivos grandes", "Large files"), { title: L("10 MB ou mais", "10 MB or more") });
    const old = btn(L("Mais de 90 dias", "Older than 90 days"));
    const allKinds = btn(L("Toda a mídia", "All media"), { "aria-pressed": "true" });
    const reset = btn(L("Limpar filtros", "Clear filters"), { hidden: "" });
    const kinds = labels(), kindButtons = {};
    for (const [kind, label] of Object.entries(kinds)) { const b = btn(label, { "aria-pressed": "false" }); kindButtons[kind] = b; }
    const sort = el("select", "", { "aria-label": L("Ordenar", "Sort") });
    for (const [v, t] of [["new", L("Mais recentes", "Newest first")], ["old", L("Mais antigos", "Oldest first")], ["large", L("Maiores primeiro", "Largest first")], ["small", L("Menores primeiro", "Smallest first")]]) { const o = el("option", t, { value: v }); sort.append(o); }
    toolbar.append(large, old, allKinds, ...Object.values(kindButtons), sort, reset);
    const moreFilters = el("details"), fields = el("div", "", { class: "filters" });
    moreFilters.append(el("summary", L("Mais filtros", "More filters")), fields);
    const date = el("input", "", { type: "date" }), min = el("input", "", { type: "number", min: "0", step: "any" }), max = el("input", "", { type: "number", min: "0", step: "any" });
    for (const [text, input] of [[L("Antes da data", "Before date"), date], [L("Tamanho mínimo (MB)", "Minimum size (MB)"), min], [L("Tamanho máximo (MB)", "Maximum size (MB)"), max]]) { const label = el("label", text); label.append(input); fields.append(label); }
    const report = el("p", "", { role: "status" }), status = el("p", "", { role: "status", "aria-live": "polite" }), selection = el("div", "", { class: "selection" }), summary = el("span", "", { "aria-live": "polite" }), all = btn(L("Selecionar todos os resultados", "Select all matches")), review = btn(L("Revisar seleção", "Review selected"));
    const reportDetails = el("details", "", { class: "report-details", hidden: "" });
    const gallery = el("div", "", { class: "gallery", role: "region", "aria-label": L("Galeria de mídia local", "Local media gallery") });
    const pager = el("nav", "", { class: "pager", "aria-label": L("Páginas da galeria", "Gallery pages"), hidden: "" });
    const prevPage = btn(L("Anterior", "Previous")), nextPage = btn(L("Próxima", "Next"));
    const pageLabel = el("span", "", { "aria-live": "polite" });
    pager.append(prevPage, pageLabel, nextPage);
    const actions = el("div", "", { class: "actions" });
    actions.append(all, review);
    selection.append(summary, pager, actions);
    const overlay = el("section", "", { class: "overlay", hidden: "", "aria-label": L("Detalhes da mídia", "Media details") });
    layout.append(header, toolbar, moreFilters, report, reportDetails, status, gallery, selection);
    panel.append(layout, overlay); shadow.append(el("style", css), panel); doc.body.append(host);
    const returnButton = btn(L("Voltar à revisão de mídia", "Return to media review"), { class: "return", hidden: "" }); shadow.append(returnButton);
    const entries = new Map(), chosen = new Map(), tiles = new Map(), task = new AbortController();
    let columns = 1, rows = 1, pageSize = 1;
    let complete = false, scanning = false, removing = false, filter, currentView = [];
    let page = 0, previewTask, previewUrl, overlayFocus, voice;
    const thumbnailQueue = new Set(), observedTiles = new WeakMap();
    let thumbnailTimer, thumbnailJob;
    const valid = () => !task.signal.aborted && !root.__whatrustLocked && !!initial &&
      root.__wrMediaAccountIdentity?.() === identity && root.WPP?.whatsapp?.LruMediaStore === initial.store;
    const cloneFilter = f => ({ ...f, kinds: new Set(f.kinds) });
    function selectedKinds() {
      return Object.keys(kindButtons).filter(k => kindButtons[k].getAttribute("aria-pressed") === "true");
    }
    function snapshot() {
      const selected = selectedKinds();
      return core.filters(date.value, new Set(selected.length ? selected : Object.keys(kindButtons)),
        min.value === "" ? "" : Number(min.value) * megabyte,
        max.value === "" ? "" : Number(max.value) * megabyte);
    }
    function ordered(a, b) {
      if (sort.value === "old") return a.when - b.when;
      if (sort.value === "new") return b.when - a.when;
      if (a.bytes == null || b.bytes == null) {
        return Number(a.bytes == null) - Number(b.bytes == null) || b.when - a.when;
      }
      const direction = sort.value === "large" ? -1 : 1;
      return direction * (a.bytes - b.bytes) || b.when - a.when;
    }
    const matches = () => filter ? [...entries.values()].filter(e => core.matches(e, filter)).sort(ordered) : [];
    const itemDate = e => e.when ? new Date(e.when).toLocaleDateString() : L("Data desconhecida", "Unknown date");
    const description = e => `${e.chatName ? `${e.chatName} · ` : ""}${itemDate(e)} · ${size(e.bytes)}`;
    const itemLabel = e => e.filename || kinds[e.kind] || e.kind;
    function selectedSize() {
      let bytes = 0, unknown = false;
      for (const { entry } of chosen.values()) {
        if (entry.bytes == null) unknown = true;
        else bytes += entry.bytes;
      }
      if (!unknown) return size(bytes);
      return bytes ? L(`${size(bytes)} + arquivos sem tamanho`, `${size(bytes)} + files with unknown size`) : size(null);
    }
    function selectionStatus(view = currentView) {
      const visible = new Set(view.map(e => e.hash)), outside = [...chosen.keys()].filter(h => !visible.has(h)).length;
      const total = selectedSize();
      summary.textContent = L(`${chosen.size} selecionados · ${total}`, `${chosen.size} selected · ${total}`);
      if (outside) summary.textContent += L(` · ${outside} fora desta visualização`, ` · ${outside} outside this view`);
      all.disabled = !complete || removing || !view.length || !filter; review.disabled = removing || !complete || !chosen.size;
      all.textContent = view.length && view.every(e => chosen.has(e.hash)) ? L("Limpar seleção dos resultados", "Clear selection in matches") : L("Selecionar todos os resultados", "Select all matches");
    }
    function setChosen(e, checked) { if (checked) chosen.set(e.hash, { entry:e, filter:cloneFilter(filter) }); else chosen.delete(e.hash); selectionStatus(); }
    function thumbnail(e) {
      const fallback = el("span", kinds[e.kind], { class: "media-kind" });
      if (!/^data:image\/(png|jpeg|webp);base64,/i.test(e.thumbnail || "")) return fallback;
      const img = el("img", "", { alt: "", src: e.thumbnail, loading: "lazy", decoding: "async" });
      img.addEventListener("error", () => img.replaceWith(fallback), { once: true });
      return img;
    }

    function runThumbnails() {
      if (task.signal.aborted || voice?.loading || thumbnailTimer || thumbnailJob || !thumbnailQueue.size ||
          !panel.open || layout.inert || doc.hidden || !valid()) return;
      thumbnailTimer = root.setTimeout(async () => {
        thumbnailTimer = undefined;
        if (task.signal.aborted || voice?.loading || !panel.open || layout.inert || doc.hidden || !valid()) return;
        const tile = thumbnailQueue.values().next().value;
        if (!tile) return;
        thumbnailQueue.delete(tile);
        if (!tile.node.isConnected) { runThumbnails(); return; }
        const controller = new AbortController();
        thumbnailJob = { tile, controller };
        try {
          const poster = await core.loadThumbnail(initial.store, tile.entry, controller.signal);
          if (controller.signal.aborted || !tile.node.isConnected || !valid()) return;
          tile.done = true;
          if (poster) {
            tile.url = URL.createObjectURL(poster);
            tile.art.replaceWith(el("img", "", { alt: "", src: tile.url, decoding: "async" }));
          }
        } catch {
          if (!controller.signal.aborted) tile.done = true;
        } finally {
          thumbnailJob = undefined;
          if (controller.signal.aborted && tile.visible && tile.node.isConnected && !tile.done) thumbnailQueue.add(tile);
          runThumbnails();
        }
      }, 120);
    }

    function observeTile(tile, visible) {
      tile.visible = visible;
      if (!visible) {
        thumbnailQueue.delete(tile);
        if (thumbnailJob?.tile === tile) thumbnailJob.controller.abort();
      } else if (!tile.done && thumbnailJob?.tile !== tile) thumbnailQueue.add(tile);
      runThumbnails();
    }

    const thumbnailObserver = typeof root.IntersectionObserver === "function" ? new root.IntersectionObserver(changes => {
      for (const change of changes) {
        const tile = observedTiles.get(change.target);
        if (tile?.node.isConnected) observeTile(tile, change.isIntersecting);
      }
    }, { root: gallery }) : null;

    function pauseThumbnails() {
      root.clearTimeout(thumbnailTimer);
      thumbnailTimer = undefined;
      thumbnailJob?.controller.abort();
    }

    function releaseTile(tile) {
      if (voice?.tile === tile) stopVoice();
      thumbnailObserver?.unobserve(tile.node);
      observeTile(tile, false);
      if (tile.url) URL.revokeObjectURL(tile.url);
      tile.node.remove();
    }

    function visibilityChanged() {
      if (doc.hidden) pauseThumbnails();
      else runThumbnails();
    }
    doc.addEventListener("visibilitychange", visibilityChanged);

    function tileFor(e) {
      const node = el("article", "", { class: "tile" });
      const name = itemLabel(e);
      const tile = { node, entry: e, done: true };
      if (e.kind === "voice") {
        tile.voiceCard = el("div", "", { class: "voice-card" });
        tile.play = btn(L("Reproduzir mensagem de voz", "Play voice message"));
        tile.play.addEventListener("click", () => playVoice(tile));
        tile.voiceCard.append(tile.play);
        node.append(tile.voiceCard);
      } else {
        const visual = btn("", { class: "preview-button", "aria-label": L(`Abrir ${name}`, `Open ${name}`) });
        tile.art = thumbnail(e);
        visual.append(tile.art);
        if (e.kind === "video") visual.append(el("span", kinds.video, { class: "type-badge", "aria-hidden": "true" }));
        visual.addEventListener("click", () => showPreview(e));
        node.append(visual);
      }
      const label = el("label", "", { class: "tile-select" });
      const check = el("input", "", { type: "checkbox", "aria-label": L(`Selecionar ${name}`, `Select ${name}`) });
      check.addEventListener("change", () => setChosen(e, check.checked));
      label.append(check);

      const caption = btn("", {
        class: "tile-caption",
        title: `${name}\n${description(e)}`,
        "aria-label": L(`Detalhes de ${name}`, `Details for ${name}`),
        "aria-description": description(e),
      });
      function captionRow(label, value) {
        const row = el("span", "", { class: "tile-caption-row" });
        row.append(el("span", label, { class: "tile-name" }), el("span", value, { class: "tile-datum" }));
        return row;
      }
      caption.append(captionRow(name, e.bytes == null ? "—" : size(e.bytes)));
      caption.append(captionRow(e.chatName, e.when ? itemDate(e) : "—"));
      caption.addEventListener("click", () => showCardDetails(e));
      node.append(label, caption);
      const auto = core.canLoadThumbnail(e);
      tile.check = check;
      tile.done = !auto || tile.art.tagName === "IMG";
      function startObserving() {
        if (thumbnailObserver) {
          observedTiles.set(node, tile);
          thumbnailObserver.observe(node);
        } else observeTile(tile, true);
      }
      if (!tile.done) startObserving();
      else if (auto && tile.art.tagName === "IMG") {
        tile.art.addEventListener("error", () => {
          if (task.signal.aborted || !node.isConnected) return;
          tile.art = node.querySelector(".preview-button").firstElementChild;
          tile.done = false;
          startObserving();
        }, { once: true });
      }
      return tile;
    }
    function fitGallery() {
      const width = gallery.clientWidth, height = gallery.clientHeight;
      if (!width || !height) return false;
      const nextColumns = Math.max(1, Math.min(6, Math.floor((width + cardGap) / (minimumCardWidth + cardGap))));
      const nextRows = Math.max(1, Math.min(3, Math.floor((height + cardGap) / (minimumCardHeight + cardGap))));
      if (nextColumns === columns && nextRows === rows) return false;
      const firstVisible = page * pageSize;
      columns = nextColumns;
      rows = nextRows;
      pageSize = columns * rows;
      page = Math.floor(firstVisible / pageSize);
      gallery.style.setProperty("--columns", String(columns));
      gallery.style.setProperty("--rows", String(rows));
      return true;
    }

    function render() {
      fitGallery();
      const view = currentView = matches();
      const pages = Math.max(1, Math.ceil(view.length / pageSize));
      page = Math.min(page, pages - 1);
      const visible = view.slice(page * pageSize, (page + 1) * pageSize);
      const keys = new Set(visible.map(e => e.hash));
      for (const [hash, tile] of tiles) {
        if (!keys.has(hash)) { releaseTile(tile); tiles.delete(hash); }
      }
      const focused = shadow.activeElement;
      for (const [index, e] of visible.entries()) {
        let tile = tiles.get(e.hash);
        if (!tile || tile.entry !== e) {
          if (tile) releaseTile(tile);
          tile = tileFor(e);
          tiles.set(e.hash, tile);
        }
        tile.check.checked = chosen.has(e.hash);
        const next = gallery.children[index] || null;
        if (next !== tile.node) gallery.insertBefore(tile.node, next);
      }
      if (focused && focused.isConnected && focused !== shadow.activeElement) focused.focus({ preventScroll: true });
      pager.hidden = pages <= 1;
      prevPage.disabled = page === 0;
      nextPage.disabled = page >= pages - 1;
      pageLabel.textContent = L(`Página ${page + 1} de ${pages}`, `Page ${page + 1} of ${pages}`);
      selectionStatus(view);
      if (filter && !scanning && complete) status.textContent = view.length
        ? L(`${view.length} cópias locais encontradas.`, `${view.length} local copies found.`)
        : L("Nenhuma cópia local corresponde aos filtros.", "No local copies match these filters.");
    }
    function applyFilter() {
      filter = min.validity.valid && max.validity.valid ? snapshot() : null;
      page = 0;
      gallery.scrollTop = 0;
      const hasKind = selectedKinds().length > 0;
      large.setAttribute("aria-pressed", String(Number(min.value) === largeMin));
      old.setAttribute("aria-pressed", String(date.value === oldDate()));
      allKinds.setAttribute("aria-pressed", String(!hasKind));
      reset.hidden = !hasKind && !date.value && !min.value && !max.value && !!filter;
      if (!filter) {
        moreFilters.open = true;
        status.textContent = L("Verifique os filtros e tamanhos.", "Check the filters and size range.");
      }
      render();
    }

    function galleryResized() {
      if (!task.signal.aborted && panel.open && fitGallery()) render();
    }
    const galleryObserver = typeof root.ResizeObserver === "function" ? new root.ResizeObserver(galleryResized) : null;
    if (galleryObserver) galleryObserver.observe(gallery);
    else root.addEventListener("resize", galleryResized);

    function closeOverlay() {
      previewTask?.abort();
      previewTask = undefined;
      const player = overlay.querySelector("video, audio");
      if (player) {
        player.pause();
        player.removeAttribute("src");
        player.load();
      }
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = undefined;
      overlay.replaceChildren();
      overlay.hidden = true;
      layout.inert = false;
      overlayFocus?.focus({ preventScroll: true });
      overlayFocus = undefined;
      runThumbnails();
    }

    function openOverlay(keepVoice = false) {
      if (!keepVoice) stopVoice();
      overlayFocus = shadow.activeElement;
      layout.inert = true;
      pauseThumbnails();
      overlay.replaceChildren();
      overlay.hidden = false;
    }

    function showCardDetails(entry) {
      if (!valid()) return;
      openOverlay(true);
      const heading = el("header");
      const back = btn(L("Voltar à galeria", "Back to gallery"));
      heading.append(el("h2", itemLabel(entry)), back);
      overlay.append(heading);
      if (entry.chatName) overlay.append(el("p", entry.chatName));
      overlay.append(el("p", `${itemDate(entry)} · ${size(entry.bytes)}`));
      back.addEventListener("click", closeOverlay);
      back.focus();
    }

    async function openInChat(e, button, notice, current) {
      button.disabled = true;
      const opened = await root.__whatrustOpenMediaMessage(e.messageId, e.chatId);
      if (!valid() || !current()) return;
      if (opened) {
        stopVoice();
        closeOverlay();
        panel.close();
        pauseThumbnails();
        returnButton.hidden = false;
        returnButton.focus();
      } else {
        button.disabled = false;
        notice.textContent = L("Não foi possível abrir a mensagem.", "Could not open the message.");
      }
    }

    function disposeVoice(job) {
      if (job.audio) {
        job.audio.pause();
        job.audio.removeAttribute("src");
        job.audio.load();
        job.audio = undefined;
      }
      if (job.url) URL.revokeObjectURL(job.url);
      job.url = undefined;
    }

    function stopVoice() {
      if (!voice) return;
      const job = voice;
      voice = undefined;
      job.controller.abort();
      disposeVoice(job);
      job.tile.voiceCard.replaceChildren(job.tile.play);
    }

    async function playVoice(tile) {
      if (!valid()) return;
      stopVoice();
      pauseThumbnails();
      const job = voice = { tile, controller: new AbortController(), loading: true };
      const signal = job.controller.signal, card = tile.voiceCard, entry = tile.entry;
      const current = () => voice === job && tile.node.isConnected && valid();
      const inputFocus = shadow.activeElement === tile.play;
      tile.play.textContent = L("Reproduzir mensagem de voz", "Play voice message");
      tile.play.removeAttribute("aria-label");
      const notice = el("p", L("Carregando mensagem de voz…", "Loading voice message…"), { role: "status" });
      card.replaceChildren(notice);

      function unavailable(retryable = false) {
        if (!current()) return;
        const restoreFocus = card.contains(shadow.activeElement) || (inputFocus && !shadow.activeElement);
        stopVoice();
        notice.textContent = L("Áudio local indisponível.", "Local audio unavailable.");
        const openChat = btn(L("Abrir na conversa", "Open in chat"));
        openChat.disabled = !entry.messageId || typeof root.__whatrustOpenMediaMessage !== "function";
        openChat.addEventListener("click", event => {
          if (event.isTrusted && valid()) openInChat(entry, openChat, notice, () => openChat.isConnected && !layout.inert);
        });
        card.replaceChildren(notice, openChat);
        if (retryable) {
          tile.play.textContent = L("Tentar", "Retry");
          tile.play.setAttribute("aria-label", L("Tentar reproduzir novamente", "Retry playback"));
          card.insertBefore(tile.play, openChat);
        }
        if (restoreFocus && (retryable || !openChat.disabled)) {
          (retryable ? tile.play : openChat).focus({ preventScroll: true });
        }
        runThumbnails();
      }

      function display(blob, allowConversion) {
        disposeVoice(job);
        job.url = URL.createObjectURL(blob);
        const audio = job.audio = el("audio", "", { "aria-label": L("Mensagem de voz", "Voice message") });
        audio.controls = true;
        audio.preload = "auto";
        audio.addEventListener("error", () => {
          if (!current() || job.audio !== audio) return;
          if (allowConversion) convert(blob);
          else unavailable();
        }, { once: true });
        audio.src = job.url;
        card.replaceChildren(audio);
        audio.play().catch(() => {});
        if (inputFocus && (shadow.activeElement === tile.play || !shadow.activeElement)) audio.focus({ preventScroll: true });
        job.loading = false;
        runThumbnails();
      }

      async function convert(blob) {
        const invoke = root.__TAURI__?.core?.invoke;
        if (!invoke || blob.size > 4 * 1024 * 1024) { unavailable(); return; }
        job.loading = true;
        pauseThumbnails();
        notice.textContent = L("Preparando reprodução…", "Preparing voice playback…");
        disposeVoice(job);
        card.replaceChildren(notice);
        try {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          while (voiceConversion && current()) await voiceConversion.catch(() => {});
          if (!current()) return;
          const conversion = voiceConversion = invoke("preview_voice_wav", bytes);
          let wav;
          try { wav = await conversion; }
          finally { if (voiceConversion === conversion) voiceConversion = undefined; }
          if (!current()) return;
          const decoded = Uint8Array.from(root.atob(wav), c => c.charCodeAt(0));
          display(new Blob([decoded], { type: "audio/wav" }), false);
        } catch (error) { unavailable(String(error) === "busy"); }
      }

      try {
        const blob = await core.loadPreview(initial.store, entry, signal);
        if (!current()) return;
        if (!blob) { unavailable(); return; }
        display(blob, blob.type === "audio/ogg");
      } catch { unavailable(true); }
    }

    function showPreview(e) {
      if (!valid()) return;
      openOverlay();
      const request = new AbortController();
      previewTask = request;
      const h = el("header"), heading = el("h2", itemLabel(e)), back = btn(L("Voltar à galeria", "Back to gallery")); h.append(heading,back);
      const media = el("div", L("Carregando prévia…", "Loading preview…"), { class:"media" }), details = el("p", description(e)), openChat = btn(L("Abrir na conversa", "Open in chat"));
      const notice = el("p", "", { role: "status" });
      overlay.append(h, media, details, notice, openChat);
      back.addEventListener("click", closeOverlay);
      openChat.disabled = !e.messageId || typeof root.__whatrustOpenMediaMessage !== "function";
      openChat.addEventListener("click", event => {
        if (event.isTrusted && valid()) openInChat(e, openChat, notice, () => !request.signal.aborted);
      });
      back.focus();
      function fallback() {
        if (request.signal.aborted || !valid()) return;
        media.replaceChildren(thumbnail(e));
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = undefined;
        notice.textContent = L("Prévia local indisponível.", "Local preview unavailable.");
      }
      core.loadPreview(initial.store, e, request.signal).then(blob => {
        if (request.signal.aborted || !valid()) return;
        if (!blob) { fallback(); return; }
        previewUrl = URL.createObjectURL(blob);
        const node = el(e.kind === "photo" ? "img" : "video");
        if (e.kind === "photo") node.alt = itemLabel(e);
        else { node.controls = true; node.preload = "metadata"; }
        node.addEventListener("error", fallback, { once: true });
        node.src = previewUrl;
        media.replaceChildren(node);
      }).catch(fallback);
    }

    function listPager(list, label, items, rowFor) {
      const nav = el("nav", "", { class: "pager", "aria-label": label });
      const previous = btn(L("Anterior", "Previous")), next = btn(L("Próxima", "Next"));
      const counter = el("span", "", { "aria-live": "polite" });
      const batchSize = 30;
      let index = 0, busy = false;
      nav.append(previous, counter, next);
      function updateControls() {
        const pages = Math.max(1, Math.ceil(items.length / batchSize));
        nav.hidden = pages <= 1;
        previous.disabled = busy || index === 0;
        next.disabled = busy || index >= pages - 1;
        counter.textContent = L(`Página ${index + 1} de ${pages}`, `Page ${index + 1} of ${pages}`);
      }
      function refresh() {
        index = Math.min(index, Math.max(0, Math.ceil(items.length / batchSize) - 1));
        const start = index * batchSize;
        list.replaceChildren(...items.slice(start, start + batchSize).map((item, offset) => rowFor(item, start + offset)));
        list.scrollTop = 0;
        updateControls();
      }
      function move(amount, button, other) {
        const focused = shadow.activeElement === button;
        index += amount;
        refresh();
        if (focused && button.disabled) other.focus();
      }
      previous.addEventListener("click", () => move(-1, previous, next));
      next.addEventListener("click", () => move(1, next, previous));
      refresh();
      return { nav, refresh, setBusy(value) { busy = list.inert = value; updateControls(); } };
    }

    function showReview() {
      openOverlay(); const h = el("header"), heading = el("h2", L("Revisar seleção", "Review selected")), back = btn(L("Voltar à galeria", "Back to gallery")); h.append(heading,back); const note = el("p", L("As mensagens permanecem nas conversas. O WhatsApp pode baixar novamente arquivos disponíveis.", "Messages remain in your chats. WhatsApp may download available files again.")), list = el("ul", "", { class:"review-list" }), remove = btn(L("Remover deste computador", "Remove from this computer"), { class:"danger" });
      const progress = el("p", "", { role: "status" });
      function refreshHeading() {
        const total = selectedSize();
        heading.textContent = L(`Revisar ${chosen.size} selecionados · ${total}`, `Review ${chosen.size} selected · ${total}`);
        remove.disabled = !chosen.size || removing;
      }
      const selectedRows = [...chosen];
      const reviewPages = listPager(list, L("Páginas da seleção", "Selection pages"), selectedRows, ([hash, { entry }], index) => {
        const li = el("li"), label = el("label"), name = itemLabel(entry);
        const check = el("input", "", { type: "checkbox", "aria-label": L(`Selecionar ${name}`, `Select ${name}`) });
        check.checked = true;
        check.addEventListener("change", () => {
          const position = [...list.children].indexOf(li);
          chosen.delete(hash);
          selectedRows.splice(index, 1);
          const top = list.scrollTop;
          reviewPages.refresh();
          list.scrollTop = top;
          refreshHeading();
          selectionStatus();
          const next = list.children[Math.min(position, list.children.length - 1)];
          (next?.querySelector("input") || back).focus();
        });
        label.append(check);
        const poster = tiles.get(hash)?.url || entry.thumbnail;
        if (poster) {
          label.append(el("img", "", { src: poster, alt: "", width: "48", height: "48", loading: "lazy", decoding: "async" }));
        }
        label.append(el("span", `${name} · ${description(entry)}`));
        li.append(label);
        return li;
      });
      overlay.append(h, note, list, reviewPages.nav, progress, remove);
      back.addEventListener("click", () => { closeOverlay(); render(); });
      refreshHeading();
      back.focus();
      remove.addEventListener("click", async event => {
        if (!event.isTrusted || removing || !chosen.size || !valid()) return;
        if (cleanup?.status === "running") {
          progress.textContent = L("A limpeza semanal está terminando. Tente novamente em instantes.", "Weekly cleanup is finishing. Try again in a moment.");
          return;
        }
        removing = true;
        remove.disabled = back.disabled = true;
        reviewPages.setBusy(true);
        const selected = new Map(chosen);
        progress.textContent = L("Conferindo cópias selecionadas…", "Checking selected copies…");
        try {
          const sizes = await core.cacheSizes(root.indexedDB, task.signal);
          if (!valid() || task.signal.aborted) throw new Error("unavailable");
          let cursor;
          const confirmed = await core.inventory(initial.read, initial.store, task.signal, {
            sizes, restrict: new Set(selected.keys()), yieldControl, chatName: root.__wrMediaChatName,
            onCursor: id => { cursor = id; },
          });
          const eligible = confirmed.filter(e => selected.has(e.hash) && core.matches(e, selected.get(e.hash).filter));
          if (!valid() || task.signal.aborted) throw new Error("unavailable");
          const found = new Set(confirmed.map(e => e.hash));
          const eligibleKeys = new Set(eligible.map(e => e.hash));
          const outcomes = new Map();
          for (const hash of selected.keys()) {
            if (!found.has(hash)) outcomes.set(hash, "missing");
            else if (!eligibleKeys.has(hash)) outcomes.set(hash, "skipped");
          }
          const noLongerMatches = confirmed.length - eligible.length;
          for (const hash of selected.keys()) if (!found.has(hash)) { entries.delete(hash); chosen.delete(hash); }
          for (const entry of confirmed) entries.set(entry.hash, entry);
          progress.textContent = L("Removendo cópias locais…", "Removing local copies…");
          const recheck = core.watchNewReferences(initial.read, cursor, selected, task.signal);
          const lateSkipped = new Set();
          const result = await core.remove(initial.store, eligible, valid, (counts, entry) => {
            outcomes.set(entry.hash, entry.status);
            if (entry.status === "skipped") lateSkipped.add(entry.hash);
            else if (entry.status !== "failed") entries.delete(entry.hash);
            if (entry.status !== "failed") chosen.delete(entry.hash);
            const checked = counts.removed + counts.missing + counts.skipped + counts.failed;
            progress.textContent = L(`Processadas: ${checked} de ${eligible.length}`, `Processed ${checked} of ${eligible.length}`);
          }, recheck);
          if (!valid()) return;
          if (lateSkipped.size) {
            try {
              await core.refreshEntries(initial.read, initial.store, task.signal, entries, lateSkipped, {
                sizes, deferSizes: true, yieldControl, chatName: root.__wrMediaChatName,
              });
            } catch (_) { /* Omit stale entries until the gallery is reopened. */ }
            if (!valid()) return;
          }
          const unavailable = selected.size - confirmed.length + result.missing;
          const skipped = noLongerMatches + eligible.length - result.removed - result.missing - result.failed;
          for (const e of confirmed) if (!eligibleKeys.has(e.hash)) chosen.delete(e.hash);
          const ok = L(`Removidas: ${result.removed} (${size(result.bytes)}).`, `Removed ${result.removed} (${size(result.bytes)}).`);
          const details = [ok];
          if (unavailable) details.push(L(`Indisponíveis: ${unavailable}.`, `Already gone or unavailable: ${unavailable}.`));
          if (skipped) details.push(L(`Ignoradas: ${skipped}.`, `Skipped: ${skipped}.`));
          if (result.failed) details.push(L(`Falhas: ${result.failed}.`, `Could not remove: ${result.failed}.`));
          report.textContent = details.join(" ");
          const results = el("ul");
          const outcomeText = {
            removed: L("Removido", "Removed"), missing: L("Indisponível", "Already gone or unavailable"),
            failed: L("Falha", "Could not remove"), skipped: L("Ignorado", "Skipped"),
          };
          const resultPages = listPager(results, L("Páginas dos resultados", "Result pages"), [...selected], ([hash, { entry }]) =>
            el("li", `${outcomeText[outcomes.get(hash) || "skipped"]} · ${itemLabel(entry)} · ${description(entry)}`));
          reportDetails.replaceChildren(el("summary", L("Ver resultado por arquivo", "See results by file")), results, resultPages.nav);
          reportDetails.open = false;
          reportDetails.hidden = false;
          closeOverlay();
          render();
        } catch { progress.textContent = L("Não foi possível concluir a remoção. Verifique a conta e tente novamente.", "Could not complete removal. Check the account and try again."); }
        finally { removing = false; back.disabled = false; remove.disabled = !chosen.size; reviewPages.setBusy(false); selectionStatus(); }
      });
    }
    function destroy() {
      root.clearInterval(identityTimer);
      task.abort();
      pauseThumbnails();
      thumbnailObserver?.disconnect();
      galleryObserver?.disconnect();
      if (!galleryObserver) root.removeEventListener("resize", galleryResized);
      doc.removeEventListener("visibilitychange", visibilityChanged);
      for (const tile of tiles.values()) releaseTile(tile);
      closeOverlay();
      host.remove();
      active = null;
    }
    function resume() {
      if (!panel.open) panel.showModal();
      returnButton.hidden = true;
      connect();
      runThumbnails();
    }
    active = { account, accountId, canResume: () => !initial || valid(), destroy, resume };
    const identityTimer = root.setInterval(() => {
      if (root.__whatrustLocked || (initial && !valid())) destroy();
      else connect();
    }, 1000);
    close.addEventListener("click", () => { if (!removing) destroy(); }); panel.addEventListener("cancel", e => { e.preventDefault(); if (removing) return; if (!overlay.hidden) { closeOverlay(); render(); } else destroy(); }); returnButton.addEventListener("click", () => { if (valid()) resume(); else destroy(); });
    all.addEventListener("click", () => {
      if (!complete || !filter) return;
      const clear = currentView.every(e => chosen.has(e.hash));
      const appliedFilter = cloneFilter(filter);
      for (const e of currentView) {
        if (clear) chosen.delete(e.hash);
        else if (!chosen.has(e.hash)) chosen.set(e.hash, { entry: e, filter: appliedFilter });
      }
      render();
    });
    review.addEventListener("click", showReview); sort.addEventListener("change", () => showPage(0)); for (const input of [date,min,max]) input.addEventListener("input", applyFilter);
    for (const b of Object.values(kindButtons)) b.addEventListener("click", () => { const on = b.getAttribute("aria-pressed") !== "true"; b.setAttribute("aria-pressed", String(on)); b.classList.toggle("active",on); applyFilter(); });
    function resetKinds() {
      for (const button of Object.values(kindButtons)) {
        button.setAttribute("aria-pressed", "false");
        button.classList.remove("active");
      }
    }
    allKinds.addEventListener("click", () => { resetKinds(); applyFilter(); });
    reset.addEventListener("click", () => {
      resetKinds();
      for (const input of [date, min, max]) input.value = "";
      applyFilter();
      allKinds.focus();
    });
    function showPage(next) {
      page = next;
      gallery.scrollTop = 0;
      render();
      if (shadow.activeElement === prevPage && prevPage.disabled) nextPage.focus();
      if (shadow.activeElement === nextPage && nextPage.disabled) prevPage.focus();
    }
    prevPage.addEventListener("click", () => showPage(page - 1));
    nextPage.addEventListener("click", () => showPage(page + 1));
    function oldDate() {
      const d = new Date();
      d.setDate(d.getDate() - 90);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
    large.addEventListener("click", () => { min.value = Number(min.value) === largeMin ? "" : String(largeMin); applyFilter(); });
    old.addEventListener("click", () => { date.value = date.value === oldDate() ? "" : oldDate(); applyFilter(); });
    panel.showModal(); applyFilter();
    function connect() {
      if (initial || task.signal.aborted) return;
      const available = api(), accountIdentity = root.__wrMediaAccountIdentity?.();
      if (!available || !accountIdentity) {
        if (filter) {
          const waiting = L("Aguardando o WhatsApp. Entre na conta se solicitado.", "Waiting for WhatsApp. Sign in if prompted.");
          if (status.textContent !== waiting) status.textContent = waiting;
        }
        return;
      }
      initial = available;
      identity = accountIdentity;
      scan();
    }
    function yieldControl() {
      return new Promise(resolve => root.setTimeout(resolve, 0));
    }
    async function scan() {
      scanning = true;
      if (filter) status.textContent = L("Verificando mensagens locais…", "Checking local messages…");
      selectionStatus();
      try {
        const sizes = await core.cacheSizes(root.indexedDB, task.signal);
        if (!valid() || task.signal.aborted) return;
        let nextProgress = 0;
        const found = await core.inventory(initial.read, initial.store, task.signal, {
          sizes, deferSizes: true, yieldControl, chatName: root.__wrMediaChatName,
          onProgress(count) {
            if (!filter || performance.now() < nextProgress) return;
            nextProgress = performance.now() + 500;
            status.textContent = L(`${count} mensagens verificadas…`, `${count} messages checked…`);
          },
        });
        if (!valid() || task.signal.aborted) return;
        for (const e of found) entries.set(e.hash, e);
        scanning = false;
        complete = true;
        render();
      } catch {
        scanning = false;
        if (task.signal.aborted) return;
        status.textContent = L("Não foi possível consultar a mídia local. Feche e tente novamente.", "Could not read local media. Close and try again.");
        selectionStatus();
      }
    }
    connect();
    return true;
  }

  function startCleanup({ id, identity, kinds, cutoff } = {}) {
    if (cleanup && (cleanup.status === "pending" || cleanup.status === "running")) {
      if (performance.now() - cleanup.heartbeat >= cleanupLeaseMs) cancelCleanup(cleanup.id);
      if (cleanup.status !== "paused") return false;
    }
    if (active || root.__whatrustLocked ||
        typeof id !== "string" || !identity || root.__wrMediaAccountIdentity?.() !== identity ||
        !Array.isArray(kinds) || kinds.some(kind => !["photo", "video", "voice"].includes(kind)) ||
        !Number.isSafeInteger(cutoff) || cutoff >= Date.now() - 29 * 86_400_000) return false;
    const session = api();
    const filter = core.filters("", new Set(kinds), "", "");
    if (!session || !filter) return false;
    filter.cutoff = cutoff;
    const task = new AbortController();
    const job = cleanup = { id, task, status: "pending", heartbeat: performance.now(), removed: 0, failed: 0 };
    const valid = () => !task.signal.aborted && !active && !root.__whatrustLocked &&
      performance.now() - job.heartbeat < cleanupLeaseMs && root.__wrMediaAccountIdentity?.() === identity &&
      root.WPP?.whatsapp?.LruMediaStore === session.store;
    const yieldControl = () => new Promise(resolve => root.setTimeout(resolve, 0));
    // The first status request confirms the native scheduler still authorizes this job.
    job.run = async () => {
      if (!valid()) { cancelCleanup(id); return; }
      job.status = "running";
      let removed = 0, failed = 0;
      try {
        const sizes = await core.cacheSizes(root.indexedDB, task.signal);
        if (!valid()) return;
        let cursor;
        const entries = await core.inventory(session.read, session.store, task.signal, {
          sizes, deferSizes: true, yieldControl, onCursor: value => { cursor = value; },
        });
        if (!valid()) return;
        const eligible = entries.filter(entry => core.matches(entry, filter));
        const selected = new Map(eligible.map(entry => [entry.hash, { filter }]));
        const recheck = core.watchNewReferences(session.read, cursor, selected, task.signal);
        ({ removed, failed } = await core.remove(session.store, eligible, valid, null, recheck));
      } catch {
        failed++;
      } finally {
        job.status = valid() ? "done" : "paused";
        job.removed = removed;
        job.failed = failed;
      }
    };
    return true;
  }

  function cleanupStatus(id) {
    if (!cleanup || cleanup.id !== id) return null;
    if (cleanup.status === "pending" || cleanup.status === "running") {
      const currentTime = performance.now();
      if (currentTime - cleanup.heartbeat >= cleanupLeaseMs) cancelCleanup(id);
      else if (!cleanup.task.signal.aborted) {
        cleanup.heartbeat = currentTime;
        if (cleanup.status === "pending") cleanup.run();
      }
    }
    return { status: cleanup.status, removed: cleanup.removed, failed: cleanup.failed };
  }

  function cancelCleanup(id) {
    if (!cleanup || (id !== undefined && cleanup.id !== id)) return;
    if (cleanup.status === "pending") cleanup.status = "paused";
    if (cleanup.status === "paused" || cleanup.status === "running") cleanup.task.abort();
  }

  root.__whatrustOpenMediaStorage = open;
  root.__wrStartMediaCleanup = startCleanup;
  root.__wrMediaCleanupStatus = cleanupStatus;
  root.__wrCancelMediaCleanup = cancelCleanup;
  root.__wrMediaStorageLockChanged = () => {
    if (!root.__whatrustLocked) return;
    cancelCleanup();
    active?.destroy();
  };
})(globalThis);
