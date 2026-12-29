import { getSongKey, normalizeText } from '../songIdentity.js';
import { displayTrackTitle } from './titleClean.js';
import { countOf } from '../utils/format.js';

export const CHART_COUNTRIES = [['in', 'India'], ['au', 'Australia'], ['us', 'USA'], ['gb', 'UK']];

/** Reads a pasted YouTube or YouTube Music link: { type: 'playlist' | 'video', id }, or null for anything else. */
export function readYouTubeLink(text) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(String(text).trim()) ? String(text).trim() : `https://${String(text).trim()}`); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/^(?:www|m|music)\./, '');
  if (host !== 'youtube.com' && host !== 'youtu.be') return null;
  const list = url.searchParams.get('list');
  // "RD…" lists are endless mixes made for one viewer; only the song itself can be read.
  if (list && !list.startsWith('RD')) return { type: 'playlist', id: list };
  const id = host === 'youtu.be' ? url.pathname.slice(1) : url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/)?.[1];
  return /^[\w-]{11}$/.test(id || '') ? { type: 'video', id } : null;
}

/** What a YouTube answer holds, for under its title. How much of a long playlist was looked at is always said. */
export function youTubeSummary({ missing = 0, partOf = 0, checked = 0 }, songs, isPlaylist) {
  const read = partOf ? ` from the first ${checked.toLocaleString()} of ${partOf.toLocaleString()}` : '';
  if (!songs.length) {
    return missing ? `None of the ${partOf ? `first ${checked.toLocaleString()} of ${partOf.toLocaleString()}` : missing.toLocaleString()} songs of this playlist can be played on YouTube.` : 'No songs found on YouTube.';
  }
  const unavailable = missing ? `, ${missing.toLocaleString()} not available on YouTube` : '';
  if (songs.length === 1 && !isPlaylist) return songs[0].driveFileId ? 'Already in your library' : 'Tap it to play it';
  return `${countOf(songs.length, 'song')}${read}, ${songs.filter(song => song.driveFileId).length.toLocaleString()} in your library${unavailable}`;
}

const asked = new Map();

/** One question per list while the app is open; a failed one is asked again next time. */
export function fetchDiscover(what, params = {}) {
  const url = `/api/discover/${what}?${new URLSearchParams(params)}`;
  if (!asked.has(url)) asked.set(url, load(url).catch(error => { asked.delete(url); throw error; }));
  return asked.get(url);
}

/** Everything the public catalogues know about one song and its album. */
export const fetchDetails = song => fetchDiscover('details', {
  title: displayTrackTitle(song.track || ''), artist: song.artist || '', album: song.album || '',
  about: [song.sourceTitle, song.sourceUploader, song.filename].filter(Boolean).join(' ').slice(0, 300), seconds: Math.round(Number(song.sourceDuration || song.durationSeconds) || 0),
});

const FACTS_WAIT = 4000;

/** The details a download request carries, so the Mac only has to fetch the sound; {} when nothing is known in time. */
export async function requestFacts(song, details = fetchDetails(song), wait = FACTS_WAIT) {
  const { found, track, album } = await Promise.race([details.catch(() => ({})), new Promise(resolve => { setTimeout(resolve, wait, {}); })]);
  return found ? { album: album.title, genre: album.genres.join(', '), releaseDate: track.released || album.released, coverArtUrl: album.cover, durationSeconds: track.seconds } : {};
}

async function load(url) {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok) throw new Error('This list could not be loaded.');
  const result = await response.json();
  return { ...result, songs: (result.songs || []).map(toSong) };
}

export function toSong({ track, artist, album, cover, seconds, releaseDate, videoId, unsure }) {
  return {
    songKey: getSongKey(artist, track), track, artist, album: album || '', coverArtUrl: cover || '', releaseDate: releaseDate || '',
    ...(seconds ? { durationSeconds: seconds } : {}),
    ...(videoId ? { videoUrl: `https://www.youtube.com/watch?v=${videoId}` } : {}),
    ...(unsure ? { unsure } : {}),
  };
}

// "Hukum" and "Hukum - Telugu", a remix or a live take are different songs, so those words stay part of the title.
const VERSION = /\b(?:tamil|telugu|hindi|kannada|malayalam|punjabi|remix|lo-?fi|live|acoustic|unplugged|slowed|reverb|instrumental|karaoke|reprise|female|male|cover)\b/gi;
const titleKey = song => {
  const title = String(song.track || '');
  const name = normalizeText(title.replace(/\s*[([].*$/, '').replace(/\s+[-–—]\s+.*$/, ''));
  const versions = (title.slice(title.search(/[([]|\s[-–—]\s/) >>> 0).match(VERSION) || []).map(word => word.toLowerCase()).sort();
  return name && [name, ...versions].join('|');
};
const people = song => new Set(normalizeText(song.artist).split(' ').filter(word => word.length > 2));
const film = song => normalizeText(String(song.track || '').match(/\bfrom\s+["“]?([^"”)\]]+)/i)?.[1] || String(song.album || '').replace(/\s*[([].*$/, ''));

const artistNames = value => String(value || '').replace(/\s*[([].*$/, '').split(/\s*(?:,|&|·|\bx\b|\b(?:ft|feat)\b\.?)\s*/i).map(normalizeText).filter(name => name.length > 1);

/** Turns "Song - Artist" uploads the right way round when only the song's side is an artist you or this list know. */
function putArtistsRight(songs, library) {
  if (!songs.some(song => song.unsure)) return songs;
  const known = new Set([...library, ...songs.filter(song => !song.unsure)].flatMap(song => artistNames(song.artist)));
  return songs.map(({ unsure, ...song }) => {
    const swapped = unsure && known.has(artistNames(song.track)[0]) && !artistNames(song.artist).some(name => known.has(name));
    return swapped ? { ...song, track: song.artist, artist: song.track, songKey: getSongKey(song.track, song.artist) } : song;
  });
}

const titleIndexes = new WeakMap(); // library -> its songs by title, read once for all the lists on a page
function songsByTitle(library) {
  if (titleIndexes.has(library)) return titleIndexes.get(library);
  const byTitle = new Map();
  for (const song of library) {
    const key = titleKey(song);
    if (!key) continue;
    if (!byTitle.has(key)) byTitle.set(key, []);
    byTitle.get(key).push(song);
  }
  titleIndexes.set(library, byTitle);
  return byTitle;
}

/** Swaps in the library's own copy of a song when it has one, so it plays at once instead of being requested again. */
export function matchLibrary(songs, library) {
  if (!songs.length) return [];
  const byTitle = songsByTitle(library);
  return putArtistsRight(songs, library).map(song => {
    const names = people(song);
    const from = film(song);
    const same = (byTitle.get(titleKey(song)) || []).filter(own => own.songKey === song.songKey || [...people(own)].some(name => names.has(name)) || (from && film(own) === from));
    return same.find(own => own.driveFileId) || (same[0] ? { ...same[0], ...(song.videoUrl ? { videoUrl: song.videoUrl } : {}) } : song);
  });
}
