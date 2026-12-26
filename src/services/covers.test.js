import test from 'node:test';
import assert from 'node:assert/strict';
import { coverUrl, packCoverFor } from './covers.js';
import { resizeArtworkUrl } from '../hooks/useSongArtworkUrl.js';
import { buildLongMix } from './mixEngine.js';

const ID = 'c51f97e7fdfe58459d143e8e01c78358';

test('pack covers turn into image addresses, resize, and ignore anything that is not an image id', () => {
  assert.match(packCoverFor({ driveFileId: 'a' }, { a: ID }), new RegExp(`/cover/${ID}/500x500-`));
  assert.match(resizeArtworkUrl(coverUrl(ID), 96), /\/96x96-000000-80-0-0\.webp$/);
  assert.equal(packCoverFor({ driveFileId: 'b' }, { a: ID }), '');
  assert.equal(packCoverFor(null, { a: ID }), '');
  assert.equal(coverUrl('../x'), '');
});

test('the 3-hour flow fills from songs that only carry sourceDuration, as Drive rows do', () => {
  const songs = Array.from({ length: 80 }, (_, i) => ({ songKey: `s${i}`, track: `T${i}`, artist: `A${i}`, sourceDuration: '240' }));
  const gemmaVectors = new Map(songs.map((song, i) => [song.songKey, { vector: [Math.cos(i / 20), Math.sin(i / 20), 0.1] }]));
  const mix = buildLongMix({ songs, gemmaVectors, events: [] }, { minutes: 180 });
  assert.equal(mix.length, 45);
});
