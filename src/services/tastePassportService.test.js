import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TASTE_PASSPORT_SCHEMA,
  blendTastePassports,
  binTasteVector,
  buildTastePassport,
  estimateListeningMinutes,
  resolveListeningTime,
  parseTastePassport,
  scoreLibraryWithPassport,
  rankCoreArtists,
  signedTasteBarHeight,
  validateTastePassport,
} from './tastePassportService.js';
import { computeListenedSeconds } from './libraryStats.js';
import { mergeExternalAndNativeEvents } from './libraryViewModel.js';
import { convertSpotifyStreamsToPlaybackEvents } from './spotifyHistory.js';
import { dot } from './tasteInterests.js';
import { compactPlaybackBatch, expandPlaybackSummaries } from './playbackRetention.js';

const DIMS = 200;
const MODEL = 'msd-musicnn-1';
const GENRES = ['Rock', 'Jazz', 'Classical'];
const NOW = Date.parse('2026-09-30T20:00:00Z');

test('taste vector bars preserve positive and negative dimensions around zero', () => {
  const bars = binTasteVector([1, -0.5, -1, 0.25], 4);
  assert.deepEqual(bars, [1, -0.5, -1, 0.25]);
  const scale = Math.max(...bars.map(Math.abs));
  assert.equal(signedTasteBarHeight(bars[0], scale), 50);
  assert.equal(signedTasteBarHeight(bars[1], scale), 25);
});

test('core artists count all normalized qualified artists and exclude unknowns', () => {
  const songs = [
    { artist: 'Alpha feat. Beta', playCount: 2 },
    { artist: 'alpha', playCount: 3 },
    { artist: 'UNKNOWN ARTIST', playCount: 8 },
    ...Array.from({ length: 9 }, (_, i) => ({ artist: `Artist ${i}`, playCount: 1 })),
  ];
  const ranked = rankCoreArtists(songs);
  assert.equal(ranked.length, 11);
  assert.deepEqual(ranked[0], { artist: 'Alpha', plays: 5 });
  assert.deepEqual(ranked[1], { artist: 'Beta', plays: 2 });
});

test('core artist counts include qualified canonical events but ignore skipped starts', () => {
  const ranked = rankCoreArtists([
    { songKey: 'a', artist: 'Event Artist', playCount: 0 },
    { songKey: 'b', artist: 'Skipped Artist', playCount: 0 },
  ], [
    { songKey: 'a', sessionId: 'session-1', eventType: 'playback-pause', positionSeconds: 140, durationSeconds: 200 },
    { songKey: 'a', sessionId: 'session-1', eventType: 'playback-complete', positionSeconds: 200, durationSeconds: 200 },
    { songKey: 'b', sessionId: 'session-2', eventType: 'user-skip', positionSeconds: 190, durationSeconds: 200 },
  ]);
  assert.deepEqual(ranked, [{ artist: 'Event Artist', plays: 1 }]);
});

test('listening time ignores pause snapshots and merges local and external terminal events', () => {
  const events = [
    { eventType: 'playback-pause', sessionId: 'one', songKey: 'a', positionSeconds: 60 },
    { eventType: 'playback-complete', sessionId: 'one', songKey: 'a', positionSeconds: 200 },
    { eventType: 'playback-stop', sessionId: 'one', songKey: 'a', positionSeconds: 120 },
  ];
  const external = [
    { eventType: 'playback-complete', eventId: 'external-1', positionSeconds: 90 },
    { eventType: 'playback-complete', eventId: 'external-1', positionSeconds: 90 },
  ];
  assert.equal(estimateListeningMinutes(events, external), 5);
  assert.equal(estimateListeningMinutes(undefined, undefined), null);
  assert.equal(estimateListeningMinutes([{ eventType: 'playback-stream-error', positionSeconds: 0 }], []), null);
});

test('resolveListeningTime prefers real positions, falls back to completed plays estimate, and returns null when empty', () => {
  const real = resolveListeningTime({
    events: [{ eventType: 'playback-complete', sessionId: 's1', songKey: 'a', positionSeconds: 180 }],
    songs: [{ songKey: 'a', playCount: 10, duration: 200 }],
  });
  assert.deepEqual(real, { minutes: 3, estimated: true }); // only where it ended is known
  const measured = { eventType: 'playback-complete', sessionId: 's2', songKey: 'b', positionSeconds: 180, heardSeconds: 180 };
  const spotify = { eventType: 'playback-complete', songKey: 'c', positionSeconds: 180, sourceType: 'spotify-export' };
  assert.deepEqual(resolveListeningTime({ events: [measured, spotify] }), { minutes: 6, estimated: false });
  assert.deepEqual(resolveListeningTime({ events: [measured, { ...measured, sessionId: 's3', heardSeconds: undefined }] }), { minutes: 6, estimated: true });

  // An imported play has no id, and Your taste gets it among the others: three minutes are three minutes.
  const library = [{ songKey: 'artist::song', artist: 'Artist', track: 'Song', durationSeconds: 180 }];
  const stream = { ts: '2026-01-01T00:00:00Z', ms_played: 180000, reason_end: 'trackdone', master_metadata_track_name: 'Song', master_metadata_album_artist_name: 'Artist' };
  const { events: imported } = convertSpotifyStreamsToPlaybackEvents([stream], library);
  assert.equal(resolveListeningTime({ events: mergeExternalAndNativeEvents(imported, []) }).minutes, 3);

  // Events with 0s errors fall back to completed-play durations from songs
  const fromSongs = resolveListeningTime({
    events: [{ eventType: 'playback-stream-error', songKey: 'a', positionSeconds: 0 }],
    songs: [
      { songKey: 'a', playCount: 2, duration: 150 },
      { songKey: 'b', playCount: 1, duration: 180 },
    ],
  });
  assert.deepEqual(fromSongs, { minutes: 8, estimated: true });

  // Compacted playback-complete events without positionSeconds use duration estimate and never return 0m
  const fromUnpositionedEvents = resolveListeningTime({
    events: [{ eventType: 'playback-complete', songKey: 'c' }],
    songs: [{ songKey: 'c', playCount: 0, duration: 20 }],
  });
  assert.deepEqual(fromUnpositionedEvents, { minutes: 1, estimated: true });

  // No events and no plays returns null (rendered as dash)
  assert.deepEqual(resolveListeningTime({ events: [], songs: [{ songKey: 'a', playCount: 0 }] }), {
    minutes: null,
    estimated: false,
  });
});

function audioVector(group, seed) {
  const vector = new Array(DIMS).fill(0);
  vector[group * 8] = 1;
  for (let d = 0; d < DIMS; d++) vector[d] += Math.sin((d + 1) * (seed + 1.3)) * 0.03;
  const norm = Math.hypot(...vector);
  return vector.map(value => value / norm);
}

const makeSong = (group, i, prefix = 'g') => ({
  songKey: `artist ${group}::${prefix}${group}-${i}`,
  track: `${prefix}${group}-${i}`,
  artist: `Artist ${group}`,
  album: `Album ${group}`,
  genre: GENRES[group],
  driveFileId: 'secret-drive-id',
  vector: audioVector(group, i),
  vectorType: 'learned-audio',
  model: MODEL,
  dimensions: DIMS,
});

const library = [
  ...Array.from({ length: 12 }, (_, i) => makeSong(0, i)),
  ...Array.from({ length: 10 }, (_, i) => makeSong(1, i)),
  ...Array.from({ length: 8 }, (_, i) => makeSong(2, i)),
];

function listen(songs) {
  const events = [];
  let time = NOW - (24 * 3600 * 1000);
  songs.forEach((song, index) => {
    const context = { timeBucket: 'evening', hour: 20 };
    const base = { songKey: song.songKey, sessionId: `s${Math.floor(index / 5)}`, context, durationSeconds: 180 };
    events.push({ ...base, eventType: 'playback-start', createdAt: new Date(time).toISOString(), positionSeconds: 0 });
    events.push({ ...base, eventType: 'playback-complete', createdAt: new Date(time + 180000).toISOString(), positionSeconds: 180 });
    time += 240000;
  });
  return events;
}

const passportFor = groups => buildTastePassport({
  songs: library,
  playbackEvents: listen(library.filter(song => groups.some(group => song.songKey.startsWith(`artist ${group}::`)))),
  now: NOW,
});
const audioSpace = passport => passport.spaces.find(space => space.vectorType === 'learned-audio');

test('a passport carries an interoperable audio space, a labelled private metadata space, interests and anchors', () => {
  const passport = passportFor([0, 1]);
  assert.equal(passport.schema, TASTE_PASSPORT_SCHEMA);
  const audio = audioSpace(passport);
  const metadata = passport.spaces.find(space => space.vectorType === 'metadata');
  assert.equal(audio.id, `learned-audio:${MODEL}:${DIMS}`);
  assert.equal(audio.interoperable, true);
  assert.equal(metadata.interoperable, false);
  assert.equal(audio.interests.length, 2);
  assert.ok(audio.interests.every(interest => interest.label && interest.weight > 0));
  assert.ok(Math.abs(audio.interests.reduce((sum, interest) => sum + interest.weight, 0) - 1) < 1e-3);
  assert.ok(audio.contexts.evening && audio.contexts.evening.sessions >= 1);

  assert.equal(passport.anchors.liked[0].weight, 1);
  assert.ok(passport.anchors.liked.every(anchor => anchor.weight > 0 && anchor.weight <= 1 && anchor.key && anchor.title));
  assert.ok(passport.anchors.liked.every(anchor => !anchor.key.includes('::g2-')), 'never-played songs are not anchors');
  assert.ok(passport.descriptors.genres.some(item => item.label === 'Rock'));
  assert.ok(!passport.descriptors.genres.some(item => item.label === 'Classical'));
});

test('a passport never leaks file ids, timestamps of plays or raw play logs', () => {
  const json = JSON.stringify(passportFor([0, 1]));
  assert.ok(!json.includes('secret-drive-id'));
  assert.ok(!json.includes('driveFileId'));
  assert.ok(!json.includes('playback-start'));
  assert.ok(!json.includes('sessionId'));
  assert.ok(!/2026-09-29/.test(json), 'no play-time timestamps');
});

test('passports survive a JSON round trip unchanged', () => {
  const passport = passportFor([0, 1]);
  const parsed = parseTastePassport(JSON.stringify(passport));
  assert.equal(parsed.ok, true, parsed.errors.join('; '));
  assert.deepEqual(audioSpace(parsed.passport).interests.map(i => i.label), audioSpace(passport).interests.map(i => i.label));
  assert.ok(dot(audioSpace(parsed.passport).longTerm, audioSpace(passport).longTerm) > 0.9999);
  assert.deepEqual(parsed.passport.anchors.liked.map(a => a.key), passport.anchors.liked.map(a => a.key));
});

test('hostile or damaged files are rejected or cleaned, never trusted', () => {
  const good = passportFor([0, 1]);
  assert.equal(validateTastePassport(null).ok, false);
  assert.equal(validateTastePassport([]).ok, false);
  assert.equal(validateTastePassport({ ...good, schema: 'spotify.export' }).ok, false);
  assert.equal(validateTastePassport({ ...good, version: 99 }).ok, false);
  assert.match(validateTastePassport({ ...good, version: 99 }).errors[0], /version 99/);
  assert.equal(parseTastePassport('{not json').ok, false);
  assert.equal(parseTastePassport('x'.repeat(3 * 1024 * 1024)).ok, false);

  // A vector of the wrong length is dropped, not padded or truncated.
  const wrong = structuredClone(good);
  audioSpace(wrong).longTerm = audioSpace(wrong).longTerm.slice(0, 50);
  const cleaned = validateTastePassport(wrong);
  assert.equal(cleaned.ok, true);
  assert.ok(!cleaned.passport.spaces.some(space => space.vectorType === 'learned-audio'));
  assert.ok(cleaned.errors.length >= 1);

  // Non-finite numbers (JSON null) and huge lists are cleaned; unknown keys are not copied.
  const dirty = structuredClone(good);
  audioSpace(dirty).interests[0].vector[3] = null;
  dirty.anchors.liked = Array.from({ length: 5000 }, (_, i) => ({ key: `k${i}`, title: 'x'.repeat(5000), weight: 0.5 }));
  dirty.extra = { payload: '<script>alert(1)</script>' };
  // A literal "__proto__" key, as an attacker would write it in the file.
  const hostileText = JSON.stringify(dirty).replace('{', '{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"polluted":true}},');
  assert.equal(parseTastePassport(hostileText).ok, false, 'a 25 MB file is refused before parsing');
  // JSON.parse keeps "__proto__" as a plain own key, exactly what the validator must not copy.
  const result = validateTastePassport(JSON.parse(hostileText));
  assert.equal(result.ok, true);
  assert.equal(Object.getPrototypeOf(result.passport), Object.prototype);
  assert.equal(result.passport.isAdmin, undefined);
  assert.ok(!Object.keys(result.passport).includes('__proto__') && !Object.keys(result.passport).includes('constructor'));
  assert.equal(({}).polluted, undefined);
  assert.equal(audioSpace(result.passport).interests.length, audioSpace(good).interests.length - 1);
  assert.equal(result.passport.anchors.liked.length, 200);
  assert.equal(result.passport.anchors.liked[0].title.length, 160);
  assert.equal(result.passport.extra, undefined);
  assert.equal(({}).isAdmin, undefined);

  assert.equal(validateTastePassport({ schema: TASTE_PASSPORT_SCHEMA, version: 1, spaces: [], anchors: {}, descriptors: {} }).ok, false);
});

test('blending mixes shared spaces, drops unshared ones and keeps anchors from both people', () => {
  const rock = passportFor([0]);
  const jazz = passportFor([1]);
  const blended = blendTastePassports(rock, jazz);
  const space = audioSpace(blended);
  assert.equal(space.interests.length, 2, 'both people\'s tastes survive as separate interests');
  assert.ok(dot(space.longTerm, audioSpace(rock).longTerm) > 0.5);
  assert.ok(dot(space.longTerm, audioSpace(jazz).longTerm) > 0.5);
  assert.ok(blended.anchors.liked.some(a => a.key.includes('::g0-')) && blended.anchors.liked.some(a => a.key.includes('::g1-')));
  assert.ok(blended.descriptors.genres.some(g => g.label === 'Rock') && blended.descriptors.genres.some(g => g.label === 'Jazz'));

  // A different embedding model is a different space: never blended, anchors still are.
  const foreign = structuredClone(jazz);
  audioSpace(foreign).model = 'other-model-9';
  audioSpace(foreign).id = `learned-audio:other-model-9:${DIMS}`;
  const partial = blendTastePassports(rock, foreign);
  assert.ok(!partial.spaces.some(s => s.vectorType === 'learned-audio'));
  assert.ok(partial.anchors.liked.some(a => a.key.includes('::g1-')));
  assert.equal(partial.spaces.filter(s => s.vectorType === 'metadata').length, 1);

  // What one person avoids is dropped when the other actively likes it.
  const withAvoid = structuredClone(rock);
  withAvoid.anchors.avoided = [{ ...jazz.anchors.liked[0], weight: 1 }];
  assert.ok(!blendTastePassports(withAvoid, jazz).anchors.avoided.some(a => a.key === jazz.anchors.liked[0].key));
});

const unplayed = [
  ...Array.from({ length: 6 }, (_, i) => makeSong(0, 100 + i, 'new')),
  ...Array.from({ length: 6 }, (_, i) => makeSong(1, 100 + i, 'new')),
  ...Array.from({ length: 6 }, (_, i) => makeSong(2, 100 + i, 'new')),
].map((song, i) => ({ ...song, artist: `Fresh Artist ${i}` }));

test('ranking with a passport uses the shared audio space and finds the owner\'s taste', () => {
  const ranked = scoreLibraryWithPassport(passportFor([0]), [...library, ...unplayed], { limit: 6, excludeSongKeys: library.map(s => s.songKey) });
  assert.equal(ranked.mode, 'audio-space');
  assert.equal(ranked.songs.length, 6);
  assert.ok(ranked.songs.every(song => song.songKey.includes('new0-')), 'only rock-like songs in the top six');
});

test('a two-interest passport surfaces both tastes and skips the third', () => {
  const ranked = scoreLibraryWithPassport(passportFor([0, 1]), unplayed, { limit: 12 });
  const groups = new Set(ranked.songs.slice(0, 10).map(song => song.songKey.match(/new(\d)-/)[1]));
  assert.ok(groups.has('0') && groups.has('1'));
  assert.ok(!ranked.songs.slice(0, 8).some(song => song.songKey.includes('new2-')));
});

test('with no shared sound space, anchor tracks carry the taste across', () => {
  const passport = passportFor([0]);
  const foreign = structuredClone(passport);
  foreign.spaces = [];
  const ranked = scoreLibraryWithPassport(foreign, [...library, ...unplayed], { limit: 5, excludeSongKeys: library.map(s => s.songKey) });
  assert.equal(ranked.mode, 'anchors');
  assert.match(ranked.explanation, /anchor tracks found/);
  assert.equal(ranked.songs.length, 5);
});

test('with only descriptors, ranking still works and says so; with nothing it declines honestly', () => {
  const onlyGenres = { ...passportFor([0]), spaces: [], anchors: { liked: [], avoided: [] } };
  const ranked = scoreLibraryWithPassport(onlyGenres, unplayed, { limit: 6 });
  assert.equal(ranked.mode, 'descriptors');
  assert.ok(ranked.songs.slice(0, 3).every(song => song.genre === 'Rock'));

  const empty = { ...onlyGenres, descriptors: { genres: [], moods: [], artists: [] } };
  assert.equal(scoreLibraryWithPassport(empty, unplayed).mode, 'none');
  assert.deepEqual(scoreLibraryWithPassport(null, unplayed).songs, []);
});

test('a blend shares mix slots between both people instead of front-loading the bigger taste', () => {
  const mine = passportFor([0, 1]);
  const friend = passportFor([2]);
  const blended = blendTastePassports(mine, friend);
  // 12 rock vs 10 jazz songs make my own split 55/45, so the blend is ~27/23 plus 50 from the friend.
  const weights = audioSpace(blended).interests.map(i => i.weight).sort((x, y) => x - y);
  assert.equal(weights.length, 3);
  assert.ok(Math.abs(weights[2] - 0.5) < 0.01 && Math.abs(weights[0] + weights[1] - 0.5) < 0.01);

  const genreOfKey = song => ['Rock', 'Jazz', 'Classical'][Number(song.songKey.match(/new(\d)-/)[1])];
  const mix = scoreLibraryWithPassport(blended, unplayed, { limit: 8 });
  const first6 = mix.songs.slice(0, 6).map(genreOfKey);
  assert.ok(['Rock', 'Jazz', 'Classical'].every(genre => first6.includes(genre)), `first six should include everyone's taste, got ${first6}`);
  const classical = mix.songs.map(genreOfKey).filter(genre => genre === 'Classical').length;
  assert.equal(classical, 4, 'the 50% interest gets half of the eight slots');
});

test('the two-songs-per-artist cap holds when a mix is interleaved across interests', () => {
  const ranked = scoreLibraryWithPassport(passportFor([0, 1]), library, { limit: 6 });
  assert.equal(ranked.songs.length, 6);
  const counts = new Map();
  ranked.songs.forEach(song => counts.set(song.artist, (counts.get(song.artist) || 0) + 1));
  assert.ok([...counts.values()].every(count => count <= 2), `artist counts: ${JSON.stringify([...counts])}`);
});

test('buildTastePassport derives a 128D learned-audio primary space when gemmaVectors are provided', () => {
  const v3Songs = Array.from({ length: 14 }, (_, i) => ({
    songKey: `v3-${i}`,
    artist: `Artist ${i % 3}`,
    track: `Track ${i}`,
  }));
  const gemmaVectors = new Map(v3Songs.map((s, i) => {
    const vec = Array.from({ length: 128 }, (__, d) => (d === i % 128 ? 1 : 0.05));
    return [s.songKey, { songKey: s.songKey, embeddingModel: 'sisic-recs-v3/softwhiten-128d-int8', dimensions: 128, vector: vec }];
  }));
  const passport = buildTastePassport({
    songs: v3Songs,
    likedSongKeys: ['v3-0', 'v3-1', 'v3-2'],
    gemmaVectors,
    now: Date.parse('2026-04-01T12:00:00Z'),
  });
  assert.equal(passport.spaces[0].vectorType, 'learned-audio');
  assert.equal(passport.spaces[0].dimensions, 128);
  assert.equal(passport.spaces[0].interoperable, true);
});

test('fusion passports match only the local fusion pack revision', () => {
  const songs = Array.from({ length: 14 }, (_, i) => ({
    songKey: `fusion-${i}`, artist: `Artist ${i % 3}`, track: `Track ${i}`,
  }));
  const vectorsFor = packRevision => new Map(songs.map((song, i) => [song.songKey, {
    embeddingModel: 'fusion-v4',
    dimensions: 256,
    vector: Array.from({ length: 256 }, (_, d) => (d === i ? 1 : 0.05)),
    packRevision,
  }]));
  const original = vectorsFor('2026-12-03T00:00:00.000Z');
  const updated = vectorsFor('2026-12-04T00:00:00.000Z');
  const passport = buildTastePassport({
    songs, likedSongKeys: ['fusion-0', 'fusion-1'], gemmaVectors: original,
  });
  assert.equal(scoreLibraryWithPassport(passport, songs, { gemmaVectors: original }).mode, 'audio-space');
  assert.equal(scoreLibraryWithPassport(passport, songs, { gemmaVectors: updated }).mode, 'metadata-space');
});

test('artist listens count separate plays within one session', () => {
  const events = ['playback-start', 'playback-pause', 'playback-complete', 'playback-replay', 'playback-start', 'playback-complete'].map((eventType, i) => ({ id: String(i), sessionId: 's', songKey: 'a', eventType, positionSeconds: 180, durationSeconds: 180 }));
  assert.deepEqual(rankCoreArtists([{ songKey: 'a', artist: 'Artist' }], events), [{ artist: 'Artist', plays: 2 }]);
});

test('listening time groups stopped and resumed snapshots but counts a replay', () => {
  const events = ['playback-start', 'playback-stop', 'playback-resume', 'playback-complete', 'playback-start', 'playback-complete'].map((eventType, i) => ({ id: String(i), sessionId: 's', songKey: 'a', eventType, positionSeconds: [0, 60, 60, 180, 0, 180][i] }));
  assert.deepEqual(resolveListeningTime({ events }), { minutes: 6, estimated: true });
  assert.deepEqual(resolveListeningTime({ events: events.slice(0, 4) }), { minutes: 3, estimated: true });
});

test('a song the DJ leaves early counts the time it was heard, once', () => {
  const play = (eventType, minute, heardSeconds, positionSeconds = heardSeconds) => ({ eventType, sessionId: 's', songKey: 'a', createdAt: `2026-12-01T10:0${minute}:00Z`, durationSeconds: 300, heardSeconds, positionSeconds });
  const early = [play('playback-start', 0, 0), play('playback-pause', 1, 60), play('dj-transition', 2, 120)];
  assert.deepEqual(resolveListeningTime({ events: early }), { minutes: 2, estimated: false });
  assert.deepEqual(resolveListeningTime({ events: [...early, play('playback-stop', 3, 120)] }), { minutes: 2, estimated: false });
  assert.deepEqual(resolveListeningTime({ events: [play('playback-start', 0, 0), play('playback-seek', 1, 60, 280), play('dj-transition', 2, 120, 290)] }), { minutes: 2, estimated: false }, 'jumping near the end adds nothing');
  assert.equal(computeListenedSeconds(early).totalSeconds, 120, 'the export says the same');
});

test('rankCoreArtists, resolveListeningTime, and buildTastePassport do not double count raw and summary overlaps', () => {
  const songs = [{ songKey: 'k1', track: 'Song', artist: 'Artist', durationSeconds: 180, playCount: 0 }];
  const rawEvents = [
    { eventId: 'r1', songKey: 'k1', eventType: 'playback-start', sessionId: 's1', createdAt: '2026-01-01T10:00:00Z' },
    { eventId: 'r2', songKey: 'k1', eventType: 'playback-complete', sessionId: 's1', positionSeconds: 180, durationSeconds: 180, createdAt: '2026-01-01T10:03:00Z' },
  ];
  const { summaries } = compactPlaybackBatch({}, rawEvents);
  const overlap = [...rawEvents, ...expandPlaybackSummaries(summaries)];
  assert.deepEqual(rankCoreArtists(songs, overlap), [{ artist: 'Artist', plays: 1 }]);
  assert.deepEqual(rankCoreArtists(songs, rawEvents, { playbackSummaries: summaries }), [{ artist: 'Artist', plays: 1 }]);
  assert.deepEqual(resolveListeningTime({ events: overlap, songs }), { minutes: 3, estimated: true });
  assert.deepEqual(resolveListeningTime({ events: rawEvents, playbackSummaries: summaries, songs }), { minutes: 3, estimated: true });
  const passport = buildTastePassport({ songs, playbackEvents: rawEvents, playbackSummaries: summaries, now: Date.parse('2026-01-02T00:00:00Z') });
  assert.equal(passport.stats.positiveSignals, 1);

  // Unpositioned completions also avoid double counting raw + summary overlap.
  const unpositionedRaw = [{ eventId: 'u1', songKey: 'k1', eventType: 'playback-complete', createdAt: '2026-01-01T10:00:00Z' }];
  const unpositionedSummaries = compactPlaybackBatch({}, unpositionedRaw).summaries;
  assert.deepEqual(
    resolveListeningTime({ events: [...unpositionedRaw, ...expandPlaybackSummaries(unpositionedSummaries)], songs }),
    { minutes: 3, estimated: true },
  );
});

test('a skip near the end counts the seconds that sounded, not the position', () => {
  const skipped = { eventType: 'playback-complete', sessionId: 'one', songKey: 'a', positionSeconds: 600 };
  assert.equal(estimateListeningMinutes([{ ...skipped, heardSeconds: 60 }], []), 1);
  assert.equal(estimateListeningMinutes([skipped], []), 10); // from before it was measured
});

test('the same song on two devices at once counts both, and a play that is paused counts once, in both places that show it', () => {
  const at = minute => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
  const play = (sessionId, eventType, minute, heardSeconds) => ({ songKey: 'a', artist: 'A', sessionId, eventType, createdAt: at(minute), positionSeconds: heardSeconds, heardSeconds, durationSeconds: 300 });
  const both = events => [computeListenedSeconds(events).totalSeconds, resolveListeningTime({ events }).minutes * 60];
  const phone = [play('phone', 'playback-start', 0, 0), play('phone', 'playback-pause', 1, 60), play('phone', 'playback-resume', 3, 60), play('phone', 'user-skip', 4, 120)];
  const laptop = [play('laptop', 'playback-start', 2, 0), play('laptop', 'playback-pause', 3, 30), play('laptop', 'playback-stop', 5, 60)];
  assert.deepEqual(both([...phone, ...laptop]), [180, 180]);
  assert.deepEqual(both([...laptop, ...phone].reverse()), [180, 180]);
  // The other device's play in the middle of a pause that is long enough for a new session.
  const later = [play('phone', 'playback-start', 0, 0), play('phone', 'playback-pause', 1, 60), play('laptop', 'playback-start', 2, 0), play('laptop', 'user-skip', 3, 60),
    play('phone 2', 'playback-resume', 50, 60), play('phone 2', 'playback-pause', 51, 120), play('phone 3', 'playback-resume', 99, 120), play('phone 3', 'user-skip', 100, 180)];
  assert.deepEqual(both(later), [240, 240]);
  // One that was stopped is over: the next session starts another.
  const stopped = [play('phone', 'playback-start', 0, 0), play('phone', 'playback-stop', 1, 60), play('phone 2', 'playback-resume', 50, 60), play('phone 2', 'playback-stop', 52, 120)];
  assert.deepEqual(both(stopped), [180, 180]);
  // Named plays of one song in one session.
  const named = [['x', 120], ['y', 60]].flatMap(([playInstanceId, heard]) => [play('one', 'playback-start', 0, 0), play('one', 'user-skip', 5, heard)].map(event => ({ ...event, playInstanceId })));
  assert.deepEqual(both(named), [180, 180]);
});
