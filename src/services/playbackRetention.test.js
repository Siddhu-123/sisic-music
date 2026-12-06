import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactPlaybackBatch, newestPlaybackEvents, compactRetentionBatch, schedulePlaybackRetention, expandPlaybackSummaries } from './playbackRetention.js';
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

test('compaction keeps position and duration aliases used by listening statistics', () => {
  const event = { eventId: 'alias', songKey: 'a::b', eventType: 'playback-stop', createdAt: '2025-01-01T00:00:00.000Z', secondsPlayed: 42, duration: 180 };
  const result = compactPlaybackBatch({}, [event]);
  assert.deepEqual(result.compactedIds, ['alias']);
  const restored = summariesToEvents(result.summaries)[0];
  assert.equal(restored.positionSeconds, 42);
  assert.equal(restored.durationSeconds, 180);
});

test('compaction and expansion retain contextual source fields', () => {
  const event = { eventId: 'context', songKey: 'a::b', eventType: 'playback-start', createdAt: '2025-01-01T00:00:00.000Z', context: { timeBucket: 'night' }, sourceSurface: 'queue', source: 'playlist' };
  const { summaries } = compactPlaybackBatch({}, [event]);
  const restored = expandPlaybackSummaries(summaries)[0];
  assert.deepEqual(restored.context, event.context);
  assert.equal(restored.sourceSurface, event.sourceSurface);
  assert.equal(restored.source, event.source);
});

test('idle retention claims at most one run per day across schedules', async () => {
  const callbacks = [];
  const originalIdle = globalThis.requestIdleCallback;
  const originalNow = Date.now;
  let now = Date.parse('2026-01-01T00:00:00Z');
  let lastRun;
  let reads = 0;
  globalThis.requestIdleCallback = callback => callbacks.push(callback);
  Date.now = () => now;
  const metadata = { get: async () => lastRun, put: async row => { lastRun = row; } };
  const events = { where: () => ({ below: () => ({ filter: () => ({ limit: () => ({ toArray: async () => { reads += 1; return []; } }) }) }) }) };
  const db = { metadata, playbackEvents: events, playbackSummaries: {}, transaction: async (...args) => args.at(-1)() };
  try {
    schedulePlaybackRetention(db);
    await callbacks.shift()();
    schedulePlaybackRetention(db);
    await callbacks.shift()();
    assert.equal(reads, 1);
    now += 24 * 60 * 60 * 1000;
    schedulePlaybackRetention(db);
    await callbacks.shift()();
    assert.equal(reads, 2);
  } finally {
    globalThis.requestIdleCallback = originalIdle;
    Date.now = originalNow;
  }
});

test('listening time and play counts survive compaction and raw overlap', async () => {
  const { driveLogToEvents } = await import('./playbackLogSync.js');
  const { computeListenedSeconds } = await import('./libraryStats.js');
  const { resolveListeningTime, rankCoreArtists } = await import('./tastePassportService.js');
  const songs = [{ songKey: 'artist::track', artist: 'Artist', durationSeconds: 180, playCount: 0 }];
  const events = [
    { eventId: 's1', songKey: 'artist::track', eventType: 'playback-start', sessionId: 'one', createdAt: '2025-01-01T00:00:00Z' },
    { eventId: 'p1', songKey: 'artist::track', eventType: 'playback-pause', sessionId: 'one', positionSeconds: 60, durationSeconds: 180, createdAt: '2025-01-01T00:01:00Z' },
    { eventId: 'c1', songKey: 'artist::track', eventType: 'playback-complete', sessionId: 'one', positionSeconds: 180, durationSeconds: 180, createdAt: '2025-01-01T00:03:00Z' },
    { eventId: 's2', songKey: 'artist::track', eventType: 'playback-start', sessionId: 'two', createdAt: '2025-01-02T00:00:00Z' },
    { eventId: 'k2', songKey: 'artist::track', eventType: 'user-skip', sessionId: 'two', positionSeconds: 30, durationSeconds: 180, createdAt: '2025-01-02T00:00:30Z' },
  ];
  const { summaries } = compactPlaybackBatch({}, events);
  const stats = rows => ({
    seconds: computeListenedSeconds(rows, new Map(songs.map(song => [song.songKey, song]))).totalSeconds,
    time: resolveListeningTime({ events: rows, songs }),
    artists: rankCoreArtists(songs, rows),
    starts: rows.filter(row => row.eventType === 'playback-start').length,
    skips: rows.filter(row => row.eventType === 'user-skip').length,
  });
  const before = stats(events);
  assert.equal(before.seconds, 210);
  assert.deepEqual(stats(driveLogToEvents({ dailySummaries: summaries })), before);
  assert.deepEqual(stats(driveLogToEvents({ events, dailySummaries: summaries })), before);
});
