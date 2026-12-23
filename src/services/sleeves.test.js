import test from 'node:test';
import assert from 'node:assert/strict';
import { sleeveFor } from './sleeves.js';

test('a song always gets the same sleeve, and a library gets many different ones', () => {
  assert.equal(sleeveFor({ songKey: 'a::b' }), sleeveFor({ songKey: 'a::b' }));
  const urls = new Set(Array.from({ length: 400 }, (_, i) => sleeveFor({ songKey: `artist ${i}::track ${i}` }).url));
  assert.ok(urls.size > 60, `only ${urls.size} sleeves`);
});

test('a sleeve is a self-contained SVG and never contains song text', () => {
  const { url } = sleeveFor({ songKey: '<script>', track: '<b>' });
  assert.ok(url.startsWith('data:image/svg+xml,'));
  assert.equal(decodeURIComponent(url).includes('script'), false);
});
