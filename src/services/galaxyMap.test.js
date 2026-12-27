import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGalaxyMap, categoryColour, getSourceSong } from './galaxyMap.js';
import { withStyles } from './songStyles.js';

const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

test('a song sits where the Mac put it, in the colour of its category', () => {
  const songs = withStyles([{ songKey: 'a', driveFileId: '1', artist: 'X' }], { 1: [['House', 'Pop'], ['calm'], 'Tamil', [500, -250, 0]] });
  const { points: [point], categories, tags, placed } = buildGalaxyMap(songs);
  assert.deepEqual([point.x, point.y, point.z, point.category], [0.5, -0.25, 0, 'House']);
  assert.equal(point.colour, categoryColour('House'));
  assert.equal(getSourceSong(point), songs[0]);
  assert.deepEqual(categories.map(entry => [entry.label, entry.points.length]), [['House', 1]]);
  assert.deepEqual(tags, []); // a tag on one song picks out nothing
  assert.equal(placed, 1);
});

test('the name of a category goes where most of it is, not in the empty middle', () => {
  const song = (index, place) => ({ songKey: `s${index}`, artist: `A${index}`, styles: ['Rock'], place });
  const songs = [...Array.from({ length: 9 }, (_, i) => song(i, [850 + i, 850, 850])), ...Array.from({ length: 5 }, (_, i) => song(20 + i, [-850 - i, -850, -850]))];
  const { spot, points } = buildGalaxyMap(songs).categories[0];
  assert.equal(points.length, 14);
  assert.ok(far(spot, { x: 0.85, y: 0.85, z: 0.85 }) < 0.05);
});

test('a song not placed yet sits by its artist, else in its category, and always in the same place', () => {
  const songs = () => [
    { songKey: 'known', artist: 'Queen', styles: ['Rock'], place: [900, 0, 0] },
    { songKey: 'same artist', artist: 'Queen' },
    { songKey: 'same category', artist: 'Someone', genre: 'Rock' },
    { songKey: 'nothing known', artist: '' },
  ];
  const { points, placed } = buildGalaxyMap(songs());
  assert.equal(placed, 1);
  assert.ok(far(points[1], points[0]) < 0.06);
  assert.equal(points[1].category, ''); // its artist says nothing about what this song is
  assert.ok(far(points[2], points[0]) < 0.26);
  assert.ok(points.every(point => Math.hypot(point.x, point.y, point.z) < 1.2));
  assert.deepEqual(buildGalaxyMap(songs()).points, points);
});

test('a library without a map still shows every song, artists together', () => {
  const songs = Array.from({ length: 40 }, (_, i) => ({ songKey: `s${i}`, artist: `Artist ${i % 4}`, genre: i % 2 ? 'Techno' : 'Folk' }));
  const { points, categories, placed } = buildGalaxyMap(songs);
  assert.equal(placed, 0);
  assert.equal(points.length, 40);
  assert.ok(points.every(point => [point.x, point.y, point.z].every(Number.isFinite)));
  assert.ok(far(points[0], points[4]) < 0.11);
  assert.deepEqual(categories.map(entry => entry.label).sort(), ['Folk', 'Techno']);
  assert.equal(buildGalaxyMap(songs).points, points); // opening the page again costs nothing
  assert.deepEqual(buildGalaxyMap([]), { points: [], categories: [], tags: [], placed: 0 });
});
