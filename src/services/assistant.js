import { createDrivePack } from './drivePack.js';
import { filterExploreSongs, rankedExploreSearch } from './exploreService.js';
import { displayTrackTitle } from './titleClean.js';
import { normalizeText } from '../songIdentity.js';

// Sound fingerprints for "calm solo piano" style requests, written by mac-app/build_sound_pack.py:
// { songs: { <driveFileId>: [base64 int8 vector, language] } }.
export const soundPack = createDrivePack({ filename: 'sisic-sound.json', stateKey: 'soundPack' });

const DEFAULT_COUNT = { play: 30, queue: 10, create_playlist: 25, add_to_playlist: 10 };
const PER_ARTIST = 3;
const EMPTY = { action: 'none', source: 'search', artist: '', title: '', decade: '', sound: '', language: '', count: 0, playlist: '', control: '', reply: '' };
const MOODS = [
  ['Chill', /\b(chill|calm|relax\w*|soft|sleep\w*|peaceful)\b/], ['Energy', /\b(energy|energetic|party|dance|workout|gym|hype)\b/],
  ['Focus', /\b(focus|study\w*|coding|work|instrumental|piano)\b/], ['Late night', /\b(night|midnight)\b/],
  ['Romantic', /\b(love|romantic|romance)\b/], ['Melancholic', /\b(sad|melanchol\w*|heartbreak|lonely)\b/], ['Uplifting', /\b(happy|uplifting|morning|summer)\b/],
];

/** Reads the common requests without any AI, so the chat still works offline or when the free allowance is used up. */
export function parseLocally(message, { playlists = [] } = {}) {
  const said = String(message || '').trim();
  const lower = said.toLowerCase().replace(/[.!?]+$/, '');
  const result = { ...EMPTY };
  const control = { pause: 'pause', stop: 'pause', resume: 'resume', continue: 'resume', next: 'next', skip: 'next', previous: 'previous', back: 'previous' }[lower.replace(/^(please )?(the )?/, '').replace(/ (song|track|this|music|please|it).*$/, '')];
  if (control) return { ...result, action: 'control', control };

  result.count = Math.min(200, Number(lower.match(/\b(\d{1,3}) (?:\w+ ){0,3}(?:songs?|tracks?)\b/)?.[1]) || 0);
  const add = said.match(/^add (.+?) to (?:my |the )?(.+?)(?: playlist)?$/i);
  const create = /\b(?:make|create|build|start)\b.*\bplaylist\b/.test(lower);
  let rest = said;
  if (create) {
    result.action = 'create_playlist';
    const named = said.match(/\b(?:called|named)\s+["“]?(.+?)["”]?$/i);
    result.playlist = named?.[1] || '';
    rest = said.replace(/\b(?:called|named)\s+.+$/i, '').replace(/^.*?\bplaylist\b/i, '');
    if (!result.playlist && rest.trim()) result.playlist = rest.trim().replace(/^(?:for|of|with|from)\s+(?:an?\s+)?/i, '').replace(/^./, char => char.toUpperCase());
  } else if (add && !/^(?:the )?queue$/i.test(add[2])) {
    result.action = 'add_to_playlist';
    result.playlist = playlists.find(name => normalizeText(name) === normalizeText(add[2])) || add[2];
    rest = add[1];
  } else if (/^(?:queue|add .+ to (?:the )?queue)/.test(lower)) {
    result.action = 'queue';
    rest = said.replace(/^(?:queue|add)\s+/i, '').replace(/\s+to (?:the )?queue$/i, '');
  } else if (/^(?:play|put on|start|i want|give me|find)\b/.test(lower)) {
    result.action = 'play';
    rest = said.replace(/^(?:play|put on|start|i want(?: to hear)?|give me|find)\s*/i, '');
  } else if (/\b(?:songs?|music|like this|something)\b/.test(lower) && !lower.endsWith('?')) result.action = 'play';
  else return result;

  if (/^(?:this|this song|current song|it)$/i.test(rest.trim())) return { ...result, source: 'current' };
  if (/\b(?:like this|similar)\b/i.test(rest)) return { ...result, source: 'similar' };
  result.mood = MOODS.find(([, pattern]) => pattern.test(rest.toLowerCase()))?.[0] || '';
  if (!result.mood) result.title = rest.replace(/^(?:for|of|with|from|by|some|me|a|an|the)\s+/gi, '').replace(/\b\d+\b|\b(?:songs?|tracks?|music)\b/gi, '').replace(/\s+/g, ' ').trim();
  return result;
}

export async function askAssistant(body, fetchImpl = fetch) {
  try {
    const response = await fetchImpl('/api/assistant', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (response.ok) {
      const data = await response.json();
      if (data?.action?.action) return { ...data, local: false };
    }
  } catch { /* offline: read it here instead */ }
  return { action: parseLocally(body.messages.at(-1)?.content, body), vector: null, local: true };
}

function decode(base64) {
  const bytes = atob(base64);
  const vector = new Float32Array(bytes.length);
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 1) { vector[i] = (bytes.charCodeAt(i) << 24) >> 24; sum += vector[i] ** 2; }
  const length = Math.sqrt(sum) || 1;
  return vector.map(value => value / length);
}
const dot = (a, b) => { let sum = 0; for (let i = 0; i < a.length && i < b.length; i += 1) sum += a[i] * b[i]; return sum; };
const byScore = (songs, score) => songs.map(song => ({ song, score: score(song) })).filter(item => Number.isFinite(item.score)).sort((a, b) => b.score - a.score).map(item => item.song);
const yearOf = song => Number(song.year || String(song.releaseDate || '').slice(0, 4)) || 0;

/** Every song returned is in the library and ready to play. */
export function pickSongs(action, { songs = [], vector = null, sounds = soundPack.get()?.songs, vectors, currentSong } = {}) {
  const ready = songs.filter(song => song.driveFileId);
  if (action.source === 'current') return currentSong ? [ready.find(song => song.songKey === currentSong.songKey) || currentSong] : [];
  const count = action.count || DEFAULT_COUNT[action.action] || 20;

  let pool = ready;
  if (action.source === 'similar') {
    const seed = currentSong && vectors?.get(currentSong.songKey)?.vector;
    if (!seed) return [];
    const model = vectors.get(currentSong.songKey).embeddingModel;
    pool = byScore(ready.filter(song => song.songKey !== currentSong.songKey), song => {
      const row = vectors.get(song.songKey);
      return row?.vector && row.embeddingModel === model ? dot(seed, row.vector) : NaN;
    });
    if (vector) pool = pool.slice(0, Math.max(count * 4, 60)); // keep the family, then lean towards what they described
  } else if (action.title) {
    const wanted = normalizeText(action.title).split(' ').filter(Boolean);
    const found = rankedExploreSearch([action.title, action.artist].filter(Boolean).join(' '), ready).filter(song => {
      const own = ` ${normalizeText(`${song.track} ${song.artist} ${song.album || ''}`)} `;
      return wanted.every(word => own.includes(word));
    });
    const exact = found.filter(song => normalizeText(song.track).startsWith(normalizeText(action.title)));
    // A named song means that song; a bare word like an artist's name means all of theirs.
    return exact.length ? exact.slice(0, action.count || 1) : found.slice(0, count);
  } else if (action.artist) {
    const artist = normalizeText(action.artist);
    pool = ready.filter(song => normalizeText(song.artist).includes(artist));
    if (!pool.length) return [];
  }
  if (action.decade) {
    const start = Number(action.decade.slice(0, 4));
    const inDecade = pool.filter(song => yearOf(song) >= start && yearOf(song) < start + 10);
    if (inDecade.length >= 5) pool = inDecade;
  }
  if (vector && sounds) {
    const language = String(action.language || '').toLowerCase();
    pool = byScore(pool, song => {
      const entry = sounds[song.driveFileId];
      return entry ? dot(vector, decode(entry[0])) + (language && entry[1] === language ? 0.04 : 0) : NaN;
    });
  } else if (action.source !== 'similar') {
    const mood = action.mood || MOODS.find(([, pattern]) => pattern.test(String(action.sound).toLowerCase()))?.[0];
    if (mood) pool = filterExploreSongs(pool, { mood });
    else if (action.sound || action.language) return [];
    // Equal play counts come in a new order each time, not always from the letter A.
    pool = byScore(pool, song => (Number(song.playCount) || 0) + Math.random() / 2);
  }

  const perArtist = new Map();
  const titles = new Set();
  return pool.filter(song => {
    const artist = normalizeText(song.artist);
    const title = normalizeText(song.track).split(' from ')[0];
    const used = perArtist.get(artist) || 0;
    if (titles.has(title) || (!action.artist && used >= PER_ARTIST)) return false;
    titles.add(title);
    perArtist.set(artist, used + 1);
    return true;
  }).slice(0, count);
}

const plural = count => `${count.toLocaleString()} ${count === 1 ? 'song' : 'songs'}`;
const HELP = 'Ask for songs, moods or playlists: “play something calm”, “queue 10 Arijit Singh songs”, “make a road trip playlist”.';

/** Carries out one action and says what really happened. `app` holds the player and playlist functions. */
export async function runAction({ action, vector }, app) {
  if (action.action === 'none') return { text: action.reply || HELP, songs: [] };
  if (action.action === 'control') {
    if (!app.currentSong) return { text: 'Nothing is playing.', songs: [] };
    app.control(action.control);
    return { text: { pause: 'Paused.', resume: 'Playing.', next: 'Skipped.', previous: 'Went back.' }[action.control] || HELP, songs: [] };
  }
  const songs = pickSongs(action, { ...app, vector });
  if (!songs.length) {
    if (action.source !== 'search' && !app.currentSong) return { text: 'Play a song first, then ask again.', songs };
    if (action.source === 'similar') return { text: 'This song has not been analysed yet, so there is nothing to compare.', songs };
    return { text: action.artist && !action.title ? `No songs by ${action.artist} in your library.` : 'Nothing in your library matches that.', songs };
  }
  if (action.action === 'play') {
    await app.play(songs);
    return { text: songs.length === 1 ? `Playing “${displayTrackTitle(songs[0].track)}” by ${songs[0].artist}.` : `Playing ${plural(songs.length)}.`, songs };
  }
  if (action.action === 'queue') {
    app.queue(songs);
    return { text: `Added ${plural(songs.length)} to the queue.`, songs };
  }
  if (!action.playlist && action.action === 'add_to_playlist') return { text: 'Which playlist should they go in?', songs };
  const name = action.playlist || 'New mix';
  const saved = await app.savePlaylist(name, songs);
  if (!saved.added) return { text: `Already in “${saved.name}”.`, songs };
  return { text: saved.created ? `Made “${saved.name}” with ${plural(saved.added)}.` : `Added ${plural(saved.added)} to “${saved.name}”.`, songs, undo: saved.undo, playlistKey: saved.playlistKey };
}
