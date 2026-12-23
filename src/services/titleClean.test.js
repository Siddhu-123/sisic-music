import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanArtist, cleanTrackTitle, displayTrackTitle } from './titleClean.js';
import { workKey } from './songIdentity.js';

test('cleans download decoration while preserving meaningful titles', () => {
  const cases = [
    ['[iSongs.info] 03 - Song Name', 'Song Name'],
    ['01 - Song Name', 'Song Name'],
    ['03. Song Name', 'Song Name'],
    ['03 Song Name', 'Song Name'],
    ['Song Name (www.site.com)', 'Song Name'],
    ['Song Name {Naa Songs}', 'Song Name'],
    ['Song Name - 320kbps', 'Song Name'],
    ['Song Name - 128 Kbps', 'Song Name'],
    ['Song Name HQ', 'Song Name'],
    ['Song Name - mp3', 'Song Name'],
    ['SongName_iSongs.info', 'SongName'],
    ['Song_Name', 'Song Name'],
    ['  Song   Name  ', 'Song Name'],
    ['Song (Remix)', 'Song (Remix)'],
    ['Song (feat. X)', 'Song (feat. X)'],
    ['Song (From "Film")', 'Song (From "Film")'],
    ['Song (Telugu)', 'Song (Telugu)'],
    ['22', '22'],
    ['7 Rings', '7 Rings'],
    ['1999', '1999'],
    ['1999 Party', '1999 Party'],
    ['Song (Part 2)', 'Song (Part 2)'],
    ['2 - Song', 'Song'],
    ['[Naa Songs] 02. Song [320kbps]', 'Song'],
    ['Song (HQ)', 'Song'],
    ['Song {mp3}', 'Song'],
    ['Song [www.xyz.com] (Remix)', 'Song (Remix)'],
    ['Song - A New Beginning', 'Song - A New Beginning'],
    ['', ''],
    [null, ''],
  ];
  for (const [input, expected] of cases) assert.equal(cleanTrackTitle(input), expected, String(input));
});

test('shows the song name of pipe-packed titles without touching ordinary ones', () => {
  const cases = [
    ['：   Kabhi Kabhi Aditi Zindagi ｜ Jaane Tu Ya Jaane Na ｜ A.R. Rahman', 'Kabhi Kabhi Aditi Zindagi'],
    ['" Kabira "  Yeh Jawaani Hai Deewani | Pritam', '"Kabira" Yeh Jawaani Hai Deewani'],
    ['＂ Kabira ＂  Yeh Jawaani Hai Deewani', '"Kabira" Yeh Jawaani Hai Deewani'],
    ['Song (Official Video)', 'Song'],
    ['...Baby One More Time', '...Baby One More Time'],
    ['Father & Son - Instrumental Version', 'Father & Son - Instrumental Version'],
    ['Song (From "Film")', 'Song (From "Film")'],
    ['| |', cleanTrackTitle('| |')],
    ['', ''],
  ];
  for (const [input, expected] of cases) assert.equal(displayTrackTitle(input), expected, input);
});

test('cleans artist decorations without stripping artist numbers', () => {
  assert.equal(cleanArtist('[iSongs.info] Artist_Name (www.site.com)'), 'Artist Name');
  assert.equal(cleanArtist('21 Savage'), '21 Savage');
  assert.equal(cleanArtist('{Naa Songs} Artist - 320kbps'), 'Artist');
});

test('work identity uses cleaned title and artist and preserves real number titles', () => {
  assert.equal(workKey({ track: '[iSongs.info] 03 - X', artist: 'Artist' }), workKey({ track: 'X', artist: 'Artist' }));
  assert.equal(workKey({ track: 'X - 320kbps', artist: '[iSongs.info] Artist' }), workKey({ track: 'X', artist: 'Artist' }));
  assert.notEqual(workKey({ track: '7 Rings', artist: 'Artist' }), workKey({ track: 'Rings', artist: 'Artist' }));
  assert.notEqual(workKey({ track: '22', artist: 'Artist' }), workKey({ track: '', artist: 'Artist' }));
});
