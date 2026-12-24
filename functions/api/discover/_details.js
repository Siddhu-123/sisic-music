// Everything public catalogues know about one song and its album. Deezer and Apple need no key; MusicBrainz allows one question a second.
import { deezerCover, getJson, plain, wait } from './_sources.js';

const base = title => plain(String(title || '').replace(/\s*[([].*$/, '').replace(/\s+[-–—]\s+.*$/, ''));
const VERSION = /\b(?:tamil|telugu|hindi|kannada|malayalam|punjabi|remix|lo-?fi|live|acoustic|unplugged|slowed|super|ultra|sped|reverb|instrumental|karaoke|reprise|backing|cover)\b/gi;
const versions = title => [...new Set((String(title || '').match(VERSION) || []).map(word => word.toLowerCase()))].sort().join(' ');
const COMPILATION = /\b(?:hits|best of|collection|jukebox|top \d+|playlist|mashup|anthology|essentials|karaoke)\b/i;
const film = text => base(String(text || '').match(/\bfrom\s+["“]?([^"”)\]]+)/i)?.[1] || text);

/** How sure we are that a catalogue track is this song; 0 means no. `about` is every word known about our copy. */
export function matchScore(track, { title, album, about, seconds }) {
  const ours = base(title), theirs = base(track.title);
  if (!ours || !theirs || versions(track.title) !== versions(title)) return 0;
  const words = ` ${plain(about)} `;
  const knowsArtist = String(track.artist?.name || '').split(/\s*(?:,|&)\s*/).map(plain).some(name => name && words.includes(` ${name} `));
  const sameAlbum = Boolean(film(album)) && [base(track.album?.title), film(track.album?.title), film(track.title)].includes(film(album));
  const gap = seconds && track.duration ? Math.abs(seconds - track.duration) : null;
  if (theirs !== ours && !(gap !== null && gap <= 5 && (ours.startsWith(`${theirs} `) || theirs.startsWith(`${ours} `)))) return 0;
  if (!knowsArtist && !sameAlbum) return 0;
  // A different length is usually a different recording; video rips often run a little longer.
  if (gap !== null && gap > 45) return 0;
  return 1 + (knowsArtist ? 2 : 0) + (sameAlbum ? 2 : 0) + (gap === null ? 0 : gap <= 3 ? 2 : gap <= 10 ? 1 : -1) - (COMPILATION.test(track.album?.title) ? 1.5 : 0);
}

/** The best match among a catalogue's search answers, trying the song with its artist, then its film, then alone. */
async function findSong(song, lead, search) {
  const name = String(song.title).replace(/\s*[([].*$/, '');
  const asks = [...new Set([`${name} ${lead}`, `${name} ${film(song.album)}`, name].map(ask => ask.trim().slice(0, 160)).filter(Boolean))];
  for (const ask of asks) {
    const best = (await search(ask)).map(track => ({ track, score: matchScore(track, song) })).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score)[0];
    if (best) return best.track;
  }
  return null;
}

const toSeconds = ms => Math.round((ms || 0) / 1000);
const GENERIC = new Set(['Worldwide', 'Music']);

// Many older Indian film albums are on Apple Music only.
async function appleDetails(fetchImpl, song, lead) {
  const track = await findSong(song, lead, async ask => {
    const { results = [] } = await getJson(fetchImpl, `https://itunes.apple.com/search?term=${encodeURIComponent(ask)}&country=in&entity=song&limit=25`);
    return results.map(item => ({ item, title: item.trackName, artist: { name: item.artistName }, album: { title: item.collectionName }, duration: toSeconds(item.trackTimeMillis) }));
  });
  if (!track) return { songs: [], found: false };
  const { item } = track;
  const { results = [] } = await getJson(fetchImpl, `https://itunes.apple.com/lookup?id=${item.collectionId}&entity=song&country=in&limit=200`);
  const list = results.filter(entry => entry.wrapperType === 'track');
  const record = results.find(entry => entry.wrapperType === 'collection') || item;
  const explicit = entry => entry.trackExplicitness === 'explicit';
  return {
    songs: [], found: true,
    track: { title: item.trackName, artists: [item.artistName], isrc: '', seconds: track.duration, number: item.trackNumber || 0, disc: item.discNumber || 0, released: (item.releaseDate || '').slice(0, 10), explicit: explicit(item), link: '' },
    album: {
      title: record.collectionName, artist: record.artistName || '', artists: [], type: / - Single$/.test(record.collectionName) ? 'single' : / - EP$/.test(record.collectionName) ? 'ep' : 'album',
      released: (record.releaseDate || '').slice(0, 10), label: '', copyright: record.copyright || '', genres: [record.primaryGenreName].filter(genre => genre && !GENERIC.has(genre)),
      count: record.trackCount || list.length, seconds: list.reduce((sum, entry) => sum + toSeconds(entry.trackTimeMillis), 0), upc: '', fans: 0, explicit: record.collectionExplicitness === 'explicit',
      cover: String(record.artworkUrl100 || '').replace('100x100', '600x600'), link: '', appleLink: record.collectionViewUrl || '',
      tracks: list.map(entry => ({ title: entry.trackName, artist: entry.artistName || '', seconds: toSeconds(entry.trackTimeMillis), explicit: explicit(entry), current: entry.trackId === item.trackId })),
    },
  };
}

const people = list => [...new Set((list || []).map(person => person.name).filter(Boolean))];

export async function songDetails(fetchImpl, { title = '', artist = '', album = '', about = '', seconds = 0 }) {
  const song = { title, album, seconds, about: `${artist} ${album} ${about}` };
  const lead = /^unknown artist$/i.test(artist) ? '' : artist.split(/\s*(?:,|&|\bfeat\b)\s*/i)[0];
  const best = await findSong(song, lead, async ask => (await getJson(fetchImpl, `https://api.deezer.com/search?q=${encodeURIComponent(ask)}&limit=25`)).data || []);
  if (!best) return appleDetails(fetchImpl, song, lead);
  const [track, record] = await Promise.all([
    getJson(fetchImpl, `https://api.deezer.com/track/${best.id}`),
    getJson(fetchImpl, `https://api.deezer.com/album/${best.album.id}`),
  ]);
  // The list inside the album has no track numbers, but it is in order.
  const list = record.tracks?.data || [];
  const apple = record.upc ? await getJson(fetchImpl, `https://itunes.apple.com/lookup?upc=${encodeURIComponent(record.upc)}&country=in`).then(data => data.results?.[0], () => null) : null;
  return {
    songs: [], found: true,
    track: {
      title: track.title, artists: people(track.contributors), isrc: track.isrc || '', seconds: track.duration || 0, number: track.track_position || 0, disc: track.disk_number || 0,
      released: track.release_date || '', rank: track.rank || 0, bpm: track.bpm || 0, gain: track.gain || 0, explicit: Boolean(track.explicit_lyrics),
      countries: track.available_countries?.length || 0, link: track.link || '',
    },
    album: {
      title: record.title, artist: record.artist?.name || '', artists: people(record.contributors), type: record.record_type || '', released: record.release_date || '', label: record.label || '',
      copyright: apple?.copyright || '', genres: [...new Set([...(record.genres?.data || []).map(genre => genre.name), apple?.primaryGenreName].filter(genre => genre && !GENERIC.has(genre)))],
      count: record.nb_tracks || list.length, seconds: record.duration || 0, upc: record.upc || '', fans: record.fans || 0, explicit: Boolean(record.explicit_lyrics),
      cover: deezerCover(record.md5_image), link: record.link || '', appleLink: apple?.collectionViewUrl || '',
      tracks: list.map(item => ({ title: item.title, artist: item.artist?.name || '', seconds: item.duration || 0, explicit: Boolean(item.explicit_lyrics), current: item.id === track.id })),
    },
  };
}

const NAMES = { mix: 'Mixing', recording: 'Recording', engineer: 'Engineer', producer: 'Producer', composer: 'Composer', lyricist: 'Lyrics', writer: 'Writer', arranger: 'Arranger', programming: 'Programming', performer: 'Performer', conductor: 'Conductor', remixer: 'Remix', editor: 'Editing', 'chorus master': 'Chorus master', 'performing orchestra': 'Orchestra', sound: 'Sound', mastering: 'Mastering' };
const upper = text => text.charAt(0).toUpperCase() + text.slice(1);

async function musicBrainz(fetchImpl, path, extra = '') {
  const url = `https://musicbrainz.org/ws/2/${path}?fmt=json${extra}`;
  const headers = { 'User-Agent': 'music-details/1.0', Accept: 'application/json' };
  let response = await fetchImpl(url, { headers, cf: { cacheTtl: 6 * 60 * 60, cacheEverything: true } });
  if (response.status === 503) { await wait(1500); response = await fetchImpl(`${url}&again=1`, { headers }); }
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`musicbrainz.org answered ${response.status}`);
  return response.json();
}

/** Who wrote, produced, played and mixed the recording with this ISRC, as [role, names] rows. */
export async function songCredits(fetchImpl, isrc) {
  if (!/^[A-Z0-9]{12}$/.test(isrc)) return { songs: [], credits: [] };
  const found = await musicBrainz(fetchImpl, `isrc/${isrc}`);
  const id = found?.recordings?.[0]?.id;
  // Most film songs are not listed there, which is an answer, not a failure.
  if (!id) return { songs: [], credits: [] };
  await wait(1100);
  const recording = await musicBrainz(fetchImpl, `recording/${id}`, '&inc=artist-rels+work-rels+work-level-rels');
  const roles = new Map();
  const add = (role, name) => { if (name) roles.set(role, new Set([...(roles.get(role) || []), name])); };
  const works = new Set();
  for (const relation of recording?.relations || []) {
    if (relation.artist) add(['instrument', 'vocal'].includes(relation.type) ? upper(relation.attributes?.join(', ') || (relation.type === 'vocal' ? 'Vocals' : 'Instruments')) : NAMES[relation.type] || upper(relation.type), relation.artist.name);
    if (!relation.work) continue;
    works.add(relation.work.title);
    for (const by of relation.work.relations || []) if (by.artist) add(NAMES[by.type] || upper(by.type), by.artist.name);
  }
  const first = ['Composer', 'Lyrics', 'Writer', 'Producer', 'Arranger'];
  const place = role => (first.indexOf(role) + 1) || 99;
  return { songs: [], credits: [...roles].map(([role, names]) => [role, [...names]]).sort((a, b) => place(a[0]) - place(b[0])), works: [...works], link: `https://musicbrainz.org/recording/${id}` };
}
