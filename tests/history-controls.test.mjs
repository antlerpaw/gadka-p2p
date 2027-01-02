import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatCore } from '../chat-core.js';
import { clearLocalHistory } from '../history-controls.js';

function setup() {
  const core = createChatCore({ now: () => 1000 });
  core.addHistory({ nick: 'guest', text: 'hello', ts: 1000 });
  const values = new Map([['history', core.exportHistory()], ['other', 'keep']]);
  const storage = { removeItem: key => values.delete(key) };
  return { core, values, storage };
}

test('confirmed clearing removes saved and displayed history while preserving other storage', () => {
  const { core, values, storage } = setup();
  assert.equal(clearLocalHistory({ core, storage, storageKey: 'history', confirm: () => true }), 'cleared');
  assert.deepEqual(core.listHistory(), []);
  assert.equal(values.has('history'), false);
  assert.equal(values.get('other'), 'keep');
  const reloaded = createChatCore({ now: () => 1000 });
  if (values.has('history')) reloaded.loadHistory(values.get('history'));
  assert.deepEqual(reloaded.listHistory(), []);
});

test('cancelling or a storage error leaves both copies intact', () => {
  for (const fail of [false, true]) {
    const { core, values, storage } = setup();
    const before = values.get('history');
    if (fail) storage.removeItem = () => { throw new Error('unavailable'); };
    assert.equal(clearLocalHistory({ core, storage, storageKey: 'history', confirm: () => fail }), fail ? 'storage-error' : 'cancelled');
    assert.equal(values.get('history'), before);
    assert.equal(core.listHistory().length, 1);
  }
});

test('date export includes whole local days and remains importable without changing history', async () => {
  const { exportHistoryByDate } = await import('../history-controls.js');
  const core = createChatCore();
  const times = [new Date(2026, 11, 30, 23, 59, 59, 999), new Date(2026, 11, 31),
    new Date(2027, 0, 1, 23, 59, 59, 999), new Date(2027, 0, 2)];
  assert.equal(core.loadHistory(JSON.stringify({ format: 'gadka-p2p-history', version: 1, messages: times.map((ts, i) => ({ nick: 'guest', text: String(i), ts: +ts, kind: i === 2 ? 'system' : 'message' })) })).ok, true);
  const original = core.exportHistory();
  const archive = exportHistoryByDate(core, '2026-12-31', '2027-01-01');
  assert.deepEqual(JSON.parse(archive).messages.map(item => item.text), ['1', '2']);
  const restored = createChatCore();
  assert.equal(restored.mergeHistory(archive).ok, true);
  assert.deepEqual(restored.listHistory().map(item => item.text), ['1', '2']);
  assert.equal(core.exportHistory(), original);
  assert.equal(JSON.parse(exportHistoryByDate(core, '', '')).messages.length, 4);
  assert.deepEqual(JSON.parse(exportHistoryByDate(core, '', '2026-12-30')).messages.map(item => item.text), ['0']);
  assert.deepEqual(JSON.parse(exportHistoryByDate(core, '2027-01-02', '')).messages.map(item => item.text), ['3']);
  assert.equal(JSON.parse(exportHistoryByDate(core, '2026-12-29', '2026-12-29')).messages.length, 0);
  for (const [from, to] of [['2027-01-02', '2027-01-01'], ['2026-02-30', ''], ['', 'bad']]) {
    assert.throws(() => exportHistoryByDate(core, from, to), RangeError);
  }
});
