/* Per-account to-do list inside web.whatsapp.com.
 *
 * The button sits with the other whatRust shortcuts. Messages are captured from the message menu, and a
 * summarized voice card can add that summary as a task while keeping the
 * link to the voice message. The actions sit to the left or right of that
 * menu, never on its rows and never inside it: writing into the menu, or
 * opening another popover, makes WhatsApp close it immediately on some
 * accounts. While the menu is open, the other page scripts leave the document
 * alone. The panel is an overlay:
 * WhatsApp's own nodes stay in the DOM.
 */
(function () {
  "use strict";
  var root = typeof window !== "undefined" ? window : globalThis;
  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;
  // WebKit shares the opener's injected scripts with its call window.
  if (/^\/call\/popout\/?$/.test(root.location.pathname)) return;

  var DAY = 86400000;
  var CHEVRON_ICON = /chevron|down-context|keyboard-arrow-down|menu-down|context-menu|msg-options/;
  var CHEVRON_LABEL = /context menu|menu de contexto|op[cç][oõ]es da mensagem|message options|mais op[cç][oõ]es/;

  function L(pt, en) {
    return root.__WR_LANG === "en" ? en : pt;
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

  function chatFromId(id) {
    var match = /^(?:true|false)_([^_]+@[^_]+)_/.exec(id || "");
    return match ? match[1] : "";
  }

  // WhatsApp sometimes appends `_out` to an outgoing id while the row keeps
  // the unsuffixed token. The direction and the group participant decide
  // whether two ids are the same message; the token alone does not. Only an
  // outgoing id may carry the suffix, so an incoming token is left intact.
  function tokenBase(value) {
    var token = messageToken(value);
    if (!token) {
      // A row can carry a short bare token that is not a full message key.
      var raw = String(value || "").trim();
      if (/^[0-9A-Za-z_]{1,80}$/.test(raw)) token = raw;
    }
    if (/^(?:true_|true$)/.test(String(value || "")) || /^true_/.test(token)) {
      return /_out$/.test(token) ? token.slice(0, -4) : token;
    }
    return token;
  }

  function idParts(id) {
    var match = /^(true|false)_([^_]+)_(.+)$/.exec(id || "");
    if (!match) return null;
    var participant = /_([^_@]+@[^_]+)$/.exec(match[3]);
    return { direction: match[1], chat: match[2], participant: participant ? participant[1] : "" };
  }

  function rowMatchesMessage(row, item) {
    var message = item && item.message;
    if (!message) return false;
    var token = tokenBase(message.msg_token || message.msg_id);
    var id = attr(row, "data-id");
    if (!token || tokenBase(id) !== token) return false;
    var saved = idParts(message.msg_id);
    if (!saved) return true;
    if (message.chat_id && !sameWatchChat(message.chat_id, saved.chat, lookupChat)) return false;
    var rowParts = idParts(id);
    if (!rowParts) return true;
    if (rowParts.direction !== saved.direction) return false;
    if (rowParts.participant && saved.participant
        && !sameWatchChat(rowParts.participant, saved.participant, lookupChat)) return false;
    return true;
  }

  // WhatsApp Web now puts only the message id on the row. The chat is the open
  // conversation. A device suffix (`1555:14@lid`) is the same chat as `1555@lid`.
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
    if (!local || !host) return "";
    if (/[\s_@]/.test(local) || /[\s_@:]/.test(host)) return "";
    if (host === "broadcast") return "";
    return local + "@" + host;
  }

  function chatForMark(messageChat, activeChat) {
    return normalizeChatId(messageChat) || normalizeChatId(activeChat) || "";
  }

  function parsePlain(value) {
    var text = String(value || "").replace(/[\u200e\u200f\u200b\u2066-\u2069]/g, "");
    var match = /^\[(\d{1,2}:\d{2}(?:\s*[AP]M)?)[,\s]+([^\]]+)\]\s*([^:\n]{0,160})/.exec(text);
    if (!match) return { time: "", sender: "" };
    return { time: (match[1] + ", " + match[2]).trim(), sender: (match[3] || "").trim() };
  }

  function dayStart(now, offsetMin) {
    var offsetMinutes = Math.max(-840, Math.min(840, Number(offsetMin) || 0));
    var offset = offsetMinutes * 60000;
    var local = now + offset;
    var startLocal = local - ((local % DAY) + DAY) % DAY;
    return Math.max(0, startLocal - offset);
  }

  function dayBounds(now, offsetMin) {
    // Explicit offsets remain useful for fixed-offset callers. The live page
    // uses the computer's local calendar, whose days may be 23 or 25 hours.
    if (offsetMin != null) {
      var start = dayStart(now, offsetMin);
      return { start: start, end: start + DAY };
    }
    var date = new Date(now);
    var start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    var end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
    return { start: start, end: end };
  }

  function tagIs(el, name) {
    return !!el && String(el.tagName || "").toLowerCase() === name;
  }

  function walk(node, fn) {
    if (!node) return;
    fn(node);
    var kids = node.children || [];
    for (var i = 0; i < kids.length; i++) walk(kids[i], fn);
  }

  function hasId(el, id) {
    var node = el;
    var guard = 0;
    while (node && guard < 40) {
      if (node.id === id) return true;
      node = node.parentElement || null;
      guard += 1;
    }
    return false;
  }

  function attr(node, name) {
    if (!node || !node.getAttribute) return "";
    return node.getAttribute(name) || "";
  }

  function classOf(node) {
    var raw = attr(node, "class");
    if (!raw && node && typeof node.className === "string") raw = node.className;
    return raw || "";
  }

  function rectOf(el) {
    if (!el || typeof el.getBoundingClientRect !== "function") return null;
    var rect = el.getBoundingClientRect();
    if (!rect || rect.width == null || rect.height == null) return null;
    return rect;
  }

  function collectButtons(el) {
    var out = [];
    walk(el, function (node) {
      if (node !== el && !/^__whatrust_/.test(node.id || "") && (tagIs(node, "button") || attr(node, "role") === "button" || attr(node, "role") === "tab")) out.push(node);
    });
    return out;
  }

  function findRail(doc) {
    if (!doc || typeof doc.getElementById !== "function") return null;
    var app = doc.getElementById("app") || doc.body;
    if (!app) return null;
    var seen = [];
    // WhatsApp has also rendered the navigation rail as nested divs and
    // asides. Use its geometry below instead of relying on its tag name. The
    // rail is never inside the conversation or the chat list, and those hold
    // most of the page, so do not walk into them.
    (function collect(node) {
      if (node.id === "main" || node.id === "side" || node.id === "pane-side") return;
      seen.push(node);
      var kids = node.children || [];
      for (var i = 0; i < kids.length; i++) collect(kids[i]);
    })(app);
    var best = null;
    var bestScore = -1;
    for (var n = 0; n < seen.length; n++) {
      var el = seen[n];
      var rect = rectOf(el);
      if (!rect || rect.width < 40 || rect.width > 96 || rect.height < 200 || rect.width * 3 > rect.height) continue;
      var buttons = collectButtons(el);
      if (buttons.length < 2) continue;
      var score = buttons.length * 1000 - rect.left;
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }
    return best;
  }

  function buttonLabel(el) {
    return (attr(el, "aria-label") || attr(el, "title") || (el && el.textContent) || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function isMetaButton(el) {
    if (/^(?:muse|meta\s*(?:ai|ia)|ia da meta)$/.test(buttonLabel(el))) return true;
    var hit = false;
    walk(el, function (node) {
      var icon = (attr(node, "data-icon") + " " + attr(node, "data-testid")).toLowerCase();
      if (icon.indexOf("meta") !== -1) hit = true;
    });
    return hit;
  }

  function findMetaButton(rail) {
    if (!rail) return null;
    var buttons = collectButtons(rail);
    for (var i = 0; i < buttons.length; i++) {
      if (isMetaButton(buttons[i])) return buttons[i];
    }
    return null;
  }

  // Prefer the whatRust switcher where it is present. On WhatsApp's rail
  // insert after the last upper control and keep the bottom controls separate.
  function chooseAnchor(doc) {
    if (!doc || typeof doc.getElementById !== "function") return null;
    var switcher = doc.getElementById("__whatrust_accounts");
    if (switcher && switcher.parentNode) return { el: switcher, mode: "switcher" };
    var rail = findRail(doc);
    if (rail) {
      var buttons = collectButtons(rail);
      // The profile and settings controls may be at the bottom of the rail.
      // Prefer the last navigation control in its upper half instead.
      var railBox = rectOf(rail);
      var upper = buttons.filter(function (button) {
        var r = rectOf(button);
        return (r && r.width > 0 && r.height > 0 && r.top < railBox.top + railBox.height / 2)
          || isMetaButton(button);
      });
      var last = upper.length ? upper[upper.length - 1] : null;
      if (last && last.parentNode) return { el: last, mode: "rail", rail: rail };
    }
    var controls = doc.getElementById("__whatrust_controls");
    if (controls && controls.parentNode) return { el: controls, mode: "switcher" };
    return null;
  }

  // "below" hangs the button under a horizontal switcher. "after" keeps it in
  // a column that already stacks downward (the rail, or a vertical header).
  function anchorPlacement(mode, flexDirection, width, height) {
    if (mode !== "switcher") return "after";
    if (width < 96 && height > 200) return "after";
    if (String(flexDirection || "").indexOf("column") === 0) return "after";
    return "below";
  }

  function markedText(node) {
    var kids = node && node.children || [];
    var lines = [];
    for (var i = 0; i < kids.length; i++) {
      var bit = kids[i] && kids[i].textContent ? String(kids[i].textContent).trim() : "";
      if (bit) lines.push(bit);
    }
    if (lines.length) return lines.join("\n");
    return String(node && node.textContent || "").trim();
  }

  // The voice card tags the transcript and the summary. Button labels live in
  // the same box, so an untagged box that already has children contributes
  // nothing. A plain text node, which is all older cards stored, still counts.
  function voiceFrom(box) {
    var text = "";
    var summary = "";
    var tagged = false;
    walk(box, function (node) {
      if (node === box) return;
      if (attr(node, "data-wr-voice-text")) {
        tagged = true;
        text = markedText(node);
      }
      if (attr(node, "data-wr-voice-summary")) {
        tagged = true;
        summary = markedText(node);
      }
    });
    if (!tagged) {
      var kids = box.children || [];
      if (kids.length) return "";
      return String(box.textContent || "");
    }
    if (text && summary) return text + "\n" + summary;
    return text || summary;
  }

  function extractDom(row) {
    if (!row) return null;
    var id = attr(row, "data-id");
    var token = messageToken(id);
    if (!token) return null;
    if (typeof root.__whatrustVoiceMessageId === "function") {
      var recovered = root.__whatrustVoiceMessageId(row);
      if (recovered && messageToken(recovered) === token) id = recovered;
    }
    var plain = attr(row, "data-pre-plain-text");
    var text = "";
    var voice = "";
    var kind = "other";
    walk(row, function (node) {
      if (!plain && attr(node, "data-pre-plain-text")) plain = attr(node, "data-pre-plain-text");
      if (!text && classOf(node).indexOf("selectable-text") !== -1 && node.textContent) text = String(node.textContent);
      if (attr(node, "data-wr-voice")) voice = voiceFrom(node);
      var icon = attr(node, "data-icon").toLowerCase();
      if (icon.indexOf("audio") !== -1 || icon.indexOf("ptt") !== -1) kind = "voice";
      else if (icon.indexOf("image") !== -1) kind = "image";
      else if (icon.indexOf("video") !== -1) kind = "video";
      else if (icon.indexOf("document") !== -1) kind = "document";
    });
    if (voice) text = text ? text + "\n" + voice : voice;
    if (kind === "other" && text) kind = "text";
    var parsed = parsePlain(plain);
    return {
      msg_id: id,
      msg_token: token,
      chat_id: normalizeChatId(id),
      chat_name: "",
      sender: parsed.sender,
      snippet: String(text || "").replace(/\u0000/g, "").slice(0, 1000),
      summary_text: String(text || "").replace(/\u0000/g, "").slice(0, 100000),
      summary_row: row,
      msg_timestamp: parsed.time,
      kind: kind,
      from_me: messageOutgoing(row, id),
    };
  }

  // The bubble class is the direction. A bare message id has no true_/false_ prefix.
  function messageOutgoing(row, id) {
    var cur = row;
    for (var i = 0; cur && i < 8; i++) {
      var cls = classOf(cur);
      if (/(?:^|\s)message-out(?:\s|$)/.test(cls)) return true;
      if (/(?:^|\s)message-in(?:\s|$)/.test(cls)) return false;
      cur = cur.parentElement || null;
    }
    return typeof id === "string" && id.indexOf("true_") === 0;
  }

  function isWatch(item) {
    return !!item && (item.kind === "waiting" || item.kind === "owe");
  }

  function isTask(item) {
    return !!item && !isWatch(item);
  }

  var SKIP_MESSAGE = {
    protocol: 1,
    e2e_notification: 1,
    gp2: 1,
    notification: 1,
    notification_template: 1,
    ciphertext: 1,
    revoked: 1,
    call_log: 1,
    album: 1,
    reaction: 1,
  };

  function markedAt(item) {
    var created = item && item.created_at || 0;
    var epoch = item && item.message && item.message.msg_epoch || 0;
    return created > epoch ? created : epoch;
  }

  // One token can reach several chats (a broadcast), so two known chats must
  // also agree. A lookup lets a phone id match its LID.
  function sameMessage(item, signal, lookup) {
    var msg = item && item.message || {};
    if (!signal) return false;
    if (normalizeChatId(msg.chat_id) && normalizeChatId(signal.chat_id) &&
        !sameWatchChat(msg.chat_id, signal.chat_id, lookup || lookupChat)) return false;
    if (signal.msg_id && msg.msg_id && signal.msg_id === msg.msg_id) return true;
    if (signal.msg_token && msg.msg_token && signal.msg_token === msg.msg_token) return true;
    if (signal.msg_id && msg.msg_token && messageToken(signal.msg_id) === msg.msg_token) return true;
    return false;
  }

  function chatKey(value) {
    var chat = normalizeChatId(value);
    return chat || String(value || "");
  }

  function sameWatchChat(itemChat, signalChat, lookup) {
    var left = normalizeChatId(itemChat);
    var right = normalizeChatId(signalChat);
    if (!left || !right) return false;
    if (left === right) return true;
    if (typeof lookup !== "function") return false;
    var leftResolved = lookup(left) || lookup(itemChat);
    var rightResolved = lookup(right) || lookup(signalChat);
    if (!leftResolved || !rightResolved) return false;
    return chatKey(leftResolved) === chatKey(rightResolved);
  }

  // A later message clears a watch only when it is newer than both the marked
  // message and the moment it was marked. Live events also have to be recent,
  // so opening a chat and loading its history does not clear a watch.
  function clearsWatch(item, signal, lookup) {
    if (!isWatch(item) || item.done || !signal) return false;
    if (!signal.type || SKIP_MESSAGE[signal.type]) return false;
    if (/@broadcast/.test(signal.chat_id || "")) return false;
    var itemChat = item.message && item.message.chat_id;
    if (!sameWatchChat(itemChat, signal.chat_id, lookup)) return false;
    if (sameMessage(item, signal, lookup)) return false;
    var at = signal.at_ms || 0;
    if (!at || at <= markedAt(item)) return false;
    if (signal.live) {
      var now = signal.now || 0;
      var age = now - at;
      if (!now || age > 120000 || age < -15000) return false;
    }
    if (item.kind === "waiting") return !signal.from_me;
    if (item.kind === "owe") return !!signal.from_me;
    return false;
  }

  function badgeFor(items, now, offsetMin) {
    var bounds = dayBounds(now, offsetMin), start = bounds.start, end = bounds.end;
    var overdue = 0;
    var today = 0;
    var open = 0;
    var anyDue = false;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!isTask(item) || item.done) continue;
      open += 1;
      var when = dueWhen(item, now);
      if (!when) continue;
      anyDue = true;
      if (when < start) overdue += 1;
      else if (when < end) today += 1;
    }
    var count = overdue + today;
    if (!count && !anyDue) count = open;
    return { count: count, overdue: overdue };
  }

  function replyBadge(items) {
    var open = 0;
    var fired = false;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!isWatch(item) || item.done) continue;
      open += 1;
      if (item.fired && (item.remind_at || item.snooze_until)) fired = true;
    }
    return { count: open, overdue: fired };
  }

  function blobOf(item) {
    var msg = item.message || {};
    return [item.title, item.note, msg.sender, msg.chat_name, msg.snippet].join("\n").toLowerCase();
  }

  function dueWhen(item, now) {
    if (!item) return 0;
    // A snooze is a promise to leave the task alone, so a future one wins
    // over a due date that is already in the past. An expired snooze does not.
    if (item.snooze_until && now != null && item.snooze_until > now) return item.snooze_until;
    var due = item.due_at || 0;
    var remind = item.remind_at || 0;
    // A reminder that already fired should not bury a due date that is still ahead.
    if (due && remind && now != null && remind < now && due >= now) return due;
    if (due && remind) return Math.min(due, remind);
    return due || remind || item.snooze_until || 0;
  }

  function sectionOf(item, now, offsetMin) {
    var bounds = dayBounds(now, offsetMin), start = bounds.start, end = bounds.end;
    var when = dueWhen(item, now);
    if (!when) return "none";
    if (when < start) return "overdue";
    if (when < end) return "today";
    return "upcoming";
  }

  function filterItems(items, mode, query, now, offsetMin) {
    var bounds = dayBounds(now, offsetMin), start = bounds.start, end = bounds.end;
    var q = String(query || "").trim().toLowerCase();
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!isTask(item)) continue;
      if (mode === "done") {
        if (!item.done) continue;
      } else if (item.done) {
        continue;
      } else if (mode === "today") {
        var todayWhen = dueWhen(item, now);
        if (!(todayWhen >= start && todayWhen < end)) continue;
      } else if (mode === "upcoming") {
        if (!(dueWhen(item, now) >= end)) continue;
      } else if (mode !== "open") {
        continue;
      }
      if (q && blobOf(item).indexOf(q) === -1) continue;
      out.push(item);
    }
    return out;
  }

  function sortItems(items) {
    var rank = { high: 0, normal: 1, low: 2 };
    var copy = items.slice();
    copy.sort(function (a, b) {
      var delta = (rank[a.priority] == null ? 1 : rank[a.priority]) - (rank[b.priority] == null ? 1 : rank[b.priority]);
      if (delta) return delta;
      return (b.created_at || 0) - (a.created_at || 0);
    });
    return copy;
  }

  function groupItems(items, now, offsetMin) {
    var order = ["overdue", "today", "upcoming", "none"];
    var buckets = { overdue: [], today: [], upcoming: [], none: [] };
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item || item.done || !isTask(item)) continue;
      var key = sectionOf(item, now, offsetMin);
      if (!buckets[key]) key = "none";
      buckets[key].push(item);
    }
    var out = [];
    for (var g = 0; g < order.length; g++) {
      if (!buckets[order[g]].length) continue;
      out.push({ id: order[g], items: sortItems(buckets[order[g]]) });
    }
    return out;
  }

  // An open to-do keeps the marker. A finished to-do must not cover an open watch,
  // or the reply disappears from the message.
  function markerChoice(taskAny, taskOpen, watch) {
    var item = taskOpen || watch || taskAny || null;
    return { item: item, replies: !taskOpen && !!watch };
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

  // The key's remote, then the chat model. from/to is not used here: in a
  // group those name the sender. A status broadcast is not a conversation.
  function rawDirectChat(msg) {
    if (!msg) return "";
    var id = msg.id;
    var raw = "";
    if (typeof id === "string") raw = chatFromId(id);
    if (!raw) raw = widText(id && id.remote);
    if (!raw && msg.chat && msg.chat.id) raw = widText(msg.chat.id);
    return raw;
  }

  function directChatId(msg) {
    var raw = rawDirectChat(msg);
    if (/@broadcast/.test(raw)) return "";
    return normalizeChatId(raw);
  }

  function messageChatId(msg) {
    var raw = rawDirectChat(msg);
    if (/@broadcast/.test(raw)) return "";
    var direct = normalizeChatId(raw);
    if (direct) return direct;
    if (!msg) return "";
    var id = msg.id;
    var fromMe = !!(id && id.fromMe);
    var fallback = widText(fromMe ? msg.to : msg.from);
    if (/@broadcast/.test(fallback)) return "";
    return normalizeChatId(fallback);
  }

  // A data-id that is a message is not a conversation. Device suffixes are
  // stripped, and a status broadcast is not a chat.
  function chatMarked(node) {
    var id = attr(node, "data-id");
    if (!id || messageToken(id)) return "";
    return normalizeChatId(id);
  }

  function firstChatId(node) {
    if (!node) return "";
    var found = "";
    walk(node, function (el) {
      if (found) return;
      var chat = chatMarked(el);
      if (chat) found = chat;
    });
    return found;
  }

  function chooseOpenChat(modelId, headerNode, selectedNode) {
    return normalizeChatId(modelId)
      || chatMarked(headerNode)
      || chatMarked(selectedNode)
      || firstChatId(selectedNode)
      || firstChatId(headerNode)
      || "";
  }

  function menuActions(task, watch, fromMe) {
    var rows = task ? ["open", "complete"] : ["add", "remind"];
    if (watch) rows.push("reply-open", "reply-clear");
    else if (fromMe) rows.push("waiting", "owe");
    else rows.push("owe", "waiting");
    return rows;
  }

  function filterWatches(items, mode, query) {
    var q = String(query || "").trim().toLowerCase();
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!isWatch(item)) continue;
      if (mode === "cleared") {
        if (!item.done) continue;
      } else if (item.done) {
        continue;
      }
      if (q && blobOf(item).indexOf(q) === -1) continue;
      out.push(item);
    }
    return out;
  }

  function groupWatches(items) {
    var waiting = [];
    var owe = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item || item.done) continue;
      if (item.kind === "owe") owe.push(item);
      else waiting.push(item);
    }
    function byMarked(a, b) {
      return (b.created_at || 0) - (a.created_at || 0);
    }
    waiting.sort(byMarked);
    owe.sort(byMarked);
    var out = [];
    if (waiting.length) out.push({ id: "waiting", items: waiting });
    if (owe.length) out.push({ id: "owe", items: owe });
    return out;
  }

  function isMenuRow(node) {
    if (!node || attr(node, "data-id")) return false;
    var role = attr(node, "role");
    if (tagIs(node, "li") || tagIs(node, "button") || role === "button" || role === "menuitem" || role === "option") return true;
    if (attr(node, "data-animate-dropdown-item")) return true;
    // WhatsApp's menu rows are sometimes plain divs that can be focused.
    return attr(node, "tabindex") !== "" && String(node.textContent || "").trim().length > 0;
  }

  function menuRows(el) {
    var rows = [];
    walk(el, function (node) {
      if (node === el || !isMenuRow(node) || attr(node, "data-wr-todo-menu")) return;
      var parent = node.parentElement || node.parentNode;
      var hops = 0;
      while (parent && parent !== el && hops < 8) {
        if (isMenuRow(parent)) return;
        parent = parent.parentElement || parent.parentNode;
        hops += 1;
      }
      var rect = rectOf(node);
      if (!rect || rect.width < 60 || rect.height < 16 || rect.height > 88) return;
      rows.push(node);
    });
    return rows;
  }

  function pointDistance(rect, point) {
    var dx = point.x < rect.left ? rect.left - point.x : point.x > rect.right ? point.x - rect.right : 0;
    var dy = point.y < rect.top ? rect.top - point.y : point.y > rect.bottom ? point.y - rect.bottom : 0;
    return dx + dy;
  }

  function menuScore(el, point) {
    if (!el || (el.id && String(el.id).indexOf("__whatrust") === 0)) return -1;
    if (el.id === "app" || el.id === "main" || el.id === "side" || el.id === "pane-side") return -1;
    if (hasId(el, "pane-side") || hasId(el, "side")) return -1;
    if (attr(el, "data-id")) return -1;
    if (typeof el.querySelector === "function" && el.querySelector("[data-id]")) return -1;
    var rect = rectOf(el);
    if (!rect || rect.width < 140 || rect.width > 560 || rect.height < 48 || rect.height > 680) return -1;
    var rows = menuRows(el);
    if (rows.length < 2 || rows.length > 24) return -1;
    var dist = 0;
    if (point && typeof point.x === "number") {
      dist = pointDistance(rect, point);
      if (dist > 280) return -1;
    }
    // Distance decides. Otherwise a small menu across the screen outscores
    // the one sitting under the pointer, because the old score subtracted area.
    return 1000000 - Math.round(dist) * 1000 - Math.min(rect.width * rect.height, 900);
  }

  function collectMenus(rootNode) {
    var out = [];
    if (!rootNode) return out;
    if (typeof rootNode.querySelectorAll === "function") {
      var lists = rootNode.querySelectorAll("ul, [role='menu'], [role='listbox']");
      for (var i = 0; i < lists.length; i++) out.push(lists[i]);
      return out;
    }
    walk(rootNode, function (node) {
      if (tagIs(node, "ul") || attr(node, "role") === "menu" || attr(node, "role") === "listbox") out.push(node);
    });
    return out;
  }

  function findMenu(rootNode, point) {
    var nodes = collectMenus(rootNode);
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < nodes.length; i++) {
      var score = menuScore(nodes[i], point);
      if (score > bestScore) {
        best = nodes[i];
        bestScore = score;
      }
    }
    return best;
  }

  function isChevronTarget(node) {
    var cur = node;
    for (var i = 0; cur && i < 6; i++) {
      var icon = (attr(cur, "data-icon") + " " + attr(cur, "data-testid")).toLowerCase();
      if (CHEVRON_ICON.test(icon)) return true;
      var label = (attr(cur, "aria-label") + " " + attr(cur, "title")).toLowerCase();
      if (CHEVRON_LABEL.test(label)) return true;
      cur = cur.parentElement || cur.parentNode || null;
    }
    return false;
  }

  function indexMessages(items) {
    var any = Object.create(null);
    var open = Object.create(null);
    var watchAny = Object.create(null);
    var watchOpen = Object.create(null);
    function put(map, item) {
      var msg = item && item.message;
      if (!msg) return;
      if (msg.msg_token) map[msg.msg_token] = item;
      if (msg.msg_id) map[msg.msg_id] = item;
    }
    for (var i = 0; i < items.length; i++) {
      var doneItem = items[i];
      if (!doneItem || !doneItem.done) continue;
      put(isWatch(doneItem) ? watchAny : any, doneItem);
    }
    for (var j = 0; j < items.length; j++) {
      var item = items[j];
      if (!item || item.done) continue;
      if (isWatch(item)) {
        put(watchAny, item);
        put(watchOpen, item);
      } else {
        put(any, item);
        put(open, item);
      }
    }
    return { any: any, open: open, watches: { any: watchAny, open: watchOpen } };
  }

  function lookupMapped(map, extract) {
    if (!extract || !map) return null;
    var item = map[extract.msg_id] || map[extract.msg_token] || null;
    return item && sameMessage(item, extract) ? item : null;
  }

  // How far the rail stack must drop so its top sits clear of Meta AI.
  // `top` is the switcher's current top. A positive margin is one we already
  // applied, so a later measure does not add it again. `floor` is the top of
  // the next rail icon the stack must not cover.
  function clearanceFor(top, metaBottom, margin, stackHeight, floor) {
    if (metaBottom == null || !isFinite(metaBottom) || !isFinite(top)) return 0;
    var current = margin > 0 ? margin : 0;
    var naturalTop = top - current;
    var needed = Math.ceil(metaBottom + 20 - naturalTop);
    if (needed < 4) return 0;
    var limit = 240;
    if (floor != null && isFinite(floor) && stackHeight > 0) {
      var maxShift = Math.floor(floor - stackHeight - naturalTop);
      if (maxShift < 4) return 0;
      if (maxShift < limit) limit = maxShift;
    }
    return needed > limit ? limit : needed;
  }

  function alignedTo(rect, anchor, slop) {
    if (!rect || !anchor) return false;
    var mid = (rect.left + rect.right) / 2;
    var anchorMid = (anchor.left + anchor.right) / 2;
    return Math.abs(mid - anchorMid) <= slop;
  }

  // Meta AI counts even when its box starts below the switcher. The flower is
  // drawn on top of that box, which is the overlap on the rail.
  function pickClearance(switchRect, stackHeight, margin, rects) {
    if (!switchRect || !rects) return { shift: 0, meta: null };
    var current = margin > 0 ? margin : 0;
    var naturalTop = switchRect.top - current;
    var metaBottom = null;
    var chosen = null;
    var i;
    for (i = 0; i < rects.length; i++) {
      var meta = rects[i];
      if (!meta.meta || !alignedTo(meta, switchRect, 56)) continue;
      if (metaBottom == null || meta.bottom > metaBottom) {
        metaBottom = meta.bottom;
        chosen = meta;
      }
    }
    if (metaBottom == null) {
      for (i = 0; i < rects.length; i++) {
        var hit = rects[i];
        if (hit.meta || !alignedTo(hit, switchRect, 40)) continue;
        if (hit.bottom > naturalTop + 4 && hit.top < switchRect.bottom - 4) {
          if (metaBottom == null || hit.bottom > metaBottom) {
            metaBottom = hit.bottom;
            chosen = hit;
          }
        }
      }
    }
    var floor = null;
    if (metaBottom != null) {
      for (i = 0; i < rects.length; i++) {
        var below = rects[i];
        if (below.meta || !alignedTo(below, switchRect, 40)) continue;
        if (below.top < metaBottom + 8) continue;
        if (floor == null || below.top < floor) floor = below.top;
      }
    }
    return {
      shift: clearanceFor(switchRect.top, metaBottom, margin, stackHeight, floor == null ? null : floor - 8),
      meta: chosen,
    };
  }

  function rectsOverlap(a, b) {
    if (!a || !b) return false;
    return a.left < b.right - 4 && a.right > b.left + 4 && a.top < b.bottom - 4 && a.bottom > b.top + 4;
  }

  // Same-column test that also works for tall stacks, where midpoint
  // alignment fails even though the stack covers the icon's column.
  function hOverlap(a, b, slop) {
    if (!a || !b) return false;
    var aLeft = a.left == null ? 0 : a.left;
    var aRight = a.right == null ? aLeft : a.right;
    var bLeft = b.left == null ? 0 : b.left;
    var bRight = b.right == null ? bLeft : b.right;
    return aLeft - slop < bRight && aRight + slop > bLeft;
  }

  function padArt(art, pad) {
    if (!art) return null;
    return {
      top: art.top - pad,
      bottom: art.bottom + pad,
      left: (art.left == null ? 0 : art.left) - pad,
      right: (art.right == null ? 0 : art.right) + pad,
    };
  }

  function nativeArt(btn, stack) {
    if (isMetaButton(btn)) return metaVisual(btn, stack) || paintedRect(btn) || rectOf(btn);
    return paintedRect(btn) || rectOf(btn);
  }

  // Final no-overlap guard for the rail stack: after the clearance math runs,
  // verify against every native rail icon (Meta AI included) and either drop
  // the stack below an icon above it or shrink it so it scrolls above an icon
  // below it. The art is padded so animated paint (like the Meta AI flower)
  // is cleared too, not just the button box. Never covers a native button.
  function guardRailOverlap(rail, stack) {
    if (!rail || !stack) return;
    for (var pass = 0; pass < 3; pass++) {
      var box = rectOf(stack);
      if (!box || box.width < 8 || box.height < 8) return;
      var push = 0;
      var maxBottom = null;
      var metaArt = null;
      var natives = collectButtons(rail);
      for (var i = 0; i < natives.length; i++) {
        var btn = natives[i];
        if (!btn || stack.contains(btn)) continue;
        var meta = isMetaButton(btn);
        var art = padArt(nativeArt(btn, stack), 10);
        if (!art || !hOverlap(art, box, 8)) continue;
        if (!rectsOverlap(box, art)) continue;
        if (art.top < box.top + 24) {
          var shift = Math.ceil(art.bottom + 8 - box.top);
          if (shift > push) push = shift;
          if (meta) metaArt = art;
        } else {
          var bottom = Math.floor(art.top - 8);
          if (maxBottom == null || bottom < maxBottom) maxBottom = bottom;
          if (meta && (metaArt == null || art.bottom > metaArt.bottom)) metaArt = art;
        }
      }
      if (push > 0) {
        var cur = (stack.style && parseFloat(stack.style.marginTop)) || 0;
        if (maxBottom != null && box.top + push + 40 > maxBottom) {
          stack.style.maxHeight = Math.max(0, Math.floor(maxBottom - box.top - 6)) + "px";
          return;
        }
        stack.style.marginTop = (cur + push) + "px";
        if (metaArt) railMeta = { top: metaArt.top, bottom: metaArt.bottom, left: metaArt.left, right: metaArt.right };
      } else if (maxBottom != null) {
        var curMax = (stack.style && parseFloat(stack.style.maxHeight)) || 0;
        var want = Math.max(0, Math.floor(maxBottom - box.top - 6));
        if (!curMax || want < curMax) stack.style.maxHeight = want + "px";
        return;
      } else {
        return;
      }
    }
  }

  // "dark", "light", or null when the color is missing or fully transparent.
  // A transparent black background has luminance 0, so it must not count as dark.
  function themeFromColor(color) {
    if (color == null) return null;
    var text = String(color).replace(/\s+/g, " ").trim().toLowerCase();
    if (!text || text === "transparent") return null;
    if (text === "white") return "light";
    if (text === "black") return "dark";
    var r;
    var g;
    var b;
    var hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text);
    if (hex) {
      var h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
    } else {
      var parts = text.match(/[\d.]+/g);
      if (!parts || parts.length < 3) return null;
      if (parts.length >= 4 && +parts[3] === 0) return null;
      r = +parts[0];
      g = +parts[1];
      b = +parts[2];
    }
    var lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return lum < 140 ? "dark" : "light";
  }

  function themePalette(dark) {
    if (dark) {
      return {
        panel: { bg: "#111b21", fg: "#e9edef", dim: "#8696a0", line: "#222d34", hover: "#202c33" },
        popup: { bg: "#233138", fg: "#e9edef", dim: "#8696a0", btn: "#2a3942", btnFg: "#ffffff", link: "#7dffb3", border: "0" },
        badgeRing: "#111b21",
      };
    }
    return {
      panel: { bg: "#ffffff", fg: "#111b21", dim: "#667781", line: "#e9edef", hover: "#f0f2f5" },
      popup: { bg: "#ffffff", fg: "#111b21", dim: "#667781", btn: "#f0f2f5", btnFg: "#111b21", link: "#008069", border: "1px solid #e9edef" },
      badgeRing: "#fff",
    };
  }

  function popupCss() {
    return [
      ".card{background:var(--bg);color:var(--fg);border:var(--stroke);box-shadow:0 8px 24px #0006}",
      ".sub{color:var(--dim)}",
      "button{background:var(--btn);color:var(--btn-fg)}",
      "button.primary{background:#1daa61;color:#042}",
      "button.primary.reply{background:#53bdeb;color:#042}",
      "input{background:var(--btn);color:var(--fg)}",
    ].join("");
  }

  function starAction(star, list) {
    var ids = star.item_ids || [];
    var present = (list || []).some(function (item) { return ids.indexOf(item.id) !== -1; });
    var active = (list || []).some(function (item) { return ids.indexOf(item.id) !== -1 && !item.done; });
    if (active && star.state === "pending") return "inspect";
    if (active && star.state === "adding") return "add";
    if (!active && (star.state === "owned" || star.state === "adding")) return "remove";
    if (!active && star.state === "existing") return "reset";
    if (!present && star.state === "pending") return "reset";
    return "";
  }

  if (root.__WHATRUST_TEST) {
    root.__whatrustTodoApi = {
      messageToken: messageToken,
      chatFromId: chatFromId,
      normalizeChatId: normalizeChatId,
      chatForMark: chatForMark,
      parsePlain: parsePlain,
      dayStart: dayStart,
      dayBounds: dayBounds,
      extractDom: extractDom,
      findRail: findRail,
      findMetaButton: findMetaButton,
      chooseAnchor: chooseAnchor,
      anchorPlacement: anchorPlacement,
      badgeFor: badgeFor,
      filterItems: filterItems,
      sortItems: sortItems,
      sectionOf: sectionOf,
      groupItems: groupItems,
      draftFrom: draftFrom,
      menuActions: menuActions,
      indexMessages: indexMessages,
      isWatch: isWatch,
      replyBadge: replyBadge,
      filterWatches: filterWatches,
      groupWatches: groupWatches,
      clearsWatch: clearsWatch,
      markerChoice: markerChoice,
      messageChatId: messageChatId,
      directChatId: directChatId,
      chooseOpenChat: chooseOpenChat,
      lookupMapped: lookupMapped,
      clearanceFor: clearanceFor,
      pickClearance: pickClearance,
      rectsOverlap: rectsOverlap,
      guardRailOverlap: guardRailOverlap,
      nativeArt: nativeArt,
      hOverlap: hOverlap,
      isTask: isTask,
      isChevronTarget: isChevronTarget,
      menuScore: menuScore,
      findMenu: findMenu,
      themeFromColor: themeFromColor,
      themePalette: themePalette,
      popupCss: popupCss,
      starAction: starAction,
      placeBesideMenu: placeBesideMenu,
    };
    return;
  }

  if (root.__whatrustTodoBoot) return;
  root.__whatrustTodoBoot = true;

  var items = [];
  var stars = [];
  var messageOwners = Object.create(null);
  var boundTodoIdentity = "";
  var boundTodoFingerprint = "";
  var todoIdentityRequest = null;
  var starBusy = false;
  var starRetryAt = Object.create(null);
  var tracked = Object.create(null);
  var openTracked = Object.create(null);
  var watchOpen = Object.create(null);
  var open = false;
  var page = "todo";
  var filterMode = "open";
  var query = "";
  var searchOpen = false;
  var expandedId = "";
  var host;
  var shadow;
  var todoWrap;
  var scheduleSlot;
  var scheduleCleanup;
  var listEl;
  var searchEl;
  var quickEl;
  var countEl;
  var clearBtn;
  var tabButton;
  var tabBadge;
  var replyButton;
  var attentionButton;
  var attentionBadge;
  var attentionFallback;
  var attentionFallbackBadge;
  var scheduleButton;
  var scheduleFallback;
  var scheduleReady = false;
  var replyBadgeEl;
  var fallback;
  var fallbackLabel;
  var fallbackBadge;
  var replyFallback;
  var replyFallbackLabel;
  var replyFallbackBadge;
  var toastHost;
  var toastTimer;
  var alarmHost;
  var alarmShadow;
  var lastAlarms = [];
  var saveTimers = Object.create(null);
  var pending = null;
  var menuObserver = null;
  var menuTimer = 0;
  var recentNodes = [];
  var menuFound = false;
  var menuGone = 0;
  var menuFoundLogged = false;
  var menuMissLogged = false;
  var closingNativeMenu = false;
  var companion;
  var companionKey = "";
  var themeAppObserver = null;
  var themeAppNode = null;
  var themeTimer = 0;
  var themeKnown = null;
  var captureHost;
  var captureTimer = 0;
  var railWarned = false;
  var switcherWait = 0;
  var switcherTimer = 0;

  function tzOffset() {
    return -new Date().getTimezoneOffset();
  }

  function cssEscape(value) {
    if (root.CSS && typeof root.CSS.escape === "function") return root.CSS.escape(value);
    return String(value).replace(/["\\]/g, "\\$&");
  }

  function crumb(msg) {
    var tauri = root.__TAURI__;
    if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return;
    tauri.core.invoke("dlog", { msg: String(msg).slice(0, 280) }).catch(function () {});
  }

  function invoke(cmd, args) {
    var tauri = root.__TAURI__;
    if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return Promise.reject("no_tauri");
    if (["matching_translation", "message_summaries", "message_translations", "summarize_message", "translate_message"].indexOf(cmd) !== -1 && typeof root.__wrVoiceInvoke === "function") return root.__wrVoiceInvoke(cmd, args);
    if (cmd === "todo_add" && args && args.draft && args.draft.message) {
      var aliases = chatAliases(args.draft.message.chat_id);
      if (aliases.length) args.draft.chat_aliases = aliases;
    }
    if (cmd === "todo_add" && args && args.draft && args.draft.message && replyIdentity() !== null) {
      var identity = replyIdentity();
      return ensureTodoIdentity().then(function (ready) {
        if (!ready || replyIdentity() !== identity) throw new Error("identity_unavailable");
        return tauri.core.invoke(cmd, Object.assign({}, args, { identity: identity }));
      });
    }
    return tauri.core.invoke(cmd, args === undefined ? {} : args);
  }

  // Saved chat ids that name the same conversation as `chat` (phone or LID).
  function chatAliases(chat) {
    var found = [];
    items.forEach(function (item) {
      var saved = item.message && item.message.chat_id;
      if (saved && saved !== chat && found.indexOf(saved) === -1 && sameWatchChat(saved, chat, lookupChat)) found.push(saved);
    });
    return found;
  }

  function fingerprint(value) { return Array.isArray(value) ? value.join(",") : ""; }

  function ownsMessage(id) {
    var identity = replyIdentity();
    if (identity === null) return true;
    return !!identity && identity === boundTodoIdentity && !!boundTodoFingerprint &&
      fingerprint(messageOwners[id]) === boundTodoFingerprint;
  }

  function ensureTodoIdentity() {
    var identity = replyIdentity();
    if (identity === null) return Promise.resolve(true);
    if (!identity) { boundTodoIdentity = ""; boundTodoFingerprint = ""; return Promise.resolve(false); }
    if (identity === boundTodoIdentity && boundTodoFingerprint) return Promise.resolve(true);
    if (todoIdentityRequest) return todoIdentityRequest.then(ensureTodoIdentity);
    boundTodoIdentity = "";
    boundTodoFingerprint = "";
    var tauri = root.__TAURI__;
    if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return Promise.resolve(false);
    var connection = root.WPP, model = connection && connection.conn;
    var verify = typeof root.__wrVerifyLegacyAccountIdentity === "function"
      ? Promise.resolve().then(function () { return root.__wrVerifyLegacyAccountIdentity(); })
      : Promise.resolve().then(function () { return typeof root.__wrLegacyAccountIdentity === "function" ? root.__wrLegacyAccountIdentity() : ""; });
    todoIdentityRequest = verify.then(function (legacyIdentity) {
      if (root.WPP !== connection || (connection && connection.conn) !== model || replyIdentity() !== identity) throw new Error("identity_changed");
      return tauri.core.invoke("todo_bind_identity", { identity: identity, legacy_identity: legacyIdentity || null });
    }).then(function (snapshot) {
      if (replyIdentity() !== identity || !snapshot || !fingerprint(snapshot.message_identity)) return false;
      boundTodoIdentity = identity;
      boundTodoFingerprint = fingerprint(snapshot.message_identity);
      applyState(snapshot);
      return true;
    }).catch(function () { return false; }).finally(function () { todoIdentityRequest = null; });
    return todoIdentityRequest.then(function (ready) {
      return replyIdentity() !== identity ? ensureTodoIdentity() : ready;
    });
  }

  if (typeof root.addEventListener === "function") root.addEventListener("whatrust-legacy-identity-verified", function () {
    if (!boundTodoIdentity || boundTodoIdentity !== replyIdentity()) return;
    boundTodoIdentity = "";
    boundTodoFingerprint = "";
    ensureTodoIdentity();
  });

  root.__wrTodoEnsureIdentity = ensureTodoIdentity;

  function indexItems() {
    var indexed = indexMessages(items.filter(function (item) { return !item.message || ownsMessage(item.id); }));
    tracked = indexed.any;
    openTracked = indexed.open;
    watchOpen = indexed.watches.open;
  }

  function lookupExtract(extract) {
    return lookupMapped(openTracked, extract);
  }

  function defaultTitle(kind) {
    if (kind === "voice") return L("Mensagem de voz", "Voice message");
    if (kind === "image") return L("Imagem", "Photo");
    if (kind === "video") return L("Vídeo", "Video");
    if (kind === "document") return L("Documento", "Document");
    return L("Mensagem do WhatsApp", "WhatsApp message");
  }

  function saveFailed() {
    showToast(L("Não foi possível salvar.", "Could not save that change."));
  }

  function inMain(node) {
    return hasId(node, "main");
  }

  function rowOf(node) {
    var cur = node;
    for (var i = 0; cur && i < 30; i++) {
      if (attr(cur, "data-id") && messageToken(attr(cur, "data-id"))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function activeChatName() {
    var main = document.getElementById("main");
    if (!main) return "";
    var header = null;
    walk(main, function (node) {
      if (!header && tagIs(node, "header")) header = node;
    });
    if (!header) return "";
    var titled = null;
    walk(header, function (node) {
      if (!titled && attr(node, "title")) titled = node;
    });
    var text = titled ? attr(titled, "title") : header.textContent || "";
    return String(text).replace(/\s+/g, " ").trim().slice(0, 160);
  }

  function styleOf(node, prop) {
    if (!node) return "";
    try {
      return getComputedStyle(node)[prop] || "";
    } catch (e) {
      return "";
    }
  }

  // Light header text means WhatsApp is in dark mode. Same cutoff as the account controls.
  function themeFromInk(color) {
    var tone = themeFromColor(color);
    if (tone === "light") return "dark";
    if (tone === "dark") return "light";
    return null;
  }

  function chatListHeader() {
    var side = document.getElementById("side") || document.getElementById("pane-side");
    if (side && side.querySelector) {
      var inner = side.querySelector("header");
      if (inner) return inner;
    }
    var app = document.getElementById("app");
    if (!app || !app.querySelectorAll) return null;
    var headers = app.querySelectorAll("header,[role=banner]");
    for (var i = 0; i < headers.length; i++) {
      if (headers[i].closest && headers[i].closest("#main")) continue;
      return headers[i];
    }
    return null;
  }

  function themeDark() {
    var ids = ["app", "side", "pane-side"];
    for (var i = 0; i < ids.length; i++) {
      var tone = themeFromColor(styleOf(document.getElementById(ids[i]), "backgroundColor"));
      if (tone) return tone === "dark";
    }
    var bodyTone = themeFromColor(styleOf(document.body, "backgroundColor"));
    if (bodyTone) return bodyTone === "dark";
    var ink = themeFromInk(styleOf(chatListHeader(), "color"));
    if (ink) return ink === "dark";
    return !!(root.matchMedia && root.matchMedia("(prefers-color-scheme: dark)").matches);
  }

  function applyPopupVars(node, colors, dark) {
    if (!node) return;
    node.style.setProperty("--bg", colors.popup.bg);
    node.style.setProperty("--fg", colors.popup.fg);
    node.style.setProperty("--dim", colors.popup.dim);
    node.style.setProperty("--btn", colors.popup.btn);
    node.style.setProperty("--btn-fg", colors.popup.btnFg);
    node.style.setProperty("--link", colors.popup.link);
    node.style.setProperty("--stroke", colors.popup.border);
    node.style.colorScheme = dark ? "dark" : "light";
  }

  function paintTheme() {
    var dark = themeDark();
    var colors = themePalette(dark);
    if (host) {
      host.style.setProperty("--bg", colors.panel.bg);
      host.style.setProperty("--fg", colors.panel.fg);
      host.style.setProperty("--dim", colors.panel.dim);
      host.style.setProperty("--line", colors.panel.line);
      host.style.setProperty("--hover", colors.panel.hover);
      host.style.setProperty("--accent", page === "replies" ? "#53bdeb" : "#1daa61");
      host.style.colorScheme = dark ? "dark" : "light";
    }
    applyPopupVars(captureHost, colors, dark);
    applyPopupVars(alarmHost, colors, dark);
    if (toastHost) {
      toastHost.style.background = colors.popup.bg;
      toastHost.style.color = colors.popup.fg;
      toastHost.style.border = colors.popup.border;
      toastHost.style.colorScheme = dark ? "dark" : "light";
      var undo = toastHost.querySelector("[data-role=undo]");
      if (undo) undo.style.color = colors.popup.link;
    }
    if (companion && companion.style.display !== "none") {
      companion.style.background = colors.popup.bg;
      companion.style.color = colors.popup.fg;
      companion.style.border = colors.popup.border;
      companion.style.colorScheme = dark ? "dark" : "light";
    }
    paintBadge();
  }

  function applyTheme() {
    paintTheme();
  }

  var PANEL_CSS = [
    ":host{all:initial}",
    ".wrap{box-sizing:border-box;height:100%;display:flex;flex-direction:column;background:var(--bg);color:var(--fg);font:14px/1.4 system-ui,sans-serif;border-inline-end:1px solid var(--line)}",
    ".schedule-slot{height:100%;width:100%}",
    ".wrap[hidden],.schedule-slot[hidden]{display:none}",
    ".wrap *{box-sizing:border-box}",
    "header.top{display:flex;align-items:center;gap:8px;padding:12px 12px 4px}",
    "header.top h1{margin:0;font-size:18px;font-weight:600}",
    ".count{color:var(--dim);font-size:13px;font-weight:600}",
    ".spacer{flex:1}",
    "button,input,textarea,select{font:inherit;color:inherit}",
    "button{border:0;background:transparent;cursor:pointer;border-radius:8px}",
    "button:hover{background:var(--hover)}",
    "button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:1px}",
    ".icon{width:36px;height:36px;display:inline-flex;align-items:center;justify-content:center;flex:none}",
    ".search{display:none;margin:0 12px 8px;padding:8px 10px;border:0;border-radius:8px;background:var(--hover);width:calc(100% - 24px)}",
    ".search.show{display:block}",
    ".quick{display:flex;gap:8px;padding:8px 12px}",
    ".quick.hide{display:none}",
    ".quick input{flex:1;min-width:0;border:1px solid var(--line);border-radius:10px;background:transparent;padding:8px 10px}",
    ".quick button{background:var(--accent);color:#042;font-weight:600;padding:0 12px;border-radius:10px;flex:none}",
    ".quick button:hover{filter:brightness(1.05)}",
    ".tabs{display:flex;gap:2px;padding:0 8px 8px;align-items:center;flex-wrap:wrap}",
    ".tabs button{padding:6px 8px;border-radius:8px;color:var(--dim)}",
    ".tabs button[aria-selected=true]{color:var(--fg);font-weight:600;box-shadow:inset 0 -2px 0 var(--accent)}",
    ".clear{display:none;margin-inline-start:auto;color:var(--dim);font-size:12px}",
    ".clear.show{display:inline-flex}",
    ".list{flex:1;overflow:auto;padding:0 12px 16px}",
    "h2{margin:12px 0 6px;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--dim)}",
    "h2.late{color:#d34545}",
    "article{border:1px solid var(--line);border-radius:12px;padding:8px;margin:0 0 8px}",
    "article.done{opacity:.62}",
    "article.open{border-color:color-mix(in srgb, var(--accent) 55%, var(--line))}",
    ".head{display:flex;gap:8px;align-items:flex-start}",
    ".check{width:22px;height:22px;margin-top:1px;border:1.5px solid var(--dim);border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;padding:0}",
    "article.done .check{background:var(--accent);color:#042;border-color:var(--accent)}",
    ".body{flex:1;min-width:0}",
    ".line{display:flex;gap:6px;align-items:center}",
    ".name{flex:1;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".chip{flex:none;font-size:11px;color:var(--dim);border:1px solid var(--line);border-radius:999px;padding:1px 6px}",
    ".chip.late{color:#d34545;border-color:#d34545}",
    ".dot{width:8px;height:8px;min-width:8px;border-radius:50%;flex:none;padding:0;border:0}",
    ".dot.high{background:#d34545}",
    ".dot.normal{background:#8696a0}",
    ".dot.low{background:#53bdeb}",
    ".actions{display:none;gap:2px;flex:none}",
    "article:hover .actions,article:focus-within .actions,article.open .actions{display:flex}",
    ".actions button{color:var(--accent);font-size:12px;font-weight:600;padding:2px 4px}",
    ".foot{display:flex;flex-wrap:wrap;gap:4px;margin-top:8px}",
    ".foot button{color:var(--accent);font-size:12px;font-weight:600;padding:4px 8px}",
    ".foot button.go{background:color-mix(in srgb, var(--accent) 16%, transparent)}",
    ".foot button.go:hover{background:color-mix(in srgb, var(--accent) 28%, transparent)}",
    ".meta{color:var(--dim);font-size:12px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".snippet{color:var(--dim);font-size:13px;margin:4px 0 0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap}",
    ".detail{display:none;margin-top:8px}",
    "article.open .detail{display:block}",
    ".lbl{display:block;margin:8px 0 2px;color:var(--dim);font-size:11px}",
    ".detail input,.detail textarea,.detail select{width:100%;border:1px solid var(--line);border-radius:8px;background:transparent;padding:6px 8px}",
    ".detail textarea{min-height:52px;resize:vertical}",
    ".presets{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}",
    ".presets.times{display:grid;grid-template-columns:1fr 1fr}",
    ".presets.times button{text-align:center}",
    ".presets button,.ghost{border:1px solid var(--line);border-radius:8px;padding:4px 8px}",
    ".end{display:flex;gap:6px;margin-top:8px}",
    ".end .danger{margin-inline-start:auto}",
    ".presets button[aria-pressed=true]{background:var(--accent);color:#042;font-weight:600}",
    ".danger{color:#d34545}",
    ".empty{color:var(--dim);padding:28px 8px;text-align:center}",
    ".hint{display:block;margin-top:6px;font-size:12px}",
  ].join("");

  var ICON_TAB = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11"/><path d="m4 6 1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2"/></svg>';
  var ICON_REPLY = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H10l-3 3v-3H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"/></svg>';
  var ICON_ATTENTION = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16l2 9v5H2v-5zm-2 9h6l2 3h4l2-3h6M12 8v3m0 2h.01"/></svg>';
  var ICON_SEARCH = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg>';
  var ICON_CLOSE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';

  function el(tag, text) {
    var node = document.createElement(tag);
    if (text != null) node.textContent = text;
    return node;
  }

  function iconButton(svg, label) {
    var button = el("button");
    button.type = "button";
    button.className = "icon";
    button.innerHTML = svg;
    button.title = label;
    button.setAttribute("aria-label", label);
    return button;
  }

  function buildTab() {
    var button = el("button");
    button.type = "button";
    button.id = "__whatrust_todo_tab";
    button.innerHTML = ICON_TAB;
    tabBadge = el("span");
    tabBadge.style.cssText = "position:absolute;top:-2px;right:-2px;min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:#1daa61;color:#042;font:10px/16px system-ui;text-align:center;display:none";
    button.appendChild(tabBadge);
    button.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      togglePage("todo");
    });
    return button;
  }

  function buildReplyTab() {
    var button = el("button");
    button.type = "button";
    button.id = "__whatrust_todo_replies";
    button.innerHTML = ICON_REPLY;
    replyBadgeEl = el("span");
    replyBadgeEl.style.cssText = "position:absolute;top:-2px;right:-2px;min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:#53bdeb;color:#042;font:10px/16px system-ui;text-align:center;display:none";
    button.appendChild(replyBadgeEl);
    button.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      togglePage("replies");
    });
    return button;
  }

  function attentionLabel() {
    return L("Precisa de atenção", "Needs Attention");
  }

  function buildAttentionTab(isFallback) {
    var button = el("button");
    button.type = "button";
    button.id = isFallback ? "__whatrust_attention_fallback" : "__whatrust_attention_tab";
    var badge = el("span");
    if (isFallback) {
      button.dataset.mode = "fallback";
      button.style.cssText = "position:fixed;left:12px;bottom:144px;z-index:100000;display:none;gap:6px;align-items:center;padding:8px 12px;border:0;border-radius:999px;background:#f0bd68;color:#30230b;font:13px system-ui;cursor:pointer";
      button.appendChild(el("span", attentionLabel()));
      attentionFallbackBadge = badge;
    } else {
      button.innerHTML = ICON_ATTENTION;
      attentionBadge = badge;
    }
    badge.style.cssText = (isFallback ? "" : "position:absolute;top:-2px;right:-2px;") + "min-width:16px;height:16px;padding:0 4px;border-radius:8px;text-align:center;font:10px/16px system-ui;display:none";
    button.appendChild(badge);
    button.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (!root.__whatrustLocked && root.__wrAttention) togglePage("attention");
    });
    return button;
  }

  function tabColor(button, dark) {
    var colors = {
      __whatrust_todo_tab: ["#147e69", "#70cbb2"],
      __whatrust_todo_replies: ["#346eae", "#91c5f4"],
      __whatrust_attention_tab: ["#946305", "#efc264"],
      __whatrust_todo_scheduled: ["#8651ad", "#c5a1e9"],
    };
    var pair = colors[button.id] || colors.__whatrust_todo_tab;
    return pair[dark ? 1 : 0];
  }

  function styleTab(button, mode) {
    button.dataset.mode = mode;
    setupRailTooltip(button);
    var color = tabColor(button, themeDark());
    if (mode === "switcher") {
      button.style.cssText = "width:36px;height:36px;padding:0;border:1px solid " + color + ";border-radius:50%;background:" + color + "22;color:" + color + ";display:flex;align-items:center;justify-content:center;cursor:pointer;flex:none;outline-offset:2px;position:relative";
    } else {
      button.style.cssText = "width:40px;height:40px;margin:4px auto;padding:0;border:0;border-radius:12px;background:transparent;color:" + color + ";position:relative;display:flex;align-items:center;justify-content:center;cursor:pointer;flex:none;outline-offset:2px";
    }
  }

  // Use one scale for the whole group so the gap, artwork, and badges fit too.
  function fitRailButtons(stack, buttons, available, normalSize) {
    var present = buttons.filter(Boolean);
    if (!present.length || !isFinite(available)) return;
    available = Math.max(0.1, available);
    var natural = present.length * normalSize + (present.length - 1) * 6;
    var scale = Math.min(1, available / natural);
    var size = normalSize * scale;
    stack.style.maxHeight = "";
    stack.style.gap = (6 * scale) + "px";
    present.forEach(function (button) {
      button.style.boxSizing = "border-box";
      button.style.width = size + "px";
      button.style.height = size + "px";
      button.style.flex = "0 0 " + size + "px";
      button.style.fontSize = (24 * scale) + "px";
      button.style.outlineOffset = (2 * scale) + "px";
      var svg = button.querySelector && button.querySelector("svg");
      if (svg) { svg.style.width = (20 * scale) + "px"; svg.style.height = (20 * scale) + "px"; }
      var badge = button.querySelector && button.querySelector("span");
      if (badge) { badge.style.transformOrigin = "top right"; badge.style.transform = "scale(" + scale + ")"; }
    });
  }

  function openScheduled(event) {
    event.preventDefault();
    event.stopPropagation();
    if (open && page === "scheduled") closePanel();
    else showScheduledPage();
  }

  var railTooltipTarget = null;

  function hideRailTooltip(button) {
    if (railTooltipTarget !== button) return;
    var tooltip = document.getElementById("__whatrust_rail_tooltip");
    if (tooltip) tooltip.style.display = "none";
    button.removeAttribute("aria-describedby");
    railTooltipTarget = null;
  }

  function setupRailTooltip(button) {
    if (!button) return;
    button.removeAttribute("title");
    if (button.__wrTooltipReady) return;
    button.__wrTooltipReady = true;
    function showTooltip() {
      var rect = rectOf(button);
      if (!rect || !document.body) return;
      if (railTooltipTarget && railTooltipTarget !== button) hideRailTooltip(railTooltipTarget);
      var tooltip = document.getElementById("__whatrust_rail_tooltip");
      if (!tooltip) {
        tooltip = el("div");
        tooltip.id = "__whatrust_rail_tooltip";
        tooltip.setAttribute("role", "tooltip");
        tooltip.style.cssText = "position:fixed;z-index:100005;pointer-events:none;white-space:nowrap;padding:6px 9px;border-radius:6px;background:#000;color:#fff;font:12px system-ui;box-shadow:0 2px 8px #0003";
        document.body.appendChild(tooltip);
      }
      tooltip.textContent = attr(button, "aria-label");
      tooltip.style.display = "block";
      var width = tooltip.offsetWidth || 0;
      var height = tooltip.offsetHeight || 0;
      tooltip.style.left = Math.max(0, Math.min(rect.right + 8, (root.innerWidth || 0) - width - 8)) + "px";
      tooltip.style.top = Math.max(0, Math.min(rect.top + (rect.height - height) / 2, (root.innerHeight || 0) - height - 8)) + "px";
      button.setAttribute("aria-describedby", tooltip.id);
      railTooltipTarget = button;
    }
    function hideTooltip() { hideRailTooltip(button); }
    button.addEventListener("mouseenter", showTooltip);
    button.addEventListener("mouseleave", hideTooltip);
    button.addEventListener("focus", showTooltip);
    button.addEventListener("blur", hideTooltip);
  }

  function buildScheduleTab() {
    var button = el("button");
    button.type = "button";
    button.id = "__whatrust_todo_scheduled";
    button.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/></svg>';
    button.addEventListener("click", openScheduled);
    return button;
  }

  function syncScheduleAvailability() {
    var ready = typeof root.__wrMountScheduledPage === "function";
    if (ready === scheduleReady) return;
    scheduleReady = ready;
    schedule();
  }

  function ensureFallback() {
    if (fallback) return;
    fallback = el("button");
    fallback.type = "button";
    fallback.id = "__whatrust_todo_fallback";
    fallback.style.cssText = "position:fixed;left:12px;bottom:12px;z-index:100000;display:none;gap:6px;align-items:center;padding:8px 12px;border:0;border-radius:999px;background:#1daa61;color:#042;font:13px system-ui;cursor:pointer";
    fallbackLabel = el("span", L("Tarefas", "To-Do"));
    fallbackBadge = el("span");
    fallbackBadge.style.cssText = "min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:#fff;color:#042;font:10px/16px system-ui;text-align:center;display:none";
    fallback.append(fallbackLabel, fallbackBadge);
    fallback.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      togglePage("todo");
    });
    document.documentElement.appendChild(fallback);
    replyFallback = el("button");
    replyFallback.type = "button";
    replyFallback.id = "__whatrust_todo_reply_fallback";
    replyFallback.style.cssText = "position:fixed;left:12px;bottom:56px;z-index:100000;display:none;gap:6px;align-items:center;padding:8px 12px;border:0;border-radius:999px;background:#53bdeb;color:#042;font:13px system-ui;cursor:pointer";
    replyFallbackLabel = el("span", L("Respostas", "Replies"));
    replyFallbackBadge = el("span");
    replyFallbackBadge.style.cssText = "min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:#fff;color:#042;font:10px/16px system-ui;text-align:center;display:none";
    replyFallback.append(replyFallbackLabel, replyFallbackBadge);
    replyFallback.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      togglePage("replies");
    });
    document.documentElement.appendChild(replyFallback);
    scheduleFallback = el("button");
    scheduleFallback.type = "button";
    scheduleFallback.id = "__whatrust_todo_schedule_fallback";
    scheduleFallback.dataset.mode = "fallback";
    scheduleFallback.style.cssText = "position:fixed;left:12px;bottom:12px;z-index:100000;display:none;gap:6px;align-items:center;padding:8px 12px;border:0;border-radius:999px;background:#1daa61;color:#042;font:13px system-ui;cursor:pointer";
    scheduleFallback.addEventListener("click", openScheduled);
    document.documentElement.appendChild(scheduleFallback);
  }

  function paintCount(badges, info, dark, calm) {
    var text = info.count > 99 ? "99+" : info.count ? String(info.count) : "";
    badges.forEach(function (badge) {
      if (!badge) return;
      if (badge.textContent !== text) badge.textContent = text;
      badge.style.display = text ? "inline-block" : "none";
      badge.style.background = info.overdue ? "#d34545" : (calm || "#1daa61");
      badge.style.color = info.overdue ? "#fff" : "#042";
      badge.style.boxShadow = "0 0 0 2px " + themePalette(!!dark).badgeRing;
    });
    return text;
  }

  function paintRailButton(button, title, active, color) {
    if (!button) return;
    if (!button.__wrTooltipReady && button.title !== title) button.title = title;
    button.setAttribute("aria-label", title);
    button.setAttribute("aria-pressed", active ? "true" : "false");
    button.style.boxShadow = active ? "inset 0 0 0 2px " + (button.dataset.mode === "fallback" ? (color || "#1daa61") : tabColor(button, themeDark())) : "none";
    if (button.dataset.mode === "rail") {
      button.style.background = tabColor(button, themeDark()) + (active ? "33" : "22");
    }
  }

  function paintBadge() {
    if (!tabBadge && !fallbackBadge && !replyBadgeEl && !replyFallbackBadge) return;
    var dark = themeDark();
    var info = badgeFor(items, Date.now(), null);
    var text = paintCount([tabBadge, fallbackBadge], info, dark);
    var replies = replyBadge(items);
    var replyText = paintCount([replyBadgeEl, replyFallbackBadge], replies, dark, "#53bdeb");
    if (fallbackLabel && fallbackLabel.textContent !== L("Tarefas", "To-Do")) fallbackLabel.textContent = L("Tarefas", "To-Do");
    if (replyFallbackLabel && replyFallbackLabel.textContent !== L("Respostas", "Replies")) replyFallbackLabel.textContent = L("Respostas", "Replies");
    paintRailButton(tabButton, L("Lista de tarefas", "To-Do") + (text ? " (" + text + ")" : ""), open && page === "todo");
    paintRailButton(replyButton, L("Respostas", "Replies") + (replyText ? " (" + replyText + ")" : ""), open && page === "replies", "#53bdeb");
    var attention = root.__wrAttention;
    if (attention) {
      var count = paintCount([attentionBadge, attentionFallbackBadge], attention.badge(), dark, "#f0bd68");
      var label = attentionLabel() + (count ? " (" + count + ")" : "");
      paintRailButton(attentionButton, label, open && page === "attention", "#f0bd68");
      paintRailButton(attentionFallback, label, open && page === "attention", "#30230b");
      if (attentionFallback && attentionFallback.firstChild.textContent !== attentionLabel()) attentionFallback.firstChild.textContent = attentionLabel();
    }
    paintScheduleTab();
  }

  function paintScheduleTab() {
    var scheduleTitle = L("Mensagens agendadas", "Scheduled messages");
    var active = open && page === "scheduled";
    paintRailButton(scheduleButton, scheduleTitle, active);
    paintRailButton(scheduleFallback, scheduleTitle, active, "#042");
    if (scheduleFallback && scheduleFallback.textContent !== scheduleTitle) scheduleFallback.textContent = scheduleTitle;
  }

  function insertAfter(anchor, button) {
    if (!anchor || !anchor.parentNode) return;
    button.dataset.pin = "";
    if (anchor.nextElementSibling !== button) anchor.parentNode.insertBefore(button, anchor.nextSibling);
  }

  function flexColumn(el) {
    try {
      return String(getComputedStyle(el).flexDirection || "").indexOf("column") === 0;
    } catch (e) {
      return false;
    }
  }

  function dropOtherStacks(keep) {
    if (!document.querySelectorAll) return;
    var nodes = document.querySelectorAll("[data-wr-todo-stack]");
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i] !== keep && nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i]);
    }
  }

  function paintedRect(el) {
    var self = rectOf(el);
    if (!self || self.width < 8 || self.height < 8 || self.width > 96 || self.height > 96) return null;
    var top = self.top;
    var bottom = self.bottom;
    var left = self.left;
    var right = self.right;
    if (el && typeof el.querySelectorAll === "function") {
      var list = el.querySelectorAll("svg, img, canvas");
      for (var i = 0; i < list.length; i++) {
        var r = rectOf(list[i]);
        if (!r || r.width < 8 || r.height < 8 || r.width > 96 || r.height > 96) continue;
        if (r.top < self.top - 20 || r.bottom > self.bottom + 36) continue;
        if (r.left < self.left - 16 || r.right > self.right + 16) continue;
        if (r.top < top) top = r.top;
        if (r.bottom > bottom) bottom = r.bottom;
        if (r.left < left) left = r.left;
        if (r.right > right) right = r.right;
      }
    }
    return { top: top, bottom: bottom, left: left, right: right, width: right - left, height: bottom - top };
  }

  var railMeta = null;

  function ownMeta(node) {
    var label = (attr(node, "aria-label") + " " + attr(node, "title")).toLowerCase();
    if (/meta\s*ai|meta\s*ia|ia da meta|\bmuse\b/.test(label)) return true;
    var icon = (attr(node, "data-icon") + " " + attr(node, "data-testid")).toLowerCase();
    if (icon.indexOf("meta") !== -1) return true;
    if (tagIs(node, "button") || attr(node, "role") === "button") {
      var text = (node.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (text.length > 0 && text.length < 40 && /meta\s*ai|meta\s*ia|ia da meta/.test(text)) return true;
    }
    return false;
  }

  // The flower paints past the control, so include that art. Skip icons that
  // belong to our own stack when Meta AI's node is the parent.
  function metaVisual(node, ignore) {
    if (!node || node === ignore || (ignore && ignore.contains && ignore.contains(node))) return null;
    var self = rectOf(node);
    var top = 1e15;
    var bottom = -1e15;
    var left = 1e15;
    var right = -1e15;
    var have = false;
    var holdsUs = ignore && node.contains && node.contains(ignore);
    if (!holdsUs && self && self.width >= 8 && self.height >= 8 && self.width <= 96 && self.height <= 120) {
      top = self.top;
      bottom = self.bottom;
      left = self.left;
      right = self.right;
      have = true;
    }
    var list = node.querySelectorAll ? node.querySelectorAll("svg, img, canvas") : [];
    for (var i = 0; i < list.length; i++) {
      if (ignore && ignore.contains && ignore.contains(list[i])) continue;
      var art = rectOf(list[i]);
      if (!art || art.width < 8 || art.height < 8 || art.width > 96 || art.height > 96) continue;
      if (have && (art.top < top - 32 || art.bottom > bottom + 64 || art.left < left - 24 || art.right > right + 24)) continue;
      if (art.top < top) top = art.top;
      if (art.bottom > bottom) bottom = art.bottom;
      if (art.left < left) left = art.left;
      if (art.right > right) right = art.right;
      have = true;
    }
    if (!have || !(right > left) || !(bottom > top)) return null;
    if (right - left > 120 || bottom - top > 160) return null;
    return { top: top, bottom: bottom + 4, left: left, right: right };
  }

  function railColumn(switcher) {
    var node = switcher && switcher.parentElement;
    for (var i = 0; node && i < 10; i++) {
      var rect = rectOf(node);
      if (rect && rect.width >= 40 && rect.width <= 120 && rect.height >= 200 && rect.width * 3 <= rect.height) return node;
      node = node.parentElement;
    }
    return findRail(document) || (switcher && switcher.closest && switcher.closest("header, nav")) || (switcher && switcher.parentElement);
  }

  function metaClearance(stack, switcher) {
    railMeta = null;
    var switchRect = rectOf(switcher);
    if (!switchRect || switchRect.height < 8) return 0;
    var margin = stack && stack.style ? parseFloat(stack.style.marginTop) || 0 : 0;
    var stackRect = rectOf(stack);
    var height = stackRect && stackRect.height > switchRect.height ? stackRect.height : switchRect.height;
    var scope = findRail(document) || railColumn(switcher);
    var rects = [];
    if (scope) {
      walk(scope, function (node) {
        if (!node || node === stack || node === switcher) return;
        if (stack && stack.contains && stack.contains(node)) return;
        if (attr(node, "id").indexOf("__whatrust") === 0) return;
        if (ownMeta(node)) {
          var visual = metaVisual(node, stack) || paintedRect(node) || rectOf(node);
          if (visual) rects.push({ top: visual.top, bottom: visual.bottom, left: visual.left, right: visual.right, meta: true });
          return;
        }
        if (!(tagIs(node, "button") || attr(node, "role") === "button")) return;
        var box = paintedRect(node);
        if (!box) return;
        rects.push({ top: box.top, bottom: box.bottom, left: box.left, right: box.right, meta: false });
      });
    }
    var picked = pickClearance(switchRect, height, margin, rects);
    railMeta = picked.meta;
    return picked.shift;
  }

  function coversMeta(rect) {
    if (!railMeta || !rect || rect.width < 8 || rect.height < 8) return false;
    var left = Math.max(rect.left, railMeta.left);
    var right = Math.min(rect.right, railMeta.right);
    return right - left > 12 && rect.top < railMeta.bottom - 4 && rect.bottom > railMeta.top + 4;
  }

  // Drop a fixed whatRust layer that sits on the rail flower. The rail stack
  // itself moves with margin; this is the notification card and the other overlays.
  function nudgeOffMeta(el) {
    if (!el || !el.style || el.style.display === "none") return;
    var rect = rectOf(el);
    if (!coversMeta(rect)) return;
    var next = Math.ceil(railMeta.bottom + 20);
    if (rect.top >= next - 1) return;
    el.style.top = next + "px";
    el.style.bottom = "auto";
  }

  function nudgeRailOverlays() {
    var rootNode = document.documentElement;
    if (rootNode && rootNode.style) {
      if (railMeta) rootNode.style.setProperty("--wr-meta-bottom", Math.ceil(railMeta.bottom + 20) + "px");
      else rootNode.style.removeProperty("--wr-meta-bottom");
    }
    nudgeOffMeta(alarmHost);
    nudgeOffMeta(toastHost);
    nudgeOffMeta(captureHost);
    nudgeOffMeta(host);
    nudgeOffMeta(fallback);
    nudgeOffMeta(replyFallback);
    nudgeOffMeta(attentionFallback);
    nudgeOffMeta(scheduleFallback);
    if (!document.querySelectorAll) return;
    var notes = document.querySelectorAll("[data-whatrust='downloads']");
    for (var i = 0; i < notes.length; i++) nudgeOffMeta(notes[i]);
  }

  // One rail cell. The nav is a wrapping row of narrow icons, so a second
  // 36px circle would sit beside the switcher and spill into the chat list.
  // A full-width column keeps the checklist underneath it.
  function stackUnder(buttons, switcher) {
    var parent = switcher.parentNode;
    if (!parent) return;
    var stacked = attr(parent, "data-wr-todo-stack") === "1";
    var box = stacked ? parent.parentNode : parent;
    var stack = stacked ? parent : null;
    if (!stack) {
      stack = document.createElement("span");
      stack.setAttribute("data-wr-todo-stack", "1");
      parent.insertBefore(stack, switcher);
      stack.appendChild(switcher);
    }
    switcher.style.margin = "0";
    setupRailTooltip(switcher);
    var cursor = switcher;
    for (var i = 0; i < buttons.length; i++) {
      var button = buttons[i];
      if (!button) continue;
      button.dataset.pin = "";
      button.style.position = "relative";
      button.style.zIndex = "";
      button.style.margin = "0";
      button.style.display = "flex";
      button.style.alignSelf = "center";
      if (cursor.nextElementSibling !== button) cursor.parentNode.insertBefore(button, cursor.nextSibling);
      cursor = button;
    }
    var column = flexColumn(box);
    stack.style.cssText = "display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:6px;box-sizing:border-box;width:100%;max-width:100%;align-self:center;position:relative;z-index:2;margin:0;flex:" + (column ? "0 0 auto" : "0 0 100%");
    fitRailButtons(stack, [switcher].concat(buttons), 10000, 36);
    switcher.style.color = themeDark() ? "#ee9fac" : "#a04e61";
    switcher.style.borderColor = switcher.style.color;
    switcher.style.backgroundColor = themeDark() ? "#ee9fac22" : "#a04e6122";
    var shift = metaClearance(stack, switcher);
    var rail = findRail(document) || railColumn(switcher);
    var stackBox = rectOf(stack);
    var railBox = rectOf(rail);
    if (rail && stackBox && railBox) {
      var naturalTop = stackBox.top;
      var railTop = Math.max(0, railBox.top);
      var railBottom = Math.min(railBox.bottom, root.innerHeight || railBox.bottom);
      var obstacles = [];
      var mediaTop = null;
      collectButtons(rail).forEach(function (nativeButton) {
        if (stack.contains(nativeButton)) return;
        var art = nativeArt(nativeButton, stack);
        if (!art || !hOverlap(art, stackBox, 8)) return;
        obstacles.push(art);
        if (/^(media|mídia|mídias|media gallery|galeria de mídias?)$/.test(buttonLabel(nativeButton))) mediaTop = art.top;
      });
      obstacles.sort(function (a, b) { return a.top - b.top; });
      var slots = [];
      var cursorTop = railTop;
      obstacles.forEach(function (art) {
        var end = Math.min(railBottom, art.top - 8);
        if (end > cursorTop) slots.push({ top: cursorTop, bottom: end });
        cursorTop = Math.max(cursorTop, art.bottom + 8);
      });
      if (cursorTop < railBottom) slots.push({ top: cursorTop, bottom: railBottom });
      // The native gallery is anchored near the bottom of the rail. Fit the
      // group in the slot immediately above it, even if Muse has a custom name.
      var slot = mediaTop == null ? null : slots.find(function (item) {
        return Math.abs(item.bottom - (mediaTop - 8)) < 1;
      });
      if (!slot) {
        var preferredTop = railMeta ? Math.max(naturalTop, railMeta.bottom + 20) : naturalTop;
        slot = slots.find(function (item) { return item.top <= preferredTop && item.bottom > preferredTop; });
        if (!slot) slot = slots.find(function (item) { return item.top >= preferredTop; });
      }
      if (!slot && slots.length) slot = slots.reduce(function (best, item) {
        return item.bottom - item.top > best.bottom - best.top ? item : best;
      });
      if (slot) {
        var available = slot.bottom - slot.top;
        var count = buttons.filter(Boolean).length + 1;
        var groupHeight = Math.min(available, count * 36 + (count - 1) * 6);
        var top = slot.top + (available - groupHeight) / 2;
        fitRailButtons(stack, [switcher].concat(buttons), available, 36);
        // Relative positioning leaves the parent's flex layout unchanged. Read
        // the natural position again after resizing before centering the group.
        var resizedBox = rectOf(stack);
        if (resizedBox) stack.style.top = (top - resizedBox.top) + "px";
      } else {
        stack.style.marginTop = shift ? shift + "px" : "";
        guardRailOverlap(rail, stack);
      }
    } else {
      stack.style.marginTop = shift ? shift + "px" : "";
      guardRailOverlap(rail, stack);
    }
    dropOtherStacks(stack);
  }

  function mountNativeRail(choice, buttons) {
    var rail = choice.rail;
    var anchor = choice.el;
    // Some native controls have a private wrapper for their positioning or
    // animation. Insert after that wrapper and leave its children in place.
    while (anchor.parentElement && anchor.parentElement !== rail
        && collectButtons(anchor.parentElement).length === 1) {
      anchor = anchor.parentElement;
    }
    var stack = buttons[0].parentNode;
    if (attr(stack, "data-wr-todo-stack") !== "native") {
      stack = el("div");
      stack.setAttribute("data-wr-todo-stack", "native");
      stack.setAttribute("role", "group");
    }
    stack.setAttribute("aria-label", L("Atalhos do whatRust", "whatRust shortcuts"));
    var direction = flexColumn(anchor.parentNode) ? "column" : "row";
    if (stack.dataset.direction !== direction) {
      stack.dataset.direction = direction;
      stack.style.cssText = "display:flex;flex-direction:column;align-items:center;gap:6px;box-sizing:border-box;"
        + "width:100%;min-height:0;padding:0;overflow:visible;"
        + "flex:" + (direction === "column" ? "0 1 auto" : "0 0 100%");
    }
    if (anchor.nextElementSibling !== stack) anchor.parentNode.insertBefore(stack, anchor.nextSibling);
    var index = 0;
    for (var i = 0; i < buttons.length; i++) {
      var button = buttons[i];
      if (!button) continue;
      button.style.margin = "0";
      if (stack.children[index] !== button) stack.insertBefore(button, stack.children[index] || null);
      index++;
    }
    dropOtherStacks(stack);

    stack.style.marginTop = "0px";
    stack.style.top = "0px";
    stack.style.position = "relative";
    fitRailButtons(stack, buttons, 10000, 40);
    var box = rectOf(stack);
    var railBox = rectOf(rail);
    railMeta = null;
    if (!box || !railBox) return;
    var top = box.top;
    var bottom = Math.min(railBox.bottom, root.innerHeight || railBox.bottom);
    var afterAnchor = false;
    collectButtons(rail).forEach(function (nativeButton) {
      var hasArtwork = isMetaButton(nativeButton);
      var art = hasArtwork ? nativeArt(nativeButton, stack) : paintedRect(nativeButton);
      if (art && alignedTo(art, box, 36)) {
        if (hasArtwork) railMeta = art;
        if (afterAnchor) bottom = Math.min(bottom, art.top);
        else top = Math.max(top, art.bottom + 8);
      }
      if (nativeButton === choice.el) afterAnchor = true;
    });
    var available = Math.max(0, bottom - top - 8);
    var count = buttons.filter(Boolean).length;
    var groupHeight = Math.min(available, count * 40 + Math.max(0, count - 1) * 6);
    var centeredTop = top + (available - groupHeight) / 2;
    stack.style.maxHeight = "";
    fitRailButtons(stack, buttons, available, 40);
    var resizedBox = rectOf(stack);
    if (resizedBox) stack.style.top = (centeredTop - resizedBox.top) + "px";
  }

  function mountRail() {
    railStale = true;
    ensureFallback();
    var attentionReady = !!root.__wrAttention;
    if (attentionReady && !attentionFallback) {
      attentionFallback = buildAttentionTab(true);
      document.documentElement.appendChild(attentionFallback);
    }
    scheduleReady = typeof root.__wrMountScheduledPage === "function";
    if (!scheduleReady && open && page === "scheduled") closePanel();
    if (!scheduleReady && scheduleButton && scheduleButton.parentNode) {
      hideRailTooltip(scheduleButton);
      scheduleButton.parentNode.removeChild(scheduleButton);
    }
    if (!scheduleReady) scheduleFallback.style.display = "none";
    var choice = chooseAnchor(document);
    if (!choice || choice.mode !== "switcher") {
      switcherWait += 1;
      if (switcherWait < 10) {
        clearTimeout(switcherTimer);
        switcherTimer = setTimeout(mountRail, 200);
        return;
      }
    } else switcherWait = 0;
    if (!choice) {
      railMeta = null;
      if (tabButton && tabButton.parentNode) tabButton.parentNode.removeChild(tabButton);
      if (replyButton && replyButton.parentNode) replyButton.parentNode.removeChild(replyButton);
      if (attentionButton && attentionButton.parentNode) attentionButton.parentNode.removeChild(attentionButton);
      if (scheduleButton && scheduleButton.parentNode) scheduleButton.parentNode.removeChild(scheduleButton);
      fallback.style.display = "inline-flex";
      fallback.style.bottom = scheduleReady ? "100px" : "12px";
      if (replyFallback) replyFallback.style.display = "inline-flex";
      if (attentionFallback) {
        attentionFallback.style.bottom = scheduleReady ? "144px" : "100px";
        attentionFallback.style.display = attentionReady ? "inline-flex" : "none";
      }
      scheduleFallback.style.display = scheduleReady ? "inline-flex" : "none";
      paintBadge();
      if (!railWarned) {
        railWarned = true;
        crumb("todo: nav-rail fallback");
      }
      return;
    }
    railStale = false;
    railWarned = false;
    fallback.style.display = "none";
    if (replyFallback) replyFallback.style.display = "none";
    if (attentionFallback) attentionFallback.style.display = "none";
    scheduleFallback.style.display = "none";
    if (!tabButton || !tabButton.isConnected) tabButton = buildTab();
    if (!replyButton || !replyButton.isConnected) replyButton = buildReplyTab();
    styleTab(tabButton, choice.mode);
    styleTab(replyButton, choice.mode);
    if (attentionReady) {
      if (!attentionButton || !attentionButton.isConnected) attentionButton = buildAttentionTab(false);
      styleTab(attentionButton, choice.mode);
    }
    if (scheduleReady) {
      if (!scheduleButton || !scheduleButton.isConnected) scheduleButton = buildScheduleTab();
      styleTab(scheduleButton, choice.mode);
    }
    var buttons = [tabButton, replyButton, attentionReady ? attentionButton : null, scheduleReady ? scheduleButton : null];
    if (choice.mode === "rail") mountNativeRail(choice, buttons);
    else if (choice.el.id === "__whatrust_accounts") stackUnder(buttons, choice.el);
    else {
      insertAfter(choice.el, tabButton);
      insertAfter(tabButton, replyButton);
      if (attentionReady) insertAfter(replyButton, attentionButton);
      if (scheduleReady) insertAfter(attentionReady ? attentionButton : replyButton, scheduleButton);
    }
    nudgeRailOverlays();
    paintBadge();
  }

  function buildPanel() {
    if (host) return;
    host = document.createElement("div");
    host.id = "__whatrust_todo";
    host.style.cssText = "position:fixed;z-index:100000;display:none;box-sizing:border-box";
    shadow = host.attachShadow({ mode: "open" });
    var style = el("style");
    style.textContent = PANEL_CSS;
    todoWrap = el("div");
    todoWrap.className = "wrap";
    scheduleSlot = el("div");
    scheduleSlot.className = "schedule-slot";
    scheduleSlot.hidden = true;
    var header = el("header");
    header.className = "top";
    var title = el("h1", L("Lista de tarefas", "To-Do"));
    title.dataset.role = "title";
    countEl = el("span", "");
    countEl.className = "count";
    var spacer = el("span");
    spacer.className = "spacer";
    var searchBtn = iconButton(ICON_SEARCH, L("Buscar", "Search"));
    searchBtn.dataset.role = "search";
    searchBtn.addEventListener("click", function () {
      searchOpen = !searchOpen;
      if (!searchOpen) {
        query = "";
        if (searchEl) searchEl.value = "";
      }
      renderChrome();
      renderList();
      if (searchOpen && searchEl) searchEl.focus();
    });
    var close = iconButton(ICON_CLOSE, L("Fechar", "Close"));
    close.dataset.role = "close";
    close.addEventListener("click", closePanel);
    header.append(title, countEl, spacer, searchBtn, close);
    searchEl = el("input");
    searchEl.className = "search";
    searchEl.type = "search";
    searchEl.placeholder = L("Buscar", "Search");
    searchEl.addEventListener("input", function () {
      query = searchEl.value;
      renderList();
    });
    var form = el("form");
    form.className = "quick";
    quickEl = el("input");
    quickEl.type = "text";
    quickEl.placeholder = L("Adicionar uma tarefa…", "Add a task…");
    quickEl.setAttribute("aria-label", quickEl.placeholder);
    var add = el("button", L("Adicionar", "Add"));
    add.type = "submit";
    add.dataset.role = "add";
    form.append(quickEl, add);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      if (page === "replies") return;
      var text = quickEl.value.trim();
      if (!text) return;
      invoke("todo_add", {
        draft: { title: text, note: "", priority: "normal", repeat: "none" },
        tz_offset_minutes: tzOffset(),
      }).then(function (snapshot) {
        quickEl.value = "";
        filterMode = "open";
        applyState(snapshot);
        renderList();
      }).catch(function () {
        showToast(L("Não foi possível adicionar.", "Could not add that task."));
      });
    });
    var tabs = el("div");
    tabs.className = "tabs";
    tabs.setAttribute("role", "tablist");
    [
      ["open", L("Abertas", "Open")],
      ["today", L("Hoje", "Today")],
      ["upcoming", L("Em breve", "Upcoming")],
      ["done", L("Concluídas", "Done")],
    ].forEach(function (entry) {
      var button = el("button", entry[1]);
      button.type = "button";
      button.dataset.mode = entry[0];
      button.setAttribute("role", "tab");
      button.addEventListener("click", function () {
        filterMode = entry[0];
        renderList();
      });
      tabs.appendChild(button);
    });
    clearBtn = el("button", L("Limpar concluídas", "Clear completed"));
    clearBtn.type = "button";
    clearBtn.className = "clear";
    clearBtn.addEventListener("click", function () {
      invoke("todo_clear_done", page === "replies" ? { kind: "waiting" } : {}).then(applyState).catch(saveFailed);
    });
    tabs.appendChild(clearBtn);
    listEl = el("div");
    listEl.className = "list";
    todoWrap.append(header, searchEl, form, tabs, listEl);
    shadow.append(style, todoWrap, scheduleSlot);
    host.addEventListener("keydown", function (event) {
      event.stopPropagation();
    });
    document.documentElement.appendChild(host);
  }

  function renderChrome() {
    if (!shadow) return;
    applyTheme();
    var title = shadow.querySelector("[data-role=title]");
    if (title) title.textContent = page === "replies" ? L("Respostas", "Replies") : L("Lista de tarefas", "To-Do");
    var quick = shadow.querySelector(".quick");
    if (quick) quick.classList.toggle("hide", page === "replies");
    var searchBtn = shadow.querySelector("[data-role=search]");
    if (searchBtn) {
      var searchLabel = L("Buscar", "Search");
      searchBtn.title = searchLabel;
      searchBtn.setAttribute("aria-label", searchLabel);
      searchBtn.setAttribute("aria-pressed", searchOpen ? "true" : "false");
    }
    var close = shadow.querySelector("[data-role=close]");
    if (close) {
      close.title = L("Fechar", "Close");
      close.setAttribute("aria-label", close.title);
    }
    var add = shadow.querySelector("[data-role=add]");
    if (add) add.textContent = L("Adicionar", "Add");
    if (quickEl) {
      quickEl.placeholder = L("Adicionar uma tarefa…", "Add a task…");
      quickEl.setAttribute("aria-label", quickEl.placeholder);
    }
    if (searchEl) {
      searchEl.placeholder = L("Buscar", "Search");
      searchEl.classList.toggle("show", searchOpen);
    }
    var openCount = 0;
    for (var i = 0; i < items.length; i++) {
      var counted = items[i];
      if (!counted || counted.done) continue;
      if (page === "replies" ? isWatch(counted) : isTask(counted)) openCount += 1;
    }
    if (countEl) countEl.textContent = openCount ? String(openCount) : "";
    syncTabs();
    if (clearBtn) {
      clearBtn.textContent = page === "replies" ? L("Limpar resolvidas", "Clear cleared") : L("Limpar concluídas", "Clear completed");
      clearBtn.classList.toggle("show", page === "replies" ? filterMode === "cleared" : filterMode === "done");
    }
  }

  function syncTabs() {
    var tabs = shadow.querySelector(".tabs");
    if (!tabs || !clearBtn) return;
    var modes = page === "replies"
      ? [["open", L("Abertas", "Open")], ["cleared", L("Resolvidas", "Cleared")]]
      : [["open", L("Abertas", "Open")], ["today", L("Hoje", "Today")], ["upcoming", L("Em breve", "Upcoming")], ["done", L("Concluídas", "Done")]];
    var buttons = [];
    var node = tabs.firstChild;
    while (node) {
      if (node.getAttribute && node.getAttribute("data-mode")) buttons.push(node);
      node = node.nextSibling;
    }
    var same = buttons.length === modes.length;
    for (var i = 0; same && i < modes.length; i++) {
      if (buttons[i].dataset.mode !== modes[i][0]) same = false;
    }
    if (!same) {
      buttons.forEach(function (button) {
        if (button.parentNode) button.parentNode.removeChild(button);
      });
      modes.forEach(function (entry) {
        var button = el("button", entry[1]);
        button.type = "button";
        button.dataset.mode = entry[0];
        button.setAttribute("role", "tab");
        button.addEventListener("click", function () {
          filterMode = entry[0];
          renderList();
        });
        tabs.insertBefore(button, clearBtn);
      });
    }
    var current = tabs.querySelectorAll("button[data-mode]");
    for (var n = 0; n < current.length; n++) {
      var mode = current[n].dataset.mode;
      var label = "";
      for (var m = 0; m < modes.length; m++) if (modes[m][0] === mode) label = modes[m][1];
      current[n].textContent = label;
      current[n].setAttribute("aria-selected", String(mode === filterMode));
    }
  }

  function columnRect() {
    var side = document.getElementById("side");
    var sideRect = side && rectOf(side);
    if (sideRect && sideRect.width >= 80) return sideRect;
    var pane = document.getElementById("pane-side");
    var rect = pane && rectOf(pane);
    if (!rect) return null;
    var box = { left: rect.left, top: rect.top, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom };
    var node = pane.parentElement;
    for (var i = 0; node && i < 5; i++) {
      var up = rectOf(node);
      if (!up) break;
      var widthOk = up.width >= rect.width - 4 && up.width <= rect.width + 120;
      var bottomOk = Math.abs(up.bottom - rect.bottom) <= 12;
      if (!widthOk || !bottomOk) break;
      if (up.left <= rect.left + 2 && up.top < box.top) {
        box.top = up.top;
        box.height = up.bottom - up.top;
        box.bottom = up.bottom;
      }
      node = node.parentElement;
    }
    return box;
  }

  function placePanel() {
    if (!host) return;
    var rect = columnRect();
    if (!rect || rect.width < 80) {
      host.style.left = "64px";
      host.style.top = "0px";
      host.style.width = "min(380px, calc(100vw - 64px))";
      host.style.height = "100vh";
      return;
    }
    var top = Math.max(0, rect.top);
    var limit = rect.top + rect.height;
    var switcher = document.getElementById("__whatrust_accounts");
    var header = switcher && switcher.closest ? switcher.closest("header") : null;
    var hr = header && rectOf(header);
    if (hr && hr.bottom > top + 8 && hr.bottom < limit - 80 && hr.left < rect.left + rect.width && hr.right > rect.left) {
      top = hr.bottom;
    }
    if (railMeta && rect.left < railMeta.right - 12 && rect.left + rect.width > railMeta.left + 12) {
      var cleared = Math.ceil(railMeta.bottom + 20);
      if (top < cleared && cleared < limit - 120) top = cleared;
    }
    host.style.left = Math.max(0, rect.left) + "px";
    host.style.top = top + "px";
    host.style.width = rect.width + "px";
    host.style.height = Math.max(120, limit - top) + "px";
  }

  function togglePage(next) {
    if (open && page === next) closePanel();
    else showPage(next, "");
  }

  function showPage(next, id, scheduleOptions) {
    unmountScheduledPage();
    var switching = page !== next;
    page = next;
    if (switching) {
      filterMode = "open";
      query = "";
      searchOpen = false;
      if (searchEl) searchEl.value = "";
      expandedId = "";
    }
    stopMenuWatch();
    buildPanel();
    todoWrap.hidden = page === "scheduled" || page === "attention";
    scheduleSlot.hidden = !todoWrap.hidden;
    open = true;
    host.style.display = "block";
    applyTheme();
    placePanel();
    if (page === "scheduled") {
      hideCapture();
      scheduleCleanup = root.__wrMountScheduledPage(scheduleSlot, scheduleOptions, closePanel);
      return;
    }
    if (page === "attention") {
      hideCapture();
      scheduleCleanup = root.__wrAttention.mount(scheduleSlot, {
        close: closePanel,
        openMessage: openAttentionMessage,
        openChat: openAttentionChat,
        openDestination: function (id, kind) {
          refresh().then(function () {
            if (kind === "task") openPanel(id);
            else openReplies(id);
          });
        },
        activeChat: function () { return { id: openChatId(), name: activeChatName() }; },
        toast: showToast,
      });
      paintBadge();
      return;
    }
    if (id) {
      var item = items.filter(function (entry) { return entry.id === id; })[0];
      if (page === "replies") filterMode = item && item.done ? "cleared" : "open";
      else filterMode = item && item.done ? "done" : "open";
      query = "";
      searchOpen = false;
      if (searchEl) searchEl.value = "";
      expandedId = id;
    }
    renderChrome();
    renderList();
    paintBadge();
    hideCapture();
    if (id && shadow) {
      var node = shadow.querySelector('[data-todo-id="' + cssEscape(id) + '"]');
      if (node && node.scrollIntoView) node.scrollIntoView({ block: "nearest" });
    }
  }

  function openPanel(id) {
    showPage("todo", id || "");
  }

  function openReplies(id) {
    showPage("replies", id || "");
  }

  function showScheduledPage(options) {
    if (root.__whatrustLocked || typeof root.__wrMountScheduledPage !== "function") return false;
    showPage("scheduled", "", options || { chatOnly: false, chat: null, missedOnly: false });
    return true;
  }

  function unmountScheduledPage() {
    var cleanup = scheduleCleanup;
    scheduleCleanup = null;
    if (typeof cleanup === "function") cleanup();
  }

  function closePanel() {
    open = false;
    if (host) host.style.display = "none";
    if (scheduleSlot) scheduleSlot.hidden = true;
    unmountScheduledPage();
    paintBadge();
  }

  function priorityLabel(priority) {
    if (priority === "high") return L("Alta", "High");
    if (priority === "low") return L("Baixa", "Low");
    return L("Normal", "Normal");
  }

  function nextPriority(priority) {
    if (priority === "low") return "normal";
    if (priority === "normal") return "high";
    return "low";
  }

  function pad(n) {
    return (n < 10 ? "0" : "") + n;
  }

  function toLocalInput(ms) {
    if (!ms) return "";
    var date = new Date(ms);
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + "T" + pad(date.getHours()) + ":" + pad(date.getMinutes());
  }

  function toDateInput(ms) {
    if (!ms) return "";
    var date = new Date(ms);
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
  }

  function fromDateInput(value) {
    if (!value) return null;
    var parts = value.split("-");
    if (parts.length < 3) return null;
    return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0, 0).getTime();
  }

  function evening() {
    var date = new Date();
    date.setHours(18, 0, 0, 0);
    if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
    return date.getTime();
  }

  function tomorrowMorning() {
    var date = new Date();
    date.setDate(date.getDate() + 1);
    date.setHours(9, 0, 0, 0);
    return date.getTime();
  }

  function remindPresets() {
    return [
      [L("10 min", "10 min"), function () { return Date.now() + 10 * 60000; }],
      [L("1 h", "1 h"), function () { return Date.now() + 60 * 60000; }],
      [L("Noite", "Evening"), evening],
      [L("Amanhã 9h", "Tomorrow 9am"), tomorrowMorning],
    ];
  }

  function patch(id, fields) {
    var body = { id: id };
    Object.keys(fields).forEach(function (key) { body[key] = fields[key]; });
    return invoke("todo_update", { patch: body }).then(applyState);
  }

  function queuePatch(id, fields) {
    var key = id + Object.keys(fields).join(",");
    clearTimeout(saveTimers[key]);
    saveTimers[key] = setTimeout(function () {
      patch(id, fields).catch(saveFailed);
    }, 400);
  }

  function sectionLabel(id) {
    if (id === "overdue") return L("Atrasadas", "Overdue");
    if (id === "today") return L("Hoje", "Today");
    if (id === "upcoming") return L("Em breve", "Upcoming");
    if (id === "waiting") return L("Esperando resposta", "Waiting on them");
    if (id === "owe") return L("Devo uma resposta", "You owe a reply");
    return L("Sem data", "No date");
  }

  function chipText(item) {
    var when = dueWhen(item, Date.now());
    if (!when) return "";
    var bounds = dayBounds(Date.now(), null);
    if (when < bounds.start) return L("Atrasada", "Overdue");
    if (when < bounds.end) return L("Hoje", "Today");
    try {
      return new Date(when).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    } catch (e) {
      return toDateInput(when);
    }
  }

  function snippetLeft(item) {
    var msg = item.message;
    if (!msg || !msg.snippet) return "";
    var text = String(msg.snippet).trim();
    var title = String(item.title || "").trim();
    if (!text || text === title) return "";
    if (title && text.indexOf(title) === 0) return text.slice(title.length).replace(/^[\s:.-]+/, "").trim();
    return text;
  }

  function emptyCopy(mode, searching) {
    if (searching) return { title: L("Nenhum resultado.", "No matches."), hint: "" };
    if (page === "replies") {
      if (mode === "cleared") return { title: L("Nada resolvido.", "Nothing cleared."), hint: "" };
      return {
        title: L("Nada em aberto.", "Nothing waiting."),
        hint: L("Clique com o botão direito em uma mensagem e escolha Esperando resposta ou Devo uma resposta.", "Right-click a message and choose Waiting on them or I owe a reply."),
      };
    }
    if (mode === "today") return { title: L("Nada para hoje.", "Nothing due today."), hint: "" };
    if (mode === "upcoming") return { title: L("Nada agendado.", "Nothing scheduled."), hint: "" };
    if (mode === "done") return { title: L("Nenhuma tarefa concluída.", "No completed tasks."), hint: "" };
    return {
      title: L("Nada para fazer.", "Nothing to do."),
      hint: L("Clique com o botão direito em uma mensagem e escolha Adicionar à lista de tarefas.", "Right-click a message and choose Add to To-Do."),
    };
  }

  function appendEmpty(copy) {
    var empty = el("p");
    empty.className = "empty";
    empty.appendChild(document.createTextNode(copy.title));
    if (copy.hint) {
      var hint = el("span", copy.hint);
      hint.className = "hint";
      empty.appendChild(hint);
    }
    listEl.appendChild(empty);
  }

  function renderList() {
    if (!listEl || page === "scheduled" || page === "attention") return;
    renderChrome();
    if (storageCorrupt) {
      listEl.replaceChildren();
      appendEmpty({
        title: L("Não foi possível ler as tarefas salvas.", "Could not read saved to-do data."),
        hint: L("Os arquivos foram preservados; edições estarão indisponíveis até corrigir os dados.", "The files were preserved; changes are unavailable until the data is repaired.")
      });
      return;
    }
    if (page === "replies") {
      renderReplyList();
      return;
    }
    var shown = filterItems(items, filterMode, query, Date.now(), null);
    if (filterMode === "done") {
      shown = shown.slice().sort(function (a, b) {
        return (b.completed_at || b.created_at || 0) - (a.completed_at || a.created_at || 0);
      });
    } else shown = sortItems(shown);
    listEl.replaceChildren();
    if (!shown.length) {
      appendEmpty(emptyCopy(filterMode, !!String(query || "").trim()));
      return;
    }
    if (filterMode === "open" && !String(query || "").trim()) {
      groupItems(shown, Date.now(), null).forEach(function (group) {
        var heading = el("h2", sectionLabel(group.id));
        if (group.id === "overdue") heading.className = "late";
        listEl.appendChild(heading);
        group.items.forEach(function (item) { listEl.appendChild(renderCard(item)); });
      });
      return;
    }
    shown.forEach(function (item) { listEl.appendChild(renderCard(item)); });
  }

  function renderReplyList() {
    var shown = filterWatches(items, filterMode, query);
    if (filterMode === "cleared") {
      shown = shown.slice().sort(function (a, b) {
        return (b.completed_at || b.created_at || 0) - (a.completed_at || a.created_at || 0);
      });
    }
    listEl.replaceChildren();
    if (!shown.length) {
      appendEmpty(emptyCopy(filterMode, !!String(query || "").trim()));
      return;
    }
    if (filterMode === "open" && !String(query || "").trim()) {
      groupWatches(shown).forEach(function (group) {
        listEl.appendChild(el("h2", sectionLabel(group.id)));
        group.items.forEach(function (item) { listEl.appendChild(renderWatchCard(item)); });
      });
      return;
    }
    shown.forEach(function (item) { listEl.appendChild(renderWatchCard(item)); });
  }

  function inTwoDays() {
    var date = new Date();
    date.setDate(date.getDate() + 2);
    date.setHours(9, 0, 0, 0);
    return date.getTime();
  }

  function replyPresets() {
    return [
      [L("1 h", "1 h"), function () { return Date.now() + 60 * 60000; }],
      [L("Noite", "Evening"), evening],
      [L("Amanhã 9h", "Tomorrow 9am"), tomorrowMorning],
      [L("Em 2 dias", "In 2 days"), inTwoDays],
    ];
  }

  function remindChip(item) {
    var now = Date.now();
    var when = item.snooze_until && item.snooze_until > now ? item.snooze_until : (item.remind_at || 0);
    if (!when) return "";
    if (item.fired && when <= now) return L("Agora", "Now");
    var bounds = dayBounds(now, null);
    if (when < bounds.start) return L("Atrasado", "Late");
    try {
      if (when < bounds.end) return new Date(when).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
      return new Date(when).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    } catch (e) {
      return "";
    }
  }

  function watchQuote(item) {
    var msg = item.message || {};
    var chat = String(msg.chat_name || "").trim();
    var text = String(msg.snippet || item.title || "").trim();
    if (!text || text === chat) return "";
    return text;
  }

  function watchDoneLabel(item, done) {
    if (done) return L("Reabrir", "Reopen");
    if (item.kind === "owe") return L("Já respondi", "I replied");
    return L("Eles responderam", "They replied");
  }

  function renderWatchCard(item) {
    var card = el("article");
    card.dataset.todoId = item.id;
    card.className = "watch" + (item.done ? " done" : "") + (item.id === expandedId ? " open" : "");
    var head = el("div");
    head.className = "head";
    var check = el("button", item.done ? "✓" : "");
    check.type = "button";
    check.className = "check";
    check.title = watchDoneLabel(item, item.done);
    check.setAttribute("aria-label", check.title);
    check.addEventListener("click", function () {
      var was = !!item.done;
      invoke("todo_toggle_done", { id: item.id, done: !was }).then(function (snapshot) {
        applyState(snapshot);
        showToast(was ? L("Reaberta.", "Reopened.") : watchDoneLabel(item, false) + ".", {
          label: L("Desfazer", "Undo"),
          fn: function () { invoke("todo_toggle_done", { id: item.id, done: was }).then(applyState).catch(saveFailed); },
        });
      }).catch(saveFailed);
    });
    var body = el("div");
    body.className = "body";
    var line = el("div");
    line.className = "line";
    var msg = item.message || {};
    var chat = String(msg.chat_name || "").trim() || item.title || L("Sem título", "Untitled");
    var name = el("div", chat);
    name.className = "name";
    line.appendChild(name);
    var flat = filterMode !== "open" || !!String(query || "").trim();
    if (flat) {
      var kindChip = el("span", item.kind === "owe" ? L("Devo resposta", "You owe") : L("Esperando", "Waiting"));
      kindChip.className = "chip";
      line.appendChild(kindChip);
    }
    var chip = remindChip(item);
    if (chip) {
      var chipEl = el("span", chip);
      chipEl.className = "chip" + (item.fired && !item.done ? " late" : "");
      line.appendChild(chipEl);
    }
    body.appendChild(line);
    var quote = watchQuote(item);
    if (quote) {
      var snippet = el("div", quote);
      snippet.className = "snippet";
      body.appendChild(snippet);
    }
    var foot = el("div");
    foot.className = "foot";
    if (item.message) {
      var jump = el("button", L("Abrir conversa", "Open chat"));
      jump.type = "button";
      jump.className = "go";
      jump.addEventListener("click", function () { jumpTo(item); });
      foot.appendChild(jump);
    }
    if (!item.done) {
      var snooze = el("button", L("Adiar 1 h", "Snooze 1h"));
      snooze.type = "button";
      snooze.addEventListener("click", function () {
        invoke("todo_snooze", { id: item.id, until_ms: Date.now() + 60 * 60000 }).then(applyState).catch(saveFailed);
      });
      foot.appendChild(snooze);
    }
    if (foot.childNodes.length) body.appendChild(foot);
    if (item.id === expandedId) body.appendChild(renderWatchDetail(item));
    head.append(check, body);
    card.appendChild(head);
    card.addEventListener("click", function (event) {
      var target = event.target;
      if (target && target.closest && target.closest("button, input, textarea, select, a, .detail")) return;
      expandedId = expandedId === item.id ? "" : item.id;
      renderList();
    });
    return card;
  }

  function renderWatchDetail(item) {
    var detail = el("div");
    detail.className = "detail";
    var noteLabel = el("span", L("Nota", "Note"));
    noteLabel.className = "lbl";
    var note = el("textarea");
    note.value = item.note || "";
    note.addEventListener("input", function () {
      queuePatch(item.id, { note: note.value });
    });
    var remindLabel = el("span", L("Lembrete", "Reminder"));
    remindLabel.className = "lbl";
    var presets = el("div");
    presets.className = "presets times";
    replyPresets().forEach(function (preset) {
      var button = el("button", preset[0]);
      button.type = "button";
      button.addEventListener("click", function () {
        patch(item.id, { remind_at: preset[1]() }).catch(saveFailed);
      });
      presets.appendChild(button);
    });
    var when = el("input");
    when.type = "datetime-local";
    when.value = toLocalInput(item.snooze_until || item.remind_at);
    when.addEventListener("change", function () {
      var ms = new Date(when.value).getTime();
      if (!ms) return;
      patch(item.id, { remind_at: ms }).catch(saveFailed);
    });
    detail.append(noteLabel, note, remindLabel, presets, when);
    var end = el("div");
    end.className = "end";
    if (item.remind_at || item.snooze_until) {
      var clear = el("button", L("Sem lembrete", "No reminder"));
      clear.type = "button";
      clear.className = "ghost";
      clear.addEventListener("click", function () {
        patch(item.id, { clear_remind: true }).catch(saveFailed);
      });
      end.appendChild(clear);
    }
    var del = el("button", L("Excluir", "Delete"));
    del.type = "button";
    del.className = "ghost danger";
    del.addEventListener("click", function () {
      var draft = draftFrom(item);
      invoke("todo_delete", { id: item.id }).then(function (snapshot) {
        if (expandedId === item.id) expandedId = "";
        applyState(snapshot);
        showToast(L("Removida.", "Removed."), {
          label: L("Desfazer", "Undo"),
          fn: function () {
            invoke("todo_add", { draft: draft, tz_offset_minutes: tzOffset() }).then(applyState).catch(saveFailed);
          },
        });
      }).catch(saveFailed);
    });
    end.appendChild(del);
    detail.appendChild(end);
    return detail;
  }

  function renderCard(item) {
    var card = el("article");
    card.dataset.todoId = item.id;
    card.className = (item.done ? "done" : "") + (item.id === expandedId ? " open" : "");
    var head = el("div");
    head.className = "head";
    var check = el("button", item.done ? "✓" : "");
    check.type = "button";
    check.className = "check";
    check.title = item.done ? L("Reabrir", "Reopen") : L("Concluir", "Complete");
    check.addEventListener("click", function () {
      var was = !!item.done;
      invoke("todo_toggle_done", { id: item.id, done: !was }).then(function (snapshot) {
        applyState(snapshot);
        showToast(was ? L("Tarefa reaberta.", "Task reopened.") : L("Tarefa concluída.", "Task completed."), {
          label: L("Desfazer", "Undo"),
          fn: function () { invoke("todo_toggle_done", { id: item.id, done: was }).then(applyState).catch(saveFailed); },
        });
      }).catch(saveFailed);
    });
    var body = el("div");
    body.className = "body";
    var line = el("div");
    line.className = "line";
    var name = el("div", item.title || L("Sem título", "Untitled"));
    name.className = "name";
    line.appendChild(name);
    var chip = chipText(item);
    if (chip) {
      var chipEl = el("span", chip);
      chipEl.className = "chip" + (sectionOf(item, Date.now(), null) === "overdue" ? " late" : "");
      line.appendChild(chipEl);
    }
    var dot = el("button");
    dot.type = "button";
    dot.className = "dot " + (item.priority || "normal");
    dot.title = priorityLabel(item.priority);
    dot.setAttribute("aria-label", priorityLabel(item.priority));
    dot.addEventListener("click", function () {
      patch(item.id, { priority: nextPriority(item.priority) }).catch(saveFailed);
    });
    line.appendChild(dot);
    var actions = el("div");
    actions.className = "actions";
    if (item.message) {
      var jump = el("button", L("Abrir", "Jump"));
      jump.type = "button";
      jump.title = L("Ir para a mensagem", "Jump to message");
      jump.addEventListener("click", function () { jumpTo(item); });
      actions.appendChild(jump);
    }
    if (!item.done) {
      var snooze = el("button", L("Adiar 1 h", "Snooze 1h"));
      snooze.type = "button";
      snooze.title = L("Adiar por 1 hora", "Snooze for 1 hour");
      snooze.addEventListener("click", function () {
        var until = Date.now() + 60 * 60000;
        var prevSnooze = item.snooze_until || 0;
        var prevRemind = item.remind_at || 0;
        invoke("todo_snooze", { id: item.id, until_ms: until }).then(function (snapshot) {
          applyState(snapshot);
          showToast(L("Adiada por 1 hora.", "Snoozed for 1 hour."), {
            label: L("Desfazer", "Undo"),
            fn: function () {
              var restore = prevSnooze > Date.now()
                ? invoke("todo_snooze", { id: item.id, until_ms: prevSnooze })
                : invoke("todo_update", { patch: prevRemind ? { id: item.id, remind_at: prevRemind } : { id: item.id, clear_remind: true } });
              restore.then(applyState).catch(saveFailed);
            },
          });
        }).catch(saveFailed);
      });
      actions.appendChild(snooze);
    }
    line.appendChild(actions);
    body.appendChild(line);
    var msg = item.message;
    if (msg && (msg.chat_name || msg.sender)) {
      var meta = el("div", [msg.chat_name, msg.sender].filter(Boolean).join(" · "));
      meta.className = "meta";
      body.appendChild(meta);
    }
    var quote = snippetLeft(item);
    if (quote) {
      var snippet = el("div", quote);
      snippet.className = "snippet";
      body.appendChild(snippet);
    }
    if (item.id === expandedId) body.appendChild(renderDetail(item));
    head.append(check, body);
    card.appendChild(head);
    card.addEventListener("click", function (event) {
      var target = event.target;
      if (target && target.closest && target.closest("button, input, textarea, select, a, .detail")) return;
      expandedId = expandedId === item.id ? "" : item.id;
      renderList();
    });
    return card;
  }

  function renderDetail(item) {
    var detail = el("div");
    detail.className = "detail";
    function label(text) {
      return el("span", text);
    }
    var titleLabel = label(L("Título", "Title"));
    titleLabel.className = "lbl";
    var title = el("input");
    title.type = "text";
    title.value = item.title || "";
    title.addEventListener("input", function () {
      if (!title.value.trim()) return;
      queuePatch(item.id, { title: title.value });
    });
    var noteLabel = label(L("Nota", "Note"));
    noteLabel.className = "lbl";
    var note = el("textarea");
    note.value = item.note || "";
    note.placeholder = L("Nota", "Note");
    note.addEventListener("input", function () {
      queuePatch(item.id, { note: note.value });
    });
    var dueLabel = label(L("Prazo", "Due"));
    dueLabel.className = "lbl";
    var due = el("input");
    due.type = "date";
    due.value = toDateInput(item.due_at);
    due.addEventListener("change", function () {
      if (!due.value) patch(item.id, { clear_due: true }).catch(saveFailed);
      else patch(item.id, { due_at: fromDateInput(due.value) }).catch(saveFailed);
    });
    var remindLabel = label(L("Lembrete", "Reminder"));
    remindLabel.className = "lbl";
    var presets = el("div");
    presets.className = "presets";
    remindPresets().forEach(function (preset) {
      var button = el("button", preset[0]);
      button.type = "button";
      button.addEventListener("click", function () {
        patch(item.id, { remind_at: preset[1](), repeat: item.repeat || "none" }).catch(saveFailed);
      });
      presets.appendChild(button);
    });
    var when = el("input");
    when.type = "datetime-local";
    when.value = toLocalInput(item.snooze_until || item.remind_at);
    when.addEventListener("change", function () {
      var ms = new Date(when.value).getTime();
      if (!ms) return;
      patch(item.id, { remind_at: ms }).catch(saveFailed);
    });
    var repeatLabel = label(L("Repetir", "Repeat"));
    repeatLabel.className = "lbl";
    var repeat = el("select");
    [
      ["none", L("Não repetir", "Do not repeat")],
      ["daily", L("Diária", "Daily")],
      ["weekly", L("Semanal", "Weekly")],
    ].forEach(function (entry) {
      var option = el("option", entry[1]);
      option.value = entry[0];
      if ((item.repeat || "none") === entry[0]) option.selected = true;
      repeat.appendChild(option);
    });
    repeat.addEventListener("change", function () {
      patch(item.id, { repeat: repeat.value }).catch(saveFailed);
    });
    var priLabel = label(L("Prioridade", "Priority"));
    priLabel.className = "lbl";
    var priRow = el("div");
    priRow.className = "presets";
    ["low", "normal", "high"].forEach(function (level) {
      var button = el("button", priorityLabel(level));
      button.type = "button";
      button.setAttribute("aria-pressed", String((item.priority || "normal") === level));
      button.addEventListener("click", function () {
        patch(item.id, { priority: level }).catch(saveFailed);
      });
      priRow.appendChild(button);
    });
    detail.append(titleLabel, title, noteLabel, note, dueLabel, due, remindLabel, presets, when, repeatLabel, repeat, priLabel, priRow);
    if (item.remind_at || item.snooze_until) {
      var clear = el("button", L("Sem lembrete", "No reminder"));
      clear.type = "button";
      clear.className = "ghost";
      clear.addEventListener("click", function () {
        patch(item.id, { clear_remind: true }).catch(saveFailed);
      });
      detail.appendChild(clear);
    }
    var del = el("button", L("Excluir", "Delete"));
    del.type = "button";
    del.className = "ghost danger";
    del.addEventListener("click", function () {
      var draft = draftFrom(item);
      invoke("todo_delete", { id: item.id }).then(function (snapshot) {
        if (expandedId === item.id) expandedId = "";
        applyState(snapshot);
        showToast(L("Tarefa excluída.", "Task deleted."), {
          label: L("Desfazer", "Undo"),
          fn: function () {
            invoke("todo_add", { draft: draft, tz_offset_minutes: tzOffset() }).then(applyState).catch(saveFailed);
          },
        });
      }).catch(saveFailed);
    });
    detail.appendChild(del);
    return detail;
  }

  function draftFrom(item) {
    var draft = {
      title: item.title,
      note: item.note || "",
      priority: item.priority || "normal",
      repeat: item.repeat || "none",
    };
    if (item.due_at) draft.due_at = item.due_at;
    if (item.remind_at) draft.remind_at = item.remind_at;
    if (Number.isInteger(item.repeat_clock_ms) && item.repeat_clock_ms >= 0 && item.repeat_clock_ms < 86400000) {
      draft.repeat_clock_ms = item.repeat_clock_ms;
    }
    if (item.message) draft.message = item.message;
    if (isWatch(item)) draft.kind = item.kind;
    if (item.id) {
      draft.restore = {
        id: item.id,
        created_at: item.created_at || 0,
        done: !!item.done,
        fired: !!item.fired,
        completed_at: item.completed_at || null,
        snooze_until: item.snooze_until || null,
      };
    }
    return draft;
  }

  var clearQueue = [];
  var clearing = Object.create(null);
  var catchupChatAt = Object.create(null);
  var wppWatching = null;
  var replyWatchIdentity = null;
  var watchedReplyConnections = new WeakSet();
  var replyWatchEpoch = 0;

  function isLockedError(err) {
    var msg = err && typeof err === "object" && err.message ? String(err.message) : String(err || "");
    return msg.indexOf("locked") !== -1;
  }

  function watchGuard(item) {
    var message = item.message || {};
    return {
      created_at: item.created_at || 0,
      kind: item.kind,
      msg_id: message.msg_id || "",
      msg_epoch: message.msg_epoch || null,
    };
  }

  function sameWatchGuard(item, guard) {
    if (!item || !guard || item.done || !isWatch(item)) return false;
    var current = watchGuard(item);
    return current.created_at === guard.created_at && current.kind === guard.kind &&
      current.msg_id === guard.msg_id && current.msg_epoch === guard.msg_epoch;
  }

  function replyIdentity() {
    if (typeof root.__wrStandinAccountIdentity !== "function") return null;
    try { return root.__wrStandinAccountIdentity() || ""; } catch (_) { return ""; }
  }

  function clearWatch(item, manual, expected, expectedIdentity) {
    if (!item || item.done || clearing[item.id]) return;
    var guard = expected || watchGuard(item);
    var identity = expectedIdentity === undefined ? replyIdentity() : expectedIdentity;
    if (identity !== null && (!identity || replyIdentity() !== identity)) return;
    if (!sameWatchGuard(item, guard)) return;
    if (!manual && !ownsMessage(item.id)) return;
    clearing[item.id] = true;
    var nativeGuard = manual ? null : Object.assign({}, guard, { identity: identity });
    invoke("todo_toggle_done", { id: item.id, done: true, watch_guard: nativeGuard }).then(function (snapshot) {
      delete clearing[item.id];
      if (identity !== null && replyIdentity() !== identity) return;
      var current = items.find(function (row) { return row && row.id === item.id; });
      if (!sameWatchGuard(current, guard)) { refresh(); return; }
      applyState(snapshot);
      var chat = (item.message && item.message.chat_name) || L("essa conversa", "this chat");
      var text = manual
        ? L("Marcada como resolvida.", "Marked as cleared.")
        : (item.kind === "owe" ? L("Você respondeu em ", "You replied in ") : L("Responderam em ", "Replied: ")) + chat;
      showToast(text, {
        label: L("Desfazer", "Undo"),
        fn: function () {
          invoke("todo_toggle_done", { id: item.id, done: false }).then(applyState).catch(function (err) {
            if (!isLockedError(err)) saveFailed();
          });
        },
      });
    }).catch(function (err) {
      delete clearing[item.id];
      if (isLockedError(err)) {
        if (!clearQueue.some(function (queued) { return queued.id === item.id && queued.identity === identity && sameWatchGuard(item, queued.guard); })) {
          clearQueue.push({ id: item.id, guard: guard, identity: identity });
        }
        return;
      }
      if (String(err).indexOf("stale_watch") !== -1) { refresh(); return; }
      if (manual) saveFailed();
    });
  }

  function flushClears() {
    if (!clearQueue.length) return;
    var queued = clearQueue.slice();
    clearQueue = [];
    queued.forEach(function (entry) {
      var item = null;
      for (var i = 0; i < items.length; i++) if (items[i] && items[i].id === entry.id) item = items[i];
      if (sameWatchGuard(item, entry.guard) && (entry.identity === null || replyIdentity() === entry.identity)) {
        clearWatch(item, false, entry.guard, entry.identity);
      }
    });
  }

  function readChat(id) {
    var wpp = root.WPP;
    if (!id || !wpp || !wpp.chat || typeof wpp.chat.get !== "function") return "";
    try {
      var chat = wpp.chat.get(id);
      if (!chat || typeof chat.then === "function") return "";
      return widText(chat.id);
    } catch (e) {
      return "";
    }
  }

  function lookupChat(id) {
    var found = readChat(id);
    if (found) return found;
    var plain = normalizeChatId(id);
    if (!plain || plain === id) return "";
    return readChat(plain);
  }

  function signalFromWpp(msg, live) {
    if (!msg) return null;
    var id = msg.id;
    var serialized = typeof id === "string" ? id : widText(id);
    var fromMe = !!(id && id.fromMe) || serialized.indexOf("true_") === 0;
    var at = Number(msg.t || 0);
    if (at > 0 && at < 1e12) at *= 1000;
    return {
      chat_id: messageChatId(msg),
      from_me: fromMe,
      at_ms: at,
      msg_id: serialized,
      msg_token: messageToken(serialized),
      text: String(msg.body || (msg.attributes && msg.attributes.body) || ""),
      type: msg.type || (msg.attributes && msg.attributes.type) || "",
      live: !!live,
      now: Date.now(),
    };
  }

  function standinSent(signal) {
    if (typeof root.__wrStandinSent !== "function") return false;
    try { return root.__wrStandinSent(signal.chat_id, signal.msg_token, signal.text); } catch (_) { return false; }
  }

  function applySignal(signal) {
    if (!signal) return;
    var hit = [];
    for (var i = 0; i < items.length; i++) {
      if (ownsMessage(items[i].id) && clearsWatch(items[i], signal, lookupChat)) hit.push(items[i]);
    }
    hit.forEach(function (item) {
      // The stand-in answering is not the user answering. While its record is
      // still loading, leave the watch for the next catch-up.
      if (item.kind === "owe" && standinSent(signal) !== false) return;
      clearWatch(item, false);
    });
  }

  function runCatchup() {
    var wpp = root.WPP;
    var identity = replyIdentity();
    if (identity !== null && !identity) return;
    if (!wpp || !wpp.isReady || !wpp.chat || typeof wpp.chat.getMessages !== "function") return;
    var epoch = replyWatchEpoch;
    var now = Date.now();
    var seen = Object.create(null);
    items.forEach(function (item) {
      if (!isWatch(item) || item.done || !ownsMessage(item.id)) return;
      var raw = item.message && item.message.chat_id;
      if (!raw) return;
      var id = lookupChat(raw) || raw;
      if (seen[id]) return;
      if (now - (catchupChatAt[id] || 0) < 60000) return;
      seen[id] = true;
      catchupChatAt[id] = now;
      Promise.resolve().then(function () { return wpp.chat.getMessages(id, { count: 30 }); }).then(function (list) {
        if (root.WPP !== wpp || epoch !== replyWatchEpoch || replyIdentity() !== identity) return;
        var msgs = list || [];
        for (var n = 0; n < msgs.length; n++) {
          var signal = signalFromWpp(msgs[n], false);
          if (signal) applySignal(signal);
        }
      }).catch(function () {
        if (root.WPP === wpp && epoch === replyWatchEpoch && replyIdentity() === identity && catchupChatAt[id] === now) delete catchupChatAt[id];
      });
    });
    Object.keys(catchupChatAt).forEach(function (chat) {
      if (now - catchupChatAt[chat] >= 60000) delete catchupChatAt[chat];
    });
  }

  function armReplyWatch() {
    var wpp = root.WPP;
    var identity = replyIdentity();
    if (wppWatching !== wpp || replyWatchIdentity !== identity) {
      wppWatching = wpp;
      replyWatchIdentity = identity;
      replyWatchEpoch++;
      catchupChatAt = Object.create(null);
    }
    if (!wpp || !wpp.isReady || typeof wpp.on !== "function" || (identity !== null && !identity)) return;
    if (!watchedReplyConnections.has(wpp)) {
      try {
        wpp.on("chat.new_message", function (msg) {
          if (root.WPP !== wpp) return;
          if (replyIdentity() !== replyWatchIdentity) { armReplyWatch(); return; }
          var signal = signalFromWpp(msg, true);
          if (!signal) return;
          // Opening a chat replays older messages through this event. Those
          // stay off the live rule, but they should still reach catch-up,
          // which clears from the timestamp alone.
          var age = signal.now - signal.at_ms;
          if (signal.at_ms && (age > 120000 || age < -15000)) {
            runCatchup();
            return;
          }
          applySignal(signal);
        });
        watchedReplyConnections.add(wpp);
      } catch (e) {
        return;
      }
    }
    ensureTodoIdentity().then(function (ready) {
      if (ready && root.WPP === wpp && replyIdentity() === identity) runCatchup();
    });
  }

  function applyState(snapshot) {
    if (!snapshot || !snapshot.items) return snapshot;
    if (replyIdentity() !== null && boundTodoIdentity === replyIdentity() && boundTodoFingerprint &&
        fingerprint(snapshot.message_identity) !== boundTodoFingerprint) return snapshot;
    items = snapshot.items;
    stars = snapshot.stars || [];
    messageOwners = snapshot.message_owners || Object.create(null);
    indexItems();
    paintBadge();
    paintMarkers();
    var typing = shadow && shadow.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(shadow.activeElement.tagName);
    if (open && !typing) renderList();
    var nextAlarms = snapshot.alarms || [];
    if (alarmIds(nextAlarms) !== alarmIds(lastAlarms)) showAlarms(nextAlarms, false);
    flushClears();
    runCatchup();
    syncStars();
    return snapshot;
  }

  // Serialize changes and persist intent before calling WhatsApp so a crash or
  // reconnect can safely finish a partially applied star operation.
  function syncStars() {
    if (starBusy) return;
    var wpp = root.WPP;
    var identity = replyIdentity();
    if (identity !== null && !identity) return;
    if (!wpp || !wpp.isReady || !wpp.chat || typeof wpp.chat.getMessageById !== "function" || typeof wpp.chat.starMessage !== "function") return;
    var star = null, action = "";
    for (var i = 0; i < stars.length; i++) {
      if (!ownsMessage(stars[i].item_ids[0])) continue;
      if (Date.now() < (starRetryAt[stars[i].item_ids[0]] || 0)) continue;
      action = starAction(stars[i], items);
      if (action) { star = stars[i]; break; }
    }
    if (!star) return;
    starBusy = true;
    var itemId = star.item_ids[0];
    function ensureConnection() {
      if (root.WPP !== wpp || replyIdentity() !== identity || !wpp.isReady) throw new Error("identity_changed");
    }
    function record(state) {
      ensureConnection();
      return invoke("todo_star_state", { item_id: itemId, state: state, identity: identity }).then(function (snapshot) {
        ensureConnection();
        return applyState(snapshot);
      });
    }
    var operation;
    if (action === "reset") {
      operation = Promise.resolve().then(function () { return record("pending"); });
    } else {
      var ref = star.message || {};
      var saved = idParts(ref.msg_id);
      var loaded = loadedMessage(ref.msg_token || messageToken(ref.msg_id), saved && saved.direction);
      var lookup = (loaded && serializedOf(loaded.id)) || ref.msg_id || "";
      operation = Promise.resolve().then(function () {
        ensureConnection();
        if (/^(?:true|false)_/.test(lookup)) return;
        if (!ref.chat_id || typeof wpp.chat.getMessages !== "function") throw new Error("Message is not available yet");
        return Promise.resolve(wpp.chat.getMessages(ref.chat_id, { count: 100 })).then(function (messages) {
          var token = tokenBase(ref.msg_token || ref.msg_id);
          var saved = idParts(ref.msg_id);
          var match = (messages || []).find(function (message) {
            var id = serializedOf(message.id);
            if (tokenBase(id) !== token) return false;
            var parts = idParts(id);
            return !saved || !parts || parts.direction === saved.direction;
          });
          if (match) lookup = serializedOf(match.id);
        });
      }).then(function () {
        ensureConnection();
        if (!/^(?:true|false)_/.test(lookup)) throw new Error("Message is not available yet");
        return wpp.chat.getMessageById(lookup);
      }).then(function (message) {
        ensureConnection();
        if (!message) throw new Error("Message is not available yet");
        if (action === "inspect") {
          if (message.star || (message.attributes && message.attributes.star)) return record("existing");
          return record("adding");
        }
        if (action === "add") {
          return Promise.resolve(wpp.chat.starMessage(lookup, true)).then(function () { return record("owned"); });
        }
        return Promise.resolve(wpp.chat.starMessage(lookup, false)).then(function () { return record("pending"); });
      });
    }
    operation.then(function () {
      delete starRetryAt[itemId];
      starBusy = false;
      setTimeout(syncStars, 0);
    }).catch(function () {
      starBusy = false;
      if (root.WPP !== wpp || replyIdentity() !== identity || !wpp.isReady) return;
      starRetryAt[itemId] = Date.now() + 60000;
      // A later refresh, reconnect, or retry resumes the durable operation.
      setTimeout(syncStars, 60000);
      setTimeout(syncStars, 0);
    });
  }

  function alarmIds(list) {
    return (list || []).map(function (alarm) {
      return alarm ? (alarm.id || "") + ":" + (alarm.kind || "") : "";
    }).join("\n");
  }

  var refreshTries = 0, storageErrorShown = false, storageCorrupt = false;
  function refresh() {
    return invoke("todo_list", { tz_offset_minutes: tzOffset() }).then(function (snapshot) {
      refreshTries = 0;
      storageErrorShown = false;
      storageCorrupt = false;
      return applyState(snapshot);
    }).catch(function (error) {
      if (String(error && error.message || error).indexOf("todo_storage_corrupt") !== -1) {
        storageCorrupt = true;
        var typing = shadow && shadow.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(shadow.activeElement.tagName);
        if (open && !typing) renderList();
        if (!storageErrorShown) {
          storageErrorShown = true;
          showToast(L("Não foi possível ler as tarefas salvas. Os dados não foram sobrescritos.", "Saved to-do data could not be read. It has not been overwritten."));
        }
        return;
      }
      if (refreshTries >= 8) return;
      refreshTries += 1;
      setTimeout(refresh, 500);
    });
  }

  function showToast(text, action) {
    if (!toastHost) {
      toastHost = document.createElement("div");
      toastHost.style.cssText = "position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:100005;display:none;gap:8px;align-items:center;padding:10px 14px;border-radius:12px;font:14px system-ui;box-shadow:0 8px 24px #0006;max-width:min(440px,calc(100vw - 24px));box-sizing:border-box";
      document.documentElement.appendChild(toastHost);
    }
    toastHost.replaceChildren();
    toastHost.appendChild(document.createTextNode(text));
    var undoId = typeof action === "string" ? action : "";
    var buttonAction = action && typeof action === "object" ? action : null;
    if (undoId) {
      buttonAction = {
        label: L("Desfazer", "Undo"),
        fn: function () {
          invoke("todo_delete", { id: undoId }).then(applyState).catch(saveFailed);
          toastHost.style.display = "none";
        },
      };
    }
    if (buttonAction && buttonAction.label) {
      var undo = el("button", buttonAction.label);
      undo.type = "button";
      undo.dataset.role = "undo";
      undo.style.cssText = "border:0;background:transparent;cursor:pointer;font:inherit";
      undo.addEventListener("click", function () {
        if (buttonAction.fn) buttonAction.fn();
        toastHost.style.display = "none";
      });
      toastHost.appendChild(undo);
    }
    toastHost.style.display = "flex";
    paintTheme();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastHost.style.display = "none"; }, 5000);
  }

  function hideCapture() {
    clearTimeout(captureTimer);
    if (captureHost) captureHost.style.display = "none";
  }

  function ensureCapture() {
    if (captureHost) return;
    captureHost = document.createElement("div");
    captureHost.id = "__whatrust_todo_capture";
    captureHost.style.cssText = "position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:100004;display:none;width:min(440px,calc(100vw - 24px))";
    var captureShadow = captureHost.attachShadow({ mode: "open" });
    captureHost._shadow = captureShadow;
    var style = el("style");
    style.textContent = popupCss() + ".card{border-radius:14px;padding:12px 14px;font:14px/1.4 system-ui}.task{font-weight:600;margin:2px 0 8px}.sub{font-size:12px;margin-top:-6px;margin-bottom:8px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.row{display:flex;flex-wrap:wrap;gap:6px}.row+.row{margin-top:8px}button,input{font:inherit}button{border:0;border-radius:8px;padding:6px 8px;cursor:pointer}input{margin-top:8px;width:100%;box-sizing:border-box;border:0;border-radius:8px;padding:6px 8px}";
    captureShadow.appendChild(style);
    captureHost.addEventListener("mouseenter", function () { clearTimeout(captureTimer); });
    captureHost.addEventListener("mouseleave", scheduleCaptureHide);
    document.documentElement.appendChild(captureHost);
  }

  function scheduleCaptureHide() {
    clearTimeout(captureTimer);
    captureTimer = setTimeout(hideCapture, 9000);
  }

  function showCapture(item, emphasize, restoreKind) {
    if (!item) return;
    ensureCapture();
    paintTheme();
    var captureShadow = captureHost._shadow;
    var old = captureShadow.querySelector(".card");
    if (old) old.parentNode.removeChild(old);
    var card = el("div");
    card.className = "card";
    var watch = isWatch(item);
    var heading = el("div", watch
      ? L("Avisar se continuar em aberto?", "Check back if this is still open?")
      : emphasize
      ? L("Quando devemos lembrar?", "When should we remind you?")
      : L("Adicionada à lista de tarefas.", "Added to the to-do list."));
    var task = el("div", item.title || "");
    task.className = "task";
    var msg = item.message;
    if (watch && msg && msg.chat_name) task.textContent = msg.chat_name;
    card.append(heading, task);
    var quote = watch ? watchQuote(item) : "";
    if (quote) {
      var sub = el("div", quote);
      sub.className = "sub";
      card.appendChild(sub);
    } else if (!watch && msg && (msg.chat_name || msg.sender)) {
      var meta = el("div", [msg.chat_name, msg.sender].filter(Boolean).join(" · "));
      meta.className = "sub";
      card.appendChild(meta);
    }
    var row = el("div");
    row.className = "row";
    var tail = el("div");
    tail.className = "row";
    function act(parent, label, primary, fn) {
      var button = el("button", label);
      button.type = "button";
      if (primary) button.className = watch ? "primary reply" : "primary";
      button.addEventListener("click", function () { fn(); });
      parent.appendChild(button);
      return button;
    }
    act(watch ? tail : row, L("Desfazer", "Undo"), false, function () {
      if (restoreKind) {
        var done = restoreKind === item.kind ? Promise.resolve() : patch(item.id, { kind: restoreKind });
        done.then(hideCapture).catch(saveFailed);
        return;
      }
      invoke("todo_delete", { id: item.id }).then(function (snapshot) {
        applyState(snapshot);
        hideCapture();
      }).catch(saveFailed);
    });
    var presets = watch ? replyPresets() : [
      [L("1 h", "1 h"), function () { return Date.now() + 60 * 60000; }],
      [L("Noite", "Evening"), evening],
      [L("Amanhã 9h", "Tomorrow 9am"), tomorrowMorning],
    ];
    presets.forEach(function (preset) {
      act(row, preset[0], false, function () {
        patch(item.id, { remind_at: preset[1]() }).then(function () {
          hideCapture();
          showToast(L("Lembrete definido.", "Reminder set."));
        }).catch(saveFailed);
      });
    });
    var pick = el("input");
    pick.type = "datetime-local";
    pick.style.display = emphasize ? "block" : "none";
    pick.addEventListener("change", function () {
      var ms = new Date(pick.value).getTime();
      if (!ms) return;
      patch(item.id, { remind_at: ms }).then(function () {
        hideCapture();
        showToast(L("Lembrete definido.", "Reminder set."));
      }).catch(saveFailed);
    });
    act(watch ? tail : row, L("Escolher…", "Pick…"), false, function () {
      pick.style.display = "block";
      clearTimeout(captureTimer);
      if (typeof pick.showPicker === "function") {
        try { pick.showPicker(); } catch (e) {}
      }
      pick.focus();
    });
    if (watch) {
      act(tail, L("Sem lembrete", "No reminder"), false, function () {
        if (item.remind_at || item.snooze_until) patch(item.id, { clear_remind: true }).then(hideCapture).catch(saveFailed);
        else hideCapture();
      });
    }
    act(watch ? tail : row, L("Editar", "Edit"), true, function () {
      hideCapture();
      if (watch) openReplies(item.id);
      else openPanel(item.id);
    });
    card.append(row, pick);
    if (watch) card.appendChild(tail);
    captureShadow.appendChild(card);
    captureHost.style.display = "block";
    scheduleCaptureHide();
  }

  function addExtract(extract, opts) {
    if (!extract) return;
    var known = lookupExtract(extract);
    var before = Object.create(null);
    items.forEach(function (item) { before[item.id] = true; });
    var msg = {
      msg_id: extract.msg_id,
      msg_token: extract.msg_token,
      chat_id: chatForMark(extract.chat_id, "") || null,
      chat_name: extract.chat_name || activeChatName(),
      sender: extract.sender || "",
      snippet: extract.snippet || "",
      msg_timestamp: extract.msg_timestamp || null,
      kind: extract.kind || "other",
      msg_epoch: extract.msg_epoch || null,
    };
    var explicit = opts && opts.title ? String(opts.title).replace(/\s+/g, " ").trim() : "";
    var title = explicit || (msg.snippet || "").split("\n")[0].trim() || defaultTitle(msg.kind);
    invoke("todo_add", {
      draft: { title: title.slice(0, 300), message: msg },
      tz_offset_minutes: tzOffset(),
    }).then(function (snapshot) {
      applyState(snapshot);
      var added = (snapshot.items || []).filter(function (item) { return !before[item.id]; })[0];
      if (added) showCapture(added, !!(opts && opts.remind));
      else if (known) {
        showToast(L("Essa mensagem já está na lista.", "That message is already on the list."), {
          label: L("Abrir", "Open"),
          fn: function () { openPanel(known.id); },
        });
      } else showToast(L("Adicionada à lista de tarefas.", "Added to the to-do list."));
    }).catch(function () {
      showToast(L("Não foi possível adicionar.", "Could not add that task."));
    });
  }

  function findOpenWatch(list, extract) {
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!isWatch(item) || item.done || !ownsMessage(item.id)) continue;
      if (sameMessage(item, extract)) return item;
    }
    return null;
  }

  function activeChatModel() {
    var wpp = root.WPP;
    if (!wpp || !wpp.chat || typeof wpp.chat.getActiveChat !== "function") return null;
    try {
      var chat = wpp.chat.getActiveChat();
      if (!chat || typeof chat.then === "function") return null;
      return chat;
    } catch (e) {
      return null;
    }
  }

  function modelList(collection) {
    if (!collection) return [];
    try {
      if (typeof collection.getModelsArray === "function") return collection.getModelsArray() || [];
    } catch (e) {}
    if (collection.models) return collection.models;
    if (collection._models) return collection._models;
    return [];
  }

  function serializedOf(id) {
    if (!id) return "";
    if (typeof id === "string") return id;
    if (typeof id._serialized === "string") return id._serialized;
    if (typeof id.toString === "function") {
      try {
        var text = String(id.toString());
        if (text && text !== "[object Object]") return text;
      } catch (e) {}
    }
    return "";
  }

  // The open conversation. The message row often has only the bare message id,
  // so the chat has to come from here.
  function openChatId() {
    var chat = activeChatModel();
    var modelId = chat ? widText(chat.id) : "";
    var known = normalizeChatId(modelId);
    if (known) return known;
    var main = document.getElementById("main");
    var header = main && main.querySelector ? main.querySelector("header") : null;
    var side = document.getElementById("pane-side") || document.getElementById("side");
    var selected = side && side.querySelector ? side.querySelector('[aria-selected="true"]') : null;
    return chooseOpenChat(modelId, header, selected);
  }

  function loadedMessage(token, direction) {
    if (!token) return null;
    var wanted = tokenBase(token);
    var chat = activeChatModel();
    var list = modelList(chat && chat.msgs);
    var fallback = null;
    for (var i = 0; i < list.length; i++) {
      var msg = list[i];
      var id = msg && msg.id;
      var bare = id && typeof id.id === "string" ? id.id : "";
      var serialized = serializedOf(id);
      if (tokenBase(bare) !== wanted && tokenBase(serialized) !== wanted) continue;
      // Prefer the message that matches the direction the item was saved with.
      var outgoing = !!(id && id.fromMe) || serialized.indexOf("true_") === 0;
      if (!direction || direction === (outgoing ? "true" : "false")) return msg;
      if (!fallback) fallback = msg;
    }
    return fallback;
  }

  // `loadedMessage` for many rows at once: the first loaded message per token.
  function loadedMessagesByToken() {
    var found = new Map();
    var chat = activeChatModel();
    var list = modelList(chat && chat.msgs);
    for (var i = 0; i < list.length; i++) {
      var id = list[i] && list[i].id;
      [id && typeof id.id === "string" ? id.id : "", serializedOf(id)].forEach(function (text) {
        var token = tokenBase(text);
        if (token && !found.has(token)) found.set(token, list[i]);
      });
    }
    return found;
  }

  function applyWppMessage(extract, msg) {
    if (!extract || !msg) return extract;
    var type = msg.type || (msg.attributes && msg.attributes.type) || "";
    if (type === "ptt" || type === "audio") extract.kind = "voice";
    else if (type === "image") extract.kind = "image";
    else if (type === "video") extract.kind = "video";
    else if (type === "document") extract.kind = "document";
    else if (type === "chat" && extract.kind === "other") extract.kind = "text";
    var body = msg.body || msg.caption || (msg.attributes && (msg.attributes.body || msg.attributes.caption)) || "";
    if (body && extract.kind === "text") extract.summary_text = String(body).replace(/\u0000/g, "").slice(0, 100000);
    if (body && !extract.snippet) extract.snippet = String(body).slice(0, 1000);
    var chatId = directChatId(msg);
    if (chatId) extract.chat_id = chatId;
    if (!extract.chat_name && msg.chat && msg.chat.name) extract.chat_name = String(msg.chat.name).slice(0, 160);
    var sent = Number(msg.t || (msg.attributes && msg.attributes.t) || 0);
    if (sent > 0 && sent < 1e12) sent *= 1000;
    if (sent > 0) extract.msg_epoch = sent;
    var serialized = serializedOf(msg.id);
    if (/^(?:true|false)_[^_\s]+@[^_\s]+_/.test(serialized) && serialized.length <= 180) extract.msg_id = serialized;
    return extract;
  }

  function addWatch(extract, kind) {
    if (!extract) return;
    extract.chat_id = chatForMark(extract.chat_id, openChatId());
    if (!extract.chat_id) {
      crumb("todo: mark refused no-chat");
      showToast(L("Não foi possível marcar essa mensagem.", "Could not mark that message."));
      return;
    }
    var previous = findOpenWatch(items, extract);
    var before = Object.create(null);
    items.forEach(function (item) { before[item.id] = true; });
    var msg = {
      msg_id: extract.msg_id,
      msg_token: extract.msg_token,
      chat_id: chatForMark(extract.chat_id, ""),
      chat_name: extract.chat_name || activeChatName(),
      sender: extract.sender || "",
      snippet: extract.snippet || "",
      msg_timestamp: extract.msg_timestamp || null,
      kind: extract.kind || "other",
      msg_epoch: extract.msg_epoch || null,
    };
    var title = (msg.snippet || "").split("\n")[0].trim() || defaultTitle(msg.kind);
    invoke("todo_add", {
      draft: { title: title.slice(0, 300), message: msg, kind: kind },
      tz_offset_minutes: tzOffset(),
    }).then(function (snapshot) {
      applyState(snapshot);
      var added = (snapshot.items || []).filter(function (item) { return !before[item.id]; })[0];
      var watch = added || findOpenWatch(snapshot.items || [], extract);
      if (watch) showCapture(watch, false, previous ? previous.kind : "");
      else showToast(kind === "owe" ? L("Devo uma resposta.", "You owe a reply.") : L("Esperando resposta.", "Waiting on them."));
    }).catch(function (err) {
      var reason = err && err.message ? err.message : err;
      crumb("todo: mark refused " + String(reason || "error").replace(/\s+/g, " ").slice(0, 120));
      showToast(L("Não foi possível marcar essa mensagem.", "Could not mark that message."));
    });
  }

  function enrich(extract) {
    if (!extract) return Promise.resolve(extract);
    var token = extract.msg_token || messageToken(extract.msg_id);
    var loaded = loadedMessage(token);
    if (loaded) applyWppMessage(extract, loaded);
    if (!extract.chat_id) extract.chat_id = openChatId();
    // A bare row id is not a message key. Asking WA-JS for it searches the
    // wrong id and rejects, which used to drop the mark.
    var lookup = "";
    if (!loaded && /^(?:true|false)_/.test(extract.msg_id || "")) lookup = extract.msg_id;
    var wpp = root.WPP;
    if (!lookup || !wpp || !wpp.isReady || !wpp.chat || typeof wpp.chat.getMessageById !== "function") {
      return Promise.resolve(extract);
    }
    var pending;
    try {
      pending = wpp.chat.getMessageById(lookup);
    } catch (e) {
      return Promise.resolve(extract);
    }
    return Promise.resolve(pending).then(function (msg) {
      if (msg) applyWppMessage(extract, msg);
      if (!extract.chat_id) extract.chat_id = openChatId();
      return extract;
    }).catch(function () {
      if (!extract.chat_id) extract.chat_id = openChatId();
      return extract;
    });
  }

  function withExtract(extract, fn) {
    var identity = replyIdentity(), wpp = root.WPP;
    function deliver(next) {
      if (root.WPP !== wpp || replyIdentity() !== identity || (identity !== null && !identity)) return;
      fn(next || extract);
    }
    Promise.resolve().then(function () { return enrich(extract); }).then(deliver, function () { deliver(extract); }).catch(function () {
      crumb("todo: message action failed");
    });
  }

  function menuLabel(action) {
    if (action === "bookmark") return L("Adicionar marcador", "Add a bookmark");
    if (action === "summarize") return L("Resumir", "Summarize");
    if (action === "translate") return L("Traduzir", "Translate");
    if (action === "add") return L("Adicionar à lista de tarefas", "Add to To-Do");
    if (action === "remind") return L("Lembrar desta mensagem…", "Remind me about this…");
    if (action === "open") return L("Abrir na lista de tarefas", "Open in To-Do");
    if (action === "waiting") return L("Esperando resposta", "Waiting on them");
    if (action === "owe") return L("Devo uma resposta", "I owe a reply");
    if (action === "reply-open") return L("Abrir em Respostas", "Open in Replies");
    if (action === "reply-clear") return L("Marcar como resolvida", "Mark cleared");
    if (action === "attention") return L("Marcar para atenção", "Mark as needs attention");
    if (action === "schedule-address") return L("Agendar resposta…", "Schedule a response…");
    return L("Concluir tarefa", "Mark done");
  }

  function menuIcon(action) {
    var path = '<path d="M12 5v14M5 12h14"/>';
    if (action === "bookmark") path = '<path d="M6 3h12v18l-6-4-6 4z"/>';
    else if (action === "summarize") path = '<path d="M5 5h14M5 9h14M5 13h9M5 17h9"/><path d="m17 15 1 2 2 1-2 1-1 2-1-2-2-1 2-1z"/>';
    else if (action === "remind") path = '<circle cx="12" cy="13" r="7"/><path d="M12 10v3.5l2 1.5M9 5.5a4 4 0 0 1 6 0"/>';
    else if (action === "waiting" || action === "reply-open") path = '<path d="M6 6h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H10l-3 3v-3H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"/>' + (action === "waiting" ? '<circle cx="9" cy="12" r=".9" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r=".9" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r=".9" fill="currentColor" stroke="none"/>' : "");
    else if (action === "owe") path = '<path d="M8 7h9a3 3 0 0 1 0 6H8"/><path d="M11 10 8 13l3 3"/>';
    else if (action === "attention") path = '<path d="M4 5h16l2 9v5H2v-5zm-2 9h6l2 3h4l2-3h6M12 8v3m0 2h.01"/>';
    else if (action === "complete" || action === "reply-clear") path = '<circle cx="12" cy="12" r="8"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/>';
    else if (action === "open") path = '<path d="M9 7h10M9 12h10M9 17h10"/><path d="m4 7 1 1 2-2M4 12l1 1 2-2M4 17l1 1 2-2"/>';
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + "</svg>";
  }

  function matchingMenuItems(extract) {
    var chat = normalizeChatId(extract && extract.chat_id);
    return items.filter(function (item) {
      return !item.done && sameMessage(item, extract)
        && (!chat || !item.message || !item.message.chat_id || sameWatchChat(item.message.chat_id, chat, lookupChat));
    });
  }

  function pendingMenuActions(extract, matches) {
    var model = extract && loadedMessage(extract.msg_token || messageToken(extract.msg_id));
    if (model) applyWppMessage(extract, model);
    var mine = !!(extract && extract.from_me);
    var tasks = matches.filter(isTask);
    var watches = matches.filter(isWatch);
    var actions = menuActions(tasks[0], watches[0], mine);
    if (extract && extract.msg_token && typeof root.__wrBookmarkAdd === "function") actions.push("bookmark");
    if (extract && (extract.kind === "text" || extract.kind === "voice" || extract.kind === "other")) actions.unshift("summarize", "translate");
    if (root.__wrAttention) actions.push("attention");
    if (extract && extract.msg_id && typeof root.__wrScheduleAddressMessage === "function") actions.push("schedule-address");
    return actions.flatMap(function (action) {
      var isTaskAction = action === "open" || action === "complete";
      var isWatchAction = action === "reply-open" || action === "reply-clear";
      if (!isTaskAction && !isWatchAction) return [{ action: action, label: menuLabel(action) }];
      var choices = isTaskAction ? tasks : watches;
      return choices.map(function (item) {
        var label = menuLabel(action);
        if (choices.length > 1) label += " · " + item.title;
        return { action: action, label: label, item: item };
      });
    });
  }

  function runMenuAction(action, extract, existing, captured) {
    var nativeMenu = menuFound && locateMenu();
    stopMenuWatch();
    if (nativeMenu && (action === "summarize" || action === "translate" || action === "bookmark") && document.body && typeof MouseEvent === "function") {
      // An Escape at document level can close the conversation after WhatsApp
      // has already closed its menu. An outside press only dismisses the menu.
      var OutsideEvent = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
      document.body.dispatchEvent(new OutsideEvent("pointerdown", { bubbles: true, button: 0 }));
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      document.body.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    } else if (nativeMenu && action !== "summarize" && action !== "translate" && typeof KeyboardEvent === "function") {
      closingNativeMenu = true;
      try {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
        document.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", bubbles: true }));
      } finally { closingNativeMenu = false; }
    }
    if (action === "bookmark") {
      var bookmarkChat = captured && captured.chat;
      var bookmarkIdentity = captured && captured.identity;
      withExtract(extract, function (next) {
        if (bookmarkChat && openChatId() === bookmarkChat && bookmarkIdentity && root.__wrMediaAccountIdentity() === bookmarkIdentity) root.__wrBookmarkAdd(next, bookmarkChat);
      });
    }
    else if (action === "summarize") withExtract(extract, summarizeMessage);
    else if (action === "translate") withExtract(extract, translateMessage);
    else if (action === "add") withExtract(extract, function (next) { addExtract(next, null); });
    else if (action === "remind") withExtract(extract, function (next) { addExtract(next, { remind: true }); });
    else if (action === "waiting" || action === "owe") withExtract(extract, function (next) { addWatch(next, action); });
    else if (action === "schedule-address" && typeof root.__wrScheduleAddressMessage === "function") withExtract(extract, function (next) {
      next.chat_id = chatForMark(next.chat_id, "") || null;
      next.chat_name = next.chat_name || activeChatName();
      root.__wrScheduleAddressMessage(next);
    });
    else if (action === "attention" && root.__wrAttention) withExtract(extract, function (next) {
      next.chat_id = chatForMark(next.chat_id, "") || null;
      next.chat_name = next.chat_name || activeChatName();
      root.__wrAttention.mark(next).then(function () {
        showPage("attention", "");
      }).catch(saveFailed);
    });
    else if (action === "reply-open") {
      if (existing) openReplies(existing.id);
    } else if (action === "reply-clear") {
      if (existing) clearWatch(existing, true);
    } else if (action === "open" && existing) openPanel(existing.id);
    else if (action === "complete" && existing) completeItem(existing.id);
  }

  var messageSummaryCard = null;
  var messageSummaryRun = 0;
  var inlineSummaryChat = "";
  var inlineSummaryCache = Object.create(null);
  var inlineSummaryPending = Object.create(null);
  var deferredInlineSummaries = Object.create(null);
  var inlineSummaryRetryAt = 0;
  var inlineSummaryFailures = 0;
  var translationChat = "";
  var translationCache = Object.create(null);
  var translationRetryAt = 0;
  var translationFailures = 0;
  var translationPending = Object.create(null);
  var replacementPreference = false;
  var replacementPrefsReady = false;
  var replacementPrefsRevision = 0;
  var replacementChat = "";
  var replacementEnabled = false;
  var replacementChecks = Object.create(null);
  var replacementVisit = 0;
  var refreshVoiceForVisit = false;
  var activeTranslationPopover = null;
  var activeTranslationAnchor = null;

  function closeTranslationPopover() {
    if (activeTranslationPopover && activeTranslationPopover.parentNode) activeTranslationPopover.parentNode.removeChild(activeTranslationPopover);
    activeTranslationPopover = null;
    activeTranslationAnchor = null;
  }

  // Settings can change while a chat is open. Apply them on the next visit.
  root.__whatrustReplacementPrefs = function (prefs) {
    replacementPrefsRevision++;
    replacementPreference = !!(prefs && prefs.replace_original);
    if (!replacementPrefsReady) {
      replacementEnabled = replacementPreference;
      replacementPrefsReady = true;
      refreshVoiceForVisit = true;
      schedule();
    }
  };
  var initialReplacementPrefsRevision = replacementPrefsRevision;
  invoke("voice_prefs").then(function (prefs) {
    if (replacementPrefsRevision === initialReplacementPrefsRevision) root.__whatrustReplacementPrefs(prefs);
  }).catch(function () {});

  function updateReplacementChat(chat) {
    if (replacementChat === chat) return;
    replacementChat = chat;
    replacementVisit++;
    replacementEnabled = replacementPreference;
    replacementChecks = Object.create(null);
    if (typeof root.__whatrustResetStoredVoiceChecks === "function") root.__whatrustResetStoredVoiceChecks();
    refreshVoiceForVisit = true;
    closeTranslationPopover();
  }
  root.__whatrustReplacementChatChanged = function (id) {
    updateReplacementChat(normalizeChatId(id));
    schedule();
  };

  function translationCheckToken(id) {
    var token = messageToken(id);
    return /^true_/.test(id) && /_out$/.test(token) ? token.slice(0, -4) : token;
  }

  root.__whatrustVoiceReplacement = function (id, original, fallback) {
    var chat = openChatId();
    updateReplacementChat(chat);
    var messageChat = normalizeChatId(id);
    if (!replacementEnabled || !chat || !original || (messageChat && messageChat !== chat)) return { enabled: false };
    var key = chat + "\n" + translationCheckToken(id);
    var check = replacementChecks[key];
    if (!check || check.source !== original) {
      check = replacementChecks[key] = { source: original, translation: null };
      invoke("matching_translation", { chatId: chat, id: id, text: original }).then(function (result) {
        if (replacementChecks[key] !== check) return;
        check.translation = result || "";
        if (typeof root.__whatrustRepaintVoice === "function") root.__whatrustRepaintVoice(id);
      }).catch(function () { if (replacementChecks[key] === check) delete replacementChecks[key]; });
    }
    if (check.translation === null) return { enabled: true, translation: "" };
    var value = check.translation || "";
    if (!value.trim() || value.trim() === original.trim()) value = fallback || "";
    if (!value.trim() || value.trim() === original.trim() || new TextEncoder().encode(original).length > 20000) value = "";
    return { enabled: true, translation: value };
  };

  function translationBubbleWidth(row) {
    if (!row || typeof row.querySelector !== "function") return 0;
    var rowWidth = typeof row.getBoundingClientRect === "function" ? row.getBoundingClientRect().width : 0;
    var selectors = ['[data-testid="msg-container"]', ".message-in", ".message-out", ".copyable-text"];
    for (var i = 0; i < selectors.length; i++) {
      var bubble = row.querySelector(selectors[i]);
      if (!bubble || typeof bubble.getBoundingClientRect !== "function") continue;
      var width = bubble.getBoundingClientRect().width;
      if (width > 0 && (!rowWidth || width < rowWidth)) return Math.ceil(width);
    }
    return 0;
  }

  function translationRowId(row, chat) {
    var id = attr(row, "data-id");
    if (/^(?:true|false)_/.test(id)) return id;
    var recovered = typeof root.__whatrustVoiceMessageId === "function" ? root.__whatrustVoiceMessageId(row) : "";
    var recoveredToken = messageToken(recovered);
    if (normalizeChatId(recovered) === chat && (recoveredToken === id || recoveredToken === id + "_out")) {
      return (recovered.indexOf("true_") === 0 ? "true_" : "false_") + chat + "_" + id;
    }
    var model = loadedMessage(id);
    var mine = model && model.id && typeof model.id.fromMe === "boolean" ? model.id.fromMe : messageOutgoing(row, id);
    return (mine ? "true_" : "false_") + chat + "_" + id;
  }

  function restoreTranslationOriginal(card) {
    var original = card && card._wrOriginal;
    if (original) {
      original.style.display = card._wrOriginalDisplay || "";
      card._wrOriginal = null;
    }
  }

  function messageNodeText(node) {
    if (!node) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    if (tagIs(node, "img")) return attr(node, "data-plain-text") || attr(node, "alt");
    if (tagIs(node, "br")) return "\n";
    if (!node.childNodes) return String(node.textContent || "");
    var text = "";
    for (var i = 0; i < node.childNodes.length; i++) text += messageNodeText(node.childNodes[i]);
    return text;
  }

  function replacementSource(row, token) {
    var msg = loadedMessage(token);
    if (!msg) return null;
    var attrs = msg && msg.attributes || {};
    var type = msg && (msg.type || attrs.type);
    if (type !== "chat" && type !== "text") return null;
    var text = String(msg.body || attrs.body || "");
    var nodes = row.querySelectorAll ? row.querySelectorAll(".selectable-text") : [];
    if (!nodes.length && row.querySelector) {
      var first = row.querySelector(".selectable-text");
      if (first) nodes = [first];
    }
    var match = null;
    for (var i = 0; i < nodes.length; i++) {
      if (!text || messageNodeText(nodes[i]) !== text) continue;
      if (match) return null;
      match = nodes[i];
    }
    return match ? { text: text, node: match } : null;
  }

  function verifiedReplacement(row, chat, token, text) {
    var source = replacementSource(row, token);
    if (!source || !text || !text.trim() || text.trim() === source.text.trim()) return null;
    var key = chat + "\n" + token;
    var check = replacementChecks[key];
    if (!check || check.source !== source.text) {
      check = replacementChecks[key] = { source: source.text, translation: null };
      invoke("matching_translation", { chatId: chat, id: translationRowId(row, chat), text: source.text }).then(function (result) {
        if (replacementChecks[key] !== check) return;
        check.translation = result || "";
        schedule();
      }).catch(function () { if (replacementChecks[key] === check) delete replacementChecks[key]; });
    }
    if (check.translation !== text) return null;
    return source;
  }

  function addOriginalPopover(card, source) {
    card.onmouseenter = function () {
      closeTranslationPopover();
      if (!document.body) return;
      var popup = el("div", source.text);
      popup.setAttribute("dir", "auto");
      popup.setAttribute("data-wr-translation-original", "1");
      popup.style.cssText = "position:fixed;z-index:2147483647;min-width:180px;max-width:min(360px,80vw);max-height:40vh;overflow:auto;padding:8px 10px;border-radius:8px;background:#fff;color:#222;box-shadow:0 3px 14px #0005;white-space:pre-wrap;overflow-wrap:anywhere";
      popup.style.display = "block";
      document.body.appendChild(popup);
      var rect = card.getBoundingClientRect();
      activeTranslationPopover = popup;
      activeTranslationAnchor = card;
      var bounds = popup.getBoundingClientRect();
      popup.style.left = Math.max(8, Math.min(rect.left, root.innerWidth - bounds.width - 8)) + "px";
      popup.style.top = (rect.bottom + bounds.height <= root.innerHeight - 8
        ? rect.bottom : Math.max(8, rect.top - bounds.height)) + "px";
      popup.onmouseleave = function (event) {
        if (event && event.relatedTarget && card.contains(event.relatedTarget)) return;
        closeTranslationPopover();
      };
    };
    card.onmouseleave = function (event) {
      if (event && event.relatedTarget && activeTranslationPopover && activeTranslationPopover.contains(event.relatedTarget)) return;
      closeTranslationPopover();
    };
  }
  root.__whatrustTranslationPopover = addOriginalPopover;

  function paintTranslation(row, chat, token, text, loading) {
    if (!row || row.isConnected === false || messageToken(attr(row, "data-id")) !== token || openChatId() !== chat) return;
    var rowChat = normalizeChatId(attr(row, "data-id"));
    if (rowChat && rowChat !== chat) return;
    var model = loadedMessage(token);
    var kind = model && (model.type || (model.attributes && model.attributes.type));
    if (!kind && row.querySelector && row.querySelector('[data-wr-voice], [data-icon="audio-play"], [data-testid="audio-player"]')) kind = "audio";
    if (replacementEnabled && !loading && (kind === "ptt" || kind === "audio")) {
      var oldVoiceCard = row._wrTranslationCard;
      if (oldVoiceCard && oldVoiceCard.parentNode) oldVoiceCard.parentNode.removeChild(oldVoiceCard);
      row._wrTranslationCard = null;
      var voiceId = serializedOf(model && model.id) || translationRowId(row, chat);
      if (typeof root.__whatrustShowStoredVoice === "function") root.__whatrustShowStoredVoice(voiceId, row, true);
      return;
    }
    var card = row._wrTranslationCard || null;
    if (card && card.isConnected === false) {
      restoreTranslationOriginal(card);
      card = null;
    }
    var children = row.children || [];
    for (var i = 0; i < children.length; i++) {
      if (attr(children[i], "data-wr-translation")) { card = children[i]; break; }
    }
    var source = replacementEnabled && !loading ? verifiedReplacement(row, chat, token, text) : null;
    if (card) restoreTranslationOriginal(card);
    if (replacementEnabled && !loading && !source) {
      if (activeTranslationAnchor === card) closeTranslationPopover();
      if (card && card.parentNode) card.parentNode.removeChild(card);
      return;
    }
    if (!card) {
      card = el("div");
      card.setAttribute("role", "status");
      card.setAttribute("dir", "auto");
      card.style.cssText = "margin-top:6px;padding:8px 10px;border-radius:8px;background:rgba(180,220,255,0.7);color:#12324a;font:13px/1.4 system-ui;white-space:pre-wrap;overflow-wrap:anywhere;box-sizing:border-box;width:fit-content";
      card.addEventListener("pointerdown", function (event) { event.stopPropagation(); });
      card.addEventListener("click", function (event) { event.stopPropagation(); });
      row.appendChild(card);
    }
    if (!replacementEnabled && card.parentNode !== row) {
      row.appendChild(card);
      card.style.marginTop = "6px";
    }
    if (!replacementEnabled && card._wrPopoverSource) {
      card._wrPopoverSource = null;
      card._wrTranslationText = null;
      card.onmouseenter = null;
      card.onmouseleave = null;
    }
    row._wrTranslationCard = card;
    card.setAttribute("data-wr-translation", token);
    card.setAttribute("data-wr-translation-chat", chat);
    var bubbleWidth = translationBubbleWidth(row);
    card.style.maxWidth = bubbleWidth ? "min(100%, " + bubbleWidth + "px)" : "min(80%, 32rem)";
    card.style.marginLeft = messageOutgoing(row, attr(row, "data-id")) ? "auto" : "0";
    card.style.alignSelf = messageOutgoing(row, attr(row, "data-id")) ? "flex-end" : "flex-start";
    var labelText = L("Tradução", "Translation");
    if (card._wrTranslationText !== text || card._wrTranslationLoading !== loading || card._wrTranslationLabel !== labelText) {
      if (activeTranslationAnchor === card) closeTranslationPopover();
      card.replaceChildren();
      card._wrPopoverSource = null;
      if (!loading) {
        var label = el("div", labelText);
        label.style.fontStyle = "italic";
        card.appendChild(label);
      }
      card.appendChild(el("div", text));
      card._wrTranslationText = text;
      card._wrTranslationLoading = loading;
      card._wrTranslationLabel = labelText;
    }
    if (source) {
      if (source.node.parentNode && card.parentNode !== source.node.parentNode) {
        source.node.parentNode.insertBefore(card, source.node.nextSibling);
        card.style.marginTop = "0";
      }
      card._wrOriginal = source.node;
      card._wrOriginalDisplay = source.node.style.display;
      source.node.style.display = "none";
      if (card._wrPopoverSource !== source.text) {
        if (activeTranslationAnchor === card) closeTranslationPopover();
        addOriginalPopover(card, source);
        card._wrPopoverSource = source.text;
      }
    }
  }

  function paintSavedTranslations() {
    if (activeTranslationAnchor && activeTranslationAnchor.isConnected === false) closeTranslationPopover();
    var main = document.getElementById("main");
    var chat = openChatId();
    updateReplacementChat(chat);
    if (!main || !main.querySelectorAll || !chat) return;
    if (translationChat !== chat) {
      translationChat = chat;
      translationCache = Object.create(null);
      translationFailures = 0;
      translationRetryAt = 0;
    }
    var cache = translationCache;
    var rows = main.querySelectorAll("[data-id]");
    var loaded = null;
    var ids = [];
    for (var i = 0; i < rows.length; i++) {
      var id = attr(rows[i], "data-id");
      var token = messageToken(id);
      if (!token || id.length > 180) continue;
      var prior = rows[i]._wrTranslationCard;
      if (prior && (attr(prior, "data-wr-translation") !== token || attr(prior, "data-wr-translation-chat") !== chat)) {
        if (activeTranslationAnchor === prior) closeTranslationPopover();
        restoreTranslationOriginal(prior);
        if (prior.parentNode) prior.parentNode.removeChild(prior);
        rows[i]._wrTranslationCard = null;
      }
      var children = rows[i].children || [];
      for (var j = children.length - 1; j >= 0; j--) {
        var saved = attr(children[j], "data-wr-translation");
        if (saved && (saved !== token || attr(children[j], "data-wr-translation-chat") !== chat) && children[j].parentNode) { restoreTranslationOriginal(children[j]); children[j].parentNode.removeChild(children[j]); }
      }
      var rowChat = normalizeChatId(id);
      if (rowChat && rowChat !== chat) continue;
      if (typeof root.__whatrustPruneVoiceRow === "function") root.__whatrustPruneVoiceRow(rows[i]);
      var storedVisitKey = replacementVisit + "\n" + token;
      if (replacementEnabled && rows[i]._wrStoredVoiceVisit !== storedVisitKey) {
        if (!loaded) loaded = loadedMessagesByToken();
        var voiceModel = loaded.get(tokenBase(token));
        var voiceKind = voiceModel && (voiceModel.type || (voiceModel.attributes && voiceModel.attributes.type));
        if (!voiceKind && rows[i].querySelector && rows[i].querySelector('[data-wr-voice], [data-icon="audio-play"], [data-testid="audio-player"]')) voiceKind = "audio";
        if ((voiceKind === "ptt" || voiceKind === "audio") && typeof root.__whatrustShowStoredVoice === "function") {
          rows[i]._wrStoredVoiceVisit = storedVisitKey;
          var storedVoiceId = serializedOf(voiceModel && voiceModel.id) || translationRowId(rows[i], chat);
          root.__whatrustShowStoredVoice(storedVoiceId, rows[i], false);
        }
      }
      if (translationPending[chat + "\n" + token]) continue;
      if (typeof cache[token] === "string") paintTranslation(rows[i], chat, token, cache[token], false);
      else if (!(token in cache) && ids.length < 200 && Date.now() >= translationRetryAt) { cache[token] = null; ids.push(translationRowId(rows[i], chat)); }
    }
    if (!ids.length) return;
    invoke("message_translations", { chatId: chat, ids: ids }).then(function (found) {
      if (cache !== translationCache || chat !== translationChat) return;
      translationFailures = 0;
      translationRetryAt = 0;
      Object.keys(found || {}).forEach(function (token) {
        if (cache[token] === null && !translationPending[chat + "\n" + token]) cache[token] = found[token];
      });
      schedule();
    }).catch(function () {
      if (cache !== translationCache || chat !== translationChat) return;
      ids.forEach(function (id) { var token = messageToken(id); if (cache[token] === null) delete cache[token]; });
      // Without a pause a failing lookup is repeated on every repaint.
      translationFailures += 1;
      var delay = Math.min(30000, 5000 * translationFailures);
      translationRetryAt = Date.now() + delay;
      if (translationFailures <= 3) setTimeout(schedule, delay);
    });
  }

  function translateMessage(extract) {
    var chat = chatForMark(extract.chat_id, "");
    var token = extract.msg_token || messageToken(extract.msg_id);
    if (!chat || !token || openChatId() !== chat) return;
    var pendingKey = chat + "\n" + token;
    if (translationPending[pendingKey]) return;
    translationPending[pendingKey] = true;
    var translated = false;
    paintTranslation(extract.summary_row, chat, token, L("Traduzindo…", "Translating…"), true);
    var source;
    if (extract.kind === "voice") {
      source = typeof root.__whatrustVoiceTranscript === "function"
        ? root.__whatrustVoiceTranscript(extract.msg_id, extract.summary_row)
        : Promise.reject(new Error("no_transcript"));
    } else {
      source = Promise.resolve(extract.summary_text || extract.snippet || "");
    }
    Promise.resolve(source).then(function (text) {
      if (!text || !text.trim()) throw new Error("no_text");
      var rowId = extract.summary_row && messageToken(attr(extract.summary_row, "data-id")) === token
        ? translationRowId(extract.summary_row, chat) : extract.msg_id;
      return invoke("translate_message", { chatId: chat, id: rowId, text: text });
    }).then(function (translation) {
      delete replacementChecks[chat + "\n" + translationCheckToken(extract.msg_id)];
      if (translationChat === chat) translationCache[token] = translation;
      paintTranslation(extract.summary_row, chat, token, translation, false);
      translated = true;
      if (typeof root.__whatrustOfferAutoTranslate === "function") root.__whatrustOfferAutoTranslate(chat);
    }).catch(function () {
      paintTranslation(extract.summary_row, chat, token, L("Não foi possível traduzir. Verifique a transcrição e o provedor de IA.", "Could not translate. Check transcription and the AI provider."), true);
    }).then(function () {
      delete translationPending[pendingKey];
      // The original row may have been recycled while the provider was working.
      // Repaint the currently visible rows after removing the pending guard.
      if (translated) schedule();
    });
  }

  root.__whatrustTranslationChanged = function (chat, id, translation) {
    if (chat !== translationChat) return;
    var token = messageToken(id);
    delete replacementChecks[chat + "\n" + translationCheckToken(id)];
    if (token) translationCache[token] = translation;
    schedule();
  };

  function paintInlineSummary(row, chat, token, value, loading) {
    if (!row || row.isConnected === false || messageToken(attr(row, "data-id")) !== token) return;
    var key = chat + "\n" + token;
    if (typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy()) {
      var deferred = deferredInlineSummaries[key];
      if (!deferred) {
        deferred = deferredInlineSummaries[key] = {};
        (function waitForMenu() {
          if (deferredInlineSummaries[key] !== deferred) return;
          if (typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy()) {
            setTimeout(waitForMenu, 250);
            return;
          }
          delete deferredInlineSummaries[key];
          paintInlineSummary(deferred.row, chat, token, deferred.value, deferred.loading);
        })();
      }
      deferred.row = row;
      deferred.value = value;
      deferred.loading = loading;
      return;
    }
    delete deferredInlineSummaries[key];
    var rowChat = normalizeChatId(attr(row, "data-id"));
    var activeChat = openChatId();
    if ((rowChat && rowChat !== chat) || (activeChat && activeChat !== chat) || (!rowChat && activeChat !== chat)) return;
    var card = null;
    var children = row.children || [];
    for (var i = 0; i < children.length; i++) {
      if (attr(children[i], "data-wr-message-summary")) { card = children[i]; break; }
    }
    if (!card) {
      card = el("div");
      card.setAttribute("data-wr-message-summary", token);
      card.setAttribute("dir", "auto");
      card.setAttribute("role", "status");
      card.style.cssText = "margin-top:6px;padding:8px 10px;border-radius:8px;background:rgba(255,196,120,0.9);color:#3a2415;font:700 13px/1.4 system-ui;white-space:pre-wrap";
      card.addEventListener("pointerdown", function (event) { event.stopPropagation(); });
      card.addEventListener("click", function (event) { event.stopPropagation(); });
      row.appendChild(card);
    }
    card.setAttribute("data-wr-message-summary", token);
    card.setAttribute("data-wr-summary-chat", chat);
    var text = loading ? value : L("Resumo", "Summary") + "\n" + value;
    if (card.textContent !== text) card.textContent = text;
  }

  function paintSavedMessageSummaries() {
    var main = document.getElementById("main");
    var chat = openChatId();
    if (!main || !main.querySelectorAll || !chat) {
      inlineSummaryChat = "";
      inlineSummaryCache = Object.create(null);
      inlineSummaryRetryAt = 0;
      inlineSummaryFailures = 0;
      return;
    }
    if (inlineSummaryChat !== chat) {
      inlineSummaryChat = chat;
      inlineSummaryCache = Object.create(null);
      inlineSummaryRetryAt = 0;
      inlineSummaryFailures = 0;
    }
    var cache = inlineSummaryCache;
    var rows = main.querySelectorAll("[data-id]");
    var ids = [];
    for (var i = 0; i < rows.length; i++) {
      var id = attr(rows[i], "data-id");
      var token = messageToken(id);
      if (!token || id.length > 180) continue;
      var children = rows[i].children || [];
      for (var j = children.length - 1; j >= 0; j--) {
        var savedToken = attr(children[j], "data-wr-message-summary");
        if (savedToken && (savedToken !== token || attr(children[j], "data-wr-summary-chat") !== chat) && children[j].parentNode) children[j].parentNode.removeChild(children[j]);
      }
      var rowChat = normalizeChatId(id);
      if (rowChat && rowChat !== chat) continue;
      if (inlineSummaryPending[chat + "\n" + token]) continue;
      if (typeof cache[token] === "string") paintInlineSummary(rows[i], chat, token, cache[token], false);
      else if (!(token in cache) && ids.length < 200 && Date.now() >= inlineSummaryRetryAt) { cache[token] = null; ids.push(id); }
    }
    if (!ids.length) return;
    invoke("message_summaries", { chatId: chat, ids: ids }).then(function (found) {
      if (cache !== inlineSummaryCache || chat !== inlineSummaryChat) return;
      inlineSummaryFailures = 0;
      inlineSummaryRetryAt = 0;
      Object.keys(found || {}).forEach(function (token) {
        if (cache[token] === null && !inlineSummaryPending[chat + "\n" + token]) cache[token] = found[token];
      });
      schedule();
    }).catch(function () {
      if (cache !== inlineSummaryCache || chat !== inlineSummaryChat) return;
      ids.forEach(function (id) { var token = messageToken(id); if (cache[token] === null) delete cache[token]; });
      inlineSummaryFailures += 1;
      var delay = Math.min(30000, 5000 * inlineSummaryFailures);
      inlineSummaryRetryAt = Date.now() + delay;
      if (inlineSummaryFailures <= 3) setTimeout(schedule, delay);
    });
  }
  function showMessageSummary(text, settings) {
    if (!messageSummaryCard) {
      messageSummaryCard = el("div");
      messageSummaryCard.id = "__whatrust_message_summary";
      messageSummaryCard.setAttribute("role", "region");
      messageSummaryCard.setAttribute("aria-label", L("Resumo da mensagem", "Message summary"));
      messageSummaryCard.setAttribute("dir", "auto");
      messageSummaryCard.style.cssText = "position:fixed;top:72px;right:16px;z-index:100005;width:min(380px,calc(100vw - 32px));max-height:60vh;overflow:auto;box-sizing:border-box;padding:16px;border-radius:14px;background:var(--panel-background,#fff);color:var(--primary,#111);box-shadow:0 12px 28px #0006;font:14px/1.5 system-ui";
      document.documentElement.appendChild(messageSummaryCard);
    }
    messageSummaryCard.replaceChildren();
    messageSummaryCard.style.display = "block";
    var palette = themePalette(themeDark());
    messageSummaryCard.style.background = palette.popup.bg;
    messageSummaryCard.style.color = palette.popup.fg;
    messageSummaryCard.style.border = palette.popup.border;
    messageSummaryCard.style.colorScheme = themeDark() ? "dark" : "light";
    var body = el("div", text);
    body.setAttribute("role", "status");
    body.style.whiteSpace = "pre-wrap";
    messageSummaryCard.appendChild(body);
    var row = el("div");
    row.style.cssText = "display:flex;gap:8px;margin-top:12px";
    if (settings) {
      var open = el("button", L("Abrir configurações", "Open settings"));
      open.type = "button";
      open.style.cssText = "padding:6px 10px;border-radius:6px;cursor:pointer;font:inherit";
      open.addEventListener("click", function () { invoke("open_app_panel").catch(saveFailed); });
      row.appendChild(open);
    }
    var close = el("button", L("Fechar", "Close"));
    close.type = "button";
    close.style.cssText = "padding:6px 10px;border-radius:6px;cursor:pointer;font:inherit";
    close.addEventListener("click", function () { messageSummaryRun++; messageSummaryCard.style.display = "none"; });
    row.appendChild(close);
    messageSummaryCard.appendChild(row);
  }

  function summarizeMessage(extract) {
    var run = ++messageSummaryRun;
    var pendingKey = "";
    if (messageSummaryCard) messageSummaryCard.style.display = "none";
    invoke("voice_prefs").then(function (prefs) {
      if (run !== messageSummaryRun) return null;
      var selectedChat = chatForMark(extract.chat_id, "");
      var activeChat = openChatId();
      if (selectedChat && activeChat && selectedChat !== activeChat) return null;
      if (extract.kind === "voice" && !prefs.enabled) {
        showMessageSummary(L("Ative a transcrição de voz e configure um provedor de IA em Configurações → Transcrição para resumir esta mensagem.", "Enable voice transcription and configure an AI provider in Settings → Transcription to summarize this message."), true);
        return null;
      }
      if (!prefs.summary_configured) {
        showMessageSummary(L("Configure um provedor de IA em Configurações → Transcrição para resumir mensagens.", "Set up an AI provider in Settings → Transcription to summarize messages."), true);
        return null;
      }
      if (extract.kind === "voice") {
        if (typeof root.__whatrustVoiceSummarize !== "function") throw new Error("no_transcript");
        return root.__whatrustVoiceSummarize(extract.msg_id, extract.summary_row);
      }
      var text = extract.summary_text || extract.snippet || "";
      if (!text.trim()) throw new Error("no_text");
      var chat = chatForMark(extract.chat_id, "");
      if (!chat) throw new Error("no_chat");
      pendingKey = chat + "\n" + extract.msg_token;
      if (inlineSummaryPending[pendingKey]) { pendingKey = ""; return null; }
      inlineSummaryPending[pendingKey] = true;
      paintInlineSummary(extract.summary_row, chat, extract.msg_token, L("Resumindo…", "Summarizing…"), true);
      return invoke("summarize_message", { chatId: chat, id: extract.msg_id, text: text });
    }).then(function (summary) {
      if (pendingKey) delete inlineSummaryPending[pendingKey];
      if (summary == null || extract.kind === "voice") return;
      if (inlineSummaryChat === chatForMark(extract.chat_id, "")) inlineSummaryCache[extract.msg_token] = summary;
      paintInlineSummary(extract.summary_row, chatForMark(extract.chat_id, ""), extract.msg_token, summary, false);
      schedule();
    }).catch(function (err) {
      if (pendingKey) delete inlineSummaryPending[pendingKey];
      if (run !== messageSummaryRun && !pendingKey) return;
      var reason = String(err && err.message || err);
      var failedChat = chatForMark(extract.chat_id, "");
      var message = reason.indexOf("no_text") !== -1 ? L("Não foi possível encontrar o texto desta mensagem.", "Could not find the text of this message.") : L("Não foi possível resumir esta mensagem. Verifique a transcrição e o provedor de IA.", "Could not summarize this message. Check transcription and your AI provider.");
      if (extract.kind !== "voice" && failedChat) {
        if (pendingKey && inlineSummaryChat === failedChat) inlineSummaryCache[extract.msg_token] = null;
        paintInlineSummary(extract.summary_row, failedChat, extract.msg_token, message, true);
      }
      if (reason.indexOf("no_key") !== -1 || reason.indexOf("cli_missing") !== -1) {
        var activeChat = openChatId();
        if (run === messageSummaryRun && (!failedChat || !activeChat || failedChat === activeChat)) {
          showMessageSummary(L("Configure um provedor de IA em Configurações → Transcrição para resumir mensagens.", "Set up an AI provider in Settings → Transcription to summarize messages."), true);
        }
      } else if (extract.kind === "voice" || !failedChat) {
        var currentChat = openChatId();
        if (!failedChat || !currentChat || failedChat === currentChat) showMessageSummary(message);
      }
    });
  }

  function completeItem(id) {
    invoke("todo_toggle_done", { id: id, done: true }).then(function (snapshot) {
      applyState(snapshot);
      showToast(L("Tarefa concluída.", "Task completed."), {
        label: L("Desfazer", "Undo"),
        fn: function () { invoke("todo_toggle_done", { id: id, done: false }).then(applyState).catch(saveFailed); },
      });
    }).catch(saveFailed);
  }

  function runMenuNode(node, event) {
    if (!node || node.getAttribute("data-wr-fired") === "1") return;
    var action = node.getAttribute("data-wr-todo-action");
    if (!action || !pending || !pending.extract) return;
    var extract = pending.extract;
    node.setAttribute("data-wr-fired", "1");
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    var id = node.getAttribute("data-wr-todo-item-id");
    var existing = id ? matchingMenuItems(extract).find(function (item) { return item.id === id; }) : null;
    runMenuAction(action, extract, existing, { chat: pending.chat, identity: pending.identity });
  }

  function ensureCompanion() {
    if (companion) return;
    companion = el("div");
    companion.id = "__whatrust_todo_menu";
    companion.style.cssText = "position:fixed;z-index:100003;display:none;box-sizing:border-box;overflow:auto;box-shadow:0 12px 28px #0006;margin:0;border:0;padding:0";
    document.documentElement.appendChild(companion);
  }

  function presentCompanion() {
    companion.style.display = "block";
    companion.style.margin = "0";
    companion.style.border = "0";
  }

  function hideCompanion() {
    companionKey = "";
    if (!companion) return;
    companion.style.display = "none";
  }

  function fillCompanion(matches, extract) {
    companion.replaceChildren();
    pendingMenuActions(extract, matches).forEach(function (entry) {
      var button = el("button");
      button.type = "button";
      button.style.cssText = "display:flex;align-items:center;gap:10px;width:100%;text-align:start;padding:10px 14px;border:0;border-top:1px solid #8696a033;background:transparent;color:inherit;font:14px system-ui;cursor:pointer";
      button.innerHTML = menuIcon(entry.action);
      button.appendChild(document.createTextNode(entry.label));
      button.setAttribute("data-wr-todo-menu", "1");
      button.setAttribute("data-wr-todo-action", entry.action);
      if (entry.item) button.setAttribute("data-wr-todo-item-id", entry.item.id);
      companion.appendChild(button);
    });
  }

  // Keep in step with summary.js. Stacking on the menu covers its rows
  // whenever the menu is tall or close to the top or bottom of the window.
  function placeBesideMenu(rect, prefWidth, height, viewW, viewH) {
    var gap = 8;
    viewW = Math.max(1, +viewW || 800);
    viewH = Math.max(1, +viewH || 800);
    var margin = Math.min(8, Math.floor((Math.min(viewW, viewH) - 1) / 2));
    var minWidth = 140;
    var leftEdge = +rect.left || 0;
    var topEdge = +rect.top || 0;
    var rightEdge = rect.right != null ? +rect.right : leftEdge + (+rect.width || 0);
    var bottomEdge = rect.bottom != null ? +rect.bottom : topEdge + (+rect.height || 0);
    var spaceLeft = leftEdge - gap - margin;
    var spaceRight = viewW - margin - (rightEdge + gap);
    var maxHeight = Math.max(1, viewH - margin * 2);
    height = Math.min(Math.max(+height || 48, 1), maxHeight);
    prefWidth = Math.min(Math.max(+prefWidth || 240, 1), Math.max(1, viewW - margin * 2));
    var sides = spaceRight >= spaceLeft
      ? [{ side: "right", room: spaceRight }, { side: "left", room: spaceLeft }]
      : [{ side: "left", room: spaceLeft }, { side: "right", room: spaceRight }];
    function boxFor(side, width) {
      var left = side === "right" ? rightEdge + gap : leftEdge - gap - width;
      var top = topEdge;
      if (top + height > viewH - margin) top = viewH - margin - height;
      if (top < margin) top = margin;
      return { left: left, top: top, width: width, height: height, side: side };
    }
    function onScreen(place) {
      return place.left >= margin - 0.5
        && place.left + place.width <= viewW - margin + 0.5
        && place.top >= margin - 0.5
        && place.top + place.height <= viewH - margin + 0.5;
    }
    function hitsMenu(place) {
      return place.left < rightEdge && place.left + place.width > leftEdge
        && place.top < bottomEdge && place.top + place.height > topEdge;
    }
    var chosen = null;
    for (var i = 0; i < sides.length; i++) {
      if (sides[i].room < minWidth) continue;
      var place = boxFor(sides[i].side, Math.min(prefWidth, sides[i].room));
      if (onScreen(place) && !hitsMenu(place)) {
        chosen = place;
        break;
      }
    }
    if (!chosen) {
      var stackedWidth = Math.min(prefWidth, viewW - margin * 2);
      var stackedLeft = Math.max(margin, Math.min(leftEdge, viewW - margin - stackedWidth));
      var below = { left: stackedLeft, top: bottomEdge + gap, width: stackedWidth, height: height, side: "below" };
      var above = { left: stackedLeft, top: topEdge - gap - height, width: stackedWidth, height: height, side: "above" };
      if (onScreen(below) && !hitsMenu(below)) chosen = below;
      else if (onScreen(above) && !hitsMenu(above)) chosen = above;
    }
    if (!chosen) {
      var room = Math.max(0, sides[0].room);
      if (room >= Math.min(80, prefWidth)) {
        chosen = boxFor(sides[0].side, Math.min(prefWidth, room));
      } else {
        // When the native menu fills the window, keep the actions usable even
        // though some overlap is unavoidable.
        chosen = { left: Math.max(margin, Math.min(leftEdge, viewW - margin - prefWidth)),
          top: Math.max(margin, Math.min(topEdge, viewH - margin - height)),
          width: prefWidth, height: height, side: "overlap" };
      }
    }
    // The anchor itself may already be outside the viewport after a resize.
    chosen.left = Math.max(margin, Math.min(chosen.left, viewW - margin - chosen.width));
    chosen.top = Math.max(margin, Math.min(chosen.top, viewH - margin - chosen.height));
    return {
      left: Math.round(chosen.left),
      top: Math.round(chosen.top),
      width: Math.round(chosen.width),
      height: Math.round(chosen.height),
      side: chosen.side,
    };
  }

  function moveCompanion(rect) {
    var viewW = root.innerWidth || 800;
    var viewH = root.innerHeight || 800;
    var pref = 280;
    companion.style.maxHeight = Math.max(1, viewH - 16) + "px";
    companion.style.overflowY = "auto";
    companion.style.width = pref + "px";
    presentCompanion();
    var height = companion.offsetHeight || 88;
    var place = placeBesideMenu(rect, pref, height, viewW, viewH);
    if (place.width !== pref) {
      companion.style.width = place.width + "px";
      height = companion.offsetHeight || height;
      place = placeBesideMenu(rect, place.width, height, viewW, viewH);
    }
    companion.style.width = place.width + "px";
    companion.style.left = place.left + "px";
    companion.style.top = place.top + "px";
    companion.style.maxHeight = place.height + "px";
    companion.style.borderRadius = "12px";
  }

  function showCompanion(menu, extract) {
    ensureCompanion();
    var matches = matchingMenuItems(extract);
    var key = menuKey(matches, extract);
    if (companionKey !== key) {
      companionKey = key;
      fillCompanion(matches, extract);
    }
    var rect = rectOf(menu);
    if (!rect) return;
    moveCompanion(rect);
    paintCompanion(menu);
  }

  function menuKey(matches, extract) {
    return JSON.stringify([extract.msg_token || extract.msg_id, matches.map(function (item) {
      return [item.id, item.kind, item.title];
    })]);
  }

  function paintCompanion(menu) {
    if (!companion) return;
    var colors = themePalette(themeDark());
    var bg = colors.popup.bg;
    if (menu) {
      try {
        var color = getComputedStyle(menu).backgroundColor;
        if (themeFromColor(color)) bg = color;
      } catch (e) {}
    }
    companion.style.background = bg;
    companion.style.color = colors.popup.fg;
    companion.style.border = colors.popup.border;
    companion.style.colorScheme = themeDark() ? "dark" : "light";
  }

  function locateMenu() {
    if (!pending) return null;
    var point = { x: pending.x, y: pending.y };
    var best = findMenu(document.body, point);
    var bestScore = best ? menuScore(best, point) : -1;
    for (var n = 0; n < recentNodes.length; n++) {
      var cur = recentNodes[n];
      for (var d = 0; cur && d < 6; d++) {
        var score = menuScore(cur, point);
        if (score > bestScore) {
          best = cur;
          bestScore = score;
        }
        cur = cur.parentElement;
      }
    }
    return best;
  }

  function showCompanionAtPoint() {
    if (!pending) return;
    ensureCompanion();
    var extract = pending.extract;
    var matches = matchingMenuItems(extract);
    var key = "point:" + menuKey(matches, extract);
    if (companionKey !== key) {
      companionKey = key;
      fillCompanion(matches, extract);
    }
    var viewW = root.innerWidth || 800;
    var viewH = root.innerHeight || 800;
    var margin = Math.min(8, Math.floor((Math.min(viewW, viewH) - 1) / 2));
    var width = Math.min(240, Math.max(1, viewW - margin * 2));
    companion.style.width = width + "px";
    companion.style.maxHeight = Math.max(1, viewH - margin * 2) + "px";
    presentCompanion();
    var height = Math.min(companion.offsetHeight || 88, Math.max(1, viewH - margin * 2));
    companion.style.left = Math.max(margin, Math.min(pending.x, viewW - width - margin)) + "px";
    companion.style.top = Math.max(margin, Math.min(pending.y, viewH - height - margin)) + "px";
    companion.style.borderRadius = "12px";
    paintCompanion(null);
  }

  function syncMenu() {
    if (!pending) return;
    var menu = locateMenu();
    if (!menu) {
      var companionOpen = companion && companion.style.display !== "none";
      if (pending.fallback && !menuFound && (companionOpen || Date.now() - pending.at > 350)) showCompanionAtPoint();
      return;
    }
    if (!menuFound && !menuFoundLogged) {
      menuFoundLogged = true;
      crumb("todo: message menu found");
    }
    menuFound = true;
    if (companion && companion.style.display !== "none") {
      showCompanion(menu, pending.extract);
      return;
    }
    var request = pending;
    setTimeout(function () {
      if (pending !== request) return;
      var current = locateMenu();
      if (!current) return;
      showCompanion(current, pending.extract);
    }, 0);
  }

  function stopMenuWatch() {
    pending = null;
    menuFound = false;
    if (typeof root.__whatrustMenuHold === "function") root.__whatrustMenuHold("todo", false);
    else root.__whatrustMenuHold = false;
    recentNodes = [];
    clearTimeout(menuTimer);
    menuTimer = 0;
    if (menuObserver) {
      menuObserver.disconnect();
      menuObserver = null;
    }
    hideCompanion();
  }

  function armMenuWatch(extract, x, y, fallback) {
    if (!extract) return;
    hideCompanion();
    pending = { extract: extract, at: Date.now(), x: x, y: y, fallback: !!fallback,
      chat: openChatId(), identity: typeof root.__wrMediaAccountIdentity === "function" ? root.__wrMediaAccountIdentity() : "" };
    menuFound = false;
    menuGone = 0;
    if (typeof root.__whatrustMenuHold === "function") root.__whatrustMenuHold("todo", true);
    else root.__whatrustMenuHold = true;
    recentNodes = [];
    if (!menuObserver && typeof MutationObserver === "function") {
      menuObserver = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          var added = records[i].addedNodes || [];
          for (var j = 0; j < added.length; j++) {
            if (added[j] && added[j].nodeType === 1) recentNodes.push(added[j]);
          }
        }
        if (recentNodes.length > 40) recentNodes = recentNodes.slice(-40);
        syncMenu();
      });
      menuObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
    syncMenu();
    clearTimeout(menuTimer);
    (function pump() {
      if (!pending) return;
      var age = Date.now() - pending.at;
      syncMenu();
      if (!pending) return;
      if (!menuFound && pending.fallback && age > 400 && !menuMissLogged) {
        menuMissLogged = true;
        crumb("todo: message menu not found; showing actions at the cursor");
      }
      if (!menuFound && !pending.fallback && age > 2200) {
        if (!menuMissLogged) {
          menuMissLogged = true;
          crumb("todo: message menu not found");
        }
        stopMenuWatch();
        return;
      }
      if (age > 30000 || (!menuFound && age > 12000)) {
        stopMenuWatch();
        return;
      }
      if (menuFound && !locateMenu()) {
        menuGone += 1;
        if (menuGone < 3) {
          menuTimer = setTimeout(pump, 120);
          return;
        }
        stopMenuWatch();
        return;
      } else menuGone = 0;
      menuTimer = setTimeout(pump, 120);
    })();
  }

  function isOurControl(node) {
    var cur = node;
    for (var i = 0; cur && i < 8; i++) {
      if (attr(cur, "data-wr-todo-badge") || attr(cur, "data-wr-todo-menu") || attr(cur, "data-wr-bookmark-card")) return true;
      if (cur.id && String(cur.id).indexOf("__whatrust_todo") === 0) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isRowMenuButton(node, row) {
    var cur = node;
    for (var i = 0; cur && cur !== row && i < 8; i++) {
      if (tagIs(cur, "button") || attr(cur, "role") === "button") {
        var rect = rectOf(cur);
        var rowRect = rectOf(row);
        if (!rect || !rowRect || rect.width > 48 || rect.height > 48) return false;
        if (rowRect.right - rect.right > 36) return false;
        if (rect.top - rowRect.top > 36) return false;
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function directBadge(row) {
    var kids = row && row.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (attr(kids[i], "data-wr-todo-badge")) return kids[i];
    }
    return null;
  }

  function paintMarkers() {
    var main = document.getElementById("main");
    if (!main || !main.querySelectorAll) return;
    var rows = main.querySelectorAll("[data-id]");
    var seen = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var token = messageToken(attr(row, "data-id"));
      var rowId = attr(row, "data-id");
      var choice = markerChoice(
        tracked[rowId] || tracked[token],
        openTracked[rowId] || openTracked[token],
        watchOpen[rowId] || watchOpen[token]
      );
      var item = choice.item;
      var replyOnly = choice.replies;
      var badge = directBadge(row);
      if (!item) {
        if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
        continue;
      }
      var mark = item.done ? "done" : replyOnly ? (item.kind === "owe" ? "owe" : "waiting") : "task";
      var tone = item.fired && !item.done ? "#d34545" : replyOnly ? "#53bdeb" : "#1daa61";
      var label = replyOnly
        ? (item.kind === "owe" ? L("Devo uma resposta", "I owe a reply") : L("Esperando resposta", "Waiting on them"))
        : (item.done ? L("Tarefa concluída", "Completed task") : L("Tarefa", "Task"));
      if (!badge) {
        badge = el("button");
        badge.type = "button";
        badge.setAttribute("data-wr-todo-badge", item.id);
        badge.style.cssText = "position:absolute;left:2px;top:2px;z-index:3;width:18px;height:18px;border:0;border-radius:50%;background:" + tone + ";color:#042;font:12px/18px system-ui;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0";
        (function (node) {
          node.addEventListener("click", function (event) {
            event.preventDefault();
            event.stopPropagation();
            var id = node.getAttribute("data-wr-todo-badge");
            if (node.getAttribute("data-wr-todo-page") === "replies") openReplies(id);
            else openPanel(id);
          });
        })(badge);
        try {
          if (getComputedStyle(row).position === "static") row.style.position = "relative";
        } catch (e) {}
        row.appendChild(badge);
      }
      if (badge.getAttribute("data-wr-mark") !== mark) {
        badge.setAttribute("data-wr-mark", mark);
        badge.innerHTML = mark === "waiting"
          ? '<svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true"><circle cx="4.2" cy="9" r="1.25" fill="#042"/><circle cx="9" cy="9" r="1.25" fill="#042"/><circle cx="13.8" cy="9" r="1.25" fill="#042"/></svg>'
          : mark === "owe"
          ? '<svg viewBox="0 0 18 18" width="13" height="13" fill="none" stroke="#042" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6.5h6.2a2.4 2.4 0 0 1 0 4.8H7"/><path d="M8.6 9.2 6 11.8l2.6 2.6"/></svg>'
          : mark === "done" ? "✓" : "•";
      }
      badge.title = label;
      badge.setAttribute("aria-label", label);
      badge.style.background = tone;
      if (attr(badge, "data-wr-todo-badge") !== item.id) badge.setAttribute("data-wr-todo-badge", item.id);
      badge.setAttribute("data-wr-todo-page", replyOnly ? "replies" : "todo");
      seen.push(badge);
    }
    var marks = main.querySelectorAll("[data-wr-todo-badge]");
    for (var j = 0; j < marks.length; j++) {
      if (seen.indexOf(marks[j]) === -1 && marks[j].parentNode) marks[j].parentNode.removeChild(marks[j]);
    }
  }

  function findRow(item) {
    var main = document.getElementById("main");
    if (!main || !item || !item.message) return null;
    var chat = item.message.chat_id;
    if (chat && !sameWatchChat(chat, openChatId(), lookupChat)) return null;
    var rows = main.querySelectorAll("[data-id]");
    var id = item.message.msg_id;
    var token = tokenBase(item.message.msg_token || id);
    if (!token) return null;
    // The exact saved id wins. A bare row id carries no direction, so the
    // token alone must not decide between two messages that share it.
    var loose = null;
    for (var i = 0; i < rows.length; i++) {
      var data = attr(rows[i], "data-id");
      if (id && data === id) return rows[i];
      if (tokenBase(data) !== token) continue;
      if (rowMatchesMessage(rows[i], item)) return rows[i];
      if (!loose && !idParts(data)) loose = rows[i];
    }
    return loose;
  }

  function highlight(row) {
    if (!row) return;
    if (row.scrollIntoView) row.scrollIntoView({ block: "center", behavior: "smooth" });
    var previous = row.style.boxShadow;
    var marker = "inset 0 0 0 3px #1daa61";
    row.style.boxShadow = marker;
    var applied = row.style.boxShadow;
    setTimeout(function () { if (row.style.boxShadow === applied) row.style.boxShadow = previous; }, 2000);
  }

  function jumpIds(item) {
    var msg = item.message || {};
    var ids = [];
    if (msg.msg_id) ids.push(msg.msg_id);
    var token = tokenBase(msg.msg_token || msg.msg_id);
    if (msg.chat_id && token) {
      var saved = idParts(msg.msg_id);
      // Try the saved direction first. WA-JS has used both the suffixed and
      // the unsuffixed key for the same outgoing message, so both are tried.
      var directions = saved ? [saved.direction, saved.direction === "true" ? "false" : "true"] : ["false", "true"];
      directions.forEach(function (direction) {
        [token, token + "_out"].forEach(function (value) {
          var id = direction + "_" + msg.chat_id + "_" + value;
          if (ids.indexOf(id) === -1) ids.push(id);
        });
      });
    }
    return ids;
  }

  function resolvedChat(chat) {
    return lookupChat(chat) || chat;
  }

  var jumpSequence = 0;
  function newJump(chat) {
    return { sequence: ++jumpSequence, origin: openChatId(), target: chat,
      identity: typeof root.__wrMediaAccountIdentity === "function" ? root.__wrMediaAccountIdentity() : null };
  }

  function jumpAllowed(jump) {
    if (!jump || jump.sequence !== jumpSequence || root.__whatrustLocked) return false;
    if (jump.identity !== null && (!jump.identity || typeof root.__wrMediaAccountIdentity !== "function" || root.__wrMediaAccountIdentity() !== jump.identity)) return false;
    var current = openChatId();
    if (!current) return true;
    if (sameWatchChat(current, jump.target, lookupChat)) { jump.reached = true; return true; }
    return !jump.reached && sameWatchChat(current, jump.origin, lookupChat);
  }

  function openBottom(chat, jump) {
    jump = jump || newJump(chat);
    if (!jumpAllowed(jump)) return;
    var wpp = root.WPP;
    var id = resolvedChat(chat);
    if (!id || !wpp || !wpp.chat || typeof wpp.chat.openChatBottom !== "function") {
      showToast(L("Não foi possível abrir essa mensagem.", "Could not open that message."));
      return;
    }
    Promise.resolve().then(function () { if (jumpAllowed(jump)) return wpp.chat.openChatBottom(id); }).then(function (opened) {
      if (!jumpAllowed(jump)) return;
      if (opened === false) throw new Error("chat not opened");
      showToast(L("A conversa foi aberta. A mensagem não está mais no histórico local.", "The chat was opened. That message is no longer in local history."));
    }).catch(function () {
      if (jumpAllowed(jump)) showToast(L("Não foi possível abrir essa mensagem.", "Could not open that message."));
    });
  }

  function tryOpenAt(item, ids, index, jump) {
    if (!jumpAllowed(jump)) return;
    var chat = resolvedChat(item.message && item.message.chat_id);
    var wpp = root.WPP;
    if (!chat || !wpp || !wpp.chat || typeof wpp.chat.openChatAt !== "function" || index >= ids.length) {
      openBottom(chat, jump);
      return;
    }
    Promise.resolve().then(function () { if (jumpAllowed(jump)) return wpp.chat.openChatAt(chat, ids[index]); }).then(function (opened) {
      if (!jumpAllowed(jump)) return;
      if (opened === false) throw new Error("message not opened");
      setTimeout(function () {
        if (!jumpAllowed(jump)) return;
        var row = findRow(item);
        if (row) highlight(row);
      }, 500);
    }).catch(function () { if (jumpAllowed(jump)) tryOpenAt(item, ids, index + 1, jump); });
  }

  function openAttentionMessage(message) {
    jumpTo({ message: message }, true);
  }

  function openAttentionChat(chat) {
    openBottom(chat);
  }

  function jumpTo(item, keepPanelOpen) {
    if (root.__whatrustLocked) return;
    if (item && item.id && item.message && !ownsMessage(item.id)) {
      showToast(L("Esta mensagem não está disponível nesta conta do WhatsApp.", "This message is unavailable for the current WhatsApp account."));
      return;
    }
    var jump = newJump(item && item.message && item.message.chat_id);
    if (!jumpAllowed(jump)) return;
    if (!keepPanelOpen) closePanel();
    var row = findRow(item);
    if (row) {
      highlight(row);
      return;
    }
    if (!root.WPP || !root.WPP.isReady) {
      showToast(L("O WhatsApp ainda não está pronto.", "WhatsApp is not ready yet."));
      return;
    }
    tryOpenAt(item, jumpIds(item), 0, jump);
  }

  function showAlarms(alarms, summary) {
    lastAlarms = alarms || [];
    if (!alarmHost) {
      alarmHost = document.createElement("div");
      alarmHost.style.cssText = "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:100002;display:none;width:min(440px,calc(100vw - 24px))";
      alarmShadow = alarmHost.attachShadow({ mode: "open" });
      var style = el("style");
      style.textContent = popupCss() + ".card{border-radius:12px;padding:12px;margin:0 0 8px;font:14px/1.4 system-ui}.sub{margin-top:4px}.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}button{border:0;border-radius:8px;padding:6px 8px;cursor:pointer}.row.watch button{flex:1 1 calc(50% - 8px);text-align:center}.row.watch button.primary{flex:1 1 100%}";
      alarmShadow.appendChild(style);
      document.documentElement.appendChild(alarmHost);
    }
    paintTheme();
    var cards = alarmShadow.querySelectorAll(".card");
    for (var c = 0; c < cards.length; c++) cards[c].parentNode.removeChild(cards[c]);
    if (!lastAlarms.length) {
      alarmHost.style.display = "none";
      return;
    }
    alarmHost.style.display = "block";
    nudgeOffMeta(alarmHost);
    if (summary && lastAlarms.length > 1) {
      var intro = el("div");
      intro.className = "card";
      intro.textContent = L("Lembretes pendentes", "Pending reminders") + ": " + lastAlarms.length;
      alarmShadow.appendChild(intro);
    }
    lastAlarms.forEach(function (alarm) {
      var card = el("div");
      card.className = "card";
      var match = items.filter(function (item) { return item.id === alarm.id; })[0];
      var watchAlarm = (match && isWatch(match)) || alarm.kind === "waiting" || alarm.kind === "owe";
      var heading = alarm.title || L("Lembrete", "Reminder");
      if (alarm.kind === "waiting") heading = L("Ainda sem resposta", "Still waiting") + (alarm.chat_name ? ": " + alarm.chat_name : "");
      if (alarm.kind === "owe") heading = L("Você ainda deve uma resposta", "You still owe a reply") + (alarm.chat_name ? ": " + alarm.chat_name : "");
      var title = el("div", heading);
      var detail = null;
      if (watchAlarm && alarm.title && alarm.title !== heading) {
        detail = el("div", alarm.title);
        detail.className = "sub";
      }
      var row = el("div");
      row.className = watchAlarm ? "row watch" : "row";
      function act(label, primary, fn) {
        var button = el("button", label);
        button.type = "button";
        if (primary === "reply") button.className = "primary reply";
        else if (primary) button.className = "primary";
        button.addEventListener("click", fn);
        row.appendChild(button);
      }
      if (watchAlarm) {
        if (match && match.message) act(L("Abrir conversa", "Open chat"), "reply", function () { jumpTo(match); });
        act(L("1 h", "1 h"), false, function () {
          invoke("todo_snooze", { id: alarm.id, until_ms: Date.now() + 60 * 60000 }).then(applyState).catch(saveFailed);
        });
        act(L("Amanhã 9h", "Tomorrow 9am"), false, function () {
          invoke("todo_snooze", { id: alarm.id, until_ms: tomorrowMorning() }).then(applyState).catch(saveFailed);
        });
        act(alarm.kind === "owe" ? L("Já respondi", "I replied") : L("Eles responderam", "They replied"), false, function () {
          invoke("todo_toggle_done", { id: alarm.id, done: true }).then(applyState).catch(saveFailed);
        });
        act(L("Dispensar", "Dismiss"), false, function () {
          invoke("todo_dismiss_alarm", { id: alarm.id }).then(applyState).catch(saveFailed);
        });
      } else {
        act(L("10 min", "10 min"), false, function () {
          invoke("todo_snooze", { id: alarm.id, until_ms: Date.now() + 10 * 60000 }).then(applyState).catch(saveFailed);
        });
        act(L("1 h", "1 h"), false, function () {
          invoke("todo_snooze", { id: alarm.id, until_ms: Date.now() + 60 * 60000 }).then(applyState).catch(saveFailed);
        });
        act(L("Amanhã 9h", "Tomorrow 9am"), false, function () {
          invoke("todo_snooze", { id: alarm.id, until_ms: tomorrowMorning() }).then(applyState).catch(saveFailed);
        });
        act(L("Concluir", "Done"), true, function () {
          finishAlarm(match, alarm.id).then(applyState).catch(saveFailed);
        });
        act(L("Dispensar", "Dismiss"), false, function () {
          invoke("todo_dismiss_alarm", { id: alarm.id }).then(applyState).catch(saveFailed);
        });
        if (match && match.message) {
          act(L("Abrir", "Open"), false, function () { jumpTo(match); });
        }
      }
      if (detail) card.append(title, detail, row);
      else card.append(title, row);
      alarmShadow.appendChild(card);
    });
  }

  // Done on a repeating reminder finishes this occurrence and rolls to the
  // next. The check circle in the list still ends the series.
  function finishAlarm(item, id) {
    if (item && item.repeat && item.repeat !== "none") return invoke("todo_dismiss_alarm", { id: id });
    return invoke("todo_toggle_done", { id: id, done: true });
  }

  root.__whatrustTodoFromVoice = function (payload) {
    var id = payload && payload.id;
    if (!id || !messageToken(id)) return;
    var summary = String(payload.summary || "").replace(/\s+/g, " ").trim();
    if (!summary) return;
    var row = null;
    if (root.document && root.document.querySelectorAll) {
      var found = root.document.querySelectorAll('[data-id="' + cssEscape(id) + '"]');
      if (found && found.length) row = found[0];
    }
    var extract = row ? extractDom(row) : null;
    if (!extract) {
      extract = {
        msg_id: id,
        msg_token: messageToken(id),
        chat_id: normalizeChatId(id) || null,
        chat_name: "",
        sender: "",
        snippet: "",
        msg_timestamp: null,
        kind: "voice",
      };
    }
    extract.kind = "voice";
    var spoken = String(payload.transcript || "").replace(/\u0000/g, "").trim();
    if (spoken) extract.snippet = spoken.slice(0, 1000);
    withExtract(extract, function (next) {
      if (!next) return;
      if (spoken) next.snippet = spoken.slice(0, 1000);
      next.kind = "voice";
      addExtract(next, { title: summary });
    });
  };

  root.__whatrustTodoState = applyState;
  root.__wrShowScheduledPage = showScheduledPage;
  root.__whatrustJumpToMessage = function (id, chat) {
    jumpTo({ message: { msg_id: id, msg_token: messageToken(id), chat_id: chat } });
  };
  root.__whatrustTodoAlarm = function (payload) {
    if (!payload) return;
    var alarms = payload.alarms || [];
    var summary = !!payload.summary;
    refresh().then(function () {
      showAlarms(alarms, summary);
    }, function () {
      showAlarms(alarms, summary);
    });
  };

  var previousRelang = root.__wrRelang;
  root.__wrRelang = function () {
    if (typeof previousRelang === "function") previousRelang();
    paintBadge();
    if (open) renderList();
  };

  // Window capture runs before WhatsApp's own menu handler, which removes the
  // row on pointerdown for incoming messages and swallows the click.
  window.addEventListener("pointerdown", function (event) {
    var path = typeof event.composedPath === "function" ? event.composedPath() : null;
    if (!path || !path.length) path = event.target ? [event.target] : [];
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (!node || !node.getAttribute || node.getAttribute("data-wr-todo-menu") !== "1") continue;
      if (event.button !== 0) return;
      runMenuNode(node, event);
      return;
    }
  }, true);

  window.addEventListener("click", function (event) {
    if (event.detail !== 0) return;
    var path = typeof event.composedPath === "function" ? event.composedPath() : null;
    if (!path || !path.length) path = event.target ? [event.target] : [];
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (!node || !node.getAttribute || node.getAttribute("data-wr-todo-menu") !== "1") continue;
      runMenuNode(node, event);
      return;
    }
  }, true);

  document.addEventListener("pointerdown", function (event) {
    if (!pending) return;
    if (companion && event.target && companion.contains(event.target)) return;
    if (isOurControl(event.target)) return;
    var menu = locateMenu();
    if (menu && menu.contains && event.target && menu.contains(event.target)) {
      stopMenuWatch();
      return;
    }
    stopMenuWatch();
  }, true);

  // Keyboard activation can produce a click without a pointerdown.
  document.addEventListener("click", function (event) {
    if (!pending) return;
    var menu = locateMenu();
    if (menu && menu.contains && event.target && menu.contains(event.target)) stopMenuWatch();
  }, true);

  document.addEventListener("contextmenu", function (event) {
    if (event.__whatrustQuickReply) return;
    if (isOurControl(event.target)) return;
    var row = rowOf(event.target);
    if (!row || !inMain(row)) return;
    armMenuWatch(extractDom(row), event.clientX, event.clientY, true);
  }, true);

  document.addEventListener("click", function (event) {
    if (isOurControl(event.target)) return;
    var row = rowOf(event.target);
    if (!row || !inMain(row)) return;
    if (!isChevronTarget(event.target) && !isRowMenuButton(event.target, row)) return;
    armMenuWatch(extractDom(row), event.clientX, event.clientY, false);
  }, true);

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") closeTranslationPopover();
    if (closingNativeMenu) return;
    if (event.key === "Escape" && pending) { stopMenuWatch(); return; }
    if (event.key === "Escape" && open) {
      var path = typeof event.composedPath === "function" ? event.composedPath() : [];
      if (path.some(function (node) { return node.tagName === "DIALOG" && node.open; })) return;
      var active = shadow && shadow.activeElement;
      if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) {
        if (typeof active.blur === "function") active.blur();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closePanel();
    }
  }, true);

  document.addEventListener("click", function (event) {
    if (!open) return;
    var rail = findRail(document);
    if (!rail || !rail.contains(event.target)) return;
    if (tabButton && tabButton.contains(event.target)) return;
    if (replyButton && replyButton.contains(event.target)) return;
    if (attentionButton && attentionButton.contains(event.target)) return;
    if (scheduleButton && scheduleButton.contains(event.target)) return;
    if (scheduleFallback && scheduleFallback.contains(event.target)) return;
    closePanel();
  }, true);

  // Set until the rail is in place, and again when the window size changes. The
  // rail is outside the conversation, so an open menu may delay it but must not
  // hold it back for as long as the page looks busy.
  var railStale = true;
  var railRetryAt = 0;
  var blockedSince = 0;
  var blockedLogged = false;

  function whileBlocked(now) {
    if (!blockedSince) {
      blockedSince = now;
      railRetryAt = now + 2000;
    }
    if ((railStale || (tabButton && !tabButton.isConnected)) && now >= railRetryAt) {
      railRetryAt = now + 2000;
      mountRail();
    }
    if (!blockedLogged && now - blockedSince > 40000) {
      blockedLogged = true;
      crumb("todo: page work blocked by " + (pending ? "message menu"
        : typeof root.__whatrustPageBusyReason === "function" ? root.__whatrustPageBusyReason() : "unknown"));
    }
  }

  var scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(function () {
      scheduled = false;
      if (pending || (typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy())) {
        schedule();
        whileBlocked(Date.now());
        return;
      }
      blockedSince = 0;
      blockedLogged = false;
      bindThemeApp();
      mountRail();
      paintMarkers();
      paintSavedMessageSummaries();
      paintSavedTranslations();
      if (refreshVoiceForVisit && typeof root.__whatrustRefreshVoiceReplacement === "function") {
        refreshVoiceForVisit = false;
        root.__whatrustRefreshVoiceReplacement();
      }
      if (open) placePanel();
    }, 200);
  }

  function bindThemeApp() {
    var app = document.getElementById("app");
    if (app === themeAppNode) return;
    if (themeAppObserver) {
      themeAppObserver.disconnect();
      themeAppObserver = null;
    }
    themeAppNode = app;
    if (app && typeof MutationObserver === "function") {
      themeAppObserver = new MutationObserver(scheduleTheme);
      themeAppObserver.observe(app, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
    }
    scheduleTheme();
  }

  function scheduleTheme() {
    if (themeTimer) return;
    themeTimer = setTimeout(function () {
      themeTimer = 0;
      var dark = themeDark();
      if (dark === themeKnown) return;
      themeKnown = dark;
      paintTheme();
      schedule();
    }, 200);
  }

  function armThemeWatch() {
    if (typeof MutationObserver === "function") {
      var observer = new MutationObserver(scheduleTheme);
      var filter = ["class", "style", "data-theme"];
      if (document.documentElement) observer.observe(document.documentElement, { attributes: true, attributeFilter: filter });
      if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: filter });
    }
    if (root.matchMedia) {
      var media = root.matchMedia("(prefers-color-scheme: dark)");
      if (media.addEventListener) media.addEventListener("change", scheduleTheme);
      else if (media.addListener) media.addListener(scheduleTheme);
    }
    bindThemeApp();
    scheduleTheme();
  }

  function arm() {
    if (!document.documentElement) return;
    new (root.__wrPageObserver || MutationObserver)(function (records) {
      // Group/contact info has its own scrolling and virtualized contents;
      // updates there cannot move the rail or change conversation markers.
      var info = '[data-testid="chat-info-drawer"],[aria-label="Group info" i],[aria-label="Contact info" i],[aria-label="Dados do grupo" i],[aria-label="Dados do contato" i],[aria-label="Informações do grupo" i],[aria-label="Informações do contato" i]';
      if (records.some(function (record) {
        var target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        return !target || !target.closest || !target.closest(info);
      })) schedule();
    }).observe(document.documentElement, { childList: true, characterData: true, subtree: true, wrIgnore: ["composer", "chats"], wrVisible: true });
    document.addEventListener("scroll", function (event) {
      if (activeTranslationPopover && !activeTranslationPopover.contains(event.target)) closeTranslationPopover();
      var menu = pending && locateMenu();
      if (pending && companion && !companion.contains(event.target) && !(menu && menu.contains(event.target))) stopMenuWatch();
      var main = document.getElementById("main"), target = event.target;
      if (main && target && (target === main || (main.contains(target) && target.querySelector && target.querySelector('[data-id],[data-testid="msg-container"]')))) schedule();
    }, true);
    root.addEventListener("resize", function () { closeTranslationPopover(); railStale = true; schedule(); });
    schedule();
    armThemeWatch();
    refresh();
    armReplyWatch();
    crumb("todo: injected");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", arm);
  else arm();

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) {
      refresh();
      runCatchup();
    }
  });

  // The badge is a local-time idea, so it goes stale across midnight even when
  // nothing else changes. The message markers do not depend on the clock.
  setInterval(paintBadge, 60_000);
  // schedule-ui announces its API after initializing, without needing a DOM mutation.
  root.addEventListener("whatrust-schedule-ready", syncScheduleAvailability);
  root.addEventListener("whatrust-attention-ready", schedule);
  root.addEventListener("whatrust-attention-update", paintBadge);
  // A reply can land without a fresh event the live rule will accept. Catch-up
  // is already limited to one fetch per chat a minute.
  setInterval(runCatchup, 60_000);
  setInterval(armReplyWatch, 5000);
  setInterval(syncStars, 60_000);
})();
