import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  evaluateReplay,
  markdownTable,
  parseCliArgs,
  reliabilityCalibration,
  rocAuc,
} from '../scripts/replay-eval.mjs';

const base = Date.parse('2026-01-01T12:00:00Z');
const event = (songKey, eventType, minutes, extra = {}) => ({
  songKey,
  eventType,
  createdAt: new Date(base + minutes * 60_000).toISOString(),
  pickedBy: 'user',
  durationSeconds: 200,
  ...extra,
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

test('reliabilityCalibration computes hand-verified ECE, MCE, Brier and bins', () => {
  const cal = reliabilityCalibration([0, 1, 1, 1], [0.05, 0.05, 0.85, 0.85], 10);
  assert.equal(cal.count, 4);
  assert.equal(cal.bins.length, 10);
  assert.ok(Math.abs(cal.ece - 0.3) < 1e-12);
  assert.ok(Math.abs(cal.mce - 0.45) < 1e-12);
  assert.ok(Math.abs(cal.brier - 0.2375) < 1e-12);
  assert.equal(cal.bins[0].count, 2);
  assert.ok(Math.abs(cal.bins[0].meanPredicted - 0.05) < 1e-12);
  assert.ok(Math.abs(cal.bins[0].empiricalRate - 0.5) < 1e-12);
  assert.ok(Math.abs(cal.bins[0].absError - 0.45) < 1e-12);
  assert.equal(cal.bins[8].count, 2);
  assert.equal(cal.bins[1].count, 0);
  assert.equal(cal.bins[1].meanPredicted, null);

  const boundary = reliabilityCalibration([1], [1.0], 10);
  assert.equal(boundary.bins[9].count, 1);
  assert.equal(boundary.ece, 0);

  const empty = reliabilityCalibration([], [], 10);
  assert.equal(empty.count, 0);
  assert.equal(empty.ece, null);
  assert.equal(empty.mce, null);
  assert.equal(empty.brier, null);
});

test('hand-computed Hit@10, Hit@60, NDCG@10, NDCG@60 and MRR across rank cutoffs', () => {
  // 65 songs with identical metadata tie on score and sort deterministically by songKey s01..s65.
  // Evaluating s62 -> s12 -> s02 hits ranks 62 (miss@60), 12 (hit@60, miss@10), and 2 (hit@10).
  const catalog = Array.from({ length: 65 }, (_, idx) => ({
    songKey: `s${String(idx + 1).padStart(2, '0')}`,
    artist: 'Same Artist',
    track: 'Same Track',
  }));
  const seq = [
    event('s62', 'playback-start', 0),
    event('s12', 'playback-start', 5),
    event('s02', 'playback-start', 10),
  ];
  const result = evaluateReplay({ songs: catalog, events: seq, warmup: 0 });
  const cur = result.variants.current;
  const expectedHit10 = 1 / 3;
  const expectedHit60 = 2 / 3;
  const expectedNdcg10 = (0 + 0 + 1 / Math.log2(2 + 1)) / 3;
  const expectedNdcg60 = (0 + 1 / Math.log2(12 + 1) + 1 / Math.log2(2 + 1)) / 3;
  const expectedMrr = (1 / 62 + 1 / 12 + 1 / 2) / 3;

  assert.equal(cur.queries, 3);
  assert.ok(Math.abs(cur.hitAt10 - expectedHit10) < 1e-12);
  assert.ok(Math.abs(cur.hitAt60 - expectedHit60) < 1e-12);
  assert.ok(Math.abs(cur.ndcgAt10 - expectedNdcg10) < 1e-12);
  assert.ok(Math.abs(cur.ndcgAt60 - expectedNdcg60) < 1e-12);
  assert.ok(Math.abs(cur.mrr - expectedMrr) < 1e-12);
});

test('replay is deterministic across event, song and vector permutations (including tied timestamps)', () => {
  const tiedEvents = [
    event('a', 'playback-start', 0, { id: 'e1' }),
    event('a', 'playback-complete', 0, { id: 'e2', positionSeconds: 200 }),
    event('b', 'playback-start', 2, { id: 'e3' }),
    event('b', 'user-skip', 3, { id: 'e4', positionSeconds: 5 }),
    event('c', 'playback-start', 4, { id: 'e5' }),
    event('c', 'playback-complete', 4, { id: 'e6', positionSeconds: 200 }),
  ];
  const ordered = evaluateReplay({
    events: tiedEvents,
    songs,
    vectors: { a: [1, 0, 0], b: [0, 1, 0] },
    warmup: 2,
  });
  const permuted = evaluateReplay({
    events: [tiedEvents[5], tiedEvents[1], tiedEvents[3], tiedEvents[0], tiedEvents[4], tiedEvents[2]],
    songs: [songs[2], songs[0], songs[1]],
    vectors: { b: [0, 1, 0], a: [1, 0, 0] },
    warmup: 2,
  });
  assert.deepEqual(permuted, ordered);
  for (const name of ['current', 'split']) {
    const result = ordered.variants[name];
    assert.ok(result.queries > 0);
    assert.ok(result.hitAt10 >= 0 && result.hitAt10 <= 1);
    assert.ok(result.hitAt60 >= result.hitAt10 && result.hitAt60 <= 1);
    assert.ok(result.ndcgAt10 >= 0 && result.ndcgAt10 <= 1);
    assert.ok(result.mrr >= 0 && result.mrr <= 1);
    assert.ok(result.top10VectoredShare >= 0 && result.top10VectoredShare <= 1);
    assert.ok(result.scoreDistribution.vectored);
    assert.ok(result.scoreDistribution.unvectored);
  }
  assert.equal(ordered.skipRiskCalibration.count, 2);
  assert.ok(Number.isFinite(ordered.skipRiskCalibration.ece));
});

test('the target, future events, and present-day song aggregates do not leak into earlier scores', () => {
  const prefix = history.slice(0, 2);
  const targetA = event('a', 'playback-start', 2);
  const targetB = event('b', 'playback-start', 2);
  const a = evaluateReplay({ events: [...prefix, targetA], songs, warmup: 2 });
  const b = evaluateReplay({ events: [...prefix, targetB], songs, warmup: 2 });
  const future = evaluateReplay({
    events: [
      ...prefix,
      targetA,
      event('b', 'user-skip', 3, { positionSeconds: 4 }),
      event('c', 'song-like', 4),
      { eventType: 'recommendation-shown', songKeys: ['a'], createdAt: new Date(base + 5 * 60_000).toISOString() },
    ],
    songs,
    warmup: 2,
  });
  const dirtySongs = songs.map(s => ({
    ...s,
    playCount: 999,
    playlistKeys: ['future-playlist'],
    lastPlayedAt: new Date(base + 99 * 60_000).toISOString(),
  }));
  const withDirtySongs = evaluateReplay({ events: [...prefix, targetA], songs: dirtySongs, warmup: 2 });

  for (const name of ['current', 'split']) {
    assert.deepEqual(a.variants[name].scoreDistribution, b.variants[name].scoreDistribution);
    assert.deepEqual(a.variants[name], future.variants[name]);
    assert.deepEqual(a.variants[name], withDirtySongs.variants[name]);
  }
});

test('single-class history has no skip-risk AUC', () => {
  const result = evaluateReplay({ events: history.filter(e => e.eventType !== 'user-skip'), songs, warmup: 0 });
  assert.equal(result.skipRiskAuc, null);
  assert.equal(result.skipRiskCalibration.count, 2);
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
    assert.equal(row.calibrationGap.catalogVectoredShare, 2 / 3);
    assert.equal(row.calibrationGap.top10ShareGap, 0);
  }
});

test('reports separately for targets and seeds with and without compatible vectors (calibration gap)', () => {
  const mixedSongs = [
    { songKey: 'v1', title: 'V1', artist: 'One', vector: [1, 0, 0], embeddingModel: 'fusion-v4' },
    { songKey: 'v2', title: 'V2', artist: 'Two', vector: [0, 1, 0], embeddingModel: 'fusion-v4' },
    { songKey: 'u1', title: 'U1', artist: 'Three' },
    // Incompatible embedding model/dimension must be treated as unvectored in the active space.
    { songKey: 'inc1', title: 'Inc1', artist: 'Four', vector: [1, 1], embeddingModel: 'legacy-other' },
  ];
  const seq = [
    event('v1', 'playback-start', 0),   // target: vectored, seed: noSeed
    event('u1', 'playback-start', 5),   // target: unvectored, seed: v1 (withVector)
    event('v2', 'playback-start', 10),  // target: vectored, seed: u1 (withoutVector)
    event('inc1', 'playback-start', 40), // >20m session gap -> seed: noSeed; target: withoutVector
  ];
  const result = evaluateReplay({ songs: mixedSongs, events: seq, warmup: 0 });
  assert.equal(result.vectorSpace.model, 'fusion-v4');
  assert.equal(result.vectorSpace.dimensions, 3);
  assert.equal(result.vectorSpace.vectoredSongs, 2);
  assert.equal(result.vectorSpace.unvectoredSongs, 2);

  const cur = result.variants.current;
  assert.equal(cur.byTargetVector.withVector.queries, 2);
  assert.equal(cur.byTargetVector.withoutVector.queries, 2);
  assert.equal(
    cur.byTargetVector.gap.mrr,
    cur.byTargetVector.withVector.mrr - cur.byTargetVector.withoutVector.mrr,
  );
  assert.equal(cur.bySeedVector.withVector.queries, 1);
  assert.equal(cur.bySeedVector.withoutVector.queries, 1);
  assert.equal(cur.bySeedVector.noSeed.queries, 2);
  assert.equal(
    cur.bySeedVector.gap.mrr,
    cur.bySeedVector.withVector.mrr - cur.bySeedVector.withoutVector.mrr,
  );
  assert.ok(cur.calibrationGap.meanScoreGap !== null);
  assert.ok(cur.calibrationGap.medianScoreGap !== null);

  const md = markdownTable(result);
  assert.match(md, /\| Variant \| Queries \|/);
  assert.match(md, /target:vectored/);
  assert.match(md, /seed:unvectored/);
  assert.match(md, /ECE:/);
  assert.match(md, /\| Bin \| Count \|/);
});

test('external vectors override song vectors and no-query metrics are null', () => {
  const result = evaluateReplay({ events: [history[0]], songs, vectors: { c: [0, 0, 1] }, warmup: 2 });
  for (const row of Object.values(result.variants)) {
    assert.equal(row.queries, 0);
    assert.equal(row.hitAt10, null);
    assert.equal(row.ndcgAt10, null);
    assert.equal(row.mrr, null);
    assert.equal(row.scoreDistribution.vectored.mean, null);
    assert.equal(row.calibrationGap.meanScoreGap, null);
  }
  const ready = evaluateReplay({ events: [history[0]], songs, vectors: { c: [0, 0, 1] }, warmup: 0 });
  assert.equal(ready.variants.current.scoreDistribution.vectored.count, 3);
  assert.equal(ready.variants.current.scoreDistribution.unvectored.count, 0);
  assert.equal(ready.variants.current.calibrationGap.meanScoreGap, null);
});

test('accepts Drive sisic-playback-log.json format with dailySummaries without double-counting', () => {
  const driveLog = {
    schemaVersion: 2,
    events: [
      { ...event('b', 'playback-start', 5), id: 'raw-b-start' },
      { ...event('c', 'playback-start', 10), id: 'raw-c-start' },
    ],
    dailySummaries: {
      '2025-12-31': {
        a: {
          starts: 2,
          userStarts: 2,
          completes: 1,
          earlySkips: 0,
          lateSkips: 0,
        },
      },
      '2026-01-01': {
        b: {
          starts: 1,
          userStarts: 1,
          represented: [
            { id: 'raw-b-start', kind: 'start', pickedBy: 'user', createdAt: new Date(base + 5 * 60_000).toISOString() },
          ],
        },
      },
    },
  };
  const result = evaluateReplay({ events: driveLog, songs, warmup: 0 });
  // 3 coarse legacy events from 2025-12-31 feed prior history only; only 2 raw starts are scored.
  assert.equal(result.syntheticHistoryEvents, 3);
  assert.equal(result.evaluationEvents, 2);
  assert.equal(result.variants.current.queries, 2);
});

test('coarse daily summary counts are deferred to end of day and do not leak into same-day queries', () => {
  const sameDayAfternoon = '2026-01-01T15:00:00.000Z';
  const nextDayMorning = '2026-01-02T10:00:00.000Z';
  const baseSummary = {
    '2026-01-01': {
      a: {
        starts: 1,
        userStarts: 1,
        represented: [
          { id: 'rep-a-afternoon', kind: 'start', pickedBy: 'user', createdAt: sameDayAfternoon },
        ],
      },
    },
  };
  const withCoarseCounts = {
    schemaVersion: 2,
    events: [],
    dailySummaries: {
      '2026-01-01': {
        ...baseSummary['2026-01-01'],
        b: { starts: 2, userStarts: 2, completes: 2 },
      },
    },
  };
  const withoutCoarseCounts = { schemaVersion: 2, events: [], dailySummaries: baseSummary };

  const sameDayWith = evaluateReplay({ events: withCoarseCounts, songs, warmup: 0 });
  const sameDayWithout = evaluateReplay({ events: withoutCoarseCounts, songs, warmup: 0 });
  assert.deepEqual(sameDayWith.variants, sameDayWithout.variants);
  assert.equal(sameDayWith.evaluationEvents, 1);
  assert.equal(sameDayWith.syntheticHistoryEvents, 4);

  const nextDayWith = evaluateReplay({
    events: { ...withCoarseCounts, events: [{ songKey: 'a', eventType: 'playback-start', pickedBy: 'user', createdAt: nextDayMorning }] },
    songs,
    warmup: 0,
  });
  const nextDayWithout = evaluateReplay({
    events: { ...withoutCoarseCounts, events: [{ songKey: 'a', eventType: 'playback-start', pickedBy: 'user', createdAt: nextDayMorning }] },
    songs,
    warmup: 0,
  });
  assert.notDeepEqual(nextDayWith.variants.current.scoreDistribution, nextDayWithout.variants.current.scoreDistribution);
});

test('represented summary entries without a source timestamp are treated as coarse history', () => {
  const afternoonRaw = { ...event('b', 'playback-start', 180), id: 'raw-b-afternoon' };
  const logWithUntimestampedRep = {
    schemaVersion: 2,
    events: [afternoonRaw],
    dailySummaries: {
      '2026-01-01': {
        a: {
          starts: 1,
          userStarts: 1,
          represented: [
            { id: 'rep-a-no-ts', kind: 'start', pickedBy: 'user' },
          ],
        },
      },
    },
  };
  const baseline = evaluateReplay({ events: [afternoonRaw], songs, warmup: 0 });
  const result = evaluateReplay({ events: logWithUntimestampedRep, songs, warmup: 0 });
  assert.equal(result.syntheticHistoryEvents, 1);
  assert.equal(result.evaluationEvents, 1);
  assert.equal(result.variants.current.queries, 1);
  assert.deepEqual(result.variants, baseline.variants);

  // Explicit noon source timestamps are real timestamps and remain scorable queries.
  const logWithExplicitNoon = {
    schemaVersion: 2,
    events: [afternoonRaw],
    dailySummaries: {
      '2026-01-01': {
        a: {
          starts: 1,
          userStarts: 1,
          represented: [
            { id: 'rep-a-noon', kind: 'start', pickedBy: 'user', createdAt: '2026-01-01T12:00:00.000Z' },
          ],
        },
      },
    },
  };
  const explicitResult = evaluateReplay({ events: logWithExplicitNoon, songs, warmup: 0 });
  assert.equal(explicitResult.syntheticHistoryEvents, 0);
  assert.equal(explicitResult.evaluationEvents, 2);
  assert.equal(explicitResult.variants.current.queries, 2);
});

test('accepts analytics export and int8 vector pack formats via CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sisic-replay-pack-'));
  const exportPath = join(dir, 'sisic-music-export.json');
  const packPath = join(dir, 'vectors-v4.json');
  const analyticsExport = {
    schemaVersion: 1,
    songs: [
      { songKey: 'a', artist: 'One', track: 'Alpha', playCount: 10 },
      { songKey: 'b', artist: 'Two', track: 'Beta', playCount: 0 },
    ],
    playbackEvents: [
      event('a', 'playback-start', 0),
      event('a', 'playback-complete', 1, { positionSeconds: 200 }),
      event('b', 'playback-start', 2),
      event('b', 'user-skip', 3, { positionSeconds: 5 }),
    ],
  };
  const vecA = Buffer.from(new Int8Array([100, 0, 0, 0]).buffer).toString('base64');
  const vecB = Buffer.from(new Int8Array([0, 100, 0, 0]).buffer).toString('base64');
  const vectorPack = {
    model: 'fusion-v4',
    dimensions: 4,
    songs: [
      { songKey: 'a', vectorI8: vecA, vectorScale: 0.01 },
      { songKey: 'b', vectorI8: vecB, vectorScale: 0.01 },
    ],
  };
  writeFileSync(exportPath, JSON.stringify(analyticsExport));
  writeFileSync(packPath, JSON.stringify(vectorPack));

  // Analytics export embeds songs, so --songs can be omitted when evaluating it directly.
  const run = spawnSync(
    process.execPath,
    ['scripts/replay-eval.mjs', '--events', exportPath, '--vectors', packPath, '--warmup', '1'],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.equal(output.vectorSpace.model, 'fusion-v4');
  assert.equal(output.vectorSpace.dimensions, 4);
  assert.equal(output.vectorSpace.vectoredSongs, 2);
  assert.equal(output.variants.current.queries, 1);
  assert.match(run.stderr, /\| Bin \| Count \|/);
});

test('CLI reads exports and writes JSON, a table and progress', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sisic-replay-test-'));
  const eventsPath = join(dir, 'events.json');
  const songsPath = join(dir, 'songs.json');
  const vectorsPath = join(dir, 'vectors.json');
  writeFileSync(eventsPath, JSON.stringify(history));
  writeFileSync(songsPath, JSON.stringify(songs));
  writeFileSync(vectorsPath, JSON.stringify({ c: [0, 0, 1] }));
  const run = spawnSync(
    process.execPath,
    ['scripts/replay-eval.mjs', '--events', eventsPath, '--songs', songsPath, '--vectors', vectorsPath, '--warmup', '2'],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.ok(output.variants.current.queries > 0);
  assert.match(run.stderr, /Replay .* events/);
  assert.match(run.stderr, /\| Variant \|/);
});

test('CLI --help prints usage and exits 0; bad inputs fail clearly', () => {
  const helpRun = spawnSync(process.execPath, ['scripts/replay-eval.mjs', '--help'], { encoding: 'utf8' });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /Usage: node scripts\/replay-eval\.mjs/);

  assert.throws(() => parseCliArgs([]), /Missing required option: --events/);
  assert.throws(() => parseCliArgs(['--events', 'e.json', '--bogus', '1']), /Unknown option/);
  assert.throws(() => parseCliArgs(['--events', 'e.json', '--warmup', '-1']), /non-negative integer/);
  assert.throws(() => parseCliArgs(['--events', 'e.json', '--warmup', '']), /non-negative integer/);
  assert.throws(() => parseCliArgs(['--events', 'e.json', '--profile-refresh', '0']), /positive integer/);

  assert.throws(() => evaluateReplay({ events: 'bad', songs }), /Events input must be/);
  assert.throws(() => evaluateReplay({ events: { unexpected: true }, songs }), /Events object must contain/);
  assert.throws(() => evaluateReplay({ events: [{ bad: true }], songs }), /index 0/);
  assert.throws(() => evaluateReplay({ events: [event('a', 'playback-start', 0), { bad: true }], songs }), /index 1/);
  assert.throws(
    () => evaluateReplay({
      events: [
        event('a', 'playback-start', 0),
        { bad: true },
        event('b', 'playback-start', 1),
        { songKey: 'b', createdAt: 'not-a-date' },
      ],
      songs,
    }),
    /indices 1.*3/,
  );
  assert.throws(
    () => evaluateReplay({ events: { events: [event('a', 'playback-start', 0), { songKey: 'b', createdAt: 'bad' }], dailySummaries: {} }, songs }),
    /index 1/,
  );
  assert.throws(() => evaluateReplay({ events: [], songs }), /No valid events/);
  assert.throws(() => evaluateReplay({ events: { events: [], dailySummaries: {} }, songs }), /No valid events/);
  assert.throws(() => evaluateReplay({ events: [], songs: [] }), /at least one non-deleted song/);
  assert.throws(() => evaluateReplay({ events: [], songs, vectors: 'bad' }), /Vectors input must be/);

  const dir = mkdtempSync(join(tmpdir(), 'sisic-replay-bad-'));
  const badJson = join(dir, 'bad.json');
  const validEvents = join(dir, 'events.json');
  writeFileSync(badJson, '{not-json');
  writeFileSync(validEvents, JSON.stringify(history));

  const badJsonRun = spawnSync(
    process.execPath,
    ['scripts/replay-eval.mjs', '--events', badJson, '--songs', badJson],
    { encoding: 'utf8' },
  );
  assert.notEqual(badJsonRun.status, 0);
  assert.match(badJsonRun.stderr, /Invalid JSON in --events/);

  const missingSongsRun = spawnSync(
    process.execPath,
    ['scripts/replay-eval.mjs', '--events', validEvents],
    { encoding: 'utf8' },
  );
  assert.notEqual(missingSongsRun.status, 0);
  assert.match(missingSongsRun.stderr, /Missing required option: --songs/);
});

test('equal-scoring candidates have a deterministic exact reciprocal rank', () => {
  const result = evaluateReplay({
    songs: [{ songKey: 'a' }, { songKey: 'b' }, { songKey: 'c' }],
    events: [event('b', 'playback-start', 0)],
    warmup: 0,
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

test('first post-warmup prediction reflects warmup history even when profileRefreshEvents exceeds warmup', () => {
  const bWarmup = [
    event('b', 'playback-start', 0),
    event('b', 'playback-complete', 1, { positionSeconds: 200 }),
    event('b', 'playback-start', 2),
  ];
  const noWarmup = [event('b', 'playback-start', 2)];
  const batched = evaluateReplay({ songs, events: bWarmup, warmup: 2, profileRefreshEvents: 20 });
  const exact = evaluateReplay({ songs, events: bWarmup, warmup: 2, profileRefreshEvents: 1 });
  const cold = evaluateReplay({ songs, events: noWarmup, warmup: 0, profileRefreshEvents: 20 });

  assert.deepEqual(batched.variants.current, exact.variants.current);
  // Without warmup, a and b tie on score and 'a' < 'b' puts target 'b' at rank 2 (MRR 0.5).
  assert.equal(cold.variants.current.mrr, 0.5);
  // Warmup completion of 'b' boosts 'b' to rank 1 (MRR 1) and raises vectored scores.
  assert.equal(batched.variants.current.mrr, 1);
  assert.ok(
    batched.variants.current.scoreDistribution.vectored.mean > cold.variants.current.scoreDistribution.vectored.mean,
  );
});
