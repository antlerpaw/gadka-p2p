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
