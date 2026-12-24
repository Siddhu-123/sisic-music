import test from 'node:test';
import assert from 'node:assert/strict';
import { matchScore, songCredits, songDetails } from '../../functions/api/discover/_details.js';

const track = (title, artist, album, duration) => ({ title, artist: { name: artist }, album: { title: album }, duration });
const answer = routes => async url => {
  const hit = Object.entries(routes).find(([part]) => String(url).includes(part));
  return new Response(JSON.stringify(hit ? hit[1] : {}), { status: hit ? 200 : 404 });
};

test('takes the same recording and refuses other songs, versions and lengths', () => {
  const ours = { title: 'Rait Zara Si', album: 'Atrangi Re', about: 'A.R. Rahman, Arijit Singh & Shashaa Tirupati Atrangi Re', seconds: 291 };
  assert.ok(matchScore(track('Rait Zara Si', 'A.R. Rahman', 'Atrangi Re', 291), ours) > matchScore(track('Rait Zara Si', 'A.R. Rahman', 'Best of Arijit', 291), ours));
  assert.equal(matchScore(track('Rait Zara Si', 'Somebody Else', 'Covers', 291), ours), 0);
  assert.equal(matchScore(track('Rait Zara Si (Lofi)', 'A.R. Rahman', 'Atrangi Re', 291), ours), 0);
  assert.equal(matchScore(track('Rait Zara Si', 'A.R. Rahman', 'Atrangi Re', 120), ours), 0);
  assert.equal(matchScore(track('Little Little', 'A.R. Rahman', 'Atrangi Re', 291), ours), 0);
});

test('tells the album, its track list and which track is this one', async () => {
  const result = await songDetails(answer({
    '/search': { data: [{ id: 1, ...track('Nila', 'Kaveri', 'Moon', 200), album: { id: 9, title: 'Moon' } }] },
    '/track/1': { id: 1, title: 'Nila', contributors: [{ name: 'Kaveri' }], isrc: 'INS182115958', duration: 200, track_position: 2, available_countries: ['IN', 'AU'] },
    '/album/9': { title: 'Moon', artist: { name: 'Kaveri' }, label: 'Night', upc: '890', nb_tracks: 2, genres: { data: [{ name: 'Film' }] }, tracks: { data: [{ id: 3, title: 'Rain', duration: 100 }, { id: 1, title: 'Nila', duration: 200 }] } },
    'lookup?upc=890': { results: [{ copyright: '℗ 2021 Night', primaryGenreName: 'Worldwide' }] },
  }), { title: 'Nila', artist: 'Kaveri', album: 'Moon', seconds: 201 });
  assert.equal(result.found, true);
  assert.deepEqual([result.track.number, result.track.countries, result.album.label, result.album.copyright], [2, 2, 'Night', '℗ 2021 Night']);
  assert.deepEqual(result.album.genres, ['Film']);
  assert.deepEqual(result.album.tracks.map(item => item.current), [false, true]);
});

test('asks Apple when Deezer has no such song, and says so when nobody has it', async () => {
  const song = { trackId: 5, collectionId: 7, trackName: 'Inthena', artistName: 'Chinmayi Sripada', collectionName: 'Jaanu - EP', trackTimeMillis: 325900, trackNumber: 3 };
  const result = await songDetails(answer({
    'deezer.com/search': { data: [] },
    'itunes.apple.com/search': { results: [song] },
    'lookup?id=7': { results: [{ wrapperType: 'collection', collectionName: 'Jaanu - EP', artistName: 'Govind Vasantha', trackCount: 6 }, { wrapperType: 'track', ...song }] },
  }), { title: 'Inthena', artist: 'Chinmayi Sripada', album: 'Jaanu - EP', seconds: 326 });
  assert.deepEqual([result.album.artist, result.album.type, result.album.count, result.track.number, result.album.tracks[0].current], ['Govind Vasantha', 'ep', 6, 3, true]);
  const none = await songDetails(answer({ 'deezer.com/search': { data: [] }, 'itunes.apple.com/search': { results: [] } }), { title: 'Nobody Knows', artist: 'Me' });
  assert.equal(none.found, false);
});

test('groups credits by role, writers first', async () => {
  const { credits, works } = await songCredits(answer({
    '/isrc/': { recordings: [{ id: 'r1' }] },
    '/recording/r1': { relations: [
      { type: 'instrument', attributes: ['guitar'], artist: { name: 'Keba' } },
      { type: 'mix', artist: { name: 'Riyasdeen' } },
      { type: 'performance', work: { title: 'Rait Zara Si', relations: [{ type: 'composer', artist: { name: 'A.R. Rahman' } }, { type: 'lyricist', artist: { name: 'Irshad Kamil' } }] } },
    ] },
  }), 'INS182115958');
  assert.deepEqual(credits, [['Composer', ['A.R. Rahman']], ['Lyrics', ['Irshad Kamil']], ['Guitar', ['Keba']], ['Mixing', ['Riyasdeen']]]);
  assert.deepEqual(works, ['Rait Zara Si']);
  assert.deepEqual((await songCredits(answer({}), 'INS182115958')).credits, []);
  assert.deepEqual((await songCredits(() => assert.fail('asked'), 'x')).credits, []);
});
