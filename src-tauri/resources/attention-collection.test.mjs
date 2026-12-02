import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./attention.js', import.meta.url), 'utf8');

function harness(invoke) {
  const now = Date.now();
  const state = { enabled: true, since: now - 60_000, catch_up_from: now - 60_000,
    excluded_chats: [], group_chats: [] };
  const root = { __WHATRUST_TEST: true, __WR_LANG: 'en',
    __TAURI__: { core: { invoke } }, WPP: { isReady: true, conn: {}, chat: {} } };
  runInNewContext(source, { window: root, location: { origin: 'https://web.whatsapp.com' },
    setTimeout: () => 1, clearTimeout() {} });
  root.__whatrustAttentionApi.setSnapshot(state);
  return { api: root.__whatrustAttentionApi, root, state, now };
}

function raw(token, at, text) {
  return { id: { _serialized: `false_123@c.us_${token}`, remote: '123@c.us' },
    t: at, type: 'chat', body: text };
}

test('history discovery ingests messages before reporting complete coverage', async () => {
  const calls = [];
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.chat.list = async () => [{ id: '123@c.us', t: h.now }];
  h.root.WPP.chat.getMessages = async () => [raw('NEW', h.now - 5000, 'Please send the invoice'),
    raw('OLD', h.state.since - 1000, 'Earlier message')];
  await h.api.collect(h.state);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.messages.length, 1);
  assert.equal(calls[0].args.messages[0].message.snippet, 'Please send the invoice');
  assert.equal(calls[1].args.coverage.finished, true);
  assert.equal(calls[1].args.coverage.partial, false);
  assert.equal(calls[1].args.coverage.since, h.state.since);
});

test('a failed history read keeps coverage partial instead of claiming success', async () => {
  const calls = [];
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.chat.list = async () => [{ id: '123@c.us', t: h.now }];
  h.root.WPP.chat.getMessages = async () => { throw new Error('history unavailable'); };
  await h.api.collect(h.state);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.coverage.finished, false);
  assert.equal(calls[0].args.coverage.partial, true);
  assert.equal(calls[0].args.coverage.through, h.state.catch_up_from);
});

test('a failed live ingest retains the message for a later retry', async () => {
  const calls = [];
  let fail = true;
  const h = harness(async (command, args) => {
    calls.push({ command, args });
    if (fail) throw new Error('temporary failure');
  });
  h.api.queue(h.api.mapMessage(raw('LIVE', h.now, 'Can you confirm?')));
  await h.api.flush();
  fail = false;
  await h.api.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.messages[0].message.snippet, 'Can you confirm?');
  await h.api.flush();
  assert.equal(calls.length, 2);
});

test('an edit arriving during a live ingest stays queued', async () => {
  const calls = [];
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const h = harness(async (command, args) => {
    calls.push({ command, args });
    if (calls.length === 1) await new Promise(resolve => { release = resolve; started(); });
  });
  h.api.queue(h.api.mapMessage(raw('EDIT', h.now, 'Original')));
  const pending = h.api.flush();
  await entered;
  const edited = raw('EDIT', h.now, 'Updated');
  edited.latestEditSenderTimestampMs = h.now + 1;
  h.api.queue(h.api.mapMessage(edited));
  release();
  await pending;
  await h.api.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.messages[0].message.snippet, 'Updated');
});
