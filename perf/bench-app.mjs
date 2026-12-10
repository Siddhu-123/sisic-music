/** Offline Node benchmark. Fresh --expose-gc processes isolate each repeat. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inputs = {
  v3: path.resolve(root, '../mac-app/.cache/embeddinggemma2/vectors-v3.json'),
  v4: path.resolve(root, '../mac-app/.cache/fusion-v4/vectors-v4.json'),
};
const repeats = 5;
function stats(values) {
  const s = [...values].sort((a, b) => a - b);
  return { median: s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2,
    p95: s[Math.ceil(s.length * .95) - 1], max: s.at(-1), min: s[0], n: s.length };
}
function random(seed = 7) {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
}
const timed = fn => { const t = performance.now(); const value = fn(); return { ms: performance.now() - t, value }; };

if (process.argv[2] === '--child') {
  // Import real application code, as node:test does. No IndexedDB reads/writes.
  const { decodeInt8Base64Unit, gemmaNeighbors } = await import('../src/services/gemmaVectors.js');
  const { buildContextualTasteProfile, rankContextualSongs } = await import('../src/services/contextualRecommendationService.js');
  const label = process.argv[3];
  const text = fs.readFileSync(inputs[label], 'utf8');
  global.gc();
  const baseline = process.memoryUsage();
  const parsed = timed(() => JSON.parse(text));
  const payload = parsed.value;
  const decode = timed(() => payload.songs.map(song => {
    const row = { songKey: song.songKey, embeddingModel: payload.model, dimensions: payload.dimensions,
      artist: song.artist || '', title: song.title || '', album: song.album || '' };
    for (const [field, encoded, scale, dims] of [
      ['vector', 'vectorI8', 'vectorScale', payload.dimensions],
      ['startVector', 'startI8', 'startScale', payload.boundaryDimensions],
      ['endVector', 'endI8', 'endScale', payload.boundaryDimensions],
      ['tagVector', 'tagI8', 'tagScale', payload.tagDimensions],
    ]) {
      row[field] = song[encoded] ? decodeInt8Base64Unit(song[encoded], song[scale], dims) : null;
      if (song[encoded]) assert.equal(row[field]?.length, dims);
    }
    return row;
  }));
  global.gc();
  const retained = process.memoryUsage();
  const rows = decode.value;
  // The real decoder returns Number[], so measure explicit Float32 conversions separately.
  let mainFloat32Bytes = 0, allFloat32Bytes = 0;
  for (const row of rows) for (const field of ['vector', 'startVector', 'endVector', 'tagVector']) {
    if (!row[field]) continue;
    const bytes = Float32Array.from(row[field]).byteLength;
    allFloat32Bytes += bytes;
    if (field === 'vector') mainFloat32Bytes += bytes;
  }
  const commonKeys = JSON.parse(fs.readFileSync(path.join(root, 'perf/common-keys.json'), 'utf8'));
  const byKey = new Map();
  for (const row of rows) if (!byKey.has(row.songKey)) byKey.set(row.songKey, row);
  const commonRows = commonKeys.map(key => byKey.get(key));
  assert.ok(commonRows.every(Boolean));
  function workload(selected) {
    const rng = random();
    const seeds = Array.from({ length: 500 }, () => selected[Math.floor(rng() * selected.length)].songKey);
    const cold = timed(() => gemmaNeighbors(seeds[0], selected, 12));
    assert.equal(cold.value.length, 12);
    // Warm JIT paths; keep the initial call and all 500 timings separately.
    for (let i = 0; i < 10; i++) gemmaNeighbors(seeds[i], selected, 12);
    const neighborsMs = seeds.map(seed => {
      const run = timed(() => gemmaNeighbors(seed, selected, 12));
      assert.equal(run.value.length, 12);
      return run.ms;
    });
    const songs = selected.map(row => ({ songKey: row.songKey, artist: row.artist,
      track: row.title, album: row.album, duration: 200 }));
    const gemmaVectors = new Map(selected.map(row => [row.songKey, row]));
    const now = Date.parse('2026-11-16T08:00:00Z');
    const eventRng = random(7);
    const history = Array.from({ length: 200 }, (_, i) => ({
      id: `bench-${i}`, songKey: songs[Math.floor(eventRng() * songs.length)].songKey,
      eventType: i % 5 === 0 ? 'user-skip' : 'playback-complete',
      createdAt: new Date(now - (200 - i) * 240000).toISOString(),
      positionSeconds: i % 5 === 0 ? 10 : 200, durationSeconds: 200,
    }));
    const options = { gemmaVectors, now, targetSpace: 'gemma', targetModel: payload.model,
      targetDimensions: payload.dimensions, currentContext: { hour: 18, timeBucket: 'evening', deviceType: 'desktop' } };
    const profile = timed(() => buildContextualTasteProfile(songs, history, options));
    assert.equal(profile.value.spaceMeta.dimensions, payload.dimensions);
    assert.ok(profile.value.positiveSignalCount > 0);
    const rank = timed(() => rankContextualSongs(songs, { ...options, profile: profile.value }));
    assert.ok(rank.value.length > 0);
    return { row_count: selected.length, cold_neighbor_ms: cold.ms, neighbor_ms: neighborsMs,
      neighbor_summary_ms: stats(neighborsMs), profile_ms: profile.ms, rank_ms: rank.ms,
      profile_and_rank_ms: profile.ms + rank.ms, history_events: history.length,
      positive_signals: profile.value.positiveSignalCount, ranked_count: rank.value.length };
  }
  const order = Number(process.argv[4]) % 2 ? ['common', 'full'] : ['full', 'common'];
  const workloads = {};
  for (const name of order) workloads[name] = workload(name === 'full' ? rows : commonRows);
  console.log(JSON.stringify({ parse_ms: parsed.ms, decode_all_fields_ms: decode.ms,
    before: baseline, after: retained,
    heap_delta_bytes: retained.heapUsed - baseline.heapUsed,
    rss_delta_bytes: retained.rss - baseline.rss,
    main_float32_bytes: mainFloat32Bytes, all_fields_float32_bytes: allFloat32Bytes,
    workloads }));
} else {
  const packs = Object.fromEntries(Object.entries(inputs).map(([label, p]) => [label, JSON.parse(fs.readFileSync(p, 'utf8'))]));
  const v4Keys = new Set(packs.v4.songs.map(s => s.songKey));
  const commonKeys = [...new Set(packs.v3.songs.map(s => s.songKey))].filter(key => v4Keys.has(key)).sort();
  const keyPath = path.join(root, 'perf/common-keys.json');
  fs.writeFileSync(keyPath, JSON.stringify(commonKeys));
  const app = { measured_at: new Date().toISOString(), node: process.version, repeats,
    method: 'Five fresh processes per pack, alternating pack order. Post-GC parse+decode retained heap/RSS excludes source text and module imports. All song fields decoded; centroids excluded. Float32 bytes from explicit conversions; application decoder retains Number[]. Warm neighbors: 500 seed-7 random queries/repeat, k=12, default full-scan threshold 8000. Common corpus: first row per shared songKey, sorted identically. Context profile/rank: one call each per fresh process, 200 fixed events, no DB/network.',
    common_unique_song_keys: commonKeys.length, packs: {} };
  for (const label of ['v3', 'v4']) {
    const bytes = fs.readFileSync(inputs[label]);
    app.packs[label] = { path: inputs[label], model: packs[label].model, dimensions: packs[label].dimensions,
      song_count: packs[label].songs.length, json_bytes: bytes.length, gzip_bytes: gzipSync(bytes).length, runs: [] };
  }
  try {
    for (let r = 0; r < repeats; r++) for (const label of r % 2 ? ['v4', 'v3'] : ['v3', 'v4']) {
      const child = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), '--child', label, String(r)],
        { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, NODE_OPTIONS: '' } });
      if (child.status !== 0) throw new Error(child.stderr || child.stdout);
      app.packs[label].runs.push(JSON.parse(child.stdout.trim()));
      console.error(`${label} repeat ${r + 1}/${repeats} complete`);
    }
    for (const pack of Object.values(app.packs)) {
      pack.summary = {};
      for (const metric of ['parse_ms', 'decode_all_fields_ms', 'heap_delta_bytes', 'rss_delta_bytes', 'main_float32_bytes', 'all_fields_float32_bytes'])
        pack.summary[metric] = stats(pack.runs.map(r => r[metric]));
      pack.summary.workloads = {};
      for (const name of ['full', 'common']) {
        const runs = pack.runs.map(r => r.workloads[name]);
        pack.summary.workloads[name] = { neighbor_ms: stats(runs.flatMap(r => r.neighbor_ms)),
          per_run_neighbor_median_ms: stats(runs.map(r => r.neighbor_summary_ms.median)),
          profile_ms: stats(runs.map(r => r.profile_ms)), rank_ms: stats(runs.map(r => r.rank_ms)),
          profile_and_rank_ms: stats(runs.map(r => r.profile_and_rank_ms)) };
      }
    }
    const resultPath = path.join(root, 'perf/results.json');
    const results = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath)) : {};
    results.app = app;
    fs.writeFileSync(resultPath, JSON.stringify(results, null, 2) + '\n');
  } finally { fs.rmSync(keyPath, { force: true }); }
}
