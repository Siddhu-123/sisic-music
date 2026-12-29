import test from 'node:test';
import assert from 'node:assert/strict';
import { countOf, formatBytes, formatLength, formatTime, quotedSong } from './format.js';

test('counts, sizes, times and names are written one way', () => {
  assert.equal(countOf(1, 'song'), '1 song');
  assert.equal(countOf(0, 'song'), '0 songs');
  assert.equal(countOf(1204, 'song'), `${(1204).toLocaleString()} songs`);
  assert.equal(formatBytes(null), '—');
  assert.equal(formatBytes(-1), '—');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(8.4 * 1024 * 1024), '8.4 MB');
  assert.equal(formatBytes(84 * 1024 * 1024), '84 MB');
  assert.equal(formatBytes(3.2 * 1024 ** 3), '3.2 GB');
  assert.equal(formatLength(291.9), '4:51');
  assert.equal(formatLength(3725.4), '1:02:05');
  for (const none of [undefined, null, 0, 0.4, -3, NaN, Infinity]) { assert.equal(formatLength(none), ''); assert.equal(formatTime(none), '0:00'); }
  assert.equal(formatTime(61), '1:01');
  assert.equal(quotedSong({ track: 'Kesariya' }), '“Kesariya”');
  assert.equal(quotedSong({ title: 'Kesariya' }), '“Kesariya”');
  assert.equal(quotedSong({}), 'this song');
});
