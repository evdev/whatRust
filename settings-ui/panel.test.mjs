import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

function harness(platform = 'Win32') {
  const elements = new Map(), listeners = new Map(), calls = [];
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { id, hidden: false, open: false, addEventListener(type, fn) { this[type] = fn; }, closest() { return null; }, querySelector() { return null; }, querySelectorAll() { return this.buttons || []; }, contains(node) { return node === this || (this.buttons || []).includes(node); } });
    return elements.get(id);
  };
  const prefs = element('prefs');
  const mac = element('mac-permissions');
  mac.buttons = ['notifications', 'focus', 'camera', 'microphone', 'automation', 'audio'].map((pane) => ({ dataset: { pane }, closest() { return null; } }));
  const doc = { hidden: true, getElementById: element, querySelector: () => prefs, querySelectorAll: () => [], addEventListener() {} };
  const ctx = { document: doc, navigator: { platform }, location: { hash: '' }, history: {}, setInterval: () => 1, clearInterval() {}, refreshMediaCleanupStatus() {}, cleanupChanged: () => true,
    Dlg: { confirm: async () => { calls.push('confirm'); return false; } },
    __TAURI__: { core: { invoke: async (cmd, args) => calls.push(args ? [cmd, args] : cmd) } },
    addEventListener(type, fn) { listeners.set(type, fn); } };
  ctx.window = ctx;
  vm.runInNewContext(readFileSync(new URL('./panel.js', import.meta.url), 'utf8'), ctx);
  return { prefs, listeners, calls, back: element('back-to-chat'), windows: element('windows-notifications'), mac };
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
test('Windows keeps the notification settings button and hides the Mac menu', () => {
  const h = harness('Win32');
  assert.equal(h.windows.hidden, false);
  assert.equal(h.mac.hidden, true);
});
test('Mac opens an allowlisted System Settings pane', async () => {
  const h = harness('MacIntel');
  assert.equal(h.windows.hidden, true);
  assert.equal(h.mac.hidden, false);
  h.mac.open = true;
  await h.mac.buttons.find((button) => button.dataset.pane === 'camera').onclick();
  assert.equal(h.mac.open, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], 'open_notification_settings');
  assert.equal(h.calls[0][1].pane, 'camera');
});
