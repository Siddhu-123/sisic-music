import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeText } from '../songIdentity.js';
import { GEMMA2_MODEL, RECS_V4_MODEL } from './gemmaVectors.js';
import {
  buildExploreMixes,
  buildExploreTextMix,
  filterExploreSongs,
  getSongGenres,
  getSongMoods,
  pageExploreSongs,
  rankedExploreSearch,
} from './exploreService.js';

const songs = [
  { songKey: 'a', artist: 'Night Artist', track: 'Midnight Lofi', genre: 'Electronic', playCount: 4 },
  { songKey: 'b', artist: 'Bright Band', track: 'Summer Rock', genre: 'Rock', playCount: 1, driveFileId: 'drive-b' },
  { songKey: 'c', artist: 'Focus Trio', track: 'Piano Study', genre: 'Classical', playCount: 0 },
];

test('Explore facets infer genres and moods from metadata and song text', () => {
  assert.ok(getSongGenres(songs[0]).includes('Electronic'));
  assert.ok(getSongGenres(songs[0]).includes('Ambient'));
  assert.ok(getSongMoods(songs[0]).includes('Chill'));
  assert.ok(getSongMoods(songs[2]).includes('Focus'));
});

test('Explore free-text mix queries the Gemma /query service', async () => {
  const vectors = new Map([['a', { vector: [1, 0] }], ['b', { vector: [0, 1] }], ['c', { vector: [-1, 0] }]]);
  let requestedUrl = '';
  const mix = await buildExploreTextMix('rainy night', { songs, gemmaVectors: vectors }, {
    baseUrl: 'https://gemma.example/api', token: 'test-token', size: 3,
    fetchImpl: async url => {
      requestedUrl = url;
      return { ok: true, json: async () => ({ vector: [0, 1] }) };
    },
  });
  assert.ok(requestedUrl.endsWith('/query'));
  assert.equal(mix.id, 'text-rainy night');
  assert.ok(mix.songs.some(song => song.songKey === 'b'));
});

test('Explore search ranks title and facet matches and filters streamability', () => {
  assert.equal(rankedExploreSearch('midnight', songs)[0].songKey, 'a');
  assert.equal(rankedExploreSearch('rock', songs)[0].songKey, 'b');
  assert.deepEqual(filterExploreSongs(songs, { availability: 'ready' }).map(song => song.songKey), ['b']);
});

test('Explore text vectors never score against same-size fusion vectors', async () => {
  const vector = [1, ...Array(255).fill(0)];
  const mix = await buildExploreTextMix('rainy night', {
    songs,
    gemmaVectors: new Map([
      ['a', { embeddingModel: RECS_V4_MODEL, vector }],
      ['b', { embeddingModel: GEMMA2_MODEL, vector }],
    ]),
  }, {
    baseUrl: 'https://gemma.example/api', token: 'test-token',
    fetchImpl: async () => ({ ok: true, json: async () => ({ model: GEMMA2_MODEL, vector }) }),
  });
  assert.deepEqual(mix.songs.map(song => song.songKey), ['b']);
});

test('Explore mixes are local smart collections and keep not-ready songs visible', () => {
  const result = buildExploreMixes(songs, { likedSongKeys: ['a'] });
  assert.ok(result.mixes.some(mix => mix.id === 'your-taste'));
  assert.ok(result.mixes.some(mix => mix.id === 'not-ready'));
  assert.ok(result.suggestions.length > 0);
});

test('Explore adds Gemma-powered artist, decade, genre, mood, daily and niche mixes only when supplied', () => {
  const vectors = new Map(songs.map((song, index) => [song.songKey || ['a', 'b', 'c'][index], { vector: [index === 0 ? 1 : 0, index === 1 ? 1 : 0, index === 2 ? 1 : 0] }]));
  const withoutGemma = buildExploreMixes(songs);
  assert.ok(!withoutGemma.mixes.some(mix => mix.id === 'niche'));
  const result = buildExploreMixes(songs, { gemmaVectors: vectors, now: Date.parse('2026-10-16T12:00:00Z') });
  assert.ok(result.mixes.some(mix => mix.id === 'niche'));
  assert.ok(result.mixes.some(mix => mix.id.startsWith('daily-')));
  assert.ok(result.mixes.some(mix => mix.id.startsWith('artist-')));
});

test('pageExploreSongs reports the total, the shown count and whether more remain', () => {
  const songs = Array.from({ length: 120 }, (_, i) => ({ songKey: `p${i}` }));
  const first = pageExploreSongs(songs, 48);
  assert.equal(first.items.length, 48);
  assert.equal(first.shown, 48);
  assert.equal(first.total, 120);
  assert.equal(first.hasMore, true);
  const last = pageExploreSongs(songs, 144);
  assert.equal(last.shown, 120);
  assert.equal(last.total, 120);
  assert.equal(last.hasMore, false);
  assert.deepEqual(pageExploreSongs([], 48), { items: [], total: 0, shown: 0, hasMore: false });
  assert.equal(pageExploreSongs(songs, Number.NaN).shown, 0, 'a bad limit shows nothing rather than everything');
});


test('cached search matches the original ranking across repeated queries and new song records', () => {
  const original = (query, list) => {
    const normalizedQuery = normalizeText(query);
    const tokens = normalizedQuery.split(' ').filter(token => token.length >= 2);
    return [...list].map(song => {
      const track = normalizeText(song.track || '');
      const artist = normalizeText(song.artist || '');
      const album = normalizeText(song.album || '');
      const facets = normalizeText([...getSongGenres(song), ...getSongMoods(song)].join(' '));
      const fields = `${track} ${artist} ${album} ${facets}`.trim();
      let score = 0;
      if (track === normalizedQuery) score += 150;
      if (artist === normalizedQuery) score += 130;
      if (track.startsWith(normalizedQuery)) score += 90;
      if (artist.startsWith(normalizedQuery)) score += 75;
      if (fields.includes(normalizedQuery)) score += 36;
      for (const token of tokens) {
        if (track.includes(token)) score += 28;
        else if (artist.includes(token)) score += 23;
        else if (album.includes(token)) score += 14;
        else if (facets.includes(token)) score += 12;
      }
      return { song, score };
    }).filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || (Number(b.song.playCount) || 0) - (Number(a.song.playCount) || 0))
      .map(item => item.song);
  };
  const changed = [{ ...songs[0], track: 'Summer Midnight' }, ...songs.slice(1)];
  for (const list of [songs, songs, changed]) {
    for (const query of ['midnight', 'summer rock', 'chill', 'night artist']) {
      assert.deepEqual(rankedExploreSearch(query, list), original(query, list));
    }
  }
});
