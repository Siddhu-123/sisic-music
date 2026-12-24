import test from 'node:test';
import assert from 'node:assert/strict';
import { choosePages, layOut, opening, pageNames, readAwards, sortAwards } from './songStory.js';

const RRR = { title: 'Naatu Naatu', artists: ['Rahul Sipligunj', 'M. M. Keeravani'], album: 'RRR (Original Motion Picture Soundtrack)', year: 2022 };

test('asks for the song, its film, its soundtrack and its artists by name', () => {
  const names = pageNames({ ...RRR, artists: ['V.V. Prassanna'] });
  for (const name of ['Naatu Naatu', 'RRR', 'RRR (soundtrack)', 'RRR (2022 film)', 'V. V. Prassanna']) assert.ok(names.includes(name), name);
  assert.ok(pageNames({ title: 'Evare', artists: [], album: 'Evare (From "Premam") - Single' }).includes('Premam (film)'));
  assert.ok(names.length <= 50);
});

test('knows which page is the song, the soundtrack, the film and the artist', () => {
  const pages = [
    { title: 'Naatu Naatu', description: '2021 music from the Indian film RRR', extract: '"Naatu Naatu" is a 2021 Indian Telugu-language song composed by M. M. Keeravani.' },
    { title: 'RRR', description: '2022 Indian film by S. S. Rajamouli', extract: 'Music by M. M. Keeravani.' },
    { title: 'RRR (soundtrack)', description: '2022 soundtrack album by M. M. Keeravani' },
    { title: 'Rahul Sipligunj', description: 'Indian Playback singer and Pop artist' },
  ];
  const found = choosePages(pages, RRR);
  assert.deepEqual([found.song.title, found.film.title, found.album.title, found.artists[0].title], ['Naatu Naatu', 'RRR', 'RRR (soundtrack)', 'Rahul Sipligunj']);
});

test('a page that only shares the name is left out', () => {
  const found = choosePages([
    { title: 'Chess', description: 'Strategy board game' },
    { title: 'Chess (musical)', description: '1984 concept album by Benny Andersson', extract: '' },
    { title: 'Joyful', description: '2009 album by Ayo' },
    { title: 'Older', description: '1996 single by George Michael', extract: '"Older" is a song by George Michael.' },
  ], { title: 'chess - slowed', artists: ['joyful'], album: 'chess', year: 2025 });
  assert.deepEqual([found.song, found.album, found.film, found.artists], [undefined, undefined, undefined, []]);
});

test('between two films of one name the right year wins', () => {
  const pages = [{ title: 'Premam', description: '2015 film by Alphonse Puthren', extract: 'Music by Rajesh Murugesan' }, { title: 'Premam (2016 film)', description: '2016 Telugu-language film', extract: 'Music by Rajesh Murugesan' }];
  assert.equal(choosePages(pages, { title: 'Evare', artists: ['Rajesh Murugesan'], album: 'Premam', year: 2016 }).film.title, 'Premam (2016 film)');
  assert.equal(choosePages(pages, { title: 'Malare', artists: ['Rajesh Murugesan'], album: 'Premam', year: 2015 }).film.title, 'Premam');
  const soundtrack = { title: 'Premam (soundtrack)', description: '2015 soundtrack album by Rajesh Murugesan', extract: 'The soundtrack to the 2015 Malayalam film' };
  assert.equal(choosePages([...pages, soundtrack], { title: 'Evare', artists: ['Rajesh Murugesan'], album: 'Premam', year: 2016 }).album, undefined);
});

test('reads an awards table whose cells span rows', () => {
  const cell = (text, rows, columns) => ({ text, rows, columns });
  const grid = layOut([
    [cell('Award'), cell('Date of ceremony'), cell('Category'), cell('Recipient(s)'), cell('Result'), cell('Ref.')],
    [cell('Filmfare Awards South', 2), cell('31 July 2009', 2), cell('Best Music Director'), cell('Harris Jayaraj'), cell('Won'), cell('')],
    [cell('Best Lyricist'), cell('Thamarai – (for "Nenjukkul")'), cell('Nominated'), cell('')],
  ]);
  assert.deepEqual(readAwards(grid), [
    { award: 'Filmfare Awards South', category: 'Best Music Director', who: 'Harris Jayaraj', won: true, placed: true, year: '2009' },
    { award: 'Filmfare Awards South', category: 'Best Lyricist', who: 'Thamarai – (for "Nenjukkul")', won: false, placed: true, year: '2009' },
  ]);
  assert.deepEqual(readAwards([['Chart', 'Peak'], ['India', '1']]), []);
});

test('an introduction is cut between sentences', () => {
  assert.equal(opening('It is a song by M. M. Keeravani. It won an Oscar. It was filmed in Kyiv.', 50), 'It is a song by M. M. Keeravani. It won an Oscar.');
});

test("the song's own awards come first, then wins, and acting awards are left out", () => {
  const row = (category, who, won) => ({ award: 'Filmfare', year: '2022', category, who, won });
  const sorted = sortAwards([row('Best Actor', 'Dhanush', true), row('Best Music Director', 'A. R. Rahman', false), row('Best Song', 'Other', true), row('Best Lyricist', 'Irshad Kamil for "Rait Zara Si"', false), row('Best Song', 'Other', true)], 'Rait Zara Si (From "Atrangi Re")');
  assert.deepEqual(sorted.map(item => item.category), ['Best Lyricist', 'Best Song', 'Best Music Director']);
});
