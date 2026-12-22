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

  // WhatsApp's bootstrap can create its worker without receiving worker_started.
  // Retry once per tab session while the zero-progress splash is still visible.
  if (window.location?.origin !== "https://web.whatsapp.com") return;
  function checkStalledStartup() {
    try {
      if (bootstrapReady || document.querySelector("#pane-side") ||
          window.sessionStorage.getItem("whatrust.startupRetry")) return;
      var progress = document.querySelector('progress, [role="progressbar"]');
      var value = progress && (progress.getAttribute("value") ?? progress.getAttribute("aria-valuenow"));
      if (!document.hidden && !window.__whatrustLocked && navigator.onLine && progress &&
          progress.getClientRects().length && value === "0" &&
          typeof window.__whatrustRecoverConnection === "function") {
        window.sessionStorage.setItem("whatrust.startupRetry", "1");
        var tauri = window.__TAURI__;
        if (tauri && tauri.core) tauri.core.invoke("dlog", { msg: "startup: retrying stalled zero-progress page" }).catch(function () {});
        window.__whatrustRecoverConnection();
        return;
      }
    } catch (e) { /* Leave WhatsApp's own loading state alone. */ }
    window.setTimeout(checkStalledStartup, 5_000);
  }

  // Nothing else logs a page that never reaches its chat list. Say which
  // screen it stopped on, without any of its text.
  function noteMissingChats() {
    try {
      if (document.querySelector("#pane-side")) return;
      var progress = document.querySelector('progress, [role="progressbar"]');
      var value = progress && (progress.getAttribute("value") ?? progress.getAttribute("aria-valuenow"));
      var tauri = window.__TAURI__;
      if (tauri && tauri.core) tauri.core.invoke("dlog", { msg: "startup: no chat list after 45s" +
        " worker=" + (bootstrapReady ? "started" : "waiting") +
        " progress=" + (!progress ? "none" : value == null ? "unknown" : Number(value)) +
        " login=" + (document.querySelector("[data-ref] canvas") ? "yes" : "no") +
        " dialog=" + (document.querySelector('[role="dialog"]') ? "yes" : "no") +
        " locked=" + (window.__whatrustLocked ? "yes" : "no") +
        " visibility=" + (document.hidden ? "hidden" : "visible") }).catch(function () {});
    } catch (e) { /* Diagnostics only. */ }
  }
  window.setTimeout(noteMissingChats, 45_000);
  window.setTimeout(checkStalledStartup, 60_000);
})();
