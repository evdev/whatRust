import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

function harness() {
  const elements = new Map(), listeners = new Map(), calls = [];
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { id, addEventListener(type, fn) { this[type] = fn; }, closest() { return null; } });
    return elements.get(id);
  };
  const prefs = element('prefs');
  const doc = { hidden: true, getElementById: element, querySelector: () => prefs, querySelectorAll: () => [], addEventListener() {} };
  const ctx = { document: doc, navigator: { platform: 'Win32' }, location: { hash: '' }, history: {}, setInterval: () => 1, clearInterval() {}, refreshMediaCleanupStatus() {}, cleanupChanged: () => true,
    Dlg: { confirm: async () => { calls.push('confirm'); return false; } },
    __TAURI__: { core: { invoke: async (cmd) => calls.push(cmd) } },
    addEventListener(type, fn) { listeners.set(type, fn); } };
  ctx.window = ctx;
  vm.runInNewContext(readFileSync(new URL('./panel.js', import.meta.url), 'utf8'), ctx);
  return { prefs, listeners, calls, back: element('back-to-chat') };
}
test('successful settings save clears only general dirty state', async () => {
  const h = harness();
  h.prefs.input({ target: { id: 'theme', closest: () => null } });
  await h.back.onclick(); assert.deepEqual(h.calls, ['confirm']);
  h.listeners.get('whatrust:settings-saved')();
  await h.back.onclick(); assert.deepEqual(h.calls, ['confirm', 'close_app_panel']);
});
test('saving general settings does not discard attention edits', async () => {
  const h = harness();
  h.prefs.input({ target: { id: 'x', closest: (s) => s === '#sec-attention' || s === '#attention-settings form' } });
  h.listeners.get('whatrust:settings-saved')();
  await h.back.onclick(); assert.deepEqual(h.calls, ['confirm']);
  h.listeners.get('whatrust-attention-settings-saved')();
  await h.back.onclick(); assert.deepEqual(h.calls, ['confirm', 'close_app_panel']);
});
test('saving general settings does not discard cleanup edits', async () => {
  const h = harness();
  h.prefs.input({ target: { id: 'x', closest: (s) => s === '#media-cleanup-form' } });
  h.listeners.get('whatrust:settings-saved')();
  await h.back.onclick(); assert.deepEqual(h.calls, ['confirm']);
  h.listeners.get('whatrust-media-cleanup-saved')();
  await h.back.onclick(); assert.deepEqual(h.calls, ['confirm', 'close_app_panel']);
});
