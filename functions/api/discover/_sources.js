import { songCredits, songDetails } from './_details.js';

// Music to discover from public catalogues. Deezer, Apple's charts and YouTube link titles need no key;
// YouTube search, playlists and trending videos need YOUTUBE_API_KEY (free: 100 searches and 10,000 other units a day).
const CACHE_SECONDS = 6 * 60 * 60;
export const COUNTRIES = ['in', 'au', 'us', 'gb'];
const VIDEO_ID = /^[\w-]{11}$/;
const PLAYLIST_ID = /^[\w-]{12,60}$/;
const COMPILATION = /\b(?:hits|best of|on repeat|collection|jukebox|mass songs|love songs|top \d+|playlist|mashup|anthology|essentials)\b/i;

export const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });

export async function getJson(fetchImpl, url, headers = {}, retry = true) {
  const response = await fetchImpl(url, { headers, cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true } });
  if (!response.ok) throw new Error(`${new URL(url).hostname} answered ${response.status}`);
  const data = await response.json();
  // Deezer allows 50 questions in 5 seconds and answers the rest with code 4.
  if (data?.error?.code === 4 && retry) { await wait(3000); return getJson(fetchImpl, `${url}${url.includes('?') ? '&' : '?'}again=1`, headers, false); }
  if (data?.error) throw new Error(`${new URL(url).hostname} refused the request`);
  return data;
}

export const plain = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const deezerCover = id => (/^[0-9a-f]{32}$/.test(String(id || '')) ? `https://cdn-images.dzcdn.net/images/cover/${id}/500x500-000000-80-0-0.jpg` : '');
const deezerSong = (track, album = track.album) => ({
  track: track.title, artist: track.artist?.name || '', album: album?.title || '', cover: deezerCover(album?.md5_image || track.md5_image), seconds: Number(track.duration) || 0,
});

export function readArtists(value) {
  return [...new Set(String(value || '').split('|').map(name => name.trim().slice(0, 80)).filter(Boolean))].slice(0, 8);
}

async function deezerArtists(fetchImpl, names) {
  const found = await Promise.allSettled(names.map(async name => {
    const { data = [] } = await getJson(fetchImpl, `https://api.deezer.com/search/artist?q=${encodeURIComponent(name)}&limit=3`);
    return data.find(artist => plain(artist.name) === plain(name));
  }));
  const artists = found.flatMap(result => (result.status === 'fulfilled' && result.value ? [result.value] : []));
  return [...new Map(artists.map(artist => [artist.id, artist])).values()];
}

/** Songs first released in the last `days` by these artists. Old songs on a new compilation are left out by their ISRC year. */
export async function newReleases(fetchImpl, names, { now = new Date(), days = 120 } = {}) {
  const artists = await deezerArtists(fetchImpl, names);
  const since = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);
  const albums = (await Promise.allSettled(artists.map(async artist => {
    const { data = [] } = await getJson(fetchImpl, `https://api.deezer.com/artist/${artist.id}/albums?limit=15&order=RELEASE_DATE_DESC`);
    return data.filter(album => album.release_date >= since && album.release_date <= today && !COMPILATION.test(album.title)).slice(0, 3).map(album => ({ ...album, artist }));
  }))).flatMap(result => result.value || []);
  const newest = [...new Map(albums.map(album => [album.id, album])).values()].sort((a, b) => b.release_date.localeCompare(a.release_date)).slice(0, 12);
  const songs = (await Promise.allSettled(newest.map(async album => {
    const { data = [] } = await getJson(fetchImpl, `https://api.deezer.com/album/${album.id}/tracks?limit=20`);
    const year = Number(since.slice(2, 4));
    return data
      .filter(track => plain(track.artist?.name) === plain(album.artist.name) && Number(String(track.isrc || '').slice(5, 7)) >= year && Number(String(track.isrc || '').slice(5, 7)) <= year + 1)
      .slice(0, 3).map(track => ({ ...deezerSong(track, album), releaseDate: album.release_date }));
  }))).flatMap(result => result.value || []);
  return unique(songs);
}

/** Songs by these artists and artists like them, mixed so no one artist fills the list. */
export async function similarSongs(fetchImpl, names) {
  const artists = await deezerArtists(fetchImpl, names);
  const lists = (await Promise.allSettled(artists.map(artist => getJson(fetchImpl, `https://api.deezer.com/artist/${artist.id}/radio`))))
    .map(result => (result.value?.data || []).filter(track => !/\b(?:instrumental|karaoke|remix|cover)\b/i.test(track.title)).map(track => deezerSong(track)));
  const mixed = [];
  for (let i = 0; i < 25; i += 1) for (const list of lists) if (list[i]) mixed.push(list[i]);
  const perArtist = new Map();
  return unique(mixed).filter(song => {
    const used = perArtist.get(song.artist) || 0;
    perArtist.set(song.artist, used + 1);
    return used < 3;
  });
}

const unique = songs => [...new Map(songs.map(song => [`${plain(song.artist)}|${plain(song.track.replace(/\s*[([].*$/, ''))}`, song])).values()];

export async function chart(fetchImpl, country) {
  const data = await getJson(fetchImpl, `https://rss.marketingtools.apple.com/api/v2/${country}/music/most-played/50/songs.json`);
  return (data?.feed?.results || []).map(song => ({
    track: song.name, artist: song.artistName, album: '', cover: String(song.artworkUrl100 || '').replace('100x100bb', '600x600bb'), seconds: 0, releaseDate: song.releaseDate || '',
  }));
}

// What uploaders add around a song's name: a tag in brackets, words at the end, or a part that says nothing else.
const TAG = /\s*[([][^)\]]*\b(?:official|oficial|video|audio|lyrics?|lyrical|visuali[sz]er|m\/?v|4k|hd|full song)\b[^)\]]*[)\]]/gi;
const ENDING = /\s+(?:lyrics|lyrical|visuali[sz]er|(?:(?:official|full|music|lyrics?|lyrical)\s+)+(?:video|audio)(?:\s+song)?|[48]k)$/i;
const FILLER = /^#?(?:(?:official|oficial|full|music|lyrics?|lyrical|video|audio|song|visuali[sz]er|4k|hd)\s*)+$/i;

const compact = value => plain(value).replace(/ /g, '');
/** A channel is the artist's own when its name begins with theirs: "TheWeekndVEVO", "Quốc Thiên Official". */
const ownChannel = (channel, side) => side.split(/\s*(?:,|&|\bx\b|\b(?:ft|feat)\b)\s*/i).some(name => compact(name).length > 1 && compact(channel).startsWith(compact(name)));

/** "Artist - Song (Official Video) | Label" on a channel becomes a song and an artist. `unsure`: nothing tells which side is the artist. */
export function readVideo({ id, title, channel, seconds = 0 }) {
  const topic = String(channel || '').match(/^(.*?)\s+-\s+Topic$/);
  const whole = String(title || '').trim();
  const parts = whole.split(/\s*[|｜]\s*/).filter(part => part && !/\b(?:season|episode)\s*\d+/i.test(part));
  // "#Video - Song - singers and more" keeps the song only.
  const tidy = part => part.replace(TAG, '').replace(/\s+/g, ' ').replace(/^#video\s+-\s+(.+?)(?:\s+-\s.*)?$/i, '$1').replace(ENDING, '').replace(/\s+-$/, '').trim();
  const part = parts.find(each => tidy(each) && !FILLER.test(tidy(each))) || whole;
  // "Luxury (Official Video) Cheema Y": the song ends at the tag, and names follow it.
  const [, before, after] = topic ? [] : part.match(new RegExp(`^(.*?\\S)${TAG.source}\\s+(\\p{Lu}.*)$`, 'iu')) || [];
  const named = before && !/^(?:ft|feat|from|prod|ii)\b/i.test(after) && /^\p{Lu}/u.test(after) && !/\s[-–—]\s/.test(after);
  const clean = topic ? whole.replace(TAG, '').trim() || whole : tidy(named ? before : part) || whole;
  let [, artist, track] = topic ? [] : clean.match(/^(.+?)\s+[-–—]\s+(.+)$/) || [];
  if (artist && FILLER.test(track)) [artist, track] = ['', artist];
  let unsure = false;
  if (artist && !ownChannel(channel, artist)) {
    if (ownChannel(channel, track)) [artist, track] = [track, artist];
    else unsure = true;
  }
  return {
    track: track || clean,
    artist: topic?.[1] || artist || (named && after.trim()) || String(channel || '').replace(/VEVO$/, '').trim() || 'Unknown Artist',
    album: '', cover: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, seconds, videoId: id, ...(unsure ? { unsure } : {}),
  };
}

const isoSeconds = value => {
  const parts = String(value || '').match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  return parts ? (Number(parts[1]) || 0) * 3600 + (Number(parts[2]) || 0) * 60 + (Number(parts[3]) || 0) : 0;
};
const youtube = (fetchImpl, key, resource, params) => getJson(fetchImpl, `https://www.googleapis.com/youtube/v3/${resource}?${new URLSearchParams(params)}`, { 'X-goog-api-key': key });
const fromVideo = item => readVideo({ id: item.id, title: item.snippet.title, channel: item.snippet.channelTitle, seconds: isoSeconds(item.contentDetails?.duration) });

async function videoItems(fetchImpl, key, ids, part) {
  const pages = [];
  for (let i = 0; i < ids.length; i += 50) pages.push(ids.slice(i, i + 50));
  const answers = await Promise.all(pages.map(page => youtube(fetchImpl, key, 'videos', { part, id: page.join(','), maxResults: '50' })));
  const byId = new Map(answers.flatMap(answer => answer.items || []).map(item => [item.id, item]));
  return ids.flatMap(id => byId.get(id) || []);
}
const videosById = async (fetchImpl, key, ids) => (await videoItems(fetchImpl, key, ids, 'snippet,contentDetails')).map(fromVideo);

const MUSIC_TOPIC = /(?:^|_)music(?:_|$)|jazz|reggae|rhythm_and_blues/i;
/** Uploaders file Shorts, film clips and reactions under Music too, so the category alone is not enough. */
function isSong({ snippet, contentDetails, topicDetails }) {
  const seconds = isoSeconds(contentDetails?.duration);
  const topics = (topicDetails?.topicCategories || []).map(url => url.split('/').pop());
  return seconds >= 60 && seconds <= 900
    && !/#(?!video\b)\S/i.test(snippet.title)
    && (!topics.length || topics.some(topic => MUSIC_TOPIC.test(topic)));
}
// Plain uploads by artists and labels first, then the rest in YouTube's own order.
const isRelease = ({ snippet }) => / - Topic$|VEVO$/.test(snippet.channelTitle) || new RegExp(TAG.source, 'i').test(snippet.title);

export async function videoFromLink(fetchImpl, id) {
  if (!VIDEO_ID.test(id)) return [];
  const data = await getJson(fetchImpl, `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`);
  return [readVideo({ id, title: data.title, channel: data.author_name })];
}

const PLAYLIST_LIMIT = 500; // two questions to YouTube for every 50, and one request may ask 50
export async function youtubePlaylist(fetchImpl, key, id) {
  if (!PLAYLIST_ID.test(id)) return { title: '', songs: [] };
  const about = await youtube(fetchImpl, key, 'playlists', { part: 'snippet', id });
  const ids = [];
  let pageToken = '', total;
  do {
    const page = await youtube(fetchImpl, key, 'playlistItems', { part: 'contentDetails', playlistId: id, maxResults: '50', ...(pageToken ? { pageToken } : {}) });
    ids.push(...(page.items || []).map(item => item.contentDetails.videoId));
    pageToken = page.nextPageToken || '';
    total = Number(page.pageInfo?.totalResults) || 0;
  } while (pageToken && ids.length < PLAYLIST_LIMIT);
  const wanted = [...new Set(ids)], songs = await videosById(fetchImpl, key, wanted);
  return {
    title: about.items?.[0]?.snippet.title || 'YouTube playlist',
    songs,
    ...(songs.length < wanted.length && { missing: wanted.length - songs.length }), // private or taken down
    ...(pageToken && { partOf: Math.max(total, ids.length + 1), checked: ids.length }), // the rest was not read
  };
}

export async function youtubeSearch(fetchImpl, key, query) {
  const found = await youtube(fetchImpl, key, 'search', { part: 'id', type: 'video', videoCategoryId: '10', maxResults: '50', q: query.slice(0, 120) });
  const ids = (found.items || []).map(item => item.id.videoId).filter(Boolean);
  const items = (await videoItems(fetchImpl, key, ids, 'snippet,contentDetails,topicDetails')).filter(isSong);
  return [...items.filter(isRelease), ...items.filter(item => !isRelease(item))].slice(0, 20).map(fromVideo);
}

export async function trendingVideos(fetchImpl, key, country) {
  const data = await youtube(fetchImpl, key, 'videos', { part: 'snippet,contentDetails', chart: 'mostPopular', videoCategoryId: '10', regionCode: country.toUpperCase(), maxResults: '40' });
  return (data.items || []).map(fromVideo).filter(song => song.seconds >= 90 && song.seconds <= 480);
}

export async function discover(what, params, { fetchImpl = fetch, youtubeKey = '' } = {}) {
  const country = COUNTRIES.includes(params.get('country')) ? params.get('country') : 'in';
  switch (what) {
    case 'new': return { songs: await newReleases(fetchImpl, readArtists(params.get('artists'))) };
    case 'similar': return { songs: await similarSongs(fetchImpl, readArtists(params.get('artists'))) };
    case 'chart': return { songs: await chart(fetchImpl, country) };
    case 'video': return { songs: await videoFromLink(fetchImpl, params.get('id') || '') };
    case 'details': return songDetails(fetchImpl, { ...Object.fromEntries(['title', 'artist', 'album', 'about'].map(key => [key, (params.get(key) || '').slice(0, 300)])), seconds: Number(params.get('seconds')) || 0 });
    case 'credits': return songCredits(fetchImpl, params.get('isrc') || '');
    case 'status': return { youtube: Boolean(youtubeKey) };
    default:
  }
  if (!['playlist', 'search', 'trending'].includes(what)) return null;
  if (!youtubeKey) return { needsKey: true, songs: [] };
  if (what === 'playlist') return youtubePlaylist(fetchImpl, youtubeKey, params.get('id') || '');
  if (what === 'trending') return { songs: await trendingVideos(fetchImpl, youtubeKey, country) };
  const query = (params.get('q') || '').trim();
  return { songs: query ? await youtubeSearch(fetchImpl, youtubeKey, query) : [] };
}
