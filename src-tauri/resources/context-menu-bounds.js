/* Keep WhatsApp's own right-click menu inside the webview. */
(function () {
  "use strict";
  if (!window.location || window.location.origin !== "https://web.whatsapp.com") return;

  var selector = "ul, [role='menu'], [role='listbox']";
  var active = null;
  var timer = 0;

  function candidates() {
    return Array.from(document.querySelectorAll(selector));
  }

  function visible(menu) {
    if (!menu || !menu.isConnected || !menu.getBoundingClientRect || !menu.getClientRects().length) return false;
    if (window.getComputedStyle(menu).visibility === "hidden") return false;
    if (menu.closest && menu.closest("[id^='__whatrust']")) return false;
    if (menu.querySelector && menu.querySelector("[data-id]")) return false;
    return !!(menu.querySelector && menu.querySelector("li, [role='menuitem'], [role='button'], [data-animate-dropdown-item], [tabindex]"));
  }

  // Only undo values that are still ours: WhatsApp can change inline styles
  // while a menu is open, and those newer values must survive dismissal.
  function restore() {
    if (!active) return;
    clearTimeout(timer);
    active.changes.forEach(function (change) {
      var style = change.element.style;
      if (style.getPropertyValue(change.name) !== change.written || style.getPropertyPriority(change.name) !== "") return;
      if (change.original) style.setProperty(change.name, change.original, change.priority);
      else style.removeProperty(change.name);
    });
    active = null;
  }

  function setStyle(element, name, value) {
    var style = element.style;
    var current = style.getPropertyValue(name);
    var priority = style.getPropertyPriority(name);
    if (current === value && !priority) return;
    var change = active.changes.find(function (entry) { return entry.element === element && entry.name === name; });
    if (!change) {
      change = { element: element, name: name };
      active.changes.push(change);
    }
    if (change.written === undefined || current !== change.written || priority) {
      change.original = current;
      change.priority = priority;
    }
    style.setProperty(name, value);
    change.written = style.getPropertyValue(name);
  }

  // Translating the list out of an overflow-hidden wrapper makes the list's
  // rectangle look correct while its contents remain clipped. Move a small
  // clipping popup wrapper along with the list, but never a chat/page pane.
  function clippingWrapper(menu) {
    var box = menu.getBoundingClientRect();
    var mover = menu;
    for (var parent = menu.parentElement; parent && parent !== document.body && parent !== document.documentElement; parent = parent.parentElement) {
      if (/^(app|main|side|pane-side)$/.test(parent.id || "")) break;
      if (parent.getAttribute && parent.getAttribute("data-id")) break;
      if (parent.querySelector && parent.querySelector("[data-id]")) break;
      var rect = parent.getBoundingClientRect();
      if (rect.width > box.width * 2.5 + 100 || rect.height > box.height * 2.5 + 100) break;
      var style = window.getComputedStyle(parent);
      if (/^(hidden|clip|auto|scroll)$/.test(style.overflowX) || /^(hidden|clip|auto|scroll)$/.test(style.overflowY)) mover = parent;
    }
    return mover;
  }

  function fit(menu) {
    var width = Math.max(1, window.innerWidth);
    var height = Math.max(1, window.innerHeight);
    var margin = Math.min(8, Math.floor((Math.min(width, height) - 1) / 2));
    if (!active.mover) {
      active.mover = clippingWrapper(menu);
      var computed = window.getComputedStyle(menu);
      var transform = window.getComputedStyle(active.mover).transform;
      active.baseTransform = transform === "none" ? "" : transform;
      active.lastTransform = active.mover.style.getPropertyValue("transform");
      active.maxWidth = parseFloat(computed.maxWidth) || Infinity;
      active.maxHeight = parseFloat(computed.maxHeight) || Infinity;
      active.dx = 0;
      active.dy = 0;
    }
    var mover = active.mover;
    if (mover.style.getPropertyValue("transform") !== active.lastTransform) {
      // WhatsApp may update the menu position after its opening animation.
      var currentTransform = window.getComputedStyle(mover).transform;
      active.baseTransform = currentTransform === "none" ? "" : currentTransform;
      active.dx = 0;
      active.dy = 0;
      active.lastTransform = mover.style.getPropertyValue("transform");
    }
    setStyle(menu, "box-sizing", "border-box");
    setStyle(menu, "max-width", Math.min(active.maxWidth, width - margin * 2) + "px");
    setStyle(menu, "max-height", Math.min(active.maxHeight, height - margin * 2) + "px");
    setStyle(menu, "overflow-x", "auto");
    setStyle(menu, "overflow-y", "auto");
    var rect = menu.getBoundingClientRect();
    // A stylesheet minimum can otherwise override the new maximum size.
    if (rect.width > width - margin * 2) setStyle(menu, "min-width", "0px");
    if (rect.height > height - margin * 2) setStyle(menu, "min-height", "0px");
    rect = menu.getBoundingClientRect();
    var dx = rect.left < margin ? margin - rect.left : rect.right > width - margin ? width - margin - rect.right : 0;
    var dy = rect.top < margin ? margin - rect.top : rect.bottom > height - margin ? height - margin - rect.bottom : 0;
    if (dx || dy) {
      active.dx += dx;
      active.dy += dy;
      setStyle(mover, "transform", "translate(" + active.dx + "px, " + active.dy + "px) " + active.baseTransform);
      active.lastTransform = mover.style.getPropertyValue("transform");
    }
  }

  function findMenu(state) {
    var best = null;
    var distance = 300;
    candidates().forEach(function (menu) {
      if (state.previous.indexOf(menu) !== -1 || !visible(menu)) return;
      var rect = menu.getBoundingClientRect();
      if (rect.width < 60 || rect.height < 14) return;
      var dx = state.x < rect.left ? rect.left - state.x : state.x > rect.right ? state.x - rect.right : 0;
      var dy = state.y < rect.top ? rect.top - state.y : state.y > rect.bottom ? state.y - rect.bottom : 0;
      if (dx + dy < distance) { best = menu; distance = dx + dy; }
    });
    return best;
  }

  function tick() {
    if (!active) return;
    if (!active.menu) {
      active.menu = findMenu(active);
      if (!active.menu && Date.now() - active.started > 1800) { restore(); return; }
    } else if (!visible(active.menu)) {
      restore();
      return;
    }
    if (active.menu) fit(active.menu);
    timer = setTimeout(tick, 100);
  }

  document.addEventListener("contextmenu", function (event) {
    var priorMenu = active && active.menu;
    restore();
    active = { x: event.clientX, y: event.clientY, started: Date.now(), previous: candidates().filter(function (menu) { return menu !== priorMenu && visible(menu); }), menu: null, changes: [] };
    timer = setTimeout(tick, 0);
  }, true);
  document.addEventListener("pointerdown", function (event) {
    if (active && active.menu && event.button !== 2 && !active.menu.contains(event.target)) restore();
  }, true);
  document.addEventListener("keydown", function (event) { if (event.key === "Escape") restore(); }, true);
  window.addEventListener("resize", function () { if (active && active.menu && visible(active.menu)) fit(active.menu); });
})();
