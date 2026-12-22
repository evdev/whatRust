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
    __TAURI__: { core: { invoke } }, WPP: { isReady: true, conn: {}, chat: {} }, dispatchEvent() {} };
  runInNewContext(source, { window: root, location: { origin: 'https://web.whatsapp.com' },
    setTimeout: () => 1, clearTimeout() {}, Event: class {} });
  root.__whatrustAttentionApi.setSnapshot(state);
  return { api: root.__whatrustAttentionApi, root, state, now };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function raw(token, at, text) {
  return { id: { _serialized: `false_123@c.us_${token}`, remote: '123@c.us' },
    t: at, type: 'chat', body: text };
}

test('revocation events accept both reference and id payloads', async () => {
  const calls = [], events = new Map();
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.on = (name, callback) => events.set(name, callback);
  h.api.arm();
  events.get('chat.msg_revoke')({ refId: 'false_123@c.us_FIRST' });
  events.get('chat.msg_revoke')({ id: 'false_123@c.us_SECOND' });
  await h.api.flush();
  assert.deepEqual(Array.from(calls[0].args.messages, row => [row.message.msg_token, row.deleted]),
    [['FIRST', true], ['SECOND', true]]);
});

test('transfers bind their login and reject a switch during binding', async () => {
  const calls = [], waiting = deferred();
  let identity = '111@c.us';
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.__wrStandinAccountIdentity = () => identity;
  h.root.__wrTodoEnsureIdentity = () => waiting.promise;
  const pending = h.api.invoke('attention_move', { id: 'item' });
  await Promise.resolve();
  identity = '222@c.us';
  waiting.resolve(true);
  await assert.rejects(pending, /identity_unavailable/);
  assert.equal(calls.filter(call => call.command === 'attention_move').length, 0);

  h.root.__wrTodoEnsureIdentity = async () => true;
  await h.api.invoke('attention_matches', { id: 'item' });
  assert.equal(calls.find(call => call.command === 'attention_matches').args.identity, '222@c.us');
});

test('undoing a move binds To-Do before changing the destination', async () => {
  const calls = [], waiting = deferred();
  let identity = '111@c.us';
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.state.items = [{ id: 'item', state: 'moved' }];
  h.api.setSnapshot(h.state);
  h.root.__wrStandinAccountIdentity = () => identity;
  h.root.__wrTodoEnsureIdentity = () => waiting.promise;
  const pending = h.api.invoke('attention_action', { id: 'item', action: 'undo' });
  await new Promise(resolve => setImmediate(resolve));
  identity = '222@c.us';
  waiting.resolve(true);
  await assert.rejects(pending, /identity_unavailable/);
  assert.equal(calls.filter(call => call.command === 'attention_action').length, 0);
});

test('a login change on the same connection stops old collection and binds a separate inbox', async () => {
  let identity = '111@c.us';
  const calls = [], roster = deferred();
  const h = harness(async (command, args) => {
    calls.push({ command, args });
    if (command === 'attention_list') return { enabled: false, items: [] };
  });
  h.root.__wrStandinAccountIdentity = () => identity;
  h.root.WPP.group = { getParticipants: () => roster.promise };
  h.state.group_chats = ['123@g.us'];
  await h.api.invoke('attention_list');
  h.api.setSnapshot(h.state);
  const message = { id: { _serialized: 'false_123@g.us_GROUP', remote: '123@g.us' },
    t: h.now, type: 'chat', body: 'Please reply' };
  const pending = h.api.ingest([h.api.mapMessage(message)]);
  await new Promise(resolve => setImmediate(resolve));
  identity = '222@c.us';
  roster.resolve([]);
  await assert.rejects(pending, /scope changed/);
  await h.api.refresh();
  assert.equal(calls.filter(call => call.command === 'attention_ingest').length, 0);
  assert.deepEqual(calls.filter(call => call.command === 'attention_bind_identity').map(call => call.args.identity), ['111@c.us', '222@c.us']);
  assert.equal(h.api.getSnapshot().enabled, false);
});

test('a pending old-login action cannot block or replace the new inbox', async () => {
  let identity = '111@c.us';
  const oldAction = deferred();
  const h = harness(async (command, args) => {
    if (command === 'attention_action') return oldAction.promise;
    if (command === 'attention_list') return { enabled: false, items: [{ id: args.identity }] };
  });
  h.root.__wrStandinAccountIdentity = () => identity;
  const pending = h.api.action('old', 'done').catch(() => null);
  await new Promise(resolve => setImmediate(resolve));
  identity = '222@c.us';
  const current = await h.api.refresh();
  assert.equal(current.items[0].id, '222@c.us');
  oldAction.resolve({ enabled: true, items: [{ id: 'old' }] });
  await pending;
  assert.equal(h.api.getSnapshot().items[0].id, '222@c.us');
});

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

test('a chat without latest-message metadata is searched instead of silently skipped', async () => {
  const calls = [];
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.chat.list = async () => [{ id: '123@c.us', unreadCount: 0 }];
  h.root.WPP.chat.getMessages = async () => [raw('NEW', h.now - 5000, 'Please reply'),
    raw('OLD', h.state.since - 1000, 'Earlier')];
  await h.api.collect(h.state);
  assert.equal(calls[0].args.messages[0].message.snippet, 'Please reply');
  assert.equal(calls[1].args.coverage.finished, true);
  assert.equal(calls[1].args.coverage.partial, false);
});

test('an empty history with no chat metadata cannot claim complete coverage', async () => {
  const calls = [];
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.chat.list = async () => [{ id: '123@c.us' }];
  h.root.WPP.chat.getMessages = async () => [];
  await h.api.collect(h.state);
  assert.equal(calls.at(-1).args.coverage.partial, true);
});

test('malformed history rows prevent a false claim of complete coverage', async () => {
  const calls = [];
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.chat.list = async () => [{ id: '123@c.us', t: h.now }];
  h.root.WPP.chat.getMessages = async () => [raw('BAD', Infinity, 'Unknown time'),
    raw('OLD', h.state.since - 1000, 'Earlier')];
  await h.api.collect(h.state);
  assert.equal(calls.at(-1).args.coverage.partial, true);
});

test('history cursors accept message IDs stored in attributes', async () => {
  const calls = [];
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.chat.list = async () => [{ id: '123@c.us', t: h.now }];
  const message = raw('OLD', h.state.since - 1000, 'Earlier');
  h.root.WPP.chat.getMessages = async () => [{ attributes: message }];
  await h.api.collect(h.state);
  assert.equal(calls.at(-1).args.coverage.partial, false);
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

test('queue overflow retains deletions and edits and reports the missing range', async () => {
  const calls = [];
  const h = harness(async (command, args) => calls.push({ command, args }));
  const revoked = raw('REVOKED', h.now - 5_000, '');
  revoked.type = 'revoked';
  h.api.queue(h.api.mapMessage(revoked));
  const edit = raw('EDITED', h.now - 5_000, 'Updated');
  edit.latestEditSenderTimestampMs = h.now;
  h.api.queue(h.api.mapMessage(edit));
  for (let i = 0; i < 1_000; i++) h.api.queue(h.api.mapMessage(raw(`NORMAL${i}`, h.now - 5_000, 'Hello')));
  await h.api.flush();
  assert.equal(calls[0].args.loss_since, h.now - 5_000);
  assert.ok(calls[0].args.messages.some(row => row.deleted && row.message.msg_token === 'REVOKED'));
  assert.ok(calls[0].args.messages.some(row => row.edited_at && row.message.msg_token === 'EDITED'));
  await h.api.flush();
  assert.equal(calls[1].args.loss_since, null);
});

test('losses during an in-flight report stay pending for the next batch', async () => {
  const calls = [], first = deferred();
  const h = harness((command, args) => {
    calls.push({ command, args });
    return calls.length === 1 ? first.promise : Promise.resolve();
  });
  for (let i = 0; i < 1_001; i++) h.api.queue(h.api.mapMessage(raw(`NORMAL${i}`, h.now - 5_000, 'Hello')));
  const pending = h.api.flush();
  await new Promise(resolve => setImmediate(resolve));
  h.api.queue(h.api.mapMessage(raw('LATER', h.now - 5_000, 'Hello again')));
  first.resolve();
  await pending;
  await h.api.flush();
  assert.equal(calls[0].args.loss_since, h.now - 5_000);
  assert.equal(calls[1].args.loss_since, h.now - 5_000);
});

test('a failed overflow report is retried with the same gap', async () => {
  const calls = [];
  const h = harness(async (command, args) => {
    calls.push({ command, args });
    if (calls.length === 1) throw new Error('storage unavailable');
  });
  for (let i = 0; i < 1_001; i++) h.api.queue(h.api.mapMessage(raw(`NORMAL${i}`, h.now - 5_000, 'Hello')));
  await h.api.flush();
  await h.api.flush();
  assert.equal(calls[0].args.loss_since, h.now - 5_000);
  assert.equal(calls[1].args.loss_since, h.now - 5_000);
});

test('locking keeps deletion identifiers and reports discarded message text after unlock', async () => {
  const calls = [];
  const h = harness(async (command, args) => calls.push({ command, args }));
  const revoked = raw('REVOKED', h.now - 5_000, '');
  revoked.type = 'revoked';
  revoked.notifyName = 'Private sender';
  h.api.queue(h.api.mapMessage(revoked));
  h.api.queue(h.api.mapMessage(raw('WAITING', h.now - 4_000, 'Private text')));
  h.root.__whatrustLocked = true;
  await h.api.refresh();
  h.root.__whatrustLocked = false;
  h.api.setSnapshot(h.state);
  await h.api.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.loss_since, h.now - 4_000);
  assert.equal(calls[0].args.messages.length, 1);
  assert.equal(calls[0].args.messages[0].message.msg_token, 'REVOKED');
  assert.equal(calls[0].args.messages[0].message.sender, undefined);
  assert.equal(calls[0].args.messages[0].message.snippet, undefined);
});

test('invalid timestamps cannot poison an entire live ingest batch', async () => {
  const calls = [];
  const h = harness(async (command, args) => calls.push({ command, args }));
  for (const at of [Infinity, -1, Number.MAX_VALUE]) {
    assert.equal(h.api.mapMessage(raw('INVALID', at, 'Bad timestamp')), null);
  }
  const fractional = h.api.mapMessage(raw('FRACTION', (h.now - 1000) / 1000 + 0.0004, 'Valid'));
  assert.ok(Number.isSafeInteger(fractional.at_ms));
  h.api.queue(fractional);
  await h.api.flush();
  assert.equal(calls[0].args.messages.length, 1);
  assert.ok(Number.isSafeInteger(calls[0].args.messages[0].at_ms));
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

test('live ingests do not overlap while a newer edit waits', async () => {
  const calls = [], first = deferred();
  const h = harness((command, args) => {
    calls.push({ command, args });
    return calls.length === 1 ? first.promise : Promise.resolve();
  });
  h.api.queue(h.api.mapMessage(raw('EDIT', h.now, 'Original')));
  const pending = h.api.flush();
  await Promise.resolve(); await Promise.resolve();
  const edited = raw('EDIT', h.now, 'Updated');
  edited.latestEditSenderTimestampMs = h.now + 1;
  h.api.queue(h.api.mapMessage(edited));
  const overlap = h.api.flush();
  await Promise.resolve();
  assert.equal(calls.length, 1);
  first.resolve();
  await pending; await overlap;
  await h.api.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.messages[0].message.snippet, 'Updated');
});

test('a pre-lock roster lookup cannot ingest after the collector is restarted', async () => {
  const calls = [], roster = deferred();
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.state.group_chats = ['123@g.us'];
  h.root.WPP.group = { getParticipants: () => roster.promise };
  const message = { id: { _serialized: 'false_123@g.us_GROUP', remote: '123@g.us' },
    t: h.now, type: 'chat', body: 'Please reply' };
  h.api.queue(h.api.mapMessage(message));
  const pending = h.api.flush();
  await Promise.resolve(); await Promise.resolve();
  h.root.__whatrustLocked = true;
  await h.api.refresh();
  h.root.__whatrustLocked = false;
  h.api.setSnapshot(h.state);
  roster.resolve([]);
  await pending;
  assert.equal(calls.length, 0);
});

test('logout invalidates an in-flight group lookup and its queued message', async () => {
  const calls = [], roster = deferred(), events = new Map();
  const h = harness(async (command, args) => { calls.push({ command, args }); return null; });
  h.state.group_chats = ['123@g.us'];
  h.root.WPP.group = { getParticipants: () => roster.promise };
  h.root.WPP.on = (name, fn) => events.set(name, fn);
  h.api.arm();
  const message = { id: { _serialized: 'false_123@g.us_GROUP', remote: '123@g.us' },
    t: h.now, type: 'chat', body: 'Please reply' };
  h.api.queue(h.api.mapMessage(message));
  const pending = h.api.flush();
  await Promise.resolve(); await Promise.resolve();
  events.get('conn.logout')();
  roster.resolve([]);
  await pending;
  await h.api.flush();
  assert.equal(calls.filter(call => call.command === 'attention_ingest').length, 0);
});

test('replaced connections cannot enqueue or clear current messages', async () => {
  const calls = [], oldEvents = new Map(), newEvents = new Map();
  const h = harness(async (command, args) => { calls.push({ command, args }); });
  h.root.WPP.on = (name, fn) => oldEvents.set(name, fn);
  h.api.arm();
  const previous = h.root.WPP;
  h.root.WPP = { ...previous, on: (name, fn) => newEvents.set(name, fn) };
  h.api.arm();
  h.api.setSnapshot(h.state);
  oldEvents.get('chat.new_message')(raw('OLD', h.now, 'Old connection'));
  newEvents.get('chat.new_message')(raw('NEW', h.now, 'Current connection'));
  oldEvents.get('conn.logout')();
  await h.api.flush();
  const rows = calls.filter(call => call.command === 'attention_ingest').flatMap(call => call.args.messages);
  assert.deepEqual(rows.map(row => row.message.snippet), ['Current connection']);
});

test('history discovered by an old connection cannot reach the new session', async () => {
  const calls = [], listing = deferred();
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.chat.list = () => listing.promise;
  const old = h.api.collect(h.state);
  await Promise.resolve(); await Promise.resolve();
  h.root.WPP = { isReady: true, conn: {}, chat: {
    list: async () => [{ id: '123@c.us', t: h.now }],
    getMessages: async () => [raw('NEW', h.now - 1000, 'Current'), raw('OLD', h.state.since - 1000, 'Earlier')],
  } };
  listing.resolve([{ id: '123@c.us', t: h.now }]);
  await old;
  assert.equal(calls.length, 0);
  h.api.arm();
  h.api.setSnapshot(h.state);
  await h.api.collect(h.state);
  assert.equal(calls[0].args.messages[0].message.snippet, 'Current');
});

test('history pages arriving after a connection swap are not ingested', async () => {
  const calls = [], history = deferred();
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.chat.list = async () => [{ id: '123@c.us', t: h.now }];
  h.root.WPP.chat.getMessages = () => history.promise;
  const old = h.api.collect(h.state);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  h.root.WPP = { isReady: true, conn: {}, chat: {} };
  history.resolve([raw('OLD', h.now - 1000, 'Obsolete')]);
  await old;
  assert.equal(calls.length, 0);
});

test('partial event registration is retried without duplicating listeners', () => {
  const h = harness(async () => {}), counts = new Map();
  let fail = true;
  h.root.WPP.on = name => {
    if (name === 'chat.msg_edited' && fail) { fail = false; throw new Error('not ready'); }
    counts.set(name, (counts.get(name) || 0) + 1);
  };
  h.api.arm(); h.api.arm(); h.api.arm();
  assert.equal(counts.get('chat.new_message'), 1);
  assert.equal(counts.get('chat.msg_edited'), 1);
  assert.equal(counts.get('conn.logout'), 1);
});

test('a pre-lock list cannot replace or block the post-unlock refresh', async () => {
  const lists = [];
  const h = harness(command => {
    assert.equal(command, 'attention_list');
    const request = deferred(); lists.push(request); return request.promise;
  });
  const old = h.api.refresh();
  await new Promise(resolve => setImmediate(resolve));
  h.root.__whatrustLocked = true;
  await h.api.refresh();
  h.root.__whatrustLocked = false;
  const current = h.api.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lists.length, 2);
  lists[0].resolve({ enabled: true, items: [{ id: 'old' }] });
  assert.equal(await old, null);
  assert.equal(h.api.refresh(), current, 'the old completion cannot clear the current request');
  lists[1].resolve({ enabled: true, items: [{ id: 'current' }] });
  await current;
  assert.equal(h.api.getSnapshot().items[0].id, 'current');
});

test('a list invalidated by an action cannot block the following refresh', async () => {
  const lists = [];
  const h = harness((command) => {
    if (command === 'attention_action') return Promise.resolve({ enabled: true, items: [{ id: 'action' }] });
    const request = deferred(); lists.push(request); return request.promise;
  });
  const old = h.api.refresh();
  await new Promise(resolve => setImmediate(resolve));
  await h.api.action('item', 'done');
  const current = h.api.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lists.length, 2);
  lists[1].resolve({ enabled: true, items: [{ id: 'current' }] });
  await current;
  lists[0].resolve({ enabled: true, items: [{ id: 'old' }] });
  assert.equal(await old, null);
  assert.equal(h.api.getSnapshot().items[0].id, 'current');
});

test('truncated and damaged WhatsApp text reaches Rust well formed', async () => {
  const calls = [], events = new Map();
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.on = (name, callback) => events.set(name, callback);
  h.api.arm();
  const message = raw('EMOJI', h.now, `${'a'.repeat(999)}\u{1F600}`);
  message.notifyName = `bad \uD83D name \u{1F600}`;
  events.get('chat.new_message')(message);
  await h.api.flush();
  const sent = calls.find(call => call.command === 'attention_ingest').args.messages[0].message;
  assert.equal(sent.snippet, 'a'.repeat(999));
  assert.equal(sent.sender, 'bad \uFFFD name \u{1F600}');
});

test('a deletion while locked is kept and sent only after unlock', async () => {
  const calls = [], events = new Map();
  const h = harness(async (command, args) => calls.push({ command, args }));
  h.root.WPP.on = (name, callback) => events.set(name, callback);
  h.api.arm();
  h.root.__whatrustLocked = true;
  await h.api.refresh();
  events.get('chat.msg_revoke')({ refId: 'false_123@c.us_GONE' });
  await h.api.flush();
  assert.equal(calls.length, 0);
  h.root.__whatrustLocked = false;
  h.api.setSnapshot(h.state);
  await h.api.flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(Array.from(calls[0].args.messages, row => [row.message.msg_token, row.deleted]), [['GONE', true]]);
});
