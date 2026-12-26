import test from 'node:test';
import assert from 'node:assert/strict';
import { contrast, printedTracks, printInks, setTitle } from './sleevePrint.js';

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

test('a short title is set large and a long one still fits', () => {
  assert.equal(setTitle('Closer').size, 19);
  assert.ok(setTitle('Shape Of You (Ellis Remix) Launchpad Cover 1').size < 13);
  assert.ok(setTitle('Donaudampfschifffahrtsgesellschaft').size < 6);
  assert.ok(setTitle('').size > 0);
  for (const title of ['Closer', 'The Train of Dreams', 'Word '.repeat(80)]) assert.ok(setTitle(title).tall <= 30);
});

test('the song playing is always among the printed ones', () => {
  const album = at => Array.from({ length: 20 }, (_, index) => ({ index, current: index === at }));
  for (const at of [0, 9, 19]) {
    const shown = printedTracks(album(at), 8);
    assert.equal(shown.length, 8);
    assert.ok(shown.some(item => item.current));
  }
  assert.equal(printedTracks(album(-1), 8)[0].index, 0);
  assert.equal(printedTracks(album(0).slice(0, 5), 8).length, 5);
});
