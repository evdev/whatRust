// Add a reply shortcut beside WhatsApp's own hover reaction control.
(function () {
  "use strict";
  if (location.origin !== "https://web.whatsapp.com") return;
  var button = null, row = null, message = null, reactionControl = null, forwardControl = null, messageId = "", hideTimer = 0, probeTimer = 0;
  var reactionSelector = '[aria-label], [title], [data-icon]';
  var reactionLabel = /^(?:react(?: to message)?|reagir(?: (?:à|a|ao) mensagem)?)$/i;

  function blocked() { return window.__whatrustLocked || document.documentElement.getAttribute("data-wr-privacy") === "on"; }
  function text(node, name) { return (node.getAttribute(name) || "").toLowerCase(); }
  function reactionIn(container, msg) {
    // The reaction control may be a sibling of the accessible message row,
    // so also search wrappers that still belong to just this message.
    var box = container.getBoundingClientRect();
    for (var scope = msg, depth = 0; scope && scope.id !== "main" && depth < 6; scope = scope.parentElement, depth++) {
      if (scope !== msg && Array.from(scope.querySelectorAll("[data-id]")).some(function (other) {
        return other !== msg && !msg.contains(other);
      })) break;
      var nodes = scope.querySelectorAll(reactionSelector);
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        var icon = text(node, "data-icon");
        if (!reactionLabel.test(text(node, "aria-label").trim()) && !reactionLabel.test(text(node, "title").trim())
            && !/^(?:react|reaction|react-outlined|msg-reaction)$/.test(icon)) continue;
        var control = node.closest('button, [role="button"]') || node;
        var rect = control.getBoundingClientRect();
        var midY = (rect.top + rect.bottom) / 2;
        var style = window.getComputedStyle(control);
        if (rect.width && rect.height && midY >= box.top && midY <= box.bottom
            && rect.left <= box.right + 80 && rect.right >= box.left - 80
            && style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0") return control;
      }
    }
    return null;
  }
  function hide() {
    clearTimeout(hideTimer); clearTimeout(probeTimer);
    hideTimer = 0; probeTimer = 0;
    if (button) button.style.display = "none";
    row = null; message = null; reactionControl = null; forwardControl = null; messageId = "";
  }
  function createButton() {
    if (button) return;
    button = document.createElement("button");
    button.type = "button";
    button.id = "__whatrust_quick_reply";
    button.title = window.__WR_LANG === "en" ? "Reply" : "Responder";
    button.setAttribute("aria-label", button.title);
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText = "display:block;width:20px;height:20px;flex:none";
    var path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M10 9V5l-7 7 7 7v-4c5 0 8.5 1.6 11 5-1-5-4-10-11-11z");
    path.style.cssText = "fill:currentColor !important";
    svg.appendChild(path);
    button.appendChild(svg);
    button.style.cssText = "position:fixed;z-index:9999;display:none;align-items:center;justify-content:center;width:32px;height:32px;padding:6px;border:0;border-radius:50%;background:#fff;color:#54656f;cursor:pointer;box-shadow:0 1px 3px #0003";
    button.addEventListener("mouseenter", function () { clearTimeout(hideTimer); });
    button.addEventListener("mouseleave", function (event) {
      if (!inHoverArea(event.relatedTarget)) scheduleHide();
    });
    button.addEventListener("pointerdown", function (event) { event.preventDefault(); event.stopPropagation(); });
    button.addEventListener("click", function (event) {
      event.preventDefault(); event.stopPropagation();
      if (!blocked() && message && message.isConnected && message.getAttribute("data-id") === messageId
          && document.getElementById("main")?.contains(message)) openReply(message);
      hide();
    });
    document.documentElement.appendChild(button);
    if (typeof MutationObserver === "function") {
      var themeObserver = new MutationObserver(function () { if (reactionControl) colorButton(reactionControl); });
      [document.documentElement, document.body, document.getElementById("app")].forEach(function (node) {
        if (node) themeObserver.observe(node, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
      });
    }
  }
  function colorButton(reaction) {
    // Resolve WhatsApp's theme variables where they are defined, rather than
    // on the document root where the fixed-position shortcut is mounted.
    var style = window.getComputedStyle(reaction);
    var background = style.getPropertyValue("--panel-background").trim();
    var icon = style.getPropertyValue("--icon").trim();
    var header = document.querySelector("#main header");
    var rgb = header && (window.getComputedStyle(header).backgroundColor || "").match(/[\d.]+/g);
    if (rgb && rgb.length > 3 && +rgb[3] === 0) rgb = null;
    var dark = rgb && rgb.length >= 3 && (+rgb[0] + +rgb[1] + +rgb[2]) < 450;
    if (!rgb && window.matchMedia) dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    button.style.background = background || (dark ? "#202c33" : "#fff");
    button.style.color = icon || (dark ? "#aebac1" : "#54656f");
  }
  function outgoing(container, msg, reaction) {
    if (container.matches('.message-out') || container.querySelector('.message-out') || msg.closest('.message-out')) return true;
    var id = msg.getAttribute("data-id") || "";
    if (id.indexOf("true_") === 0) return true;
    if (id.indexOf("false_") === 0) return false;
    // Recent WhatsApp builds use bare IDs. The reaction control is outside
    // the bubble: left for sent messages and right for received messages.
    var body = msg.querySelector('.selectable-text, [data-pre-plain-text]') || msg;
    var b = body.getBoundingClientRect(), r = reaction.getBoundingClientRect();
    return (r.left + r.right) / 2 < (b.left + b.right) / 2;
  }
  function avoidForwardButton(left, top, direction) {
    var main = document.getElementById("main");
    if (!main) return { left: left, top: top };
    var nodes = main.querySelectorAll(reactionSelector);
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var label = text(node, "aria-label") + " " + text(node, "title");
      var icon = text(node, "data-icon");
      if (!/\bforward(?: media| message)?\b|\bencaminhar\b/.test(label) && !/forward/.test(icon)) continue;
      var control = node.closest('button, [role="button"]') || node;
      var rect = control.getBoundingClientRect();
      var style = window.getComputedStyle(control);
      if (!rect.width || !rect.height || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
      if (left < rect.right && left + 32 > rect.left && top < rect.bottom && top + 32 > rect.top) {
        forwardControl = control;
        var shifted = direction < 0 ? rect.left - 36 : rect.right + 4;
        if (shifted >= 0 && shifted + 32 <= window.innerWidth) left = shifted;
        else top = rect.top >= 36 ? rect.top - 36 : rect.bottom + 4;
      }
    }
    return { left: left, top: top };
  }
  function position(container, msg, attempts) {
    if (row !== container || message !== msg) return;
    if (blocked() || !container.isConnected || !msg.isConnected || msg.getAttribute("data-id") !== messageId) { hide(); return; }
    var reaction = reactionIn(container, msg);
    if (!reaction) {
      if (attempts > 0) probeTimer = setTimeout(function () { probeTimer = 0; position(container, msg, attempts - 1); }, 50);
      return;
    }
    createButton();
    reactionControl = reaction;
    colorButton(reaction);
    forwardControl = null;
    var rect = reaction.getBoundingClientRect();
    var direction = outgoing(container, msg, reaction) ? -1 : 1;
    var left = direction < 0 ? rect.left - 36 : rect.right + 4;
    var top = rect.top + (rect.height - 32) / 2;
    if (left < 0 || left + 32 > window.innerWidth) {
      left = rect.left + (rect.width - 32) / 2;
      top = rect.top >= 36 ? rect.top - 36 : rect.bottom + 4;
    }
    var location = avoidForwardButton(left, top, direction);
    location.left = Math.max(0, Math.min(Math.max(0, window.innerWidth - 32), location.left));
    if (window.innerHeight) location.top = Math.max(0, Math.min(Math.max(0, window.innerHeight - 32), location.top));
    button.style.left = location.left + "px";
    button.style.top = location.top + "px";
    button.style.display = "flex";
  }
  function openReply(msg) {
    // The message element handles WhatsApp's native double-click-to-reply
    // gesture. Dispatch only that event, so link clicks and menus never run.
    var rect = msg.getBoundingClientRect();
    msg.dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true, detail: 2, view: window,
      clientX: (rect.left + rect.right) / 2, clientY: (rect.top + rect.bottom) / 2
    }));
  }
  function inHoverArea(target) {
    return !!target && ((row && row.contains(target)) || (reactionControl && reactionControl.contains(target))
      || (forwardControl && forwardControl.contains(target))
      || (button && button.contains(target)));
  }
  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 150);
  }
  document.addEventListener("mouseover", function (event) {
    var target = event.target;
    if (!target || !target.closest || blocked()) { hide(); return; }
    if ((button && button.contains(target)) || (reactionControl && reactionControl.contains(target))
        || (forwardControl && forwardControl.contains(target))) {
      clearTimeout(hideTimer); return;
    }
    if (!target.closest('#main')) return;
    var container = target.closest('[role="row"]');
    var msg = target.closest('[data-id]') || (container && container.querySelector('[data-id]'));
    if (!msg) return;
    if (!container || !container.contains(msg)) container = msg.closest('[role="row"]') || msg;
    clearTimeout(hideTimer);
    if (row === container && message === msg && messageId === msg.getAttribute("data-id")) {
      if (reactionControl) {
        var style = window.getComputedStyle(reactionControl);
        if (!reactionControl.isConnected || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          reactionControl = null;
          if (button) button.style.display = "none";
        }
      }
      // WhatsApp can mount its hover controls after the first probe finishes.
      if (!reactionControl && !probeTimer) probeTimer = setTimeout(function () { probeTimer = 0; position(container, msg, 12); }, 0);
      return;
    }
    hide(); row = container; message = msg; messageId = msg.getAttribute("data-id");
    // Let WhatsApp finish updating its hover controls for the newly entered row.
    probeTimer = setTimeout(function () { probeTimer = 0; position(container, msg, 12); }, 0);
  }, true);
  document.addEventListener("mouseout", function (event) {
    if (!row || !inHoverArea(event.target) || inHoverArea(event.relatedTarget)) return;
    scheduleHide();
  }, true);
  document.addEventListener("scroll", hide, true);
  window.addEventListener("resize", hide);
}());
