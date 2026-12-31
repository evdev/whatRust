/* Source-device icon beside each message time.
 *
 * The sending client is not a field WhatsApp shows, but it is baked into the
 * message id. The shapes below are the ones Baileys' getDevice and the
 * WhatsApp Plus extension both key off:
 *
 *   Apple (iPhone, and the Mac companion, which shares this generator) — prefix "3A"
 *   Computer — WhatsApp Web is "3E" plus 20 more characters ("3EB0" + 18 hex),
 *              WhatsApp Desktop is prefix "3F" or an 18-character id
 *   Android — 21 characters, 32 characters, or anything longer than 22 that
 *             is not the desktop "3F" prefix
 *
 * Length is checked before the "3A" prefix on purpose. Android ids are random,
 * so about 1 in 256 of them start with 3A; a long id is Android anyway.
 * Anything that matches none of these stays unmarked.
 *
 * Current WhatsApp Web puts the bare message id on the row's data-id.
 * Older builds use "true_<chat>_<id>" (and a trailing "_<participant>" in groups).
 */
(function () {
  "use strict";
  var root = typeof window !== "undefined" ? window : globalThis;
  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;

  var enabled = root.__WHATRUST_DEVICE !== false;

  function L(pt, en) {
    return root.__WR_LANG === "en" ? en : pt;
  }

  function label(kind) {
    if (kind === "apple") return L("Enviada de um aparelho Apple", "Sent from an Apple device");
    if (kind === "android") return L("Enviada de um Android", "Sent from Android");
    if (kind === "computer") return L("Enviada de um computador", "Sent from a computer");
    return "";
  }

  // Order matters. See the file header.
  function deviceOf(id) {
    if (typeof id !== "string" || !id) return "";
    if (id.length > 22 && id.indexOf("3F") !== 0) return "android";
    if (id.indexOf("3F") === 0) return "computer";
    if (id.indexOf("3A") === 0) return "apple";
    if (/^3E.{20}$/.test(id)) return "computer";
    if (id.length === 21 || id.length === 32) return "android";
    if (id.length === 18) return "computer";
    return "";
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

  function attr(node, name) {
    if (!node || !node.getAttribute) return "";
    return node.getAttribute(name) || "";
  }

  function normTime(value) {
    return String(value || "")
      .replace(/[\u200e\u200f\u200b\u2066-\u2069]/g, "")
      .replace(/[\s\u00a0\u202f]+/g, " ")
      .trim()
      .toUpperCase();
  }

  function rawPlain(row) {
    var plain = attr(row, "data-pre-plain-text");
    if (plain) return plain;
    var node = row.querySelector && row.querySelector("[data-pre-plain-text]");
    return node ? attr(node, "data-pre-plain-text") : "";
  }

  function timeFromPlain(row) {
    var match = /^\[(\d{1,2}:\d{2}(?: [AP]M)?)/.exec(normTime(rawPlain(row)));
    return match ? match[1] : "";
  }

  function isLeaf(el) {
    if (!el || !el.children) return true;
    for (var i = 0; i < el.children.length; i++) {
      var child = el.children[i];
      if (attr(child, "data-wr-device") || attr(child, "data-wr-device-spacer")) continue;
      return false;
    }
    return true;
  }

  function computed(el) {
    try {
      if (typeof root.getComputedStyle !== "function") return null;
      return root.getComputedStyle(el);
    } catch (e) {
      return null;
    }
  }

  function positionOf(el) {
    var style = computed(el);
    return style ? String(style.position || "").toLowerCase() : "";
  }

  function floatOf(el) {
    var style = computed(el);
    if (!style) return "";
    return String(style.cssFloat || style.float || "").toLowerCase();
  }

  // The visible time is usually taken out of the text flow and anchored to the
  // corner of the bubble, on top of the last line. The icon has to live in that
  // same box; a sibling in the flow lands on the words.
  function outOfFlow(el, stop) {
    var node = el;
    for (var i = 0; node && node !== stop && i < 8; i++) {
      var pos = positionOf(node);
      if (pos === "absolute" || pos === "fixed") return node;
      var floated = floatOf(node);
      if (floated === "left" || floated === "right") return node;
      node = node.parentElement;
    }
    return null;
  }

  function classText(el) {
    if (!el) return "";
    var raw = el.getAttribute ? el.getAttribute("class") : "";
    if (!raw && typeof el.className === "string") raw = el.className;
    return raw ? " " + raw + " " : "";
  }

  function findBody(row, layer) {
    if (!row || !row.querySelectorAll) return null;
    var nodes = row.querySelectorAll("span, div");
    // Quoted replies can contain selectable text before the message itself.
    // The message body is the last such element before the timestamp.
    for (var i = nodes.length - 1; i >= 0; i--) {
      var el = nodes[i];
      if (layer && (el === layer || (layer.contains && layer.contains(el)))) continue;
      if (classText(el).indexOf(" selectable-text ") === -1) continue;
      // A mention inside the message is marked selectable-text too. The body
      // is the outermost one, or the words after the mention are missed.
      for (var up = el.parentElement; up && up !== row; up = up.parentElement) {
        if (layer && up.contains && up.contains(layer)) break;
        if (classText(up).indexOf(" selectable-text ") !== -1) el = up;
      }
      return el;
    }
    // Deleted messages sometimes keep the words next to the time with no
    // selectable-text class. The row beside the corner time is that line.
    if (layer && layer.previousElementSibling) {
      var prev = layer.previousElementSibling;
      if (prev && !attr(prev, "data-wr-device") && !attr(prev, "data-wr-device-spacer")) return prev;
    }
    return null;
  }

  function hasOwnWords(el) {
    var nodes = el.childNodes || [];
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].nodeType === 3 && String(nodes[i].textContent || "").trim()) return true;
    }
    return false;
  }

  // A spacer on an outer wrapper sits under a flex or block row and does not
  // make that row any wider, so the corner icon still covers the last letters.
  function textLine(body, layer) {
    var node = body;
    for (var depth = 0; node && depth < 6; depth++) {
      var only = null;
      var count = 0;
      var kids = node.children || [];
      for (var i = 0; i < kids.length; i++) {
        var child = kids[i];
        if (attr(child, "data-wr-device") || attr(child, "data-wr-device-spacer")) continue;
        if (layer && (child === layer || (layer.contains && layer.contains(child)))) continue;
        count++;
        only = child;
      }
      // Words beside a single mention, link or emoji belong to this same line.
      if (count !== 1 || hasOwnWords(node)) break;
      // Inline emoji are pictures, which cannot hold the spacer.
      if (/^(?:img|svg)$/i.test(only.tagName || "")) break;
      node = only;
    }
    return node;
  }

  function rectOf(el) {
    try {
      if (!el || typeof el.getBoundingClientRect !== "function") return null;
      var r = el.getBoundingClientRect();
      if (!r || r.width < 1 || r.height < 1) return null;
      return r;
    } catch (e) {
      return null;
    }
  }

  // Every piece of the last line. A bold mention or an emoji can reach lower
  // than the plain words after it, so the lowest piece alone is not enough.
  function lastLineRects(host) {
    var doc = root.document;
    if (!host || !doc || typeof doc.createRange !== "function") return [];
    var range;
    try { range = doc.createRange(); } catch (e) { return []; }
    var rects = [];
    var lowest = null;
    function add(r) {
      if (!r || r.width < 1 || r.height < 1) return;
      rects.push(r);
      if (!lowest || r.bottom > lowest.bottom) lowest = r;
    }
    function walk(el) {
      var nodes = el.childNodes || [];
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (n.nodeType === 3) {
          if (!String(n.textContent || "").trim()) continue;
          try {
            range.selectNodeContents(n);
            var found = range.getClientRects ? range.getClientRects() : [];
            for (var j = 0; j < found.length; j++) add(found[j]);
          } catch (e) {}
        } else if (n.nodeType === 1 && !attr(n, "data-wr-device") && !attr(n, "data-wr-device-spacer")) {
          if (/^img$/i.test(n.tagName || "")) add(rectOf(n));
          else walk(n);
        }
      }
    }
    walk(host);
    try { if (range.detach) range.detach(); } catch (e) {}
    if (!lowest) return [];
    var middle = (lowest.top + lowest.bottom) / 2;
    return rects.filter(function (r) { return r.bottom > middle; });
  }

  // Check the whole clock, including a little breathing room around it.
  function clockClearance(icon, clock, host) {
    var line = lastLineRects(host);
    var boxes = [rectOf(clock), rectOf(icon)];
    if (!line.length || (!boxes[0] && !boxes[1])) return null;
    var clearance = 0;
    for (var i = 0; i < boxes.length; i++) {
      var box = boxes[i];
      if (!box) continue;
      for (var j = 0; j < line.length; j++) {
        var text = line[j];
        var y = Math.min(box.bottom, text.bottom) - Math.max(box.top, text.top);
        if (y > 0.5 && text.right > box.left - BREATHING && text.left < box.right + BREATHING) {
          clearance = Math.max(clearance, Math.ceil(text.right - box.left + BREATHING));
        }
      }
    }
    return clearance;
  }

  function directChild(el, name) {
    var kids = el && el.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (attr(kids[i], name)) return kids[i];
    }
    return null;
  }

  function styleSpacer(spacer, width) {
    var s = spacer.style;
    if (!s) return;
    // The inline spacer takes only the missing horizontal space. If it does
    // not fit, normal line wrapping moves the time below the message.
    s.display = "inline-block";
    s.height = "1px";
    s.width = width + "px";
    s.overflow = "hidden";
    s.verticalAlign = "bottom";
    s.userSelect = "none";
    s.pointerEvents = "none";
    s.flex = "none";
    s.flexShrink = "0";
  }

  function removeSpacers(node) {
    if (!node || !node.querySelectorAll) return;
    var spacers = node.querySelectorAll("[data-wr-device-spacer]");
    for (var i = 0; i < spacers.length; i++) {
      if (spacers[i].parentNode) spacers[i].parentNode.removeChild(spacers[i]);
    }
  }

  var paintedStyles = new WeakMap();
  var iconOwners = new WeakMap();
  var spacerSizes = new WeakMap();
  var BREATHING = 8; // px between the last word and the icon
  var clockStyles = { display: "inline-flex", alignItems: "center", columnGap: "3px", whiteSpace: "nowrap", width: "max-content", maxWidth: "none", overflow: "visible" };

  function restoreLayer(state) {
    if (state && state.layer && state.layer.style && state.layer.style.zIndex === "2") state.layer.style.zIndex = state.zIndex;
    if (state) state.layer = null;
  }

  function restorePaint(row) {
    var state = paintedStyles.get(row);
    if (!state) return;
    restoreLayer(state);
    if (state.clock && state.clock.style) Object.keys(clockStyles).forEach(function (key) {
      if (state.clock.style[key] === clockStyles[key]) state.clock.style[key] = state.original[key];
    });
    paintedStyles.delete(row);
  }

  function styleClock(row, clock) {
    var state = paintedStyles.get(row);
    if (state && state.clock !== clock) { restorePaint(row); state = null; }
    if (!state && clock.style) {
      state = { clock: clock, original: {} };
      Object.keys(clockStyles).forEach(function (key) { state.original[key] = clock.style[key] || ""; });
      paintedStyles.set(row, state);
    }
    if (state) Object.keys(clockStyles).forEach(function (key) { clock.style[key] = clockStyles[key]; });
  }

  function styleLayer(row, layer) {
    var state = paintedStyles.get(row);
    if (!state || state.layer === layer) return;
    restoreLayer(state);
    if (layer && layer.style && !layer.style.zIndex) {
      state.layer = layer;
      state.zIndex = layer.style.zIndex || "";
      layer.style.zIndex = "2";
    }
  }

  function clearMarks(node) {
    if (!node || !node.querySelector) return;
    var existing = node.querySelector("[data-wr-device]");
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    removeSpacers(node);
    restorePaint(node);
  }

  // Reserve only the horizontal clearance missing beside the corner metadata.
  function reserve(row, layer, clock) {
    var body = findBody(row, layer);
    if (!body || !root.document) {
      removeSpacers(row);
      return;
    }
    var host = textLine(body, layer);
    if (!host) {
      removeSpacers(row);
      return;
    }
    var icon = clock && clock.querySelector ? clock.querySelector("[data-wr-device]") : null;
    var existing = row.querySelectorAll ? row.querySelectorAll("[data-wr-device-spacer]") : [];
    var hidden = [];
    for (var i = 0; i < existing.length; i++) {
      hidden.push(existing[i].style ? existing[i].style.display : "");
      if (existing[i].style) existing[i].style.display = "none";
    }
    var clearance = clockClearance(icon, clock, host);
    for (var h = 0; h < hidden.length; h++) {
      if (existing[h].style) existing[h].style.display = hidden[h] || "";
    }
    // Fall back to the icon and its gap when layout cannot be measured.
    var width = clearance === null ? 16 : clearance;
    if (!width) {
      removeSpacers(row);
      return;
    }
    var spacer = directChild(host, "data-wr-device-spacer");
    var measured = spacer ? spacerSizes.get(spacer) : null;
    var settled = !!measured && measured.clearance === width;
    if (settled) width = measured.width;
    if (!spacer) {
      spacer = root.document.createElement("span");
      spacer.setAttribute("data-wr-device-spacer", "1");
      spacer.setAttribute("aria-hidden", "true");
      styleSpacer(spacer, width);
      host.appendChild(spacer);
    } else if (!spacer.style || spacer.style.width !== width + "px" || spacer.style.display !== "inline-block") {
      styleSpacer(spacer, width);
    }
    var all = row.querySelectorAll("[data-wr-device-spacer]");
    for (var k = 0; k < all.length; k++) {
      if (all[k] !== spacer && all[k].parentNode) all[k].parentNode.removeChild(all[k]);
    }
    if (clearance === null || settled) return;
    // A bubble kept wide by the sender's name has slack after the words. The
    // spacer uses that up before it moves the time, so add what is still short.
    var total = width;
    for (var pass = 0; pass < 3; pass++) {
      var left = clockClearance(icon, clock, host);
      if (!left) break;
      // The icon and its gap are 16px, needed whatever the slack.
      total = Math.max(total + left, 16 + BREATHING);
      spacer.style.width = total + "px";
    }
    if (pass === 3 && clockClearance(icon, clock, host)) {
      total = width;
      spacer.style.width = total + "px";
    }
    spacerSizes.set(spacer, { clearance: clearance, width: total });
  }

  function clockSpan(row) {
    if (!row || !row.querySelectorAll) return null;
    var expected = timeFromPlain(row);
    var nodes = row.querySelectorAll("span, div");
    var last = null;
    var matched = null;
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!isLeaf(el) || attr(el, "data-wr-device")) continue;
      var text = normTime(el.textContent);
      if (!/^\d{1,2}:\d{2}( ?[AP]M)?$/.test(text)) continue;
      last = el;
      if (expected && text === expected) matched = el;
    }
    if (expected) return matched;
    return last;
  }

  function nestedMessage(node, main) {
    var parent = node.parentElement;
    while (parent && parent !== main) {
      if (messageToken(attr(parent, "data-id"))) return true;
      parent = parent.parentElement;
    }
    return false;
  }

  function messageNodes(main) {
    if (!main || !main.querySelectorAll) return [];
    var all = main.querySelectorAll("[data-id]");
    var out = [];
    for (var i = 0; i < all.length; i++) {
      if (!messageToken(attr(all[i], "data-id"))) continue;
      if (nestedMessage(all[i], main)) continue;
      out.push(all[i]);
    }
    return out;
  }

  function svgEl(paths) {
    var doc = root.document;
    if (!doc || typeof doc.createElementNS !== "function") return null;
    var svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "13");
    svg.setAttribute("height", "13");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    if (svg.style) svg.style.display = "block";
    for (var i = 0; i < paths.length; i++) {
      var path = doc.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("fill", "currentColor");
      if (paths[i].rule) path.setAttribute("fill-rule", paths[i].rule);
      path.setAttribute("d", paths[i].d);
      svg.appendChild(path);
    }
    return svg;
  }

  var GLYPH = {
    apple: [{ d: "M16.37 1.43c0 1.14-.5 2.27-1.18 3.08-.74.9-1.99 1.57-2.99 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.57-2.27 1.2-2.98.81-.94 2.15-1.64 3.25-1.68.03.13.06.28.06.43zM20.94 17.14c-.03.07-.46 1.58-1.52 3.12-.94 1.37-1.94 2.73-3.43 2.76-1.47.03-1.94-.87-3.62-.87-1.68 0-2.2.84-3.59.9-1.41.06-2.48-1.48-3.43-2.84-1.86-2.7-3.28-7.63-1.37-10.96.94-1.64 2.63-2.68 4.46-2.71 1.4-.03 2.71.94 3.57.94.85 0 2.45-1.16 4.13-1 .7.03 2.67.28 3.93 2.13-.1.06-2.35 1.37-2.32 4.1.03 3.26 2.86 4.35 2.89 4.36z" }],
    android: [{ d: "M17.6 9.48l1.84-3.18c.16-.31.04-.69-.26-.85-.3-.16-.69-.04-.85.26l-1.87 3.24a11.43 11.43 0 0 0-8.92 0L6.67 5.71c-.16-.3-.55-.42-.85-.26-.3.16-.42.55-.26.85l1.84 3.18C4.2 10.86 2.5 13.27 2 16.5h20c-.5-3.23-2.2-5.64-4.4-7.02zM8.2 14.2a1.15 1.15 0 1 1 0-2.3 1.15 1.15 0 0 1 0 2.3zm7.6 0a1.15 1.15 0 1 1 0-2.3 1.15 1.15 0 0 1 0 2.3z" }],
    computer: [{ d: "M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-6v2h3v2H7v-2h3v-2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm0 2v10h16V5H4z", rule: "evenodd" }],
  };

  function timeColor(clock) {
    try {
      if (typeof root.getComputedStyle !== "function") return "";
      return root.getComputedStyle(clock).color || "";
    } catch (e) {
      return "";
    }
  }

  function iconElement(kind, clock) {
    var doc = root.document;
    var span = doc.createElement("span");
    span.setAttribute("data-wr-device", kind);
    span.setAttribute("title", label(kind));
    span.setAttribute("aria-hidden", "true");
    span.style.cssText = "display:inline-flex;align-items:center;flex:none;width:13px;height:13px;color:inherit;user-select:none;line-height:0;pointer-events:auto";
    var color = timeColor(clock);
    if (color && color !== "rgba(0, 0, 0, 0)" && color !== "transparent") span.style.color = color;
    var graphic = svgEl(GLYPH[kind] || []);
    if (graphic) span.appendChild(graphic);
    return span;
  }

  // The microphone is overlaid on WhatsApp's voice-note avatar. Keep that
  // pair together, but leave room inside its original footprint for the time.
  // Only touch a small, square wrapper which contains both the microphone and
  // a separate image or SVG; message photos and the waveform are not avatars.
  var voiceLayouts = new WeakMap();
  function restoreVoiceLayout(row) {
    var old = voiceLayouts.get(row);
    if (!old) return;
    old.avatar.style.scale = old.scale;
    old.avatar.style.transformOrigin = old.origin;
    old.meta.style.translate = old.translate;
    old.meta.style.display = old.display;
    voiceLayouts.delete(row);
  }

  function voiceAvatar(row, clock) {
    // Current WhatsApp puts the waveform and the avatar/speed-control in
    // separate children of this player body. Use its square artwork wrapper,
    // including the overlaid microphone and playback-speed button.
    var body = row.querySelector && row.querySelector('[data-testid="ptt_audio_body"]');
    if (body) {
      var children = body.children || [];
      for (var n = 0; n < children.length; n++) {
        var child = children[n], rect = rectOf(child);
        if (!rect || rect.width < 24 || rect.height < 24 || rect.width > 96 || rect.height > 96 ||
            Math.abs(rect.width - rect.height) > Math.max(rect.width, rect.height) * 0.35 || child.contains(clock)) continue;
        if (child.querySelector && child.querySelector('img, svg')) return child;
      }
      return null;
    }
    var mic = row.querySelector && row.querySelector('[data-icon="ptt-status"]');
    if (!mic) return null;
    // A quoted voice note can also contain a microphone. Require a player in
    // this message before treating its artwork as the current message avatar.
    var player = row.querySelector('[data-testid="audio-player"], [data-testid="ptt-duration"], [data-icon="audio-play"], [data-icon="audio-pause"]');
    if (!player) {
      var controls = row.querySelectorAll('button, [role="button"], [role="slider"]');
      for (var c = 0; c < controls.length; c++) {
        if (/voice (?:message|note)|mensagem de (?:voz|áudio)|nota de voz|mensaje de (?:voz|audio)|audio message/i.test(attr(controls[c], "aria-label"))) {
          player = controls[c];
          break;
        }
      }
    }
    if (!player) return null;
    var node = mic.parentElement;
    for (var depth = 0; node && node !== row && depth < 8; depth++, node = node.parentElement) {
      if (node.contains(clock)) break;
      var box = rectOf(node);
      if (!box || box.width < 24 || box.height < 24 || box.width > 96 || box.height > 96 ||
          Math.abs(box.width - box.height) > Math.max(box.width, box.height) * 0.35) continue;
      var pictures = node.querySelectorAll('img, svg');
      for (var i = 0; i < pictures.length; i++) {
        if (!mic.contains(pictures[i])) return node;
      }
    }
    return null;
  }

  function layoutVoice(row, clock) {
    restoreVoiceLayout(row);
    if (!clock || !clock.style) return false;
    var avatar = voiceAvatar(row, clock);
    var meta = clock;
    var parent = clock.parentElement;
    // Outgoing messages can have delivery checks beside the clock. Move the
    // compact metadata box as a unit when it contains those checks.
    if (parent && parent !== row && parent.querySelector &&
        parent.querySelector('[data-icon="msg-check"], [data-icon="msg-dblcheck"], [data-testid="msg-check"], [data-testid="msg-dblcheck"]')) {
      var p = rectOf(parent);
      if (p && p.width <= 140 && p.height <= 32 && (!avatar || !parent.contains(avatar))) meta = parent;
    }
    var a = rectOf(avatar), c = rectOf(meta), bounds = rectOf(row);
    if (!a || !c || !bounds || !avatar.style) return false;
    var scale = 0.6;
    var left = a.left + (a.width - c.width) / 2;
    left = Math.max(bounds.left, Math.min(left, bounds.right - c.width));
    var top = a.top + a.height * scale + 2;
    var body = row.querySelector('[data-testid="ptt_audio_body"]');
    if (body) {
      var leaves = body.querySelectorAll('span, div');
      for (var d = 0; d < leaves.length; d++) {
        if (!isLeaf(leaves[d]) || !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(normTime(leaves[d].textContent))) continue;
        var duration = rectOf(leaves[d]);
        if (duration && duration.top >= top - 1) { top = duration.top; break; }
      }
    }
    if (top + c.height > bounds.bottom + 1) return false;
    voiceLayouts.set(row, {
      avatar: avatar, meta: meta, scale: avatar.style.scale,
      origin: avatar.style.transformOrigin, translate: meta.style.translate,
      display: meta.style.display,
    });
    avatar.style.transformOrigin = "top center";
    avatar.style.scale = String(scale);
    // A plain inline span cannot be translated in CSS. Device icons already
    // make it inline-flex; with icons disabled it may still be an inline span.
    var clockStyle = computed(meta);
    if (clockStyle && clockStyle.display === "inline") meta.style.display = "inline-block";
    meta.style.translate = (left - c.left) + "px " + (top - c.top) + "px";
    return true;
  }

  function paint(node) {
    if (!node || !node.getAttribute) return;
    restoreVoiceLayout(node);
    var kind = enabled ? deviceOf(messageToken(attr(node, "data-id"))) : "";
    if (!kind) {
      clearMarks(node);
      layoutVoice(node, clockSpan(node));
      return;
    }
    var clock = clockSpan(node);
    if (!clock) {
      clearMarks(node);
      restoreVoiceLayout(node);
      return;
    }
    var existing = node.querySelector && node.querySelector("[data-wr-device]");
    var placed = existing && existing.parentNode === clock && clock.children && clock.children[0] === existing && existing.getAttribute("data-wr-device") === kind;
    if (!placed) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      styleClock(node, clock);
      var icon = iconElement(kind, clock);
      iconOwners.set(icon, node);
      var before = clock.firstChild || null;
      if (clock.insertBefore) clock.insertBefore(icon, before);
      else if (clock.appendChild) clock.appendChild(icon);
    }
    if (layoutVoice(node, clock)) {
      styleLayer(node, null);
      removeSpacers(node);
      return;
    }
    var layer = outOfFlow(clock, node);
    styleLayer(node, layer);
    if (layer) {
      reserve(node, layer, clock);
    } else {
      removeSpacers(node);
    }
  }

  function conversation() {
    var doc = root.document;
    if (!doc || !doc.getElementById) return null;
    var main = doc.getElementById("main");
    if (main) return main;
    var sample = doc.querySelector && doc.querySelector("[data-pre-plain-text]");
    if (!sample) return null;
    var node = sample.parentElement;
    for (var i = 0; node && node !== doc.body && i < 12; i++) {
      if (node.scrollHeight > node.clientHeight + 40) return node;
      node = node.parentElement;
    }
    return null;
  }

  function scan() {
    var main = conversation();
    if (!main || !main.querySelectorAll) return;
    var nodes = messageNodes(main);
    var seen = [];
    for (var i = 0; i < nodes.length; i++) {
      paint(nodes[i]);
      var icon = nodes[i].querySelector && nodes[i].querySelector("[data-wr-device]");
      if (icon) seen.push(icon);
    }
    var icons = main.querySelectorAll("[data-wr-device]");
    for (var j = 0; j < icons.length; j++) {
      if (seen.indexOf(icons[j]) === -1) {
        var owner = iconOwners.get(icons[j]);
        if (owner) { restoreVoiceLayout(owner); clearMarks(owner); }
        else if (icons[j].parentNode) icons[j].parentNode.removeChild(icons[j]);
      }
    }
  }

  function relabel(scope) {
    var rootEl = scope || root.document;
    if (!rootEl || !rootEl.querySelectorAll) return;
    var nodes = rootEl.querySelectorAll("[data-wr-device]");
    for (var i = 0; i < nodes.length; i++) {
      var text = label(nodes[i].getAttribute("data-wr-device"));
      if (text) nodes[i].setAttribute("title", text);
    }
  }

  function setEnabled(on) {
    enabled = !!on;
  }

  if (root.__WHATRUST_TEST) {
    root.__whatrustDeviceApi = {
      deviceOf: deviceOf,
      messageToken: messageToken,
      messageNodes: messageNodes,
      clockSpan: clockSpan,
      paint: paint,
      scan: scan,
      conversation: conversation,
      label: label,
      relabel: relabel,
      setEnabled: setEnabled,
      isEnabled: function () { return enabled; },
    };
    return;
  }

  var scheduled = false;
  var quietUntil = 0;
  function noteMenuGesture(event) {
    var target = event && event.target;
    if (!target || !target.closest || !target.closest("#main")) return;
    quietUntil = Date.now() + 1000;
  }
  if (root.document && root.document.addEventListener) {
    root.document.addEventListener("pointerdown", noteMenuGesture, true);
    root.document.addEventListener("contextmenu", noteMenuGesture, true);
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(function () {
      scheduled = false;
      if ((typeof root.__whatrustPageBusy === "function" && root.__whatrustPageBusy()) || Date.now() < quietUntil) {
        schedule();
        return;
      }
      scan();
    }, 120);
  }

  root.__whatrustDevicePrefs = function (on) {
    setEnabled(on);
    scan();
  };

  var previousRelang = root.__wrRelang;
  root.__wrRelang = function () {
    if (typeof previousRelang === "function") previousRelang();
    relabel(root.document);
  };

  var armed = false;
  function arm() {
    if (armed || !root.document || !root.document.documentElement) return;
    armed = true;
    new (root.__wrPageObserver || MutationObserver)(function (records) {
      var main = root.document.getElementById("main");
      if (!main || records.some(function (record) {
        var target = record.target;
        return target === main || main.contains(target) || (target.contains && target.contains(main));
      })) schedule();
    }).observe(root.document.documentElement, { childList: true, characterData: true, attributes: true, attributeFilter: ["data-id", "data-pre-plain-text"], subtree: true, wrIgnore: ["composer", "chats"], wrVisible: true });
    root.document.addEventListener("scroll", function (event) {
      var main = root.document.getElementById("main"), target = event.target;
      if (main && target && (target === main || (main.contains(target) && target.querySelector && target.querySelector('[data-id],[data-testid="msg-container"]')))) schedule();
    }, true);
    scan();
  }

  (function wait() {
    if (root.document && root.document.getElementById && root.document.getElementById("main")) arm();
    else setTimeout(wait, 400);
  })();
})();
