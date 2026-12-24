import { normalizeText } from '../songIdentity.js';

// Film soundtracks list a different singer on every song, so an album is grouped by its name alone.
// Generic names ("Singles", "X - Single") would merge unrelated artists, so those stay per artist.
const GENERIC_ALBUMS = new Set(['', 'single', 'singles', 'ep', 'unknown', 'unknown album', 'greatest hits', 'hits']);
const ALBUM_SUFFIX_RE = /\s*[-–([]\s*(single|ep|original motion picture soundtrack|original soundtrack|ost)\s*[)\]]?\s*$/i;
const ARTIST_SPLIT_RE = /\s*(?:,|;|\s+x\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+)\s*/i;

export function splitArtists(artist = '') {
  return String(artist || '').split(ARTIST_SPLIT_RE).map(part => part.trim()).filter(Boolean);
}

export function albumGroupKey(song) {
  const raw = String(song?.album || '').trim();
  const isSingle = /[-–([]\s*(single|ep)\s*[)\]]?\s*$/i.test(raw);
  const name = normalizeText(raw.replace(ALBUM_SUFFIX_RE, ''));
  if (!name) return '';
  if (isSingle || GENERIC_ALBUMS.has(name)) return `${name}::${normalizeText(splitArtists(song?.artist)[0] || '')}`;
  return name;
}

function mostCommon(values) {
  const counts = new Map();
  for (const value of values) if (value) counts.set(value, (counts.get(value) || 0) + 1);
  let best = '', bestCount = 0;
  for (const [value, count] of counts) if (count > bestCount) { best = value; bestCount = count; }
  return best;
}

const bySize = (a, b) => b.songs.length - a.songs.length || a.name.localeCompare(b.name);

export function groupAlbums(songs = []) {
  const groups = new Map();
  for (const song of songs) {
    const key = albumGroupKey(song);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(song);
  }
  return [...groups].map(([key, members]) => {
    const artists = new Set(members.map(song => normalizeText(splitArtists(song.artist)[0] || '')));
    return {
      key,
      type: 'album',
      name: mostCommon(members.map(song => String(song.album || '').replace(ALBUM_SUFFIX_RE, '').trim())),
      artist: artists.size > 1 ? 'Various artists' : (splitArtists(members[0].artist)[0] || ''),
      routeArtist: members[0].artist || '',
      routeAlbum: members[0].album || '',
      songs: members,
    };
  }).sort(bySize);
}

export function groupArtists(songs = []) {
  const groups = new Map();
  for (const song of songs) {
    for (const artist of new Set(splitArtists(song.artist))) {
      const key = normalizeText(artist);
      if (!key || key === 'unknown' || key === 'unknown artist') continue;
      if (!groups.has(key)) groups.set(key, { names: [], songs: [] });
      const group = groups.get(key);
      group.names.push(artist);
      group.songs.push(song);
    }
  }
  return [...groups].map(([key, group]) => ({ key, type: 'artist', name: mostCommon(group.names), songs: group.songs })).sort(bySize);
}

// Route filters: an album page holds every song of that album, an artist page every song the artist is on.
export function songMatchesFilter(song, filter) {
  if (!filter) return true;
  if (filter.type === 'album') {
    const key = albumGroupKey({ album: filter.name, artist: filter.artist });
    return Boolean(key) && albumGroupKey(song) === key;
  }
  if (filter.type === 'artist') {
    const wanted = normalizeText(filter.name);
    return splitArtists(song.artist).some(artist => normalizeText(artist) === wanted) || normalizeText(song.artist) === wanted;
  }
  if (filter.type === 'genre' && song.styles?.some(style => normalizeText(style) === normalizeText(filter.name))) return true;
  return normalizeText(song[filter.type]) === normalizeText(filter.name);
}

export function albumFilterLabel(filter) {
  const key = albumGroupKey({ album: filter.name, artist: filter.artist });
  const name = String(filter.name || '').replace(ALBUM_SUFFIX_RE, '').trim();
  return key.includes('::') ? `${splitArtists(filter.artist)[0] || filter.artist} · ${name}` : name;
}
