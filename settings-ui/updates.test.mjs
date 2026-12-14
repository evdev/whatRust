import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    hidden: false, textContent: "", disabled: false, listeners: {},
    addEventListener(name, fn) { this.listeners[name] = fn; },
    removeAttribute() {},
  });
  return elements.get(id);
}
const windowEvents = {};
const commands = [];
let statusListener;
const status = {
  current: "1.2.3", state: "current", newer: false, sameVersion: true,
  latest: { version: "1.2.3", notes: "" }, lastCheck: 0,
  method: { id: "windows-nsis", label: "NSIS", canInstall: true, assetAvailable: true },
};
const context = {
  document: { getElementById: element },
  window: {
    __TAURI__: {
      core: { invoke: async (cmd) => { commands.push(cmd); return status; } },
      event: { listen: async (_name, fn) => { statusListener = fn; } },
    },
    addEventListener: (name, fn) => { windowEvents[name] = fn; },
  },
  I18n: { locale: () => "en" }, t: (s) => s,
  ReleaseNotes: { render() {} }, setTimeout() {},
};
vm.runInNewContext(readFileSync(new URL("./updates.js", import.meta.url), "utf8"), context);
windowEvents.DOMContentLoaded();
await Promise.resolve();
await Promise.resolve();
assert.equal(element("upd_reinstall").hidden, false, "matching release offers reinstall");
element("upd_reinstall").listeners.click();
assert.equal(commands.at(-1), "reinstall_update", "button requests an explicit reinstall");

const render = (overrides) => statusListener({ payload: { ...status, ...overrides } });
render({ state: "available", newer: true, sameVersion: false });
assert.equal(element("upd_reinstall").hidden, true, "newer releases use the normal update action");
assert.equal(element("upd_install").hidden, false);
render({ sameVersion: false });
assert.equal(element("upd_reinstall").hidden, true, "older releases cannot be reinstalled");
render({ method: { ...status.method, assetAvailable: false } });
assert.equal(element("upd_reinstall").hidden, true, "a missing asset cannot be reinstalled");
render({ method: { ...status.method, id: "windows-msi" } });
assert.equal(element("upd_reinstall").hidden, true, "MSI requires manual reinstall");
render({ state: "downloading" });
assert.equal(element("upd_reinstall").hidden, true, "reinstall is unavailable during a download");
render({ state: "available", newer: true, sameVersion: false, method: { ...status.method, id: "macos", opensDiskImage: false } });
assert.match(element("auto_update_install_subtitle").textContent, /Restart and install/);
assert.match(element("upd_message").textContent, /restart after installing/);
render({ state: "staged", method: { ...status.method, id: "macos", opensDiskImage: false } });
assert.equal(element("upd_apply").hidden, false);
assert.match(element("upd_message").textContent, /close and open again/);
console.log("update settings tests passed");
