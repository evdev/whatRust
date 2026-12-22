// Run with: node --test src-tauri/resources/classic-worker.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const source = readFileSync(new URL('./classic-worker.js', import.meta.url), 'utf8');

function boot(win, globals = {}) {
  function NativeWorker(url, opts) {
    this.url = url;
    this.opts = opts;
    this.listeners = {};
  }
  NativeWorker.prototype.addEventListener = function (type, listener) { this.listeners[type] = listener; };
  win.Worker = NativeWorker;
  runInNewContext(source, { window: win, ...globals });
}

test('the WhatsApp worker bootstrap is opened as a classic worker', () => {
  const win = {};
  boot(win);
  const url = 'https://web.whatsapp.com/static_resources/webworker_v1/init_script/?__spin_r=1';
  const worker = new win.Worker(url, { type: 'module', name: 'WAWebBackendWorker' });
  assert.equal(worker.opts.type, 'classic');
  assert.equal(worker.opts.name, 'WAWebBackendWorker');
  assert.equal(worker.url, url);
});

test('retries a visible zero-progress splash once when no bootstrap worker started', () => {
  let check, retries = 0, stored = false, progressValue = '0';
  const progress = { getClientRects: () => [1], getAttribute: name => name === 'value' ? progressValue : null };
  const doc = { hidden: false, querySelector: selector => selector === '#pane-side' ? null : progress };
  const win = {
    location: { origin: 'https://web.whatsapp.com' },
    setTimeout(fn, delay) { if (delay === 45000) return; assert.ok(delay === 60000 || delay === 5000); check = fn; },
    sessionStorage: { getItem: () => stored, setItem: () => { stored = true; } },
    __whatrustRecoverConnection: () => retries++,
  };
  boot(win, { document: doc, navigator: { onLine: true } });
  progressValue = '1'; check(); assert.equal(retries, 0);
  progressValue = '0'; check(); assert.equal(retries, 1);
  check(); assert.equal(retries, 1);
});

test('retries when WhatsApp creates a worker but never receives worker_started', () => {
  let check, retries = 0;
  const win = {
    location: { origin: 'https://web.whatsapp.com' },
    setTimeout(fn) { check = fn; },
    sessionStorage: { getItem: () => null, setItem() {} },
    __whatrustRecoverConnection: () => retries++,
  };
  const doc = { hidden: false, querySelector: selector => selector === '#pane-side' ? null : ({ getClientRects: () => [1], getAttribute: () => '0' }) };
  boot(win, { document: doc, navigator: { onLine: true } });
  const worker = new win.Worker('https://web.whatsapp.com/static_resources/webworker_v1/init_script/', { type: 'classic' });
  check();
  assert.equal(retries, 1);
  worker.listeners.message({ data: { type: 'worker_setup', message: 'worker_started' } });
  check();
  assert.equal(retries, 1);
});

test('does not retry after the backend reports worker_started', () => {
  let check, retries = 0;
  const win = { location: { origin: 'https://web.whatsapp.com' }, setTimeout(fn) { check = fn; },
    sessionStorage: { getItem: () => null, setItem() {} }, __whatrustRecoverConnection: () => retries++ };
  const doc = { hidden: false, querySelector: selector => selector === '#pane-side' ? null : ({ getClientRects: () => [1], getAttribute: () => '0' }) };
  boot(win, { document: doc, navigator: { onLine: true } });
  const worker = new win.Worker('https://web.whatsapp.com/static_resources/webworker_v1/init_script/', { type: 'module' });
  worker.listeners.message({ data: { type: 'worker_setup', message: 'worker_started' } });
  check();
  assert.equal(retries, 0);
});

test('waits until the stalled account becomes visible and ignores unrelated worker messages', () => {
  let check, retries = 0;
  const win = { location: { origin: 'https://web.whatsapp.com' }, setTimeout(fn) { check = fn; },
    sessionStorage: { getItem: () => null, setItem() {} }, __whatrustRecoverConnection: () => retries++ };
  const doc = { hidden: true, querySelector: selector => selector === '#pane-side' ? null : ({ getClientRects: () => [1], getAttribute: () => '0' }) };
  boot(win, { document: doc, navigator: { onLine: true } });
  const worker = new win.Worker('https://web.whatsapp.com/static_resources/webworker_v1/init_script/', { type: 'module' });
  worker.listeners.message({ data: { type: 'other', message: 'worker_started' } });
  check();
  assert.equal(retries, 0);
  doc.hidden = false;
  check();
  assert.equal(retries, 1);
});

test('other module workers are left alone', () => {
  const win = {};
  boot(win);
  const worker = new win.Worker('https://example.com/real-module.js', { type: 'module' });
  assert.equal(worker.opts.type, 'module');
  const plain = new win.Worker('https://example.com/classic.js');
  assert.equal(plain.opts, undefined);
});

test('a classic bootstrap worker is not rewritten', () => {
  const win = {};
  boot(win);
  const url = 'https://web.whatsapp.com/static_resources/webworker_v1/init_script/?__spin_r=1';
  const worker = new win.Worker(url, { type: 'classic', name: 'WAWebBackendWorker' });
  assert.equal(worker.opts.type, 'classic');
});

test('logs which screen a page stopped on when its chat list never appears', () => {
  const lines = [];
  let note, chats = false;
  const progress = { getAttribute: name => name === 'value' ? '40' : null };
  const doc = { hidden: false, querySelector: selector =>
    selector === '#pane-side' ? (chats ? {} : null) : selector.startsWith('progress') ? progress : null };
  const win = { location: { origin: 'https://web.whatsapp.com' },
    setTimeout(fn, delay) { if (delay === 45000) note = fn; },
    __TAURI__: { core: { invoke: (name, args) => { lines.push([name, args.msg]); return Promise.resolve(); } } } };
  boot(win, { document: doc });
  chats = true; note();
  assert.equal(lines.length, 0);
  chats = false; note();
  assert.deepEqual(lines, [['dlog',
    'startup: no chat list after 45s worker=waiting progress=40 login=no dialog=no locked=no visibility=visible']]);
});
