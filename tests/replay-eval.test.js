import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateReplay, rocAuc } from '../scripts/replay-eval.mjs';

const base = Date.parse('2026-01-01T12:00:00Z');
const event = (songKey, eventType, minutes, extra = {}) => ({
  songKey, eventType, createdAt: new Date(base + minutes * 60_000).toISOString(),
  pickedBy: 'user', durationSeconds: 200, ...extra,
});
const songs = [
  { songKey: 'a', title: 'Alpha', artist: 'One', vector: [1, 0, 0] },
  { songKey: 'b', title: 'Beta', artist: 'Two', vector: [0, 1, 0] },
  { songKey: 'c', title: 'Gamma', artist: 'Three' },
];
const history = [
  event('a', 'playback-start', 0),
  event('a', 'playback-complete', 1, { positionSeconds: 200 }),
  event('b', 'playback-start', 2),
  event('b', 'user-skip', 3, { positionSeconds: 5 }),
  event('c', 'playback-start', 4),
  event('c', 'playback-complete', 5, { positionSeconds: 200 }),
];

test('AUC handles ordering, ties and missing outcome classes', () => {
  assert.equal(rocAuc([1, 0], [0.9, 0.1]), 1);
  assert.equal(rocAuc([1, 0], [0.1, 0.9]), 0);
  assert.equal(rocAuc([1, 0], [0.5, 0.5]), 0.5);
  assert.equal(rocAuc([1, 1], [0.5, 0.8]), null);
  assert.equal(rocAuc([], []), null);
});

test('replay is chronological and reports both variants and calibration', () => {
  const ordered = evaluateReplay({ events: history, songs, warmup: 2 });
  const shuffled = evaluateReplay({ events: [history[5], history[2], history[0], history[4], history[1], history[3]], songs, warmup: 2 });
  assert.deepEqual(shuffled, ordered);
  for (const name of ['current', 'split']) {
    const result = ordered.variants[name];
    assert.ok(result.queries > 0);
    assert.ok(result.hitAt10 >= 0 && result.hitAt10 <= 1);
    assert.ok(result.hitAt60 >= result.hitAt10 && result.hitAt60 <= 1);
    assert.ok(result.mrr >= 0 && result.mrr <= 1);
    assert.ok(result.top10VectoredShare >= 0 && result.top10VectoredShare <= 1);
    assert.ok(result.scoreDistribution.vectored);
    assert.ok(result.scoreDistribution.unvectored);
  }
});

test('the target and future events do not change scores at the prediction point', () => {
  const prefix = history.slice(0, 2);
  const targetA = event('a', 'playback-start', 2);
  const targetB = event('b', 'playback-start', 2);
  const a = evaluateReplay({ events: [...prefix, targetA], songs, warmup: 2 });
  const b = evaluateReplay({ events: [...prefix, targetB], songs, warmup: 2 });
  const future = evaluateReplay({ events: [...prefix, targetA, event('b', 'user-skip', 3, { positionSeconds: 4 })], songs, warmup: 2 });
  for (const name of ['current', 'split']) {
    assert.deepEqual(a.variants[name].scoreDistribution, b.variants[name].scoreDistribution);
    assert.deepEqual(a.variants[name], future.variants[name]);
  }
});

test('single-class history has no skip-risk AUC', () => {
  const result = evaluateReplay({ events: history.filter(e => e.eventType !== 'user-skip'), songs, warmup: 0 });
  assert.equal(result.skipRiskAuc, null);
});

test('one prediction scores all candidates and separates missing vectors', () => {
  const result = evaluateReplay({ events: [event('b', 'playback-start', 0)], songs, warmup: 0 });
  for (const row of Object.values(result.variants)) {
    assert.equal(row.queries, 1);
    assert.equal(row.hitAt10, 1);
    assert.equal(row.hitAt60, 1);
    assert.ok(row.mrr > 0 && row.mrr <= 1);
    assert.equal(row.scoreDistribution.vectored.count, 2);
    assert.equal(row.scoreDistribution.unvectored.count, 1);
    assert.equal(row.top10VectoredShare, 2 / 3);
  }
});

test('external vectors override song vectors and no-query metrics are null', () => {
  const result = evaluateReplay({ events: [history[0]], songs, vectors: { c: [0, 0, 1] }, warmup: 2 });
  for (const row of Object.values(result.variants)) {
    assert.equal(row.queries, 0);
    assert.equal(row.hitAt10, null);
    assert.equal(row.mrr, null);
    assert.equal(row.scoreDistribution.vectored.mean, null);
  }
  const ready = evaluateReplay({ events: [history[0]], songs, vectors: { c: [0, 0, 1] }, warmup: 0 });
  assert.equal(ready.variants.current.scoreDistribution.vectored.count, 3);
  assert.equal(ready.variants.current.scoreDistribution.unvectored.count, 0);
});


test('CLI reads exports and writes JSON, a table and progress', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sisic-replay-test-'));
  const eventsPath = join(dir, 'events.json');
  const songsPath = join(dir, 'songs.json');
  const vectorsPath = join(dir, 'vectors.json');
  writeFileSync(eventsPath, JSON.stringify(history));
  writeFileSync(songsPath, JSON.stringify(songs));
  writeFileSync(vectorsPath, JSON.stringify({ c: [0, 0, 1] }));
  const run = spawnSync(process.execPath, ['scripts/replay-eval.mjs', '--events', eventsPath, '--songs', songsPath, '--vectors', vectorsPath, '--warmup', '2'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.ok(output.variants.current.queries > 0);
  assert.match(run.stderr, /Replay .* events/);
  assert.match(run.stderr, /\| Variant \|/);
});

test('equal-scoring candidates have a deterministic exact reciprocal rank', () => {
  const result = evaluateReplay({
    songs: [{ songKey: 'a' }, { songKey: 'b' }, { songKey: 'c' }],
    events: [event('b', 'playback-start', 0)], warmup: 0,
  });
  assert.equal(result.variants.current.queries, 1);
  assert.equal(result.variants.current.mrr, 0.5);
});

test('a completion without a recorded start is a replay target', () => {
  const result = evaluateReplay({ songs, events: [event('a', 'playback-complete', 0)], warmup: 0 });
  assert.equal(result.variants.current.queries, 1);
});

test('recommendation-shown events without a songKey affect later scores', () => {
  const shown = { eventType: 'recommendation-shown', songKeys: ['a'], createdAt: new Date(base).toISOString(), surface: 'radio' };
  const target = event('b', 'playback-start', 1);
  const without = evaluateReplay({ events: [target], songs, warmup: 0 });
  const withExposure = evaluateReplay({ events: [shown, target], songs, warmup: 0 });
  assert.notDeepEqual(withExposure.variants.current.scoreDistribution, without.variants.current.scoreDistribution);
});

test('different skip kinds can change the split variant scores', () => {
  const sequence = [event('a', 'user-skip', 0, { positionSeconds: 5 }), event('b', 'user-skip', 1, { positionSeconds: 80 }), event('c', 'playback-start', 2)];
  const result = evaluateReplay({ songs, events: sequence, warmup: 2 });
  assert.notDeepEqual(result.variants.current.scoreDistribution.vectored, result.variants.split.scoreDistribution.vectored);
});
