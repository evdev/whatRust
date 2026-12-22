/* One page-wide MutationObserver shared by the injected scripts.
 *
 * Every feature needs to know when WhatsApp redraws, and each used to install
 * its own document-wide observer. `__wrPageObserver` has the MutationObserver
 * interface, but all instances share one native observer and can say which
 * changes they never care about:
 *
 *   wrIgnore: ["composer", "chats", "messages"]
 *     Skip changes inside the message composer, the chat list, or a message.
 *     Replacing one of those regions changes its parent, so that is still
 *     delivered.
 *   wrVisible: true
 *     For work that only draws. Nothing is delivered while the page is hidden;
 *     one catch-up record for the whole document follows when it is shown. It
 *     has `wrCatchUp` set, since it stands for changes of any kind.
 *     Never use it for anything that feeds notifications or replies.
 *
 * Scripts fall back to MutationObserver when this file is absent, and it
 * ignores both options.
 */
(function () {
  "use strict";
  var root = window;
  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;
  var Native = root.MutationObserver;
  if (root.__wrPageObserver || typeof Native !== "function") return;
  var doc = root.document;
  var REGIONS = {
    composer: "#main footer, #main [data-testid='conversation-compose-box']",
    // Group info lists its members in another #pane-side, outside #side.
    chats: "#side #pane-side",
    messages: "#main [data-id]",
  };
  var subscribers = [];
  var shared = null;
  var flushing = false;

  function elementOf(node) {
    return node && node.nodeType !== 1 ? node.parentElement : node;
  }

  // Shared by all subscribers of one batch, so a region is looked up once.
  function regionTest() {
    var found = new Map();
    return function (node, name) {
      var element = elementOf(node);
      if (!element || !element.closest) return false;
      var known = found.get(element);
      if (!known) found.set(element, (known = {}));
      if (!(name in known)) {
        var region = element.closest(REGIONS[name]);
        // Children of a message's own node are part of the message, while the
        // composer and list roots may gain controls other scripts look for.
        known[name] = !!region && (name === "messages" || region !== element);
      }
      return known[name];
    };
  }

  function wants(options, record, inRegion) {
    if (record.type === "childList") {
      if (!options.childList) return false;
    } else if (record.type === "characterData") {
      if (!options.characterData) return false;
    } else {
      if (!options.attributes) return false;
      if (options.attributeFilter && options.attributeFilter.indexOf(record.attributeName) === -1) return false;
      // A message row can be recycled for another message.
      if (record.attributeName === "data-id") return true;
    }
    var ignored = options.wrIgnore || [];
    for (var i = 0; i < ignored.length; i++) if (inRegion(record.target, ignored[i])) return false;
    return true;
  }

  function distribute(records) {
    if (!records.length) return;
    var inRegion = regionTest();
    subscribers.forEach(function (item) {
      if (item.options.wrVisible && doc.hidden) {
        item.missed = true;
        return;
      }
      for (var i = 0; i < records.length; i++) {
        if (wants(item.options, records[i], inRegion)) item.queue.push(records[i]);
      }
    });
  }

  function flush() {
    subscribers.slice().forEach(function (item) {
      if (!item.queue.length) return;
      var records = item.queue;
      item.queue = [];
      try { item.callback.call(item.observer, records, item.observer); }
      catch (error) { setTimeout(function () { throw error; }, 0); }
    });
  }

  function flushSoon() {
    if (flushing) return;
    flushing = true;
    Promise.resolve().then(function () { flushing = false; flush(); });
  }

  function watch() {
    if (shared) {
      distribute(shared.takeRecords());
      flushSoon();
      shared.disconnect();
    } else {
      shared = new Native(function (records) { distribute(records); flush(); });
    }
    if (!subscribers.length) return;
    var attributes = [];
    var options = { subtree: true, childList: true };
    var everyAttribute = false;
    subscribers.forEach(function (item) {
      if (item.options.characterData) options.characterData = true;
      if (!item.options.attributes) return;
      options.attributes = true;
      if (!item.options.attributeFilter) everyAttribute = true;
      else attributes = attributes.concat(item.options.attributeFilter);
    });
    if (options.attributes && !everyAttribute) options.attributeFilter = Array.from(new Set(attributes));
    // The document exists before <html> does, so a script running at document
    // start can subscribe at once.
    shared.observe(doc, options);
  }

  function PageObserver(callback) {
    this._item = { callback: callback, observer: this, options: null, queue: [], missed: false };
  }
  PageObserver.prototype.observe = function (_node, options) {
    this._item.options = options || {};
    if (subscribers.indexOf(this._item) === -1) subscribers.push(this._item);
    watch();
  };
  PageObserver.prototype.disconnect = function () {
    var at = subscribers.indexOf(this._item);
    if (at === -1) return;
    subscribers.splice(at, 1);
    this._item.queue = [];
    this._item.missed = false;
    watch();
  };
  PageObserver.prototype.takeRecords = function () {
    if (shared) distribute(shared.takeRecords());
    var records = this._item.queue;
    this._item.queue = [];
    if (subscribers.some(function (item) { return item.queue.length; })) flushSoon();
    return records;
  };

  doc.addEventListener("visibilitychange", function () {
    if (doc.hidden) return;
    subscribers.forEach(function (item) {
      if (!item.missed) return;
      item.missed = false;
      item.queue.push({ type: "childList", wrCatchUp: true, target: doc.documentElement, addedNodes: [], removedNodes: [], attributeName: null });
    });
    flush();
  });

  root.__wrPageObserver = PageObserver;
})();
