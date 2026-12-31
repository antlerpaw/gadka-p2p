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
