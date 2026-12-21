import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('./browser-media.jxa', import.meta.url), 'utf8');

function media(src, playing) {
  return {
    src, currentSrc: src, paused: !playing, ended: false,
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
  };
}
function harness(browser = 'chrome') {
  const tabs = [];
  const windows = [{ id: () => 22, tabs: () => tabs }];
  const app = {
    running: () => true,
    windows: () => windows,
    execute(tab, { javascript }) { return tab.evaluate(javascript); },
    doJavaScript(javascript, { in: tab }) { return tab.evaluate(javascript); },
  };
  const perform = vm.runInNewContext(`${source}\nperform`, { Application: () => app });
  function addTab(id, url, elements) {
    const tab = {
      id: () => id, url: () => tab.currentUrl, currentUrl: url, elements,
      audible: false, mutedValue: false,
      playingAudio() { return this.audible; },
      evaluate(script) {
        return vm.runInContext(script, tab.context);
      },
    };
    Object.defineProperty(tab, 'muted', {
      get() { return () => tab.mutedValue; },
      set(value) { tab.mutedValue = value; },
    });
    tab.context = vm.createContext({ document: { querySelectorAll: () => tab.elements } });
    tabs.push(tab);
    return tab;
  }
  return { tabs, windows, addTab, call: request => JSON.parse(perform({ browser, ...request })) };
}

test('pause and resume address the same tab and element only', () => {
  const h = harness(), first = media('blob:first', true), other = media('blob:other', false);
  h.addTab('tab-1', 'https://example.test/a', [first, other]);
  const record = h.call({ op: 'list' }).media.find(item => item.playing);
  assert.equal(h.call({ op: 'command', pause: true, record }).ok, true);
  assert.equal(first.paused, true);
  assert.equal(other.paused, true);
  assert.equal(h.call({ op: 'command', pause: false, record }).ok, true);
  assert.equal(first.paused, false);
  assert.equal(other.paused, true);
});

test('changed pages or media cannot be resumed accidentally', () => {
  const h = harness(), first = media('blob:first', true);
  const tab = h.addTab('tab-1', 'https://example.test/a', [first]);
  const record = h.call({ op: 'list' }).media[0];
  h.call({ op: 'command', pause: true, record });
  tab.currentUrl = 'https://example.test/elsewhere';
  assert.equal(h.call({ op: 'command', pause: false, record }).ok, false);
  tab.currentUrl = record.url;
  first.currentSrc = 'blob:replacement';
  assert.equal(h.call({ op: 'command', pause: false, record }).ok, false);
  tab.elements = [media('blob:first', false)];
  assert.equal(h.call({ op: 'command', pause: false, record }).ok, false);
  assert.equal(first.paused, true);
});

test('media list changes do not strand the same paused element', () => {
  const h = harness(), first = media('blob:first', true), other = media('blob:other', false);
  const tab = h.addTab('tab-1', 'https://example.test/a', [first]);
  const record = h.call({ op: 'list' }).media[0];
  assert.equal(h.call({ op: 'command', pause: true, record }).ok, true);
  tab.elements.unshift(other);
  const rescanned = h.call({ op: 'list' }).media.find(item => item.token === record.token);
  assert.equal(rescanned.index, 1);
  assert.equal(h.call({ op: 'command', pause: false, record }).ok, true);
  assert.equal(first.paused, false);
  assert.equal(other.paused, true);
});

test('moving a Chromium tab to another window preserves the paused player', () => {
  const h = harness(), first = media('blob:first', true);
  const tab = h.addTab('tab-1', 'https://example.test/a', [first]);
  const record = h.call({ op: 'list' }).media[0];
  assert.equal(h.call({ op: 'command', pause: true, record }).ok, true);
  h.tabs.splice(0, 1);
  h.windows.push({ id: () => 33, tabs: () => [tab] });
  const moved = h.call({ op: 'list' }).media[0];
  assert.equal(moved.windowId, '33');
  assert.equal(h.call({ op: 'command', pause: false, record }).ok, true);
  assert.equal(first.paused, false);
});

test('a moved Safari tab is not mistaken for its original window', () => {
  const h = harness('safari'), first = media('blob:first', true);
  const tab = h.addTab('tab-1', 'https://example.test/a', [first]);
  const record = h.call({ op: 'list' }).media[0];
  assert.equal(h.call({ op: 'command', pause: true, record }).ok, true);
  h.tabs.splice(0, 1);
  h.windows.push({ id: () => 33, tabs: () => [tab] });
  assert.equal(h.call({ op: 'command', pause: false, record }).ok, false);
  assert.equal(first.paused, true);
});

test('Safari refuses indistinguishable duplicate tabs', () => {
  const h = harness('safari');
  h.addTab('one', 'https://example.test/a', [media('blob:first', true)]);
  h.addTab('two', 'https://example.test/a', [media('blob:first', true)]);
  assert.deepEqual(h.call({ op: 'list' }).media, []);
});

test('a restricted first tab does not hide playable media in another tab', () => {
  const h = harness(), first = h.addTab('restricted', 'https://example.test/locked', []);
  first.evaluate = () => { throw new Error('page refuses Apple Events'); };
  h.addTab('playable', 'https://example.test/video', [media('blob:video', true)]);
  const result = h.call({ op: 'list' });
  assert.equal(result.ok, true);
  assert.equal(result.media.length, 1);
  assert.equal(result.media[0].tabId, 'playable');
});

test('an audible tab can be muted and restored when page scripting is unavailable', () => {
  const h = harness(), tab = h.addTab('tab-1', 'https://example.test/video', []);
  tab.audible = true;
  tab.evaluate = () => { throw new Error('JavaScript from Apple Events is disabled'); };
  const result = h.call({ op: 'list' });
  assert.equal(result.ok, true);
  const record = result.media.find(item => item.playing);
  assert.equal(record.kind, 'tab');
  assert.equal(h.call({ op: 'command', pause: true, record }).ok, true);
  assert.equal(tab.mutedValue, true);
  const muted = h.call({ op: 'list' }).media.find(item => item.kind === 'tab');
  assert.equal(muted.paused, true);
  tab.currentUrl = 'chrome://newtab/';
  assert.equal(h.call({ op: 'list' }).media.find(item => item.kind === 'tab').paused, true);
  assert.equal(h.call({ op: 'command', pause: false, record }).ok, true);
  assert.equal(tab.mutedValue, false);
});

test('a tab already muted by the user is not a candidate for muting', () => {
  const h = harness(), tab = h.addTab('tab-1', 'https://example.test/video', []);
  tab.audible = true;
  tab.mutedValue = true;
  tab.evaluate = () => { throw new Error('unavailable'); };
  const record = h.call({ op: 'list' }).media[0];
  assert.equal(record.playing, false);
  assert.equal(h.call({ op: 'command', pause: true, record }).ok, false);
  assert.equal(tab.mutedValue, true);
});

test('a playable element is preferred to muting its tab', () => {
  const h = harness(), tab = h.addTab('tab-1', 'https://example.test/video', [media('blob:video', true)]);
  tab.audible = true;
  const records = h.call({ op: 'list' }).media;
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, undefined);
});

test('a window closing during enumeration does not hide media in other windows', () => {
  const h = harness();
  h.windows.unshift({ id: () => { throw new Error('window closed'); } });
  h.addTab('playable', 'https://example.test/video', [media('blob:video', true)]);
  const result = h.call({ op: 'list' });
  assert.equal(result.ok, true);
  assert.equal(result.media.length, 1);
  assert.equal(result.media[0].tabId, 'playable');
});

test('unsupported browsers are rejected', () => {
  const h = harness('other');
  assert.equal(h.call({ op: 'list' }).ok, false);
});
