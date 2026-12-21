/* Recovering messages that arrived while WhatsApp was offline.
 *
 * When the socket dies (a night asleep, a dropped network), stanzas the server
 * still owes this device are replayed on resume. A page reload throws that
 * resume away: the fresh client bootstraps from IndexedDB and asks the phone
 * for history, and anything that was delivered to the dead socket but never
 * written to the local store is gone. The chat list then looks complete while a
 * conversation is missing its newest messages.
 *
 * So this keeps a persisted watermark of the newest message this account has
 * seen, notices a gap, and after the connection returns reads each affected
 * conversation out of WhatsApp's own store. History is written after the page
 * reloads, so the read is repeated for a couple of minutes rather than once.
 * A conversation whose unread count grew but whose messages are still not in
 * the store is named from that count — it is not opened, because opening a
 * chat marks it read and sends a read receipt. What came back is reported
 * once per conversation, never once per message.
 *
 * This is deliberately separate from sync-status.js: that watches the socket to
 * offer Reconnect, this turns a reconnect into the messages that were missed.
 */
(function () {
  "use strict";
  var root = typeof window !== "undefined" ? window : globalThis;

  var LIMITS = {
    maxChats: 40, // conversations read on one pass; further passes take the rest
    maxRead: 40, // messages read per conversation
    maxLines: 6, // conversations named in one summary
    maxCounted: 99, // messages counted per conversation
    settleMs: 4000, // let the socket settle before the first read
    stableMs: 45000, // list unchanged this long: history has finished arriving
    catchupMs: 120000, // never wait longer than this to report the gap
    readMs: 4000, // one WhatsApp store request may not stall the sweep
    staleMs: 7 * 24 * 60 * 60 * 1000, // ignore a watermark older than this
  };

  // Chat `t` is seconds on most builds and milliseconds on some; message `t` is
  // the same. Normalise to milliseconds and treat a missing value as zero.
  function stamp(value) {
    var at = Number(value) || 0;
    if (at > 0 && at < 1e12) at *= 1000;
    return at;
  }

  function idOf(value) {
    if (!value) return "";
    if (typeof value === "string") return value;
    try {
      if (typeof value._serialized === "string") return value._serialized;
      var text = String(value.toString());
      return text && text !== "[object Object]" ? text : "";
    } catch (e) {
      return "";
    }
  }

  function text(value) {
    return typeof value === "string" ? value : "";
  }

  // The conversations worth reading. `unreadBefore` is the unread count each
  // chat had when the gap opened: a count that merely stayed unread is not
  // news, but one that grew is, even when the chat's own timestamp never moved
  // (a message delivered to the dead socket and never written locally).
  // `skip` is the set of ids an earlier pass of this same gap already read.
  function candidates(list, watermark, limit, skip, unreadBefore) {
    var rows = [];
    var seen = Object.create(null);
    for (var i = 0; i < (list || []).length; i++) {
      var raw = list[i];
      if (!raw) continue;
      var id = idOf(raw.id);
      if (!id || seen[id]) continue;
      if (skip && skip[id]) continue;
      if (!/@(?:c\.us|lid|s\.whatsapp\.net|g\.us)$/i.test(id)) continue;
      var latest = stamp(raw.t || (raw.attributes && raw.attributes.t));
      var unread = Number(raw.unreadCount) || 0;
      var before = unreadBefore && Number(unreadBefore[id]);
      if (!(before > 0)) before = 0;
      var moved = latest > watermark;
      var grew = unread > before;
      if (!moved && !grew) continue;
      seen[id] = true;
      rows.push({
        id: id,
        name: text(raw.formattedTitle) || text(raw.name) || "",
        latest: latest,
        unread: unread,
        moved: moved,
      });
    }
    // Conversations that actually moved come first, so a cap is spent on the
    // gap rather than on older chats whose unread count merely grew.
    rows.sort(function (a, b) {
      if (a.moved !== b.moved) return a.moved ? -1 : 1;
      return b.latest - a.latest;
    });
    var room = limit > 0 ? limit : rows.length;
    var out = rows.slice(0, room);
    // The array carries how many were left out so a sweep never advances its
    // watermark past conversations it did not look at.
    out.truncated = rows.length > room;
    return out;
  }

  // One entry per conversation, newest first. `senders` is what the summary
  // shows so a group with six messages reads as one line, not six alerts.
  function summarize(rows, watermark, limit) {
    var byChat = Object.create(null);
    var order = [];
    for (var i = 0; i < (rows || []).length; i++) {
      var row = rows[i];
      if (!row || !row.chat_id) continue;
      var at = Number(row.at) || 0;
      if (watermark > 0 && at <= watermark) continue;
      var entry = byChat[row.chat_id];
      if (!entry) {
        entry = byChat[row.chat_id] = {
          chat_id: row.chat_id,
          chat_name: text(row.chat_name),
          count: 0,
          senders: [],
          latest_at: 0,
        };
        order.push(row.chat_id);
      }
      if (entry.count < LIMITS.maxCounted) entry.count += 1;
      if (at > entry.latest_at) entry.latest_at = at;
      var sender = text(row.sender);
      if (sender && entry.senders.length < 3 && entry.senders.indexOf(sender) < 0) {
        entry.senders.push(sender);
      }
    }
    var out = [];
    for (var j = 0; j < order.length; j++) out.push(byChat[order[j]]);
    out.sort(function (a, b) {
      return b.latest_at - a.latest_at;
    });
    return out.slice(0, limit > 0 ? limit : out.length);
  }

  // Messages in `list` newer than the watermark, newest first. History that
  // WhatsApp replays on open is included, which is the point: it is the
  // backlog, not a live arrival.
  function newerThan(list, watermark, max) {
    var out = [];
    for (var i = 0; i < (list || []).length; i++) {
      var raw = list[i];
      if (!raw) continue;
      var at = stamp(raw.t || raw.timestamp);
      if (!at || (watermark > 0 && at <= watermark)) continue;
      var key = raw.id;
      var id = idOf(key);
      var fromMe = (key && key.fromMe === true) || id.indexOf("true_") === 0;
      if (fromMe) continue;
      out.push({
        at: at,
        sender: text(raw.notifyName) || text(raw.pushname) || "",
        id: id,
      });
    }
    out.sort(function (a, b) {
      return b.at - a.at;
    });
    return max > 0 ? out.slice(0, max) : out;
  }

  // Group message keys can gain a participant suffix after the first read.
  // Compare the stable message token within its chat, not the whole key.
  function recoveryToken(id) {
    var raw = String(id || "");
    var match = /^(?:true|false)_[^_]+@[^_]+_(.+)$/.exec(raw);
    if (!match) return raw;
    return match[1].replace(/_[^_@]+@[^_]+$/, "");
  }

  // True when the account is signed in and the socket can carry messages.
  function live(wpp) {
    try {
      if (!wpp || !wpp.conn) return false;
      if (typeof wpp.conn.isOnline === "function" && wpp.conn.isOnline() === false) return false;
      var online = wpp.conn.isMainReady ? wpp.conn.isMainReady() !== false : true;
      return !!online;
    } catch (e) {
      return false;
    }
  }

  // Open a gap. `floor` is captured once, at the first drop, and never advanced
  // by a live arrival afterwards: a message that lands between the reconnect and
  // the sweep would otherwise move the watermark past the whole gap and hide it.
  function beginGap(state, now) {
    var next = {
      watermark: state.watermark,
      floor: state.floor,
      gapStart: state.gapStart,
      // A new gap has not returned yet. One already being swept keeps its clock.
      returnedAt: state.pending ? state.returnedAt || 0 : 0,
    };
    if (!state.pending) next.floor = state.watermark;
    if (!state.gapStart) next.gapStart = now;
    next.pending = true;
    return next;
  }

  // Where a sweep starts reading. Until a gap is recorded this is simply where
  // the account had got to.
  function gapMark(state) {
    return state.floor || state.watermark;
  }

  // After a sweep, where the watermark should sit. It only ever moves forward:
  // a live arrival may already have pushed it past the gap while the sweep was
  // running, and rewinding would make the next sweep re-report old messages.
  // (Skipping the gap itself is prevented by `floor`, not by this.)
  function advanceWatermark(state, newest) {
    // A corrupt or future timestamp must not move the mark past every real
    // message, or the next gap would look empty.
    if (!newest || newest > Date.now() + 60000) return state.watermark;
    return Math.max(state.watermark, newest);
  }

  // While the session is healthy, the watermark is "we are caught up to here",
  // not "the last live event we happened to see". Otherwise a gap would
  // re-report every conversation since the last message our listener caught.
  // It never moves during a gap: that would hide the messages being recovered.
  function noteHealthy(state, newestChatAt, now) {
    if (state.pending) return state.watermark || 0;
    var watermark = state.watermark || 0;
    var nowMs = now || Date.now();
    if (newestChatAt > watermark && newestChatAt <= nowMs + 60000) watermark = newestChatAt;
    if (!watermark) watermark = now || 0;
    return watermark;
  }

  // History lands after the reload, so one read is too early. Stop once the
  // chat list has stopped moving, or once the catch-up window runs out. A
  // truncated pass must still visit the remaining conversations before it can
  // finish, even when individual reads took longer than the window.
  function catchupReady(returnedAt, now, stableSince, truncated, limits) {
    if (!returnedAt || !now || now < returnedAt) return false;
    var waited = now - returnedAt;
    var windowMs = (limits && limits.catchupMs) || LIMITS.catchupMs;
    var stableMs = (limits && limits.stableMs) || LIMITS.stableMs;
    if (truncated) return false;
    if (waited >= windowMs) return true;
    return stableSince > 0 && now >= stableSince && now - stableSince >= stableMs;
  }

  // A later read replaces a count taken from the unread badge, because the
  // badge is only a stand-in until the messages themselves are in the store.
  function prefer(prev, row) {
    if (!row) return prev || null;
    if (!prev) return row;
    if (row.certain && !prev.certain) return row;
    if (prev.certain && !row.certain) return prev;
    return row.count >= prev.count ? row : prev;
  }

  function api() {
    return {
      LIMITS: LIMITS,
      stamp: stamp,
      candidates: candidates,
      summarize: summarize,
      newerThan: newerThan,
      beginGap: beginGap,
      gapMark: gapMark,
      advanceWatermark: advanceWatermark,
      noteHealthy: noteHealthy,
      catchupReady: catchupReady,
      prefer: prefer,
      live: live,
    };
  }

  root.__wrGapRecoveryApi = api();
  if (root.__WHATRUST_GAP_TEST) return;
  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;

  var KEY = "__wr_gap";
  var storageKey = KEY;
  var activeIdentity = null;
  var identityReady = false;
  var identityEpoch = 0;
  function emptyState() {
    return { watermark: 0, floor: 0, gapStart: 0, pending: false, swept: 0,
      returnedAt: 0, anchored: false, unread: {}, reported: {} };
  }
  var state = emptyState();
  var sweeping = false;
  var closing = false;
  var sweepEpoch = 0;
  var healthySequence = 0;
  var lastDropAt = 0;
  var retryTimer = null;
  // What this gap has already found, kept across passes so a message that
  // lands after the first read is not thrown away when a later one runs.
  var found = Object.create(null);
  var done = Object.create(null);
  // Chats whose timestamp moved but which had no incoming message stored yet.
  // Paged past, then read once more before the summary, because history often
  // lands after the first pass.
  var retry = Object.create(null);
  var previousList = "";
  var stableSince = 0;
  var confirming = false;
  var reports = 0;
  var reportRetryAt = 0;

  function resetSweep() {
    found = Object.create(null);
    done = Object.create(null);
    retry = Object.create(null);
    previousList = "";
    stableSince = 0;
    confirming = false;
    reports = 0;
    reportRetryAt = 0;
  }

  function load() {
    try {
      var raw = JSON.parse(root.localStorage.getItem(storageKey) || "null");
      if (raw && typeof raw === "object") {
        state.watermark = Number(raw.watermark) || 0;
        state.floor = Number(raw.floor) || 0;
        state.gapStart = Number(raw.gapStart) || 0;
        state.pending = raw.pending === true;
        state.swept = Number(raw.swept) || 0;
        state.returnedAt = Number(raw.returnedAt) || 0;
        state.anchored = raw.anchored === true || state.pending;
        state.unread = raw.unread && typeof raw.unread === "object" ? raw.unread : {};
        state.reported = raw.reported && typeof raw.reported === "object" && !Array.isArray(raw.reported) ? raw.reported : {};
        // A watermark from a previous week would turn one reconnect into a
        // replay of everything since. Forget it and let the next healthy
        // reading start again from "now".
        if (state.watermark && Date.now() - state.watermark > LIMITS.staleMs) {
          state.watermark = 0;
          state.floor = 0;
          state.anchored = false;
        }
      }
    } catch (e) {
      /* private mode or a corrupt value: start clean */
    }
  }

  function save() {
    try {
      root.localStorage.setItem(storageKey, JSON.stringify(state));
    } catch (e) {}
  }

  // One webview profile can later be linked to a different WhatsApp login.
  // Keep each login's watermark and unread baseline separate, and invalidate
  // asynchronous work from the previous login before it can report names.
  function syncIdentity(allowUnavailable) {
    if (typeof root.__wrScheduleIdentity !== "function") return false;
    var identity = "";
    try { identity = root.__wrScheduleIdentity() || ""; } catch (e) {}
    if (!identity) {
      if (identityReady) {
        identityReady = false;
        identityEpoch++;
        sweepEpoch++;
        healthySequence++;
        resetSweep();
        closing = false;
        if (state.pending) {
          state.returnedAt = 0;
          lastDropAt = Date.now();
          save();
        }
      }
      return !!allowUnavailable && !!activeIdentity;
    }
    if (identity !== activeIdentity) {
      identityEpoch++;
      sweepEpoch++;
      healthySequence++;
      resetSweep();
      if (retryTimer) root.clearTimeout(retryTimer);
      retryTimer = null;
      closing = false;
      lastDropAt = 0;
      activeIdentity = identity;
      storageKey = KEY + ":" + identity;
      state = emptyState();
      load();
    }
    identityReady = true;
    return true;
  }

  function sameIdentity(identity) {
    return syncIdentity(false) && identity === activeIdentity;
  }

  function invoke(cmd, args) {
    try {
      var tauri = root.__TAURI__;
      if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") {
        return Promise.resolve(false);
      }
      return tauri.core.invoke(cmd, args || {}).then(
        function () {
          return true;
        },
        function () {
          return false;
        }
      );
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function note(msg) {
    invoke("dlog", { msg: String(msg).slice(0, 260) });
  }

  // A live arrival proves the session is receiving; move the watermark past it.
  function seen(at) {
    if (!syncIdentity(false)) return;
    var moment = stamp(at);
    if (moment > state.watermark && moment <= Date.now() + 60000) {
      state.watermark = moment;
      save();
    }
  }

  // The socket dropped. Remember where the account had got to and when, so a
  // later sweep knows what it missed. Ignored until a healthy reading has
  // anchored the watermark: before that, "missed" would mean "everything".
  //
  // `floor` is captured here and never advanced by a live arrival: a message
  // that lands between the reconnect and the sweep would otherwise move the
  // watermark past the whole gap and hide it. A second drop while a sweep is
  // already pending keeps the original floor.
  function gap() {
    if (!syncIdentity(true)) return;
    if (!state.anchored) return;
    if (state.pending) {
      // Keep the original floor, but a new outage needs a fresh catch-up
      // window. Ignore repeated offline signals until a sweep has resumed.
      if (!state.returnedAt && !closing) return;
      sweepEpoch++;
      lastDropAt = Date.now();
      state.returnedAt = 0;
      done = Object.create(null);
      retry = Object.create(null);
      previousList = "";
      stableSince = 0;
      confirming = false;
      reports = 0;
      reportRetryAt = 0;
      save();
      return;
    }
    sweepEpoch++;
    lastDropAt = 0;
    resetSweep();
    var next = beginGap(state, Date.now());
    state.pending = next.pending;
    state.floor = next.floor;
    state.gapStart = next.gapStart;
    state.returnedAt = 0;
    save();
  }

  function boundedRead(read) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = root.setTimeout(function () {
        if (settled) return;
        settled = true;
        resolve(null);
      }, LIMITS.readMs);
      var finishRead = function (list) {
        if (settled) return;
        settled = true;
        root.clearTimeout(timer);
        resolve(list);
      };
      try {
        var out = read();
        if (out && typeof out.then === "function") out.then(finishRead, function () { finishRead(null); });
        else finishRead(out);
      } catch (e) {
        finishRead(null);
      }
    });
  }

  function readChat(wpp, chat, count) {
    return boundedRead(function () { return wpp.chat.getMessages(chat.id, { count: count }); });
  }

  // A count taken from the messages themselves. `certain` so a later pass does
  // not replace it with the unread badge.
  function describe(chat, messages) {
    var latest = 0;
    var senders = [];
    for (var i = 0; i < messages.length; i++) {
      if (messages[i].at > latest) latest = messages[i].at;
      var sender = messages[i].sender;
      if (sender && senders.length < 3 && senders.indexOf(sender) < 0) senders.push(sender);
    }
    return {
      chat_id: chat.id,
      chat_name: chat.name || "",
      count: Math.min(messages.length, LIMITS.maxCounted),
      senders: senders,
      latest_at: latest,
      certain: true,
      message_ids: messages.map(function (message) { return recoveryToken(message.id); }).filter(Boolean),
      unread: chat.unread,
    };
  }

  // The messages are not in the store yet. The unread count grew, which is the
  // only trace a dead socket leaves, so name the chat from that growth. The
  // user opens it themselves; we do not, because opening marks it read.
  function provisional(chat) {
    var before = state.unread && Number(state.unread[chat.id]);
    if (!(before > 0)) before = 0;
    var count = chat.unread - before;
    if (!(count > 0)) return null;
    return {
      chat_id: chat.id,
      chat_name: chat.name || "",
      count: Math.min(count, LIMITS.maxCounted),
      senders: [],
      // Never invent "now" here. This chat's messages were not read, so a
      // made-up time would name it as the newest chat and move the watermark
      // past messages that are still arriving with real, older timestamps.
      latest_at: Number(chat.latest) || 0,
      certain: false,
      message_ids: [],
      unread: chat.unread,
    };
  }

  function collect(wpp, chat, mark) {
    return readChat(wpp, chat, LIMITS.maxRead).then(function (list) {
      if (!Array.isArray(list)) throw new Error("WhatsApp history unavailable");
      var messages = newerThan(list, mark, LIMITS.maxRead);
      var reported = Array.isArray(state.reported[chat.id]) ? state.reported[chat.id] : [];
      if (reported.length) messages = messages.filter(function (message) {
        var token = recoveryToken(message.id);
        return !token || reported.indexOf(token) < 0;
      });
      if (messages.length) return describe(chat, messages);
      return provisional(chat);
    });
  }

  function rowsOf() {
    var rows = [];
    for (var id in found) if (found[id]) rows.push(found[id]);
    rows.sort(function (a, b) {
      // A chat whose count grew is named first: it is what the user most needs
      // to see. Chats whose messages were actually read keep their time order.
      if (a.certain !== b.certain) return a.certain ? 1 : -1;
      return (b.latest_at || 0) - (a.latest_at || 0);
    });
    return rows;
  }

  function closeGap(listNewest) {
    if (closing) return;
    closing = true;
    var epoch = sweepEpoch;
    var source = root.WPP;
    var identity = activeIdentity;
    var identityGeneration = identityEpoch;
    var rows = rowsOf();
    var scope = state.gapStart || Date.now();
    var lasted = state.gapStart ? Math.max(0, Math.round((Date.now() - state.gapStart) / 1000)) : 0;
    var newest = listNewest || 0;
    for (var i = 0; i < rows.length; i++) if (rows[i].latest_at > newest) newest = rows[i].latest_at;
    var finish = function () {
      state.watermark = advanceWatermark(state, newest);
      state.pending = false;
      state.gapStart = 0;
      state.floor = 0;
      state.returnedAt = 0;
      state.reported = {};
      state.swept = Date.now();
      save();
      resetSweep();
      closing = false;
    };
    if (!rows.length) {
      note("gap: nothing was missed after " + lasted + "s");
      finish();
      return;
    }
    var total = rows.reduce(function (sum, row) {
      return sum + row.count;
    }, 0);
    note("gap: recovered " + total + " message(s) in " + rows.length + " chat(s) after " + lasted + "s");
    // Stay pending until the report is accepted. Clearing first would let a
    // healthy tick move the watermark, and a failed report would then have
    // nothing left to retry. Failed reports stay pending with a capped delay.
    invoke("gap_recovery_report", {
      scope: scope,
      identity: identity,
      chats: rows.map(function (row) {
        return {
          chat_id: String(row.chat_id).slice(0, 180),
          chat_name: String(row.chat_name || "").slice(0, 160),
          count: row.count,
          senders: (row.senders || []).map(function (name) {
            return String(name).slice(0, 48);
          }),
          latest_at: row.latest_at,
          count_only: row.certain !== true,
        };
      }),
    }).then(function (ok) {
      if (!sameIdentity(identity) || identityGeneration !== identityEpoch) return;
      if (source !== root.WPP && epoch === sweepEpoch) gap();
      if (epoch !== sweepEpoch) {
        // The report may already have reached the user. Keep the original
        // floor for the new outage and give a subsequent report its own scope.
        closing = false;
        if (ok) {
          // Retain reported message IDs so an overlapping outage doesn't
          // count them again, even after the page is reloaded.
          rows.forEach(function (row) {
            var known = Array.isArray(state.reported[row.chat_id]) ? state.reported[row.chat_id] : [];
            (row.message_ids || []).forEach(function (id) { if (known.indexOf(id) < 0) known.push(id); });
            if (known.length) state.reported[row.chat_id] = known;
            if (Number.isFinite(row.unread) && row.unread >= 0) state.unread[row.chat_id] = row.unread;
          });
          found = Object.create(null);
          state.gapStart = Math.max(lastDropAt || Date.now(), scope + 1);
          save();
        }
        scheduleRetry();
        return;
      }
      if (ok) {
        finish();
        return;
      }
      reports += 1;
      reportRetryAt = Date.now() + Math.min(60000, LIMITS.settleMs * Math.pow(2, Math.min(reports - 1, 4)));
      closing = false;
      scheduleRetry();
    });
  }

  function listNewest(list) {
    var newest = 0;
    for (var i = 0; i < (list || []).length; i++) {
      var raw = list[i];
      var at = stamp(raw && (raw.t || (raw.attributes && raw.attributes.t)));
      if (at > newest) newest = at;
    }
    return newest;
  }

  function listSignature(list) {
    var rows = [];
    for (var i = 0; i < (list || []).length; i++) {
      var raw = list[i];
      var id = raw && idOf(raw.id);
      if (!id || !/@(?:c\.us|lid|s\.whatsapp\.net|g\.us)$/i.test(id)) continue;
      rows.push([id, stamp(raw.t || (raw.attributes && raw.attributes.t)), Number(raw.unreadCount) || 0]);
    }
    rows.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    return JSON.stringify(rows);
  }

  function sweep() {
    if (!syncIdentity(false)) return Promise.resolve(false);
    var wpp = root.WPP;
    if (sweeping || closing || !state.pending || root.__whatrustLocked) return Promise.resolve(false);
    if (Date.now() < reportRetryAt) {
      scheduleRetry();
      return Promise.resolve(false);
    }
    if (!state.watermark) {
      // Nothing to compare against yet (first run, or a watermark we forgot
      // because it was older than a week).
      state.pending = false;
      state.gapStart = 0;
      state.floor = 0;
      state.reported = {};
      save();
      return Promise.resolve(false);
    }
    if (!wpp || !wpp.chat || typeof wpp.chat.list !== "function" || !live(wpp)) {
      scheduleRetry();
      return Promise.resolve(false);
    }
    if (!state.returnedAt) {
      state.returnedAt = Date.now();
      save();
    }
    sweeping = true;
    var epoch = sweepEpoch;
    var identity = activeIdentity;
    function current() {
      if (!sameIdentity(identity) || epoch !== sweepEpoch || !state.pending || root.__whatrustLocked) return false;
      if (wpp !== root.WPP) { gap(); return false; }
      if (!live(wpp)) { gap(); return false; }
      return true;
    }
    // The mark is where the account had got to when the socket died, kept
    // separate from the live watermark so a message that lands before this
    // sweep cannot hide the gap behind it.
    var mark = gapMark(state);
    return boundedRead(function () { return wpp.chat.list({ ignoreGroupMetadata: true }); })
      .then(function (list) {
        if (!current()) { scheduleRetry(); return; }
        // A temporarily unavailable or malformed response is not an empty
        // chat list. Keep the gap open until a real snapshot can be read.
        if (!Array.isArray(list)) { scheduleRetry(); return; }
        var newest = listNewest(list);
        var signature = listSignature(list);
        if (!newest) stableSince = 0;
        else if (!stableSince || signature !== previousList) stableSince = Date.now();
        previousList = signature;
        var todo = candidates(list, mark, LIMITS.maxChats, done, state.unread);
        var truncated = todo.truncated === true;
        var failedRead = false;
        var step = function (index) {
          if (index >= todo.length || !current()) return Promise.resolve();
          var chat = todo[index];
          return collect(wpp, chat, mark)
            .then(function (row) {
              if (!current()) return;
              // Mark it seen so the next pass reads conversations not yet
              // looked at. A chat that moved but has nothing incoming stored
              // yet is read once more at the end: history often lands later.
              done[chat.id] = true;
              if (!row) {
                if (chat.moved) retry[chat.id] = true;
                return;
              }
              delete retry[chat.id];
              found[row.chat_id] = prefer(found[row.chat_id], row);
            })
            .catch(function () {
              if (!current()) return;
              // Let other chats page through before retrying this one, but do
              // not close the gap based on a failed or timed-out read.
              done[chat.id] = true;
              retry[chat.id] = true;
              failedRead = true;
            })
            .then(function () {
              return step(index + 1);
            });
        };
        return step(0).then(function () {
          if (!current()) { scheduleRetry(); return; }
          var ready = catchupReady(
            state.returnedAt,
            Date.now(),
            stableSince,
            truncated,
            LIMITS
          );
          if (!ready) {
            // Finish paging every candidate before starting another pass, then
            // revisit them: more history may arrive in a chat we already read.
            if (!truncated) done = Object.create(null);
            else scheduleRetry();
            return;
          }
          if (failedRead) {
            for (var failed in retry) delete done[failed];
            scheduleRetry();
            return;
          }
          // One last read of the chats we only know from the unread badge, now
          // that history has had the whole window to be written.
          if (!confirming) {
            var again = false;
            for (var id in found) {
              if (found[id] && !found[id].certain) {
                delete done[id];
                again = true;
              }
            }
            for (var missed in retry) {
              delete done[missed];
              again = true;
            }
            retry = Object.create(null);
            if (again) {
              confirming = true;
              scheduleRetry();
              return;
            }
          }
          closeGap(newest);
        });
      })
      .catch(function () {
        scheduleRetry();
      })
      .then(function () {
        sweeping = false;
      });
  }

  function scheduleRetry() {
    if (retryTimer) return;
    retryTimer = root.setTimeout(function () {
      retryTimer = null;
      sweep();
    }, Math.max(LIMITS.settleMs, reportRetryAt - Date.now()));
  }

  // While nothing is wrong, remember how far the chat list has got and what
  // was already unread, so a later gap is measured against that rather than
  // against the last message the listener happened to see.
  function trackHealthy() {
    if (!syncIdentity(false)) return;
    if (state.pending || closing) return;
    var wpp = root.WPP;
    if (!live(wpp) || !wpp.chat || typeof wpp.chat.list !== "function") return;
    var epoch = sweepEpoch, sequence = ++healthySequence, identity = activeIdentity;
    var listed;
    try {
      listed = wpp.chat.list({ ignoreGroupMetadata: true });
    } catch (e) {
      return;
    }
    Promise.resolve(listed)
      .then(function (list) {
        if (!sameIdentity(identity) || wpp !== root.WPP || state.pending || closing || epoch !== sweepEpoch || sequence !== healthySequence || !live(wpp)) return;
        if (!Array.isArray(list)) return;
        var newest = listNewest(list);
        state.watermark = noteHealthy(state, newest, Date.now());
        state.anchored = true;
        var unread = {};
        var kept = 0;
        for (var i = 0; i < (list || []).length && kept < 500; i++) {
          var raw = list[i];
          if (!raw) continue;
          var id = idOf(raw.id);
          var count = Number(raw.unreadCount) || 0;
          if (!id || !(count > 0)) continue;
          unread[id] = count;
          kept += 1;
        }
        state.unread = unread;
        save();
      })
      .catch(function () {});
  }

  var subscriptions = new WeakMap();
  function arm() {
    var wpp = root.WPP;
    if (!wpp || typeof wpp.on !== "function") return;
    if (arm.wpp && arm.wpp !== wpp) gap();
    arm.wpp = wpp;
    var events = subscriptions.get(wpp);
    if (!events) { events = new Set(); subscriptions.set(wpp, events); }
    function listen(name, callback) {
      if (events.has(name)) return;
      wpp.on(name, function () { if (root.WPP === wpp) callback.apply(null, arguments); });
      events.add(name);
    }
    try {
      listen("chat.new_message", function (msg) {
        try {
          var key = msg && msg.id;
          var fromMe = (key && key.fromMe === true) || idOf(key).indexOf("true_") === 0;
          if (!fromMe) seen(msg && (msg.t || msg.timestamp));
        } catch (e) {}
      });
    } catch (e) {}
    try {
      listen("conn.online", function (online) {
        if (online === false) gap();
        else root.setTimeout(sweep, LIMITS.settleMs);
      });
    } catch (e) {}
    try {
      listen("conn.main_ready", function () {
        root.setTimeout(sweep, LIMITS.settleMs);
      });
    } catch (e) {}
  }

  function start() {
    load();
    syncIdentity(false);
    // The Reload path marks a gap before it navigates, so a sweep survives the
    // page being replaced (localStorage is kept across it).
    if (state.pending) {
      var wait = function () {
        if (live(root.WPP)) sweep();
        else root.setTimeout(wait, 1500);
      };
      root.setTimeout(wait, LIMITS.settleMs);
    } else {
      trackHealthy();
    }
    arm();
    root.setInterval(function () {
      arm();
      if (state.pending) sweep();
      else trackHealthy();
    }, 15000);
    // A browser "offline" blip is not a WhatsApp gap: sync-status.js already
    // decides when the session is actually down, and bridge.js marks a gap
    // before it reloads. Listening here too swept a whole backlog after a
    // one-second network flicker.
    root.addEventListener("online", function () {
      root.setTimeout(sweep, LIMITS.settleMs);
    });
    root.addEventListener("pagehide", function () {
      if (state.pending) save();
    });
    note("gap: watching from " + (state.watermark ? "a watermark" : "the beginning"));
  }

  // bridge.js calls this before a recovery reload so the next page knows the
  // session went down and has to look for what it missed.
  root.__wrGapMark = function () {
    gap();
  };
  root.__wrGapSweep = sweep;
  root.__wrGapInspect = function () {
    return {
      watermark: state.watermark,
      gapStart: state.gapStart,
      floor: state.floor,
      pending: state.pending,
      swept: state.swept,
    };
  };

  start();
})();
