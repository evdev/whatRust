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

// A page on its loading screen, with a clock that runs the checks.
function startup({ opened = true, session = {} } = {}) {
  let now = 1_000_000, next, reloads = 0;
  const local = opened ? { 'whatrust.chatsOpened': '1' } : {}, lines = [];
  const store = data => ({ getItem: key => data[key] ?? null,
    setItem: (key, value) => { data[key] = value; }, removeItem: key => { delete data[key]; } });
  const page = { progress: '40', text: 'Loading', chats: false, user: false, button: false };
  const doc = { hidden: false, querySelector(selector) {
    if (selector === '#pane-side') return page.chats ? {} : null;
    if (selector === '#app') return { textContent: page.text };
    if (selector.startsWith('#app progress')) return page.progress == null ? null :
      { getAttribute: name => name === 'value' ? page.progress : null };
    if (selector.startsWith('#app button')) return page.button ? {} : null;
    return page.user ? {} : null;
  } };
  const navigator = { onLine: true };
  const win = { location: { origin: 'https://web.whatsapp.com' }, setTimeout(fn, delay) { assert.equal(delay, 5000); next = fn; },
    sessionStorage: store(session), localStorage: store(local), __whatrustRecoverConnection: () => reloads++,
    __TAURI__: { core: { invoke: (name, args) => { lines.push(args.msg); return Promise.resolve(); } } } };
  boot(win, { document: doc, navigator, Date: { now: () => now } });
  return { page, doc, win, navigator, session, local, lines, reloads: () => reloads, stopped: () => !next,
    sleep: ms => { now += ms; },
    run(seconds) { for (let i = 0; i < seconds; i += 5) { now += 5000; const fn = next; next = null; fn?.(); } } };
}
const bootstrapUrl = 'https://web.whatsapp.com/static_resources/webworker_v1/init_script/';

test('reloads an account whose loading screen stops, whatever the worker or progress says', () => {
  for (const progress of ['0', '40', null]) for (const started of [false, true]) {
    const t = startup();
    t.page.progress = progress;
    const worker = new t.win.Worker(bootstrapUrl, { type: 'module' });
    if (started) worker.listeners.message({ data: { type: 'worker_setup', message: 'worker_started' } });
    t.run(30); assert.equal(t.reloads(), 0);
    t.run(10); assert.equal(t.reloads(), 1);
    assert.equal(t.lines.at(-1), `startup: reloading a stalled page worker=${started ? 'started' : 'waiting'} ` +
      `progress=${progress ?? 'none'} api=absent visibility=visible`);
  }
});

test('waits longer before the second reload, then gives up and says so once', () => {
  const session = {};
  const first = startup({ session }); first.run(40); assert.equal(first.reloads(), 1);
  const second = startup({ session }); second.run(55); assert.equal(second.reloads(), 0);
  second.run(15); assert.equal(second.reloads(), 1);
  const third = startup({ session }); third.run(600); assert.equal(third.reloads(), 0);
  assert.equal(third.lines.filter(line => line.startsWith('startup: still stalled after 2 reloads')).length, 1);
});

test('a load that reaches the chats stops the check and allows later recovery', () => {
  const t = startup({ opened: false, session: { 'whatrust.startupRetry': '2' } });
  t.page.chats = true; t.run(5);
  assert.ok(t.stopped());
  assert.equal(t.session['whatrust.startupRetry'], undefined);
  assert.equal(t.local['whatrust.chatsOpened'], '1');
});

test('does not reload while the loading screen is still changing', () => {
  const t = startup();
  for (let i = 0; i < 20; i++) { t.page.progress = String(i); t.run(20); }
  for (let i = 0; i < 20; i++) { t.page.text = `Downloading ${i}`; t.run(20); }
  assert.equal(t.reloads(), 0);
});

test('gives a newly linked account three minutes on one screen', () => {
  const t = startup({ opened: false });
  t.run(175); assert.equal(t.reloads(), 0);
  t.run(15); assert.equal(t.reloads(), 1);
});

test('leaves login, choice, hidden, locked and offline pages alone', () => {
  const cases = [
    t => { t.page.user = true; }, t => { t.page.progress = null; t.page.button = true; },
    t => { t.doc.hidden = true; }, t => { t.win.__whatrustLocked = true; }, t => { t.navigator.onLine = false; },
  ];
  for (const block of cases) { const t = startup(); block(t); t.run(600); assert.equal(t.reloads(), 0); }
  const t = startup(); t.doc.hidden = true; t.run(600);
  t.doc.hidden = false; t.run(30); assert.equal(t.reloads(), 0);
  t.run(10); assert.equal(t.reloads(), 1);
});

test('starts counting again after the computer slept', () => {
  const t = startup(); t.run(25); t.sleep(3_600_000);
  t.run(30); assert.equal(t.reloads(), 0);
  t.run(10); assert.equal(t.reloads(), 1);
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
