import test from 'node:test';
import assert from 'node:assert/strict';
import { matchLibrary, readYouTubeLink, toSong } from './discover.js';
import { discover, newReleases, readVideo, similarSongs, youtubePlaylist } from '../../functions/api/discover/_sources.js';
import { handleDiscoverRequest } from '../../functions/api/discover/[[path]].js';

const answer = routes => async url => {
  const hit = Object.entries(routes).find(([part]) => String(url).includes(part));
  return new Response(JSON.stringify(hit ? hit[1] : {}), { status: hit ? 200 : 404 });
};

test('reads every kind of YouTube link and nothing else', () => {
  assert.deepEqual(readYouTubeLink('https://youtu.be/kw4tT7SCmaY?si=x'), { type: 'video', id: 'kw4tT7SCmaY' });
  assert.deepEqual(readYouTubeLink('music.youtube.com/watch?v=kw4tT7SCmaY'), { type: 'video', id: 'kw4tT7SCmaY' });
  assert.deepEqual(readYouTubeLink('https://www.youtube.com/playlist?list=PLabcdefghijkl'), { type: 'playlist', id: 'PLabcdefghijkl' });
  assert.deepEqual(readYouTubeLink('https://www.youtube.com/watch?v=kw4tT7SCmaY&list=RDkw4tT7SCmaY'), { type: 'video', id: 'kw4tT7SCmaY' });
  for (const text of ['afreen afreen', 'https://notyoutube.com/watch?v=kw4tT7SCmaY', 'https://youtube.com.evil.io/watch?v=kw4tT7SCmaY', '']) assert.equal(readYouTubeLink(text), null);
});

test('video titles become a song and an artist', () => {
  const read = (title, channel) => { const { track, artist } = readVideo({ id: 'x', title, channel }); return [track, artist]; };
  assert.deepEqual(read('The Weeknd - Blinding Lights (Official Video)', 'TheWeekndVEVO'), ['Blinding Lights', 'The Weeknd']);
  assert.deepEqual(read('Hukum', 'Anirudh Ravichander - Topic'), ['Hukum', 'Anirudh Ravichander']);
  assert.deepEqual(read('Coke Studio Season 9| Afreen Afreen| Rahat Fateh Ali Khan', 'Coke Studio Pakistan'), ['Afreen Afreen', 'Coke Studio Pakistan']);
});

test('uses the library copy of a song, but not another song with the same title', () => {
  const library = [{ songKey: 'a', track: 'Ala Bolelo', artist: 'Anirudh Ravichander', driveFileId: 'f' }, { songKey: 'b', track: 'Home', artist: 'Someone Else', driveFileId: 'g' },
    { songKey: 'c', track: 'Tu Mil Jaaye', artist: 'Composer', album: 'KING (Original Soundtrack)', driveFileId: 'h' }];
  const songs = [toSong({ track: 'Ala Bolelo (From "Jailer 2")', artist: 'Anirudh Ravichander' }), toSong({ track: 'Home', artist: 'Michael Bublé' }), toSong({ track: 'Tu Mil Jaaye (From "KING")', artist: 'Arijit Singh' })];
  assert.deepEqual(matchLibrary(songs, library).map(song => song.driveFileId || ''), ['f', '', 'h']);
  const telugu = [{ songKey: 't', track: 'Hukum - Telugu (From "Jailer")', artist: 'Anirudh Ravichander', driveFileId: 'x' }];
  const find = track => matchLibrary([toSong({ track, artist: 'Anirudh Ravichander' })], telugu)[0].driveFileId;
  assert.equal(find('Hukum'), undefined);
  assert.equal(find('Hukum (Telugu)'), 'x');
});

test('new releases leave out compilations, old recordings and other artists', async () => {
  const fetchImpl = answer({
    'search/artist': { data: [{ id: 7, name: 'Anirudh Ravichander' }] },
    'artist/7/albums': { data: [{ id: 1, title: 'KING', release_date: '2026-12-21' }, { id: 2, title: 'Tamil on Repeat', release_date: '2026-12-12' }, { id: 3, title: 'Old', release_date: '2020-01-01' }] },
    'album/1/tracks': { data: [{ title: 'New', isrc: 'INS172600001', artist: { name: 'Anirudh Ravichander' }, duration: 200 }, { title: 'Reissue', isrc: 'INS171200001', artist: { name: 'Anirudh Ravichander' } }, { title: 'Guest', isrc: 'INS172600002', artist: { name: 'Other' } }] },
  });
  const songs = await newReleases(fetchImpl, ['Anirudh Ravichander'], { now: new Date('2026-12-24') });
  assert.deepEqual(songs.map(song => [song.track, song.album, song.releaseDate]), [['New', 'KING', '2026-12-21']]);
});

test('similar songs take at most three from one artist', async () => {
  const fetchImpl = answer({ 'search/artist': { data: [{ id: 7, name: 'A' }] }, 'artist/7/radio': { data: [1, 2, 3, 4, 5].map(n => ({ title: `Song ${n}`, artist: { name: 'A' } })) } });
  assert.equal((await similarSongs(fetchImpl, ['A'])).length, 3);
});

test('a playlist is read page by page in order, with the key in a header only', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push([String(url), options.headers['X-goog-api-key']]);
    const item = id => ({ id, snippet: { title: `A - ${id}`, channelTitle: 'A' }, contentDetails: { duration: 'PT3M5S' } });
    const body = url.includes('/playlists?') ? { items: [{ snippet: { title: 'Road' } }] }
      : url.includes('/playlistItems?') ? (url.includes('pageToken=n') ? { items: [{ contentDetails: { videoId: 'two' } }] } : { items: [{ contentDetails: { videoId: 'one' } }], nextPageToken: 'n' })
        : { items: [item('two'), item('one')] };
    return new Response(JSON.stringify(body));
  };
  const list = await youtubePlaylist(fetchImpl, 'secret', 'PLabcdefghijkl');
  assert.equal(list.title, 'Road');
  assert.deepEqual(list.songs.map(song => [song.track, song.seconds]), [['one', 185], ['two', 185]]);
  assert.ok(seen.every(([url, key]) => key === 'secret' && !url.includes('secret')));
});

test('without a key YouTube lists say so instead of failing, and a stranger gets nothing', async () => {
  assert.deepEqual(await discover('search', new URLSearchParams({ q: 'x' })), { needsKey: true, songs: [] });
  assert.equal(await discover('else', new URLSearchParams()), null);
  const env = { AUTH_DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) } };
  const response = await handleDiscoverRequest({ request: new Request('https://sisic.test/api/discover/chart'), env, fetchImpl: () => assert.fail('asked a source') });
  assert.equal(response.status, 401);
});
