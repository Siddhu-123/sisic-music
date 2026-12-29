import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeLibraryStats,
  computeListenedSeconds,
  dedupeDuplicateSongs,
  dedupeReadySongs,
  dedupeValidLibrarySongs,
} from './libraryStats.js';
import { compactPlaybackBatch, expandPlaybackSummaries } from './playbackRetention.js';
import { GEMMA2_MODEL, LEGACY_RECS_V4_MODEL, RECS_V4_MODEL } from './gemmaVectors.js';

describe('libraryStats', () => {
  it('dedupes library and ready songs by songKey and excludes deleted and duplicate tracks', () => {
    const librarySongs = [
      { songKey: 'a::1', track: 'One', artist: 'A', driveFileId: 'f1' },
      { songKey: 'a::1', track: 'One', artist: 'A', driveFileId: 'f1-dup-row' },
      { songKey: 'b::2', track: 'Two', artist: 'B', driveFileId: 'f2' },
      { songKey: 'c::3', track: 'Three', artist: 'C', driveFileId: 'f3' },
      { songKey: 'd::4', track: 'Four', artist: 'D', driveFileId: null },
      { songKey: 'e::5', track: 'Five', artist: 'E', driveFileId: 'f5', isDeleted: true },
      { songKey: 'f::6', track: 'Six', artist: 'F', driveFileId: 'f6', isDuplicate: true },
    ];
    const readySongs = librarySongs.filter(song => song.driveFileId);
    const duplicateSongs = [
      { songKey: 'c::3', track: 'Three', artist: 'C', driveFileId: 'f3' },
      { songKey: 'c::3', track: 'Three', artist: 'C', driveFileId: 'f3' },
      { songKey: 'b::2', track: 'Two', artist: 'B', driveFileId: 'f2' }, // deleted below
    ];
    const deletedSongKeys = new Set(['b::2']);
    const duplicateSongKeys = new Set(['c::3']);

    const gemmaVectors = new Map([
      ['a::1', { songKey: 'a::1', embeddingModel: RECS_V4_MODEL, dimensions: 4, packRevision: 'rev1', vector: [0.5, 0.5, 0.5, 0.5] }],
      ['b::2', { songKey: 'b::2', embeddingModel: RECS_V4_MODEL, dimensions: 4, packRevision: 'rev1', vector: [0.5, 0.5, 0.5, 0.5] }],
      ['c::3', { songKey: 'c::3', embeddingModel: RECS_V4_MODEL, dimensions: 4, packRevision: 'rev1', vector: [0.5, 0.5, 0.5, 0.5] }],
      ['d::4', { songKey: 'd::4', embeddingModel: RECS_V4_MODEL, dimensions: 4, packRevision: 'rev1', vector: [0.5, 0.5, 0.5, 0.5] }],
      ['stale::9', { songKey: 'stale::9', embeddingModel: RECS_V4_MODEL, dimensions: 4, packRevision: 'rev1', vector: [0.5, 0.5, 0.5, 0.5] }],
    ]);

    const stats = computeLibraryStats({
      librarySongs,
      readySongs,
      duplicateSongs,
      gemmaVectors,
      deletedSongKeys,
      duplicateSongKeys,
    });

    assert.deepEqual(stats, {
      library: 2, // a::1, d::4
      ready: 1,   // a::1 only
      duplicates: 1, // c::3 (deduped, excluding deleted b::2)
      analysed: 1, // only a::1 is both ready and in active space
    });
  });

  it('counts analysed only in the active audio space and rejects invalid or mismatched-model vectors', () => {
    const readySongs = [
      { songKey: 's1', track: 'S1', artist: 'A', driveFileId: 'f1' },
      { songKey: 's2', track: 'S2', artist: 'A', driveFileId: 'f2' },
      { songKey: 's3', track: 'S3', artist: 'A', driveFileId: 'f3' },
      { songKey: 's4', track: 'S4', artist: 'A', driveFileId: 'f4' },
    ];
    const gemmaVectors = new Map([
      ['s1', { songKey: 's1', embeddingModel: RECS_V4_MODEL, dimensions: 3, packRevision: 'r2', vector: [1, 0, 0] }],
      ['s2', { songKey: 's2', embeddingModel: LEGACY_RECS_V4_MODEL, dimensions: 3, packRevision: 'r2', vector: [0, 1, 0] }],
      ['s3', { songKey: 's3', embeddingModel: GEMMA2_MODEL, dimensions: 3, packRevision: 'r2', vector: [0, 0, 1] }],
      ['s4', { songKey: 's4', embeddingModel: RECS_V4_MODEL, dimensions: 3, packRevision: 'r1', vector: [NaN, 0, 1] }],
    ]);

    const stats = computeLibraryStats({ librarySongs: readySongs, readySongs, gemmaVectors });
    assert.equal(stats.ready, 4);
    assert.equal(stats.analysed, 2);
  });

  it('returns zero counts cleanly when inputs are empty', () => {
    assert.deepEqual(computeLibraryStats(), {
      library: 0,
      ready: 0,
      duplicates: 0,
      analysed: 0,
    });
    assert.deepEqual(dedupeValidLibrarySongs([]), []);
    assert.deepEqual(dedupeReadySongs([]), []);
    assert.deepEqual(dedupeDuplicateSongs([]), []);
  });

  it('dedupeReadySongs merges local metadata and preserves track collation without duplicates', () => {
    const collator = new Intl.Collator();
    const allSongsByKey = new Map([
      ['a::z', { songKey: 'a::z', track: 'Zebra', artist: 'A', playCount: 4 }],
      ['a::a', { songKey: 'a::a', track: 'Alpha', artist: 'A', playCount: 2 }],
    ]);
    const raw = [
      { songKey: 'a::z', track: 'Zebra', artist: 'A', driveFileId: 'f1' },
      { songKey: 'a::z', track: 'Zebra', artist: 'A', driveFileId: 'f2' },
      { songKey: 'a::a', track: 'Alpha', artist: 'A', driveFileId: 'f3' },
    ];
    const ready = dedupeReadySongs(raw, { allSongsByKey, collator });
    assert.deepEqual(ready.map(s => [s.songKey, s.playCount]), [
      ['a::a', 2],
      ['a::z', 4],
    ]);
  });

  it('computeListenedSeconds does not double-count pause events before completion and sums separate plays', () => {
    const songByKey = new Map([['k1', { songKey: 'k1', artist: 'Artist One' }]]);
    const events = [
      { songKey: 'k1', eventType: 'playback-start', positionSeconds: 0, createdAt: '2026-01-01T10:00:00Z' },
      { songKey: 'k1', eventType: 'playback-pause', positionSeconds: 60, createdAt: '2026-01-01T10:01:00Z' },
      { songKey: 'k1', eventType: 'playback-resume', positionSeconds: 60, createdAt: '2026-01-01T10:02:00Z' },
      { songKey: 'k1', eventType: 'playback-complete', positionSeconds: 200, createdAt: '2026-01-01T10:04:20Z' },
      // Second play of the same track
      { songKey: 'k1', eventType: 'playback-replay', positionSeconds: 0, createdAt: '2026-01-01T11:00:00Z' },
      { songKey: 'k1', eventType: 'playback-pause', positionSeconds: 45, createdAt: '2026-01-01T11:00:45Z' },
    ];

    const res = computeListenedSeconds(events, songByKey);
    assert.equal(res.totalSeconds, 245);
    assert.equal(res.byArtist['Artist One'], 245);
  });
});

it('selects the dominant ready vector space regardless of row order', () => {
  const readySongs = ['a', 'b', 'c'].map(songKey => ({ songKey, driveFileId: songKey }));
  const gemmaVectors = new Map([
    ['a', { embeddingModel: GEMMA2_MODEL, vector: [1, 0] }],
    ['b', { embeddingModel: RECS_V4_MODEL, vector: [1, 0] }],
    ['c', { embeddingModel: RECS_V4_MODEL, vector: [0, 1] }],
  ]);
  assert.equal(computeLibraryStats({ readySongs, gemmaVectors }).analysed, 2);
  assert.equal(computeLibraryStats({ readySongs, gemmaVectors, activeVectorModel: GEMMA2_MODEL }).analysed, 1);
});

it('computeListenedSeconds does not double count events present in both raw events and summaries', () => {
  const songByKey = new Map([['k1', { songKey: 'k1', artist: 'Artist One' }]]);
  const rawEvents = [
    { eventId: 'e1', songKey: 'k1', eventType: 'playback-start', positionSeconds: 0, createdAt: '2026-01-01T10:00:00Z' },
    { eventId: 'e2', songKey: 'k1', eventType: 'playback-complete', positionSeconds: 180, durationSeconds: 180, createdAt: '2026-01-01T10:03:00Z' },
  ];
  const { summaries } = compactPlaybackBatch({}, rawEvents);
  const overlap = [...rawEvents, ...expandPlaybackSummaries(summaries)];
  assert.equal(computeListenedSeconds(overlap, songByKey).totalSeconds, 180);
  assert.equal(computeListenedSeconds(rawEvents, songByKey, { playbackSummaries: summaries }).totalSeconds, 180);
});

it('computeListenedSeconds counts what sounded, not where the needle ended up', () => {
  const plays = [
    { songKey: 'a', artist: 'A', eventType: 'playback-start', createdAt: '2026-12-01T10:00:00Z', positionSeconds: 0, heardSeconds: 0 },
    { songKey: 'a', artist: 'A', eventType: 'playback-seek', createdAt: '2026-12-01T10:00:01Z', positionSeconds: 599, heardSeconds: 1 },
    { songKey: 'a', artist: 'A', eventType: 'playback-complete', createdAt: '2026-12-01T10:00:02Z', positionSeconds: 600, heardSeconds: 2 },
  ];
  assert.equal(computeListenedSeconds(plays).totalSeconds, 2);
  assert.deepEqual(computeListenedSeconds(plays).byArtist, { A: 2 });
});
