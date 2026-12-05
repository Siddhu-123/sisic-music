import assert from 'node:assert/strict';
import test from 'node:test';
import { afterPaint, cachedSignature, createLastResultCache } from './exploreCache.js';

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
