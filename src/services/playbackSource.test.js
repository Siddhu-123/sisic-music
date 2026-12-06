import test from 'node:test';
import assert from 'node:assert/strict';
import { isRealListen, isVerificationFresh, rememberVerification } from './playbackSource.js';

test('real listens depend on played seconds and duration, not position', () => {
  assert.equal(isRealListen({ playedSeconds: 2, duration: 200, progress: 99 }, 30, 0.5), false);
  assert.equal(isRealListen({ playedSeconds: 30, duration: 200, progress: 10 }, 30, 0.5), true);
  assert.equal(isRealListen({ playedSeconds: 5, duration: 10 }, 30, 0.5), true);
});

test('verification cache expires and remains bounded', () => {
  const cache = new Map();
  rememberVerification(cache, 'a', 100, 2);
  rememberVerification(cache, 'b', 200, 2);
  assert.equal(isVerificationFresh(cache, 'a', 109, 10), true);
  assert.equal(isVerificationFresh(cache, 'a', 110, 10), false);
  rememberVerification(cache, 'c', 300, 2);
  assert.equal(cache.has('a'), false);
  cache.delete('c');
  assert.equal(isVerificationFresh(cache, 'c', 301), false);
});
