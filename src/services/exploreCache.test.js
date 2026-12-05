import assert from 'node:assert/strict';
import test from 'node:test';
import { afterPaint, cachedSignature, createLastResultCache, createResultCache, songRankingSignature } from './exploreCache.js';

test('cachedSignature computes once per array identity', () => {
  const songs = [{ a: 1 }];
  let calls = 0;
  const compute = () => { calls += 1; return 'sig'; };
  assert.equal(cachedSignature(songs, compute), 'sig');
  assert.equal(cachedSignature(songs, compute), 'sig');
  assert.equal(calls, 1);
  assert.equal(cachedSignature([...songs], compute), 'sig');
  assert.equal(calls, 2);
});

test('createLastResultCache reuses a result only while all parts are identical', () => {
  const cache = createLastResultCache();
  const vectors = new Map();
  assert.equal(cache.get(['a', 1, vectors]), undefined);
  cache.set(['a', 1, vectors], { ok: true });
  assert.deepEqual(cache.get(['a', 1, vectors]), { ok: true });
  assert.equal(cache.get(['a', 2, vectors]), undefined);
  assert.equal(cache.get(['a', 1, new Map()]), undefined);
  assert.equal(cache.get(['a', 1]), undefined);
});

test('afterPaint runs asynchronously and can be cancelled', async () => {
  let ran = 0;
  afterPaint(() => { ran += 1; });
  assert.equal(ran, 0);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ran, 1);
  const cancel = afterPaint(() => { ran += 1; });
  cancel();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ran, 1);
});

test('songRankingSignature changes for every ranking input, not just a subset of fields', () => {
  const base = [
    { songKey: 'a', driveFileId: 'd1', track: 'Song', artist: 'Band', album: 'Album', genre: 'Rock', year: 1990, durationSeconds: 200, playCount: 3, lyrics: 'la la' },
    { songKey: 'b', track: 'Other', artist: 'Band 2' },
  ];
  const sig = songRankingSignature(base);
  assert.notEqual(songRankingSignature(base.map(song => ({ ...song }))), sig, 'a new snapshot gets a distinct signature');
  const variants = [
    { track: 'Renamed' }, { artist: 'Someone Else' }, { album: 'New album' }, { playCount: 4 },
    { lyrics: 'changed' }, { description: 'added' }, { releaseDate: '1990-01-01' }, { energy: 0.4 },
    { lastPlayedAt: 1234 }, { deleted: true }, { isDuplicate: true }, { songKey: 'c' },
  ];
  for (const change of variants) {
    const next = base.map((song, index) => (index === 0 ? { ...song, ...change } : song));
    assert.notEqual(songRankingSignature(next), sig, `change ${JSON.stringify(change)} must invalidate the cache`);
  }
  assert.notEqual(songRankingSignature(base.slice(1)), sig, 'removing a song must invalidate the cache');
  assert.notEqual(songRankingSignature([{ energy: null }]), songRankingSignature([{ energy: 0 }]), 'null and 0 are different values');
  assert.notEqual(songRankingSignature([{ a: '1' }]), songRankingSignature([{ a: 1 }]), 'string and number are different values');
});

test('songRankingSignature handles empty and non-array input', () => {
  assert.equal(songRankingSignature(null), songRankingSignature(undefined));
  assert.ok(songRankingSignature(null).startsWith('0:'));
});


test('snapshot signatures track length and explicit revision', () => {
  const songs = [{ track: 'First' }];
  const first = songRankingSignature(songs, 1);
  assert.equal(songRankingSignature(songs, 1), first);
  assert.notEqual(songRankingSignature(songs, 2), first);
  songs.push({ track: 'Second' });
  assert.notEqual(songRankingSignature(songs, 1), first);
});

test('result cache keeps four identities and evicts the least recently used', () => {
  const cache = createResultCache(4);
  const keys = Array.from({ length: 5 }, () => ({}));
  keys.slice(0, 4).forEach((key, index) => cache.set([key], index));
  assert.equal(cache.get([keys[0]]), 0);
  cache.set([keys[4]], 4);
  assert.equal(cache.get([keys[1]]), undefined);
  assert.equal(cache.get([keys[0]]), 0);
  assert.equal(cache.get([keys[4]]), 4);
});
