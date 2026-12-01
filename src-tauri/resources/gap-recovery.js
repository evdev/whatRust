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
    readMs: 4000, // one conversation may not stall the sweep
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
  // truncated pass is not settled on its own (conversations were left unread),
  // but the window still ends the wait, so a large gap cannot hold the summary
  // back forever.
  function catchupReady(returnedAt, now, newest, previousNewest, truncated, limits) {
    if (!returnedAt || !now || now < returnedAt) return false;
    var waited = now - returnedAt;
    var windowMs = (limits && limits.catchupMs) || LIMITS.catchupMs;
    var stableMs = (limits && limits.stableMs) || LIMITS.stableMs;
    if (waited >= windowMs) return true;
    if (truncated) return false;
    return previousNewest > 0 && newest === previousNewest && waited >= stableMs;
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
  var state = {
    watermark: 0,
    floor: 0,
    gapStart: 0,
    pending: false,
    swept: 0,
    returnedAt: 0,
    anchored: false,
    unread: {},
  };
  var sweeping = false;
  var closing = false;
  var retryTimer = null;
  // What this gap has already found, kept across passes so a message that
  // lands after the first read is not thrown away when a later one runs.
  var found = Object.create(null);
  var done = Object.create(null);
  // Chats whose timestamp moved but which had no incoming message stored yet.
  // Paged past, then read once more before the summary, because history often
  // lands after the first pass.
  var retry = Object.create(null);
  var previousNewest = 0;
  var confirming = false;
  var reports = 0;

  function resetSweep() {
    found = Object.create(null);
    done = Object.create(null);
    retry = Object.create(null);
    previousNewest = 0;
    confirming = false;
    reports = 0;
  }

  function load() {
    try {
      var raw = JSON.parse(root.localStorage.getItem(KEY) || "null");
      if (raw && typeof raw === "object") {
        state.watermark = Number(raw.watermark) || 0;
        state.floor = Number(raw.floor) || 0;
        state.gapStart = Number(raw.gapStart) || 0;
        state.pending = raw.pending === true;
        state.swept = Number(raw.swept) || 0;
        state.returnedAt = Number(raw.returnedAt) || 0;
        state.anchored = raw.anchored === true || state.pending;
        state.unread = raw.unread && typeof raw.unread === "object" ? raw.unread : {};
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
      root.localStorage.setItem(KEY, JSON.stringify(state));
    } catch (e) {}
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
    if (!state.anchored || state.pending) return;
    resetSweep();
    var next = beginGap(state, Date.now());
    state.pending = next.pending;
    state.floor = next.floor;
    state.gapStart = next.gapStart;
    state.returnedAt = 0;
    save();
  }

  function readChat(wpp, chat, count) {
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
        var out = wpp.chat.getMessages(chat.id, { count: count });
        if (out && typeof out.then === "function") out.then(finishRead, function () { finishRead(null); });
        else finishRead(out);
      } catch (e) {
        finishRead(null);
      }
    });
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
      latest_at: chat.latest || Date.now(),
      certain: false,
    };
  }

  function collect(wpp, chat, mark) {
    return readChat(wpp, chat, LIMITS.maxRead).then(function (list) {
      var messages = newerThan(list, mark, LIMITS.maxRead);
      if (messages.length) return describe(chat, messages);
      return provisional(chat);
    });
  }

  function rowsOf() {
    var rows = [];
    for (var id in found) if (found[id]) rows.push(found[id]);
    rows.sort(function (a, b) {
      return b.latest_at - a.latest_at;
    });
    return rows;
  }

  function closeGap(listNewest) {
    if (closing) return;
    closing = true;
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
    // nothing left to retry. Two failures is enough: after that the gap has to
    // close or a broken report would notify again every minute.
    invoke("gap_recovery_report", {
      scope: scope,
      chats: rows.map(function (row) {
        return {
          chat_id: String(row.chat_id).slice(0, 180),
          chat_name: String(row.chat_name || "").slice(0, 160),
          count: row.count,
          senders: (row.senders || []).map(function (name) {
            return String(name).slice(0, 48);
          }),
          latest_at: row.latest_at,
        };
      }),
    }).then(function (ok) {
      if (ok || reports >= 2) {
        finish();
        return;
      }
      reports += 1;
      closing = false;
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

  function sweep() {
    var wpp = root.WPP;
    if (sweeping || closing || !state.pending || root.__whatrustLocked) return Promise.resolve(false);
    if (!state.watermark) {
      // Nothing to compare against yet (first run, or a watermark we forgot
      // because it was older than a week).
      state.pending = false;
      state.gapStart = 0;
      state.floor = 0;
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
    // The mark is where the account had got to when the socket died, kept
    // separate from the live watermark so a message that lands before this
    // sweep cannot hide the gap behind it.
    var mark = gapMark(state);
    var chats;
    try {
      chats = wpp.chat.list({ ignoreGroupMetadata: true });
    } catch (e) {
      sweeping = false;
      scheduleRetry();
      return Promise.resolve(false);
    }
    return Promise.resolve(chats)
      .then(function (list) {
        var newest = listNewest(list);
        var todo = candidates(list, mark, LIMITS.maxChats, done, state.unread);
        var truncated = todo.truncated === true;
        var step = function (index) {
          if (index >= todo.length) return Promise.resolve();
          var chat = todo[index];
          return collect(wpp, chat, mark)
            .then(function (row) {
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
            .catch(function () {})
            .then(function () {
              return step(index + 1);
            });
        };
        return step(0).then(function () {
          var ready = catchupReady(
            state.returnedAt,
            Date.now(),
            newest,
            previousNewest,
            truncated,
            LIMITS
          );
          previousNewest = newest;
          if (!ready) return;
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
    }, LIMITS.settleMs);
  }

  // While nothing is wrong, remember how far the chat list has got and what
  // was already unread, so a later gap is measured against that rather than
  // against the last message the listener happened to see.
  function trackHealthy() {
    if (state.pending || closing) return;
    var wpp = root.WPP;
    if (!live(wpp) || !wpp.chat || typeof wpp.chat.list !== "function") return;
    var listed;
    try {
      listed = wpp.chat.list({ ignoreGroupMetadata: true });
    } catch (e) {
      return;
    }
    Promise.resolve(listed)
      .then(function (list) {
        if (state.pending) return;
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

  function arm() {
    var wpp = root.WPP;
    if (!wpp || typeof wpp.on !== "function" || arm.wpp === wpp) return;
    arm.wpp = wpp;
    try {
      wpp.on("chat.new_message", function (msg) {
        try {
          var key = msg && msg.id;
          var fromMe = (key && key.fromMe === true) || idOf(key).indexOf("true_") === 0;
          if (!fromMe) seen(msg && (msg.t || msg.timestamp));
        } catch (e) {}
      });
    } catch (e) {}
    try {
      wpp.on("conn.online", function (online) {
        if (online === false) gap();
        else root.setTimeout(sweep, LIMITS.settleMs);
      });
    } catch (e) {}
    try {
      wpp.on("conn.main_ready", function () {
        root.setTimeout(sweep, LIMITS.settleMs);
      });
    } catch (e) {}
  }

  function start() {
    load();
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
