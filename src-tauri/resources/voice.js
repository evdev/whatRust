/* Voice-note transcripts for web.whatsapp.com.
 *
 * WA-JS (injected before this file) downloads a note without pressing play.
 * The bytes are framed as [u16 big-endian id length][utf-8 id][u64 big-endian
 * message time][audio] and handed to Rust, which calls FluidVoice. Rust also
 * translates and summarizes, so this page never sees an API key. A transcript
 * stays on screen only while WhatsApp is still showing that message.
 */
(function () {
  "use strict";
  var root = typeof window !== "undefined" ? window : globalThis;
  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;

  function L(pt, en) {
    return root.__WR_LANG === "en" ? en : pt;
  }

  function isMessageId(id) {
    return typeof id === "string" && id.length >= 12 && id.length <= 180 && /^(true|false)_[^_]+_.+$/.test(id);
  }

  function voiceIdParts(id) {
    var parts = /^(true|false)_([^_]+)_(.+)$/.exec(id || "");
    if (!parts) return null;
    var token = parts[3];
    var participant = "";
    var split = token.lastIndexOf("_");
    if (split > 0 && /^[^_@]+@[^_]+$/.test(token.slice(split + 1))) {
      participant = token.slice(split + 1);
      token = token.slice(0, split);
    }
    if (parts[1] === "true" && token.endsWith("_out")) token = token.slice(0, -4);
    return { direction: parts[1], chat: parts[2], token: token, participant: participant };
  }

  function sameVoiceId(a, b) {
    if (a === b) return true;
    var x = voiceIdParts(a), y = voiceIdParts(b);
    return !!x && !!y && x.direction === y.direction && x.chat === y.chat && x.token === y.token &&
      (!x.participant || !y.participant || x.participant === y.participant);
  }

  function isViewOnce(msg) {
    return messageFlag(msg, "isViewOnce") || messageFlag(msg, "viewOnce") || messageFlag(msg, "isViewOnceV2");
  }

  function isVoiceMessage(msg) {
    // A view-once note is never transcribed: the text would outlive it.
    if (!msg || isViewOnce(msg)) return false;
    var type = msg.type || (msg.attributes && msg.attributes.type) || "";
    return type === "ptt" || type === "audio";
  }

  function liveVoiceId(msg) {
    if (!isVoiceMessage(msg)) return "";
    var key = msg.id || (msg.attributes && msg.attributes.id);
    var id = typeof key === "string" ? key : key && key._serialized;
    return isMessageId(id) ? id : "";
  }

  function messageType(msg) {
    return (msg && (msg.type || (msg.attributes && msg.attributes.type))) || "";
  }

  var MAX_VIDEO_BYTES = 64 * 1024 * 1024;
  var MAX_WAV_BYTES = 20 * 1024 * 1024;

  // Mono 16 kHz PCM WAV, as required by GenieX. No audio leaves this webview
  // until it is sent to the local application.
  function pcmWav(samples, maxBytes) {
    if (samples.length * 2 + 44 > (maxBytes || MAX_WAV_BYTES)) throw new Error("too_large");
    var buffer = new ArrayBuffer(44 + samples.length * 2);
    var view = new DataView(buffer);
    function tag(at, text) { for (var i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i)); }
    tag(0, "RIFF"); view.setUint32(4, 36 + samples.length * 2, true); tag(8, "WAVE");
    tag(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
    view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    tag(36, "data"); view.setUint32(40, samples.length * 2, true);
    for (var n = 0; n < samples.length; n++) {
      var s = Math.max(-1, Math.min(1, samples[n] || 0));
      view.setInt16(44 + n * 2, s < 0 ? s * 32768 : s * 32767, true);
    }
    return new Uint8Array(buffer);
  }

  function checkAudioDuration(buffer, maxBytes) {
    return new Promise(function (resolve, reject) {
      var media = root.document.createElement("audio");
      var url = root.URL.createObjectURL(new Blob([buffer]));
      var timer = setTimeout(function () { finish("audio_decode"); }, 15000);
      function finish(error) {
        clearTimeout(timer);
        media.onloadedmetadata = media.onerror = null;
        media.removeAttribute("src");
        media.load();
        root.URL.revokeObjectURL(url);
        if (error) reject(new Error(error)); else resolve();
      }
      media.preload = "metadata";
      media.onloadedmetadata = function () {
        var seconds = media.duration;
        if (!isFinite(seconds) || seconds <= 0) return finish("audio_decode");
        if (Math.ceil(seconds * 16000) * 2 + 44 > maxBytes) return finish("too_large");
        finish();
      };
      media.onerror = function () { finish("audio_decode"); };
      media.src = url;
    });
  }

  async function toWav(buffer, maxBytes) {
    maxBytes = maxBytes || MAX_WAV_BYTES;
    var Context = root.AudioContext || root.webkitAudioContext;
    var Offline = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    if (!Context || !Offline) throw new Error("audio_decode");
    await checkAudioDuration(buffer, maxBytes);
    var context = new Context();
    try {
      var decoded = await context.decodeAudioData(buffer);
      var frames = Math.ceil(decoded.duration * 16000);
      if (!frames || frames * 2 + 44 > maxBytes) throw new Error("too_large");
      var offline = new Offline(1, frames, 16000);
      var source = offline.createBufferSource();
      source.buffer = decoded;
      source.connect(offline.destination);
      source.start(0);
      var rendered = await offline.startRendering();
      return pcmWav(rendered.getChannelData(0), maxBytes);
    } catch (e) {
      if (e && e.message === "too_large") throw e;
      throw new Error("audio_decode");
    } finally { await context.close().catch(function () {}); }
  }

  function messageFlag(msg, name) {
    if (!msg) return false;
    if (msg[name]) return true;
    var attrs = msg.attributes;
    return !!(attrs && attrs[name]);
  }

  function isVideoMessage(msg) {
    if (!msg) return false;
    var type = messageType(msg);
    if (type !== "video" && type !== "ptv") return false;
    if (messageFlag(msg, "isGif") || messageFlag(msg, "asGif") || messageFlag(msg, "gifPlayback")) return false;
    if (isViewOnce(msg)) return false;
    return true;
  }

  // What Rust needs to stop keeping a message's text: when a disappearing
  // message goes away, that it was deleted for everyone, or that it was edited.
  function lifetimeOf(msg) {
    if (!msg) return null;
    var attrs = msg.attributes || {};
    var id = serializedId(msg.id || attrs.id);
    if (!id) return null;
    if (messageType(msg) === "revoked" || messageFlag(msg, "isRevoked")) return { id: id, revoked: true };
    var item = { id: id };
    var duration = Number(msg.ephemeralDuration || attrs.ephemeralDuration) || 0;
    var sent = Number(msg.t || attrs.t || msg.timestamp || attrs.timestamp) || 0;
    if (sent > 0 && sent < 1e12) sent *= 1000;
    if (duration > 0 && sent > 0) item.expiresMs = Math.floor(sent + duration * 1000);
    var edited = Number(msg.latestEditSenderTimestampMs || attrs.latestEditSenderTimestampMs) || 0;
    if (edited > 0) item.editedMs = Math.floor(edited);
    return item.expiresMs || item.editedMs ? item : null;
  }

  function mediaBytes(msg) {
    if (!msg) return 0;
    var raw = msg.size || msg.fileLength;
    if (!raw && msg.attributes) raw = msg.attributes.size || msg.attributes.fileLength;
    if (raw && typeof raw === "object" && typeof raw.toNumber === "function") raw = raw.toNumber();
    var n = Number(raw);
    return n > 0 && isFinite(n) ? n : 0;
  }

  function looksLikeVoiceRow(row) {
    if (!row || !row.querySelector) return false;
    var selectors = [
      '[data-icon="audio-play"]',
      '[data-icon="audio-pause"]',
      '[data-icon="ptt-status"]',
      '[data-icon="audio-download"]',
      '[data-testid="audio-player"]',
      '[data-testid="ptt-duration"]',
    ];
    for (var i = 0; i < selectors.length; i++) {
      if (row.querySelector(selectors[i])) return true;
    }
    if (row.querySelector("canvas") && /\b\d{1,2}:\d{2}\b/.test(row.innerText || "")) return true;
    var buttons = row.querySelectorAll("button,[role='button']");
    for (var b = 0; b < buttons.length; b++) {
      if (isVoiceControl(buttons[b].getAttribute("aria-label") || "")) return true;
    }
    return false;
  }

  function isVoiceControl(label) {
    return /voice message|mensagem de voz|nota de voz|mensaje de voz|audio message|mensagem de áudio|mensaje de audio/.test(
      String(label).toLowerCase()
    );
  }

  function isVideoControl(label) {
    var text = String(label).toLowerCase();
    if (/video call|chamada de v|llamada de v|videochamada|video-call/.test(text)) return false;
    return /video message|mensagem de vídeo|mensaje de video|video note|mensagem de vídeo instant|play video|reproduzir vídeo/.test(text);
  }

  function directMedia(parent) {
    var kids = parent && parent.children;
    if (!kids) return false;
    for (var i = 0; i < kids.length; i++) {
      var tag = String(kids[i].tagName || "").toLowerCase();
      if (tag === "img" || tag === "video") return true;
    }
    return false;
  }

  function isMessageMeta(node) {
    if (!node || !node.getAttribute) return false;
    var test = node.getAttribute("data-testid") || "";
    var icon = node.getAttribute("data-icon") || "";
    if (test === "msg-time" || test === "msg-dblcheck" || test === "msg-check") return true;
    if (icon === "msg-check" || icon === "msg-dblcheck") return true;
    return !!(node.querySelector && node.querySelector("[data-testid='msg-time'], [data-testid='msg-dblcheck'], [data-testid='msg-check'], [data-icon='msg-check'], [data-icon='msg-dblcheck']"));
  }

  // A video thumbnail draws its length on the picture. A message clock such as
  // "10:30" sits with the check marks, so an image is not a video.
  function durationOnThumbnail(row) {
    var nodes = row.querySelectorAll("span, div");
    var limit = Math.min(nodes.length, 80);
    for (var i = 0; i < limit; i++) {
      var node = nodes[i];
      if (node.childElementCount) continue;
      var text = (node.textContent || "").trim();
      if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(text)) continue;
      var parent = node.parentElement;
      if (!parent || parent === row || (parent.getAttribute && parent.getAttribute("data-id"))) continue;
      if (isMessageMeta(parent) || isMessageMeta(node)) continue;
      if (directMedia(parent)) return true;
    }
    return false;
  }

  function looksLikeVideoRow(row) {
    if (!row || !row.querySelector) return false;
    if (row.querySelector("video, [data-icon='media-play'], [data-icon='video-pip'], [data-icon='msg-video'], [data-testid='media-play'], [data-testid='video-content']")) {
      return true;
    }
    var buttons = row.querySelectorAll("button,[role='button']");
    for (var b = 0; b < buttons.length; b++) {
      if (isVideoControl(buttons[b].getAttribute("aria-label") || "")) return true;
    }
    return durationOnThumbnail(row);
  }

  // WhatsApp can render an unplayed video as an ordinary image thumbnail,
  // without a stable play icon or duration. The message model is checked
  // before showing a button, so image thumbnails are safe candidates too.
  function mayContainVideo(row) {
    return looksLikeVideoRow(row) || !!(row && row.querySelector && row.querySelector("img"));
  }

  function serializedId(value) {
    if (!value) return "";
    if (typeof value === "string") return isMessageId(value) ? value : "";
    if (typeof value !== "object") return "";
    if (typeof value._serialized === "string" && isMessageId(value._serialized)) return value._serialized;
    try {
      if (typeof value.toString === "function") {
        var text = String(value.toString());
        if (text !== "[object Object]" && isMessageId(text)) return text;
      }
    } catch (e) {}
    return "";
  }

  function idFromProps(props) {
    if (!props || typeof props !== "object") return "";
    var direct = serializedId(props.id);
    if (direct) return direct;
    var bags = [props.msg, props.message, props.data, props.model];
    for (var i = 0; i < bags.length; i++) {
      if (!bags[i] || typeof bags[i] !== "object") continue;
      var id = serializedId(bags[i].id) || serializedId(bags[i]);
      if (id) return id;
    }
    return "";
  }

  function idFromFiber(start) {
    var node = start;
    for (var depth = 0; node && depth < 8; depth++) {
      var keys;
      try {
        keys = Object.keys(node);
      } catch (e) {
        keys = [];
      }
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (
          key.indexOf("__reactFiber") !== 0 &&
          key.indexOf("__reactInternalInstance") !== 0 &&
          key.indexOf("__reactProps") !== 0
        ) {
          continue;
        }
        var cur = node[key];
        for (var step = 0; cur && step < 30; step++) {
          try {
            var id = idFromProps(cur.memoizedProps) || idFromProps(cur.pendingProps) || idFromProps(cur);
            if (id) return id;
          } catch (e) {}
          cur = cur.return || null;
        }
      }
      node = node.parentElement;
    }
    return "";
  }

  function messageIdOf(row) {
    var node = row;
    var token = "";
    for (var depth = 0; node && depth < 8; depth++) {
      if (node.getAttribute) {
        var id = node.getAttribute("data-id");
        if (isMessageId(id)) return id;
        if (!token && id) token = id;
      }
      node = node.parentElement;
    }
    var recovered = idFromFiber(row);
    if (recovered) return recovered;
    try {
      var chat = root.WPP && root.WPP.chat && root.WPP.chat.getActiveChat && root.WPP.chat.getActiveChat();
      var collection = chat && chat.msgs;
      var models = collection && (typeof collection.getModelsArray === "function" ? collection.getModelsArray() : collection.models || collection._models);
      var found = "";
      for (var i = 0; token && models && i < models.length; i++) {
        var model = models[i];
        var key = model && (model.id || (model.attributes && model.attributes.id));
        var full = serializedId(key);
        var bare = key && key.id;
        if (!full || !(bare === token || full.endsWith("_" + token) || (full.indexOf("true_") === 0 && (bare === token + "_out" || full.endsWith("_" + token + "_out"))))) continue;
        if (found && found !== full) return "";
        found = full;
      }
      return found;
    } catch (_) { return ""; }
  }

  // WhatsApp can recycle a row while asynchronous work is still in flight.
  // Rows may use either a complete message ID or only its message token.
  function rowMatchesMessage(row, id) {
    var compound = /^(true|false)_([^_]+)_(.+)$/.exec(id || "");
    var token = compound ? compound[3] : "";
    var participant = token.lastIndexOf("_");
    if (participant > 0 && /^[^_@]+@[^_]+$/.test(token.slice(participant + 1))) token = token.slice(0, participant);
    var node = row;
    for (var depth = 0; node && depth < 8; depth++, node = node.parentElement) {
      var value = node.getAttribute && node.getAttribute("data-id");
      if (!value) continue;
      if (isMessageId(value)) {
        var rowParts = /^(true|false)_([^_]+)_(.+)$/.exec(value);
        var rowToken = rowParts[3];
        var rowParticipant = rowToken.lastIndexOf("_");
        if (rowParticipant > 0 && /^[^_@]+@[^_]+$/.test(rowToken.slice(rowParticipant + 1))) rowToken = rowToken.slice(0, rowParticipant);
        if (!compound || rowParts[1] !== compound[1] || rowParts[2] !== compound[2]) return false;
        return rowToken === token || (compound[1] === "true" && (rowToken === token + "_out" || token === rowToken + "_out"));
      }
      return token === value || (id.indexOf("true_") === 0 && token === value + "_out");
    }
    var recovered = messageIdOf(row);
    return !!recovered && (recovered === id || (id.indexOf("true_") === 0 &&
      (id === recovered + "_out" || recovered === id + "_out")));
  }

  function pruneVoiceRow(row) {
    if (!row || !row.querySelectorAll) return;
    var boxes = row.querySelectorAll("[data-wr-voice]");
    for (var i = 0; i < boxes.length; i++) {
      var id = boxes[i].getAttribute("data-wr-voice");
      if (!id || rowMatchesMessage(row, id)) continue;
      if (boxes[i].parentNode) boxes[i].parentNode.removeChild(boxes[i]);
      if (anchors[id] === row) delete anchors[id];
    }
  }
  root.__whatrustPruneVoiceRow = pruneVoiceRow;

  function intersectsViewport(row, viewport) {
    if (!row || typeof row.getBoundingClientRect !== "function") return false;
    var rect = row.getBoundingClientRect();
    var width = viewport && viewport.width ? viewport.width : root.innerWidth || 800;
    var height = viewport && viewport.height ? viewport.height : root.innerHeight || 800;
    return rect.bottom > 0 && rect.top < height && rect.right > 0 && rect.left < width && rect.height > 0;
  }

  function cssEscape(value) {
    if (root.CSS && typeof root.CSS.escape === "function") return root.CSS.escape(value);
    return String(value).replace(/["\\]/g, "\\$&");
  }

  function pack(id, bytes, at) {
    var idBytes = new TextEncoder().encode(id);
    var out = new Uint8Array(2 + idBytes.length + 8 + bytes.length);
    out[0] = (idBytes.length >> 8) & 255;
    out[1] = idBytes.length & 255;
    out.set(idBytes, 2);
    var time = Number(at);
    if (!isFinite(time) || time < 0) time = 0;
    if (time > 0 && time < 1e12) time *= 1000;
    var hi = Math.floor(time / 4294967296);
    var lo = time % 4294967296;
    var offset = 2 + idBytes.length;
    out[offset] = (hi >>> 24) & 255;
    out[offset + 1] = (hi >>> 16) & 255;
    out[offset + 2] = (hi >>> 8) & 255;
    out[offset + 3] = hi & 255;
    out[offset + 4] = (lo >>> 24) & 255;
    out[offset + 5] = (lo >>> 16) & 255;
    out[offset + 6] = (lo >>> 8) & 255;
    out[offset + 7] = lo & 255;
    out.set(bytes, offset + 8);
    return out;
  }

  var PAINT_CACHE = 32;
  // Skip, error, and offer markers outlive the row so a scroll does not
  // download the same note again. Cap them so a long-lived page cannot
  // keep one entry for every message it has ever seen.
  var MARKER_CAP = 400;

  function capIdMap(map, keep, cap) {
    if (!map) return;
    var limit = cap || MARKER_CAP;
    var keys = Object.keys(map);
    if (keys.length <= limit) return;
    var spare = [];
    for (var i = 0; i < keys.length; i++) {
      if (keep && keep[keys[i]]) continue;
      spare.push(keys[i]);
    }
    var extra = keys.length - limit;
    for (var d = 0; d < spare.length && d < extra; d++) delete map[spare[d]];
  }

  function releasedView(released, id) {
    if (!released) return null;
    for (var i = released.length - 1; i >= 0; i--) {
      if (released[i] && released[i].id === id) return released[i];
    }
    return null;
  }

  function rememberReleased(released, view) {
    for (var i = released.length - 1; i >= 0; i--) {
      if (released[i] && released[i].id === view.id) released.splice(i, 1);
    }
    released.push(view);
    while (released.length > PAINT_CACHE) released.shift();
  }

  // Drop transcript text once WhatsApp has detached the row. Error and skip
  // markers stay: they are small, and dropping them would download the audio
  // again. A running transcription stays until it finishes.
  function retainVisible(known, anchors, connected, busy, released) {
    Object.keys(known).forEach(function (id) {
      var anchor = anchors[id];
      if (anchor && anchor.isConnected === false) delete anchors[id];
      if (connected[id] || busy[id]) return;
      var view = known[id];
      var status = view && view.status;
      if (!view || view.skip || status === "error" || status === "hidden" || status === "offer") return;
      if (status === "ready") rememberReleased(released, view);
      delete known[id];
      delete anchors[id];
    });
    var keep = Object.create(null);
    Object.keys(connected || {}).forEach(function (id) { keep[id] = true; });
    Object.keys(busy || {}).forEach(function (id) { keep[id] = true; });
    capIdMap(known, keep, MARKER_CAP);
    capIdMap(anchors, keep, MARKER_CAP);
  }

  function createQueue(limit, run, capture, onDiscard) {
    var queued = [];
    var active = 0;
    var seen = Object.create(null);
    function pump() {
      while (active < limit && queued.length) {
        var entry = queued.shift(), id = entry.id;
        if (seen[id] !== "queued") continue;
        seen[id] = "run";
        active += 1;
        (function (current, context) {
          Promise.resolve()
            .then(function () { return run(current, context); })
            .then(
              function (result) {
                if (result === false) { delete seen[current]; if (onDiscard) onDiscard(); }
                else seen[current] = "done";
              },
              function () { delete seen[current]; }
            )
            .then(function () {
              active -= 1;
              pump();
            });
        })(id, entry.context);
      }
    }
    return {
      add: function (id) {
        if (!id || seen[id]) return false;
        seen[id] = "queued";
        queued.push({ id: id, context: capture ? capture() : null });
        pump();
        return true;
      },
      forget: function (id) {
        if (seen[id] === "run") return false;
        delete seen[id];
        return true;
      },
      state: function (id) { return seen[id] || ""; },
    };
  }

  // A finished attempt must not block the next one. A running attempt stays.
  function enqueueMissing(queue, id) {
    if (queue.state(id) === "done") queue.forget(id);
    return queue.add(id);
  }

  var BOX_STYLE = "margin-top:6px;padding:8px 10px;border-radius:8px;font:13px/1.4 system-ui,sans-serif;white-space:pre-wrap;user-select:text;";
  var BUTTON_STYLE = "margin-top:6px;margin-right:8px;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-decoration:underline;cursor:pointer";
  var SUMMARY_STYLE = "margin-top:6px;padding:6px 10px;border-radius:8px;background:rgba(255,196,120,0.9);color:#3a2415;font-weight:700;";
  var SUMMARY_LIST_STYLE = "margin:2px 0 0;padding:0 0 0 18px;list-style:disc outside;color:#3a2415;font:inherit;font-weight:700;";
  var SUMMARY_ITEM_STYLE = "margin:2px 0;padding:0;color:#3a2415;font-weight:700;";
  var PANEL_ALPHA = 0.62;

  function parseColor(value) {
    var text = String(value || "").trim();
    var rgb = text.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/);
    if (rgb) {
      var alpha = 1;
      if (rgb[4] !== undefined) alpha = rgb[4].indexOf("%") === -1 ? parseFloat(rgb[4]) : parseFloat(rgb[4]) / 100;
      return { r: Math.round(parseFloat(rgb[1])), g: Math.round(parseFloat(rgb[2])), b: Math.round(parseFloat(rgb[3])), a: alpha };
    }
    var srgb = text.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+))?\)$/);
    if (!srgb) return null;
    return {
      r: Math.round(parseFloat(srgb[1]) * 255),
      g: Math.round(parseFloat(srgb[2]) * 255),
      b: Math.round(parseFloat(srgb[3]) * 255),
      a: srgb[4] === undefined ? 1 : parseFloat(srgb[4]),
    };
  }

  function fallbackPaint(id) {
    if (String(id || "").indexOf("true_") === 0) return { background: { r: 217, g: 253, b: 211, a: 1 }, color: "#111b21" };
    return { background: { r: 255, g: 255, b: 255, a: 1 }, color: "#111b21" };
  }

  function bubbleAnchor(row) {
    if (!row || !row.querySelectorAll) return row;
    var buttons = row.querySelectorAll("button,[role='button']");
    for (var b = 0; b < buttons.length; b++) {
      if (isVoiceControl(buttons[b].getAttribute("aria-label") || "")) return buttons[b];
    }
    return row.querySelector("[data-testid='audio-player'],canvas,[data-icon='audio-play']") || row;
  }

  function wideEnough(node) {
    if (!node || typeof node.getBoundingClientRect !== "function") return true;
    var rect = node.getBoundingClientRect();
    return rect.width >= 100;
  }

  function bubblePaint(row) {
    if (!row || typeof root.getComputedStyle !== "function") return null;
    var anchor = bubbleAnchor(row);
    var node = anchor && anchor !== row ? anchor.parentElement : anchor;
    for (var i = 0; node && i < 12; i++) {
      if (node !== anchor && wideEnough(node)) {
        try {
          var style = root.getComputedStyle(node);
          var bg = parseColor(style.backgroundColor);
          if (bg && bg.a > 0.45) return { background: bg, color: style.color || "" };
        } catch (e) {}
      }
      if (node === row) break;
      node = node.parentElement;
    }
    return null;
  }

  function panelStyle(id, paint) {
    var chosen = paint && paint.background ? paint : fallbackPaint(id);
    var bg = chosen.background;
    var color = chosen.color || "#111b21";
    return BOX_STYLE + "background:rgba(" + bg.r + "," + bg.g + "," + bg.b + "," + PANEL_ALPHA + ");color:" + color;
  }

  function explain(code) {
    var text = code && code.message ? code.message : code;
    text = String(text || "error");
    if (text === "fluidvoice_failed") return L("O FluidVoice não conseguiu transcrever esta nota.", "FluidVoice could not transcribe this note.");
    if (text.indexOf("fluidvoice") !== -1) return L("FluidVoice não respondeu. Abra o FluidVoice e ative a API local.", "FluidVoice did not respond. Open FluidVoice and turn on its local API.");
    if (text.indexOf("geniex_missing") !== -1 || text.indexOf("geniex_model_missing") !== -1) return L("Instale o GenieX e o modelo Q8 em Configurações → Transcrição.", "Install GenieX and the Q8 model in Settings → Transcription.");
    if (text.indexOf("geniex_") !== -1) return L("A transcrição local falhou. Verifique o GenieX e a NPU nas configurações.", "Local transcription failed. Check GenieX and NPU availability in Settings.");
    if (text.indexOf("cohere_") !== -1) return L("Não foi possível transcrever com o Cohere. Verifique Configurações → Transcrição.", "Cohere could not transcribe this audio. Check Settings → Transcription.");
    if (text.indexOf("audio_decode") !== -1) return L("Não foi possível decodificar o áudio deste arquivo.", "Could not decode this audio on this computer.");
    if (text.indexOf("no_audio") !== -1) return L("Este vídeo não tem áudio para transcrever.", "This video has no audio to transcribe.");
    if (text.indexOf("too_large") !== -1) return L("Esta nota é longa demais para transcrever.", "This note is too long to transcribe.");
    if (text.indexOf("no_key") !== -1) return L("Falta a chave da API nas configurações.", "The API key is missing in Settings.");
    if (text === "cloud_key") return L("O provedor de transcrição recusou a chave da API. Confira-a nas configurações.", "The transcription provider refused the API key. Check it in Settings.");
    if (text === "cloud_credit") return L("A conta do provedor de transcrição está sem créditos.", "The transcription provider account is out of credit.");
    if (text === "cloud_model") return L("O modelo de transcrição não foi encontrado. Confira-o em Configurações → Transcrição.", "The transcription model was not found. Check it in Settings → Transcription.");
    if (text === "cloud_refused") return L("O provedor recusou este áudio ou o modelo escolhido.", "The transcription provider refused this audio or the chosen model.");
    if (text === "cloud_busy") return L("O provedor de transcrição está ocupado. Tente de novo em instantes.", "The transcription provider is busy. Try again shortly.");
    if (text === "cloud_offline") return L("Não foi possível contactar o provedor de transcrição.", "Could not reach the transcription provider.");
    if (text.indexOf("cloud_") === 0) return L("O provedor de transcrição não respondeu corretamente.", "The transcription provider did not answer properly.");
    if (text === "cli_no_audio") return L("Atualize o Antigravity CLI para uma versão que aceite áudio.", "Update Antigravity CLI to a version that accepts audio.");
    if (text === "cli_missing") return L("Programa não encontrado. Confira o caminho nas configurações.", "CLI executable not found. Check the program path in Settings.");
    if (text === "cli_auth") return L("Entre na sua conta no Antigravity CLI.", "Sign in to your account in Antigravity CLI.");
    if (text === "cli_flags") return L("Atualize o programa para usar o modo restrito.", "Update the CLI to use the required restricted mode.");
    if (text === "cli_timeout") return L("O programa demorou demais para responder.", "The CLI request timed out.");
    if (text === "cli_failed") return L("O programa não respondeu. Confira se você entrou na sua conta pelo programa.", "The CLI request failed. Check that you're signed in to the program.");
    if (text.indexOf("llm_truncated") !== -1) return L("A resposta da IA veio incompleta.", "The AI provider's answer was cut off.");
    if (text.indexOf("too_long") !== -1) return L("Este texto é longo demais.", "This text is too long.");
    if (text.indexOf("llm") !== -1) return L("A IA não respondeu.", "The AI provider did not respond.");
    if (text.indexOf("no_transcript") !== -1) return L("Ainda não há transcrição.", "There is no transcript yet.");
    if (text.indexOf("locked") !== -1) return L("O whatRust está bloqueado.", "whatRust is locked.");
    return L("Não foi possível transcrever.", "Could not transcribe.");
  }

  // FluidVoice answers 400 while its decoder is busy or still loading. The same
  // bytes succeed a moment later, so keep the row loading and try again.
  // `attempt` is how many refusals this note has seen. Zero means show the error.
  // `bad_audio_refused` comes from FluidVoice itself, which also refuses for as
  // long as someone is dictating. Try those for about five minutes in all.
  var BUSY_RETRY_MS = [15000, 30000, 30000, 60000, 60000, 60000];
  function audioRetryDelay(notice, attempt) {
    var text = String(notice && notice.message ? notice.message : notice || "");
    if (text.indexOf("bad_audio") === -1) return 0;
    if (attempt < 1) return 0;
    if (attempt > 8) return text.indexOf("bad_audio_refused") !== -1 && BUSY_RETRY_MS[attempt - 9] || 0;
    return Math.min(8000, attempt * 1000);
  }

  // WhatsApp announces a note sent from this computer before its audio can be
  // read back, so the first download fails and the same call works moments
  // later. An older note whose audio is gone would fail every time, so only a
  // note from the last few minutes is tried again.
  var DOWNLOAD_RETRY_MS = [1000, 2000, 4000, 8000, 15000, 30000, 60000];
  var DOWNLOAD_FRESH_MS = 10 * 60 * 1000;
  function downloadRetryDelay(notice, attempt, sentAt, now) {
    if (String(notice || "").indexOf("download_") !== 0) return 0;
    if (!(sentAt > 0) || now - sentAt > DOWNLOAD_FRESH_MS) return 0;
    return DOWNLOAD_RETRY_MS[attempt - 1] || 0;
  }

  // Keep WA-JS's own short code for the log. Its message may quote the chat.
  function downloadError(error) {
    var code = error && error.code;
    return new Error("download_" + (typeof code === "string" && /^[a-z_]{1,30}$/.test(code) ? code : "failed"));
  }

  function stopEvent(event) {
    event.stopPropagation();
  }

  function summaryPoints(value) {
    var lines = String(value || "").split("\n");
    var points = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/^\s*(?:[-*•–—]|\d{1,2}[.)])\s+/, "").trim();
      if (line) points.push(line);
    }
    return points;
  }

  function renderBox(row, view, prefs) {
    var doc = root.document;
    if (!row || !view || !view.id || !doc) return null;
    var renderedWpp = root.WPP, renderedIdentity = mediaIdentity();
    var existing = row.querySelectorAll("[data-wr-voice]");
    var box = null;
    for (var i = 0; i < existing.length; i++) {
      if (existing[i].getAttribute("data-wr-voice") === view.id && !box) box = existing[i];
      else if (existing[i].parentNode) existing[i].parentNode.removeChild(existing[i]);
    }
    if (!box) {
      box = doc.createElement("div");
      box.setAttribute("data-wr-voice", view.id);
      box.addEventListener("pointerdown", stopEvent);
      box.addEventListener("click", stopEvent);
      row.appendChild(box);
    }
    box.style.cssText = view.status === "offer" ? "margin-top:6px;" : panelStyle(view.id, bubblePaint(row));
    if (view.media !== "video") {
      // A long transcript should wrap instead of stretching the voice bubble
      // far beyond WhatsApp's player.
      box.style.width = "fit-content";
      box.style.maxWidth = "336px";
      box.style.boxSizing = "border-box";
    }
    var savedTranslation = prefs && (!prefs.translation_key || view.translation_key === prefs.translation_key)
      ? view.translation : "";
    var translation = savedTranslation;
    if (savedTranslation && view._wrTranslationSource === undefined) view._wrTranslationSource = view.text;
    var matchingTranscriptTranslation = view._wrTranslationSource === view.text ? savedTranslation : "";
    var replacement = view.status === "ready" && view.media !== "video" && typeof root.__whatrustVoiceReplacement === "function"
      ? root.__whatrustVoiceReplacement(view.id, view.text, matchingTranscriptTranslation) : null;
    var signature = [
      view.status || "",
      view.media || "",
      view.text || "",
      translation || "",
      view.summary || "",
      view.summaryStatus || "",
      view.notice || "",
      prefs && prefs.translate ? "1" : "0",
      replacement && replacement.enabled ? replacement.translation || "pending" : "side-by-side",
    ].join("\n");
    if (box.getAttribute("data-sig") === signature) return box;
    box.setAttribute("data-sig", signature);
    while (box.firstChild) box.removeChild(box.firstChild);

    function addText(value, gap, marker) {
      var node = doc.createElement("div");
      if (marker) node.setAttribute(marker, "1");
      if (gap) node.style.marginTop = "4px";
      node.style.whiteSpace = "pre-wrap";
      node.textContent = value;
      box.appendChild(node);
    }

    if (view.status === "offer") {
      addButton(L("Transcrever", "Transcribe"), function () {
        if (view.media !== "video") {
          if (typeof root.__whatrustVoiceRetry === "function") root.__whatrustVoiceRetry(view.id);
        } else if (typeof root.__whatrustVideoTranscribe === "function") root.__whatrustVideoTranscribe(view.id);
      });
      return box;
    }
    if (view.status === "loading") addText(L("Transcrevendo…", "Transcribing…"));
    if (view.status === "error") {
      var notice = String(view.notice || "error");
      if (view.media === "video" && notice.indexOf("too_large") !== -1) {
        addText(L("Este vídeo é longo demais para transcrever.", "This video is too long to transcribe."));
      } else addText(explain(notice));
      addButton(L("Tentar de novo", "Try again"), function () {
        if (typeof root.__whatrustVoiceRetry === "function") root.__whatrustVoiceRetry(view.id);
      });
    }
    if (view.status === "ready") {
      if (view.text && String(view.text).trim() && replacement && replacement.enabled && replacement.translation) {
        var originalText = doc.createElement("div");
        originalText.setAttribute("data-wr-voice-text", "1");
        originalText.style.display = "none";
        originalText.textContent = view.text || "";
        box.appendChild(originalText);
        var translated = doc.createElement("div");
        translated.style.cssText = "padding:8px 10px;border-radius:8px;background:rgba(180,220,255,0.7);color:#12324a;white-space:pre-wrap;overflow-wrap:anywhere;width:fit-content;max-width:100%;box-sizing:border-box";
        var label = doc.createElement("div");
        label.textContent = L("Tradução", "Translation");
        label.style.fontStyle = "italic";
        translated.appendChild(label);
        var translatedText = doc.createElement("div");
        translatedText.textContent = replacement.translation;
        translated.appendChild(translatedText);
        box.appendChild(translated);
        if (typeof root.__whatrustTranslationPopover === "function") root.__whatrustTranslationPopover(translated, { text: view.text });
      } else addText(
        view.text && String(view.text).trim() ? view.text : L("Sem fala reconhecida.", "No speech recognized."),
        false,
        "data-wr-voice-text"
      );
      if (!view.text || !String(view.text).trim()) addButton(L("Tentar de novo", "Try again"), function () {
        if (typeof root.__whatrustVoiceRetry === "function") root.__whatrustVoiceRetry(view.id);
      });
      if (translation && !(replacement && replacement.enabled)) addText(translation, true);
      if (view.notice) addText(explain(view.notice), true);
      addSummary(view.summary);
      if (view.summaryStatus === "loading") addText(L("Resumindo…", "Summarizing…"), true);
      if (view.media === "video") {
        addButton(L("Resumir", "Summarize"), function () {
          if (typeof root.__whatrustVoiceSummarize === "function") root.__whatrustVoiceSummarize(view.id).catch(function () {});
        });
      }
      if (summaryPoints(view.summary).length) {
        addButton(L("Adicionar à lista de tarefas", "Add to To-Do"), function () {
          if (typeof root.__whatrustTodoFromVoice === "function") {
            root.__whatrustTodoFromVoice({
              id: view.id,
              summary: view.summary,
              transcript: view.text || "",
            });
          }
        });
      }
    }
    return box;

    function addSummary(value) {
      var points = summaryPoints(value);
      if (!points.length) return;
      var card = doc.createElement("div");
      card.style.cssText = SUMMARY_STYLE;
      var label = doc.createElement("div");
      label.textContent = L("Resumo", "Summary");
      card.appendChild(label);
      var list = doc.createElement("ul");
      list.setAttribute("data-wr-voice-summary", "1");
      list.style.cssText = SUMMARY_LIST_STYLE;
      for (var i = 0; i < points.length; i++) {
        var item = doc.createElement("li");
        item.style.cssText = SUMMARY_ITEM_STYLE;
        item.textContent = points[i];
        list.appendChild(item);
      }
      card.appendChild(list);
      box.appendChild(card);
    }

    function addButton(label, action) {
      var button = doc.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.style.cssText = BUTTON_STYLE;
      button.addEventListener("click", function (event) {
        stopEvent(event);
        if (root.__whatrustLocked || root.WPP !== renderedWpp ||
            (renderedIdentity !== null && (!renderedIdentity || mediaIdentity() !== renderedIdentity))) return;
        action();
      });
      box.appendChild(button);
    }
  }

  // WhatsApp can put the same data-id on nested wrappers. Paint only the
  // innermost wrapper and remove panels left on its outer wrappers by an
  // earlier scan, while keeping separate instances of the message intact.
  function renderRows(rows, view, prefs) {
    var leaves = [];
    for (var i = 0; i < rows.length; i++) {
      var hasNested = false;
      for (var j = 0; j < rows.length; j++) {
        if (i !== j && rows[i].contains(rows[j])) { hasNested = true; break; }
      }
      if (!hasNested) leaves.push(rows[i]);
    }
    for (var a = 0; a < rows.length; a++) {
      if (leaves.indexOf(rows[a]) !== -1) continue;
      var boxes = rows[a].querySelectorAll("[data-wr-voice]");
      for (var b = 0; b < boxes.length; b++) {
        if (boxes[b].getAttribute("data-wr-voice") !== view.id) continue;
        var insideLeaf = false;
        for (var l = 0; l < leaves.length; l++) {
          if (leaves[l].contains(boxes[b])) { insideLeaf = true; break; }
        }
        if (!insideLeaf && boxes[b].parentNode) boxes[b].parentNode.removeChild(boxes[b]);
      }
    }
    for (var n = 0; n < leaves.length; n++) renderBox(leaves[n], view, prefs);
  }

  if (root.__WHATRUST_TEST) {
    root.__whatrustVoiceApi = {
      isMessageId: isMessageId,
      sameVoiceId: sameVoiceId,
      isVoiceMessage: isVoiceMessage,
      liveVoiceId: liveVoiceId,
      isVideoMessage: isVideoMessage,
      lifetimeOf: lifetimeOf,
      looksLikeVoiceRow: looksLikeVoiceRow,
      chatApiReady: chatApiReady,
      audioRetryDelay: audioRetryDelay,
      looksLikeVideoRow: looksLikeVideoRow,
      mayContainVideo: mayContainVideo,
      messageIdOf: messageIdOf,
      intersectsViewport: intersectsViewport,
      pack: pack,
      createQueue: createQueue,
      retainVisible: retainVisible,
      capIdMap: capIdMap,
      enqueueMissing: enqueueMissing,
      releasedView: releasedView,
      renderBox: renderBox,
      renderRows: renderRows,
      panelStyle: panelStyle,
      parseColor: parseColor,
      pcmWav: pcmWav,
      toWav: toWav,
    };
    return;
  }

  if (root.__WHATRUST_AUDIO_SMOKE) root.__whatrustAudioSmoke = { toWav: toWav, pack: pack, view: function (id) { return known[id]; }, state: function (id) { return { checking: !!checking[id], queued: queue.state(id), retryAt: retryAt[id] || 0, enabled: prefs.enabled }; } };

  var prefs = { enabled: false, video: false, translate: false, geniex: false, target: "English" };
  var voiceEpoch = 0, videoEpoch = 0;
  function mediaIdentity() {
    if (typeof root.__wrMediaAccountIdentity !== "function") return null;
    try { return root.__wrMediaAccountIdentity() || ""; } catch (_) { return ""; }
  }
  function mediaWork(video) {
    syncVoiceScope();
    return { wpp: root.WPP, epoch: video ? videoEpoch : voiceEpoch, identity: mediaIdentity() };
  }
  function mediaWorkCurrent(work, video) {
    syncVoiceScope();
    return !!work && !!work.wpp && (video ? prefs.video : prefs.enabled) && !root.__whatrustLocked &&
      work.epoch === (video ? videoEpoch : voiceEpoch) && root.WPP === work.wpp &&
      (work.identity === null || (!!work.identity && mediaIdentity() === work.identity));
  }
  function crumb(msg) {
    var tauri = root.__TAURI__;
    if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return;
    tauri.core.invoke("dlog", { msg: String(msg).slice(0, 280) }).catch(function () {});
  }
  crumb("voice: injected");
  function dismissConflict() {
    if (!root.document || !root.document.querySelectorAll) return;
    var nodes = root.document.querySelectorAll("button, [role='button']");
    for (var i = 0; i < nodes.length; i++) {
      var label = (nodes[i].innerText || nodes[i].textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (label === "use here" || label === "usar aqui") {
        nodes[i].click();
        crumb("voice: use-here");
        return;
      }
    }
  }
  var waitTimer = setInterval(function () {
    if (root.WPP && root.WPP.isReady) {
      clearInterval(waitTimer);
      return;
    }
    dismissConflict();
  }, 1000);
  var known = Object.create(null);
  var anchors = Object.create(null);
  var released = [];
  var times = Object.create(null);
  var openChat = "";
  var checking = Object.create(null);
  var retryAt = Object.create(null);
  var retryCount = Object.create(null);
  var retryToken = Object.create(null);
  // A failed note is looked at again while the local service is selected. Rust
  // counts the failures it saw; pageFailures counts those before the audio got there.
  var recheckAt = Object.create(null);
  var pageFailures = Object.create(null);
  var RECHECK_MS = 60000;
  var lifetimeSent = Object.create(null);
  var lifetimeAt = 0;
  var translationRequests = Object.create(null);
  var summaryRequests = Object.create(null);
  var voiceScopeWpp = root.WPP || null, voiceScopeIdentity = mediaIdentity();
  var voiceScopeLocked = !!root.__whatrustLocked, voiceScopeEpoch = 0;
  function syncVoiceScope() {
    var wpp = root.WPP || null, identity = mediaIdentity(), locked = !!root.__whatrustLocked;
    if (wpp === voiceScopeWpp && identity === voiceScopeIdentity && locked === voiceScopeLocked) return;
    voiceScopeWpp = wpp; voiceScopeIdentity = identity; voiceScopeLocked = locked; voiceScopeEpoch++;
    voiceEpoch++; videoEpoch++;
    known = Object.create(null); anchors = Object.create(null); released = [];
    times = Object.create(null); checking = Object.create(null); retryAt = Object.create(null);
    retryCount = Object.create(null); retryToken = Object.create(null);
    recheckAt = Object.create(null); pageFailures = Object.create(null);
    translationRequests = Object.create(null); summaryRequests = Object.create(null);
    lifetimeSent = Object.create(null); lifetimeAt = 0;
    storedVoiceRequests = Object.create(null); storedVoiceChecked = Object.create(null);
    if (root.document && root.document.querySelectorAll) {
      Array.from(root.document.querySelectorAll("[data-wr-voice]")).forEach(function (node) { node.remove(); });
    }
  }
  function sameVoiceScope(work) {
    syncVoiceScope();
    return !root.__whatrustLocked && work.epoch === voiceScopeEpoch && work.wpp === (root.WPP || null) &&
      (work.identity === null || (!!work.identity && mediaIdentity() === work.identity));
  }
  var armed = false;
  var scheduled = false;
  // Reuse the first live ID when WhatsApp reports the same message with or
  // without its group participant (or outgoing suffix).
  function resolveVoiceId(id) {
    if (!isMessageId(id)) return id;
    var maps = [known, checking, anchors, storedVoiceRequests];
    for (var m = 0; m < maps.length; m++) {
      var ids = Object.keys(maps[m] || {});
      for (var i = 0; i < ids.length; i++) if (sameVoiceId(ids[i], id)) return ids[i];
    }
    return id;
  }
  function setAnchor(id, row) {
    var previous = anchors[id];
    if (previous && previous !== row && previous.isConnected !== false &&
        previous.contains(row) && rowMatchesMessage(row, id)) {
      var matches = root.document && root.document.querySelectorAll
        ? root.document.querySelectorAll('[data-id="' + cssEscape(id) + '"]') : [];
      for (var m = 0; m < matches.length; m++) {
        // The next paint will still search the old anchor or a parent of it.
        if (matches[m] === previous || matches[m].contains(previous)) {
          anchors[id] = row;
          return;
        }
      }
      // A panel appended to the old outer anchor is invisible to a lookup
      // inside the new anchor. Remove it before the next paint.
      var children = previous.children || [];
      for (var i = children.length - 1; i >= 0; i--) {
        if (children[i].getAttribute && children[i].getAttribute("data-wr-voice") === id) {
          previous.removeChild(children[i]);
        }
      }
    }
    anchors[id] = row;
  }
  function invoke(cmd, args) {
    var tauri = root.__TAURI__;
    if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") {
      return Promise.reject("no_tauri");
    }
    if (cmd !== "voice_prefs" && typeof root.__wrVoiceInvoke === "function") return root.__wrVoiceInvoke(cmd, args);
    return tauri.core.invoke(cmd, args === undefined ? {} : args);
  }

  function findRows(id) {
    if (!root.document) return [];
    var found = root.document.querySelectorAll('[data-id="' + cssEscape(id) + '"]');
    if (found.length) return found;
    var el = anchors[id];
    if (el && el.isConnected !== false) {
      if (rowMatchesMessage(el, id)) return [el];
      pruneVoiceRow(el);
      if (anchors[id] === el) delete anchors[id];
    }
    return [];
  }

  function paint(id, skipTranslationRefresh) {
    syncVoiceScope();
    if (typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy()) {
      setTimeout(function () { paint(id, skipTranslationRefresh); }, 250);
      return;
    }
    var view = known[id];
    if (!view || view.skip || view.status === "hidden") return;
    var rows = findRows(id);
    renderRows(rows, view, prefs);
    if (!skipTranslationRefresh && rows.length && view.status === "ready" && prefs.translate
        && prefs.translation_key && view.translation_key !== prefs.translation_key) {
      refreshTranslation(id, view);
    }
  }

  root.__whatrustRepaintVoice = function (id) { syncVoiceScope(); paint(resolveVoiceId(id), true); };
  root.__whatrustRefreshVoiceReplacement = function () {
    syncVoiceScope();
    Object.keys(known).forEach(function (id) { paint(id, true); });
  };
  var storedVoiceRequests = Object.create(null);
  var storedVoiceChecked = Object.create(null);
  root.__whatrustResetStoredVoiceChecks = function () {
    storedVoiceChecked = Object.create(null);
    storedVoiceRequests = Object.create(null);
  };
  root.__whatrustShowStoredVoice = function (id, row, required) {
    syncVoiceScope();
    if (!id || !row || row.isConnected === false) return;
    var scope = { wpp: root.WPP || null, identity: mediaIdentity(), epoch: voiceScopeEpoch };
    if (!sameVoiceScope(scope)) return;
    id = resolveVoiceId(id);
    setAnchor(id, row);
    if (storedVoiceChecked[id]) {
      var cached = storedVoiceChecked[id];
      if (required && cached !== true && (!known[id] || known[id].skip || known[id].status === "hidden")) known[id] = cached;
      paint(id, true);
      return;
    }
    if (storedVoiceRequests[id]) {
      storedVoiceRequests[id].required = storedVoiceRequests[id].required || !!required;
      storedVoiceRequests[id].row = row;
      return;
    }
    var checks = storedVoiceChecked;
    var requests = storedVoiceRequests;
    var request = requests[id] = { required: !!required, row: row };
    invoke("voice_saved_view", { id: id }).then(function (saved) {
      var targetRow = request.row;
      if (!sameVoiceScope(scope) || checks !== storedVoiceChecked || targetRow.isConnected === false || anchors[id] !== targetRow) return;
      if (!rowMatchesMessage(targetRow, id)) return;
      checks[id] = saved && saved.status === "ready" && saved.text ? saved : true;
      var existing = known[id];
      if (!saved || saved.status !== "ready" || !saved.text) return;
      var eligible = saved.translation && (!prefs.translation_key || saved.translation_key === prefs.translation_key);
      if (existing && existing.status === "ready") {
        if (existing.text === saved.text && eligible) {
          existing.translation = saved.translation;
          existing.translation_key = saved.translation_key;
          existing._wrTranslationSource = saved.text;
        }
      } else if ((!existing || existing.skip || existing.status === "hidden") && (request.required || eligible)) {
        known[id] = saved;
      } else return;
      paint(id, true);
    }).catch(function () {}).then(function () { if (requests[id] === request) delete requests[id]; });
  };

  function refreshTranslation(id, view) {
    var currentPrefs = prefs;
    var scope = { wpp: root.WPP || null, identity: mediaIdentity(), epoch: voiceScopeEpoch };
    if (translationRequests[id] && translationRequests[id].prefs === currentPrefs) return;
    var request = translationRequests[id] = { prefs: currentPrefs };
    invoke("voice_lookup", { id: id }).then(function (looked) {
      if (!sameVoiceScope(scope) || prefs !== currentPrefs || known[id] !== view || !looked || looked.status !== "ready"
          || looked.translation_key !== currentPrefs.translation_key) return;
      view.translation = looked.translation;
      view.translation_key = looked.translation_key;
      view._wrTranslationSource = looked.text;
      if (!view.summaryStatus || view.summaryStatus !== "error") view.notice = looked.notice;
      paint(id);
    }).catch(function () {}).then(function () {
      if (translationRequests[id] === request) delete translationRequests[id];
    });
  }

  var queue = createQueue(2, function (id, work) {
    function current() { return mediaWorkCurrent(work, false); }
    if (!current()) { if (known[id] && known[id].status === "loading") delete known[id]; return false; }
    var loadingView = known[id] = { id: id, status: "loading" };
    function abandon() { if (known[id] === loadingView) delete known[id]; }
    paint(id);
    return Promise.resolve().then(function () {
      return current() ? work.wpp.chat.downloadMedia(id) : null;
    }).catch(function (error) {
      throw downloadError(error);
    }).then(function (blob) {
      if (!current()) return null;
      if (!blob || typeof blob.arrayBuffer !== "function") throw new Error("bad_audio");
      if (typeof blob.size === "number" && blob.size > MAX_WAV_BYTES) throw new Error("too_large");
      return blob.arrayBuffer();
    }).then(function (buffer) {
      if (!buffer || !current()) return null;
      return prefs.geniex ? toWav(buffer) : new Uint8Array(buffer);
    }).then(function (bytes) {
      if (!bytes || !current()) return null;
      if (!bytes.length) throw new Error("bad_audio");
      return invoke("transcribe_voice", pack(id, bytes, times[id])).then(function (view) {
        crumb("voice: transcribed bytes=" + bytes.length);
        return view;
      });
    }).then(function (view) {
      if (!current()) { abandon(); return false; }
      delete times[id];
      delete retryCount[id];
      delete retryToken[id];
      known[id] = view && view.status ? view : { id: id, status: "error", notice: "error" };
      paint(id);
      if (known[id].status === "loading") watchLoading(id);
    }).catch(function (error) {
      if (!current()) { abandon(); return false; }
      settleFailure(id, error, "");
    });
  }, function () { return mediaWork(false); }, schedule);

  var videoQueue = createQueue(1, function (id, work) {
    function current() { return mediaWorkCurrent(work, true); }
    if (!current()) { if (known[id] && known[id].status === "loading") delete known[id]; return false; }
    var loadingView = known[id] = { id: id, status: "loading", media: "video" };
    function abandon() { if (known[id] === loadingView) delete known[id]; }
    paint(id);
    return Promise.resolve().then(function () {
      return current() ? work.wpp.chat.downloadMedia(id) : null;
    }).then(function (blob) {
      if (!current()) return null;
      if (!blob || typeof blob.arrayBuffer !== "function") throw new Error("bad_audio");
      if (typeof blob.size === "number" && blob.size > MAX_VIDEO_BYTES) throw new Error("too_large");
      if (!blob.size) throw new Error("bad_audio");
      return blob.arrayBuffer();
    }).then(function (buffer) {
      if (!buffer || !current()) return null;
      if (prefs.geniex) return toWav(buffer);
      if (!prefs.video_wav) return new Uint8Array(buffer);
      // A video this webview cannot decode still goes to Rust, which cuts out
      // the sound as M4A. Several cloud providers take that too.
      return toWav(buffer, MAX_VIDEO_BYTES).catch(function () { return new Uint8Array(buffer); });
    }).then(function (bytes) {
      if (!bytes || !current()) return null;
      if (!bytes.length) throw new Error("bad_audio");
      if (bytes.length > MAX_VIDEO_BYTES) throw new Error("too_large");
      return invoke("transcribe_video", pack(id, bytes, times[id])).then(function (view) {
        crumb("video: transcribed bytes=" + bytes.length);
        return view;
      });
    }).then(function (view) {
      if (!view || !current()) {
        abandon();
        return current() ? undefined : false;
      }
      delete times[id];
      delete retryCount[id];
      delete retryToken[id];
      if (view.status) view.media = "video";
      known[id] = view.status ? view : { id: id, status: "error", notice: "error", media: "video" };
      paint(id);
      if (known[id].status === "loading") watchLoading(id);
    }).catch(function (error) {
      if (!current()) { abandon(); return false; }
      settleFailure(id, error, "video");
    });
  }, function () { return mediaWork(true); }, schedule);

  root.__whatrustVideoTranscribe = function (id) {
    syncVoiceScope();
    if (!prefs.video || !isMessageId(id)) return;
    id = resolveVoiceId(id);
    var view = known[id];
    if (view && (view.status === "loading" || view.status === "ready")) return;
    if (view && view.bytes > MAX_VIDEO_BYTES) {
      known[id] = { id: id, status: "error", media: "video", notice: "too_large" };
      paint(id);
      return;
    }
    videoQueue.forget(id);
    delete known[id];
    delete retryAt[id];
    videoQueue.add(id);
  };

  var prefsReady = false;

  root.__whatrustVoiceEnsure = function (id, identity) {
    var wpp = root.WPP;
    function matchingIdentity() {
      if (identity === undefined) return true;
      try { return !!identity && !root.__whatrustLocked && root.WPP === wpp && typeof root.__wrScheduleIdentity === "function" && root.__wrScheduleIdentity() === identity; }
      catch (_) { return false; }
    }
    if (!matchingIdentity()) return;
    syncVoiceScope();
    if (!isMessageId(id)) return;
    id = resolveVoiceId(id);
    var tries = 0;
    function kick() {
      if (!matchingIdentity()) return;
      if (prefs.enabled) {
        var view = known[id];
        // A note that failed before its media was ready has to be able to
        // start again when the popup asks. consider() otherwise keeps the error.
        if (view && view.status === "error") {
          delete known[id];
          delete retryAt[id];
          queue.forget(id);
        }
        consider(id);
        return;
      }
      if (!prefsReady && tries < 20) {
        tries += 1;
        setTimeout(kick, 400);
      }
    }
    whenReady(kick);
  };

  root.__whatrustVoiceRetry = function (id) {
    syncVoiceScope();
    id = resolveVoiceId(id);
    if (!(known[id] && known[id].media === "video" ? prefs.video : prefs.enabled)) return;
    delete retryToken[id];
    delete retryCount[id];
    var view = known[id];
    var target = view && view.media === "video" ? videoQueue : queue;
    var state = target.state(id);
    if (state === "queued" || state === "run") return;
    if (!target.forget(id)) return;
    // Discard an older lookup and show progress even while waiting for a slot.
    delete checking[id];
    known[id] = { id: id, status: "loading" };
    if (view && view.media === "video") known[id].media = "video";
    delete retryAt[id];
    target.add(id);
    paint(id);
  };

  function settleFailure(id, error, media) {
    var notice = String(error && error.message ? error.message : error);
    var attempt = (retryCount[id] || 0) + 1;
    var wait = audioRetryDelay(notice, attempt) || downloadRetryDelay(notice, attempt, times[id], Date.now());
    if (wait) {
      retryCount[id] = attempt;
      var token = {};
      retryToken[id] = token;
      var loading = { id: id, status: "loading" };
      if (media) loading.media = media;
      known[id] = loading;
      paint(id);
      crumb("voice: retry");
      setTimeout(function () {
        if (retryToken[id] !== token) return;
        var target = media === "video" ? videoQueue : queue;
        target.forget(id);
        if (target.add(id)) return;
        if (media === "video") considerVideo(id);
        else consider(id);
      }, wait);
      return;
    }
    delete retryCount[id];
    delete retryToken[id];
    var failed = { id: id, status: "error", notice: notice };
    if (media) failed.media = media;
    known[id] = failed;
    recheckAt[id] = Date.now() + RECHECK_MS;
    // Rust rejects with a plain string.
    if (typeof error !== "string") pageFailures[id] = (pageFailures[id] || 0) + 1;
    // Only our own short codes are logged; other errors may quote the page.
    crumb((media === "video" ? "video: fail " : "voice: fail ") + (/^[a-z_]{1,40}$/.test(notice) ? notice : "other"));
    paint(id);
  }

  root.__whatrustVoiceMessageId = messageIdOf;
  // Reuse the normal transcription queue, but return only the transcript.
  root.__whatrustVoiceTranscript = function (id, row) {
    syncVoiceScope();
    if (!isMessageId(id)) return Promise.reject(new Error("bad_id"));
    var scope = { wpp: root.WPP || null, identity: mediaIdentity(), epoch: voiceScopeEpoch };
    if (!sameVoiceScope(scope)) return Promise.reject(new Error("account_unavailable"));
    id = resolveVoiceId(id);
    if (row && row.isConnected !== false) setAnchor(id, row);
    var started = Date.now();
    return invoke("voice_transcript_text", { id: id }).then(function (stored) {
      if (!sameVoiceScope(scope)) throw new Error("account_unavailable");
      if (stored) return stored;
      return new Promise(function (resolve, reject) {
        function waitForTranscript() {
          if (!sameVoiceScope(scope)) { reject(new Error("account_unavailable")); return; }
          var view = known[id];
          if (view && view.status === "offer" && view.media !== "video") {
            // The user asked for this note, so an older one may be sent too.
            root.__whatrustVoiceRetry(id);
            view = known[id];
          }
          if (view && (view.status === "error" || view.skip)) {
            reject(new Error(view.notice || "no_transcript"));
          } else if (view && view.status === "ready") {
            resolve(view.text || "");
          } else if (!prefs.enabled) {
            reject(new Error("transcription_disabled"));
          } else if ((!view && Date.now() - started > 30000) || Date.now() - started > 11100000) {
            reject(new Error("no_transcript"));
          } else {
            if (!view && prefs.enabled && chatApiReady(root.WPP) && !checking[id] && !(retryAt[id] > Date.now())) consider(id);
            setTimeout(waitForTranscript, 500);
          }
        }
        waitForTranscript();
      });
    });
  };
  root.__whatrustVoiceSummarize = function (id, row) {
    syncVoiceScope();
    if (!isMessageId(id)) return Promise.reject(new Error("bad_id"));
    var scope = { wpp: root.WPP || null, identity: mediaIdentity(), epoch: voiceScopeEpoch };
    if (!sameVoiceScope(scope)) return Promise.reject(new Error("account_unavailable"));
    id = resolveVoiceId(id);
    if (row && row.isConnected !== false) setAnchor(id, row);
    if (summaryRequests[id]) return summaryRequests[id];
    if (known[id] && known[id].status === "error" && prefs.enabled) {
      delete known[id];
      delete retryAt[id];
      queue.forget(id);
    }
    var started = Date.now();
    var asked = false;
    var request = new Promise(function (resolve, reject) {
      function waitForTranscript() {
        if (!sameVoiceScope(scope)) { reject(new Error("account_unavailable")); return; }
        var view = known[id];
        // The user asked for this note, so an older one, or one whose failure
        // was saved, is sent once.
        if (view && !asked && view.media !== "video" && (view.status === "offer" || view.stored)) {
          asked = true;
          root.__whatrustVoiceRetry(id);
          view = known[id];
        }
        if (view && (view.status === "error" || view.skip)) {
          reject(new Error(view.notice || "no_transcript"));
          return;
        }
        if (!view || view.status !== "ready") {
          var elapsed = Date.now() - started;
          if ((!view && elapsed > 30000) || elapsed > 11100000) {
            reject(new Error("no_transcript"));
            return;
          }
          if (!view && prefs.enabled && chatApiReady(root.WPP) && !checking[id] && !(retryAt[id] > Date.now())) consider(id);
          setTimeout(waitForTranscript, 500);
          return;
        }
        view.summaryStatus = "loading";
        paint(id);
        invoke("summarize_voice", { id: id }).then(function (result) {
          if (!sameVoiceScope(scope) || known[id] !== view) throw new Error("account_unavailable");
          view.summary = result && result.summary ? result.summary : "";
          view.summaryStatus = "ready";
          view.notice = "";
          paint(id);
          resolve(view.summary);
        }).catch(function (error) {
          if (sameVoiceScope(scope) && known[id] === view) {
            view.summaryStatus = "error";
            view.notice = String(error && error.message ? error.message : error);
            paint(id);
          }
          reject(error);
        });
      }
      waitForTranscript();
    });
    summaryRequests[id] = request;
    request.then(function () { if (summaryRequests[id] === request) delete summaryRequests[id]; }, function () { if (summaryRequests[id] === request) delete summaryRequests[id]; });
    return request;
  };

  function messageTime(msg) {
    var at = Number(msg && (msg.t || msg.timestamp) || 0);
    if (!isFinite(at) || at < 0) return 0;
    if (at > 0 && at < 1e12) at *= 1000;
    return at;
  }

  function watchLoading(id) {
    setTimeout(function () {
      var view = known[id];
      if (!view || view.status !== "loading") return;
      var state = queue.state(id);
      var video = videoQueue.state(id);
      if (state === "queued" || state === "run" || video === "queued" || video === "run") return;
      delete known[id];
      if (view.media === "video") considerVideo(id);
      else consider(id);
    }, 1500);
  }

  function finishVideo(id, looked, bytes) {
    if (!prefs.video || !looked || (known[id] && known[id].skip)) return;
    if (looked.status === "disabled") return;
    if (looked.status === "ready") {
      looked.media = "video";
      known[id] = looked;
      paint(id);
      return;
    }
    if (looked.status === "loading") {
      known[id] = { id: id, status: "loading", media: "video" };
      paint(id);
      watchLoading(id);
      return;
    }
    if (looked.status === "error") {
      looked.media = "video";
      known[id] = looked;
      paint(id);
      return;
    }
    if (looked.status === "missing") {
      known[id] = { id: id, status: "offer", media: "video", bytes: bytes || 0 };
      paint(id);
    }
  }

  function consider(id, incoming) {
    syncVoiceScope();
    id = resolveVoiceId(id);
    if (!prefs.enabled || known[id] || checking[id]) return;
    if (retryAt[id] && Date.now() < retryAt[id]) return;
    var cached = releasedView(released, id);
    if (cached && cached.status === "ready") {
      known[id] = cached;
      paint(id);
    }
    var check = checking[id] = {};
    var work = mediaWork(false);
    var at = 0;
    var message = incoming ? Promise.resolve(incoming) : Promise.resolve().then(function () {
      return work.wpp.chat.getMessageById(id);
    });
    message.then(function (msg) {
      if (!mediaWorkCurrent(work, false) || checking[id] !== check) return null;
      at = messageTime(msg);
      if (isVideoMessage(msg)) {
        times[id] = at;
        if (!prefs.video) {
          known[id] = { id: id, media: "video", status: "hidden" };
          return null;
        }
        var bytes = mediaBytes(msg);
        return invoke("voice_lookup", { id: id }).then(function (looked) {
          if (mediaWorkCurrent(work, false) && checking[id] === check) finishVideo(id, looked, bytes);
          return null;
        });
      }
      if (!isVoiceMessage(msg)) known[id] = { skip: true };
      else return invoke("voice_lookup", { id: id });
      return null;
    }).then(function (looked) {
      if (!mediaWorkCurrent(work, false) || checking[id] !== check) return;
      if (!looked || known[id] && known[id].skip) return;
      if (looked.status === "disabled") return;
      if (looked.status === "ready") {
        known[id] = looked;
        paint(id);
        return;
      }
      if (looked.status === "loading") {
        known[id] = { id: id, status: "loading" };
        paint(id);
        watchLoading(id);
        return;
      }
      if (looked.status === "error") {
        // The last attempt failed. Only Try again sends it.
        times[id] = at;
        looked.stored = true;
        known[id] = looked;
        recheckAt[id] = Date.now() + RECHECK_MS;
        paint(id);
        return;
      }
      if (looked.status === "missing") {
        times[id] = at;
        // Turning on a cloud service must not upload the voice notes that
        // were already there. WhatsApp's time is in whole seconds.
        if (prefs.cloud_since && at < Math.floor(prefs.cloud_since / 1000) * 1000) {
          known[id] = { id: id, status: "offer" };
          paint(id);
          return;
        }
        // A previous attempt can still be marked done: the row was missing
        // after a crash, or another caller owned it and then dropped it.
        known[id] = { id: id, status: "loading" };
        if (!enqueueMissing(queue, id)) watchLoading(id);
        paint(id);
      }
    }).catch(function () {
      if (mediaWorkCurrent(work, false) && checking[id] === check) retryAt[id] = Date.now() + 5000;
    }).then(function () {
      if (checking[id] === check) delete checking[id];
    });
  }

  // Local transcription tries a failed note again by itself. Rust says when: not
  // while the app is closed, and not after the note itself has failed twice.
  function recheckFailed(id) {
    var view = known[id];
    if (!prefs.enabled || prefs.cloud_since || !view || view.status !== "error" || view.media === "video") return;
    if (checking[id] || recheckAt[id] > Date.now() || pageFailures[id] >= 2) return;
    recheckAt[id] = Date.now() + RECHECK_MS;
    var work = mediaWork(false);
    invoke("voice_lookup", { id: id }).then(function (looked) {
      if (!mediaWorkCurrent(work, false) || known[id] !== view || !looked) return;
      if (looked.status === "error" || looked.status === "disabled") return;
      delete known[id];
      delete retryAt[id];
      consider(id);
    }).catch(function () {});
  }

  function considerVideo(id) {
    syncVoiceScope();
    id = resolveVoiceId(id);
    if (!prefs.video || known[id] || checking[id]) return;
    if (retryAt[id] && Date.now() < retryAt[id]) return;
    var check = checking[id] = {};
    var work = mediaWork(true);
    var bytes = 0;
    Promise.resolve().then(function () { return work.wpp.chat.getMessageById(id); }).then(function (msg) {
      if (!mediaWorkCurrent(work, true) || checking[id] !== check) return null;
      times[id] = messageTime(msg);
      if (!isVideoMessage(msg)) {
        if (!isVoiceMessage(msg)) known[id] = { skip: true };
        return null;
      }
      bytes = mediaBytes(msg);
      return invoke("voice_lookup", { id: id });
    }).then(function (looked) {
      if (!mediaWorkCurrent(work, true) || checking[id] !== check) return;
      finishVideo(id, looked, bytes);
    }).catch(function () {
      if (mediaWorkCurrent(work, true) && checking[id] === check) retryAt[id] = Date.now() + 5000;
    }).then(function () {
      if (checking[id] === check) delete checking[id];
    });
  }

  function clearVideoUi() {
    Object.keys(known).forEach(function (id) {
      var view = known[id];
      if (!view || view.media !== "video") return;
      videoQueue.forget(id);
      var rows = findRows(id);
      for (var i = 0; i < rows.length; i++) {
        var boxes = rows[i].querySelectorAll("[data-wr-voice]");
        for (var b = 0; b < boxes.length; b++) {
          if (boxes[b].getAttribute("data-wr-voice") === id && boxes[b].parentNode) {
            boxes[b].parentNode.removeChild(boxes[b]);
          }
        }
      }
      delete known[id];
      delete anchors[id];
      delete retryAt[id];
    });
  }

  function noteChat(id) {
    var parts = /^(?:true|false)_([^_]+)_/.exec(id || "");
    var chat = parts ? parts[1] : "";
    if (!chat) return;
    if (openChat && openChat !== chat) released.length = 0;
    openChat = chat;
  }

  function sweep() {
    var connected = Object.create(null);
    var busy = Object.create(null);
    Object.keys(known).forEach(function (id) {
      var rows = findRows(id);
      for (var i = 0; i < rows.length; i++) {
        if (rows[i] && rows[i].isConnected !== false) connected[id] = true;
      }
      var state = queue.state(id);
      var video = videoQueue.state(id);
      if (state === "queued" || state === "run" || video === "queued" || video === "run" || summaryRequests[id]) busy[id] = true;
    });
    retainVisible(known, anchors, connected, busy, released);
    // `checking` means a fetch is in flight. Dropping it would start a second
    // download of the same note. Retry times are only a cooldown.
    var now = Date.now();
    Object.keys(retryAt).forEach(function (id) {
      if (!(retryAt[id] > now)) delete retryAt[id];
    });
    capIdMap(retryAt, null, MARKER_CAP);
    capIdMap(recheckAt, null, MARKER_CAP);
    capIdMap(pageFailures, null, MARKER_CAP);
  }

  function scan() {
    syncVoiceScope();
    if ((!prefs.enabled && !prefs.video) || !root.document) return;
    var main = root.document.getElementById("main") || root.document;
    var rows = main.querySelectorAll("[data-id]");
    if (prefs.enabled) {
      for (var i = 0; i < rows.length; i++) {
        if (!intersectsViewport(rows[i]) || !looksLikeVoiceRow(rows[i])) continue;
        var id = messageIdOf(rows[i]);
        if (!isMessageId(id)) continue;
        id = resolveVoiceId(id);
        setAnchor(id, rows[i]);
        noteChat(id);
        consider(id);
        recheckFailed(id);
      }
    }
    var controls = prefs.enabled ? main.querySelectorAll("button,[role='button']") : [];
    for (var c = 0; c < controls.length; c++) {
      if (!isVoiceControl(controls[c].getAttribute("aria-label") || "")) continue;
      var voiceRow = controls[c].closest('[data-testid="msg-container"]') || controls[c].closest('[data-id]');
      if (!voiceRow || !intersectsViewport(voiceRow)) continue;
      var voiceId = messageIdOf(voiceRow);
      if (!isMessageId(voiceId)) continue;
      voiceId = resolveVoiceId(voiceId);
      setAnchor(voiceId, voiceRow);
      noteChat(voiceId);
      consider(voiceId);
      recheckFailed(voiceId);
    }
    if (prefs.video) {
      for (var v = 0; v < rows.length; v++) {
        var videoId = rows[v].getAttribute("data-id");
        if (!isMessageId(videoId) || !intersectsViewport(rows[v]) || !mayContainVideo(rows[v])) continue;
        videoId = resolveVoiceId(videoId);
        setAnchor(videoId, rows[v]);
        noteChat(videoId);
        considerVideo(videoId);
      }
      // Some WhatsApp versions keep the message ID in React props instead of
      // a data-id attribute, as with voice messages above.
      var videoRows = main.querySelectorAll('[data-testid="msg-container"]');
      for (var vr = 0; vr < videoRows.length; vr++) {
        if (!intersectsViewport(videoRows[vr]) || !mayContainVideo(videoRows[vr])) continue;
        var fallbackId = messageIdOf(videoRows[vr]);
        if (!isMessageId(fallbackId)) continue;
        fallbackId = resolveVoiceId(fallbackId);
        setAnchor(fallbackId, videoRows[vr]);
        noteChat(fallbackId);
        considerVideo(fallbackId);
      }
    }
    sweep();
    Object.keys(known).forEach(function (id) { paint(id); });
  }

  // Sends what is new. At least once a minute an empty report lets Rust remove
  // text whose message has expired since it was first reported.
  function reportLifetimes(items) {
    syncVoiceScope();
    var sent = lifetimeSent;
    var fresh = items.filter(function (item) {
      if (!item) return false;
      var signature = JSON.stringify(item);
      if (sent[item.id] === signature) return false;
      sent[item.id] = signature;
      return true;
    });
    if (!fresh.length && Date.now() - lifetimeAt < 60000) return;
    lifetimeAt = Date.now();
    capIdMap(sent, null, 2000);
    var start = 0;
    do {
      (function (batch) {
        invoke("message_lifetimes", { items: batch }).catch(function () {
          batch.forEach(function (item) { delete sent[item.id]; });
        });
      })(fresh.slice(start, start + 500));
      start += 500;
    } while (start < fresh.length);
  }

  // History that was loaded without a live event, including what arrived while
  // the app was closed. Only the open chat can be translated or summarized.
  function sweepLifetimes() {
    var models = [];
    try {
      var chat = root.WPP.chat.getActiveChat();
      var collection = chat && chat.msgs;
      models = (collection && (typeof collection.getModelsArray === "function" ? collection.getModelsArray() : collection.models || collection._models)) || [];
    } catch (_) {}
    reportLifetimes(Array.prototype.map.call(models, lifetimeOf));
  }

  var menuQuietUntil = 0;
  var incomingWatched = new WeakSet();
  var pendingIncoming = [];
  function armIncoming() {
    syncVoiceScope();
    var wpp = root.WPP;
    if (!wpp || typeof wpp.on !== "function") return false;
    if (incomingWatched.has(wpp)) return true;
    wpp.on("chat.new_message", function (msg) {
      if (root.WPP !== wpp) return;
      var lifetime = lifetimeOf(msg);
      if (lifetime) reportLifetimes([lifetime]);
      var id = liveVoiceId(msg);
      if (!id) return;
      if (!prefsReady) {
        pendingIncoming.push({ id: id, msg: msg, wpp: wpp });
        return;
      }
      if (prefs.enabled) consider(id, msg);
    });
    incomingWatched.add(wpp);
    try {
      wpp.on("chat.msg_edited", function (payload) {
        if (root.WPP !== wpp || !payload || !payload.msg) return;
        var msg = payload.msg;
        var id = serializedId(msg.id || (msg.attributes && msg.attributes.id));
        if (!id) return;
        var item = lifetimeOf(msg) || { id: id };
        if (!item.revoked && !item.editedMs) item.editedMs = Date.now();
        reportLifetimes([item]);
      });
      wpp.on("chat.msg_revoke", function (payload) {
        if (root.WPP !== wpp) return;
        var id = serializedId(payload && (payload.refId || payload.id));
        if (id) reportLifetimes([{ id: id, revoked: true }]);
      });
    } catch (_) {}
    return true;
  }
  function noteMenuGesture(event) {
    var target = event && event.target;
    if (!target || !target.closest || !target.closest("#main")) return;
    menuQuietUntil = Date.now() + 1000;
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(function () {
      scheduled = false;
      if ((typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy()) || Date.now() < menuQuietUntil) {
        schedule();
        return;
      }
      scan();
    }, 300);
  }

  function arm() {
    if (armed) return true;
    if (!root.document || !root.document.documentElement) return false;
    new (root.__wrPageObserver || MutationObserver)(function (records) {
      var main = root.document.getElementById("main");
      if (!main || records.some(function (record) {
        var target = record.target;
        return target === main || main.contains(target) || (target.contains && target.contains(main));
      })) schedule();
    }).observe(root.document.documentElement, { childList: true, subtree: true, wrIgnore: ["composer", "chats"] });
    if (root.document.addEventListener) {
      root.document.addEventListener("pointerdown", noteMenuGesture, true);
      root.document.addEventListener("contextmenu", noteMenuGesture, true);
    }
    root.document.addEventListener("scroll", function (event) {
      var main = root.document.getElementById("main"), target = event.target;
      if (main && target && (target === main || (main.contains(target) && target.querySelector && target.querySelector('[data-id],[data-testid="msg-container"]')))) schedule();
    }, true);
    armed = true;
    schedule();
    crumb("voice: watching");
    return true;
  }

  // isReady waits on conn.main_init. That event is not replayed, so a page
  // that was already connected — the usual case for a second account — leaves
  // the flag false forever. The chat methods and the live connection are enough.
  function chatApiReady(wpp) {
    try {
      if (!wpp || !wpp.chat) return false;
      if (typeof wpp.chat.getMessageById !== "function") return false;
      if (typeof wpp.chat.downloadMedia !== "function") return false;
    } catch (e) {
      return false;
    }
    var loaderReady = false;
    try { loaderReady = !!wpp.isReady; } catch (e) { loaderReady = false; }
    if (loaderReady) return true;
    try {
      var conn = wpp.conn;
      return !!(conn && typeof conn.isMainReady === "function" && conn.isMainReady());
    } catch (e) {
      return false;
    }
  }

  function whenReady(done) {
    var waits = 0;
    (function tick() {
      var ready = false;
      try { ready = chatApiReady(root.WPP); } catch (e) { ready = false; }
      if (ready) {
        try {
          if (done() !== false) return;
        } catch (e) {
          if (waits === 0) crumb("voice: initialization retry");
        }
      }
      waits += 1;
      if (waits === 25) crumb("voice: waiting for chat api");
      setTimeout(tick, 400);
    })();
  }

  root.__whatrustVoicePrefs = function (next) {
    syncVoiceScope();
    if (typeof root.__whatrustReplacementPrefs === "function") root.__whatrustReplacementPrefs(next);
    if (prefsReady && next && typeof next === "object"
        && !!next.replace_original !== !!prefs.replace_original
        && !!next.enabled === prefs.enabled && !!next.video === prefs.video
        && !!next.translate === prefs.translate && (next.translation_key || "") === (prefs.translation_key || "")
        && (next.cloud_since || 0) === (prefs.cloud_since || 0)
        && !!next.geniex === !!prefs.geniex && !!next.video_wav === !!prefs.video_wav && (next.target || "English") === prefs.target) {
      prefs.replace_original = !!next.replace_original;
      return;
    }
    prefsReady = true;
    released.length = 0;
    if (next && typeof next === "object") {
      if ((next.cloud_since || 0) !== (prefs.cloud_since || 0)) {
        // Work that was waiting for the previous service is looked at again.
        voiceEpoch++;
        videoEpoch++;
        Object.keys(retryToken).forEach(function (id) {
          if (known[id] && known[id].status === "loading") delete known[id];
        });
        retryToken = Object.create(null);
        retryCount = Object.create(null);
        recheckAt = Object.create(null);
        pageFailures = Object.create(null);
        Object.keys(known).forEach(function (id) {
          if (known[id] && known[id].status === "offer" && known[id].media !== "video") delete known[id];
        });
      }
      if (!!next.enabled !== prefs.enabled || !!next.geniex !== !!prefs.geniex) voiceEpoch++;
      if (!!next.video !== prefs.video || !!next.geniex !== !!prefs.geniex) videoEpoch++;
      prefs = {
        enabled: !!next.enabled,
        video: !!next.video,
        translate: !!next.translate,
        replace_original: !!next.replace_original,
        translation_key: next.translation_key || "",
        geniex: !!next.geniex,
        video_wav: !!next.video_wav,
        cloud_since: Number(next.cloud_since) || 0,
        target: next.target || "English",
      };
    }
    var pending = pendingIncoming;
    pendingIncoming = [];
    if (prefs.enabled) pending.forEach(function (entry) { if (entry.wpp === root.WPP) consider(entry.id, entry.msg); });
    if (prefs.video) {
      Object.keys(known).forEach(function (id) {
        if (known[id] && known[id].status === "hidden") delete known[id];
      });
    } else clearVideoUi();
    if (!prefs.enabled && !prefs.video) return;
    whenReady(function () {
      if (!arm()) return false;
      schedule();
      Object.keys(known).forEach(function (id) {
        var view = known[id];
        if (!view || view.skip || view.status !== "ready") return;
        if (view.media === "video" && !prefs.video) return;
        paint(id);
        if (prefs.translate && !view.translation) refreshTranslation(id, view);
      });
    });
  };

  // Preference retrieval and event registration must not prevent each other
  // from recovering after a slow or incomplete webview startup. Never assume
  // transcription is enabled when the settings request fails.
  whenReady(armIncoming);
  // WhatsApp can replace its page-side API without reloading this webview.
  // Rebind to the new emitter and ignore later events from the old one.
  root.setInterval(function () {
    try { if (chatApiReady(root.WPP)) armIncoming(); } catch (_) {}
  }, 5000);
  root.setInterval(function () {
    try { if (chatApiReady(root.WPP)) sweepLifetimes(); } catch (_) {}
  }, 10000);
  // The local app can be opened while the chat on screen stays as it is.
  root.setInterval(function () {
    if (armed && prefs.enabled && !prefs.cloud_since && Object.keys(known).some(function (id) {
      return known[id] && known[id].status === "error";
    })) schedule();
  }, 30000);
  var prefsAttempt = 0;
  function loadPrefs() {
    if (prefsReady) return;
    var attempt = ++prefsAttempt;
    var timeout = setTimeout(function () {
      if (prefsReady || attempt !== prefsAttempt) return;
      crumb("voice: preferences retry");
      loadPrefs();
    }, 5000);
    invoke("voice_prefs").then(function (next) {
      if (prefsReady || attempt !== prefsAttempt) return;
      clearTimeout(timeout);
      if (!next || typeof next !== "object") throw new Error("invalid preferences");
      root.__whatrustVoicePrefs(next);
    }).catch(function () {
      if (prefsReady || attempt !== prefsAttempt) return;
      clearTimeout(timeout);
      crumb("voice: preferences retry");
      setTimeout(loadPrefs, 1000);
    });
  }
  loadPrefs();
})();
