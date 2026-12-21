import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBytes, songFileFacts } from './songFacts.js';

test('formats file sizes', () => {
  assert.equal(formatBytes(0), '');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(8.4 * 1024 * 1024), '8.4 MB');
});

test('lists format, size, bitrate, tempo, key and loudness', () => {
  const facts = songFileFacts({ mimeType: 'audio/mpeg', size: 8_000_000, sourceDuration: '200', bpm: 119.6, musicalKey: 'G minor', loudnessLufs: -9.24 });
  assert.deepEqual(facts, [
    ['File', 'MP3 · 7.6 MB'],
    ['Bitrate', 'about 320 kbps'],
    ['Tempo', '120 BPM'],
    ['Key', 'G minor'],
    ['Loudness', '-9.2 LUFS'],
  ]);
});

test('skips what is unknown', () => {
  assert.deepEqual(songFileFacts({ mimeType: 'audio/unknown', size: 0, bpm: null, loudnessLufs: null }), []);
});
