import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactPlaybackBatch, newestPlaybackEvents, compactRetentionBatch } from './playbackRetention.js';
import { summariesToEvents } from './playbackLogSync.js';

test('compaction preserves counts and source and picker details, leaving unsupported events raw', () => {
  const events = [
    { eventId: '1', songKey: 'a::b', createdAt: '2025-01-01T01:00:00.000Z', eventType: 'playback-start', sourceType: 'radio', pickedBy: 'radio' },
    { eventId: '2', songKey: 'a::b', createdAt: '2025-01-01T01:01:00.000Z', eventType: 'user-skip', sourceType: 'radio', pickedBy: 'radio', positionSeconds: 30 },
    { eventId: '3', songKey: 'a::b', createdAt: '2025-01-01T01:02:00.000Z', eventType: 'playback-complete', sourceType: 'dj', pickedBy: 'dj' },
    { eventId: '4', songKey: 'a::b', createdAt: '2025-01-01T01:03:00.000Z', eventType: 'other' },
  ];
  const first = compactPlaybackBatch({}, events.slice(0, 2));
  const result = compactPlaybackBatch(first.summaries, events.slice(2));
  assert.deepEqual([...first.compactedIds, ...result.compactedIds], ['1', '2', '3']);
  const summary = result.summaries['2025-01-01']['a::b'];
  assert.deepEqual([summary.starts, summary.completes, summary.earlySkips], [1, 1, 1]);
  assert.equal(summary.startPickers.radio, 1);
  assert.equal(summary.earlySkipPickers.radio, 1);
  const restored = summariesToEvents(result.summaries);
  assert.deepEqual(restored.map(e => [e.eventType, e.sourceType, e.pickedBy]), events.slice(0, 3).map(e => [e.eventType, e.sourceType, e.pickedBy]));
  assert.deepEqual(compactPlaybackBatch(result.summaries, events.slice(0, 1)).summaries, result.summaries);
});

test('newest query uses indexed reverse order and limit', async () => {
  const calls = [];
  const data = Array.from({ length: 8 }, (_, i) => ({ createdAt: i }));
  const table = { orderBy(index) { calls.push(index); return { reverse() { calls.push('reverse'); return { limit(n) { calls.push(n); return { toArray: async () => data.slice().reverse().slice(0, n) }; } }; } }; } };
  assert.deepEqual((await newestPlaybackEvents(table, 3)).map(row => row.createdAt), [5, 6, 7]);
  assert.deepEqual(calls, ['createdAt', 'reverse', 3]);
});

test('a batch writes summaries before deleting only represented IDs in one transaction', async () => {
  const rows = [{ eventId: '1', id: '1', songKey: 'a::b', eventType: 'playback-start', createdAt: '2025-01-01T00:00:00.000Z' }];
  const calls = [];
  const events = { where: () => ({ below: () => ({ filter: fn => ({ limit: () => ({ toArray: async () => rows.filter(fn) }) }) }) }), bulkDelete: async ids => calls.push(['delete', ids]) };
  const summaries = { bulkGet: async () => [], bulkPut: async data => calls.push(['put', data]) };
  const db = { playbackEvents: events, playbackSummaries: summaries, transaction: async (mode, first, second, fn) => { assert.equal(mode, 'rw'); assert.equal(first, events); assert.equal(second, summaries); return fn(); } };
  assert.equal(await compactRetentionBatch(db, '2025-07-01'), 1);
  assert.equal(calls[0][0], 'put');
  assert.deepEqual(calls[1], ['delete', ['1']]);
});
