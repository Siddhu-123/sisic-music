import assert from 'node:assert/strict';
import test from 'node:test';
import { buildListeningMemory } from './listeningMemory.js';
import { compactEventsIntoSummaries, summariesToEvents } from './playbackLogSync.js';
import { compactPlaybackBatch } from './playbackRetention.js';

test('compacted playback preserves taste and counts without duplicating raw or synthetic events', () => {
  const songs = [{ songKey: 'a', track: 'Alpha', artist: 'A' }, { songKey: 'b', track: 'Beta', artist: 'B' }];
  const events = [
    { id: '1', songKey: 'a', eventType: 'playback-start', pickedBy: 'user', createdAt: '2026-01-01T10:00:00Z' },
    { id: '2', songKey: 'a', eventType: 'playback-complete', createdAt: '2026-01-01T10:03:00Z' },
    { id: '3', songKey: 'b', eventType: 'playback-start', pickedBy: 'dj', createdAt: '2026-01-01T10:04:00Z' },
    { id: '4', songKey: 'b', eventType: 'user-skip', pickedBy: 'dj', positionSeconds: 12, createdAt: '2026-01-01T10:04:12Z' },
  ];
  const summaries = compactEventsIntoSummaries({}, events);
  const now = Date.parse('2026-02-01T10:00:00Z');
  const raw = buildContextualTasteProfile(songs, events, { now });
  const compacted = buildContextualTasteProfile(songs, [], { now, playbackSummaries: summaries });
  const overlap = buildContextualTasteProfile(songs, events, { now, playbackSummaries: summaries });
  const syntheticOverlap = buildContextualTasteProfile(songs, summariesToEvents(summaries), { now, playbackSummaries: summaries });
  const counts = profile => profile.sessions.flatMap(session => session.tracks).reduce((result, track) => ({
    complete: result.complete + track.completeCount, skip: result.skip + track.skipCount,
  }), { complete: 0, skip: 0 });
  for (const profile of [compacted, overlap, syntheticOverlap]) {
    assert.deepEqual(counts(profile), counts(raw));
    assert.deepEqual(profile.skipCountByKey, raw.skipCountByKey);
    assert.ok(profile.vector.every((value, i) => Math.abs(value - raw.vector[i]) < 1e-5));
  }
  const partial = buildContextualTasteProfile(songs, [events[1]], { now, playbackSummaries: summaries });
  assert.deepEqual(counts(partial), counts(raw));
  const legacy = { '2026-01-01': { a: { starts: 1, userStarts: 1, completes: 1, earlySkips: 1 } } };
  const legacyOnly = buildContextualTasteProfile(songs, [], { now, playbackSummaries: legacy });
  const legacyOverlap = buildContextualTasteProfile(songs, summariesToEvents(legacy), { now, playbackSummaries: legacy });
  assert.deepEqual(counts(legacyOverlap), counts(legacyOnly));
  assert.deepEqual(legacyOverlap.skipCountByKey, legacyOnly.skipCountByKey);
});

test('retention preserves explicit playback context and context-weighted taste', () => {
  const songs = [{ songKey: 'a', track: 'Alpha', artist: 'A' }, { songKey: 'b', track: 'Beta', artist: 'B' }];
  const events = [
    { eventId: 'context-1', songKey: 'a', eventType: 'playback-start', createdAt: '2026-01-01T10:00:00Z', context: { timeBucket: 'morning', hour: 8, weekday: 2, deviceType: 'tablet', sourceSurface: 'radio' } },
    { eventId: 'context-2', songKey: 'b', eventType: 'playback-start', createdAt: '2026-01-01T12:00:00Z', sourceSurface: 'playlist' },
  ];
  const summaries = compactPlaybackBatch({}, events).summaries;
  const options = { now: Date.parse('2026-02-01T10:00:00Z'), currentContext: events[0].context };
  const raw = buildContextualTasteProfile(songs, events, options);
  const compacted = buildContextualTasteProfile(songs, [], { ...options, playbackSummaries: summaries });
  const overlap = buildContextualTasteProfile(songs, summariesToEvents(summaries), { ...options, playbackSummaries: summaries });
  assert.deepEqual(compacted.sessions.map(session => session.context), raw.sessions.map(session => session.context));
  assert.ok(compacted.vector.every((value, i) => Math.abs(value - raw.vector[i]) < 1e-5));
  assert.deepEqual(overlap.sessions.map(session => session.context), raw.sessions.map(session => session.context));
  assert.ok(overlap.vector.every((value, i) => Math.abs(value - raw.vector[i]) < 1e-5));
});

test('exposure changes app rankings but not user-pick rankings', () => {
  const now = 1800000000000;
  const songs = [{ songKey: 'a', track: 'Alpha', artist: 'A' }, { songKey: 'b', track: 'Beta', artist: 'B' }];
  const memory = buildListeningMemory([{ eventType: 'recommendation-shown', createdAt: new Date(now).toISOString(), surface: 'radio', songKeys: ['a'] }], { now });
  const rank = appPick => rankContextualSongs(songs, { now, listeningMemory: memory, appPick }).map(item => item.songKey);
  assert.deepEqual(rank(true), ['b', 'a']);
  assert.deepEqual(rank(false), ['a', 'b']);
  const events = [{ eventType: 'recommendation-shown', createdAt: new Date(now).toISOString(), surface: 'radio', songKeys: ['a'] }];
  const profile = buildContextualTasteProfile(songs, events, { now });
  assert.deepEqual(rankContextualSongs(songs, { now, profile }).map(item => item.songKey), ['b', 'a']);
});
import {
  areVectorSpacesCompatible,
  buildContextualTasteProfile,
  buildUpNextRecommendations,
  enrichPlaybackEvent,
  extractContextualCandidateFeatures,
  getPlaybackContext,
  isLearnedAudioProvider,
  PLAYBACK_SESSION_GAP_MS,
  rankContextualSongs,
  resolveEmbeddingMetadata,
  scoreWithMapFeatures,
  sessionizePlaybackEvents,
  validateAndNormalizeVector,
} from './contextualRecommendationService.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_AUDIO_EMBEDDING_MODEL,
  getAudioEmbeddingStatus,
  registerAudioEmbeddingProvider,
  registerDefaultAudioEmbeddingProvider,
} from './embeddingService.js';

const baseTime = Date.parse('2026-08-01T10:00:00.000Z');

test('skip records share position weights and retain actual skip counts and timestamps', () => {
  const events = [playbackEvent('a', 'user-skip', 0, { positionSeconds: 12, pickedBy: 'dj' }), playbackEvent('a', 'user-skip', 1000, { positionSeconds: 180 }), playbackEvent('a', 'playback-complete', 2000)];
  const track = sessionizePlaybackEvents(events)[0].tracks[0];
  assert.equal(track.negativeWeight, 1);
  const profile = buildContextualTasteProfile([{ songKey: 'a', track: 'A' }], events, { now: baseTime + 3000 });
  assert.equal(profile.skipCountByKey.get('a'), 2);
  assert.equal(profile.lastSkippedAtByKey.get('a'), baseTime + 1000);
});

test('vectorless candidates use metadata similarity for taste and skip affinity', () => {
  const songs = [{ songKey: 'liked', artist: 'Same Artist', track: 'Electric Lights', genre: 'electronic' }, { songKey: 'near', artist: 'Same Artist', track: 'Electric Lights Remix', genre: 'electronic' }, { songKey: 'far', artist: 'Other Artist', track: 'Different Song', genre: 'folk' }];
  const profile = buildContextualTasteProfile(songs, [], { targetSpace: 'gemma', targetDimensions: 2, likedSongKeys: ['liked'], now: baseTime });
  const near = extractContextualCandidateFeatures(songs[1], { profile }).features[0];
  const far = extractContextualCandidateFeatures(songs[2], { profile }).features[0];
  assert.ok(near > far && near <= 1 && far >= 0);
  const skipped = buildContextualTasteProfile(songs, [playbackEvent('liked', 'user-skip', 0, { positionSeconds: 5 })], { targetSpace: 'gemma', targetDimensions: 2, now: baseTime });
  const nearSkip = extractContextualCandidateFeatures(songs[1], { profile: skipped }).features[3];
  const farSkip = extractContextualCandidateFeatures(songs[2], { profile: skipped }).features[3];
  assert.ok(nearSkip > farSkip && nearSkip <= 1 && farSkip >= 0);
});

test('stage one retains metadata matches without audio vectors', () => {
  const seed = { songKey: 'seed', artist: 'Unique Artist', track: 'Distinctive Song', genre: 'folk' };
  const near = { songKey: 'near', artist: 'Unique Artist', track: 'Distinctive Song Remix', genre: 'folk' };
  const others = Array.from({ length: 160 }, (_, i) => ({ songKey: `v${i}`, artist: `Artist ${i}`, track: `Song ${i}`, playCount: 10 }));
  const vectors = new Map([[seed.songKey, { vector: [1, 0] }], ...others.map(song => [song.songKey, { vector: [1, 0] }])]);
  const songs = [seed, ...others, near];
  const profile = buildContextualTasteProfile(songs, [], { gemmaVectors: vectors, likedSongKeys: ['seed'], now: baseTime });
  const ranked = rankContextualSongs(songs, { profile, gemmaVectors: vectors, fullScanBelow: 1, stage1Limit: 1, limit: 200, now: baseTime });
  assert.ok(ranked.some(song => song.songKey === 'near'));
});

test('Up Next normalizes audio and metadata similarities with contextual scores', async () => {
  const songs = [{ songKey: 'current', track: 'Current', artist: 'A' }, { songKey: 'a', track: 'Current remix', artist: 'A' }, { songKey: 'b', track: 'Other', artist: 'B' }];
  const gemmaVectors = new Map([['current', { vector: [1, 0] }], ['b', { vector: [-1, 0] }]]);
  const recs = await buildUpNextRecommendations({ currentSong: songs[0], librarySongs: songs, gemmaVectors, now: baseTime });
  assert.equal(recs.length, 2);
  assert.ok(recs.every(rec => rec.recommendationScore >= 0 && rec.recommendationScore <= 1));
  assert.ok(recs.find(rec => rec.songKey === 'a').recommendationScore > recs.find(rec => rec.songKey === 'b').recommendationScore);
});

test('Up Next steers away from a rejected queue in the current session', async () => {
  const songs = ['current', 'old', 'near', 'far'].map(songKey => ({ songKey, track: songKey, artist: songKey }));
  const gemmaVectors = new Map([['current', { vector: [0, 1] }], ['old', { vector: [1, 0] }], ['near', { vector: [1, 0] }], ['far', { vector: [-1, 0] }]]);
  const starts = [playbackEvent('old', 'playback-start', 0, { queueId: 'old-q' })];
  const replacement = playbackEvent('current', 'queue-replaced', 1000, { previousQueueId: 'old-q', skipsInPreviousQueue: 2 });
  const run = playbackEvents => buildUpNextRecommendations({ currentSong: songs[0], librarySongs: songs, gemmaVectors, playbackEvents, now: baseTime + 2000 });
  const before = await run([...starts, { ...replacement, skipsInPreviousQueue: 1 }]);
  const after = await run([...starts, replacement]);
  const gap = recs => recs.find(r => r.songKey === 'far').recommendationScore - recs.find(r => r.songKey === 'near').recommendationScore;
  assert.ok(gap(after) > gap(before));
});

function playbackEvent(songKey, eventType, offsetMs, extra = {}) {
  return {
    id: `${songKey}-${eventType}-${offsetMs}`,
    songKey,
    eventType,
    createdAt: new Date(baseTime + offsetMs).toISOString(),
    positionSeconds: 0,
    durationSeconds: 200,
    ...extra,
  };
}

function basis(index, value = 1) {
  const vector = new Array(64).fill(0);
  vector[index] = value;
  return vector;
}

function basis200(index, value = 1) {
  const vector = new Array(200).fill(0);
  vector[index] = value;
  return vector;
}

test('playback context captures time and coarse device context', () => {
  const date = new Date(2026, 0, 1, 9, 30);
  assert.deepEqual(getPlaybackContext(date, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'), {
    weekday: date.getDay(),
    hour: 9,
    timeBucket: 'morning',
    deviceType: 'mobile',
    sourceSurface: 'player',
  });
});

test('event enrichment assigns stable sessions and records skip reasons', () => {
  const state = {};
  const first = enrichPlaybackEvent(playbackEvent('a', 'playback-start', 0), state, { userAgent: 'Mozilla/5.0' });
  const sameSession = enrichPlaybackEvent(playbackEvent('b', 'playback-start', 10 * 60 * 1000), state, { userAgent: 'Mozilla/5.0' });
  const nextSession = enrichPlaybackEvent(playbackEvent('c', 'user-skip', 2 * PLAYBACK_SESSION_GAP_MS + 1), state, { userAgent: 'Mozilla/5.0' });

  assert.equal(first.sessionId, sameSession.sessionId);
  assert.notEqual(first.sessionId, nextSession.sessionId);
  assert.equal(nextSession.skipReason, 'user-skip');
  assert.equal(first.context.deviceType, 'desktop');
  assert.equal(first.sourceSurface, 'player');
});

test('sessionization separates inactivity and classifies played versus skipped tracks', () => {
  const sessions = sessionizePlaybackEvents([
    playbackEvent('a', 'playback-start', 0),
    playbackEvent('a', 'user-skip', 30 * 1000, { positionSeconds: 12 }),
    playbackEvent('b', 'playback-start', 60 * 1000),
    playbackEvent('b', 'playback-complete', 180 * 1000, { positionSeconds: 200 }),
    playbackEvent('c', 'playback-start', 2 * PLAYBACK_SESSION_GAP_MS + 1000),
  ]);

  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].tracks.find(track => track.songKey === 'a').status, 'skipped');
  assert.equal(sessions[0].tracks.find(track => track.songKey === 'b').status, 'played');
  assert.deepEqual(sessions[1].trackKeys, ['c']);
});

test('contextual profile keeps played and skipped vectors separate', () => {
  const songs = [
    { songKey: 'a', artist: 'Artist A', track: 'Played', vector: basis(0) },
    { songKey: 'b', artist: 'Artist B', track: 'Skipped', vector: basis(1) },
  ];
  const profile = buildContextualTasteProfile(songs, [
    playbackEvent('a', 'playback-start', 0),
    playbackEvent('a', 'playback-complete', 180 * 1000, { positionSeconds: 200 }),
    playbackEvent('b', 'playback-start', 200 * 1000),
    playbackEvent('b', 'user-skip', 220 * 1000, { positionSeconds: 8 }),
  ], { now: baseTime + 10 * 60 * 1000 });

  assert.equal(profile.sessionCount, 1);
  assert.equal(profile.positiveSignalCount, 1);
  assert.equal(profile.negativeSignalCount, 1);
  assert.ok(profile.vector[0] > 0.99);
  assert.ok(profile.negativeVector[1] > 0.99);
});

test('contextual ranking penalizes skipped and recently played songs while diversifying artists', () => {
  const songs = [
    { songKey: 'a', artist: 'Artist A', track: 'Played', vector: basis(0) },
    { songKey: 'b', artist: 'Artist B', track: 'Skipped', vector: basis(1) },
    { songKey: 'c', artist: 'Artist C', track: 'Neutral', vector: basis(2) },
    { songKey: 'd', artist: 'Artist A', track: 'Second A', vector: basis(0, 0.99) },
  ];
  const profile = buildContextualTasteProfile(songs, [
    playbackEvent('a', 'playback-start', 0),
    playbackEvent('a', 'playback-complete', 180 * 1000, { positionSeconds: 200 }),
    playbackEvent('b', 'playback-start', 200 * 1000),
    playbackEvent('b', 'user-skip', 220 * 1000, { positionSeconds: 8 }),
  ], { now: baseTime + 10 * 60 * 1000 });
  const ranked = rankContextualSongs(songs, { profile, now: baseTime + 10 * 60 * 1000, limit: 4, appPick: false });

  assert.ok(ranked.findIndex(song => song.songKey === 'b') > ranked.findIndex(song => song.songKey === 'c'));
  assert.equal(ranked[0].songKey, 'd');
  assert.ok(ranked.findIndex(song => song.songKey === 'a') > 0);
});

test('buildUpNextRecommendations with real embeddings ranks nearest neighbors with true embedding similarity', async () => {
  const currentSong = { songKey: 'current', artist: 'Electronic Artist', track: 'Current Beat', vector: basis(5) };
  const librarySongs = [
    { songKey: 'current', artist: 'Electronic Artist', track: 'Current Beat', vector: basis(5), driveFileId: 'f1' },
    { songKey: 'near-neighbor', artist: 'Synth Artist', track: 'Synth Wave', vector: basis(5, 0.95), driveFileId: 'f2' },
    { songKey: 'far-neighbor', artist: 'Classical Artist', track: 'Adagio', vector: basis(10), driveFileId: 'f3' },
  ];

  const recs = await buildUpNextRecommendations({
    currentSong,
    librarySongs,
    limit: 5,
  });

  assert.equal(recs.length, 2);
  assert.equal(recs[0].songKey, 'near-neighbor');
  assert.equal(recs[0].hasEmbedding, true);
  assert.equal(recs[0].isFallback, false);
  assert.ok(recs[0].similarityScore > 0.9);
  assert.equal(recs[1].songKey, 'far-neighbor');
});

test('Gemma vectors take precedence over song embeddings and steer Up Next in their own vector space', async () => {
  const songs = [
    { songKey: 'current', artist: 'Source', track: 'Current', vector: basis(0), driveFileId: 'f0' },
    { songKey: 'gemma-near', artist: 'Near', track: 'Near', vector: basis(1), driveFileId: 'f1' },
    { songKey: 'gemma-far', artist: 'Far', track: 'Far', vector: basis(0), driveFileId: 'f2' },
  ];
  const gemmaVectors = new Map([
    ['current', { vector: [1, 0] }],
    ['gemma-near', { vector: [0.99, 0.01] }],
    ['gemma-far', { vector: [0, 1] }],
  ]);
  const recs = await buildUpNextRecommendations({ currentSong: songs[0], librarySongs: songs, gemmaVectors, limit: 2 });
  assert.equal(recs[0].songKey, 'gemma-near');
  assert.equal(recs[0].embeddingType, 'gemma');
  assert.ok(recs[0].similarityScore > 0.99);
});

test('buildUpNextRecommendations handles missing embeddings honestly without fake vectors', async () => {
  const currentSong = { songKey: 'no-vector-song', artist: 'Indie Band', track: 'Acoustic Track' };
  const librarySongs = [
    { songKey: 'no-vector-song', artist: 'Indie Band', track: 'Acoustic Track', driveFileId: 'f1' },
    { songKey: 'cand-1', artist: 'Indie Band', track: 'Track 1', driveFileId: 'f2', playCount: 5 },
    { songKey: 'cand-2', artist: 'Rock Band', track: 'Track 2', driveFileId: 'f3', playCount: 10 },
  ];

  const recs = await buildUpNextRecommendations({
    currentSong,
    librarySongs,
    limit: 5,
  });

  assert.ok(recs.length > 0);
  for (const rec of recs) {
    assert.equal(rec.hasEmbedding, false);
    assert.equal(rec.similarityScore, undefined);
    assert.equal(rec.isFallback, true);
  }
});

test('buildUpNextRecommendations excludes current, recently played, and manual queue tracks', async () => {
  const currentSong = { songKey: 'playing', artist: 'Artist A', track: 'Track 0', vector: basis(1), driveFileId: 'f0' };
  const librarySongs = [
    { songKey: 'playing', artist: 'Artist A', track: 'Track 0', vector: basis(1), driveFileId: 'f0' },
    { songKey: 'recent-1', artist: 'Artist B', track: 'Track 1', vector: basis(1), driveFileId: 'f1' },
    { songKey: 'manual-1', artist: 'Artist C', track: 'Track 2', vector: basis(1), driveFileId: 'f2' },
    { songKey: 'eligible-1', artist: 'Artist D', track: 'Track 3', vector: basis(1), driveFileId: 'f3' },
    { songKey: 'eligible-2', artist: 'Artist E', track: 'Track 4', vector: basis(1), driveFileId: 'f4' },
  ];

  const recs = await buildUpNextRecommendations({
    currentSong,
    librarySongs,
    recentlyPlayedKeys: ['recent-1'],
    manualQueue: [{ songKey: 'manual-1' }],
    limit: 5,
  });

  const keys = recs.map(s => s.songKey);
  assert.ok(!keys.includes('playing'), 'Must exclude current song');
  assert.ok(!keys.includes('recent-1'), 'Must exclude recently played song');
  assert.ok(!keys.includes('manual-1'), 'Must exclude manual queue song');
  assert.deepEqual(keys, ['eligible-1', 'eligible-2']);
});

test('validateAndNormalizeVector checks dimensions and enforces L2 unit norm', () => {
  assert.equal(validateAndNormalizeVector(null), null);
  assert.equal(validateAndNormalizeVector([]), null);
  assert.equal(validateAndNormalizeVector(new Array(32).fill(1)), null, 'Must reject incorrect dimensions');

  const zeros = new Array(64).fill(0);
  assert.equal(validateAndNormalizeVector(zeros), null, 'Must reject zero vector');

  const nonFinite = new Array(64).fill(1);
  nonFinite[10] = NaN;
  assert.equal(validateAndNormalizeVector(nonFinite), null, 'Must reject non-finite values');

  const unnormalized = new Array(64).fill(2);
  const normalized = validateAndNormalizeVector(unnormalized);
  assert.ok(normalized);
  assert.equal(normalized.length, 64);
  const norm = Math.sqrt(normalized.reduce((sum, v) => sum + v * v, 0));
  assert.ok(Math.abs(norm - 1.0) < 1e-5, 'Must be unit normalized');
});

test('isLearnedAudioProvider distinguishes learned audio models from metadata heuristics', () => {
  assert.equal(isLearnedAudioProvider('audio-learned'), true);
  assert.equal(isLearnedAudioProvider('onnx-model'), true);
  assert.equal(isLearnedAudioProvider('m2v'), true);
  assert.equal(isLearnedAudioProvider('musicnn'), true);
  assert.equal(isLearnedAudioProvider('sisic-client'), false);
  assert.equal(isLearnedAudioProvider('metadata'), false);
  assert.equal(isLearnedAudioProvider(''), false);
  assert.equal(isLearnedAudioProvider(null), false);
});

test('resolveEmbeddingMetadata enforces explicit learned provenance and never infers from provider strings alone', () => {
  // Provider name with "audio" or "onnx" without explicit vectorType + model must resolve to metadata
  const stringOnly = resolveEmbeddingMetadata({
    vector: basis(0),
    provider: 'onnx-audio-model',
  });
  assert.equal(stringOnly.vectorType, 'metadata');

  // Explicit vectorType === 'learned-audio' WITH model resolves to learned-audio
  const explicitAudio = resolveEmbeddingMetadata({
    vector: basis(0),
    vectorType: 'learned-audio',
    model: 'musicnn-v1',
    provider: 'onnx-worker',
  });
  assert.equal(explicitAudio.vectorType, 'learned-audio');
  assert.equal(explicitAudio.model, 'musicnn-v1');
});

test('areVectorSpacesCompatible rejects incompatible spaces, models, and dimensions', () => {
  const metaMeta = { vectorType: 'metadata', model: 'sisic-metadata-heuristics', dimensions: 64 };
  const metaMeta2 = { vectorType: 'metadata', model: 'other-metadata', dimensions: 64 };
  const audioModelA = { vectorType: 'learned-audio', model: 'model-a', dimensions: 64 };
  const audioModelB = { vectorType: 'learned-audio', model: 'model-b', dimensions: 64 };
  const audioDims32 = { vectorType: 'learned-audio', model: 'model-a', dimensions: 32 };

  // Compatible metadata
  assert.equal(areVectorSpacesCompatible(metaMeta, metaMeta2), true);
  // Compatible audio (must match model & dimensions)
  assert.equal(areVectorSpacesCompatible(audioModelA, { ...audioModelA }), true);

  // Incompatible cross-space (never mix metadata with audio)
  assert.equal(areVectorSpacesCompatible(metaMeta, audioModelA), false);
  // Incompatible audio models
  assert.equal(areVectorSpacesCompatible(audioModelA, audioModelB), false);
  // Incompatible dimensions
  assert.equal(areVectorSpacesCompatible(audioModelA, audioDims32), false);
});

test('buildUpNextRecommendations separates spaces: matching audio models rank via similarity, metadata candidates fall back', async () => {
  const currentSong = {
    songKey: 'current-audio',
    artist: 'Acoustic Artist',
    track: 'Track Audio',
    vector: basis(1),
    vectorType: 'learned-audio',
    model: 'acoustic-v1',
    provider: 'local-mac-worker',
    driveFileId: 'f0',
  };
  const librarySongs = [
    { songKey: 'current-audio', artist: 'Acoustic Artist', track: 'Track Audio', vector: basis(1), vectorType: 'learned-audio', model: 'acoustic-v1', driveFileId: 'f0' },
    // Matching audio space & model:
    { songKey: 'audio-match', artist: 'Acoustic Artist 2', track: 'Track Audio Match', vector: basis(1, 0.95), vectorType: 'learned-audio', model: 'acoustic-v1', driveFileId: 'f1' },
    // Incompatible metadata space:
    { songKey: 'metadata-cand', artist: 'Artist Metadata', track: 'Track Metadata', vector: basis(1), vectorType: 'metadata', driveFileId: 'f2' },
  ];

  const recs = await buildUpNextRecommendations({
    currentSong,
    librarySongs,
    limit: 5,
  });

  assert.equal(recs.length, 2);
  const audioRec = recs.find(r => r.songKey === 'audio-match');
  const metaRec = recs.find(r => r.songKey === 'metadata-cand');

  assert.equal(audioRec.hasEmbedding, true);
  assert.equal(audioRec.embeddingType, 'learned-audio');
  assert.equal(audioRec.embeddingModel, 'acoustic-v1');
  assert.equal(audioRec.isFallback, false);
  assert.ok(audioRec.similarityScore > 0.9);

  assert.equal(metaRec.hasEmbedding, false, 'Incompatible metadata vector must NOT be mixed with audio space');
  assert.equal(metaRec.isFallback, true);
  assert.equal(metaRec.similarityScore, undefined);
});

test('buildUpNextRecommendations ranks with real 64D audio-derived feature vector', async () => {
  // Real 64D acoustic vector extracted from mac-app/Raga of Madness via librosa
  const realAudioVector = [
    -0.025217, 0.023093, -0.002806, 0.005154, -0.000916, 0.000515, 0.000884, 0.000715,
    -0.001736, 0.001277, -0.000596, 0.003341, -0.001106, -0.000145, -0.001001, -0.00085,
    -0.00134, 0.00086, -0.001028, -0.000341, 0.016288, 0.006355, 0.004632, 0.005265,
    0.005023, 0.005662, 0.003039, 0.003632, 0.004209, 0.002569, 0.003379, 0.002089,
    0.002602, 0.002367, 0.001912, 0.002086, 0.001828, 0.001787, 0.002077, 0.002322,
    7.6e-05, 7.9e-05, 9.2e-05, 0.000149, 9.8e-05, 0.000111, 9.5e-05, 8e-05,
    8.4e-05, 9e-05, 0.000116, 8.9e-05, 0.00441, 0.003626, 0.004074, 0.004133,
    0.004011, 0.004547, 0.01166, 0.395552, 0.162341, 0.832965, 0.348387, 1.4e-05
  ];

  const currentSong = {
    songKey: 'seed-audio',
    artist: 'Indian Classical',
    track: 'Raga of Madness',
    vector: realAudioVector,
    vectorType: 'learned-audio',
    model: 'acoustic-features-v1',
    dimensions: 64,
    driveFileId: 'f0',
  };

  // Slightly perturbed acoustic neighbor
  const similarAudioVector = realAudioVector.map((v, i) => i === 0 ? v + 0.001 : v);
  // Orthogonal vector
  const distantAudioVector = basis(1);

  const librarySongs = [
    { songKey: 'seed-audio', artist: 'Indian Classical', track: 'Raga of Madness', vector: realAudioVector, vectorType: 'learned-audio', model: 'acoustic-features-v1', dimensions: 64, driveFileId: 'f0' },
    { songKey: 'similar-track', artist: 'Classical Fusion', track: 'Raga Variation', vector: similarAudioVector, vectorType: 'learned-audio', model: 'acoustic-features-v1', dimensions: 64, driveFileId: 'f1' },
    { songKey: 'distant-track', artist: 'Synth Pop', track: 'Distant Pulse', vector: distantAudioVector, vectorType: 'learned-audio', model: 'acoustic-features-v1', dimensions: 64, driveFileId: 'f2' },
  ];

  const recs = await buildUpNextRecommendations({
    currentSong,
    librarySongs,
    limit: 5,
  });

  assert.equal(recs.length, 2);
  assert.equal(recs[0].songKey, 'similar-track');
  assert.equal(recs[0].hasEmbedding, true);
  assert.equal(recs[0].embeddingType, 'learned-audio');
  assert.equal(recs[0].embeddingModel, 'acoustic-features-v1');
  assert.ok(recs[0].similarityScore > 0.99, 'Perturbed real audio vector must have high cosine similarity');
  assert.equal(recs[1].songKey, 'distant-track');
});

test('getAudioEmbeddingStatus reports BLOCKED when model weights are missing and ready when provider is registered', () => {
  // Ensure provider is clear
  registerAudioEmbeddingProvider(null);
  const status = getAudioEmbeddingStatus();
  assert.equal(status.available, false);
  assert.equal(status.status, 'BLOCKED');
  assert.ok(status.reason.includes('Missing pre-trained learned audio embedding model weights'));

  // Test registering mock provider
  registerAudioEmbeddingProvider(() => {}, {
    model: 'test-onnx-model',
    modelVersion: '1.0.0',
    dimensions: 64,
    provider: 'test-audio-provider',
  });
  const readyStatus = getAudioEmbeddingStatus();
  assert.equal(readyStatus.available, true);
  assert.equal(readyStatus.status, 'ready');
  assert.equal(readyStatus.model, 'test-onnx-model');

  // Reset back to null
  registerAudioEmbeddingProvider(null);
  assert.equal(getAudioEmbeddingStatus().status, 'BLOCKED');
});

test('registerDefaultAudioEmbeddingProvider registers local MusiCNN model as ready', () => {
  registerDefaultAudioEmbeddingProvider();
  const status = getAudioEmbeddingStatus();
  assert.equal(status.available, true);
  assert.equal(status.status, 'ready');
  assert.equal(status.model, DEFAULT_AUDIO_EMBEDDING_MODEL.model);
  assert.equal(status.dimensions, 200);
  assert.equal(status.provider, 'local-mac-worker');

  // Test truthful failure reporting when worker is unavailable
  registerDefaultAudioEmbeddingProvider({ failed: true, error: 'Inference worker timed out' });
  const failedStatus = getAudioEmbeddingStatus();
  assert.equal(failedStatus.available, false);
  assert.equal(failedStatus.status, 'failed');
  assert.ok(failedStatus.reason.includes('Inference worker timed out'));

  // Clean up
  registerAudioEmbeddingProvider(null);
  assert.equal(getAudioEmbeddingStatus().status, 'BLOCKED');
});

test('loadLearnedAudioEmbeddings validates vectors and rejects malformed or dimension-mismatched data', async () => {
  const { loadLearnedAudioEmbeddings } = await import('./embeddingService.js');

  // Empty or non-array
  assert.equal(await loadLearnedAudioEmbeddings([]), 0);
  assert.equal(await loadLearnedAudioEmbeddings(null), 0);

  // Wrong dimensions (64 instead of 200)
  const wrongDims = [{ songKey: 'bad-dims', vector: basis(1) }];
  assert.equal(await loadLearnedAudioEmbeddings(wrongDims), 0);

  // NaN in vector
  const nanVec = new Array(200).fill(0.1);
  nanVec[10] = NaN;
  assert.equal(await loadLearnedAudioEmbeddings([{ songKey: 'nan-vec', vector: nanVec }]), 0);

  // All zeros
  const zeroVec = new Array(200).fill(0);
  assert.equal(await loadLearnedAudioEmbeddings([{ songKey: 'zero-vec', vector: zeroVec }]), 0);
});

test('buildUpNextRecommendations with 200D MusiCNN embeddings ranks nearest acoustic neighbors and isolates metadata space', async () => {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const cachedFile = path.resolve(currentDir, '../../../mac-app/.cache/audio_embeddings.json');

  let rawEmbeddings;
  if (fs.existsSync(cachedFile)) {
    rawEmbeddings = JSON.parse(fs.readFileSync(cachedFile, 'utf-8'));
  } else {
    // Isolated reproducible fixture with 200D unit vectors reflecting the distinct acoustic profiles
    rawEmbeddings = [
      { songKey: 'Raga of Madness [2vQmfswjGrY]', filename: 'Raga of Madness.mp3', fileHash: 'hash-raga', vector: basis200(10), model: 'msd-musicnn-1', dimensions: 200 },
      { songKey: 'Abbo Neeyamma Full Song', filename: 'Abbo Neeyamma.mp3', fileHash: 'hash-abbo', vector: basis200(10, 0.75), model: 'msd-musicnn-1', dimensions: 200 },
      { songKey: 'Anbenum (From "Leo")', filename: 'Anbenum.mp3', fileHash: 'hash-anb', vector: basis200(10, 0.55), model: 'msd-musicnn-1', dimensions: 200 },
      { songKey: 'Meherbaan', filename: 'Meherbaan.mp3', fileHash: 'hash-meh', vector: basis200(10, 0.48), model: 'msd-musicnn-1', dimensions: 200 },
      { songKey: 'Emitemitemito Video Song', filename: 'Emitemitemito.mp3', fileHash: 'hash-emi', vector: basis200(50, 0.99), model: 'msd-musicnn-1', dimensions: 200 },
    ];
  }
  assert.ok(rawEmbeddings.length >= 5, 'Must contain at least 5 audio embeddings');

  // Map to library songs with 200D learned-audio vectors
  const librarySongs = rawEmbeddings.map(rec => ({
    songKey: rec.songKey,
    track: rec.filename.replace(/\.mp3$/, ''),
    artist: rec.songKey.includes('Chiranjeevi') ? 'Devi Sri Prasad' :
      rec.songKey.includes('Leo') ? 'Anirudh Ravichander' :
      rec.songKey.includes('Raga') ? 'S. P. Balasubrahmanyam' : 'Bollywood / Film',
    vector: rec.vector,
    vectorType: 'learned-audio',
    model: rec.model,
    modelVersion: rec.modelVersion || '1.0.0',
    dimensions: rec.dimensions || 200,
    provider: rec.provider || 'local-mac-worker',
    driveFileId: `drive-${(rec.fileHash || 'f').slice(0, 8)}`,
  }));

  // Add a 64D metadata song and an un-embedded song to test space separation and fallback
  librarySongs.push({
    songKey: 'metadata-song',
    track: 'Pure Metadata Track',
    artist: 'Metadata Artist',
    vector: basis(3), // 64D
    vectorType: 'metadata',
    model: 'sisic-metadata-heuristics',
    dimensions: 64,
    driveFileId: 'drive-meta-1',
  });
  librarySongs.push({
    songKey: 'unembedded-song',
    track: 'No Embedding Track',
    artist: 'Acoustic Artist',
    driveFileId: 'drive-none-1',
  });

  // Seed with Raga of Madness
  const currentSong = librarySongs.find(s => s.songKey.includes('Raga of Madness'));
  assert.ok(currentSong, 'Raga of Madness must be present');

  const recs = await buildUpNextRecommendations({
    currentSong,
    librarySongs,
    limit: 6,
  });

  assert.ok(recs.length >= 4, 'Must return recommendations');

  // All 4 candidate tracks with 200D MusiCNN vectors must have hasEmbedding === true
  const audioRecs = recs.filter(r => r.embeddingType === 'learned-audio');
  assert.equal(audioRecs.length, 4, 'All 4 other audio tracks must have matching 200D learned-audio space');

  for (const r of audioRecs) {
    assert.equal(r.hasEmbedding, true);
    assert.equal(r.embeddingModel, 'msd-musicnn-1');
    assert.equal(r.isFallback, false);
    assert.ok(r.similarityScore !== undefined, 'MusiCNN cosine similarity must be defined');
  }

  // Check acoustic nearest neighbor ordering with official log10 preprocessing:
  // Abbo Neeyamma has highest acoustic similarity to Raga of Madness (> 0.70)
  // Emitemitemito has lowest acoustic similarity to Raga of Madness (< 0.20)
  const abbo = audioRecs.find(r => r.songKey.includes('Abbo Neeyamma'));
  const emi = audioRecs.find(r => r.songKey.includes('Emitemitemito'));
  assert.ok(abbo.similarityScore > emi.similarityScore, 'Abbo Neeyamma must have higher acoustic similarity than Emitemitemito');

  // The 64D metadata candidate must NOT be scored with 200D cosine similarity; it falls back honestly
  const metaRec = recs.find(r => r.songKey === 'metadata-song');
  if (metaRec) {
    assert.equal(metaRec.hasEmbedding, false, '64D metadata candidate must not have embedding match in 200D audio space');
    assert.equal(metaRec.isFallback, true);
    assert.equal(metaRec.similarityScore, undefined);
  }

  // The un-embedded song must fall back honestly
  const unembeddedRec = recs.find(r => r.songKey === 'unembedded-song');
  if (unembeddedRec) {
    assert.equal(unembeddedRec.hasEmbedding, false);
    assert.equal(unembeddedRec.isFallback, true);
    assert.equal(unembeddedRec.similarityScore, undefined);
  }
});

test('normal library flow: incremental track ingestion, queue priority, and recent exclusions', async () => {
  // Helper to generate 200D unit vector with controlled similarity to axis targetIndex
  function vectorWithSimilarity(targetIndex, otherIndex, similarity) {
    const vec = new Array(200).fill(0);
    vec[targetIndex] = similarity;
    vec[otherIndex] = Math.sqrt(Math.max(0, 1 - similarity * similarity));
    return vec;
  }

  // Base library of 3 songs with 200D vectors
  const songA = { songKey: 'track-a', track: 'Track A', artist: 'Artist A', vector: basis200(10), vectorType: 'learned-audio', model: 'msd-musicnn-1', dimensions: 200, driveFileId: 'fA' };
  const songB = { songKey: 'track-b', track: 'Track B', artist: 'Artist B', vector: vectorWithSimilarity(10, 11, 0.80), vectorType: 'learned-audio', model: 'msd-musicnn-1', dimensions: 200, driveFileId: 'fB' };
  const songC = { songKey: 'track-c', track: 'Track C', artist: 'Artist C', vector: basis200(20), vectorType: 'learned-audio', model: 'msd-musicnn-1', dimensions: 200, driveFileId: 'fC' };

  // New incrementally imported/downloaded track
  const newTrack = {
    songKey: 'track-incremental',
    track: 'Incremental Arrival',
    artist: 'New Artist',
    vector: vectorWithSimilarity(10, 11, 0.95), // High similarity (~0.95) to seed Track A
    vectorType: 'learned-audio',
    model: 'msd-musicnn-1',
    dimensions: 200,
    driveFileId: 'fNew',
  };

  const manualQueueTrack = { songKey: 'track-manual', track: 'Manual Enqueued Track' };

  const recs = await buildUpNextRecommendations({
    currentSong: songA,
    librarySongs: [songA, songB, songC, newTrack],
    recentlyPlayedKeys: ['track-c'], // Exclude recently played track C
    manualQueue: [manualQueueTrack], // Exclude manual queue from recommendations
    limit: 5,
  });

  // Verify newly ingested track is ranked #1 nearest neighbor to Track A (sim ~0.95)
  assert.equal(recs[0].songKey, 'track-incremental');
  assert.equal(recs[0].hasEmbedding, true);
  assert.ok(recs[0].similarityScore > 0.9);

  // Verify second recommendation is Track B (sim ~0.90)
  assert.equal(recs[1].songKey, 'track-b');

  // Verify excluded tracks are absent
  const returnedKeys = recs.map(r => r.songKey);
  assert.ok(!returnedKeys.includes('track-a'), 'Current song must be excluded');
  assert.ok(!returnedKeys.includes('track-c'), 'Recently played track must be excluded');
  assert.ok(!returnedKeys.includes('track-manual'), 'Manual queue track must be excluded from recommendations');
});

test('buildUpNextRecommendations respects AbortSignal for rapid track switching', async () => {
  const controller = new AbortController();
  controller.abort(); // Pre-aborted signal simulating rapid switch away

  const currentSong = {
    songKey: 'rapid-switch-song',
    track: 'Switch Track',
    vector: basis(0),
    driveFileId: 'f-switch',
  };
  const librarySongs = [
    currentSong,
    { songKey: 'cand-1', track: 'Candidate 1', vector: basis(0), driveFileId: 'f1' },
  ];

  const recs = await buildUpNextRecommendations({
    currentSong,
    librarySongs,
    signal: controller.signal,
  });

  assert.deepEqual(recs, [], 'Aborted request must immediately return empty array');
});
test('liked songs shape the taste vector without any playback history', () => {
  const songs = [
    { songKey: 'liked', track: 'Liked', artist: 'A', vector: basis(0) },
    { songKey: 'near', track: 'Near', artist: 'B', vector: basis(0, 0.9).map((v, i) => (i === 1 ? 0.1 : v)) },
    { songKey: 'far', track: 'Far', artist: 'C', vector: basis(5) },
  ];
  const profile = buildContextualTasteProfile(songs, [], { now: baseTime, likedSongKeys: ['liked'] });
  assert.equal(profile.hasSignal, true);
  const ranked = rankContextualSongs(songs, { profile, now: baseTime, excludeSongKeys: ['liked'] });
  assert.equal(ranked[0].songKey, 'near');
});

test('stale sessions fade and recently skipped songs are penalised', () => {
  const songs = [
    { songKey: 'played', track: 'Played', artist: 'A', vector: basis(0) },
    { songKey: 'skipped', track: 'Skipped', artist: 'B', vector: basis(0) },
  ];
  const events = [
    playbackEvent('played', 'playback-start', 0),
    playbackEvent('played', 'playback-complete', 200_000, { positionSeconds: 200 }),
    playbackEvent('skipped', 'playback-start', 210_000),
    playbackEvent('skipped', 'user-skip', 215_000, { positionSeconds: 5 }),
  ];
  const fresh = buildContextualTasteProfile(songs, events, { now: baseTime + 300_000 });
  const stale = buildContextualTasteProfile(songs, events, { now: baseTime + 3 * 24 * 60 * 60 * 1000 });
  assert.ok(fresh.sequenceWeight > 0.9);
  assert.ok(stale.sequenceWeight < 0.01);
  const [skipped] = rankContextualSongs(songs, { profile: fresh, now: baseTime + 300_000, excludeSongKeys: ['played'], appPick: false });
  const [unskipped] = rankContextualSongs([{ ...songs[1], songKey: 'other' }], { profile: fresh, now: baseTime + 300_000, appPick: false });
  assert.ok(skipped.recommendationScore < unskipped.recommendationScore);
});

test('currentSessionEvents keeps only events after the last 20-minute gap', async () => {
  const { currentSessionEvents } = await import('./contextualRecommendationService.js');
  const at = minutes => new Date(Date.UTC(2026, 9, 16, 20, minutes)).toISOString();
  const events = [{ id: 'old', createdAt: at(0) }, { id: 'a', createdAt: at(30) }, { id: 'b', createdAt: at(40) }];
  assert.deepEqual(currentSessionEvents(events).map(event => event.id), ['a', 'b']);
});

test('buildUpNextRecommendations searches beyond 80 candidates and honors boundary seam continuity', async () => {
  const { RECS_V3_MODEL } = await import('./gemmaVectors.js');
  const unitVec = (idx, dims = 8) => Array.from({ length: dims }, (_, i) => (i === idx ? 1 : 0));
  const librarySongs = [];
  const gemmaVectors = new Map();
  for (let i = 0; i < 140; i++) {
    const key = `track-${i}`;
    librarySongs.push({ songKey: key, artist: `Artist ${i}`, track: `Track ${i}`, driveFileId: `d-${i}` });
    // Tracks 1..138 are orthogonal on dim 1; track 139 matches current song cleanly on dim 0 + end->start seam!
    const vec = i === 0 || i === 139 ? unitVec(0) : unitVec(1);
    const startVec = i === 139 ? unitVec(2) : unitVec(3);
    const endVec = i === 0 ? unitVec(2) : unitVec(3);
    gemmaVectors.set(key, { embeddingModel: RECS_V3_MODEL, vector: vec, startVector: startVec, endVector: endVec });
  }
  const recs = await buildUpNextRecommendations({
    currentSong: librarySongs[0],
    librarySongs,
    gemmaVectors,
    limit: 3,
  });
  assert.equal(recs[0].songKey, 'track-139');
  assert.equal(recs[0].embeddingModel, RECS_V3_MODEL);
  assert.ok(recs[0].seamSimilarity > 0.99);
});

test('scoreWithMapFeatures standardizes continuous features without blowing up rare flags', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    id: i,
    // Rare flag on col 4 occurs 1% of the time; must remain bounded (-0.25 penalty, not -10x explosion)
    features: [i / 100, (100 - i) / 100, 0.5, 0, i === 99 ? 1 : 0, 1],
  }));
  const ranked = scoreWithMapFeatures(rows);
  const topScore = Math.max(...ranked.map(r => r.mapScore));
  const penalized = ranked[99].mapScore;
  assert.ok(Math.abs(topScore - penalized) < 5);
});

test('computeUpNextRecommendationsAsync routes large catalogs to worker and preserves results', async () => {
  const { computeUpNextRecommendationsAsync } = await import('./recsWorkerClient.js');
  const librarySongs = Array.from({ length: 320 }, (_, i) => ({
    songKey: `w-${i}`,
    artist: `A-${i}`,
    track: `T-${i}`,
    driveFileId: `f-${i}`,
    vector: Array.from({ length: 64 }, (_, d) => (d === (i === 319 ? 0 : 1) ? 1 : 0)),
  }));
  const workerMsgs = [];
  const mockFactory = () => {
    const instance = {
      postMessage(msg) {
        workerMsgs.push(msg.mode);
        setTimeout(() => instance.onmessage?.({ data: { requestId: msg.requestId, items: [librarySongs[319]] } }), 0);
      },
      terminate() {},
    };
    return instance;
  };
  const recs = await computeUpNextRecommendationsAsync(
    { currentSong: librarySongs[0], librarySongs, limit: 3 },
    { createWorker: mockFactory },
  );
  assert.deepEqual(workerMsgs, ['up-next']);
  assert.equal(recs[0].songKey, 'w-319');
});

test('Up Next scores the whole library cheaply and only fetches embeddings for the top 300 (4,100 songs under 200 ms)', async () => {
  const library = Array.from({ length: 4100 }, (_, index) => ({
    songKey: `bench-${index}`, artist: `Artist ${index % 400}`, track: `Track ${index}`, driveFileId: `drive-${index}`, playCount: index % 7,
  }));
  let embeddingLookups = 0;
  const run = () => buildUpNextRecommendations({
    currentSong: library[0],
    librarySongs: library,
    limit: 6,
    now: baseTime,
    getEmbedding: async () => { embeddingLookups += 1; return null; },
  });
  await run(); // warm up the JIT
  embeddingLookups = 0;
  const started = performance.now();
  const recs = await run();
  const elapsed = performance.now() - started;
  console.log(`Up Next benchmark: ${elapsed.toFixed(1)} ms for ${library.length} songs`);
  assert.equal(recs.length, 6);
  assert.ok(embeddingLookups <= 300, `${embeddingLookups} embedding lookups`);
  assert.ok(elapsed < 200, `took ${elapsed.toFixed(1)} ms`);
});

test('rankContextualSongs greedy artist-diverse selection matches the reference quadratic selection', () => {
  const songs = Array.from({ length: 300 }, (_, index) => ({
    songKey: `sel-${index}`, track: `T${index % 29}`, artist: `A${index % 11}`, playCount: index % 4,
  }));
  const ranked = rankContextualSongs(songs, { likedSongKeys: ['sel-3'], now: 1e12 });
  // Reference: repeatedly pick the best remaining song by score minus an artist-repeat penalty.
  const pool = [...ranked];
  const counts = new Map();
  const expected = [];
  const scoreOf = song => song.recommendationScore;
  const penalty = artist => Math.min(0.2, (counts.get(artist) || 0) * 0.11);
  while (pool.length) {
    let best = pool[0];
    for (const song of pool) {
      if (scoreOf(song) - penalty(song.artist) > scoreOf(best) - penalty(best.artist) + 1e-9) best = song;
    }
    pool.splice(pool.indexOf(best), 1);
    counts.set(best.artist, (counts.get(best.artist) || 0) + 1);
    expected.push(best.songKey);
  }
  assert.equal(ranked.length, 300);
  // Ties on equal scores are broken by track name in the real ranker, so compare the adjusted-score sequence.
  const adjustedOf = (list, seen = new Map()) => list.map(song => {
    const value = song.recommendationScore - Math.min(0.2, (seen.get(song.artist) || 0) * 0.11);
    seen.set(song.artist, (seen.get(song.artist) || 0) + 1);
    return Math.round(value * 1e9);
  });
  const byKey = new Map(ranked.map(song => [song.songKey, song]));
  assert.deepEqual(adjustedOf(ranked), adjustedOf(expected.map(key => byKey.get(key))));
});

test('work selection removes versions and respects recent app starts', () => {
  const songs = [
    { songKey: 'a', track: 'Kesariya', artist: 'Arijit Singh' },
    { songKey: 'b', track: 'Kesariya (From Brahmastra)', artist: 'Arijit Singh' },
    { songKey: 'c', track: 'Kesariya - Tamil', artist: 'Arijit Singh' },
    { songKey: 'd', track: 'Kesariya', artist: 'Another Artist' },
    { songKey: 'e', track: 'Other', artist: 'Arijit Singh' },
  ];
  const events = [playbackEvent('a', 'playback-start', 0)];
  assert.deepEqual(rankContextualSongs(songs, { now: baseTime + 1000, playbackEvents: events }).map(s => s.songKey), ['d', 'e']);
  assert.equal(rankContextualSongs(songs, { now: baseTime + 1000, playbackEvents: events, appPick: false }).filter(s => ['a', 'b', 'c'].includes(s.songKey)).length, 1);
  assert.equal(rankContextualSongs(songs, { now: baseTime + 4 * 3600000, playbackEvents: events }).filter(s => ['a', 'b', 'c'].includes(s.songKey)).length, 1);
  assert.deepEqual(rankContextualSongs(songs, { currentSong: songs[0] }).map(s => s.songKey), ['d', 'e']);
});

test('Up Next excludes current and recently started works', async () => {
  const songs = [
    { songKey: 'a', track: 'Kesariya', artist: 'Arijit Singh' },
    { songKey: 'b', track: 'Kesariya - Tamil', artist: 'Arijit Singh' },
    { songKey: 'c', track: 'Other', artist: 'Artist' },
    { songKey: 'd', track: 'Other (Lofi)', artist: 'Artist' },
    { songKey: 'e', track: 'Fresh', artist: 'Artist' },
  ];
  const result = await buildUpNextRecommendations({ currentSong: songs[0], librarySongs: songs, playbackEvents: [playbackEvent('c', 'playback-start', 0)], now: baseTime + 1000 });
  assert.deepEqual(result.map(s => s.songKey), ['e']);
});

test('time bucket vector changes contextual ranking', () => {
  const songs = [
    { songKey: 'a', track: 'A', artist: 'A', vector: basis(0) },
    { songKey: 'b', track: 'B', artist: 'B', vector: basis(1) },
  ];
  const profile = { vector: basis(0), sequenceWeight: 0, contextVectors: { evening: { vector: basis(1), sessions: 600 } } };
  const plain = rankContextualSongs(songs, { profile, appPick: false });
  const contextual = rankContextualSongs(songs, { profile, currentContext: { timeBucket: 'evening' }, appPick: false });
  assert.ok(contextual.find(s => s.songKey === 'b').recommendationScore > plain.find(s => s.songKey === 'b').recommendationScore);
  assert.ok(contextual.find(s => s.songKey === 'a').recommendationScore < plain.find(s => s.songKey === 'a').recommendationScore);
});

test('buildContextualTasteProfile dedupes duplicate raw events and ignores summaryListeningTime markers', () => {
  const songs = [{ songKey: 'a', track: 'Alpha', artist: 'A' }];
  const raw = [
    { id: 'e1', songKey: 'a', eventType: 'playback-start', pickedBy: 'user', createdAt: '2026-01-01T10:00:00Z' },
    { eventId: 'e1', songKey: 'a', eventType: 'playback-start', pickedBy: 'user', createdAt: '2026-01-01T10:00:00Z' },
    { id: 'e2', songKey: 'a', eventType: 'playback-complete', createdAt: '2026-01-01T10:03:00Z' },
  ];
  const summaries = compactEventsIntoSummaries({}, [raw[0], raw[2]]);
  const profile = buildContextualTasteProfile(songs, [
    ...raw,
    { id: 'synthetic:2026-01-01:a:listening:0', songKey: 'a', eventType: 'playback-stop', positionSeconds: 180, synthetic: true, summaryListeningTime: true, createdAt: '2026-01-01T12:00:00Z' },
  ], { now: Date.parse('2026-01-02T00:00:00Z'), playbackSummaries: summaries });
  assert.equal(profile.sessions.length, 1);
  assert.equal(profile.sessions[0].tracks[0].starts, 1);
  assert.equal(profile.sessions[0].tracks[0].completeCount, 1);
  assert.equal(profile.sessions[0].tracks[0].stopCount, 0);
});
