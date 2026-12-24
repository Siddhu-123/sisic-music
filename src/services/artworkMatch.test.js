import test from 'node:test';
import assert from 'node:assert/strict';
import { resetArtworkStateForTests, searchITunesArtwork } from './artworkService.js';

const answer = results => async () => ({ ok: true, status: 200, json: async () => ({ results }) });
const item = (trackName, artistName, id) => ({ trackName, artistName, artworkUrl100: `https://is1-ssl.mzstatic.com/${id}/100x100bb.jpg` });

test('a cover is used only when title and artist both fit', async () => {
  resetArtworkStateForTests();
  const real = globalThis.fetch;
  try {
    globalThis.fetch = answer([item('The Paradol Chamber', 'Basil Rathbone', 'wrong'), item('Paper Lanterns (Remastered)', 'The Night Desk', 'right')]);
    assert.match((await searchITunesArtwork({ track: 'Paper Lanterns', artist: 'The Night Desk' })).coverArtUrl, /right\/600x600bb/);
    globalThis.fetch = answer([item('Paper Lanterns', 'Basil Rathbone', 'wrong')]);
    assert.equal(await searchITunesArtwork({ track: 'Paper Lanterns', artist: 'The Night Desk' }), null);
  } finally { globalThis.fetch = real; }
});
