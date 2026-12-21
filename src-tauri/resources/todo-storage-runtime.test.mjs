import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./todo.js", import.meta.url), "utf8")
  .replace("  function showToast(text, action) {", "  function showToast(text, action) { root.testToast(text); return;")
  .replace("      storageCorrupt = false;\n      return applyState(snapshot);", "      storageCorrupt = false;\n      root.testApplied(snapshot); return snapshot;")
  .replace("  root.__whatrustTodoAlarm = function (payload) {", "  root.testRefresh = refresh; root.testCorrupt = () => storageCorrupt; return;\n  root.__whatrustTodoAlarm = function (payload) {");

test("corrupt to-do storage is reported once and a repaired store can reload", async () => {
  let corrupt = true, requests = 0, timers = 0;
  const toasts = [], applied = [];
  const document = { getElementById: () => null, querySelector: () => null };
  const root = {
    location: { origin: "https://web.whatsapp.com", pathname: "/" }, document,
    __WR_LANG: "en", testToast: text => toasts.push(text), testApplied: value => applied.push(value),
    __TAURI__: { core: { invoke: async command => {
      if (command !== "todo_list") return {};
      requests++;
      if (corrupt) throw new Error("todo_storage_corrupt");
      return { items: [{ id: "recovered" }] };
    } } },
  };
  root.window = root;
  runInNewContext(source, { window: root, document, setTimeout: fn => { if (fn === root.testRefresh) timers++; }, clearTimeout() {} });
  timers = 0;
  await root.testRefresh();
  await root.testRefresh();
  assert.equal(root.testCorrupt(), true);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /could not be read/i);
  assert.equal(timers, 0, "corrupt storage is not treated as a transient failure");
  corrupt = false;
  await root.testRefresh();
  assert.equal(root.testCorrupt(), false);
  assert.equal(applied[0].items[0].id, "recovered");
  corrupt = true;
  await root.testRefresh();
  assert.equal(toasts.length, 2, "a new failure after recovery is reported");
  assert.equal(requests, 4);
});
