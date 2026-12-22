// whatRust: WhatsApp's backend socket runs in a dedicated worker. On Safari
// 15 and newer (this app's WKWebView reports Version/27) WhatsApp treats the
// browser as module-worker capable and loads its bootstrap with
// {type:"module"}. That bootstrap calls importScripts, which a module worker
// rejects ("importScripts cannot be used if worker type is module"), so the
// worker never posts "worker_started". The page then stays on the startup
// splash with the socket left UNLAUNCHED.
//
// Only the bootstrap URL is rewritten. Other module workers are unchanged,
// and WhatsApp's module loader is left alone.
(function () {
  "use strict";
  if (window.__wrClassicWorker) return;
  var current = window.Worker;
  var bootstrapReady = false;
  var watchedWorkers = new WeakSet();
  function workerUrl(url) {
    try {
      if (typeof url === "string") return url;
      return (url && url.href) || "";
    } catch (e) {
      return "";
    }
  }
  function isBootstrap(url) {
    return /webworker|init_script/i.test(workerUrl(url));
  }
  function note() {
    if (window.__wrClassicWorkerLogged) return;
    window.__wrClassicWorkerLogged = true;
    try {
      var tauri = window.__TAURI__;
      if (tauri && tauri.core && typeof tauri.core.invoke === "function") {
        tauri.core.invoke("dlog", { msg: "worker: WhatsApp bootstrap forced to a classic worker" }).catch(function () {});
      }
    } catch (e) {}
  }
  function install(Orig) {
    if (typeof Orig !== "function" || Orig.__wrWrapped) return Orig;
    function ClassicWorker(url, opts) {
      var bootstrap = isBootstrap(url);
      var next = opts;
      if (opts && opts.type === "module" && bootstrap) {
        next = {};
        for (var k in opts) {
          if (Object.prototype.hasOwnProperty.call(opts, k)) next[k] = opts[k];
        }
        next.type = "classic";
        note();
      }
      var worker = new Orig(url, next);
      if (bootstrap && !watchedWorkers.has(worker) && typeof worker.addEventListener === "function") {
        watchedWorkers.add(worker);
        worker.addEventListener("message", function (event) {
          if (event.data?.type === "worker_setup" && event.data.message === "worker_started") bootstrapReady = true;
        });
      }
      if (bootstrap && typeof window.__wrWatchSyncWorker === "function") {
        try { window.__wrWatchSyncWorker(worker); } catch (e) {}
      }
      return worker;
    }
    ClassicWorker.prototype = Orig.prototype;
    ClassicWorker.__wrWrapped = true;
    try { Object.setPrototypeOf(ClassicWorker, Orig); } catch (e) {}
    return ClassicWorker;
  }
  try {
    Object.defineProperty(window, "Worker", {
      configurable: true,
      enumerable: true,
      get: function () { return current; },
      set: function (v) { current = install(v); },
    });
    if (current) current = install(current);
    window.__wrClassicWorker = true;
  } catch (e) { /* leave the native constructor alone */ }

  // WhatsApp's first load sometimes stops before the chat list appears, with or
  // without its worker running. Closing and reopening the account fixes it, so
  // reload once the visible loading screen has stopped changing.
  if (window.location?.origin !== "https://web.whatsapp.com") return;
  var CHECK_MS = 5_000;
  // An account that has shown its chats before opens in seconds. A newly linked
  // one may sit on the same percentage while its history downloads.
  var KNOWN_STALL_MS = 30_000, NEW_STALL_MS = 180_000, MAX_RETRIES = 2;
  var RETRY_KEY = "whatrust.startupRetry", OPENED_KEY = "whatrust.chatsOpened";
  var lastCheck = 0, screen = null, screenSince = 0, gaveUp = false;

  function read(store, key) {
    try { return window[store].getItem(key); } catch (e) { return null; }
  }
  function write(store, key, value) {
    try {
      if (value === null) window[store].removeItem(key);
      else window[store].setItem(key, value);
      return true;
    } catch (e) { return false; }
  }
  function log(msg) {
    try {
      var tauri = window.__TAURI__;
      if (tauri && tauri.core) tauri.core.invoke("dlog", { msg: msg }).catch(function () {});
    } catch (e) {}
  }
  function startupProgress() {
    var bar = document.querySelector('#app progress, #app [role="progressbar"]');
    if (!bar) return "none";
    var value = bar.getAttribute("value") ?? bar.getAttribute("aria-valuenow");
    return value == null || !Number.isFinite(Number(value)) ? "unknown" : String(Number(value));
  }
  // A screen that waits for the user is not a stalled one.
  function needsUser(progress) {
    return !!document.querySelector('#app canvas, #app [data-ref], #app input, #app select, [role="dialog"]') ||
      (progress === "none" && !!document.querySelector('#app button, #app [role="button"]'));
  }
  function describe(progress) {
    // Fixed words and numbers only, never the text on the screen.
    return "worker=" + (bootstrapReady ? "started" : "waiting") + " progress=" + progress +
      " api=" + (window.WPP ? "present" : "absent") +
      " visibility=" + (document.hidden ? "hidden" : "visible");
  }
  function checkStartup() {
    try {
      if (document.querySelector("#pane-side")) {
        write("sessionStorage", RETRY_KEY, null);
        write("localStorage", OPENED_KEY, "1");
        return;
      }
      var now = Date.now(), progress = startupProgress();
      // After sleep or a long pause the page needs time to move again.
      var paused = now - lastCheck > CHECK_MS * 3;
      lastCheck = now;
      if (paused || document.hidden || window.__whatrustLocked || !navigator.onLine || needsUser(progress)) {
        screen = null;
      } else {
        var app = document.querySelector("#app");
        var current = progress + "|" + String((app && app.textContent) || "");
        if (current !== screen) {
          screen = current;
          screenSince = now;
        }
        var limit = read("localStorage", OPENED_KEY) ? KNOWN_STALL_MS : NEW_STALL_MS;
        var retries = Number(read("sessionStorage", RETRY_KEY)) || 0;
        if (!gaveUp && now - screenSince >= limit * (retries + 1)) {
          if (retries >= MAX_RETRIES) {
            gaveUp = true;
            log("startup: still stalled after " + retries + " reloads " + describe(progress));
          } else if (typeof window.__whatrustRecoverConnection === "function" &&
              write("sessionStorage", RETRY_KEY, String(retries + 1))) {
            log("startup: reloading a stalled page " + describe(progress));
            screen = null;
            window.__whatrustRecoverConnection();
          }
        }
      }
    } catch (e) { /* Leave WhatsApp's own loading state alone. */ }
    window.setTimeout(checkStartup, CHECK_MS);
  }
  window.setTimeout(checkStartup, CHECK_MS);
})();
