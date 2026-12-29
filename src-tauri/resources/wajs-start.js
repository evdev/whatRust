/* Decides when WA-JS (wppconnect-wa.js) runs, and makes sure it does.
 *
 * WA-JS at document start breaks WhatsApp's login page (the QR never paints),
 * so it has to wait for the chat list. Everything that reads WhatsApp's data
 * needs it: the news reader, voice notes, scheduling. The wait used to be one
 * chain of timers. The page can lose a queued timer while it loads, and an
 * error in the bundle ended the chain as well. The account then looked signed
 * in for hours with none of those features, and a chat read as news opened as
 * an ordinary chat. So: a repeating check, more tries after an error, and
 * sync-status.js asks again from its own check (__wrWajsCheck).
 *
 * window.rs passes the bundle in as a function, so it is not evaluated before
 * it is needed.
 */
window.__wrWajsStart = function (load, loaded) {
  "use strict";
  var MOST_TRIES = 6;
  var began = Date.now(), tries = 0, nextTry = 0, done = false, timer = 0;
  function log(message) {
    try { window.__TAURI__.core.invoke("dlog", { msg: "wajs: " + message }).catch(function () {}); } catch (e) {}
  }
  // The chat list, or the side panel that holds it. Neither exists on the login page.
  function chatsShown() {
    if (document.getElementById("pane-side")) return "list";
    if (!document.getElementById("side")) return "";
    return document.querySelector("[data-testid='qrcode'], [data-testid='link-device-qrcode'], [data-testid='qr-code']") ? "" : "panel";
  }
  function check(by) {
    if (done || Date.now() < nextTry) return;
    var shown = chatsShown();
    if (!shown) return;
    tries++;
    // Doubles from 2 seconds, so a bundle that always fails is not run all day.
    nextTry = Date.now() + 1000 * Math.pow(2, tries);
    try {
      load();
      if (!window.WPP || !window.WPP.conn) throw new Error("missing");
    } catch (error) {
      // The kind of error only: its text could hold something from the page.
      log("start failed, try " + tries + ", " + String(error && error.name || "error").replace(/[^\w]/g, "").slice(0, 40));
      if (tries >= MOST_TRIES) stop();
      return;
    }
    stop();
    var waited = Math.round((Date.now() - began) / 1000);
    if (tries > 1 || by !== "timer" || shown !== "list" || waited > 60) log("started by " + by + " after " + waited + "s, try " + tries + ", " + shown);
    loaded();
  }
  function stop() {
    done = true;
    clearInterval(timer);
  }
  window.__wrWajsCheck = function () { check("sync"); };
  timer = setInterval(function () { check("timer"); }, 500);
  check("timer");
};
