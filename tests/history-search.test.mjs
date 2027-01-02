import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesHistory, searchRanges } from '../history-search.js';
import { createChatCore } from '../chat-core.js';
import { exportHistoryByDate } from '../history-controls.js';

test('matches Polish diacritics and case in both directions', () => {
  assert.equal(matchesHistory({ nick: 'ŻÓŁĆ', text: 'zażółć gęślą jaźń' }, 'zolc'), true);
  assert.equal(matchesHistory({ nick: 'guest', text: 'ZAZOLC GESLA JAZN' }, 'zażółć gęślą jaźń'), true);
  assert.equal(matchesHistory({ nick: 'guest', text: 'żółć' }, 'ŻÓŁĆ'), true);
});

test('empty query matches all; author and content are searched separately', () => {
  const item = { nick: 'Żaba', text: 'Łąka' };
  for (const query of ['', '   ', 'zaba', 'LAKA']) assert.equal(matchesHistory(item, query), true);
  for (const query of ['brak', 'abal']) assert.equal(matchesHistory(item, query), false);
});

test('ranges retain original text offsets, including decomposed marks and repeated matches', () => {
  const value = 'Żółć <zolc> ŻÓŁĆ';
  assert.deepEqual(searchRanges(value, 'zolc').map(({ start, end }) => value.slice(start, end)), ['Żółć', 'zolc', 'ŻÓŁĆ']);
  assert.deepEqual(searchRanges(value, ''), []);
  assert.deepEqual(searchRanges(value, 'brak'), []);
});

test('filtering leaves full history available to exports and clearing the query restores it', () => {
  const core = createChatCore({ now: () => 1000 });
  core.addHistory({ nick: 'Żaba', text: '<b>Łąka</b>', ts: 999 });
  core.addHistory({ nick: 'guest', text: 'hello', ts: 1000 });
  assert.equal(core.listHistory({ query: 'zaba' }).length, 1);
  assert.equal(core.listHistory({ query: 'laka' }).length, 1);
  assert.equal(core.listHistory({ query: 'missing' }).length, 0);
  assert.equal(core.listHistory({ query: '' }).length, 2);
  assert.equal(JSON.parse(core.exportHistory()).messages.length, 2);
  assert.equal(JSON.parse(exportHistoryByDate(core, '', '')).messages.length, 2);
});
