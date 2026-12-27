import { createDrivePack } from './drivePack.js';

// One lyrics pack for the whole library, written by the Mac worker (`mac-app/lyrics_backfill.py`).
export const LYRICS_PACK_FILENAME = 'sisic-lyrics.json';
const lyricsPack = createDrivePack({ filename: LYRICS_PACK_FILENAME, stateKey: 'lyricsPack', part: 'lyrics' });

/** Normalises one pack entry to { synced: [{ ms, text }] | null, plain: string }. Null when it has nothing. */
export function normalizeLyricsEntry(entry) {
  if (!entry || entry.miss) return null;
  const synced = Array.isArray(entry.synced)
    ? entry.synced
      .filter(line => Array.isArray(line) && Number.isFinite(Number(line[0])))
      .map(([ms, text]) => ({ ms: Number(ms), text: String(text ?? '') }))
      .sort((a, b) => a.ms - b.ms)
    : [];
  const plain = typeof entry.plain === 'string' ? entry.plain.trim() : '';
  if (!synced.length && !plain) return null;
  return { synced: synced.length ? synced : null, plain, source: entry.source || '' };
}

/** Index of the line being sung at `seconds`, or -1 before the first line. */
export function activeLineIndex(lines, seconds) {
  if (!lines?.length) return -1;
  const ms = Number(seconds) * 1000;
  let low = 0;
  let high = lines.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lines[mid].ms <= ms) { found = mid; low = mid + 1; } else high = mid - 1;
  }
  return found;
}

export function lyricsForSong(song, songs = lyricsPack.get()?.songs) {
  if (!song || !songs) return null;
  return normalizeLyricsEntry(songs[song.driveFileId]) || normalizeLyricsEntry(songs[song.songKey]);
}

export const setLyricsPack = lyricsPack.set;
export const useSongLyrics = song => lyricsForSong(song, lyricsPack.useSongs());
export const loadCachedLyricsPack = lyricsPack.loadCached;
export const syncLyricsPackFromDrive = options => lyricsPack.syncFromDrive(options);
