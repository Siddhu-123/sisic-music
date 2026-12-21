import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGalaxy,
  computeGalaxyWorkerRaw,
  createGalaxyWorkerHandler,
  hydrateGalaxyFromWorker,
  labelCluster,
  packSongsForWorker,
  packVectorsForWorker,
} from './galaxyCompute.js';

function makeSyntheticSongs(count = 40) {
  const genres = ['Pop', 'Electronic', 'Jazz', 'Rock'];
  return Array.from({ length: count }, (_, i) => ({
    songKey: `song-${i}`,
    track: i % 3 === 0 ? `Chill Study ${i}` : `Track ${i}`,
    artist: `Artist ${i % 6}`,
    album: `Album ${i % 4}`,
    genre: genres[i % genres.length],
    year: 1995 + (i % 30),
    energy: (i % 10) / 10,
    driveFileId: `drive-${i}`,
  }));
}

function makeFloat32UnitVector(seed, dims = 64) {
  const vec = new Float32Array(dims);
  let sumSq = 0;
  for (let d = 0; d < dims; d++) {
    const val = Math.sin((seed + 1) * 0.37 + d * 0.71);
    vec[d] = val;
    sumSq += val * val;
  }
  const norm = Math.sqrt(sumSq) || 1;
  for (let d = 0; d < dims; d++) vec[d] /= norm;
  return vec;
}

test('worker compute + hydration equals buildGalaxy output on synthetic audio set', () => {
  const songs = makeSyntheticSongs(36);
  const gemmaVectors = new Map(songs.slice(0, 30).map((song, i) => [
    song.songKey,
    {
      songKey: song.songKey,
      embeddingModel: 'fusion-v4',
      dimensions: 64,
      vector: makeFloat32UnitVector(i, 64),
    },
  ]));

  const direct = buildGalaxy(songs, { gemmaVectors });
  assert.equal(direct.mode, 'audio');
  assert.equal(direct.excluded, 6);

  const handler = createGalaxyWorkerHandler();
  const packedVecs = packVectorsForWorker(gemmaVectors);
  assert.ok(packedVecs.buffer instanceof Float32Array);
  assert.equal(packedVecs.buffer.length, 30 * 64);
  assert.ok(packedVecs.transfer.includes(packedVecs.buffer.buffer));

  const syncVecRes = handler({
    type: 'sync-vectors',
    vectorsId: 1,
    keys: packedVecs.keys,
    models: packedVecs.models,
    packRevisions: packedVecs.packRevisions,
    dims: packedVecs.dims,
    buffer: packedVecs.buffer,
  });
  assert.equal(syncVecRes.reply.type, 'synced-vectors');

  const packedSongs = packSongsForWorker(songs, { includeInlineVectors: false });
  const syncSongRes = handler({
    type: 'sync-songs',
    songsId: 2,
    songs: packedSongs.songs,
    inlineDims: packedSongs.inlineDims,
    inlineBuffer: packedSongs.inlineBuffer,
  });
  assert.equal(syncSongRes.reply.type, 'synced-songs');

  const buildRes = handler({
    type: 'build-galaxy',
    requestId: 10,
    songsId: 2,
    vectorsId: 1,
    preference: 'auto',
  });
  assert.equal(buildRes.reply.type, 'galaxy-result');
  assert.equal(buildRes.transfer.length, 3);
  assert.ok(buildRes.reply.coords instanceof Float64Array);
  assert.ok(buildRes.reply.assignments instanceof Int32Array);
  assert.ok(buildRes.reply.indices instanceof Int32Array);

  const fromWorker = hydrateGalaxyFromWorker(songs, buildRes.reply);
  assert.deepEqual(fromWorker, direct);

  // Switching to metadata space reuses the already-synced songs & vectors in the worker.
  const directMeta = buildGalaxy(songs, { preference: 'metadata', gemmaVectors });
  const buildMetaRes = handler({
    type: 'build-galaxy',
    requestId: 11,
    songsId: 2,
    vectorsId: 1,
    preference: 'metadata',
  });
  const fromWorkerMeta = hydrateGalaxyFromWorker(songs, buildMetaRes.reply);
  assert.deepEqual(fromWorkerMeta, directMeta);
});

test('worker compute handles inline audio vectors via transferred Float32Array', () => {
  const songs = makeSyntheticSongs(20).map((song, i) => ({
    ...song,
    vectorType: 'learned-audio',
    model: 'msd-musicnn-1',
    dimensions: 32,
    vector: makeFloat32UnitVector(i, 32),
  }));

  const direct = buildGalaxy(songs);
  const packedSongs = packSongsForWorker(songs, { includeInlineVectors: true });
  assert.ok(packedSongs.inlineBuffer instanceof Float32Array);
  assert.equal(packedSongs.inlineBuffer.length, 20 * 32);
  assert.ok(packedSongs.transfer.includes(packedSongs.inlineBuffer.buffer));

  const handler = createGalaxyWorkerHandler();
  handler({
    type: 'sync-songs',
    songsId: 1,
    songs: packedSongs.songs,
    inlineDims: packedSongs.inlineDims,
    inlineBuffer: packedSongs.inlineBuffer,
  });
  const res = handler({ type: 'build-galaxy', requestId: 1, songsId: 1, vectorsId: 0 });
  const fromWorker = hydrateGalaxyFromWorker(songs, res.reply);
  assert.deepEqual(fromWorker, direct);
});

test('worker returns SYNC_REQUIRED when state is missing and computes subsets cleanly', () => {
  const songs = makeSyntheticSongs(16);
  const handler = createGalaxyWorkerHandler();
  const missing = handler({ type: 'build-galaxy', requestId: 1, songsId: 99, vectorsId: 0 });
  assert.equal(missing.reply.type, 'error');
  assert.equal(missing.reply.code, 'SYNC_REQUIRED');

  const packed = packSongsForWorker(songs);
  handler({ type: 'sync-songs', songsId: 1, songs: packed.songs });
  const subsetIndices = Int32Array.from([0, 2, 4, 6, 8, 10]);
  const res = handler({ type: 'build-galaxy', requestId: 2, songsId: 1, vectorsId: 0, subsetIndices });
  const subsetSongs = Array.from(subsetIndices, idx => songs[idx]);
  assert.deepEqual(hydrateGalaxyFromWorker(subsetSongs, res.reply), buildGalaxy(subsetSongs));
});

test('computeGalaxyWorkerRaw preserves cluster labels and handles empty inputs', () => {
  const empty = computeGalaxyWorkerRaw([]);
  assert.equal(empty.indices.length, 0);
  assert.equal(empty.clustersMeta.length, 0);

  const songs = [
    { songKey: 'a1', track: 'One', artist: 'Artist X', genre: 'Jazz' },
    { songKey: 'a2', track: 'Two', artist: 'Artist X', genre: 'Jazz' },
  ];
  assert.equal(labelCluster(songs), 'Jazz · Artist X');
  const rockSongs = [
    { songKey: 'r1', track: 'One', artist: 'Artist X', genre: 'Rock' },
    { songKey: 'r2', track: 'Two', artist: 'Artist X', genre: 'Rock' },
  ];
  assert.equal(labelCluster(rockSongs), 'Rock · Artist X');
});

test('labelCluster never names a cluster after the Unknown Artist placeholder', () => {
  const songs = [
    { songKey: 'u1', track: 'One', artist: 'Unknown Artist', genre: 'Romantic' },
    { songKey: 'u2', track: 'Two', artist: 'Unknown Artist', genre: 'Romantic' },
  ];
  assert.equal(labelCluster(songs), 'Romantic');
});
