/* Offline indicator for a WhatsApp session that stopped syncing.
 *
 * After the computer sleeps, or the window sits unused, WhatsApp's socket can
 * die while the chat list still looks signed in. The page then has no banner
 * and its own reconnect control never appears, so there is nothing to click.
 * This watches the session and, when sync is gone or can no longer be trusted,
 * shows a small rail button with Reconnect. Reconnect uses the same recovery as a stuck
 * WhatsApp reconnect button: drop the service worker, then reload the page.
 *
 * The socket's own state is not enough. On a live session it stays the string
 * "CONNECTED" while the bytes move on a MessagePort, not on the Worker
 * "message" event. A reading that merely stayed connected, or a network
 * "online" event after wake, is not proof that sync resumed. We watch the
 * ports attached to WhatsApp's bootstrap worker so unrelated browser traffic
 * doesn't clear the warning. One message is not a recovery. A run of traffic
 * across the settle window keeps the button hidden for a few minutes, even if
 * a socket reading, the browser flag, or a banner still says otherwise. The
 * red offline label is only for WhatsApp's own banner, or a socket that is
 * down while that traffic has gone quiet. A healthy connection can sit quiet
 * indefinitely.
 */
(function () {
  "use strict";
  var root = typeof window !== "undefined" ? window : globalThis;

  var LIMITS = {
    stallMs: 3 * 60 * 1000,
    hiddenStallMs: 30 * 60 * 1000,
    // A freeze this long is a night away. Give a living channel a few seconds
    // to deliver a message before warning; a reconnect still gets the longer grace.
    immediateMs: 10 * 60 * 1000,
    proveMs: 5 * 1000,
    graceMs: 20 * 1000,
    holdMs: 12 * 1000,
    pendingHoldMs: 30 * 1000,
    browserHoldMs: 4 * 1000,
    trafficSettleMs: 2 * 1000,
    // How long a proved burst of sync traffic keeps a doubtful reading quiet.
    recoveryMs: 3 * 60 * 1000,
  };
  // How long a session may stay down before the page reloads itself. Each reload
  // that did not help waits longer; the last wait repeats.
  var RECONNECT_WAITS_MS = [5, 15, 30, 60].map(function (minutes) { return minutes * 60 * 1000; });
  var RECONNECT_KEY = "whatrust.autoReconnects";
  var RECONNECT_CURED_MS = 10 * 60 * 1000;
  // Someone typing, recording or watching gets this long after their last input.
  var RECONNECT_QUIET_MS = 2 * 60 * 1000;
  var PENDING = { OPENING: 1, PAIRING: 1, SYNCING: 1, RESUMING: 1, CONNECTING: 1 };
  var DEAD_CONNECTION = { DISCONNECTED: 1, DISCONNECTING: 1, OFFLINE: 1, TIMEOUT: 1 };
  // Phrases WhatsApp shows when the linked computer is down. Kept off the
  // message list: a quoted "not connected" inside a chat is not the banner.
  var OFFLINE_TEXT = /phone not connected|computer not connected|your computer is not connected|not connected to the internet|no internet|click to reconnect|telefone desconectado|computador desconectado|computador n[aã]o est[aá] conectad|n[aã]o est[aá] conectad|sem conex[aã]o|sem internet|clique para reconectar|tel[eé]fono desconectado|sin conexi[oó]n|sin internet|haz clic para volver a conectar|nicht verbunden|keine verbindung|erneut verbinden|pas connect[eé]|aucune connexion|se reconnecter/i;

  function L(pt, en) {
    return root.__WR_LANG === "en" ? en : pt;
  }

  function clone(state) {
    return {
      lastTick: state.lastTick,
      wakeAt: state.wakeAt,
      stallGap: state.stallGap,
      stallCause: state.stallCause,
      hiddenAt: state.hiddenAt,
      trafficAt: state.trafficAt,
      trafficSince: state.trafficSince,
      sawLiveEvent: state.sawLiveEvent,
      reading: state.reading,
      offlineSince: state.offlineSince,
      pendingSince: state.pendingSince,
      browserOfflineSince: state.browserOfflineSince,
      domOffline: state.domOffline,
      loggedIn: state.loggedIn,
      dismissedReason: state.dismissedReason,
    };
  }

  function initialState() {
    return {
      lastTick: null,
      wakeAt: null,
      stallGap: 0,
      stallCause: "",
      hiddenAt: null,
      trafficAt: null,
      trafficSince: null,
      sawLiveEvent: false,
      reading: null,
      offlineSince: null,
      pendingSince: null,
      browserOfflineSince: null,
      domOffline: false,
      loggedIn: false,
      dismissedReason: "",
    };
  }

  function enumName(wpp, value, name) {
    if (value == null) return "";
    var table = wpp && wpp.whatsapp && wpp.whatsapp.enums && wpp.whatsapp.enums[name];
    if (table) {
      for (var key in table) {
        if (Object.prototype.hasOwnProperty.call(table, key) && table[key] === value) return String(key);
      }
    }
    return typeof value === "string" ? value : "";
  }

  // null: WA-JS is not on the page yet. pending: WhatsApp is mid-handshake.
  // live: the socket says the session can receive messages. networkDown is only
  // isOnline() — presence, not proof the socket died.
  function connectionReading(wpp) {
    if (!wpp || !wpp.conn) return null;
    var online;
    try {
      online = typeof wpp.conn.isOnline === "function" ? wpp.conn.isOnline() : undefined;
    } catch (e) {
      online = undefined;
    }
    var stream = {};
    try {
      if (typeof wpp.conn.getStreamData === "function") stream = wpp.conn.getStreamData() || {};
    } catch (e2) {
      stream = {};
    }
    var sock = null;
    try {
      sock = wpp.whatsapp && wpp.whatsapp.Socket;
    } catch (e3) {
      sock = null;
    }
    var stateName = enumName(wpp, sock && sock.state, "SOCKET_STATE");
    var transportName = enumName(wpp, sock && sock.stream, "SOCKET_STREAM");
    var hasSocket = !!(sock && sock.state != null);
    var mode = stream.mode || "";
    var info = stream.info || "";
    var socketDead = DEAD_CONNECTION[stateName] === 1 || DEAD_CONNECTION[transportName] === 1;
    var streamDead = !hasSocket && (mode === "OFFLINE" || info === "OFFLINE");
    if (socketDead || streamDead) return { live: false, pending: false };
    if (online === false) {
      if (hasSocket && stateName === "CONNECTED" && PENDING[transportName] !== 1) {
        return { live: true, pending: false, networkDown: true };
      }
      return { live: false, pending: false, networkDown: true };
    }
    if (hasSocket) {
      if (stateName === "CONNECTED") {
        if (PENDING[transportName] === 1) return { live: false, pending: true };
        return { live: true, pending: false };
      }
      return { live: false, pending: true };
    }
    if (mode === "MAIN" && info === "NORMAL") return { live: true, pending: false };
    return { live: false, pending: true };
  }

  function pageSaysOffline(doc) {
    if (!doc || !doc.querySelectorAll) return false;
    var nodes;
    try {
      nodes = doc.querySelectorAll("[role='alert'], [role='status'], [data-testid*='alert'], [data-testid*='reconnect'], [data-icon='alert-phone'], [data-icon='alert-computer']");
    } catch (e) {
      return false;
    }
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!el) continue;
      if (el.closest && el.closest("#__whatrust_sync_tab, [data-whatrust-sync], #main, [data-id], [hidden], [aria-hidden='true']")) continue;
      if (el.getClientRects && !el.getClientRects().length) continue;
      var text = String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      if (text && text.length < 240 && OFFLINE_TEXT.test(text)) return true;
    }
    return false;
  }

  function chatsOpen(doc) {
    if (!doc || !doc.getElementById) return false;
    if (!doc.getElementById("pane-side") && !doc.getElementById("side")) return false;
    try {
      if (doc.querySelector && doc.querySelector("[data-testid='qrcode'], [data-testid='link-device-qrcode'], [data-testid='qr-code']")) return false;
    } catch (e) {}
    return true;
  }

  function armStall(state, now, gap) {
    var next = clone(state);
    next.wakeAt = now;
    next.stallGap = gap > 0 ? gap : 0;
    next.trafficAt = null;
    next.trafficSince = null;
    next.sawLiveEvent = false;
    return next;
  }

  function noteTick(state, now, stallMs) {
    var next = clone(state);
    var gap = state.lastTick == null ? 0 : now - state.lastTick;
    if (state.lastTick != null && gap >= stallMs) {
      next = armStall(next, now, gap);
      next.stallCause = "paused";
      // Nobody was watching during the pause, so a doubt from before it has
      // not lasted that long. Count it from the next reading.
      next.offlineSince = null;
      next.pendingSince = null;
      next.browserOfflineSince = null;
    }
    next.lastTick = now;
    return next;
  }

  function noteVisibility(state, hidden, now, hiddenStallMs) {
    var next = clone(state);
    if (hidden) {
      if (state.hiddenAt == null) next.hiddenAt = now;
      return next;
    }
    // Hidden is not asleep. While the page kept running, WhatsApp's own
    // keepalive ran too, so a socket that still reads live needs no proof.
    var keptRunning = state.lastTick != null && now - state.lastTick < LIMITS.stallMs &&
      !!(state.reading && state.reading.live && !state.reading.networkDown);
    if (state.hiddenAt != null && now - state.hiddenAt >= hiddenStallMs && !keptRunning &&
        (state.trafficAt == null || elapsed(state.trafficAt, now) >= LIMITS.stallMs)) {
      next = armStall(next, now, now - state.hiddenAt);
      next.stallCause = "hidden";
    }
    next.hiddenAt = null;
    return next;
  }

  function noteTraffic(state, now) {
    var next = clone(state);
    var gap = state.trafficAt == null ? Infinity : now - state.trafficAt;
    // A pause longer than the settle time is a new attempt, not proof the
    // previous one kept going.
    next.trafficSince = state.trafficSince == null || gap > LIMITS.trafficSettleMs ? now : state.trafficSince;
    next.trafficAt = now;
    return next;
  }

  function noteReading(state, reading, now) {
    var next = clone(state);
    var was = state.reading;
    next.reading = reading;
    if (reading && reading.pending) {
      if (state.pendingSince == null) next.pendingSince = now;
    } else {
      next.pendingSince = null;
    }
    // A dead socket and a mere presence failure both need a clock. Only the
    // dead socket, once traffic is quiet, is allowed to say "offline".
    var untrusted = reading && (reading.networkDown || (reading.live === false && !reading.pending));
    if (untrusted) {
      if (state.offlineSince == null) next.offlineSince = now;
    } else {
      next.offlineSince = null;
    }
    // A network "online" event while the socket never left CONNECTED is how a
    // dead session looks after wake. Only a real drop-and-return counts.
    if (state.wakeAt != null && reading && reading.live && was && was.live === false) next.sawLiveEvent = true;
    return next;
  }

  function noteBrowser(state, online, now) {
    var next = clone(state);
    if (online) next.browserOfflineSince = null;
    else if (state.browserOfflineSince == null) next.browserOfflineSince = now;
    return next;
  }

  function noteDom(state, offline) {
    var next = clone(state);
    next.domOffline = !!offline;
    return next;
  }

  function noteLoggedIn(state, loggedIn) {
    var next = clone(state);
    next.loggedIn = !!loggedIn;
    return next;
  }

  function elapsed(since, now) {
    if (since == null) return 0;
    var gap = now - since;
    return gap > 0 ? gap : 0;
  }

  function judge(s) {
    if (!s.loggedIn) return "hidden";
    // A proved run of sync traffic is remembered for a few minutes. A banner,
    // a browser flag, or a socket reading does not override that.
    if (s.recoveryHolds) return "hidden";
    var reason = "hidden";
    var reading = s.reading;
    var socketDown = !!(reading && reading.live === false && !reading.pending && !reading.networkDown);
    var presenceDoubt = !!(reading && reading.networkDown && (s.offlineForMs || 0) >= s.holdMs);
    var browserDoubt = (s.browserOfflineForMs || 0) >= s.browserHoldMs;
    if (s.domOffline) reason = "offline";
    else if (socketDown && (s.offlineForMs || 0) >= s.holdMs) reason = "offline";
    else if (presenceDoubt || browserDoubt) reason = "stale";
    else if (reading && reading.pending && (s.pendingForMs || 0) >= s.pendingHoldMs) reason = "stale";
    else if (s.stalled && !(reading && reading.pending) && (s.sinceWakeMs || 0) >= s.graceMs && !s.confirmedSinceWake) reason = "stale";
    if (reason !== "hidden" && s.dismissedReason === reason) return "hidden";
    return reason;
  }

  function graceFor(gap, limits) {
    var lim = limits || LIMITS;
    return (gap || 0) >= lim.immediateMs ? lim.proveMs : lim.graceMs;
  }

  function stallConfirmed(state, lim) {
    if (!state.reading || !state.reading.live) return false;
    return !!state.sawLiveEvent ||
      (state.trafficAt != null && state.trafficAt >= state.wakeAt + lim.trafficSettleMs);
  }

  // Once the session has shown it survived a pause, the pause is over. Left
  // armed, a socket that dips for a moment hours later would warn at once
  // instead of having to stay down for holdMs.
  function settleStall(state, limits) {
    if (state.wakeAt == null || !stallConfirmed(state, limits || LIMITS)) return state;
    var next = clone(state);
    next.wakeAt = null;
    next.stallGap = 0;
    next.stallCause = "";
    next.sawLiveEvent = false;
    return next;
  }

  function assess(state, now, limits) {
    var lim = limits || LIMITS;
    var stalled = state.wakeAt != null;
    var reading = state.reading;
    var confirmed = !stalled || stallConfirmed(state, lim);
    var proved = state.trafficAt != null && state.trafficSince != null &&
      state.trafficAt - state.trafficSince >= lim.trafficSettleMs;
    var recoveryHolds = proved && elapsed(state.trafficAt, now) <= lim.recoveryMs;
    return judge({
      loggedIn: state.loggedIn,
      domOffline: state.domOffline,
      browserOfflineForMs: elapsed(state.browserOfflineSince, now),
      reading: reading,
      offlineForMs: elapsed(state.offlineSince, now),
      pendingForMs: elapsed(state.pendingSince, now),
      stalled: stalled,
      sinceWakeMs: stalled ? elapsed(state.wakeAt, now) : 0,
      confirmedSinceWake: confirmed,
      recoveryHolds: recoveryHolds,
      dismissedReason: state.dismissedReason || "",
      graceMs: graceFor(state.stallGap, lim),
      holdMs: lim.holdMs,
      pendingHoldMs: lim.pendingHoldMs,
      browserHoldMs: lim.browserHoldMs,
    });
  }

  function settleDismiss(state, now, limits) {
    var next = clone(state);
    if (assess(withDismiss(state, ""), now, limits) === "hidden") next.dismissedReason = "";
    return next;
  }

  function withDismiss(state, reason) {
    var next = clone(state);
    next.dismissedReason = reason;
    return next;
  }

  function noteDismiss(state, now, limits) {
    var reason = assess(withDismiss(state, ""), now, limits);
    if (reason === "hidden") return clone(state);
    return withDismiss(state, reason);
  }

  // Workers can receive either a port made in the page or one transferred
  // back to it. Follow those ports without replacing WhatsApp's handlers or
  // starting a port before WhatsApp does.
  function watchSocketMessages(target, onTraffic, diagnostics) {
    var peers = new WeakMap();
    var watched = new WeakSet();
    if (typeof target.MessageChannel === "function") {
      try {
        target.MessageChannel = new Proxy(target.MessageChannel, {
          construct: function (Channel, args, newTarget) {
            var channel = Reflect.construct(Channel, args, newTarget);
            peers.set(channel.port1, channel.port2);
            peers.set(channel.port2, channel.port1);
            return channel;
          }
        });
      } catch (e) {}
    }

    function watchTransfers(endpoint) {
      var post = endpoint.postMessage;
      endpoint.postMessage = function (message, options) {
        var result = post.apply(this, arguments);
        if (this === endpoint) {
          try {
            var transfer = options && Object.getOwnPropertyDescriptor(options, "transfer");
            var ports = Array.isArray(options) ? options : transfer && transfer.value;
            if (Array.isArray(ports)) {
              ports.forEach(function (port) { watchPort(peers.get(port)); });
            }
          } catch (e) {}
        }
        return result;
      };
      endpoint.addEventListener("message", function (event) {
        if (event.ports) event.ports.forEach(watchPort);
      });
    }

    function watchPort(port) {
      if (!port || watched.has(port)) return;
      watched.add(port);
      if (diagnostics) diagnostics.ports++;
      port.addEventListener("message", onTraffic);
      watchTransfers(port);
    }

    // classic-worker.js calls this only for the WhatsApp bootstrap worker.
    target.__wrWatchSyncWorker = function (worker) {
      if (watched.has(worker)) return;
      watched.add(worker);
      if (diagnostics) diagnostics.workers++;
      watchTransfers(worker);
    };
  }

  function mount(target) {
    if (target.__wrSyncMounted) return;
    var doc = target.document;
    if (!doc) return;
    target.__wrSyncMounted = true;
    var state = noteVisibility(initialState(), doc.visibilityState === "hidden", Date.now(), LIMITS.hiddenStallMs);
    var reported = null;
    var desiredStatus = "online";
    var reporting = false;
    var graceTimer = null;
    var shown = "hidden";
    var trafficQueued = false;
    var diagnostics = { workers: 0, ports: 0 };
    // Correlates events from one page load without logging an account ID.
    var diagnosticView = Math.random().toString(36).slice(2, 10);
    var RECONNECT_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
    // A small rail button, not a banner: it joins the whatRust shortcut stack
    // so it sits above the Media icon and clear of Meta AI, never covering
    // the conversation.
    var tab = doc.createElement("button");
    tab.type = "button";
    tab.id = "__whatrust_sync_tab";
    try { tab.innerHTML = RECONNECT_SVG; } catch (svgErr) { tab.textContent = "↻"; }
    tab.setAttribute("data-whatrust-sync", "1");
    tab.hidden = true;
    tab.style.cssText = "width:40px;height:40px;margin:4px auto;padding:0;border:0;border-radius:12px;display:none;align-items:center;justify-content:center;cursor:pointer;flex:none;position:relative";
    function todoStack() {
      if (!doc.querySelector) return null;
      try {
        return doc.querySelector("[data-wr-todo-stack='native']") || doc.querySelector("[data-wr-todo-stack='1']");
      } catch (stackErr) { return null; }
    }
    function placeTab() {
      var stack = todoStack();
      if (stack) {
        var last = stack.lastElementChild !== undefined ? stack.lastElementChild : stack.lastChild;
        if (tab.parentNode === stack && last === tab) return;
        var switcher = false;
        try { switcher = stack.getAttribute && stack.getAttribute("data-wr-todo-stack") === "1"; } catch (modeErr) {}
        tab.style.position = "relative";
        tab.style.left = "";
        tab.style.right = "";
        tab.style.top = "";
        tab.style.bottom = "";
        tab.style.zIndex = "";
        tab.style.margin = switcher ? "0" : "4px auto";
        tab.style.width = switcher ? "36px" : "40px";
        tab.style.height = switcher ? "36px" : "40px";
        tab.style.borderRadius = switcher ? "50%" : "12px";
        stack.appendChild(tab);
      } else if (doc.documentElement && tab.parentNode !== doc.documentElement) {
        doc.documentElement.appendChild(tab);
        tab.style.position = "fixed";
        tab.style.left = "12px";
        tab.style.bottom = "188px";
        tab.style.zIndex = "100000";
        tab.style.margin = "0";
        tab.style.width = "40px";
        tab.style.height = "40px";
        tab.style.borderRadius = "12px";
      }
    }
    placeTab();
    function stop(event) {
      if (event && event.stopPropagation) event.stopPropagation();
    }
    function paint(reason) {
      var show = !target.__whatrustLocked && reason !== "hidden";
      if (show) placeTab();
      else if (!tab.isConnected && doc.documentElement) placeTab();
      tab.hidden = !show;
      tab.style.display = show ? "flex" : "none";
      if (!show) return;
      if (reason === "offline") {
        tab.style.background = "#d34545";
        tab.style.color = "#fff";
      } else {
        tab.style.background = "#f0bd68";
        tab.style.color = "#30230b";
      }
      var sentence = reason === "offline"
        ? L("O WhatsApp está offline.", "WhatsApp is offline.")
        : L("O WhatsApp pode ter parado de sincronizar.", "WhatsApp may have stopped syncing.");
      var action = L("Reconectar", "Reconnect");
      var full = sentence + " — " + action;
      tab.title = full;
      tab.setAttribute("aria-label", full);
    }
    async function invoke(cmd, args) {
      try {
        var tauri = target.__TAURI__;
        if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return false;
        await tauri.core.invoke(cmd, args);
        return true;
      } catch (e) {
        return false;
      }
    }
    async function report() {
      if (target.__whatrustLocked) {
        reported = null;
        return;
      }
      if (reporting || reported === desiredStatus) return;
      reporting = true;
      var status = desiredStatus;
      var ok = await invoke("report_sync_status", { status: status });
      reported = ok && !target.__whatrustLocked ? status : null;
      reporting = false;
      // A newer reading may have arrived before the tray acknowledged this one.
      if (status !== desiredStatus) report();
    }
    // A suspicion can be dismissed. A session that is actually down stays on
    // the tray, so Reconnect is still there after the button is dismissed.
    function publish() {
      var now = Date.now();
      state = settleStall(state, LIMITS);
      state = settleDismiss(state, now, LIMITS);
      var raw = assess(withDismiss(state, ""), now, LIMITS);
      var next = assess(state, now, LIMITS);
      if (shown !== "hidden" && next === "hidden" && !target.__whatrustLocked) {
        invoke("dlog", { msg: "sync: reconnect button cleared" });
      }
      if (next !== "hidden" && next !== shown && !target.__whatrustLocked) {
        invoke("dlog", { msg: "sync: reconnect button shown (" + next + ")" });
        // These are coarse state indicators only: no message content, account
        // identifiers, URLs, or raw WhatsApp-provided values enter the log.
        var reading = state.reading;
        var socket = !reading ? "unknown" : reading.live ? "live" : reading.pending ? "pending" : "down";
        var trafficAge = state.trafficAt == null ? "none" : String(Math.floor(elapsed(state.trafficAt, now) / 1000));
        invoke("dlog", { msg: "sync: evidence view=" + diagnosticView + " status=" + raw + " socket=" + socket +
          " browser=" + (state.browserOfflineSince == null ? "online" : "offline") +
          " banner=" + (state.domOffline ? "yes" : "no") +
          " visibility=" + (doc.visibilityState === "hidden" ? "hidden" : "visible") +
          " stall_s=" + Math.floor(state.stallGap / 1000) + " stall=" + (state.stallCause || "none") +
          " traffic_age_s=" + trafficAge + " workers=" + diagnostics.workers + " ports=" + diagnostics.ports });
      }
      shown = next;
      paint(shown);
      desiredStatus = raw === "offline" ? "offline" : shown === "stale" ? "stale" : "online";
      // The session is known to be down, whether or not the user presses
      // Reconnect. Record it here too, so a socket that recovers on its own is
      // still swept for the messages it missed (gap-recovery.js).
      if (raw === "offline" && typeof target.__wrGapMark === "function") {
        try {
          target.__wrGapMark();
        } catch (gapErr) {}
      }
      report();
    }
    // WhatsApp may replace either object while this page stays open. Track
    // each emitter so replacements get listeners without duplicating old ones.
    var boundWpps = new WeakMap();
    var boundSockets = new WeakMap();
    function bindEvent(map, emitter, name, listener) {
      var events = map.get(emitter);
      if (!events) { events = new Set(); map.set(emitter, events); }
      if (events.has(name)) return;
      try {
        emitter.on(name, listener || check);
        events.add(name);
      } catch (e) { /* Retry this registration on the next check. */ }
    }
    function bindWpp() {
      var wpp = target.WPP;
      if (!wpp) return;
      if (typeof wpp.on === "function") {
        ["conn.online", "conn.stream_mode_changed", "conn.stream_info_changed"].forEach(function (name) {
          bindEvent(boundWpps, wpp, name);
        });
        // The ports can miss traffic. A message from someone else, or a receipt
        // for one of ours, can only have come from the server.
        bindEvent(boundWpps, wpp, "chat.new_message", function (msg) {
          if (target.WPP === wpp && msg && !(msg.id && msg.id.fromMe)) onTraffic();
        });
        bindEvent(boundWpps, wpp, "chat.msg_ack_change", function () {
          if (target.WPP === wpp) onTraffic();
        });
      }
      var sock = null;
      try { sock = wpp.whatsapp && wpp.whatsapp.Socket; } catch (e2) {}
      if (sock && typeof sock.on === "function") {
        bindEvent(boundSockets, sock, "change:state");
        bindEvent(boundSockets, sock, "change:stream");
      }
    }
    function scheduleGrace() {
      if (state.wakeAt == null || graceTimer === state.wakeAt) return;
      var wake = state.wakeAt;
      var left = graceFor(state.stallGap) - (Date.now() - wake);
      if (left < 0) return;
      graceTimer = wake;
      var fire = function () {
        if (graceTimer !== wake) return;
        graceTimer = null;
        check();
      };
      // Called as a method: a bare setTimeout throws in the webview.
      if (typeof target.setTimeout === "function") target.setTimeout(fire, left + 50);
      else setTimeout(fire, left + 50);
    }
    var downSince = null, upSince = null, lastInput = 0, asking = false, heldBy = "";
    var streams = [];
    // Calls and recordings, wherever WhatsApp shows them.
    try {
      var devices = target.navigator.mediaDevices, openMedia = devices.getUserMedia;
      devices.getUserMedia = function () {
        var opened = openMedia.apply(devices, arguments);
        Promise.resolve(opened).then(function (stream) { streams.push(stream); }, function () {});
        return opened;
      };
    } catch (mediaErr) {}
    // Scrolling too: someone reading a long story may touch nothing else.
    ["keydown", "pointerdown", "wheel"].forEach(function (type) {
      if (target.addEventListener) target.addEventListener(type, function () { lastInput = Date.now(); }, { capture: true, passive: true });
    });
    function reloadsTried(value) {
      try {
        if (value === undefined) return Number(target.sessionStorage.getItem(RECONNECT_KEY)) || 0;
        if (value) target.sessionStorage.setItem(RECONNECT_KEY, String(value));
        else target.sessionStorage.removeItem(RECONNECT_KEY);
        return value;
      } catch (e) { return null; }
    }
    // What a reload would interrupt, as a fixed word for the log.
    function busyWith(now) {
      if (target.__whatrustLocked) return "lock";
      // The news reader's own window keeps the time of what is done there.
      if (now - Math.max(lastInput, Number(target.__wrNewsInput) || 0) < RECONNECT_QUIET_MS) return "input";
      streams = streams.filter(function (stream) {
        return stream && stream.getTracks && stream.getTracks().some(function (track) { return track.readyState === "live"; });
      });
      if (streams.length) return "microphone";
      try { if (target.WPP.whatsapp.CallStore.activeCall) return "call"; } catch (e) {}
      if (typeof target.__wrVideoPopoutOpen === "function" && target.__wrVideoPopoutOpen()) return "video";
      // The news reader keeps its videos in a shadow root.
      if (typeof target.__wrNewsPlaying === "function" && target.__wrNewsPlaying()) return "playback";
      // WhatsApp plays voice notes from an audio element outside the document.
      if (doc.querySelector('[data-icon="audio-pause"], [data-testid="audio-pause"]')) return "playback";
      if (target.__wrMediaInterruption && target.__wrMediaInterruption.voicePlaying()) return "playback";
      var nodes = doc.querySelectorAll("audio, video, textarea, #main footer [contenteditable='true']");
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (node.paused === false && !node.muted) return "playback";
        if (node.paused === undefined && String(node.value || node.textContent || "").trim()) return "draft";
      }
      // A story read aloud plays from outside the document too.
      if (typeof target.__wrNewsListening === "function" && target.__wrNewsListening()) return "playback";
      return "";
    }
    // WhatsApp normally reconnects by itself. When it has not for several
    // minutes, do what the Reconnect button does, so a hidden account does not
    // stay offline until someone looks at it.
    function reconnectIfStuck(now, gap) {
      var reading = state.reading;
      if (reading && reading.live) {
        downSince = null;
        heldBy = "";
        if (upSince == null) upSince = now;
        // A connection that drops again soon does not start over at the shortest wait.
        if (elapsed(upSince, now) >= RECONNECT_CURED_MS && reloadsTried()) reloadsTried(0);
        return;
      }
      upSince = null;
      if (!reading || !state.loggedIn || state.browserOfflineSince != null) {
        downSince = null;
        return;
      }
      if (downSince == null) downSince = now;
      var tried = reloadsTried();
      if (tried === null) return;
      var wait = RECONNECT_WAITS_MS[Math.min(tried, RECONNECT_WAITS_MS.length - 1)];
      // After a sleep or a frozen page, WhatsApp gets a minute of its own.
      if (gap >= LIMITS.stallMs) downSince = Math.max(downSince, now - wait + 60 * 1000);
      // A handshake, or WhatsApp open somewhere else, reads as pending.
      if (reading.pending || asking) return;
      if (state.trafficAt != null && elapsed(state.trafficAt, now) < LIMITS.recoveryMs) return;
      if (elapsed(downSince, now) < wait) return;
      var busy = busyWith(now);
      if (busy) {
        if (busy !== heldBy) invoke("dlog", { msg: "sync: automatic reconnect waits for " + busy });
        heldBy = busy;
        return;
      }
      asking = true;
      var since = downSince;
      askReachable().then(function (reachable) {
        asking = false;
        if (downSince !== since || !state.reading || state.reading.live || state.reading.pending) return;
        if (!reachable) {
          // Ask again in a minute instead of on every check.
          downSince = Math.max(downSince, Date.now() - wait + 60 * 1000);
          return;
        }
        if (busyWith(Date.now()) || typeof target.__whatrustRecoverConnection !== "function") return;
        if (reloadsTried(tried + 1) === null) return;
        invoke("dlog", { msg: "sync: reconnecting after " + Math.floor(elapsed(since, Date.now()) / 1000) + "s offline, attempt " + (tried + 1) });
        // Counts the next wait from here, should the page survive this.
        downSince = Date.now();
        target.__whatrustRecoverConnection();
      });
    }
    async function askReachable() {
      try { return (await target.__TAURI__.core.invoke("whatsapp_reachable")) === true; }
      catch (e) { return false; }
    }
    function check() {
      // Without WA-JS there is no reading, and the features that need it are
      // missing. Its own start can be lost while the page loads.
      if (!target.WPP && typeof target.__wrWajsCheck === "function") target.__wrWajsCheck();
      bindWpp();
      var now = Date.now();
      var gap = state.lastTick == null ? 0 : now - state.lastTick;
      state = noteTick(state, now, LIMITS.stallMs);
      state = noteLoggedIn(state, chatsOpen(doc));
      state = noteDom(state, pageSaysOffline(doc));
      var online = true;
      try {
        if (target.navigator && target.navigator.onLine === false) online = false;
      } catch (e) {}
      state = noteBrowser(state, online, now);
      state = noteReading(state, connectionReading(target.WPP), now);
      publish();
      reconnectIfStuck(now, gap);
      // A message queued at the wake instant is not proof (it has to arrive
      // after the settle time). Still arm the prove timer, or the button waits
      // on the slow poll.
      scheduleGrace();
    }
    tab.addEventListener("click", function (event) {
      stop(event);
      if (target.__whatrustLocked) return;
      if (typeof target.__whatrustRecoverConnection === "function") target.__whatrustRecoverConnection();
      else invoke("reload_account_page");
    });
    // A small button has no room for a second control: right-click snoozes it.
    tab.addEventListener("contextmenu", function (event) {
      if (event && event.preventDefault) event.preventDefault();
      stop(event);
      state = noteDismiss(state, Date.now(), LIMITS);
      publish();
    });
    function onTraffic() {
      var now = Date.now();
      state = noteTraffic(noteTick(state, now, LIMITS.stallMs), now);
      state = settleStall(state, LIMITS);
      scheduleGrace();
      // An offline warning has to be rechecked too. Traffic is the only
      // evidence that will clear it while the socket reading is still wrong.
      if (shown === "hidden" || trafficQueued) return;
      trafficQueued = true;
      var fire = function () {
        trafficQueued = false;
        check();
      };
      // Refresh a visible warning once per burst.
      if (typeof target.setTimeout === "function") target.setTimeout(fire, 200);
      else setTimeout(fire, 200);
    }
    watchSocketMessages(target, onTraffic, diagnostics);
    target.__wrSyncRefresh = check;
    var previousRelang = target.__wrRelang;
    target.__wrRelang = function () {
      if (typeof previousRelang === "function") previousRelang();
      paint(assess(state, Date.now(), LIMITS));
    };
    // The shortcut stack is rebuilt on DOM churn; rejoin it if we were dropped.
    try {
      if (typeof target.MutationObserver === "function") {
        var stackWatch = new target.MutationObserver(function () {
          if (!tab.hidden) placeTab();
        });
        stackWatch.observe(doc, { childList: true, subtree: true });
      }
    } catch (watchErr) {}
    function on(type, fn) {
      if (target.addEventListener) target.addEventListener(type, fn);
    }
    on("online", check);
    on("offline", check);
    on("focus", check);
    on("pageshow", check);
    if (doc.addEventListener) {
      doc.addEventListener("visibilitychange", function () {
        var hidden = doc.visibilityState === "hidden";
        state = noteVisibility(state, hidden, Date.now(), LIMITS.hiddenStallMs);
        if (!hidden) check();
      });
    }
    if (typeof target.setInterval === "function") target.setInterval(check, 5000);
    else setInterval(check, 5000);
    check();
    target.__wrSyncInspect = function () {
      return { state: clone(state), shown: assess(state, Date.now(), LIMITS) };
    };
  }

  var api = {
    LIMITS: LIMITS,
    initialState: initialState,
    connectionReading: connectionReading,
    pageSaysOffline: pageSaysOffline,
    chatsOpen: chatsOpen,
    noteTick: noteTick,
    noteVisibility: noteVisibility,
    noteTraffic: noteTraffic,
    settleStall: settleStall,
    noteReading: noteReading,
    noteBrowser: noteBrowser,
    noteDom: noteDom,
    noteLoggedIn: noteLoggedIn,
    noteDismiss: noteDismiss,
    settleDismiss: settleDismiss,
    judge: judge,
    graceFor: graceFor,
    assess: assess,
    watchSocketMessages: watchSocketMessages,
    mount: mount,
  };
  root.__wrSyncStatus = api;
  if (root.__WHATRUST_SYNC_TEST) return;
  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;
  mount(root);
})();
