import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildArtistMix, buildDailyMixes, buildDecadeMix, buildDevilMix, buildGenreMix, buildLongMix,
  buildMoodMix, buildNicheMix, buildTextMix, createInfiniteMix, flowItem,
} from './mixEngine.js';
import { transitionCost } from './flowPath.js';

function fixture(countPerCluster = 6) {
  const songs = [];
  const vectors = new Map();
  const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let c = 0; c < axes.length; c++) for (let i = 0; i < countPerCluster; i++) {
    const songKey = `c${c}-${i}`;
    const vector = [...axes[c]];
    songs.push({
      songKey, artist: c === 0 ? 'Artist A' : `Artist ${c}`, track: c === 1 ? `Rainy Night ${i}` : `Track ${i}`,
      genre: c === 0 ? 'Rock' : c === 1 ? 'Jazz' : 'Classical', year: c === 0 ? 1984 : c === 1 ? 1995 : 2005,
      bpm: 100 + c, key: `${c + 1}A`, energy: c * 0.2, duration: 180,
    });
    vectors.set(songKey, { vector, startVector: vector, endVector: vector });
  }
  return { songs, gemmaVectors: vectors, date: '2026-10-16' };
}
const keys = songs => songs.map(song => song.songKey);
const majority = (songs, prefix) => songs.filter(song => song.songKey.startsWith(prefix)).length;

test('infinite mix excludes versions of current and recent works and keeps works unique in its window', () => {
  const now = Date.now();
  const songs = [
    { songKey: 'seed', artist: 'A', track: 'Seed' }, { songKey: 'seed-v', artist: 'A', track: 'Seed (Remix)' },
    { songKey: 'recent', artist: 'B', track: 'Recent' }, { songKey: 'recent-v', artist: 'B', track: 'Recent (Remix)' },
    { songKey: 'x', artist: 'C', track: 'X' }, { songKey: 'x-v', artist: 'C', track: 'X (Remix)' },
    { songKey: 'y', artist: 'D', track: 'Y' }, { songKey: 'z', artist: 'E', track: 'Z' },
  ];
  const gemmaVectors = new Map(songs.map(song => [song.songKey, { vector: [1, 0] }]));
  const mix = createInfiniteMix({ songs, gemmaVectors, now, events: [{ eventType: 'playback-start', songKey: 'recent', createdAt: new Date(now - 1000).toISOString() }] }, { seedKey: 'seed', rng: () => 0 });
  const picks = Array.from({ length: 3 }, () => mix.next());
  assert.ok(picks.every(Boolean));
  assert.ok(picks.every(song => !['seed-v', 'recent', 'recent-v'].includes(song.songKey)));
  assert.ok(picks.filter(song => ['x', 'x-v'].includes(song.songKey)).length <= 1);
  assert.ok(mix.next(), 'radio continues when some works are excluded by playback history');
});

test('infinite mix excludes the seed work even when the seed has no vector', () => {
  const songs = [{ songKey: 'seed', artist: 'A', track: 'Hit' }, { songKey: 'version', artist: 'A', track: 'Hit (Remix)' }, { songKey: 'other', artist: 'B', track: 'Other' }];
  const gemmaVectors = new Map(songs.slice(1).map(song => [song.songKey, { vector: [1, 0] }]));
  assert.equal(createInfiniteMix({ songs, gemmaVectors }, { seedKey: 'seed', rng: () => 0 }).next()?.songKey, 'other');
});

test('artist, decade, genre, mood and text mixes expand around their matching Gemma cluster', () => {
  const ctx = fixture();
  assert.ok(majority(buildArtistMix('Artist A', ctx), 'c0-') >= 5);
  assert.ok(majority(buildDecadeMix(1980, ctx), 'c0-') >= 5);
  assert.ok(majority(buildGenreMix('Jazz', ctx), 'c1-') >= 5);
  assert.ok(majority(buildMoodMix('Melancholic', ctx), 'c1-') >= 5);
  assert.ok(majority(buildTextMix([0, 1, 0], ctx), 'c1-') >= 5);
  assert.ok(majority(buildTextMix([0, 1, 0], { ...ctx, textVector: [0, 0, 1] }), 'c2-') >= 5);
});

test('niche mix selects distant neutral songs and daily mixes are deterministic for a date', () => {
  const ctx = fixture(8);
  ctx.affinities = new Map(ctx.songs.map(song => [song.songKey, { score: 0 }]));
  const first = buildDailyMixes(ctx, { count: 3, size: 5 });
  const again = buildDailyMixes(ctx, { count: 3, size: 5 });
  assert.deepEqual(first.map(mix => keys(mix.songs)), again.map(mix => keys(mix.songs)));
  const niche = buildNicheMix(ctx);
  assert.equal(niche.length, 24);
});

test('devil mix includes every vector song once and improves over random order', () => {
  const ctx = fixture(10);
  const ordered = buildDevilMix({ ...ctx, timeBudgetMs: 500 });
  assert.deepEqual(new Set(keys(ordered)).size, ctx.songs.length);
  const opts = {};
  const cost = list => list.slice(1).reduce((sum, song, i) => {
    const before = list[i];
    const beforeVector = ctx.gemmaVectors.get(before.songKey).vector;
    const afterVector = ctx.gemmaVectors.get(song.songKey).vector;
    return sum + transitionCost({ vector: beforeVector, end: beforeVector, bpm: before.bpm, key: before.key, energy: before.energy }, { vector: afterVector, start: afterVector, bpm: song.bpm, key: song.key, energy: song.energy }, opts);
  }, 0);
  const randomOrder = [...ctx.songs].sort((a, b) => (Number(a.songKey.match(/-(\d+)/)?.[1]) * 7 + Number(a.songKey[1]) * 11)
    - (Number(b.songKey.match(/-(\d+)/)?.[1]) * 7 + Number(b.songKey[1]) * 11));
  assert.ok(cost(ordered) < cost(randomOrder));
});

test('6,000 song devil mix stays within five seconds and returns the full library', { timeout: 5000 }, () => {
  const ctx = fixture(2000);
  const start = performance.now();
  const result = buildDevilMix({ ...ctx, timeBudgetMs: 1800, totalBudgetMs: 2200 });
  assert.equal(result.length, 6000);
  assert.ok(performance.now() - start < 5000);
});

test('infinite mix avoids the last 50 songs and an early skip steers away from its direction', () => {
  const songs = [];
  const gemmaVectors = new Map();
  for (let i = 0; i < 70; i++) {
    const songKey = `s${i}`;
    const vector = i < 35 ? [1, 0] : [-1, 0];
    songs.push({ songKey, artist: `A${i}`, bpm: 120, key: '8A', energy: 0.5 });
    gemmaVectors.set(songKey, { vector, startVector: vector, endVector: vector });
  }
  const mix = createInfiniteMix({ songs, gemmaVectors }, { seedKey: 's0', rng: () => 0 });
  const first = mix.next();
  mix.observe({ eventType: 'user-skip', songKey: first.songKey, positionSeconds: 2 });
  const second = mix.next();
  assert.ok(gemmaVectors.get(second.songKey).vector[0] < 0);
  const resultKeys = [first.songKey, second.songKey];
  for (let i = 0; i < 49; i++) resultKeys.push(mix.next().songKey);
  assert.equal(new Set(resultKeys).size, resultKeys.length);
});

test('long mix respects durationSeconds and small-library radio keeps going', () => {
  const unitVec = i => Array.from({ length: 8 }, (_, d) => (d === i % 8 ? 1 : 0.1));
  const songs = Array.from({ length: 10 }, (_, i) => ({ songKey: `d${i}`, artist: `A${i}`, track: `T${i}`, durationSeconds: 3600 }));
  const gemmaVectors = new Map(songs.map((song, i) => [song.songKey, { vector: unitVec(i) }]));
  const long = buildLongMix({ songs, gemmaVectors, events: [] }, { minutes: 180 });
  assert.ok(long.length <= 3, `3 hours of 1-hour songs gave ${long.length}`);
  const radio = createInfiniteMix({ songs, gemmaVectors, events: [] }, { rng: () => 0.5 });
  const picks = Array.from({ length: 25 }, () => radio.next());
  assert.ok(picks.every(Boolean), 'radio stalled on a 10-song library');
});

test('long mix never exceeds its stated budget and skips tracks of unknown length', () => {
  const unitVec = i => Array.from({ length: 8 }, (_, d) => (d === i % 8 ? 1 : 0.1));
  const lengths = [600, 0, 900, undefined, 1200, 500, 700, null, 800, 400];
  const songs = lengths.map((durationSeconds, i) => ({ songKey: `b${i}`, artist: `A${i}`, track: `T${i}`, ...(durationSeconds === undefined ? {} : { durationSeconds }) }));
  const gemmaVectors = new Map(songs.map((song, i) => [song.songKey, { vector: unitVec(i) }]));
  const budgetMinutes = 30;
  const long = buildLongMix({ songs, gemmaVectors, events: [] }, { minutes: budgetMinutes });
  const total = long.reduce((sum, song) => sum + (Number(song.durationSeconds) || 0), 0);
  assert.ok(long.length > 0, 'expected some tracks inside the budget');
  assert.ok(long.every(song => Number(song.durationSeconds) > 0), 'unknown-length tracks must be skipped');
  assert.ok(total <= budgetMinutes * 60, `mix ran ${total}s over a ${budgetMinutes * 60}s budget`);
});

test('flow items keep missing energy as null instead of 0', () => {
  const vectors = new Map([['e1', { vector: [1, 0] }], ['e2', { vector: [0, 1] }]]);
  const ctx = { songs: [], gemmaVectors: vectors };
  assert.equal(flowItem(ctx, { songKey: 'e1', energy: null }).energy, null);
  assert.equal(flowItem(ctx, { songKey: 'e1' }).energy, null);
  assert.equal(flowItem(ctx, { songKey: 'e1', energy: '' }).energy, null);
  assert.equal(flowItem(ctx, { songKey: 'e1', energy: 0 }).energy, 0);
  assert.equal(flowItem(ctx, { songKey: 'e1', energy: 0.7 }).energy, 0.7);
});

test('generated finite mixes contain one version of each work', () => {
  const ctx = fixture(3);
  const version = { ...ctx.songs[0], songKey: 'version', track: `${ctx.songs[0].track} (Remix)` };
  ctx.songs.push(version);
  ctx.gemmaVectors.set(version.songKey, ctx.gemmaVectors.get(ctx.songs[0].songKey));
  for (const songs of [buildDevilMix(ctx), buildTextMix([1, 0, 0], ctx), ...buildDailyMixes(ctx).map(mix => mix.songs)]) {
    assert.ok(songs.filter(s => s.songKey === version.songKey || s.songKey === ctx.songs[0].songKey).length <= 1);
  }
});

test('infinite mix keeps going when every song was played in the last 3 hours', () => {
  const ctx = fixture(2);
  const now = Date.now();
  ctx.now = now;
  ctx.events = ctx.songs.map((song, i) => ({ eventType: 'playback-start', songKey: song.songKey, createdAt: new Date(now - (i + 1) * 60000).toISOString() }));
  const mix = createInfiniteMix(ctx, { seedKey: ctx.songs[0].songKey, rng: () => 0 });
  const picks = [mix.next(), mix.next(), mix.next()];
  assert.ok(picks.every(Boolean));
  for (let i = 1; i < picks.length; i++) assert.notEqual(picks[i].songKey, picks[i - 1].songKey);
});
