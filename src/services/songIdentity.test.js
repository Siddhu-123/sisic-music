import test from 'node:test';
import assert from 'node:assert/strict';
import { workKey } from './songIdentity.js';

const song = (track, artist = 'Arijit Singh') => ({ track, artist });

test('recognises common language and version tags', () => {
  const base = workKey(song('Kesariya'));
  for (const tag of ['(From Brahmastra)', '- Tamil', '(Hindi)', '(Telugu)', '(Lofi)', '- Remix', '(slowed + reverb)', '(Acoustic)', '(Unplugged)', '(Remastered 2022)', '(Official Lyric Video)', '(Audio)', '(feat. Other)', '- ft. Other']) {
    assert.equal(workKey(song(`Kesariya ${tag}`)), base, tag);
  }
  assert.equal(workKey(song('Song (Hindi)')), workKey(song('Song (Telugu)')));
  assert.equal(workKey(song('Ｋｅｓａｒｉｙａ', 'ARIJIT SINGH')), base);
  assert.equal(workKey(song('Kesariya', 'Arijit Singh, Pritam')), base);
});

test('keeps different works and artists apart', () => {
  assert.notEqual(workKey(song('Kesariya', 'Pritam')), workKey(song('Kesariya', 'Arijit Singh')));
  assert.notEqual(workKey(song('Kesariya - Remix', 'Pritam')), workKey(song('Kesariya', 'Arijit Singh')));
  assert.notEqual(workKey(song('Song (Part 2)')), workKey(song('Song')));
  assert.notEqual(workKey(song('Song - A New Beginning')), workKey(song('Song')));
  assert.notEqual(workKey({ songKey: 'a', track: 'Song' }), workKey({ songKey: 'b', track: 'Song' }));
});
