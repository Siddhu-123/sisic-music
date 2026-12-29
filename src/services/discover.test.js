import test from 'node:test';
import assert from 'node:assert/strict';
import { matchLibrary, readYouTubeLink, requestFacts, toSong, youTubeSummary } from './discover.js';
import { getSongKey } from '../songIdentity.js';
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
  // Song first: the uploader's own channel tells who the artist is.
  assert.deepEqual(read('BELLAKEO (Video Oficial) - Peso Pluma, Anitta', 'Peso Pluma'), ['BELLAKEO', 'Peso Pluma, Anitta']);
  assert.deepEqual(read('Rihanna - Stay (Gravagerz REMIX)', 'Gravagerz'), ['Stay (Gravagerz REMIX)', 'Rihanna']);
  assert.deepEqual(read('Anuel AA - MARC ANTHONY ( Video Oficial ) | R.H.L.M 2', 'Anuel AA'), ['MARC ANTHONY', 'Anuel AA']);
  // Words that are not a song's name.
  assert.deepEqual(read('Raghukula Tilaka - Lyrical | Reality', 'Saregama Telugu'), ['Raghukula Tilaka', 'Saregama Telugu']);
  assert.deepEqual(read('BENDECIDOS - VIDEO OFICIAL', 'SANTA SUERTE MUSIC'), ['BENDECIDOS', 'SANTA SUERTE MUSIC']);
  assert.deepEqual(read('#Video | धनिया हमार | Pawan Singh', 'PaRa Music'), ['धनिया हमार', 'PaRa Music']);
  assert.deepEqual(read('#Video - यरवा साला - #Aashish Yadav - New Song', 'Shiva Films'), ['यरवा साला', 'Shiva Films']);
  assert.deepEqual(read('Chris Tomlin - Christmas Music', 'ChrisTomlinVEVO'), ['Christmas Music', 'Chris Tomlin']);
  // Names after the tag are not part of the song.
  assert.deepEqual(read('Luxury (Official Video) Cheema Y | Gur Sidhu', 'Brown Town Music'), ['Luxury', 'Cheema Y']);
  assert.deepEqual(read('Seyi Vibez - Korin (Official Video) ft. Burna Boy', 'SeyiVibezVEVO'), ['Korin ft. Burna Boy', 'Seyi Vibez']);
});

test('an uploader who is neither side: the library decides which one is the artist', () => {
  const library = [{ songKey: 'p', track: 'Kesariya', artist: 'Pritam, Arijit Singh' }];
  const read = (title, channel) => matchLibrary([toSong(readVideo({ id: 'abcdefghijk', title, channel }))], library).map(song => [song.track, song.artist, song.songKey, 'unsure' in song])[0];
  assert.deepEqual(read('Haan Tu Hain - Pritam (Lyrics) ft. KK', 'Indian Chaos'), ['Haan Tu Hain', 'Pritam ft. KK', getSongKey('Pritam ft. KK', 'Haan Tu Hain'), false]);
  assert.deepEqual(read('Arijit Singh - Pritam', 'Some Label').slice(0, 2), ['Pritam', 'Arijit Singh']);
  assert.deepEqual(read('Rod Wave - Great Gatsby (Lyrics)', 'Aquila').slice(0, 2), ['Great Gatsby', 'Rod Wave']);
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

test('a YouTube search leaves out Shorts, clips and reactions, and puts releases first', async () => {
  const video = (id, title, channelTitle, duration, topics) => ({ id, snippet: { title, channelTitle }, contentDetails: { duration }, ...(topics ? { topicDetails: { topicCategories: topics.map(topic => `https://en.wikipedia.org/wiki/${topic}`) } } : {}) });
  const items = [
    video('clip', 'Thor Has Officially Returned', 'Beyond', 'PT3M1S', ['Film', 'Entertainment']),
    video('fan', 'Avengers Theme on guitar', 'Someone', 'PT2M5S', ['Music']),
    video('tag', 'part 2 #doomsday', 'Just', 'PT1M20S', ['Music']),
    video('short', 'Marvel better hire me', 'FES', 'PT20S'),
    video('long', 'Every theme, 3 hours', 'Mix', 'PT3H1M', ['Music']),
    video('song', 'The Avengers', 'Alan Silvestri - Topic', 'PT2M2S', ['Music', 'Film']),
    video('bhojpuri', '#Video - Raja Ji', 'Label', 'PT4M', ['Music_of_Asia']),
  ];
  const fetchImpl = async url => ({ ok: true, json: async () => (String(url).includes('/search?') ? { items: items.map(({ id }) => ({ id: { videoId: id } })) } : { items }) });
  const { songs } = await discover('search', new URLSearchParams({ q: 'avengers' }), { fetchImpl, youtubeKey: 'k' });
  assert.deepEqual(songs.map(song => song.videoId), ['song', 'fan', 'bhojpuri']);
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

test('a download request carries what the catalogues know, and never waits long for it', async () => {
  const details = { found: true, track: { released: '2014-05-02', seconds: 251 }, album: { title: 'Manam', released: '2014-05-01', genres: ['Films', 'Telugu'], cover: 'https://img/1.jpg' } };
  assert.deepEqual(await requestFacts({}, Promise.resolve(details)), { album: 'Manam', genre: 'Films, Telugu', releaseDate: '2014-05-02', coverArtUrl: 'https://img/1.jpg', durationSeconds: 251 });
  assert.deepEqual(await requestFacts({}, Promise.resolve({ found: false })), {});
  assert.deepEqual(await requestFacts({}, Promise.reject(new Error('offline'))), {});
  assert.deepEqual(await requestFacts({}, new Promise(() => {}), 5), {});
});

test('a long YouTube playlist is read past 200 songs, and one that is cut off says so', async () => {
  const list = count => async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/playlists')) return Response.json({ items: [{ snippet: { title: 'Long' } }] });
    if (pathname.endsWith('/videos')) return Response.json({ items: searchParams.get('id').split(',').map(id => ({ id, snippet: { title: `Song ${id}`, channelTitle: 'Artist - Topic' }, contentDetails: { duration: 'PT3M' } })) });
    const from = Number(searchParams.get('pageToken') || 0), next = from + 50;
    return Response.json({
      items: Array.from({ length: Math.min(50, count - from) }, (_, i) => ({ contentDetails: { videoId: `v${from + i}` } })),
      pageInfo: { totalResults: count }, ...(next < count && { nextPageToken: String(next) }),
    });
  };
  const all = await youtubePlaylist(list(201), 'key', 'PLabcdefghijkl');
  assert.deepEqual([all.songs.length, all.partOf], [201, undefined]);
  const cut = await youtubePlaylist(list(1204), 'key', 'PLabcdefghijkl');
  assert.deepEqual([cut.songs.length, cut.partOf], [500, 1204]);
});

test('a playlist of 501 says how many were looked at, whether none, one or two of them can be played', async () => {
  for (const alive of [0, 1, 2]) {
    const fetchImpl = async url => {
      const { pathname, searchParams } = new URL(url), from = Number(searchParams.get('pageToken') || 0);
      if (pathname.endsWith('/playlists')) return Response.json({ items: [{ snippet: { title: 'Long' } }] });
      if (pathname.endsWith('/videos')) return Response.json({ items: searchParams.get('id').split(',').filter(id => Number(id.slice(1)) < alive).map(id => ({ id, snippet: { title: `Artist - ${id}`, channelTitle: 'Artist' }, contentDetails: { duration: 'PT3M' } })) });
      return Response.json({ items: Array.from({ length: Math.min(50, 501 - from) }, (_, i) => ({ contentDetails: { videoId: `v${from + i}` } })), pageInfo: { totalResults: 501 }, ...(from + 50 < 501 && { nextPageToken: String(from + 50) }) });
    };
    const list = await youtubePlaylist(fetchImpl, 'key', 'PLabcdefghijkl');
    assert.deepEqual([list.songs.length, list.missing, list.checked, list.partOf], [alive, 500 - alive, 500, 501]);
    assert.equal(youTubeSummary(list, list.songs, true), [
      'None of the first 500 of 501 songs of this playlist can be played on YouTube.',
      '1 song from the first 500 of 501, 0 in your library, 499 not available on YouTube',
      '2 songs from the first 500 of 501, 0 in your library, 498 not available on YouTube',
    ][alive]);
  }
  assert.equal(youTubeSummary({ missing: 3 }, [], true), 'None of the 3 songs of this playlist can be played on YouTube.');
  assert.equal(youTubeSummary({}, [{ driveFileId: 'x' }, {}], true), '2 songs, 1 in your library');
  assert.equal(youTubeSummary({}, [{}], false), 'Tap it to play it');
});

test('a playlist with private or removed videos says how many are missing', async () => {
  const fetchImpl = async url => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/playlists')) return Response.json({ items: [{ snippet: { title: 'Mixed' } }] });
    if (pathname.endsWith('/playlistItems')) return Response.json({ items: ['one', 'private', 'removed'].map(videoId => ({ contentDetails: { videoId } })) });
    return Response.json({ items: [{ id: 'one', snippet: { title: 'Artist - One', channelTitle: 'Artist' }, contentDetails: { duration: 'PT3M' } }] });
  };
  const list = await youtubePlaylist(fetchImpl, 'key', 'PLabcdefghijkl');
  assert.deepEqual([list.songs.length, list.missing, list.partOf], [1, 2, undefined]);
});
