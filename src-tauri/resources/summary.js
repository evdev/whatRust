/* Chat summaries from the open conversation's header menu.
 *
 * The companion sits to the left or right of WhatsApp's menu, never on its
 * rows and never inside it. The summary is a block under the newest message
 * it covers. It is stored on this computer and is not sent into the chat.
 *
 * A Summarize button beside WhatsApp's "N unread messages" marker covers what
 * was missed. Its progress and its card appear at the end of the chat.
 */
(function () {
  "use strict";
  var root = typeof window !== "undefined" ? window : globalThis;
  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;

  var DAY = 86400000;
  var HOUR = 3600000;
  // Absolute collection cap; the selected model may have a smaller budget.
  var MAX_CHARS = 4000000;
  var MAX_MESSAGES = 10000;
  var PAGE_WAIT_MS = 20000;
  var NAME_WAIT_MS = 5000;
  var VOICE_WAIT_MS = 8000;
  var WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  function L(pt, en) {
    return root.__WR_LANG === "en" ? en : pt;
  }

  function attr(node, name) {
    if (!node || typeof node.getAttribute !== "function") return "";
    return node.getAttribute(name) || "";
  }

  function tzOffset() {
    return -new Date().getTimezoneOffset();
  }

  // The start of the local day is the computer's real midnight, not midnight
  // shifted by the offset in force now: on a daylight-saving day the offset at
  // midnight differs, and subtracting the current one would include an hour of
  // yesterday or drop the first hour of today. A caller that passes a different
  // offset is asking about a fixed zone, so its day boundary stays a plain
  // 24-hour offset from midnight.
  function dayStart(now, offsetMin) {
    var offsetMinutes = Math.max(-840, Math.min(840, Number(offsetMin) || 0));
    var offset = offsetMinutes * 60000;
    if (offsetMinutes === tzOffset()) {
      var local = new Date(now);
      var midnight = new Date(local.getFullYear(), local.getMonth(), local.getDate());
      if (isFinite(midnight.getTime())) return Math.max(0, midnight.getTime());
    }
    var shifted = now + offset;
    return Math.max(0, shifted - ((shifted % DAY) + DAY) % DAY - offset);
  }

  function windowBounds(range, now, offsetMin, from) {
    var end = now;
    var start = now - HOUR;
    var duration = /^(\d+)([hd])$/.exec(range);
    if (duration) start = now - Number(duration[1]) * (duration[2] === "h" ? HOUR : DAY);
    else if (range === "unread" && from) start = from;
    else if (range === "today") start = dayStart(now, offsetMin);
    if (start < 1) start = 1;
    if (start >= end) start = Math.max(0, end - 1);
    return { start: start, end: end };
  }

  function durationRange(value, unit) {
    if (unit !== "h" && unit !== "d") return "";
    if (!/^[1-9]\d*$/.test(value || "") || Number(value) > 100000000) return "";
    return value + unit;
  }

  // WhatsApp's own marker above the first unread message. It is a live region
  // that holds only its text, "5 unread messages" in the interface language.
  var UNREAD_TEXT = /unread|n[ãa]o lid|sin leer|no le[ií]d|non lu|ungelesen|non lett|ongelezen|غير مقروء|לא נקרא/i;
  function unreadMarkerText(text, announced) {
    text = String(text || "").replace(/\s+/g, " ").trim();
    return text.length > 0 && text.length <= 60 && (UNREAD_TEXT.test(text) || !!announced && /\d/.test(text));
  }

  // The number in "1,234 unread messages", or 0 when it is not written in digits.
  function markerCount(text) {
    var digits = /\d[\d.,\s\u066c]*/.exec(text || "");
    return digits ? Number(digits[0].replace(/\D/g, "")) : 0;
  }

  function localParts(at, offsetMin) {
    var offset = (Number(offsetMin) || 0) * 60000;
    var local = new Date(at + offset);
    var hours = local.getUTCHours();
    var minutes = local.getUTCMinutes();
    return {
      day: WEEKDAYS[local.getUTCDay()],
      dayKey: local.getUTCFullYear() + "-" + local.getUTCMonth() + "-" + local.getUTCDate(),
      clock: (hours < 10 ? "0" : "") + hours + ":" + (minutes < 10 ? "0" : "") + minutes,
    };
  }

  function dayName(day) {
    if (root.__WR_LANG === "en") return day;
    var names = { Sun: "dom", Mon: "seg", Tue: "ter", Wed: "qua", Thu: "qui", Fri: "sex", Sat: "sáb" };
    return names[day] || day;
  }

  function sinceLabel(start, now, offsetMin) {
    var when = localParts(start, offsetMin);
    var today = localParts(now, offsetMin);
    if (when.dayKey === today.dayKey) return when.clock;
    return dayName(when.day) + " " + when.clock;
  }

  function widText(id) {
    if (!id) return "";
    if (typeof id === "string") return id;
    try {
      if (id._serialized) return String(id._serialized);
    } catch (e) {}
    try {
      if (id.user && id.server) return String(id.user) + "@" + String(id.server);
    } catch (e2) {}
    if (typeof id.toString === "function") {
      try {
        var text = String(id.toString());
        if (text && text !== "[object Object]") return text;
      } catch (e3) {}
    }
    return "";
  }

  function describeChat(chat) {
    if (!chat || typeof chat.then === "function" && !chat.id) return null;
    var id = "";
    try { id = normalizeChatId(widText(chat.id)); } catch (e) { id = ""; }
    if (!id) return null;
    var name = id;
    try {
      var contact = chat.contact || null;
      name = chat.formattedTitle || displayName(contact, chat) || chat.name || id;
    } catch (e2) {}
    var group = /@g\.us$/.test(id);
    try { group = group || !!(chat.isGroup || chat.groupMetadata); } catch (e3) {}
    return { id: id, name: String(name || id).slice(0, 80), group: !!group };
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
    if (/^[0-9A-Za-z]{8,80}$/.test(value)) return value;
    return "";
  }

  function normalizeChatId(value) {
    var raw = String(value || "").trim();
    if (!raw) return "";
    var compound = /^(?:true|false)_([^_]+@[^_]+)_/.exec(raw);
    if (compound) raw = compound[1];
    var at = raw.lastIndexOf("@");
    if (at <= 0) return "";
    var local = raw.slice(0, at);
    var host = raw.slice(at + 1).toLowerCase();
    var colon = local.indexOf(":");
    if (colon > 0) local = local.slice(0, colon);
    if (!local || !host || host === "broadcast" || host === "status") return "";
    return local + "@" + host;
  }

  function stampOf(msg) {
    var at = Number(msg && (msg.t || msg.timestamp) || 0);
    if (at > 0 && at < 1e12) at *= 1000;
    return at > 0 ? at : 0;
  }

  function textOf(value) {
    if (value == null) return "";
    if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
    return "";
  }

  function looksLikePhone(value) {
    return /^\+?\d[\d\s().-]{5,}$/.test(textOf(value));
  }

  function clipName(value) {
    var text = textOf(value);
    if (!text || text === "[object Object]" || looksLikePhone(text)) return "";
    return text.slice(0, 80);
  }

  function readField(obj, key, nested) {
    if (!obj || !key) return "";
    var value;
    try { value = obj[key]; } catch (e) { return ""; }
    if (typeof value === "function") {
      try { value = value.call(obj); } catch (e2) { return ""; }
    }
    var text = clipName(value);
    if (text) return text;
    if (!nested && obj.attributes && obj.attributes !== obj) return readField(obj.attributes, key, true);
    return "";
  }

  function readName(obj, keys) {
    for (var i = 0; i < keys.length; i++) {
      var text = readField(obj, keys[i]);
      if (text) return text;
    }
    return "";
  }

  var CARD_FIELDS = ["name", "shortName", "formattedShortName", "mentionName", "verifiedName"];
  var OWN_FIELDS = ["pushname", "notifyName"];
  var SHOWN_FIELDS = ["formattedName", "displayName", "displayNameOrPnForLid"];

  function displayName(contact, msg) {
    var card = readName(contact, CARD_FIELDS);
    var own = readName(contact, OWN_FIELDS) || readName(msg, OWN_FIELDS);
    var shown = readName(contact, SHOWN_FIELDS);
    if (shown && (shown === own || shown === card)) shown = "";
    return card || own || shown;
  }

  function widKey(wid) {
    return widText(wid);
  }

  function isGroupMsg(msg) {
    if (!msg) return false;
    if (msg.isGroupMsg) return true;
    var id = typeof msg.id === "string" ? msg.id : widText(msg.id);
    if (/@g\.us/.test(id)) return true;
    return /@g\.us$/.test(widKey(msg.from));
  }

  function candidateWids(msg) {
    var list = [];
    function add(wid) { if (wid) list.push(wid); }
    if (!msg) return list;
    add(msg.id && msg.id.participant);
    add(msg.author);
    add(msg.participant);
    // Some group message models only expose their author in the serialized id.
    var serialized = typeof msg.id === "string" ? msg.id : widText(msg.id);
    var groupId = /^(?:true|false)_[^_]+@g\.us_.+_([^_]+@(?:c\.us|lid|s\.whatsapp\.net))$/i.exec(serialized || "");
    if (groupId) add(groupId[1]);
    if (!isGroupMsg(msg)) add(msg.from);
    var sender = msg.sender;
    if (sender && typeof sender === "object") add(sender.id || sender);
    return list;
  }

  function personKey(msg) {
    var wids = candidateWids(msg);
    for (var i = 0; i < wids.length; i++) {
      var key = widKey(wids[i]);
      if (key && !/@g\.us$/.test(key)) return key;
    }
    return "";
  }

  function storeContact(wid) {
    var store = root.WPP && root.WPP.whatsapp && root.WPP.whatsapp.ContactStore;
    if (!store || !wid || typeof store.get !== "function") return null;
    var keys = [wid];
    var serial = widKey(wid);
    if (serial && serial !== wid) keys.push(serial);
    for (var i = 0; i < keys.length; i++) {
      try {
        var found = store.get(keys[i]);
        if (found && typeof found.then !== "function") return found;
      } catch (e) {}
    }
    return null;
  }

  function contactOf(msg) {
    var sender = msg && msg.sender;
    var direct = sender && typeof sender === "object" ? sender : null;
    if (direct && readName(direct, CARD_FIELDS)) return direct;
    var wids = candidateWids(msg);
    var i;
    for (i = 0; i < wids.length; i++) {
      var card = storeContact(wids[i]);
      if (card && readName(card, CARD_FIELDS)) return card;
    }
    for (i = 0; i < wids.length; i++) {
      var any = storeContact(wids[i]);
      if (any && displayName(any, msg)) return any;
    }
    if (direct && displayName(direct, msg)) return direct;
    return null;
  }

  function senderName(msg) {
    return displayName(contactOf(msg), msg);
  }

  function senderField(msg) {
    var contact = contactOf(msg) || {};
    if (readName(contact, ["name"])) return "name";
    if (readName(contact, ["shortName", "formattedShortName", "mentionName", "verifiedName"])) return "name";
    if (readName(contact, ["pushname"]) || readName(msg, ["pushname"])) return "pushname";
    if (readName(contact, ["notifyName"]) || readName(msg, ["notifyName"])) return "notifyName";
    if (readName(contact, SHOWN_FIELDS)) return "formattedName";
    return "none";
  }

  function nameFromPlain(value) {
    var text = String(value || "").replace(/[\u200e\u200f\u200b\u2066-\u2069]/g, "");
    var match = /^\[(\d{1,2}:\d{2}(?:\s*[AP]M)?)[,\s]+([^\]]+)\]\s*([^:\n]{0,160})/.exec(text);
    if (!match) return "";
    return clipName(match[3]);
  }

  function visibleSenderNames() {
    var map = Object.create(null);
    var main = document.getElementById && document.getElementById("main");
    if (!main || !main.querySelectorAll) return map;
    var rows = main.querySelectorAll("[data-id]");
    for (var i = 0; i < rows.length; i++) {
      var id = attr(rows[i], "data-id");
      var token = messageToken(id) || id;
      var plain = attr(rows[i], "data-pre-plain-text");
      if (!plain && rows[i].querySelector) {
        var node = rows[i].querySelector("[data-pre-plain-text]");
        plain = attr(node, "data-pre-plain-text");
      }
      var name = nameFromPlain(plain);
      if (!name) continue;
      if (token) map[token] = name;
      if (id) map[id] = name;
    }
    return map;
  }

  function mapMessage(msg) {
    if (!msg) return null;
    var type = String(msg.type || "");
    if (/e2e|notification|gp2|protocol|ciphertext|revoked|oversized/.test(type)) return null;
    var id = typeof msg.id === "string" ? msg.id : widText(msg.id);
    if (!id) return null;
    var at = stampOf(msg);
    if (!at) return null;
    var fromMe = !!(msg.id && msg.id.fromMe) || String(id).indexOf("true_") === 0 || !!msg.fromMe;
    var text = "";
    var captionText = "";
    if (/ptt|audio/.test(type)) {
      text = typeof msg.transcript === "string" && msg.transcript.trim() ? msg.transcript.trim() : "[voice note]";
    }
    else if (/sticker/.test(type)) return null;
    else if (/call/.test(type)) return null;
    else if (/poll/.test(type)) {
      var poll = String(msg.pollName || msg.name || msg.body || "").trim();
      text = poll ? "[poll] " + poll : "[poll]";
    } else if (/location/.test(type)) text = "[location]";
    else if (/vcard/.test(type)) text = "[contact]";
    else if (type === "video" || type === "ptv") {
      captionText = String(msg.body || msg.caption || "").trim();
      text = captionText ? "[" + type + "] " + captionText : "[" + type + "]";
    } else if (/image|album/.test(type)) {
      // Images themselves never go to the text model or consume its budget.
      // A written caption is still conversation text.
      var imageText = typeof msg.caption === "string" && msg.caption.trim() ? msg.caption : msg.body;
      text = typeof imageText === "string" ? imageText.trim() : "";
      if (/^(?:data:|blob:)/i.test(text) || (text.length > 128 && /^[A-Za-z0-9+/=\r\n]+$/.test(text))) text = "";
    } else if (/document/.test(type)) {
      var caption = String(msg.body || msg.caption || "").trim();
      text = caption ? "[document] " + caption : "[document]";
    } else text = String(msg.body || msg.caption || "").trim();
    if (!text) return null;
    var quote = "";
    try {
      if (msg.quotedMsg) quote = String(msg.quotedMsg.body || msg.quotedMsg.caption || "").trim();
    } catch (e) {}
    if (quote.length > 120) quote = quote.slice(0, 120);
    return {
      id: id,
      token: messageToken(id) || id,
      at: at,
      from_me: fromMe,
      sender: senderName(msg),
      person: personKey(msg),
      text: text,
      caption: captionText,
      quote: quote,
      kind: type,
    };
  }

  function newestNotes(messages) {
    var voice = [];
    var videos = [];
    (messages || []).forEach(function (msg) {
      if (!msg) return;
      if (msg.kind === "ptt" || msg.kind === "audio") voice.push(msg);
      else if (msg.kind === "video" || msg.kind === "ptv") videos.push(msg);
    });
    function byTime(a, b) { return a.at - b.at; }
    voice.sort(byTime);
    videos.sort(byTime);
    // A burst of videos used to push older voice notes out of this cap.
    if (voice.length > 500) voice = voice.slice(voice.length - 500);
    var room = 500 - voice.length;
    if (videos.length > room) videos = videos.slice(videos.length - room);
    return voice.concat(videos).sort(byTime);
  }

  function utf8Bytes(text) {
    var bytes = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c < 128) bytes++;
      else if (c < 2048) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }

  function buildTranscript(messages, start, end, maxChars, offsetMin) {
    var list = (messages || []).filter(function (msg) {
      return msg && msg.at >= start && msg.at <= end && msg.text;
    });
    list.sort(function (a, b) { return a.at - b.at; });
    var sampled = false;
    function header(row, prev) {
      var parts = localParts(row.at, offsetMin);
      var when = parts.dayKey !== prev ? parts.day + " " + parts.clock : parts.clock;
      var who = row.from_me ? "You" : row.sender || L("Remetente desconhecido", "Unknown sender");
      return when + (who ? " " + who : "") + ": ";
    }
    function render(rows) {
      var lines = [];
      var prev = "";
      for (var i = 0; i < rows.length; i++) {
        var parts = localParts(rows[i].at, offsetMin);
        var body = rows[i].text;
        if (rows[i].quote) body += ' — replying to: "' + rows[i].quote + '"';
        lines.push(header(rows[i], prev) + body.replace(/\r?\n/g, "\n  "));
        prev = parts.dayKey;
      }
      return lines.join("\n");
    }
    var text = render(list);
    if (list.length > 1 && utf8Bytes(text) > maxChars) {
      var low = 1;
      var high = list.length - 1;
      while (low < high) {
        var mid = Math.floor((low + high) / 2);
        if (utf8Bytes(render(list.slice(mid))) <= maxChars) high = mid;
        else low = mid + 1;
      }
      list = list.slice(low);
      sampled = true;
      text = render(list);
    }
    if (utf8Bytes(text) > maxChars) {
      // Keep the timestamp and sender when even the newest message is too long.
      var prefix = header(list[0], "") + "[…] ";
      if (utf8Bytes(prefix) > maxChars) return { text: "", sampled: true, coveredFrom: list[0].at, count: 0, anchor: "" };
      var remaining = Math.max(0, maxChars - utf8Bytes(prefix));
      var body = text.slice(header(list[0], "").length);
      var cut = 0;
      var upper = body.length;
      while (cut < upper) {
        var middle = Math.floor((cut + upper) / 2);
        if (utf8Bytes(body.slice(middle)) <= remaining) upper = middle;
        else cut = middle + 1;
      }
      if (body.charCodeAt(cut) >= 0xdc00 && body.charCodeAt(cut) <= 0xdfff) cut++;
      text = prefix + body.slice(cut);
      sampled = true;
    }
    return {
      text: text,
      sampled: sampled,
      coveredFrom: list.length ? list[0].at : start,
      count: list.length,
      anchor: list.length ? (list[list.length - 1].token || "") : "",
    };
  }

  // Count locally in the backend. If it exceeds the token budget, retain the
  // newest complete messages; only shorten the newest message as a last resort.
  async function fitTokenTranscript(messages, start, end, offsetMin) {
    var ordered = (messages || []).filter(function (msg) { return msg && msg.at >= start && msg.at <= end && msg.text; });
    ordered.sort(function (a, b) { return a.at - b.at; });
    async function fits(built) {
      if (!built.text) return true;
      var result = await invoke("chat_summary_token_count", { text: built.text });
      return !!result && Number(result.tokens_with_margin) <= Number(result.budget);
    }
    var initial = buildTranscript(ordered, start, end, MAX_CHARS, offsetMin);
    if (await fits(initial)) return initial;
    if (ordered.length > 1) {
      var lo = 1, hi = ordered.length - 1;
      while (lo < hi) {
        var mid = Math.floor((lo + hi) / 2);
        if (await fits(buildTranscript(ordered.slice(mid), start, end, MAX_CHARS, offsetMin))) hi = mid;
        else lo = mid + 1;
      }
      var kept = buildTranscript(ordered.slice(lo), start, end, MAX_CHARS, offsetMin);
      if (await fits(kept)) { kept.sampled = true; return kept; }
    }
    var lowBytes = 1, highBytes = MAX_CHARS;
    while (lowBytes < highBytes) {
      var midBytes = Math.ceil((lowBytes + highBytes) / 2);
      var candidate = buildTranscript(ordered.slice(-1), start, end, midBytes, offsetMin);
      if (candidate.text && await fits(candidate)) lowBytes = midBytes;
      else highBytes = midBytes - 1;
    }
    var result = buildTranscript(ordered.slice(-1), start, end, lowBytes, offsetMin);
    result.sampled = true;
    return result;
  }

  function sameMessage(rowToken, anchor) {
    if (!rowToken || !anchor) return false;
    if (rowToken === anchor) return true;
    var rowBare = messageToken(rowToken) || rowToken;
    var anchorBare = messageToken(anchor) || anchor;
    return rowBare === anchorBare;
  }

  // The row the summary belongs under. -1 when that moment is not in the
  // mounted stretch, so a summary never jumps to the newest message.
  function summarySlot(rows, entry, tailConfirmed) {
    var anchor = entry && entry.anchor_token || "";
    var end = Number(entry && entry.window_end_ms) || 0;
    var anchorIndex = -1;
    var lastBefore = -1;
    var sawAfter = false;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i] || {};
      if (sameMessage(row.token, anchor) || (row.tokens || []).some(function (token) { return sameMessage(token, anchor); })) anchorIndex = i;
      var at = Number(row.at) || 0;
      if (!at || !end) continue;
      if (at <= end) lastBefore = i;
      else sawAfter = true;
    }
    if (lastBefore >= 0 && sawAfter) return lastBefore;
    if (tailConfirmed && lastBefore === rows.length - 1 && lastBefore >= 0) return lastBefore;
    if (anchorIndex >= 0) return anchorIndex;
    return -1;
  }

  function nearViewport(row) {
    if (!row || typeof row.getBoundingClientRect !== "function") return false;
    var rect = row.getBoundingClientRect();
    var height = root.innerHeight || 800;
    var width = root.innerWidth || 800;
    if (!(rect.height > 0) || !(rect.width > 0)) return false;
    if (rect.right < 0 || rect.left > width) return false;
    return rect.bottom > -height && rect.top < height + height;
  }

  function controlKind(node) {
    var bits = [];
    var cur = node;
    // WhatsApp often puts the icon on a span or svg inside the button, while
    // the button itself has no label. Inspect the control's descendants too.
    if (node && node.querySelectorAll) {
      var icons = node.querySelectorAll("[data-icon], [data-testid], [aria-label], [title]");
      for (var j = 0; j < icons.length; j++) {
        bits.push(attr(icons[j], "data-icon"), attr(icons[j], "data-testid"), attr(icons[j], "aria-label"), attr(icons[j], "title"));
      }
    }
    for (var i = 0; cur && i < 6; i++) {
      bits.push(attr(cur, "data-icon"), attr(cur, "data-testid"), attr(cur, "aria-label"), attr(cur, "title"));
      cur = cur.parentElement || cur.parentNode;
    }
    var text = bits.join(" ").toLowerCase();
    if (/video-?call|videocam|video-refreshed|ic-video|wds-ic-video/.test(text)) return "video";
    if (/search|buscar|pesquisa|ic-search|wds-ic-search/.test(text)) return "search";
    if (/voice-?call|audio-call|wds-ic-call|ic-call|(^|[^a-z])phone([^a-z]|$)/.test(text)) return "voice";
    if (/wds-ic-menu|ic-more|ic-menu|overflow|more-refreshed|mais op|(^|[^a-z])menu([^a-z]|$)/.test(text)) return "overflow";
    return "other";
  }

  function inChatHeader(node) {
    var cur = node;
    var sawHeader = false;
    for (var i = 0; cur && i < 40; i++) {
      if (String(cur.tagName || "").toLowerCase() === "header") sawHeader = true;
      if (cur.id === "main") return sawHeader;
      cur = cur.parentElement || cur.parentNode;
    }
    return false;
  }

  if (root.__WHATRUST_TEST) {
    root.__whatrustSummaryApi = {
      dayStart: dayStart,
      windowBounds: windowBounds,
      durationRange: durationRange,
      sinceLabel: sinceLabel,
      mapMessage: mapMessage,
      displayName: displayName,
      personKey: personKey,
      buildTranscript: buildTranscript,
      utf8Bytes: utf8Bytes,
      newestNotes: newestNotes,
      historyStep: historyStep,
      oldestEnd: oldestEnd,
      controlKind: controlKind,
      inChatHeader: inChatHeader,
      messageToken: messageToken,
      normalizeChatId: normalizeChatId,
      describeChat: describeChat,
      rangeTitle: rangeTitle,
      spanLabel: spanLabel,
      unreadMarkerText: unreadMarkerText,
      markerCount: markerCount,
      summaryColors: summaryColors,
      summarySlot: summarySlot,
      atChatBottom: atChatBottom,
      tailCoversSummary: tailCoversSummary,
      nearViewport: nearViewport,
      senderField: senderField,
      placeBesideMenu: placeBesideMenu,
    };
    return;
  }

  function crumb(msg) {
    var tauri = root.__TAURI__;
    if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return;
    tauri.core.invoke("dlog", { msg: String(msg).slice(0, 280) }).catch(function () {});
  }

  function invoke(cmd, args) {
    var tauri = root.__TAURI__;
    if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return Promise.reject("no_tauri");
    if (["voice_transcripts", "summarize_chat", "chat_summary_save", "chat_summaries", "chat_summary_delete"].indexOf(cmd) !== -1 && typeof root.__wrVoiceInvoke === "function") return root.__wrVoiceInvoke(cmd, args);
    return tauri.core.invoke(cmd, args === undefined ? {} : args);
  }

  function withTimeout(promise, ms) {
    var timer;
    var wrapped = Promise.resolve(promise).then(
      function (value) { return { ok: true, value: value }; },
      function () { return { ok: false }; }
    );
    var timeout = new Promise(function (resolve) {
      timer = setTimeout(function () { resolve({ ok: false, timedOut: true }); }, ms);
    });
    return Promise.race([wrapped, timeout]).then(function (result) {
      clearTimeout(timer);
      return result;
    });
  }

  function rawId(raw) {
    return raw && (typeof raw.id === "string" ? raw.id : widText(raw.id)) || "";
  }

  function middle(stamps) {
    return stamps.slice().sort(function (a, b) { return a - b; })[Math.floor(stamps.length / 2)] || 0;
  }

  // The older end of a history page. WhatsApp keeps messages in the order they
  // arrived, so one that came late sits among newer ones with an old time.
  // The time of the end is therefore taken from a few messages, not from one.
  function oldestEnd(batch) {
    var rows = (batch || []).filter(function (raw) { return rawId(raw) && stampOf(raw); });
    if (!rows.length) return { id: "", at: 0, rows: rows };
    var size = Math.min(5, Math.ceil(rows.length / 2));
    var head = middle(rows.slice(0, size).map(stampOf));
    var tail = middle(rows.slice(-size).map(stampOf));
    if (tail < head) rows.reverse();
    return { id: rawId(rows[0]), at: Math.min(head, tail), rows: rows };
  }

  function historyStep(cursor, visited, oldestId, reached) {
    if (!oldestId || oldestId === cursor || reached) return "done";
    if (visited[oldestId]) return "stall";
    return "next";
  }

  function hold(on) {
    if (typeof root.__whatrustMenuHold === "function") root.__whatrustMenuHold("summary", on);
  }

  function explain(error) {
    var text = error && error.message ? error.message : error;
    text = String(text || "error");
    if (text.indexOf("summary_storage_corrupt") !== -1) return L("Não foi possível ler os resumos salvos. Os arquivos foram preservados; corrija os dados antes de tentar novamente.", "Saved summaries could not be read. The files were preserved; repair the data before trying again.");
    if (text.indexOf("needs_consent") !== -1) return L("Confirme o envio antes de resumir.", "Confirm sending before summarizing.");
    if (text.indexOf("no_key") !== -1) return L("Falta a chave da API nas configurações.", "The API key is missing in Settings.");
    if (text === "cli_missing") return L("Programa não encontrado. Confira o caminho nas configurações.", "CLI executable not found. Check the program path in Settings.");
    if (text === "cli_auth") return L("Entre na sua conta no Antigravity CLI.", "Sign in to your account in Antigravity CLI.");
    if (text === "cli_flags") return L("Atualize o programa para usar o modo restrito.", "Update the CLI to use the required restricted mode.");
    if (text === "cli_timeout") return L("O programa demorou demais para responder.", "The CLI request timed out.");
    if (text === "cli_failed") return L("O programa não respondeu. Confira se você entrou na sua conta pelo programa.", "The CLI request failed. Check that you're signed in to the program.");
    if (text.indexOf("locked") !== -1) return L("O whatRust está bloqueado.", "whatRust is locked.");
    if (text.indexOf("summary_context_changed") !== -1) return L("O modelo mudou. Tente criar o resumo novamente.", "The model or its context limit changed. Please try again.");
    if (text.indexOf("llm_rejected") !== -1) return L("O provedor recusou o pedido. Tente um intervalo menor ou confira o modelo.", "The provider rejected the request. Try a shorter interval or check the model settings.");
    if (text.indexOf("empty") !== -1) return L("Não há mensagens nesse intervalo.", "No messages in that range.");
    if (text.indexOf("llm_truncated") !== -1) return L("A resposta da IA veio incompleta.", "The AI provider's answer was cut off.");
    if (text.indexOf("too_long") !== -1) return L("Este texto é longo demais.", "This text is too long.");
    if (text.indexOf("llm") !== -1) return L("A IA não respondeu.", "The AI provider did not respond.");
    return L("Não foi possível resumir.", "Could not summarize.");
  }

  function cssEscape(value) {
    if (root.CSS && typeof root.CSS.escape === "function") return root.CSS.escape(value);
    return String(value).replace(/["\\]/g, "\\$&");
  }

  var openId = "";
  var summaryStorageCorrupt = false;
  var entries = [];
  var ENTRY_CAP = 40;
  var entriesVersion = Object.create(null);

  function trimEntries() {
    if (entries.length > ENTRY_CAP) entries = entries.slice(entries.length - ENTRY_CAP);
  }
  var companion = null;
  var card = null;
  var pending = null;
  var menuTimer = 0;
  var runSeq = 0;
  var currentRun = 0;
  var runs = {};
  var inflight = false;
  var setupSeq = 0;
  var senderLogged = false;
  var theme = "light";

  var chatMissLogged = false;

  function headerName() {
    var header = document.querySelector("#main header");
    if (!header || !header.querySelector) return "";
    var title = header.querySelector("span[dir='auto'], span[title]");
    var text = title && (title.getAttribute("title") || title.textContent) || "";
    return String(text).replace(/\s+/g, " ").trim().slice(0, 80);
  }

  function firstDataChat(node) {
    if (!node || !node.querySelectorAll) return "";
    var rows = node.querySelectorAll("[data-id]");
    for (var i = 0; i < rows.length && i < 40; i++) {
      var id = normalizeChatId(rows[i].getAttribute("data-id"));
      if (id) return id;
    }
    return "";
  }

  function domChat() {
    var main = document.getElementById("main");
    var id = firstDataChat(main);
    if (!id) {
      var side = document.getElementById("pane-side") || document.getElementById("side");
      var selected = side && side.querySelector ? side.querySelector('[aria-selected="true"]') : null;
      var node = selected;
      for (var n = 0; node && n < 6 && !id; n++) {
        id = normalizeChatId(node.getAttribute && node.getAttribute("data-id"));
        if (!id && node.querySelectorAll) id = firstDataChat(node);
        node = node.parentElement;
      }
    }
    if (!id) return null;
    return { id: id, name: headerName() || id, group: /@g\.us$/.test(id) };
  }

  function activeChat() {
    var wpp = root.WPP;
    var model = null;
    if (wpp && wpp.chat && typeof wpp.chat.getActiveChat === "function") {
      try { model = describeChat(wpp.chat.getActiveChat()); } catch (e) { model = null; }
    }
    var found = model || domChat();
    if (!found && !chatMissLogged) {
      chatMissLogged = true;
      crumb("summary: no active chat");
    }
    if (found) chatMissLogged = false;
    return found;
  }

  function colors() {
    var dark = false;
    try {
      dark = root.matchMedia && root.matchMedia("(prefers-color-scheme: dark)").matches;
      var sample = document.querySelector("#main header") || document.body;
      if (sample) {
        var bg = getComputedStyle(sample).backgroundColor || "";
        var nums = bg.match(/\d+/g);
        if (nums && nums.length >= 3) {
          var lum = (Number(nums[0]) * 299 + Number(nums[1]) * 587 + Number(nums[2]) * 114) / 1000;
          dark = lum < 140;
        }
      }
    } catch (e) {}
    theme = dark ? "dark" : "light";
    return dark
      ? { bg: "#233138", fg: "#e9edef", line: "rgba(134,150,160,.25)", muted: "#8696a0" }
      : { bg: "#ffffff", fg: "#111b21", line: "rgba(17,27,33,.12)", muted: "#667781" };
  }

  function summaryColors(dark) {
    return dark
      ? { bg: "rgba(63,42,72,.90)", fg: "#f8effa", line: "rgba(221,180,232,.32)", muted: "#dfc9e5" }
      : { bg: "rgba(244,229,249,.90)", fg: "#302038", line: "rgba(110,62,124,.24)", muted: "#654e6d" };
  }

  function ensureCompanion() {
    if (companion) return;
    companion = document.createElement("div");
    companion.id = "__whatrust_summary_menu";
    companion.setAttribute("data-wr-summary-menu", "1");
    companion.style.cssText = "position:fixed;z-index:100003;display:none;box-sizing:border-box;overflow:hidden;box-shadow:0 12px 28px #0006;margin:0;padding:0";
    document.documentElement.appendChild(companion);
  }

  function hideCompanion() {
    pending = null;
    hold(false);
    clearTimeout(menuTimer);
    if (companion) {
      companion.style.display = "none";
      companion.setAttribute("data-mode", "");
    }
  }

  // Keep in step with todo.js. Stacking on the menu covers its rows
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

  function placeCompanion(rect) {
    var viewW = root.innerWidth || 800;
    var viewH = root.innerHeight || 800;
    var pref = pending && pending.mode === "ranges" ? 320 : 280;
    companion.style.maxHeight = Math.max(1, viewH - 16) + "px";
    companion.style.overflowY = "auto";
    companion.style.width = pref + "px";
    companion.style.display = "block";
    var height = companion.offsetHeight || 48;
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

  function buttonRow(title, subtitle, action) {
    var button = document.createElement("button");
    button.type = "button";
    button.setAttribute("data-wr-summary-menu", "1");
    button.setAttribute("data-wr-summary-action", action);
    // Pointer actions are handled on pointerdown below. Native button clicks
    // with detail 0 also cover keyboard and assistive technology activation.
    button.addEventListener("click", function (event) {
      if (event.detail !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      onCompanionAction(action);
    });
    var paint = colors();
    button.style.cssText = "display:block;width:100%;text-align:start;padding:10px 14px;border:0;border-top:1px solid " + paint.line + ";background:transparent;color:" + paint.fg + ";font:14px system-ui;cursor:pointer";
    var label = document.createElement("div");
    label.textContent = title;
    button.appendChild(label);
    if (subtitle) {
      var sub = document.createElement("div");
      sub.textContent = subtitle;
      sub.style.cssText = "font-size:12px;margin-top:2px;color:" + paint.muted;
      button.appendChild(sub);
    }
    return button;
  }

  var durationInput = null;
  var durationUnit = "h";
  var durationValues = { h: "1", d: "1" };
  var unitButtons = {};
  function paintDurationUnit() {
    var paint = colors();
    ["h", "d"].forEach(function (unit) {
      var button = unitButtons[unit];
      if (!button) return;
      var selected = unit === durationUnit;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.style.background = selected ? (theme === "dark" ? "#315d4c" : "#d7f6e5") : "transparent";
      button.style.color = selected ? (theme === "dark" ? "#bdf3d3" : "#075e40") : paint.fg;
    });
    if (durationInput) {
      durationInput.value = durationValues[durationUnit];
      durationInput.setAttribute("aria-label", durationUnit === "h" ? L("Número de horas", "Number of hours") : L("Número de dias", "Number of days"));
    }
  }
  function fillRanges() {
    var paint = colors();
    durationUnit = "h";
    durationValues = { h: "1", d: "1" };
    unitButtons = {};
    var panel = document.createElement("div");
    panel.style.cssText = "padding:20px;box-sizing:border-box;font:14px/1.4 system-ui";
    var title = document.createElement("div");
    title.textContent = L("Resumir conversa", "Summarize chat");
    title.style.cssText = "font-size:18px;line-height:1.25;font-weight:700;letter-spacing:-.02em";
    panel.appendChild(title);
    var description = document.createElement("div");
    description.textContent = L("Escolha o período de mensagens que deseja resumir.", "Choose how far back to summarize messages.");
    description.style.cssText = "font-size:13px;line-height:1.45;margin:6px 0 18px;color:" + paint.muted;
    panel.appendChild(description);
    var label = document.createElement("div");
    label.textContent = L("Período", "Time range");
    label.style.cssText = "font-size:12px;font-weight:700;margin-bottom:7px";
    panel.appendChild(label);
    var units = document.createElement("div");
    units.setAttribute("role", "group");
    units.setAttribute("aria-label", L("Unidade de tempo", "Time unit"));
    units.style.cssText = "display:flex;gap:4px;padding:4px;border:1px solid " + paint.line + ";border-radius:10px;margin-bottom:14px";
    [["h", L("Horas", "Hours")], ["d", L("Dias", "Days")]].forEach(function (item) {
      var button = buttonRow(item[1], "", item[0]);
      button.style.cssText = "flex:1;border:0;border-radius:7px;padding:8px 10px;font:600 13px system-ui;cursor:pointer;text-align:center";
      unitButtons[item[0]] = button;
      units.appendChild(button);
    });
    panel.appendChild(units);
    var amountLabel = document.createElement("label");
    amountLabel.textContent = L("Quantidade", "Amount");
    amountLabel.setAttribute("for", "__wr_summary_amount");
    amountLabel.style.cssText = "display:block;font-size:12px;font-weight:700;margin-bottom:7px";
    panel.appendChild(amountLabel);
    var input = document.createElement("input");
    input.id = "__wr_summary_amount";
    input.type = "number";
    input.min = "1";
    input.max = "100000000";
    input.step = "1";
    input.value = "1";
    input.style.cssText = "box-sizing:border-box;width:100%;padding:10px 12px;color:inherit;background:transparent;border:1px solid " + paint.muted + ";border-radius:8px;font:15px system-ui";
    durationInput = input;
    panel.appendChild(input);
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter") { event.preventDefault(); onCompanionAction("create"); }
    });
    var hint = document.createElement("div");
    hint.textContent = L("O resumo é salvo neste computador e não é enviado na conversa.", "Saved on this computer, not sent to the chat.");
    hint.style.cssText = "font-size:12px;line-height:1.4;margin:12px 0 16px;color:" + paint.muted;
    panel.appendChild(hint);
    var create = buttonRow(L("Criar resumo", "Create summary"), "", "create");
    create.style.cssText = "width:100%;border:0;border-radius:9px;padding:11px 14px;background:#008069;color:white;text-align:center;font:700 14px system-ui;cursor:pointer";
    panel.appendChild(create);
    var cancel = buttonRow(L("Cancelar", "Cancel"), "", "close");
    cancel.style.cssText = "width:100%;border:0;border-radius:9px;padding:10px 14px;margin-top:4px;background:transparent;color:" + paint.muted + ";text-align:center;font:600 13px system-ui;cursor:pointer";
    panel.appendChild(cancel);
    companion.appendChild(panel);
    paintDurationUnit();
  }

  function fillCompanion(mode) {
    var paint = colors();
    companion.replaceChildren();
    companion.style.background = paint.bg;
    companion.style.color = paint.fg;
    companion.style.colorScheme = theme;
    if (mode === "ranges") {
      fillRanges();
      return;
    }
    if (mode === "bookmarks" && typeof root.__wrBookmarkMenu === "function") {
      root.__wrBookmarkMenu(companion, pending.chat, function () {
        pending.mode = "main";
        showCompanion();
        var backToBookmarks = companion.querySelector && companion.querySelector('[data-wr-summary-action="bookmarks"]');
        if (backToBookmarks && backToBookmarks.focus) backToBookmarks.focus({ preventScroll: true });
      }, function () {
        var trigger = pending && pending.trigger;
        hideCompanion();
        // Dismiss WhatsApp's menu without sending Escape to the chat itself.
        if (document.body && typeof MouseEvent === "function") {
          var OutsideEvent = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
          document.body.dispatchEvent(new OutsideEvent("pointerdown", { bubbles: true, button: 0 }));
          document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
          document.body.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
        }
        if (trigger && trigger.isConnected && trigger.focus) trigger.focus({ preventScroll: true });
      }, function () { if (pending && pending.mode === "bookmarks") placeCompanion(pending.pinned); });
      return;
    }
    companion.appendChild(buttonRow(L("Criar resumo", "Create summary"), "", "open"));
    companion.appendChild(buttonRow(L("Mensagens agendadas", "Scheduled messages"), "", "scheduled"));
    if (typeof root.__wrBookmarkMenu === "function") companion.appendChild(buttonRow(L("Marcadores", "Bookmarks"), "", "bookmarks"));
    if (root.__wrNews && pending.chat && root.__wrNews.eligible(pending.chat.id)) companion.appendChild(buttonRow(L("Ler como notícias", "Read as news"), "", "news"));
  }

  function findMenu(point) {
    if (!document.querySelectorAll) return null;
    var nodes = document.querySelectorAll("ul, [role='menu'], [role='listbox']");
    var best = null;
    var bestDist = 280;
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!el.getBoundingClientRect) continue;
      if (el.id && String(el.id).indexOf("__whatrust") === 0) continue;
      if (el.closest && el.closest("#pane-side, #side")) continue;
      if (el.querySelector && el.querySelector("[data-id]")) continue;
      var rect = el.getBoundingClientRect();
      if (rect.width < 140 || rect.width > 560 || rect.height < 48 || rect.height > 680) continue;
      var dx = point.x < rect.left ? rect.left - point.x : point.x > rect.right ? point.x - rect.right : 0;
      var dy = point.y < rect.top ? rect.top - point.y : point.y > rect.bottom ? point.y - rect.bottom : 0;
      var dist = dx + dy;
      if (dist < bestDist) {
        best = el;
        bestDist = dist;
      }
    }
    return best;
  }

  function pinRect(rect) {
    if (!rect) return null;
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width || 240,
      height: rect.height || 0,
    };
  }

  function showCompanion() {
    if (!pending) return;
    ensureCompanion();
    var menu = findMenu(pending);
    if (menu && menu.getBoundingClientRect) pending.pinned = pinRect(menu.getBoundingClientRect());
    if (!pending.pinned) {
      if (!menu && Date.now() - pending.at < 400) return;
      if (!pending.explicit) {
        hideCompanion();
        return;
      }
      pending.pinned = pinRect(pending.button);
    }
    if (!pending.pinned) return;
    var mode = companion.getAttribute("data-mode");
    var pinKey = [pending.pinned.left, pending.pinned.top, pending.pinned.bottom, pending.pinned.width, root.innerWidth, root.innerHeight].join(":");
    if (pending.placed && mode === pending.mode && pending.pinKey === pinKey) return;
    if (mode !== pending.mode) {
      fillCompanion(pending.mode);
      companion.setAttribute("data-mode", pending.mode);
    }
    placeCompanion(pending.pinned);
    pending.placed = true;
    pending.pinKey = pinKey;
  }

  function pumpCompanion() {
    if (!pending) return;
    showCompanion();
    if (!pending) return;
    if (Date.now() - pending.at > 30000) {
      hideCompanion();
      return;
    }
    menuTimer = setTimeout(pumpCompanion, 120);
  }

  function showRanges(pin) {
    if (!pin) return;
    pending = {
      at: Date.now(),
      x: pin.left || 0,
      y: pin.top || 0,
      explicit: true,
      mode: "ranges",
      button: pin,
      pinned: pin,
    };
    hold(true);
    clearTimeout(menuTimer);
    pumpCompanion();
  }

  function arm(button, explicit, x, y) {
    var rect = button && button.getBoundingClientRect ? button.getBoundingClientRect() : { left: x, top: y, right: x + 32, bottom: y + 32, width: 240 };
    pending = { at: Date.now(), x: x, y: y, explicit: explicit, mode: "create", button: pinRect(rect), trigger: button, chat: activeChat(),
      identity: typeof root.__wrMediaAccountIdentity === "function" ? root.__wrMediaAccountIdentity() : "" };
    hold(true);
    clearTimeout(menuTimer);
    pumpCompanion();
  }

  function ensureCard() {
    if (card) return;
    card = document.createElement("div");
    card.id = "__whatrust_summary_card";
    card.setAttribute("data-wr-chat-summary", "card");
    card.setAttribute("dir", "auto");
    card.style.cssText = "position:fixed;top:72px;right:16px;z-index:100004;display:none;width:min(380px,calc(100vw - 32px));max-height:min(420px,calc(100vh - 96px));overflow:auto;box-sizing:border-box;padding:14px;border-radius:14px;box-shadow:0 12px 28px #0006;font:14px/1.4 system-ui";
    document.documentElement.appendChild(card);
  }

  // `inline` asks for the end of the chat instead of the floating card, which
  // stays the fallback while the end of the chat is not on screen.
  function paintCard(text, actions, inline) {
    clearLive();
    if (inline && openId) {
      live = { chat: openId, box: document.createElement("div") };
      live.box.setAttribute("data-wr-summary-block", "live");
      live.box.setAttribute("data-wr-chat-summary", "live");
      live.box.setAttribute("role", "status");
      live.box.setAttribute("dir", "auto");
      colors();
      live.box.style.cssText = blockStyle(summaryColors(theme === "dark"));
      fillCard(live.box, text, actions);
      if (placeLive()) {
        if (card) card.style.display = "none";
        return;
      }
    }
    ensureCard();
    var paint = colors();
    card.style.display = "block";
    card.style.background = paint.bg;
    card.style.color = paint.fg;
    fillCard(card, text, actions);
  }

  function fillCard(card, text, actions) {
    card.replaceChildren();
    var body = document.createElement("div");
    body.style.whiteSpace = "pre-wrap";
    body.textContent = text;
    card.appendChild(body);
    if (actions && actions.length) {
      var row = document.createElement("div");
      row.style.cssText = "display:flex;gap:8px;margin-top:12px";
      actions.forEach(function (action) {
        var button = document.createElement("button");
        button.type = "button";
        button.textContent = action.label;
        button.setAttribute("data-wr-chat-summary", "card");
        button.style.cssText = "border:0;border-radius:8px;padding:6px 10px;cursor:pointer;font:inherit;background:transparent;color:inherit;text-decoration:underline";
        button.addEventListener("click", function (event) {
          event.preventDefault();
          event.stopPropagation();
          action.fn();
        });
        row.appendChild(button);
      });
      card.appendChild(row);
    }
  }

  var live = null;
  function clearLive() {
    if (live && live.box.parentNode) live.box.parentNode.removeChild(live.box);
    live = null;
  }

  function chatTail() {
    var main = document.getElementById("main");
    if (!main || !main.querySelectorAll) return null;
    var rows = mountedMessages(main);
    var row = rows[rows.length - 1];
    return row ? { row: row, main: main, scroller: chatScroller(row, main), bottom: atChatBottom(row, main) } : null;
  }

  // Keeps the progress under the newest message, following it when another one
  // arrives. False when the end of the chat is not on screen.
  function placeLive() {
    if (!live || live.chat !== openId) return false;
    var tail = chatTail();
    if (!tail || !tail.bottom) return !!live.box.isConnected;
    if (live.box.parentNode !== tail.row) {
      tail.row.appendChild(live.box);
      if (tail.scroller) tail.scroller.scrollTop = tail.scroller.scrollHeight;
    }
    return true;
  }

  function hideCard() {
    clearLive();
    if (card) card.style.display = "none";
  }

  function dropRun(id) {
    var run = runs[id];
    if (run) run.drop = true;
  }

  var sessionEpoch = 0;
  function sessionContext() {
    var identity = null;
    if (typeof root.__wrMediaAccountIdentity === "function") {
      try { identity = root.__wrMediaAccountIdentity() || ""; } catch (_) { identity = ""; }
    }
    return { wpp: root.WPP, identity: identity, epoch: sessionEpoch };
  }

  function sameSession(context) {
    if (!context || context.epoch !== sessionEpoch || root.__whatrustLocked || root.WPP !== context.wpp) return false;
    if (context.identity === null) return true;
    try { return typeof root.__wrMediaAccountIdentity === "function" && (root.__wrMediaAccountIdentity() || "") === context.identity; }
    catch (_) { return false; }
  }

  function currentRunValid(id) {
    var run = runs[id];
    return !!run && !run.drop && currentRun === id && sameSession(run.session);
  }

  root.__wrChatSummaryLockChanged = function () {
    sessionEpoch++;
    if (!root.__whatrustLocked) { watchChat(); return; }
    setupSeq++;
    if (currentRun) dropRun(currentRun);
    currentRun = 0;
    inflight = false;
    hideCard();
    syncEntriesSession();
    paintAll();
  };

  function rangeTitle(range) {
    if (range === "today") return L("Hoje", "Today");
    if (range === "unread") return L("O que você perdeu", "What you missed");
    var match = /^(\d+)([hd])$/.exec(range);
    if (match) {
      var n = Number(match[1]);
      if (match[2] === "h") return n === 1 ? L("Última hora", "Last hour") : L("Últimas " + n + " horas", "Last " + n + " hours");
      return n === 1 ? L("Último dia", "Last day") : L("Últimos " + n + " dias", "Last " + n + " days");
    }
    return L("Última hora", "Last hour");
  }

  // The period a summary covers. The date is written once when both ends fall
  // on the same day, and the year only when it is not this year.
  function spanLabel(entry) {
    var lang = root.__WR_LANG === "en" ? "en" : "pt";
    var from = new Date(entry.sampled && entry.covered_from_ms || entry.window_start_ms || entry.covered_from_ms);
    var to = new Date(entry.window_end_ms);
    var year = new Date().getFullYear();
    function text(at, withDay) {
      var options = { hour: "numeric", minute: "2-digit" };
      if (withDay) {
        options.month = "short";
        options.day = "numeric";
        if (from.getFullYear() !== year || to.getFullYear() !== year) options.year = "numeric";
      }
      return at.toLocaleString(lang, options);
    }
    return text(from, true) + " – " + text(to, from.toDateString() !== to.toDateString());
  }

  function detailLabel(entry) {
    var parts = [rangeTitle(entry.range)];
    var count = Number(entry.message_count) || 0;
    parts.push(count + " " + (count === 1 ? L("mensagem", "message") : L("mensagens", "messages")));
    if (entry.sampled) {
      if (entry.partial_reason === "context") parts.push(L("Limite do modelo: mensagens mais recentes", "Model limit: newest messages only"));
      else if (entry.partial_reason === "history") parts.push(L("Histórico anterior indisponível", "Earlier history unavailable"));
      else if (entry.partial_reason === "both") parts.push(L("Histórico limitado e limite do modelo", "History and model limits reached"));
      else parts.push(L("Cobertura parcial", "Partial coverage"));
    }
    return parts.join(" · ");
  }

  function plainSummary(entry) {
    return [spanLabel(entry), detailLabel(entry), bulletLines(entry.points)].join("\n");
  }

  function bulletLines(points) {
    return (points || []).map(function (point) { return "• " + point; }).join("\n");
  }

  function copyText(entry) {
    var text = plainSummary(entry);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () {});
      return;
    }
    var area = document.createElement("textarea");
    area.value = text;
    document.documentElement.appendChild(area);
    area.select();
    try { document.execCommand("copy"); } catch (e) {}
    area.remove();
  }

  function remember(entry) {
    if (!entry || !entry.id) return;
    var next = [];
    var replaced = false;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].chat_id === entry.chat_id && entries[i].range === entry.range) {
        next.push(entry);
        replaced = true;
      } else if (entries[i].id !== entry.id) next.push(entries[i]);
    }
    if (!replaced) next.push(entry);
    entries = next;
    trimEntries();
  }

  function findBlock(row, id) {
    var kids = row.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].getAttribute && kids[i].getAttribute("data-wr-summary-block") === id) return kids[i];
    }
    return null;
  }

  function blockStyle(paint) {
    return "margin:6px 8px;padding:8px 10px;border-radius:8px;background:" + paint.bg + ";color:" + paint.fg + ";font:13px/1.4 system-ui;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);box-shadow:inset 0 0 0 1px " + paint.line;
  }

  function paintBlock(row, entry) {
    var id = String(entry.id);
    var box = findBlock(row, id);
    colors();
    var paint = summaryColors(theme === "dark");
    var sig = theme + ":" + entry.updated_at + ":" + (entry.points || []).join("|");
    if (box && box.getAttribute("data-sig") === sig) return;
    var host = row.ownerDocument && row.ownerDocument.getElementById ? row.ownerDocument.getElementById("main") : null;
    if (host && host.querySelectorAll) {
      var copies = host.querySelectorAll("[data-wr-summary-block]");
      for (var c = 0; c < copies.length; c++) {
        if (copies[c].getAttribute("data-wr-summary-block") !== id || copies[c] === box) continue;
        if (copies[c].parentNode) copies[c].parentNode.removeChild(copies[c]);
      }
    }
    if (!box) {
      box = document.createElement("div");
      box.setAttribute("data-wr-summary-block", id);
      box.setAttribute("data-wr-chat-summary", id);
      box.setAttribute("dir", "auto");
      row.appendChild(box);
    }
    box.setAttribute("data-sig", sig);
    box.style.cssText = blockStyle(paint);
    box.replaceChildren();
    var title = document.createElement("div");
    title.style.fontWeight = "700";
    title.textContent = spanLabel(entry);
    box.appendChild(title);
    var meta = document.createElement("div");
    meta.style.cssText = "font-size:12px;margin:2px 0 6px;color:" + paint.muted;
    meta.textContent = detailLabel(entry);
    box.appendChild(meta);
    var list = document.createElement("ul");
    list.style.cssText = "margin:0;padding:0;list-style:none";
    (entry.points || []).forEach(function (point) {
      var item = document.createElement("li");
      item.setAttribute("dir", "auto");
      item.style.cssText = "display:block;margin:3px 0;padding-inline-start:1.15em;text-indent:-1.15em";
      item.textContent = "• " + point;
      list.appendChild(item);
    });
    box.appendChild(list);
    var actions = document.createElement("div");
    function link(label, fn) {
      var button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.setAttribute("data-wr-chat-summary", "action");
      button.style.cssText = "margin:8px 8px 0 0;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-decoration:underline;cursor:pointer";
      button.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        fn();
      });
      actions.appendChild(button);
    }
    link(L("Copiar", "Copy"), function () { copyText(entry); });
    link(L("Atualizar", "Refresh"), function () {
      if (entry.range === "unread") summarizeMissed(entry.window_start_ms, true, /^(history|both)$/.test(entry.partial_reason || ""));
      else begin(entry.range);
    });
    link(L("Apagar", "Delete"), function () {
      var session = sessionContext();
      Object.keys(runs).forEach(function (id) {
        var run = runs[id];
        if (run && run.chat === entry.chat_id && run.range === entry.range) run.drop = true;
      });
      invoke("chat_summary_delete", { id: entry.id }).then(function () {
        if (!sameSession(session)) return;
        entriesVersion[entry.chat_id] = (entriesVersion[entry.chat_id] || 0) + 1;
        entries = entries.filter(function (item) { return item.id !== entry.id; });
        if (box.parentNode) box.parentNode.removeChild(box);
      }).catch(function (error) {
        if (sameSession(session) && String(error && error.message || error).indexOf("summary_storage_corrupt") !== -1 && sameChat({ id: entry.chat_id })) {
          summaryStorageCorrupt = true;
          showStorageError(entry.chat_id);
        }
      });
    });
    box.appendChild(actions);
  }

  function mountedMessages(main) {
    var all = main.querySelectorAll("[data-id]");
    var rows = [];
    for (var i = 0; i < all.length; i++) {
      var node = all[i];
      var parent = node.parentElement;
      if (parent && parent.closest && parent.closest("[data-id]")) continue;
      var data = attr(node, "data-id");
      if (!data || !messageToken(data)) continue;
      rows.push(node);
    }
    return rows;
  }

  function messageTimes() {
    var map = Object.create(null);
    var chat = rawChat(openId);
    var models = modelList(chat && chat.msgs);
    for (var i = 0; i < models.length; i++) {
      var msg = models[i];
      if (!msg) continue;
      var id = typeof msg.id === "string" ? msg.id : widText(msg.id);
      var at = stampOf(msg);
      if (!id || !at) continue;
      map[id] = at;
      map.__latest = Math.max(map.__latest || 0, at);
      var token = messageToken(id);
      if (token) map[token] = at;
    }
    return map;
  }

  function chatScroller(node, main) {
    for (var cur = node && node.parentElement; cur; cur = cur.parentElement) {
      var overflow = "";
      try { overflow = getComputedStyle(cur).overflowY; } catch (e) {}
      if ((overflow === "auto" || overflow === "scroll" || overflow === "overlay") && cur.clientHeight && cur.scrollHeight > cur.clientHeight + 2) {
        return cur;
      }
      if (cur === main) break;
    }
    return null;
  }

  function atChatBottom(node, main) {
    var scroller = chatScroller(node, main);
    if (scroller) {
      // Our own cards add height below the last WhatsApp message. Do not
      // mistake that height for the user scrolling away from the chat tail.
      var extra = 0;
      var blocks = scroller.querySelectorAll ? scroller.querySelectorAll("[data-wr-summary-block]") : [];
      for (var i = 0; i < blocks.length; i++) {
        var rect = blocks[i].getBoundingClientRect && blocks[i].getBoundingClientRect();
        if (!rect) continue;
        var margin = 0;
        try { var style = getComputedStyle(blocks[i]); margin = (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0); } catch (e) {}
        extra += rect.height + margin;
      }
      return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 8 + extra;
    }
    // A short, non-scrolling conversation is already at its bottom.
    if (!node || !main || !node.getBoundingClientRect || !main.getBoundingClientRect) return false;
    var row = node.getBoundingClientRect();
    var view = main.getBoundingClientRect();
    return row.height > 0 && row.bottom <= view.bottom + 8 && row.bottom >= view.top;
  }

  function tailCoversSummary(tail, latest, end, atBottom) {
    return !!(tail && tail.at && latest && end && atBottom && tail.at <= end && latest <= end);
  }

  function missedMarker(main) {
    if (!document.createTreeWalker) return null;
    // Message rows are skipped whole, so only the few nodes between them are
    // read and a message that says "unread" is never taken for the marker.
    var walker = document.createTreeWalker(main, 5, { acceptNode: function (node) {
      if (node.nodeType === 3) {
        return unreadMarkerText(node.nodeValue, node.parentElement.closest('[aria-live="polite"]')) ? 1 : 3;
      }
      var tag = node.tagName.toLowerCase();
      return tag === "header" || tag === "footer" || node.hasAttribute("data-id") || node.hasAttribute("data-wr-chat-summary") ? 2 : 3;
    } });
    var found = null;
    while (walker.nextNode()) found = walker.currentNode;
    return found;
  }

  var lastMarkerLog = "";
  function markerLog(detail) {
    if (openId + detail === lastMarkerLog) return;
    lastMarkerLog = openId + detail;
    crumb("summary: unread marker " + detail);
  }

  // The stretch missed in the open chat. WhatsApp removes its marker a couple
  // of seconds after the end of the chat is seen, so a copy takes its place and
  // the button stays until another chat is opened.
  var missed = null;
  var missedButton = null;

  function childWithin(parent, node) {
    while (node && node.parentElement !== parent) node = node.parentElement;
    return node;
  }

  function noteMarker(main, marker) {
    var host = marker.parentElement;
    var nodes = main.querySelectorAll("[data-id]");
    var times = messageTimes();
    for (var i = 0; i < nodes.length; i++) {
      if (!(marker.compareDocumentPosition(nodes[i]) & 4)) continue;
      var id = attr(nodes[i], "data-id");
      var at = times[id] || times[messageToken(id)] || 0;
      if (!at) continue;
      var count = markerCount(marker.nodeValue);
      if (!count) {
        var chat = rawChat(openId);
        modelList(chat && chat.msgs).forEach(function (msg) {
          if (msg && !(msg.id && msg.id.fromMe) && stampOf(msg) >= at) count++;
        });
      }
      markerLog("found count=" + count);
      if (count < 2) return false;
      var line = host;
      while (line.parentElement !== main && !line.parentElement.contains(nodes[i])) line = line.parentElement;
      var copy = line.cloneNode(true);
      copy.querySelectorAll("[data-wr-chat-summary]").forEach(function (node) { node.remove(); });
      copy.querySelectorAll("[aria-live]").forEach(function (node) { node.removeAttribute("aria-live"); });
      copy.setAttribute("data-wr-chat-summary", "missed-line");
      missed = { chat: openId, start: at, first: id, list: line.parentElement, copy: copy };
      return true;
    }
    markerLog("found without a known message");
    return false;
  }

  // In WhatsApp Business accounts WhatsApp can open a chat without its marker.
  // Its unread count is then the only sign of what was missed, and opening the
  // chat clears it, so the count is noted as it goes.
  var OPEN_WAIT_MS = 15000;
  var opened = { at: 0 };
  var cleared = null;

  // WhatsApp learns from the phone whether its app is WhatsApp Business. The
  // answer is not kept, since it is missing until the account has loaded.
  var businessLogged = "";
  function businessAccount() {
    var answer;
    try { answer = root.WPP.profile.isBusiness(); } catch (e) {}
    if (String(answer) !== businessLogged) {
      businessLogged = String(answer);
      crumb("summary: business account " + businessLogged);
    }
    return answer === true;
  }

  function watchUnread() {
    try {
      root.WPP.whatsapp.ChatStore.on("change:unreadCount", function (chat, count, before) {
        before = Number(before) || 0;
        if (root.__whatrustLocked || before < 2 || before <= (Number(count) || 0)) return;
        var id = normalizeChatId(widText(chat && chat.id));
        // The count can go down in steps. The first one had all of it.
        if (cleared && cleared.chat === id && Date.now() - cleared.at < OPEN_WAIT_MS) return;
        cleared = { chat: id, count: before, at: Date.now() };
        if (id === openId) schedulePaint();
      });
    } catch (e) { crumb("summary: unread counts are not available"); }
  }

  function countsAsUnread(msg) {
    return !!(msg && msg.id && !msg.id.fromMe && stampOf(msg)) &&
      !/e2e|notification|gp2|protocol|revoked|reaction|call_log|debug/.test(String(msg.type || ""));
  }

  // The oldest of the `count` newest messages received up to `until`. History
  // may still be arriving, so a short answer is asked for again. WhatsApp also
  // counts some entries that are not kept, so it need not reach the count.
  function firstMissed(chatId, count, until) {
    var tries = 0;
    var last = 0;
    function attempt() {
      var seen = Object.create(null);
      var visited = Object.create(null);
      var list = [];
      var cursor = "";
      var pages = 0;
      function take(raw) {
        var id = rawId(raw);
        if (!id || seen[id] || !countsAsUnread(raw) || stampOf(raw) > until) return;
        seen[id] = true;
        list.push({ id: id, at: stampOf(raw) });
      }
      function pick() {
        var found = list.slice(0, count);
        if (!found.length) return null;
        // Leaves out the old time of a message that arrived late.
        var before = list.slice(count, count + 9).map(function (row) { return row.at; });
        var ends = found.slice(-Math.min(5, Math.ceil(found.length / 2))).map(function (row) { return row.at; });
        var limit = before.length > 2 ? middle(before) : middle(ends) - 86400000;
        var times = found.map(function (row) { return row.at; }).filter(function (at) { return at >= limit; });
        var last = found[found.length - 1];
        return { id: last.id, at: times.length ? Math.min.apply(null, times) : last.at, count: found.length };
      }
      function page() {
        if (openId !== chatId || root.__whatrustLocked) return Promise.resolve(null);
        var args = { count: 100 };
        if (cursor) { args.direction = "before"; args.id = cursor; }
        return withTimeout(Promise.resolve().then(function () { return root.WPP.chat.getMessages(chatId, args); }), PAGE_WAIT_MS).then(function (result) {
          var end = oldestEnd(result.value);
          end.rows.slice().reverse().forEach(take);
          if (list.length >= count || historyStep(cursor, visited, end.id, false) !== "next" || ++pages >= 40) return pick();
          cursor = end.id;
          visited[cursor] = true;
          return page();
        });
      }
      return page().then(function (found) {
        if (openId !== chatId || root.__whatrustLocked) return null;
        var got = found ? found.count : 0;
        if (got === count || got === last && got > count / 2 || ++tries >= 4) return found;
        last = got;
        return new Promise(function (resolve) { setTimeout(resolve, 2500); }).then(attempt);
      });
    }
    return attempt();
  }

  function ownLine(count) {
    var line = document.createElement("div");
    line.setAttribute("data-wr-chat-summary", "missed-line");
    line.setAttribute("dir", "auto");
    var pill = document.createElement("span");
    pill.textContent = L(count.toLocaleString("pt-BR") + " mensagens não lidas", count.toLocaleString("en-US") + " unread messages");
    var close = document.createElement("button");
    close.type = "button";
    close.textContent = "✕";
    close.setAttribute("aria-label", L("Fechar", "Close"));
    close.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (missed && missed.copy === line) missed.closed = true;
      paintAll();
    });
    line.append(pill, close);
    return line;
  }

  // Starts our own line for a chat that was just opened with unread messages.
  // WhatsApp's marker replaces it if it shows up after all. The line does not
  // wait for the first missed message, which can take long to find.
  function startOwnLine() {
    var drop = cleared;
    if (!drop || drop.used || drop.chat !== openId || opened.at - drop.at > OPEN_WAIT_MS) return;
    drop.used = true;
    if (!businessAccount()) return;
    var visit = opened;
    var line = { chat: drop.chat, start: 0, first: "", list: document.createElement("div"), copy: ownLine(drop.count), own: true, place: "" };
    function show() {
      if (missed || opened !== visit) return;
      missed = line;
      paintAll();
      if (missed === line) crumb("summary: own unread line shown count=" + drop.count + " place=" + (line.place || "none") + " group=" + /@g\.us$/.test(drop.chat));
    }
    line.ready = firstMissed(drop.chat, drop.count, drop.at + 2000).then(function (first) {
      crumb("summary: own unread line count=" + drop.count + " found=" + (first ? first.count : 0));
      if (!first) return;
      line.start = first.at;
      line.first = first.id;
      // WhatsApp counts a few entries it keeps no message for. A larger gap
      // means the rest of the history is not on this computer.
      line.short = first.count < drop.count * 0.8;
      if (missed === line) paintAll();
    });
    // Leaves WhatsApp a moment to draw its own first.
    setTimeout(function () {
      line.ready.then(show);
      setTimeout(show, 700);
    }, 600);
  }

  function summarizeOwnLine(line) {
    if (line.start) { summarizeMissed(line.start, false, line.short); return; }
    paintCard(L("Lendo as mensagens…", "Reading messages…"), [{ label: L("Cancelar", "Cancel"), fn: hideCard }], true);
    var shown = live;
    line.ready.then(function () {
      // Cancelled, or another summary was started meanwhile.
      if (missed !== line || shown !== live || !shown && (!card || card.style.display === "none")) return;
      if (line.start) summarizeMissed(line.start, false, line.short);
      else paintCard(explain("empty"), [{ label: L("Fechar", "Close"), fn: hideCard }], true);
    });
  }

  // Our own line goes above the first missed message when that is on screen.
  // Otherwise it floats at the top of the chat, so it is in view wherever
  // WhatsApp leaves the chat.
  function placeOwnLine(main) {
    var rows = mountedMessages(main);
    var scroller = rows.length && chatScroller(rows[rows.length - 1], main);
    var view = (scroller || main).getBoundingClientRect();
    if (!missed.place) {
      var first = missed.first && rows.filter(function (node) { return sameMessage(attr(node, "data-id"), missed.first); })[0];
      var row = first && first.getBoundingClientRect();
      if (row && row.top >= view.top && row.top < view.bottom) { missed.place = "first"; missed.first = attr(first, "data-id"); }
      else missed.place = "top";
    }
    // The progress and then the card take over from the floating line.
    if (missed.place === "top" && (missed.closed || live && live.chat === openId || inflight && runs[currentRun] && runs[currentRun].chat === openId || entries.some(function (entry) {
      return entry.chat_id === openId && entry.range === "unread" && entry.window_start_ms === missed.start;
    }))) { missed.copy.remove(); return null; }
    colors();
    var pill = missed.copy.firstChild;
    var look = "padding:6px 12px;border-radius:8px;" + (theme === "dark" ? "background:#1d1f1f;color:#b9bcbc;" : "background:#fff;color:#5b6368;");
    pill.style.cssText = "display:inline-block;white-space:nowrap;font:12px/1.4 system-ui;" + (missed.place === "first" ? look + "box-shadow:0 1px 1px #0002" : "");
    missed.copy.lastChild.style.cssText = missed.place === "first" ? "display:none" : "border:0;margin:0;margin-inline-start:8px;padding:2px 4px;background:transparent;color:inherit;font:12px/1.4 system-ui;cursor:pointer";
    if (missed.place === "first") {
      missed.copy.style.cssText = "display:flex;justify-content:center;margin:8px 0";
      return placeMissedCopy(main);
    }
    if (missed.copy.parentNode !== main) main.appendChild(missed.copy);
    missed.copy.style.cssText = look + "position:absolute;z-index:3;display:flex;align-items:center;box-shadow:0 2px 8px #0005;top:0;left:0";
    // Leaves room for WhatsApp's floating date.
    var spot = missed.copy.getBoundingClientRect();
    missed.copy.style.top = Math.round(view.top + 44 - spot.top) + "px";
    missed.copy.style.left = Math.round(view.left + (view.width - spot.width) / 2 - spot.left) + "px";
    return pill;
  }

  // Puts the copy back where the marker was, above the first missed message.
  function placeMissedCopy(main) {
    var first = main.querySelector('[data-id="' + cssEscape(missed.first) + '"]');
    if (!first) { missed.copy.remove(); return null; }
    if (!missed.list.isConnected || !missed.list.contains(first)) {
      var rows = main.querySelectorAll("[data-id]");
      var list = first.parentElement;
      while (list !== main && !list.contains(rows[rows.length - 1])) list = list.parentElement;
      missed.list = list;
    }
    var before = childWithin(missed.list, first);
    if (missed.copy.nextElementSibling !== before) missed.list.insertBefore(missed.copy, before);
    var walker = document.createTreeWalker(missed.copy, 4);
    return walker.nextNode() ? walker.currentNode.parentElement : null;
  }

  // The button lives inside the marker's own text element, so it stays beside
  // the count however WhatsApp lays the marker out. If WhatsApp rewrites that
  // text the button goes with it and the next paint adds it back.
  function paintMissed(main) {
    var marker = root.__whatrustLocked ? null : missedMarker(main);
    // The page can show another chat before the next chat check notices.
    if (marker && !sameChat({ id: openId })) { watchChat(); return; }
    var host = marker && noteMarker(main, marker) ? marker.parentElement : null;
    if (missed && missed.chat !== openId) missed = null;
    if (!missed && !root.__whatrustLocked) startOwnLine();
    if (!host && missed && !root.__whatrustLocked) host = missed.own ? placeOwnLine(main) : placeMissedCopy(main);
    main.querySelectorAll('[data-wr-chat-summary="missed-line"]').forEach(function (line) {
      if (!missed || line !== missed.copy || !line.contains(host)) line.remove();
    });
    main.querySelectorAll('[data-wr-chat-summary="missed"]').forEach(function (button) {
      if (button !== missedButton || button.parentNode !== host) button.remove();
    });
    if (!host) { missedButton = null; return; }
    colors();
    var accent = theme === "dark" ? "#21c063" : "#00704f";
    if (!missedButton || missedButton.parentNode !== host) {
      missedButton = document.createElement("button");
      missedButton.type = "button";
      missedButton.setAttribute("data-wr-chat-summary", "missed");
      missedButton.setAttribute("aria-label", L("Resumir as mensagens perdidas", "Summarize missed messages"));
      missedButton.textContent = "✦ " + L("Resumir", "Summarize");
      ["pointerdown", "mousedown"].forEach(function (type) {
        missedButton.addEventListener(type, function (event) { event.stopPropagation(); });
      });
      missedButton.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        if (missed && missed.own) summarizeOwnLine(missed);
        else if (missed) summarizeMissed(missed.start);
      });
      host.appendChild(missedButton);
    }
    if (attr(missedButton, "data-theme") !== theme) {
      missedButton.setAttribute("data-theme", theme);
      missedButton.style.cssText = "display:inline-block;margin:-3px 0;margin-inline:8px 0;padding:1px 9px;border:1px solid " + accent + ";border-radius:999px;background:transparent;color:" + accent + ";font:600 12px/16px system-ui;text-transform:none;letter-spacing:normal;white-space:nowrap;vertical-align:baseline;cursor:pointer;pointer-events:auto";
    }
  }

  // Scrolls to the newest message. WhatsApp may have loaded only the stretch
  // around the first unread one, so it is asked to open the end if scrolling
  // alone does not get there.
  function toChatEnd(chatId) {
    var tries = 0;
    return new Promise(function (resolve) {
      (function step() {
        if (openId !== chatId || !sameChat({ id: chatId })) { resolve(false); return; }
        var tail = chatTail();
        if (tail && tail.scroller) tail.scroller.scrollTop = tail.scroller.scrollHeight;
        var newest = stampOf(rawChat(chatId));
        var times = messageTimes();
        var id = tail ? attr(tail.row, "data-id") : "";
        var at = times[id] || times[messageToken(id)] || 0;
        if (tail && tries && at && at >= Math.max(newest, times.__latest || 0)) { resolve(true); return; }
        if (tries === 5) {
          var open = root.WPP && root.WPP.chat && root.WPP.chat.openChatBottom;
          if (typeof open === "function") Promise.resolve().then(function () { return open(chatId); }).catch(function () { crumb("summary: could not open the end of the chat"); });
        }
        // A newest entry that draws no row, such as a reaction, never matches.
        if (++tries > 20) { resolve(!!tail); return; }
        setTimeout(step, 100);
      })();
    });
  }

  function reveal(entry) {
    toChatEnd(entry.chat_id).then(function () {
      var tries = 0;
      (function step() {
        if (openId !== entry.chat_id || !sameChat({ id: entry.chat_id })) return;
        paintAll();
        var box = document.querySelector("[data-wr-summary-block='" + cssEscape(entry.id) + "']");
        if (!box) {
          if (++tries < 15) setTimeout(step, 100);
          else showWhole(entry);
          return;
        }
        var tail = chatTail();
        var scroller = tail && tail.scroller;
        if (!scroller) return;
        var place = box.getBoundingClientRect();
        var view = scroller.getBoundingClientRect();
        // Start a long summary at its top instead of its last lines.
        if (place.height > view.height - 24) scroller.scrollTop += place.top - view.top - 12;
        else if (tail.row.contains(box)) scroller.scrollTop = scroller.scrollHeight;
        else scroller.scrollTop += place.top - view.top - (view.height - place.height) / 2;
      })();
    });
  }

  function showWhole(entry) {
    paintCard(plainSummary(entry), [{ label: L("Fechar", "Close"), fn: hideCard }]);
  }

  function summarizeMissed(from, again, short) {
    var chat = activeChat();
    if (!chat || !from) return;
    var saved = entries.filter(function (entry) {
      return entry.chat_id === chat.id && entry.range === "unread" && entry.window_start_ms === from;
    })[0];
    var newest = Math.max(stampOf(rawChat(chat.id)), messageTimes().__latest || 0);
    if (saved && !again && !inflight && newest && newest <= saved.window_end_ms) { reveal(saved); return; }
    toChatEnd(chat.id).then(function () {
      if (sameChat(chat)) begin("unread", { start: from, inline: true, short: short });
    });
  }

  var lastPaintDiagnostic = "";
  function paintDiagnostic(detail) {
    if (detail === lastPaintDiagnostic) return;
    lastPaintDiagnostic = detail;
    crumb("summary: placement " + detail);
  }

  function paintAll() {
    syncEntriesSession();
    var main = document.getElementById("main");
    if (!main || !main.querySelectorAll) return;
    if (!root.__whatrustLocked && typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy()) {
      if (entries.length) paintDiagnostic("page busy");
      return;
    }
    paintMissed(main);
    if (live && placeLive() && card) card.style.display = "none";
    var mine = [];
    for (var e = 0; e < entries.length; e++) {
      if (entries[e] && entries[e].chat_id === openId) mine.push(entries[e]);
    }
    if (!mine.length) {
      var stale = main.querySelectorAll("[data-wr-summary-block]");
      for (var s = 0; s < stale.length; s++) {
        if (stale[s].getAttribute("data-wr-summary-block") !== "live" && stale[s].parentNode) stale[s].parentNode.removeChild(stale[s]);
      }
      return;
    }
    var nodes = mountedMessages(main);
    var times = messageTimes();
    var described = [];
    for (var i = 0; i < nodes.length; i++) {
      var data = attr(nodes[i], "data-id");
      var token = messageToken(data) || data;
      var children = nodes[i].querySelectorAll ? nodes[i].querySelectorAll("[data-id]") : [];
      var tokens = [];
      var at = times[data] || times[token] || 0;
      for (var child = 0; child < children.length; child++) {
        var childId = attr(children[child], "data-id");
        var childToken = messageToken(childId);
        if (childToken) tokens.push(childId);
        at = Math.max(at, times[childId] || times[childToken] || 0);
      }
      described.push({ row: nodes[i], token: data, tokens: tokens, at: at });
    }
    var keep = Object.create(null);
    var matched = 0;
    var visible = 0;
    mine.forEach(function (entry) {
      var tail = described[described.length - 1];
      var confirmed = tailCoversSummary(tail, times.__latest, entry.window_end_ms, tail && atChatBottom(tail.row, main));
      var index = summarySlot(described, entry, confirmed);
      if (index < 0) return;
      matched++;
      var row = described[index].row;
      if (!nearViewport(row)) return;
      visible++;
      keep[entry.id] = true;
      var scroller = confirmed && chatScroller(row, main);
      var previousHeight = scroller && scroller.scrollHeight;
      var hadBlock = !!findBlock(row, String(entry.id));
      paintBlock(row, entry);
      if (scroller && !hadBlock && scroller.scrollHeight > previousHeight) {
        scroller.scrollTop += scroller.scrollHeight - previousHeight;
      }
    });
    var last = described[described.length - 1];
    paintDiagnostic("saved=" + mine.length + " rows=" + described.length + " timed=" + described.filter(function (row) { return !!row.at; }).length + " matched=" + matched + " visible=" + visible + " bottom=" + !!(last && atChatBottom(last.row, main)) + " latestCovered=" + !!(times.__latest && mine.some(function (entry) { return times.__latest <= entry.window_end_ms; })));
    var boxes = main.querySelectorAll("[data-wr-summary-block]");
    for (var n = 0; n < boxes.length; n++) {
      var id = boxes[n].getAttribute("data-wr-summary-block");
      if (id !== "live" && !keep[id] && boxes[n].parentNode) boxes[n].parentNode.removeChild(boxes[n]);
    }
  }

  function showStorageError(chatId) {
    paintCard(explain("summary_storage_corrupt"), [
      { label: L("Tentar novamente", "Try again"), fn: function () {
        if (!sameChat({ id: chatId })) { hideCard(); return; }
        loadEntries(chatId).then(function (loaded) { if (loaded && sameChat({ id: chatId })) hideCard(); });
      } },
      { label: L("Fechar", "Close"), fn: hideCard },
    ]);
  }

  function loadEntries(chatId) {
    var session = sessionContext();
    var version = entriesVersion[chatId] || 0;
    return invoke("chat_summaries", { chat_id: chatId }).then(function (list) {
      if (!sameSession(session) || chatId !== openId || version !== (entriesVersion[chatId] || 0)) return false;
      summaryStorageCorrupt = false;
      entriesChat = chatId;
      entries = entries.filter(function (item) { return item.chat_id !== chatId; }).concat(list || []);
      trimEntries();
      paintAll();
      return true;
    }).catch(function (error) {
      if (sameSession(session) && chatId === openId && version === (entriesVersion[chatId] || 0) &&
          String(error && error.message || error).indexOf("summary_storage_corrupt") !== -1) {
        summaryStorageCorrupt = true;
        entriesChat = chatId;
        if (!inflight && (!card || card.style.display === "none")) showStorageError(chatId);
      }
      return false;
    });
  }

  function noteSender(raw) {
    if (senderLogged || !raw) return;
    var field = senderField(raw);
    if (field === "none") return;
    senderLogged = true;
    crumb("summary: sender " + field);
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

  function rawChat(chatId) {
    var wpp = root.WPP;
    if (!wpp || !wpp.chat) return null;
    try {
      if (typeof wpp.chat.get === "function") {
        var found = wpp.chat.get(chatId);
        if (found && (typeof found.then !== "function" || found.id)) return found;
      }
    } catch (e) {}
    try {
      var active = wpp.chat.getActiveChat && wpp.chat.getActiveChat();
      if (active && (typeof active.then !== "function" || active.id) && normalizeChatId(widText(active.id)) === chatId) return active;
    } catch (e2) {}
    return null;
  }

  function collect(chatId, start, end, runId) {
    var wpp = root.WPP;
    if (!wpp || !wpp.chat || typeof wpp.chat.getMessages !== "function") {
      return Promise.resolve({ messages: [], partial: false });
    }
    var seen = Object.create(null);
    var all = [];
    var cursor = "";
    var visited = Object.create(null);
    var pages = 0;
    var chars = 0;
    var reached = false;
    var latestAt = 0;
    var latestToken = "";
    function take(raw) {
      noteSender(raw);
      var at = stampOf(raw);
      var token = messageToken(rawId(raw));
      if (token && at >= start && at <= end && at > latestAt) {
        latestAt = at;
        latestToken = token;
      }
      var msg = mapMessage(raw);
      if (!msg || seen[msg.id]) return false;
      seen[msg.id] = true;
      if (msg.at < start) return false;
      all.push(msg);
      chars += msg.text.length + 24;
      return true;
    }
    function addLoaded(oldest) {
      var chat = rawChat(chatId);
      var models = modelList(chat && chat.msgs);
      for (var i = 0; i < models.length; i++) {
        if (oldest && stampOf(models[i]) < oldest) continue;
        take(models[i]);
      }
    }
    function pack(partial) {
      var incomplete = !!(partial && !reached);
      var oldest = 0;
      if (incomplete && all.length) {
        oldest = all.reduce(function (min, msg) { return Math.min(min, msg.at); }, Infinity);
      }
      addLoaded(oldest);
      return { messages: all, partial: incomplete, anchor: latestToken, pages: pages };
    }
    function step() {
      if (!currentRunValid(runId)) return Promise.resolve({ messages: [], partial: true });
      if (pages >= 250 || all.length >= MAX_MESSAGES || chars >= MAX_CHARS) {
        crumb("summary: history collection limit reached");
        return Promise.resolve(pack(true));
      }
      pages += 1;
      var args = { count: 100 };
      if (cursor) {
        args.direction = "before";
        args.id = cursor;
      }
      return withTimeout(Promise.resolve().then(function () { return wpp.chat.getMessages(chatId, args); }), PAGE_WAIT_MS).then(function (result) {
        if (!currentRunValid(runId)) return { messages: [], partial: true };
        if (!result.ok) {
          crumb("summary: history timed out");
          return pack(true);
        }
        var end = oldestEnd(result.value);
        if (!end.rows.length) return pack(false);
        reached = end.at < start;
        for (var i = end.rows.length - 1; i >= 0; i--) {
          take(end.rows[i]);
          if (all.length >= MAX_MESSAGES || chars >= MAX_CHARS) break;
        }
        var move = historyStep(cursor, visited, end.id, reached);
        if (move === "stall") { crumb("summary: history pagination stalled"); return pack(true); }
        if (move !== "next") return pack(false);
        cursor = end.id;
        visited[cursor] = true;
        return step();
      });
    }
    return step();
  }

  function fillNames(messages, chat) {
    var visible = visibleSenderNames();
    var shownFor = Object.create(null);
    var cardFor = Object.create(null);
    var profileFor = Object.create(null);
    messages.forEach(function (msg) {
      if (!msg || msg.from_me || !msg.person) return;
      var shown = visible[msg.token] || visible[msg.id];
      if (shown) shownFor[msg.person] = shown;
    });
    function apply() {
      messages.forEach(function (msg) {
        if (!msg || msg.from_me) return;
        var shown = visible[msg.token] || visible[msg.id] || (msg.person && shownFor[msg.person]);
        if (shown) {
          msg.sender = shown;
          return;
        }
        if (msg.person && cardFor[msg.person]) {
          msg.sender = cardFor[msg.person];
          return;
        }
        if (msg.sender) return;
        if (msg.person && profileFor[msg.person]) msg.sender = profileFor[msg.person];
      });
      if (!chat || chat.group) return;
      var title = clipName(chat.name);
      if (!title || title === chat.id) return;
      messages.forEach(function (msg) {
        if (msg && !msg.from_me && !msg.sender) msg.sender = title;
      });
    }
    var people = Object.create(null);
    messages.forEach(function (msg) {
      if (msg && !msg.from_me && !msg.sender && msg.person && !shownFor[msg.person]) people[msg.person] = true;
    });
    var keys = Object.keys(people);
    var get = root.WPP && root.WPP.contact && root.WPP.contact.get;
    if (!keys.length || typeof get !== "function") {
      apply();
      return Promise.resolve();
    }
    var pending = Promise.all(keys.map(function (key) {
      return Promise.resolve().then(function () { return get(key); }).then(function (contact) {
        var card = readName(contact, CARD_FIELDS);
        if (card) cardFor[key] = card;
        else {
          var own = displayName(contact, null);
          if (own) profileFor[key] = own;
        }
      }).catch(function () {});
    }));
    return withTimeout(pending, NAME_WAIT_MS).then(function (result) {
      if (!result.ok) crumb("summary: names timed out");
      apply();
    });
  }

  function attachVoice(messages) {
    var notes = newestNotes(messages);
    if (!notes.length) return Promise.resolve();
    return withTimeout(
      invoke("voice_transcripts", { ids: notes.map(function (msg) { return msg.id; }) }),
      VOICE_WAIT_MS
    ).then(function (result) {
      if (!result.ok) {
        crumb("summary: voice timed out");
        return;
      }
      var byId = Object.create(null);
      (result.value || []).forEach(function (hit) {
        if (hit && hit.id && hit.text) byId[hit.id] = hit.text;
      });
      messages.forEach(function (msg) {
        var spoken = byId[msg.id] || byId[msg.token];
        if (!spoken) return;
        spoken = String(spoken);
        if ((msg.kind === "video" || msg.kind === "ptv") && msg.caption) {
          msg.text = msg.caption + " — " + spoken;
        } else msg.text = spoken;
      });
    });
  }

  function finish(runId, entry) {
    var run = runs[runId];
    var valid = currentRunValid(runId);
    delete runs[runId];
    var current = currentRun === runId;
    if (current) {
      currentRun = 0;
      inflight = false;
    }
    if (!valid) { if (current) hideCard(); return; }
    if (!entry) return;
    entriesVersion[entry.chat_id] = (entriesVersion[entry.chat_id] || 0) + 1;
    remember(entry);
    if (entry.chat_id !== openId || !sameChat({ id: entry.chat_id })) return;
    entriesChat = "";
    loadEntries(entry.chat_id);
    paintAll();
    if (!current) return;
    var tail = run.inline ? chatTail() : null;
    hideCard();
    if (run.inline) {
      if (tail && tail.bottom) reveal(entry);
      else paintCard(L("O resumo está pronto.", "Your summary is ready."), [
        { label: L("Mostrar", "Show"), fn: function () { hideCard(); reveal(entry); } },
        { label: L("Fechar", "Close"), fn: hideCard },
      ]);
      return;
    }
    if (!document.querySelector("[data-wr-summary-block='" + cssEscape(entry.id) + "']")) {
      showWhole(entry);
    }
  }

  function showRun(runId, text, canCancel) {
    var run = runs[runId];
    if (!run || run.drop) return;
    run.text = text;
    run.canCancel = canCancel;
    if (!sameChat({ id: run.chat })) return;
    paintCard(text, canCancel ? [
      { label: L("Cancelar", "Cancel"), fn: function () { dropRun(runId); inflight = false; currentRun = 0; hideCard(); } },
    ] : [], run.inline);
  }

  function start(chat, range, transcriptBytes, tokenBudget, options) {
    if (inflight) return;
    inflight = true;
    var runId = ++runSeq;
    currentRun = runId;
    runs[runId] = { drop: false, chat: chat.id, range: range, inline: !!(options && options.inline), session: sessionContext() };
    var offset = tzOffset();
    var bounds = windowBounds(range, Date.now(), offset, options && options.start);
    showRun(runId, L("Lendo as mensagens…", "Reading messages…"), true);
    collect(chat.id, bounds.start, bounds.end, runId).then(function (result) {
      var messages = result && result.messages || [];
      if (!currentRunValid(runId)) return finish(runId, null);
      return attachVoice(messages).then(function () {
        if (!currentRunValid(runId)) return finish(runId, null);
        return fillNames(messages, chat).then(function () {
        if (!currentRunValid(runId)) return finish(runId, null);
        var preparing = tokenBudget ? fitTokenTranscript(messages, bounds.start, bounds.end, offset) : Promise.resolve(buildTranscript(messages, bounds.start, bounds.end, Math.min(MAX_CHARS, Number(transcriptBytes) || 20480), offset));
        return preparing.then(function (built) {
        if (!currentRunValid(runId)) return finish(runId, null);
        crumb("summary: messages=" + messages.length + " kept=" + built.count + " bytes=" + utf8Bytes(built.text) + (tokenBudget ? " token_budget=" + Number(tokenBudget) : " byte_budget=" + (Number(transcriptBytes) || 20480)) + " trimmed=" + built.sampled + " history_partial=" + !!(result && result.partial) + " pages=" + (result && result.pages || 0));
        var historyPartial = !!(result && result.partial) || !!(options && options.short);
        var contextPartial = built.sampled;
        var partialReason = historyPartial && contextPartial ? "both" : historyPartial ? "history" : contextPartial ? "context" : null;
        if (historyPartial) built.sampled = true;
        if (!built.text) {
          delete runs[runId];
          if (currentRun === runId) {
            currentRun = 0;
            inflight = false;
            if (sameChat(chat)) paintCard(L("Não há mensagens nesse intervalo.", "No messages in that range."), [
              { label: L("Fechar", "Close"), fn: hideCard },
            ], options && options.inline);
          }
          return;
        }
        showRun(runId, L("Resumindo…", "Summarizing…"), true);
        return invoke("summarize_chat", {
          chat_id: chat.id,
          chat_name: chat.name,
          range: range,
          window_start_ms: bounds.start,
          window_end_ms: bounds.end,
          anchor_token: result && result.anchor || built.anchor,
          transcript: built.text,
          acknowledged: true,
          covered_from_ms: built.coveredFrom,
          sampled: built.sampled,
          partial_reason: partialReason,
          message_count: built.count,
        }).then(function (draftId) {
          var run = runs[runId];
          if (!run || !currentRunValid(runId)) {
            return finish(runId, null);
          }
          showRun(runId, L("Salvando…", "Saving…"), false);
          return invoke("chat_summary_save", { draftId: draftId }).then(function (entry) {
            finish(runId, entry);
          });
        });
        });
        });
      });
    }).catch(function (error) {
      var run = runs[runId];
      var dropped = run && (run.drop || !sameSession(run.session));
      delete runs[runId];
      if (runId !== currentRun || dropped) {
        if (currentRun === 0 || currentRun === runId) { inflight = false; currentRun = 0; if (dropped) hideCard(); }
        return;
      }
      inflight = false;
      currentRun = 0;
      if (sameChat(chat)) {
        if (String(error && error.message || error).indexOf("summary_storage_corrupt") !== -1) {
          summaryStorageCorrupt = true;
          showStorageError(chat.id);
        } else paintCard(explain(error), [{ label: L("Fechar", "Close"), fn: hideCard }], options && options.inline);
      }
    });
  }

  function sameChat(chat) {
    var now = activeChat();
    return !!(chat && now && now.id === chat.id);
  }

  function begin(range, options) {
    var inline = !!(options && options.inline);
    if (inflight) {
      var active = runs[currentRun];
      if (active && sameChat({ id: active.chat })) showRun(currentRun, active.text, active.canCancel);
      else paintCard(L("Um resumo já está sendo criado em outra conversa.", "A summary is already being created in another chat."), [
        { label: L("Fechar", "Close"), fn: hideCard },
      ]);
      return;
    }
    var chat = activeChat();
    if (!chat) {
      paintCard(L("Abra uma conversa primeiro.", "Open a chat first."), [
        { label: L("Fechar", "Close"), fn: hideCard },
      ]);
      return;
    }
    if (summaryStorageCorrupt) { showStorageError(chat.id); return; }
    var pin = pending && (pending.pinned || pending.button);
    hideCompanion();
    var setup = ++setupSeq;
    var session = sessionContext();
    paintCard(L("Verificando o modelo…", "Checking the model…"), [
      { label: L("Cancelar", "Cancel"), fn: function () { setupSeq++; hideCard(); } },
    ], inline);
    invoke("chat_summary_consent").then(function (view) {
      if (setup !== setupSeq || !sameChat(chat)) return;
      if (!sameSession(session)) { hideCard(); return; }
      if (view && view.consented) {
        start(chat, range, view.transcript_bytes, view.token_budget, options);
        return;
      }
      var provider = view && view.provider ? view.provider : "OpenRouter API";
      paintCard(
        L(
          "O whatRust envia as mensagens deste intervalo para " + provider + " e guarda o resumo neste computador, não no telefone. Em grupos, isso inclui o que as outras pessoas escreveram. Nada é enviado no chat.",
          "whatRust sends the messages in this range to " + provider + " and saves the summary on this computer, not on the phone. In a group, that includes what other people wrote. Nothing is sent into the chat."
        ),
        [
          {
            label: L("Criar resumo", "Create summary"),
            fn: function () {
              if (!sameChat(chat) || !sameSession(session)) { hideCard(); return; }
              start(chat, range, view && view.transcript_bytes, view && view.token_budget, options);
            },
          },
          {
            label: L("Cancelar", "Cancel"),
            fn: function () {
              hideCard();
              if (pin && sameChat(chat)) showRanges(pin);
            },
          },
        ],
        inline
      );
    }).catch(function (error) {
      if (setup !== setupSeq || !sameChat(chat)) return;
      if (!sameSession(session)) { hideCard(); return; }
      paintCard(explain(error), [{ label: L("Fechar", "Close"), fn: hideCard }], inline);
    });
  }

  function onCompanionAction(action) {
    if (!pending) return;
    if (action === "bookmarks") {
      if (!sameChat(pending.chat) || (typeof root.__wrMediaAccountIdentity === "function" && (!pending.identity || pending.identity !== root.__wrMediaAccountIdentity()))) { hideCompanion(); return; }
      pending.mode = "bookmarks";
      showCompanion();
      return;
    }
    if (action === "close") {
      hideCompanion();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", bubbles: true }));
      return;
    }
    if (action === "scheduled") {
      var chat = pending.chat;
      var matches = sameChat(chat);
      hideCompanion();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", bubbles: true }));
      if (matches && typeof root.__whatrustScheduleOpen === "function") root.__whatrustScheduleOpen(true, { id: chat.id, name: chat.name });
      return;
    }
    if (action === "news") {
      var newsChat = pending.chat;
      var sameNews = sameChat(newsChat);
      hideCompanion();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", bubbles: true }));
      if (sameNews && root.__wrNews) root.__wrNews.start(newsChat.id);
      return;
    }
    if (action === "open") {
      pending.mode = "ranges";
      showCompanion();
      return;
    }
    if (action === "h" || action === "d") {
      if (durationInput) durationValues[durationUnit] = durationInput.value;
      durationUnit = action;
      paintDurationUnit();
      return;
    }
    if (action === "create") {
      var input = durationInput;
      var value = input && input.value;
      var range = durationRange(value, durationUnit);
      if (!range) {
        if (input && input.setCustomValidity) { input.setCustomValidity(L("Digite um número inteiro positivo.", "Enter a positive whole number.")); input.reportValidity(); input.setCustomValidity(""); }
        return;
      }
      begin(range);
    }
  }

  document.addEventListener("pointerdown", function (event) {
    var target = event.target;
    if (!target || !target.closest) return;
    var own = target.closest("[data-wr-summary-menu]");
    if (own) {
      var action = own.getAttribute("data-wr-summary-action");
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      onCompanionAction(action);
      return;
    }
    if (!inChatHeader(target)) {
      if (pending && Date.now() - pending.at > 280) hideCompanion();
      return;
    }
    var button = target.closest("button, [role='button']");
    if (!button) return;
    var kind = controlKind(button);
    if (kind === "video" || kind === "voice" || kind === "search") return;
    if (pending && pending.trigger === button) { hideCompanion(); return; }
    arm(button, kind === "overflow", event.clientX, event.clientY);
  }, true);

  // Keyboard and accessibility activation can open the native menu without a
  // pointerdown. Use the control's position instead of the click's (0, 0).
  document.addEventListener("click", function (event) {
    if (event.detail !== 0) return;
    var target = event.target;
    if (!target || !target.closest || target.closest("[data-wr-summary-menu]")) return;
    var button = target.closest("button, [role='button']");
    if (!button || !inChatHeader(button) || controlKind(button) !== "overflow") return;
    if (pending && pending.trigger === button) { hideCompanion(); return; }
    var rect = button.getBoundingClientRect();
    arm(button, true, (rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
  }, true);

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && pending) hideCompanion();
  }, true);

  function watchChat() {
    var sessionChanged = syncEntriesSession();
    var chat = activeChat();
    var id = chat ? chat.id : "";
    if (id === openId && !sessionChanged) return;
    setupSeq++;
    if (id !== openId) { missed = null; opened = { at: Date.now() }; }
    if (id) businessAccount();
    openId = id;
    if (pending) hideCompanion();
    hideCard();
    var run = runs[currentRun];
    if (run && !run.drop && run.chat === id) showRun(currentRun, run.text, run.canCancel);
    paintAll();
    ensureEntries();
  }

  var entriesChat = "";
  var entriesLoading = null;
  var entriesSession = null;

  function syncEntriesSession() {
    if (entriesSession && sameSession(entriesSession)) return false;
    entriesSession = root.__whatrustLocked ? null : sessionContext();
    summaryStorageCorrupt = false;
    entries = [];
    entriesVersion = Object.create(null);
    entriesChat = "";
    entriesLoading = null;
    return true;
  }

  function ensureEntries() {
    if (!openId || root.__whatrustLocked) return;
    if (entriesChat === openId) {
      schedulePaint();
      return;
    }
    if (entriesLoading && entriesLoading.chat === openId && sameSession(entriesLoading.session)) return;
    var chatId = openId;
    var loading = { chat: chatId, session: sessionContext() };
    entriesLoading = loading;
    Promise.resolve(loadEntries(chatId)).then(function () {
      if (entriesLoading === loading) entriesLoading = null;
    }, function () {
      if (entriesLoading === loading) entriesLoading = null;
    });
  }

  var paintTimer = 0;
  function schedulePaint() {
    if (paintTimer) return;
    paintTimer = setTimeout(function () {
      paintTimer = 0;
      if (typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy()) {
        schedulePaint();
        return;
      }
      paintAll();
    }, 300);
  }

  function boot() {
    var wpp = root.WPP;
    if (!wpp || !wpp.isReady) {
      setTimeout(boot, 500);
      return;
    }
    crumb("summary: injected");
    watchUnread();
    watchChat();
    setInterval(watchChat, 700);
    if (typeof MutationObserver === "function") {
      new (root.__wrPageObserver || MutationObserver)(function (records) {
        var main = document.getElementById("main");
        // Before the next frame, so the copy replaces the marker unseen.
        if (main && missedButton && !missedButton.isConnected && !root.__whatrustLocked && sameChat({ id: openId })) paintMissed(main);
        if (!main || records.some(function (record) {
          var target = record.target;
          return target === main || main.contains(target) || (target.contains && target.contains(main));
        })) schedulePaint();
      }).observe(document.documentElement, { childList: true, subtree: true, wrIgnore: ["composer", "chats"], wrVisible: true });
    }
    document.addEventListener("scroll", function (event) {
      var main = document.getElementById("main"), target = event.target;
      if (main && target && (target === main || (main.contains(target) && target.querySelector && target.querySelector('[data-id],[data-testid="msg-container"]')))) ensureEntries();
    }, true);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
