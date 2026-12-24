import test from 'node:test';
import assert from 'node:assert/strict';
import { describeRegions, songTraits } from './regionLabels.js';
import { withStyles } from './songStyles.js';
import { getSongGenres, getSongMoods } from './exploreService.js';

const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));
const labels = groups => describeRegions(groups).map(region => region.label);
const rock = index => ({ artist: `Band ${index}`, track: 'x', styles: ['Rock'], feel: index % 4 ? ['acoustic'] : [], language: 'English' });
const house = index => ({ artist: `DJ ${index}`, track: 'x', styles: ['House'], feel: ['energetic'], language: index % 3 ? '' : 'English' });

test('a region is named for the style, feel and language most of its songs share', () => {
  const [first, second] = describeRegions([many(40, rock), many(40, house)]);
  assert.equal(first.label, 'Acoustic rock · English');
  assert.equal(second.label, 'High-energy house');
  assert.deepEqual(first.facts, [{ label: 'Rock', share: 1 }, { label: 'Acoustic', share: 0.75 }, { label: 'English', share: 1 }]);
});

test('an artist with a handful of songs never names a region', () => {
  const group = style => many(100, index => ({ artist: index < 7 ? 'Anirudh Ravichander' : `Singer ${style} ${index}`, track: 'x', styles: [style] }));
  assert.deepEqual(labels([group('Folk'), group('Rock')]), ['Folk', 'Rock']);
});

test('an artist does name a region that is mostly theirs and shares nothing else', () => {
  const theirs = many(20, index => ({ artist: index < 15 ? 'A. R. Rahman' : `S${index}`, track: 'x' }));
  assert.equal(labels([theirs, many(40, index => ({ artist: `T${index}`, track: 'x' }))])[0], 'A. R. Rahman');
});

test('a region with nothing clear in common has no name and no facts', () => {
  const mixed = shift => many(60, index => ({ artist: `A${shift}-${index}`, track: 'Love Theme Soundtrack', styles: [['Rock', 'House', 'Folk'][index % 3]], feel: index % 2 ? ['calm'] : ['upbeat'] }));
  assert.deepEqual(describeRegions([mixed(0), mixed(1)]), [{ label: '', facts: [] }, { label: '', facts: [] }]);
});

test('words in a title or album are not evidence', () => {
  assert.deepEqual(songTraits({ artist: 'Unknown Artist', track: 'Piano Study', album: 'Film (Original Soundtrack)' }), { style: [], feel: [], language: [], artist: [] });
});

test('measured styles reach songs by Drive file, and replace guesses from titles', () => {
  const songs = [{ driveFileId: 'a', track: 'Midnight Piano' }, { driveFileId: 'b', track: 'Midnight Piano' }];
  assert.equal(withStyles(songs, null), songs);
  const [known, unknown] = withStyles(songs, { a: [['Rock'], ['energetic'], 'Tamil'] });
  assert.deepEqual(getSongGenres(known), ['Rock']);
  assert.ok(getSongMoods(known).includes('Energy') && !getSongMoods(known).includes('Focus'));
  assert.equal(unknown, songs[1]);
});
