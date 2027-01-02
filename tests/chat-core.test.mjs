import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatCore, cleanString, formatTime } from '../chat-core.js';

function setup(overrides = {}) {
  let now = 1_700_000_000_000;
  const core = createChatCore({ now: () => now, ...overrides });
  return { core, setNow: value => { now = value; }, now: () => now };
}

test('cleanString checks type, removes control characters, trims and clips', () => {
  assert.equal(cleanString('  ab\u0000c\n  ', 3), 'abc');
  assert.equal(cleanString(42, 5), null);
  assert.equal(cleanString(' \u0001 ', 4), null);
  assert.equal(cleanString('abcdef', 3), 'abc');
});

test('accepts a well-shaped message and returns only normalized fields', () => {
  const { core, now } = setup();
  assert.deepEqual(core.acceptMessage({ nick: '  Ada  ', text: ' hello ', ts: now(), extra: true }, 'peer-a'),
    { nick: 'Ada', text: 'hello', ts: now() });
});

test('rejects malformed payload, peer id, nick, text and timestamp types', () => {
  const { core, now } = setup();
  const valid = { nick: 'N', text: 'T', ts: now() };
  for (const payload of [null, [], 'x', { ...valid, nick: 4 }, { ...valid, nick: '\u0000' },
    { ...valid, text: 5 }, { ...valid, text: '\u0007' }, { ...valid, ts: String(now()) },
    { ...valid, ts: NaN }, { ...valid, ts: Infinity }]) {
    assert.equal(core.acceptMessage(payload, 'p'), null);
  }
  assert.equal(core.acceptMessage(valid, ''), null);
  assert.equal(core.acceptMessage(valid, 7), null);
});

test('clips nick and text to configured lengths', () => {
  const { core, now } = setup({ maxNickLength: 4, maxTextLength: 5 });
  assert.deepEqual(core.acceptMessage({ nick: 'abcdefgh', text: '123456789', ts: now() }, 'p'),
    { nick: 'abcd', text: '12345', ts: now() });
});

test('rejects timestamps too far in either direction and accepts boundary values', () => {
  const { core, now } = setup({ maxAgeMs: 1000, futureToleranceMs: 100 });
  assert.equal(core.acceptMessage({ nick: 'n', text: 'old', ts: now() - 1001 }, 'p'), null);
  assert.equal(core.acceptMessage({ nick: 'n', text: 'future', ts: now() + 101 }, 'p'), null);
  assert.ok(core.acceptMessage({ nick: 'n', text: 'old edge', ts: now() - 1000 }, 'p'));
  assert.ok(core.acceptMessage({ nick: 'n', text: 'future edge', ts: now() + 100 }, 'q'));
});

test('deduplicates by peer id and timestamp while allowing same timestamp from another peer', () => {
  const { core, now } = setup();
  const msg = { nick: 'n', text: 'x', ts: now() };
  assert.ok(core.acceptMessage(msg, 'a'));
  assert.equal(core.acceptMessage(msg, 'a'), null);
  assert.ok(core.acceptMessage(msg, 'b'));
  assert.ok(core.acceptMessage({ ...msg, text: 'y', ts: msg.ts + 1 }, 'a'));
});

test('rate limits per peer inside a sliding window and releases at its boundary', () => {
  const { core, setNow, now } = setup({ rateWindowMs: 1000, maxMessagesPerWindow: 2 });
  const message = ts => ({ nick: 'n', text: 'x', ts });
  assert.ok(core.acceptMessage(message(now()), 'a'));
  setNow(now() + 10);
  assert.ok(core.acceptMessage(message(now()), 'a'));
  setNow(now() + 10);
  assert.equal(core.acceptMessage(message(now()), 'a'), null);
  assert.ok(core.acceptMessage(message(now()), 'b'));
  setNow(now() + 1000);
  assert.ok(core.acceptMessage(message(now()), 'a'));
});

test('presence refreshes peer data and expires stale entries', () => {
  const { core, setNow, now } = setup({ presenceTimeoutMs: 5000 });
  assert.deepEqual(core.updatePresence({ nick: 'Rae' }, 'p'), { id: 'p', nick: 'Rae', lastSeen: now() });
  setNow(now() + 4000);
  core.updatePresence({ nick: 'Ren' }, 'p');
  core.updatePresence({ nick: 4 }, 'q');
  assert.deepEqual(core.listPeers().map(p => p.nick), ['Ren', 'guest']);
  setNow(now() + 4999);
  assert.deepEqual(core.expirePresence(), []);
  setNow(now() + 1);
  assert.deepEqual(core.expirePresence().map(p => p.id), ['p', 'q']);
  assert.deepEqual(core.listPeers(), []);
});

test('presence accepts only object payloads and supports explicit peer removal', () => {
  const { core } = setup();
  assert.equal(core.updatePresence(null, 'p'), null);
  assert.equal(core.updatePresence({ nick: 'x' }, ''), null);
  core.updatePresence({ nick: 'x' }, 'p');
  assert.equal(core.removePeer('p'), true);
  assert.equal(core.removePeer('p'), false);
});

test('formatTime returns a readable time for finite timestamps and empty string otherwise', () => {
  assert.match(formatTime(1_700_000_000_000, 'en-GB'), /^\d{2}:\d{2}$/);
  assert.equal(formatTime(NaN), '');
});

test('outbox delivers a valid queued message and removes it after success', async () => {
  const { core, now } = setup();
  const sent = [];
  const message = { nick: ' N ', text: ' hello ', ts: now() };
  assert.deepEqual(core.enqueueMessage('m1', message, (...args) => sent.push(args)), { ok: true, id: 'm1' });
  assert.deepEqual(await core.flushOutbox(), { results: [{ id: 'm1', status: 'sent' }], expired: [] });
  assert.deepEqual(sent, [[{ nick: 'N', text: 'hello', ts: now() }, 'm1']]);
  assert.deepEqual(core.listOutbox(), []);
});

test('outbox retries failed sends with exponential backoff', async () => {
  const { core, now, setNow } = setup({ outboxBaseDelayMs: 100, outboxMaxDelayMs: 250 });
  let attempts = 0;
  core.enqueueMessage('retry', { nick: 'n', text: 'x', ts: now() }, () => { attempts++; throw new Error('offline'); });
  const first = await core.flushOutbox();
  assert.deepEqual(first.results, [{ id: 'retry', status: 'retry', attempts: 1, nextAttemptAt: now() + 100 }]);
  assert.deepEqual((await core.flushOutbox()).results, []);
  setNow(now() + 100);
  const second = await core.flushOutbox();
  assert.deepEqual(second.results, [{ id: 'retry', status: 'retry', attempts: 2, nextAttemptAt: now() + 200 }]);
  assert.equal(attempts, 2);
});

test('outbox deduplicates active ids and validates messages through core rules', () => {
  const { core, now } = setup();
  const send = () => true;
  assert.deepEqual(core.enqueueMessage('same', { nick: 'n', text: 'x', ts: now() }, send), { ok: true, id: 'same' });
  assert.deepEqual(core.enqueueMessage('same', { nick: 'n', text: 'different', ts: now() }, send), { ok: false, reason: 'duplicate' });
  assert.deepEqual(core.enqueueMessage('bad', { nick: 'n', text: 'x', ts: now() - 5 * 60_000 - 1 }, send), { ok: false, reason: 'invalid' });
});

test('outbox rejects new entries when its size limit is reached', () => {
  const { core, now } = setup({ outboxMaxSize: 1 });
  const message = { nick: 'n', text: 'x', ts: now() };
  assert.equal(core.enqueueMessage('one', message, () => true).ok, true);
  assert.deepEqual(core.enqueueMessage('two', message, () => true), { ok: false, reason: 'full' });
  assert.equal(core.listOutbox().length, 1);
});

test('outbox expires old entries before retrying and reports their ids', async () => {
  const { core, now, setNow } = setup({ outboxMaxAgeMs: 1000 });
  let attempts = 0;
  core.enqueueMessage('old', { nick: 'n', text: 'x', ts: now() }, () => { attempts++; throw new Error('offline'); });
  setNow(now() + 1000);
  assert.deepEqual(await core.flushOutbox(), { results: [], expired: ['old'] });
  assert.equal(attempts, 0);
  assert.deepEqual(core.listOutbox(), []);
});

test('history stores bounded normalized entries, searches and filters without exposing internals', () => {
  const { core, now } = setup({ historyMaxSize: 2 });
  assert.deepEqual(core.addHistory({ nick: ' Ada ', text: ' hello ', ts: now() }), { nick: 'Ada', text: 'hello', ts: now(), kind: 'message', id: `message:${now()}:Ada:hello` });
  core.addHistory({ nick: 'Bob', text: '<img src=x onerror=1>', ts: now() + 1 });
  core.addHistory({ nick: 'Ada', text: 'third', ts: now() + 2 });
  assert.deepEqual(core.listHistory().map(item => item.text), ['<img src=x onerror=1>', 'third']);
  assert.deepEqual(core.listHistory({ query: 'IMG', nick: 'bob' }).map(item => item.nick), ['Bob']);
  assert.deepEqual(core.listHistory({ since: now() + 2, limit: 1 }).map(item => item.text), ['third']);
  const copy = core.listHistory(); copy[0].text = 'changed';
  assert.equal(core.listHistory()[0].text, '<img src=x onerror=1>');
  assert.equal(core.addHistory({ nick: 'n', text: 'bad', ts: now() - 300_001 }), null);
});

test('history JSON export/import validates atomically, clips size and supports replace/clear', () => {
  const { core, now } = setup({ historyMaxSize: 2 });
  core.addHistory({ nick: 'Ada', text: 'one', ts: now() });
  const exported = core.exportHistory();
  const target = createChatCore({ now, historyMaxSize: 2 });
  assert.deepEqual(target.importHistory(exported), { ok: true, imported: 1, size: 1 });
  assert.equal(target.listHistory()[0].text, 'one');
  assert.deepEqual(target.importHistory('{'), { ok: false, reason: 'invalid' });
  assert.deepEqual(target.importHistory(JSON.stringify({ format: 'gadka-p2p-history', version: 1, messages: [
    { nick: 'Valid', text: 'ok', ts: now(), kind: 'message' }, { nick: 'Bad', text: 'x', ts: now(), kind: 'script' },
  ] })), { ok: false, reason: 'invalid' });
  assert.equal(target.listHistory().length, 1, 'invalid import makes no partial changes');
  target.importHistory(JSON.stringify({ format: 'gadka-p2p-history', version: 1, messages: [
    { nick: 'B', text: 'two', ts: now(), kind: 'message' }, { nick: 'C', text: 'three', ts: now(), kind: 'system' },
  ] }));
  assert.deepEqual(target.listHistory().map(item => item.text), ['two', 'three']);
  assert.deepEqual(target.importHistory(exported, { replace: true }), { ok: true, imported: 1, size: 1 });
  assert.equal(target.clearHistory(), 1);
  assert.equal(target.clearHistory(), 0);
});

test('history import rejects oversized and incompatible documents', () => {
  const { core } = setup();
  assert.equal(core.importHistory('x'.repeat(2_000_001)).reason, 'invalid');
  for (const value of [null, [], { format: 'other', version: 1, messages: [] },
    { format: 'gadka-p2p-history', version: 3, messages: [] }, { format: 'gadka-p2p-history', version: 1, messages: {} }]) {
    assert.equal(core.importHistory(JSON.stringify(value)).ok, false);
  }
});

test('history merge is idempotent, chronologically ordered, and accepts v1 archives', () => {
  const { core, now } = setup();
  const older = { nick: 'Ada', text: 'older', ts: now() - 2 };
  const newer = { nick: 'Bob', text: 'newer', ts: now() - 1 };
  core.addHistory(newer);
  const archive = JSON.stringify({ format: 'gadka-p2p-history', version: 1, messages: [
    { ...older, kind: 'message' }, { ...newer, kind: 'message' },
  ] });
  assert.deepEqual(core.mergeHistory(archive), { ok: true, imported: 2, size: 2 });
  assert.deepEqual(core.listHistory().map(item => item.text), ['older', 'newer']);
  assert.deepEqual(core.mergeHistory(archive), { ok: true, imported: 2, size: 2 });
  assert.equal(core.listHistory().length, 2);
  assert.equal(core.exportHistory().includes('"version":2'), true);
});

test('loadHistory replaces local contents and rejects forged stable ids atomically', () => {
  const { core, now } = setup();
  core.addHistory({ nick: 'Local', text: 'keep?', ts: now() });
  const invalid = JSON.stringify({ format: 'gadka-p2p-history', version: 2, messages: [
    { nick: 'Remote', text: 'bad id', ts: now(), kind: 'message', id: 'forged' },
  ] });
  assert.deepEqual(core.loadHistory(invalid), { ok: false, reason: 'invalid' });
  assert.equal(core.listHistory()[0].nick, 'Local');
  const valid = JSON.stringify({ format: 'gadka-p2p-history', version: 2, messages: [
    { nick: 'Remote', text: 'loaded', ts: now(), kind: 'message' },
  ] });
  assert.deepEqual(core.loadHistory(valid), { ok: true, imported: 1, size: 1 });
  assert.deepEqual(core.listHistory().map(item => item.text), ['loaded']);
});

test('full state export and import preserve history, peers and retry metadata', async () => {
  const { core, now, setNow } = setup();
  core.addHistory({ nick: 'Ada', text: 'archived', ts: now() });
  core.updatePresence({ nick: 'Bob' }, 'peer-b');
  core.enqueueMessage('msg-1', { nick: 'Ada', text: 'pending', ts: now() }, () => true);
  setNow(now() + 25);
  const target = createChatCore({ now, outboxMaxSize: 3 });
  const result = target.importState(core.exportState());
  assert.equal(result.ok, true);
  assert.match(result.report, /Import zakończony/);
  assert.deepEqual(result.size, { history: 1, peers: 1, outbox: 1 });
  assert.equal(target.listHistory()[0].text, 'archived');
  assert.deepEqual(target.listPeers().map(({ id, nick }) => ({ id, nick })), [{ id: 'peer-b', nick: 'Bob' }]);
  assert.deepEqual(target.listOutbox().map(item => ({ id: item.id, text: item.message.text, attempts: item.attempts })),
    [{ id: 'msg-1', text: 'pending', attempts: 0 }]);
  const sent = [];
  assert.equal(target.setOutboxSender('msg-1', message => sent.push(message.text)), true);
  assert.equal(target.setOutboxSender('missing', () => true), false);
  assert.deepEqual((await target.flushOutbox()).results, [{ id: 'msg-1', status: 'sent' }]);
  assert.deepEqual(sent, ['pending']);
});

test('full state import validates every section atomically and supports replace', () => {
  const { core, now } = setup({ outboxMaxSize: 2 });
  core.addHistory({ nick: 'Local', text: 'retained', ts: now() });
  core.updatePresence({ nick: 'Local' }, 'local-peer');
  const invalid = { format: 'gadka-p2p-state', version: 1, exportedAt: now(), history: [], peers: [], outbox: [
    { id: 'bad', message: { nick: 'x', text: 'x', ts: now() }, queuedAt: now(), attempts: -1, nextAttemptAt: now() },
  ] };
  const failed = core.importState(JSON.stringify(invalid));
  assert.equal(failed.ok, false);
  assert.match(failed.report, /Stan nie został zmieniony/);
  assert.equal(core.listHistory()[0].text, 'retained');
  assert.equal(core.listPeers()[0].id, 'local-peer');
  const source = createChatCore({ now });
  source.addHistory({ nick: 'Remote', text: 'replacement', ts: now() });
  source.updatePresence({ nick: 'Remote' }, 'remote-peer');
  const replaced = core.importState(source.exportState(), { replace: true });
  assert.equal(replaced.ok, true);
  assert.deepEqual(core.listHistory().map(item => item.text), ['replacement']);
  assert.deepEqual(core.listPeers().map(peer => peer.id), ['remote-peer']);
});

test('full state import enforces document and merged queue limits', () => {
  const { core, now } = setup({ outboxMaxSize: 1 });
  const document = { format: 'gadka-p2p-state', version: 1, exportedAt: now(), history: [], peers: [], outbox: [
    { id: 'one', message: { nick: 'n', text: 'x', ts: now() }, queuedAt: now(), attempts: 0, nextAttemptAt: now() },
    { id: 'two', message: { nick: 'n', text: 'y', ts: now() }, queuedAt: now(), attempts: 0, nextAttemptAt: now() },
  ] };
  assert.equal(core.importState(JSON.stringify(document)).ok, false);
  assert.equal(core.listOutbox().length, 0);
  assert.equal(core.importState('x'.repeat(2_000_001)).ok, false);
});

test('full state merge deduplicates by id and replaces matching peer and outbox records', () => {
  const { core, now } = setup({ outboxMaxSize: 4 });
  core.addHistory({ nick: 'Ada', text: 'same', ts: now() });
  core.updatePresence({ nick: 'Old' }, 'peer');
  core.enqueueMessage('queue', { nick: 'Ada', text: 'old queued', ts: now() }, () => true);
  const incoming = {
    format: 'gadka-p2p-state', version: 1, exportedAt: now(),
    history: [{ nick: 'Ada', text: 'same', ts: now(), kind: 'message' }, { nick: 'Bob', text: 'new', ts: now() + 1, kind: 'message' }],
    peers: [{ id: 'peer', nick: 'New', lastSeen: now() }],
    outbox: [{ id: 'queue', message: { nick: 'Ada', text: 'new queued', ts: now() }, queuedAt: now(), attempts: 2, nextAttemptAt: now() + 50 }],
  };
  const result = core.importState(JSON.stringify(incoming));
  assert.equal(result.ok, true);
  assert.deepEqual(core.listHistory().map(entry => entry.text), ['same', 'new']);
  assert.deepEqual(core.listPeers().map(peer => peer.nick), ['Old'], 'equal timestamps use the stable tie-break rule');
  assert.deepEqual(core.listOutbox().map(item => ({ text: item.message.text, attempts: item.attempts })), [{ text: 'new queued', attempts: 2 }]);
});

test('full state merge reports conflicts and converges on the same peer and outbox records', () => {
  const { now } = setup();
  const makeReplica = (peer, queuedText, attempts, nextAttemptAt) => {
    const replica = createChatCore({ now });
    replica.updatePresence({ nick: peer }, 'shared-peer');
    replica.enqueueMessage('shared-message', { nick: 'Ada', text: queuedText, ts: now() }, () => true);
    const state = JSON.parse(replica.exportState());
    state.version = 1;
    delete state.checksum;
    state.outbox[0].attempts = attempts;
    state.outbox[0].nextAttemptAt = nextAttemptAt;
    return JSON.stringify(state);
  };
  const a = makeReplica('Alpha', 'first', 1, now() + 10);
  const b = makeReplica('Beta', 'second', 2, now() + 20);
  const left = createChatCore({ now });
  const right = createChatCore({ now });
  left.importState(a);
  right.importState(b);
  const leftMerge = left.importState(b);
  const rightMerge = right.importState(a);
  assert.deepEqual(leftMerge.conflicts, { peers: 1, outbox: 1 });
  assert.deepEqual(rightMerge.conflicts, { peers: 1, outbox: 1 });
  assert.deepEqual(left.listPeers(), right.listPeers());
  assert.deepEqual(left.listOutbox().map(({ id, message, attempts, nextAttemptAt }) => ({ id, message, attempts, nextAttemptAt })),
    right.listOutbox().map(({ id, message, attempts, nextAttemptAt }) => ({ id, message, attempts, nextAttemptAt })));
  assert.equal(left.listPeers()[0].nick, 'Beta');
  assert.equal(left.listOutbox()[0].message.text, 'second');
});

test('full state import uses one clock snapshot and keeps all state on invalid peer or outbox timestamps', () => {
  let calls = 0;
  const base = 1_700_000_000_000;
  const core = createChatCore({ now: () => base + calls++ * 1000, maxAgeMs: 1500, futureToleranceMs: 100 });
  const document = { format: 'gadka-p2p-state', version: 1, exportedAt: base, history: [],
    peers: [{ id: 'remote', nick: 'Remote', lastSeen: base - 500 }], outbox: [] };
  const result = core.importState(JSON.stringify(document));
  assert.equal(result.ok, true);
  assert.deepEqual(core.listPeers().map(peer => peer.id), ['remote']);
  const invalid = { ...document, peers: [], outbox: [{ id: 'bad', message: { nick: 'n', text: 'x', ts: base }, queuedAt: base - 86_400_000, attempts: 0, nextAttemptAt: base }] };
  assert.equal(core.importState(JSON.stringify(invalid)).ok, false);
  assert.deepEqual(core.listPeers().map(peer => peer.id), ['remote']);
});

test('state diagnostics report history bounds, stale peers and actionable outbox items without mutating state', () => {
  const { core, now, setNow } = setup({ presenceTimeoutMs: 100, outboxMaxAgeMs: 1000 });
  core.addHistory({ nick: 'Ada', text: 'first', ts: now() - 2 });
  core.addHistory({ nick: 'Bob', text: 'last', ts: now() - 1 });
  core.updatePresence({ nick: 'Old' }, 'peer-old');
  core.enqueueMessage('due', { nick: 'Ada', text: 'due', ts: now() }, () => true);
  core.enqueueMessage('later', { nick: 'Ada', text: 'later', ts: now() }, () => true);
  core.setOutboxSender('later', () => true);
  setNow(now() + 101);
  const report = core.diagnoseState();
  assert.deepEqual(report.history, { entries: 2, oldestAt: now() - 103, newestAt: now() - 102 });
  assert.equal(report.peers.total, 1);
  assert.deepEqual(report.peers.stale.map(peer => peer.id), ['peer-old']);
  assert.deepEqual(report.outbox.due.map(item => item.id), ['due', 'later']);
  assert.deepEqual(report.outbox.expired, []);
  assert.match(report.summary, /historia 2.*peery 1.*kolejka 2/);
  assert.equal(core.listPeers().length, 1, 'diagnostics do not expire peers');
  assert.equal(core.listOutbox().length, 2, 'diagnostics do not prune queue');
});

test('state diagnostics mark aged queue entries expired and handles empty state', () => {
  const { core, now, setNow } = setup({ outboxMaxAgeMs: 50 });
  assert.deepEqual(core.diagnoseState().history, { entries: 0, oldestAt: null, newestAt: null });
  core.enqueueMessage('old', { nick: 'Ada', text: 'old', ts: now() }, () => true);
  setNow(now() + 50);
  const report = core.diagnoseState();
  assert.deepEqual(report.outbox.due, []);
  assert.deepEqual(report.outbox.expired.map(item => item.id), ['old']);
  assert.equal(core.listOutbox().length, 0, 'listing performs its normal expiry pruning');
});


test('state checksum detects corruption without changing any local state', () => {
  const { core, now } = setup();
  core.addHistory({ nick: 'Local', text: 'keep', ts: now() });
  core.updatePresence({ nick: 'Local' }, 'local-peer');
  core.enqueueMessage('local-message', { nick: 'Local', text: 'pending', ts: now() }, () => true);
  const original = core.exportState();
  const snapshot = JSON.parse(original);
  assert.equal(snapshot.version, 2);
  assert.match(snapshot.checksum, /^[0-9a-f]{8}$/);
  assert.equal(core.importState(JSON.stringify(snapshot, null, 2)).ok, true);
  const damaged = JSON.parse(original);
  damaged.history[0].text = 'changed';
  for (const replace of [false, true]) {
    assert.match(core.importState(JSON.stringify(damaged), { replace }).reason, /suma kontrolna/);
    assert.equal(core.exportState(), original);
  }
  for (const checksum of [undefined, '00000000', 'bad']) {
    const invalid = { ...snapshot, checksum };
    assert.equal(core.importState(JSON.stringify(invalid), { replace: true }).ok, false);
    assert.equal(core.exportState(), original);
  }
  const legacy = { ...snapshot, version: 1 };
  assert.equal(core.importState(JSON.stringify(legacy)).ok, false);
  delete legacy.checksum;
  assert.equal(core.importState(JSON.stringify(legacy)).ok, true);
});

test('state checksum matches a known CRC-32 vector and rejects deeply nested input', () => {
  const core = createChatCore({ now: () => 1_700_000_000_000 });
  assert.equal(JSON.parse(core.exportState()).checksum, '4bc32292');
  const deep = '{"format":"gadka-p2p-state","version":2,"exportedAt":1700000000000,"history":[],"peers":[],"outbox":[],"extra":' + '['.repeat(20000) + '0' + ']'.repeat(20000) + ',"checksum":"00000000"}';
  assert.equal(core.importState(deep).ok, false);
});

test('history file round-trip retains old messages and repeated imports do not duplicate them', () => {
  let clock = 1_700_000_000_000;
  const source = createChatCore({ now: () => clock });
  source.addHistory({ nick: 'guest', text: 'hello', ts: clock });
  const archive = source.exportHistory();
  clock += 24 * 60 * 60_000;
  const target = createChatCore({ now: () => clock });
  assert.equal(target.mergeHistory(archive).ok, true);
  assert.equal(target.mergeHistory(archive).ok, true);
  assert.deepEqual(target.listHistory(), source.listHistory());
  const reload = createChatCore({ now: () => clock });
  assert.equal(reload.loadHistory(target.exportHistory()).ok, true);
  assert.deepEqual(reload.listHistory(), source.listHistory());
});

test('history file rejects corrupt entries and UTF-8 files over the byte limit atomically', () => {
  const core = createChatCore({ now: () => 1000 });
  core.addHistory({ nick: 'guest', text: 'keep', ts: 1000 });
  const before = core.exportHistory();
  const entry = { nick: 'guest', text: 'valid', ts: 1000, kind: 'message' };
  for (const bad of [
    '{',
    JSON.stringify({ format: 'gadka-p2p-history', version: 2, messages: [entry, { ...entry, text: '  altered  ' }] }),
    JSON.stringify({ format: 'gadka-p2p-history', version: 2, messages: [{ ...entry, ts: '1000' }] }),
    JSON.stringify({ format: 'gadka-p2p-history', version: 2, messages: [], padding: 'ą'.repeat(1_000_000) }),
  ]) {
    assert.equal(core.mergeHistory(bad).ok, false);
    assert.equal(core.exportHistory(), before);
  }
});
