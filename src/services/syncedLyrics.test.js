import test from 'node:test';
import assert from 'node:assert/strict';
import { activeLineIndex, lyricsForSong, normalizeLyricsEntry } from './syncedLyrics.js';

test('normalizes synced lines and sorts them by time', () => {
  const entry = normalizeLyricsEntry({ source: 'lrclib', synced: [[2000, 'b'], [500, 'a'], ['x', 'bad']], plain: null });
  assert.deepEqual(entry.synced, [{ ms: 500, text: 'a' }, { ms: 2000, text: 'b' }]);
  assert.equal(entry.plain, '');
});

test('misses and empty entries give no lyrics', () => {
  assert.equal(normalizeLyricsEntry({ miss: true }), null);
  assert.equal(normalizeLyricsEntry({ synced: [], plain: '  ' }), null);
  assert.equal(normalizeLyricsEntry(undefined), null);
});

test('plain-only entries keep their text', () => {
  assert.deepEqual(normalizeLyricsEntry({ plain: ' la la ' }), { synced: null, plain: 'la la', source: '' });
});

test('finds the line being sung', () => {
  const lines = [{ ms: 1000 }, { ms: 3000 }, { ms: 5000 }];
  assert.equal(activeLineIndex(lines, 0.5), -1);
  assert.equal(activeLineIndex(lines, 1), 0);
  assert.equal(activeLineIndex(lines, 4.9), 1);
  assert.equal(activeLineIndex(lines, 99), 2);
  assert.equal(activeLineIndex([], 3), -1);
});

test('looks songs up by Drive file id, then song key', () => {
  const songs = { f1: { plain: 'one' }, 'a::b': { plain: 'two' } };
  assert.equal(lyricsForSong({ driveFileId: 'f1', songKey: 'a::b' }, songs).plain, 'one');
  assert.equal(lyricsForSong({ driveFileId: 'gone', songKey: 'a::b' }, songs).plain, 'two');
  assert.equal(lyricsForSong({ driveFileId: 'none' }, songs), null);
});
