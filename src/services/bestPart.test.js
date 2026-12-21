import test from 'node:test';
import assert from 'node:assert/strict';
import { bestPartStart } from './bestPart.js';
import { entryForSong } from './drivePack.js';

test('gives the best part start for a matching song', () => {
  assert.equal(bestPartStart({ startSec: 62.5, durationMismatch: false }, 200), 62.5);
});

test('skips misses, mismatched copies and starts near the end', () => {
  assert.equal(bestPartStart({ miss: true }, 200), null);
  assert.equal(bestPartStart({ startSec: 60, durationMismatch: true }, 200), null);
  assert.equal(bestPartStart({ startSec: 198 }, 200), null);
  assert.equal(bestPartStart({ startSec: 'x' }, 200), null);
  assert.equal(bestPartStart(null, 200), null);
});

test('finds pack entries by Drive file id, then song key', () => {
  const songs = { f1: { a: 1 }, 'x::y': { a: 2 } };
  assert.equal(entryForSong(songs, { driveFileId: 'f1' }).a, 1);
  assert.equal(entryForSong(songs, { driveFileId: 'f9', songKey: 'x::y' }).a, 2);
  assert.equal(entryForSong(undefined, { driveFileId: 'f1' }), null);
});
