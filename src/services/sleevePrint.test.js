import test from 'node:test';
import assert from 'node:assert/strict';
import { contrast, discSpot, grooveRing, PAGE, printInks, spineType, wrapAround } from './sleevePrint.js';

const SIDE = 24;
const cover = paint => Uint8ClampedArray.from({ length: SIDE * SIDE * 4 }, (_, i) => (i % 4 === 3 ? 255 : paint((i >> 2) % SIDE, Math.floor((i >> 2) / SIDE))[i % 4]));
const rgb = text => text.match(/\d+/g).map(Number);

test('the back is printed on the colour of the cover, in its other colours', () => {
  const inks = printInks(cover((x, y) => (x > 7 && x < 16 && y > 7 && y < 16 ? [200, 30, 40] : [236, 196, 130])));
  const paper = rgb(inks.paper);
  assert.ok(paper[0] > 225 && paper[2] < 150);
  assert.equal(inks.dark, false);
  assert.ok(rgb(inks.mark)[0] > 150 && rgb(inks.mark)[1] < 60);
});

test('small print can be read on every cover', () => {
  const covers = [() => [0, 0, 0], () => [255, 255, 255], () => [128, 128, 128], () => [118, 100, 84], x => [x * 10, 90, 160], (x, y) => [(x * 37) % 256, (y * 53) % 256, (x * y * 11) % 256]];
  for (const paint of covers) {
    const { paper, ink, mark } = printInks(cover(paint));
    assert.ok(contrast(rgb(paper), rgb(ink)) >= 6.8, `${ink} on ${paper}`);
    assert.ok(contrast(rgb(paper), rgb(mark)) >= 2.9, `${mark} on ${paper}`);
  }
});

test('the spine holds every title, a long one in smaller type', () => {
  assert.equal(spineType('Closer', 'The Chainsmokers'), 4.5);
  const long = spineType('Tujhe Kitna Chahne Lage (From "Kabir Singh")', 'Arijit Singh   Kabir Singh');
  assert.ok(long < 4.5 && long > 1.9);
  assert.equal(spineType('Word '.repeat(80)), 1.9);
  assert.ok(spineType('') > 0);
});

test('the record keeps its place for a song and never cuts both columns in two', () => {
  const songs = Array.from({ length: 60 }, (_, index) => `song ${index}`);
  assert.deepEqual(discSpot('Perfect', 40), discSpot('Perfect', 40));
  assert.ok(new Set(songs.map(key => Object.values(discSpot(key, 40)).join())).size === 5);
  for (const key of songs) for (const d of [35, 50, 62]) {
    const spot = discSpot(key, d);
    assert.ok(spot.d <= d);
    const across = [0, PAGE.column + PAGE.gap].map(left => wrapAround(spot, left)?.points.some(([x], _, { 0: [wall] }) => Math.abs(x - wall) >= PAGE.column - 0.01));
    assert.ok(!(across[0] && across[1]), `${key} at ${d}`);
  }
});

test('text beside the record has room for a line, or none at all', () => {
  assert.equal(wrapAround({ x: 80, y: 40, d: 20 }, 0), null);
  for (const [x, d] of [[43.2, 44], [70, 62], [6, 62], [20, 35], [36, 50]]) {
    const { side, points } = wrapAround({ x, y: 40, d }, 0);
    for (const [across] of points) {
      const room = side === 'right' ? across : PAGE.column - across;
      assert.ok(room < 0.01 || room >= 16.5, `${room} beside a record at ${x}`);
    }
  }
});

test('the ring on the record is the loudness of the song', () => {
  const strokes = path => path.split('M').slice(1).map(part => { const [x1, y1, x2, y2] = part.split(/[L ]/).map(Number); return Math.hypot(x2 - x1, y2 - y1); });
  const ring = strokes(grooveRing(Uint8Array.from({ length: 400 }, (_, index) => (index < 200 ? 10 : 200))));
  assert.equal(ring.length, 168);
  assert.ok(ring[20] < 5 && ring[140] > 25);
  assert.equal(grooveRing(null), '');
});
