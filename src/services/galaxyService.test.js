import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendClusterDetail,
  buildGalaxy,
  chooseGalaxySpace,
  clearGalaxyCache,
  clusterVectors,
  computeGalaxyAsync,
  computeGalaxyTasteOverlay,
  createGalaxyWorkerHandler,
  describeGalaxyTrackAndTransition,
  formatNextPathValue,
  frameCoordinates,
  getCachedGalaxy,
  getCachedGalaxyTasteOverlay,
  labelCluster,
  labelClusters,
  resetGalaxyWorkerForTests,
  selectNextConstellationSongs,
  setCachedGalaxy,
} from './galaxyService.js';

function audioVector(index, dims = 200) {
  const vector = new Array(dims).fill(0.01);
  vector[index] = 1;
  return vector;
}

const audioSong = (key, index) => ({
  songKey: key, track: key, artist: 'A', vector: audioVector(index), vectorType: 'learned-audio', model: 'msd-musicnn-1', dimensions: 200,
});

test('galaxy never mixes audio and metadata spaces', () => {
  const audio = Array.from({ length: 14 }, (_, i) => audioSong(`a${i}`, i % 3));
  const plain = Array.from({ length: 6 }, (_, i) => ({ songKey: `m${i}`, track: `Plain ${i}`, artist: 'B' }));
  const auto = chooseGalaxySpace([...audio, ...plain]);
  assert.equal(auto.mode, 'audio');
  assert.equal(auto.items.length, 14);
  assert.equal(auto.excluded, 6);
  assert.ok(auto.items.every(item => item.vector.length === 200));

  const metadata = chooseGalaxySpace([...audio, ...plain], { preference: 'metadata' });
  assert.equal(metadata.mode, 'metadata');
  assert.ok(metadata.items.every(item => item.vector.length === 64));

  const tooFew = chooseGalaxySpace([...audio.slice(0, 3), ...plain]);
  assert.equal(tooFew.mode, 'metadata');
  assert.equal(tooFew.audio, null);
});

test('clustering separates obvious groups and is deterministic', () => {
  const vectors = [...Array.from({ length: 10 }, () => [1, 0, 0]), ...Array.from({ length: 10 }, () => [0, 1, 0])];
  const first = clusterVectors(vectors, { k: 2 });
  const second = clusterVectors(vectors, { k: 2 });
  assert.deepEqual(first, second);
  assert.equal(new Set(first.assignments.slice(0, 10)).size, 1);
  assert.notEqual(first.assignments[0], first.assignments[10]);
});

test('framing centres the cloud and keeps every point inside the unit sphere', () => {
  const coords = [...Array.from({ length: 40 }, (_, i) => [5 + i * 0.01, 5 + (i % 3), 5 - (i % 5)]), [500, 5, 5]];
  const framed = frameCoordinates(coords);
  assert.ok(Math.abs(framed[20][0]) < 0.2);
  assert.ok(framed.every(point => Math.hypot(...point) <= 1 + 1e-9));
  assert.ok(Math.abs(Math.hypot(...framed.at(-1)) - 1) < 1e-9);
});

test('clusters get readable labels and every point is placed', () => {
  assert.equal(labelCluster([{ artist: 'X', track: 'Chill lofi one' }, { artist: 'X', track: 'Chill two' }]), 'Chill · X');
  const galaxy = buildGalaxy(Array.from({ length: 20 }, (_, i) => ({ songKey: `s${i}`, track: `Song ${i}`, artist: `Artist ${i % 4}` })));
  assert.equal(galaxy.points.length, 20);
  assert.ok(galaxy.points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z)));
  assert.ok(galaxy.clusters.length >= 1 && galaxy.clusters.every(cluster => cluster.label));
});

test('a genre wins a tie against a mood when naming a cluster', () => {
  const songs = [
    { artist: 'A', track: 'Study one', genre: 'Jazz' },
    { artist: 'B', track: 'Study two', genre: 'Jazz' },
    { artist: 'C', track: 'Study three', genre: 'Jazz' },
  ];
  // "Study" also reads as the Focus mood for all three; the genre should still name the cluster.
  assert.equal(labelCluster(songs), 'Jazz');
});

test('cluster labels and mix titles skip details that repeat a word', () => {
  const songs = ['Piano one', 'Piano two'].map(track => ({ artist: 'Focus Trio', track }));
  assert.equal(labelCluster(songs), 'Focus');
  assert.equal(appendClusterDetail('Focus', 'Focus'), 'Focus');
  assert.equal(appendClusterDetail('focus · Jazz', 'Focus'), 'focus · Jazz');
  assert.equal(appendClusterDetail('Focus 2', 'Focus'), 'Focus 2');
  assert.equal(appendClusterDetail('Jazz', 'Focus'), 'Jazz · Focus');
});

test('clusters with the same lead artist are named for their strongest collaborators', () => {
  const group = artist => ['One', 'Two', 'Three'].map(track => ({ artist, track }));
  const first = group('Anirudh Ravichander feat. Sid Sriram');
  first[2].artist = 'Anirudh Ravichander feat. Shreya Ghoshal';
  const second = group('Anirudh Ravichander & Jonita Gandhi');
  assert.deepEqual(labelClusters([first, second]), [
    'Anirudh Ravichander · Sid Sriram',
    'Anirudh Ravichander · Jonita Gandhi',
  ]);
});

test('clusters with the same mood can be distinguished by energy or era', () => {
  const group = details => ['Piano one', 'Piano two'].map((track, index) => ({
    artist: index ? 'B' : 'A', track, ...details,
  }));
  assert.deepEqual(labelClusters([group({ energy: 0.9 }), group({ energy: 0.2 })]), [
    'Focus · High energy', 'Focus · Low-key chill',
  ]);
  assert.deepEqual(labelClusters([group({ year: 1996 }), group({ releaseDate: '2018-04-05' })]), [
    'Focus · 1990s', 'Focus · 2010s',
  ]);
});

test('partly shared traits can distinguish three clusters with the same base label', () => {
  const group = collaborators => collaborators.map(artist => ({ artist: `A feat. ${artist}`, track: 'Song' }));
  const labels = labelClusters([group(['B', 'C']), group(['B', 'D']), group(['C', 'D'])]);
  assert.deepEqual(labels, ['A · B', 'A · D', 'A · C']);
});

test('indistinguishable clusters get numbers without colliding with existing names', () => {
  const group = artist => ['One', 'Two'].map(track => ({ artist, track }));
  assert.deepEqual(labelClusters([group('A'), group('a'), group('A 2'), group('A')]), [
    'A', 'A 3', 'A 2', 'A 4',
  ]);
  assert.deepEqual(labelClusters([group('A & B'), group('A & B'), group('A')]), [
    'A · B', 'A · B 2', 'A',
  ]);
});

test('galaxy reads vectors from gemmaVectors map and computes focus/shift overlay', () => {
  const songs = Array.from({ length: 16 }, (_, i) => ({
    songKey: `s${i}`,
    track: `Song ${i}`,
    artist: i < 8 ? 'A' : 'B',
  }));
  const gemmaVectors = new Map(songs.map((s, i) => [
    s.songKey,
    {
      songKey: s.songKey,
      embeddingModel: 'sisic-recs-v3/softwhiten-128d-int8',
      dimensions: 32,
      vector: audioVector(i < 8 ? 0 : 1, 32),
    },
  ]));
  const galaxy = buildGalaxy(songs, { gemmaVectors });
  assert.equal(galaxy.mode, 'audio');
  assert.equal(galaxy.audio.count, 16);

  const now = Date.now();
  const events = [
    { songKey: 's8', eventType: 'playback-complete', positionSeconds: 180, durationSeconds: 180, createdAt: now - 1000 * 60 * 60 * 24 * 12 },
    { songKey: 's0', eventType: 'playback-replay', positionSeconds: 180, durationSeconds: 180, createdAt: now - 1000 * 60 * 60 },
    { songKey: 's14', eventType: 'user-skip', positionSeconds: 2, durationSeconds: 180, createdAt: now - 1000 * 30 },
  ];
  const overlay = computeGalaxyTasteOverlay(galaxy.points, {
    mode: galaxy.mode,
    gemmaVectors,
    playbackEvents: events,
    likedSongKeys: ['s0'],
    now,
  });
  assert.equal(overlay.hasSignal, true);
  assert.ok(overlay.edges.length > 0);
  const risingFocus = overlay.metricsByKey.get('s0');
  const skipped = overlay.metricsByKey.get('s14');
  assert.ok(risingFocus.focus > skipped.focus);
  assert.ok(risingFocus.delta > skipped.delta);
  assert.equal(skipped.status, 'skipped');
});

test('describeGalaxyTrackAndTransition extracts traits and seam/sound transition metrics', () => {
  const prevPoint = {
    songKey: 'a', track: 'Warmup', artist: 'Artist A', bpm: 120, energy: 0.45,
    genre: 'Electronic', clusterId: 0,
  };
  const currentPoint = {
    songKey: 'b', track: 'Peak Set', artist: 'Artist B', bpm: 128, musicalKey: 'A minor',
    energy: 0.82, genre: 'Electronic', clusterId: 1,
  };
  const gemmaVectors = new Map([
    ['a', { songKey: 'a', vector: audioVector(0, 16), startVector: audioVector(0, 8), endVector: audioVector(1, 8), dimensions: 16 }],
    ['b', { songKey: 'b', vector: audioVector(0, 16), startVector: audioVector(1, 8), endVector: audioVector(2, 8), dimensions: 16 }],
  ]);
  const info = describeGalaxyTrackAndTransition(currentPoint, {
    prevPoint,
    cluster: { label: 'Electronic · High Energy', songs: [currentPoint, prevPoint] },
    gemmaVectors,
  });
  assert.equal(info.genre, 'Electronic');
  assert.equal(info.bpm, 128);
  assert.equal(info.musicalKey, 'A minor');
  assert.equal(info.energyPct, 82);
  assert.equal(info.clusterLabel, 'Electronic · High Energy');
  assert.equal(info.transition.fromTrack, 'Warmup');
  assert.equal(info.transition.sameCluster, false);
  assert.equal(info.transition.bpmDelta, 8);
  assert.equal(info.transition.soundMatchPct, 100);
  assert.equal(info.transition.seamMatchPct, 100);
  assert.equal(info.transition.soundMatchIsPercentile, false);
  assert.equal(info.transition.seamMatchIsPercentile, false);
  assert.equal(info.transition.soundSpaceLabel, 'embeddinggemma-2');
});

test('describeGalaxyTrackAndTransition calibrates sound and seam match as honest percentile ranks across mapped tracks', () => {
  const mkVec = angle => [Math.cos(angle), Math.sin(angle), 0, 0, 0, 0, 0, 0];
  const points = Array.from({ length: 120 }, (_, i) => ({
    songKey: `t${i}`,
    track: `Track ${i}`,
    artist: 'Artist',
    clusterId: i % 2,
  }));
  const gemmaVectors = new Map(points.map((p, i) => [
    p.songKey,
    {
      songKey: p.songKey,
      embeddingModel: 'test-model',
      dimensions: 8,
      vector: mkVec((i / 119) * 1.4),
      startVector: mkVec((i / 119) * 1.4),
      endVector: mkVec(0),
    },
  ]));

  const prevPoint = points[0];
  const closestInfo = describeGalaxyTrackAndTransition(points[1], {
    prevPoint,
    cluster: { label: 'Cluster', songs: points },
    gemmaVectors,
    points,
  });
  const medianInfo = describeGalaxyTrackAndTransition(points[60], {
    prevPoint,
    cluster: { label: 'Cluster', songs: points },
    gemmaVectors,
    points,
  });
  const farthestInfo = describeGalaxyTrackAndTransition(points[119], {
    prevPoint,
    cluster: { label: 'Cluster', songs: points },
    gemmaVectors,
    points,
  });

  assert.equal(closestInfo.transition.soundMatchIsPercentile, true);
  assert.equal(closestInfo.transition.seamMatchIsPercentile, true);
  assert.equal(closestInfo.transition.soundMatchPct, 100);
  assert.equal(closestInfo.transition.seamMatchPct, 100);
  assert.ok(medianInfo.transition.soundMatchPct >= 45 && medianInfo.transition.soundMatchPct <= 55);
  assert.ok(farthestInfo.transition.soundMatchPct <= 2);
  assert.ok(closestInfo.transition.soundMatchPct > medianInfo.transition.soundMatchPct);
  assert.ok(medianInfo.transition.soundMatchPct > farthestInfo.transition.soundMatchPct);
});

test('computeGalaxyTasteOverlay spreads focusPct and similarityPct up to 100 with no 99 ceiling', () => {
  const mkVec = angle => [Math.cos(angle), Math.sin(angle), 0, 0, 0, 0, 0, 0];
  const songs = Array.from({ length: 120 }, (_, i) => ({
    songKey: `s${i}`,
    track: `Song ${i}`,
    artist: i < 60 ? 'Artist A' : 'Artist B',
    driveFileId: `d${i}`,
  }));
  const gemmaVectors = new Map(songs.map((s, i) => [
    s.songKey,
    { songKey: s.songKey, embeddingModel: 'test-model', dimensions: 8, vector: mkVec((i / 119) * 1.4) },
  ]));
  const galaxy = buildGalaxy(songs, { minAudioSongs: 2, gemmaVectors });
  const now = Date.now();
  const overlay = computeGalaxyTasteOverlay(galaxy.points, {
    mode: 'audio',
    gemmaVectors,
    playbackEvents: [{ songKey: 's1', eventType: 'playback-replay', positionSeconds: 180, durationSeconds: 180, createdAt: now - 1000 }],
    likedSongKeys: ['s1'],
    currentSong: songs[0],
    now,
  });

  assert.equal(overlay.hasSignal, true);
  assert.equal(overlay.metricsByKey.get('s0').focusPct, 100);
  assert.equal(overlay.metricsByKey.get('s1').similarityPct, 100);
  assert.equal(overlay.metricsByKey.get('s1').matchPct, 100);
  assert.equal(formatNextPathValue({ metric: overlay.metricsByKey.get('s1'), highlightMode: 'focus', hasSignal: true }), '100%');
  const midPct = overlay.metricsByKey.get('s60').similarityPct;
  const farPct = overlay.metricsByKey.get('s119').similarityPct;
  assert.ok(midPct >= 45 && midPct <= 55, `expected median around 50, got ${midPct}`);
  assert.ok(farPct <= 2, `expected farthest near 0, got ${farPct}`);
});

test('describeGalaxyTrackAndTransition hides missing energy while preserving real numeric zero', () => {
  const missingNull = describeGalaxyTrackAndTransition({ songKey: 'n1', track: 'T1', artist: 'A', energy: null });
  const missingBlank = describeGalaxyTrackAndTransition({ songKey: 'n2', track: 'T2', artist: 'A', energy: '   ' });
  const missingUndef = describeGalaxyTrackAndTransition({ songKey: 'n3', track: 'T3', artist: 'A' });
  assert.equal(missingNull.energyPct, null);
  assert.equal(missingBlank.energyPct, null);
  assert.equal(missingUndef.energyPct, null);
  assert.ok(!missingNull.feel.includes('Low-key chill'));
  assert.ok(!missingBlank.feel.includes('Low-key chill'));

  const realZero = describeGalaxyTrackAndTransition({ songKey: 'z1', track: 'T4', artist: 'A', energy: 0 });
  const stringZero = describeGalaxyTrackAndTransition({ songKey: 'z2', track: 'T5', artist: 'A', energy: '0' });
  assert.equal(realZero.energyPct, 0);
  assert.equal(stringZero.energyPct, 0);
  assert.ok(realZero.feel.includes('Low-key chill'));
  assert.ok(stringZero.feel.includes('Low-key chill'));
});

test('computeGalaxyTasteOverlay anchors 7-day recent window to now rather than stale latest event', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 1_800_000_000_000;
  const songs = Array.from({ length: 8 }, (_, i) => ({
    songKey: `s${i}`,
    track: `Song ${i}`,
    artist: i < 4 ? 'Artist A' : 'Artist B',
    driveFileId: `drive-${i}`,
  }));
  const galaxy = buildGalaxy(songs);
  const staleEvents = [
    { songKey: 's0', eventType: 'playback-replay', positionSeconds: 180, durationSeconds: 180, createdAt: now - 14 * DAY },
    { songKey: 's1', eventType: 'playback-complete', positionSeconds: 180, durationSeconds: 180, createdAt: now - 10 * DAY },
  ];

  const overlay = computeGalaxyTasteOverlay(galaxy.points, {
    mode: galaxy.mode,
    playbackEvents: staleEvents,
    now,
  });
  assert.equal(overlay.hasSignal, true);
  const s0 = overlay.metricsByKey.get('s0');
  assert.equal(s0.delta, 0);
  assert.notEqual(s0.status, 'rising');
});

test('next-path metrics hide fake scores without signal, use real cosine similarity in match mode, and signed delta in shifts mode', () => {
  const mkVec = angle => [Math.cos(angle), Math.sin(angle), 0, 0, 0, 0, 0, 0];
  const songs = [
    { songKey: 'cur', track: 'Current', artist: 'A', driveFileId: 'd0' },
    { songKey: 'near', track: 'Near', artist: 'A', driveFileId: 'd1' },
    { songKey: 'mid', track: 'Mid', artist: 'A', driveFileId: 'd2' },
    { songKey: 'far', track: 'Far', artist: 'B', driveFileId: 'd3' },
  ];
  const gemmaVectors = new Map([
    ['cur', { songKey: 'cur', embeddingModel: 'test-model', dimensions: 8, vector: mkVec(0.0) }],
    ['near', { songKey: 'near', embeddingModel: 'test-model', dimensions: 8, vector: mkVec(0.25) }],
    ['mid', { songKey: 'mid', embeddingModel: 'test-model', dimensions: 8, vector: mkVec(0.65) }],
    ['far', { songKey: 'far', embeddingModel: 'test-model', dimensions: 8, vector: mkVec(1.1) }],
  ]);
  // Force metadata mode so 4 songs all build cleanly with 8D gemmaVectors mapped in overlay or test audio mode with minAudioSongs=2
  const galaxy = buildGalaxy(songs, { minAudioSongs: 2, gemmaVectors });
  assert.equal(galaxy.mode, 'audio');

  const noSignal = computeGalaxyTasteOverlay(galaxy.points, { mode: 'audio', gemmaVectors });
  assert.equal(noSignal.hasSignal, false);
  const noSigMetric = noSignal.metricsByKey.get('near');
  assert.equal(noSigMetric.focus, null);
  assert.equal(noSigMetric.focusPct, null);
  assert.equal(noSigMetric.matchPct, null);
  assert.equal(formatNextPathValue({ metric: noSigMetric, highlightMode: 'focus', hasSignal: false }), null);
  assert.equal(formatNextPathValue({ metric: noSigMetric, highlightMode: 'shift', hasSignal: false }), null);

  const now = Date.now();
  const events = [
    { songKey: 'far', eventType: 'playback-replay', positionSeconds: 180, durationSeconds: 180, createdAt: now - 1000 * 60 },
    { songKey: 'far', eventType: 'playback-complete', positionSeconds: 180, durationSeconds: 180, createdAt: now - 1000 * 120 },
    { songKey: 'far', eventType: 'playback-replay', positionSeconds: 180, durationSeconds: 180, createdAt: now - 1000 * 180 },
    { songKey: 'mid', eventType: 'playback-complete', positionSeconds: 180, durationSeconds: 180, createdAt: now - 1000 * 60 * 60 * 24 * 10 },
  ];
  const withCurrent = computeGalaxyTasteOverlay(galaxy.points, {
    mode: 'audio',
    gemmaVectors,
    playbackEvents: events,
    likedSongKeys: ['near', 'mid', 'far'],
    currentSong: songs[0],
    now,
  });

  const orderedMatch = selectNextConstellationSongs({
    points: galaxy.points,
    metricsByKey: withCurrent.metricsByKey,
    currentSong: songs[0],
    anchorSongKey: withCurrent.anchorSongKey,
    highlightMode: 'focus',
    hasSignal: withCurrent.hasSignal,
  });
  assert.deepEqual(orderedMatch.map(s => s.songKey), ['near', 'mid', 'far']);
  const matchPcts = orderedMatch.map(s => withCurrent.metricsByKey.get(s.songKey).matchPct);
  assert.ok(matchPcts[0] > matchPcts[1] && matchPcts[1] > matchPcts[2]);
  assert.ok(matchPcts[0] < 99);
  // The list shows direct similarity, not a rank that rounds to 100 for every top song.
  const near = withCurrent.metricsByKey.get('near');
  assert.equal(formatNextPathValue({ metric: near, highlightMode: 'focus', hasSignal: true }), `${Math.round(near.similarity * 100)}%`);
  assert.equal(formatNextPathValue({ metric: { similarity: 0.874, similarityPct: 100 } }), '87%');
  assert.equal(formatNextPathValue({ metric: { similarity: -0.2, similarityPct: 3 } }), '0%');
  assert.equal(formatNextPathValue({ metric: { focusPct: 100 }, hasSignal: true }), '100th pct');

  const orderedShift = selectNextConstellationSongs({
    points: galaxy.points,
    metricsByKey: withCurrent.metricsByKey,
    currentSong: songs[0],
    anchorSongKey: withCurrent.anchorSongKey,
    highlightMode: 'shift',
    hasSignal: withCurrent.hasSignal,
  });
  const shiftDeltas = orderedShift.map(s => withCurrent.metricsByKey.get(s.songKey).delta);
  assert.ok(shiftDeltas[0] >= shiftDeltas[1] && shiftDeltas[1] >= shiftDeltas[2]);
  const topDeltaPct = Math.round(shiftDeltas[0] * 100);
  const expectedShiftStr = topDeltaPct > 0 ? `+${topDeltaPct}%` : `${topDeltaPct}%`;
  assert.equal(
    formatNextPathValue({
      metric: withCurrent.metricsByKey.get(orderedShift[0].songKey),
      highlightMode: 'shift',
      hasSignal: true,
    }),
    expectedShiftStr,
  );
  assert.match(expectedShiftStr, /^[+-]?\d+%$/);

  const withoutCurrent = computeGalaxyTasteOverlay(galaxy.points, {
    mode: 'audio',
    gemmaVectors,
    playbackEvents: events,
    likedSongKeys: ['mid'],
    now,
  });
  const seedShift = selectNextConstellationSongs({
    points: galaxy.points,
    metricsByKey: withoutCurrent.metricsByKey,
    anchorSongKey: withoutCurrent.anchorSongKey,
    highlightMode: 'shift',
    hasSignal: withoutCurrent.hasSignal,
  });
  assert.equal(seedShift[0].songKey, 'far');
});

test('module-level galaxy and overlay caches hit across remounts and invalidate on length/size revisions', () => {
  clearGalaxyCache();
  const songs = Array.from({ length: 16 }, (_, i) => ({
    songKey: `c${i}`,
    track: `Track ${i}`,
    artist: i < 8 ? 'Artist A' : 'Artist B',
    driveFileId: `d${i}`,
  }));
  const gemmaVectors = new Map(songs.map((s, i) => [
    s.songKey,
    {
      songKey: s.songKey,
      embeddingModel: 'fusion-v4',
      dimensions: 16,
      vector: Float32Array.from(audioVector(i < 8 ? 0 : 1, 16)),
    },
  ]));

  assert.equal(getCachedGalaxy(songs, { preference: 'auto', gemmaVectors }), null);
  const built = buildGalaxy(songs, { preference: 'auto', gemmaVectors });
  setCachedGalaxy(songs, { preference: 'auto', gemmaVectors }, built);

  // Same identities and revisions => instant hit.
  assert.equal(getCachedGalaxy(songs, { preference: 'auto', gemmaVectors }), built);
  // Different preference => miss.
  assert.equal(getCachedGalaxy(songs, { preference: 'metadata', gemmaVectors }), null);

  // Mutating songs length invalidates cache even when array identity is unchanged.
  songs.push({ songKey: 'c16', track: 'Track 16', artist: 'Artist B', driveFileId: 'd16' });
  assert.equal(getCachedGalaxy(songs, { preference: 'auto', gemmaVectors }), null);
  songs.pop();
  setCachedGalaxy(songs, { preference: 'auto', gemmaVectors }, built);
  assert.equal(getCachedGalaxy(songs, { preference: 'auto', gemmaVectors }), built);

  // Mutating gemmaVectors size invalidates cache even when Map identity is unchanged.
  gemmaVectors.set('extra', { songKey: 'extra', embeddingModel: 'fusion-v4', dimensions: 16, vector: Float32Array.from(audioVector(2, 16)) });
  assert.equal(getCachedGalaxy(songs, { preference: 'auto', gemmaVectors }), null);
  gemmaVectors.delete('extra');

  // Overlay cache hits across remounts and invalidates on playbackEvents/likedSongKeys length changes.
  const events = [{ songKey: 'c0', eventType: 'playback-complete', positionSeconds: 180, durationSeconds: 180, createdAt: Date.now() }];
  const liked = ['c0'];
  const firstOverlay = getCachedGalaxyTasteOverlay(built.points, {
    mode: built.mode,
    gemmaVectors,
    playbackEvents: events,
    likedSongKeys: liked,
    currentSong: songs[0],
  });
  const secondOverlay = getCachedGalaxyTasteOverlay(built.points, {
    mode: built.mode,
    gemmaVectors,
    playbackEvents: events,
    likedSongKeys: liked,
    currentSong: songs[0],
  });
  assert.equal(secondOverlay, firstOverlay);

  liked.push('c1');
  const afterLikeOverlay = getCachedGalaxyTasteOverlay(built.points, {
    mode: built.mode,
    gemmaVectors,
    playbackEvents: events,
    likedSongKeys: liked,
    currentSong: songs[0],
  });
  assert.notEqual(afterLikeOverlay, firstOverlay);
  clearGalaxyCache();
});

test('computeGalaxyAsync transfers Float32Arrays once per vector-map revision and matches buildGalaxy', async () => {
  clearGalaxyCache();
  resetGalaxyWorkerForTests();

  const songs = Array.from({ length: 24 }, (_, i) => ({
    songKey: `w${i}`,
    track: `Song ${i}`,
    artist: i < 12 ? 'Alpha' : 'Beta',
    genre: i < 12 ? 'Electronic' : 'Jazz',
    driveFileId: `drive-${i}`,
  }));
  const gemmaVectors = new Map(songs.map((s, i) => [
    s.songKey,
    {
      songKey: s.songKey,
      embeddingModel: 'fusion-v4',
      dimensions: 16,
      vector: Float32Array.from(audioVector(i < 12 ? 0 : 1, 16)),
    },
  ]));

  const posted = [];
  let handler = createGalaxyWorkerHandler();
  const createWorker = () => {
    const instance = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      terminate() {},
      postMessage(msg, transfer = []) {
        posted.push({ type: msg.type, transferLen: transfer.length, hasFloat32: msg.buffer instanceof Float32Array });
        const { reply } = handler(msg);
        queueMicrotask(() => {
          instance.onmessage?.({ data: reply });
        });
      },
    };
    return instance;
  };

  const expectedAuto = buildGalaxy(songs, { preference: 'auto', gemmaVectors });
  const actualAuto = await computeGalaxyAsync(songs, { preference: 'auto', gemmaVectors, createWorker });
  assert.deepEqual(actualAuto, expectedAuto);

  // Toggling to metadata space must NOT re-send sync-vectors or sync-songs.
  const expectedMeta = buildGalaxy(songs, { preference: 'metadata', gemmaVectors });
  const actualMeta = await computeGalaxyAsync(songs, { preference: 'metadata', gemmaVectors, createWorker });
  assert.deepEqual(actualMeta, expectedMeta);

  // Subset filtering reuses both synced songs and synced vectors.
  const subset = songs.slice(0, 14);
  const expectedSubset = buildGalaxy(subset, {
    preference: 'auto',
    gemmaVectors,
  });
  const actualSubset = await computeGalaxyAsync(subset, {
    preference: 'auto',
    gemmaVectors,
    cacheKeyContext: { sourceSongs: songs, filterMode: 'ready', cappedTailKey: '' },
    createWorker,
  });
  assert.deepEqual(actualSubset, expectedSubset);

  const syncVectorMsgs = posted.filter(m => m.type === 'sync-vectors');
  const syncSongMsgs = posted.filter(m => m.type === 'sync-songs');
  assert.equal(syncVectorMsgs.length, 1);
  assert.equal(syncVectorMsgs[0].hasFloat32, true);
  assert.ok(syncVectorMsgs[0].transferLen >= 1);
  assert.equal(syncSongMsgs.length, 1);

  // Verify SYNC_REQUIRED recovery if worker state is lost.
  handler = createGalaxyWorkerHandler();
  const subset2 = songs.slice(2, 16);
  const actualAfterRestart = await computeGalaxyAsync(subset2, {
    preference: 'auto',
    gemmaVectors,
    cacheKeyContext: { sourceSongs: songs, filterMode: 'ready', cappedTailKey: 'w15' },
    createWorker,
  });
  assert.deepEqual(actualAfterRestart, buildGalaxy(subset2, { preference: 'auto', gemmaVectors }));

  resetGalaxyWorkerForTests();
  clearGalaxyCache();
});
