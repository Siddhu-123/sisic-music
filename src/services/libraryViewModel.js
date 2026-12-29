/**
 * Canonical library & playback-history selectors.
 *
 * Keeps one authoritative source of truth for song lists, liked tracks, and
 * merged playback events across Home, Explore, Galaxy, Recommendations, and
 * Taste Profile so individual views cannot drift out of sync.
 */
import { quoted } from '../utils/format.js';
import { getPlaylistKey, getSongKey, normalizeText } from '../songIdentity.js';
import { countMatchingWords, rankedExploreSearch } from './exploreService.js';

/**
 * Selects the fuller song index in dev mode so partial live Drive scans do not
 * clobber the local dev-cache snapshot.
 */
export function selectCanonicalDriveSongs(prevSongs = [], incomingSongs = [], { isDev = false } = {}) {
  const safeIncoming = Array.isArray(incomingSongs) ? incomingSongs : [];
  if (isDev && Array.isArray(prevSongs) && prevSongs.length > safeIncoming.length) {
    return prevSongs;
  }
  return safeIncoming;
}

/**
 * Resolves the canonical song list for UI surfaces and analytics.
 */
export function resolveEffectiveLibrarySongs({ dbSongs = [], driveIndexSongs = [], isDev = false } = {}) {
  const safeDb = Array.isArray(dbSongs) ? dbSongs : [];
  const safeDrive = Array.isArray(driveIndexSongs) ? driveIndexSongs : [];
  if (isDev && safeDrive.length > safeDb.length) {
    return safeDrive;
  }
  return safeDb;
}

/**
 * Merges native playlist likes with liked tracks imported from external
 * histories (e.g. YouTube Music / Spotify) without duplicates.
 */
export function mergeLikedSongKeys(nativeKeys = [], externalKeys = []) {
  const safeNative = Array.isArray(nativeKeys) ? nativeKeys : [];
  const safeExternal = Array.isArray(externalKeys) ? externalKeys : [];
  if (!safeExternal.length) return safeNative;
  return [...new Set([...safeNative, ...safeExternal].filter(Boolean))];
}

/**
 * Combines native/Drive playback events with imported external listening events
 * in chronological order without mutating either input array.
 */
export function mergeExternalAndNativeEvents(externalEvents = [], nativeEvents = []) {
  const safeExternal = Array.isArray(externalEvents) ? externalEvents : [];
  const safeNative = Array.isArray(nativeEvents) ? nativeEvents : [];
  if (!safeExternal.length) return safeNative;
  // The imported history is long and never changes, so it is put in order once and the few native events are slotted in.
  let external = orderedHistory.get(safeExternal);
  if (!external) orderedHistory.set(safeExternal, external = inOrder(safeExternal));
  const native = inOrder(safeNative);
  const merged = [];
  let next = 0;
  for (const item of native) {
    while (next < external.length && external[next].time <= item.time) merged.push(external[next++].event);
    merged.push(item.event);
  }
  while (next < external.length) merged.push(external[next++].event);
  return merged;
}
const orderedHistory = new WeakMap();
const inOrder = events => events.map(event => ({ event, time: Date.parse(event?.createdAt || 0) || 0 })).sort((a, b) => a.time - b.time);

const TRACK_COLLATOR = new Intl.Collator();

function toKeySet(keys) {
  if (!keys) return new Set();
  if (keys instanceof Set) return keys;
  const set = new Set();
  for (const key of keys) {
    if (key) set.add(key);
  }
  return set;
}

// Words found in too many titles to say what was meant.
const COMMON_WORDS = new Set(['song', 'songs', 'the', 'by', 'from', 'of', 'and', 'video', 'audio', 'full']);

export function substringMatchSongs(query, songs = []) {
  const normalized = normalizeText(query);
  const rawLower = String(query || '').trim().toLowerCase();
  return songs.filter(song => {
    const hay = `${song?.track || ''} ${song?.artist || ''} ${song?.album || ''}`;
    return hay.toLowerCase().includes(rawLower) || (normalized && normalizeText(hay).includes(normalized));
  });
}

/**
 * Builds one canonical map of visible songs per playlist (`playlistKey -> Song[]`),
 * excluding missing, deleted, and duplicate songs and deduping by `songKey`.
 * Shared by playlist tile counts, preview mosaics, playlist detail views, and Play all.
 */
export function buildPlaylistVisibleSongs({
  songsByKey = null,
  songs = [],
  playlists = [],
  deletedSongKeys = null,
  duplicateSongKeys = null,
  collator = TRACK_COLLATOR,
} = {}) {
  const deletedSet = toKeySet(deletedSongKeys);
  const duplicateSet = toKeySet(duplicateSongKeys);
  const result = new Map();
  const seenPerPlaylist = new Map();

  for (const playlist of playlists || []) {
    if (playlist?.playlistKey) {
      result.set(playlist.playlistKey, []);
      seenPerPlaylist.set(playlist.playlistKey, new Set());
    }
  }

  const sourceSongs = songsByKey instanceof Map ? songsByKey.values() : (songs || []);
  for (const song of sourceSongs) {
    const songKey = song?.songKey || (song ? getSongKey(song) : '');
    if (!songKey) continue;
    if (deletedSet.has(songKey) || song.isDeleted) continue;
    if (duplicateSet.has(songKey) || song.isDuplicate) continue;

    for (const playlistKey of song.playlistKeys || []) {
      if (!playlistKey) continue;
      let list = result.get(playlistKey);
      let seen = seenPerPlaylist.get(playlistKey);
      if (!list) {
        list = [];
        seen = new Set();
        result.set(playlistKey, list);
        seenPerPlaylist.set(playlistKey, seen);
      }
      if (seen.has(songKey)) continue;
      seen.add(songKey);
      list.push(song);
    }
  }

  if (collator) {
    for (const list of result.values()) {
      if (list.length > 1) {
        list.sort((a, b) => collator.compare(a.track || '', b.track || ''));
      }
    }
  }

  return result;
}

/**
 * Resolves the visible song list for Library / Playlist / Universal Search:
 * - Inside a selected playlist: returns playlist songs filtered by `query`.
 * - Outside a playlist with an active `query`: searches across `browseSongs`
 *   (Drive-ready + library + catalogue songs) so Request tracks are discoverable.
 * - Outside a playlist with an empty `query`: returns `driveReadySongs`.
 */
export function resolveLibrarySearchSongs({
  searchQuery = '',
  selectedPlaylistKey = null,
  playlistSongs = [],
  driveReadySongs = [],
  browseSongs = [],
} = {}) {
  const trimmed = String(searchQuery || '').trim();
  if (selectedPlaylistKey) {
    return trimmed ? substringMatchSongs(trimmed, playlistSongs) : playlistSongs;
  }
  if (!trimmed) {
    return driveReadySongs;
  }
  const source = browseSongs.length ? browseSongs : driveReadySongs;
  const normalized = normalizeText(trimmed);
  const tokens = normalized.split(' ').filter(token => token.length >= 2);
  const isReady = song => Number(Boolean(song?.driveFileId));
  if (!tokens.length) return [...substringMatchSongs(trimmed, source)].sort((a, b) => isReady(b) - isReady(a));
  const telling = tokens.filter(token => !COMMON_WORDS.has(token));
  const words = telling.length ? telling : tokens;
  // At least half the words must match. Songs matching every word come first, and within that the ones ready to play.
  return rankedExploreSearch(trimmed, source)
    .map(song => ({ song, hits: countMatchingWords(song, words) }))
    .filter(({ hits }) => hits * 2 >= words.length)
    .sort((a, b) => Number(b.hits === words.length) - Number(a.hits === words.length) || isReady(b.song) - isReady(a.song))
    .map(({ song }) => song);
}

/**
 * Returns the upcoming queue items with their backing queue positions.
 * When `currentSong` is null (e.g. restored queue before selecting a track),
 * `queue[queueIndex]` is not playing yet and stays first in `Next Up` so Home
 * and the Queue drawer stay consistent.
 */
export function selectUpcomingQueueItems({ queue = [], queueIndex = 0, currentSong = null } = {}) {
  const safeQueue = Array.isArray(queue) ? queue : [];
  const safeIndex = Math.max(0, Number(queueIndex) || 0);
  const startIndex = currentSong ? safeIndex + 1 : safeIndex;
  if (startIndex >= safeQueue.length) return [];
  return safeQueue.slice(startIndex).map((song, idx) => ({
    song,
    position: startIndex + idx,
  }));
}

/**
 * Resolves the unique, visible playlist keys a song currently belongs to.
 */
export function resolveSongPlaylistKeys(song, visiblePlaylists = []) {
  const visibleKeySet = new Set((visiblePlaylists || []).map(item => item?.playlistKey).filter(Boolean));
  const rawKeys = Array.isArray(song?.playlistKeys) ? song.playlistKeys : [];
  return [...new Set(rawKeys.filter(key => key && visibleKeySet.has(key)))];
}

/**
 * Computes which playlists to add and remove given initial vs. newly selected keys.
 */
export function computePlaylistMembershipDiff({ initialKeys = [], selectedKeys = [] } = {}) {
  const initialSet = new Set((initialKeys || []).filter(Boolean));
  const selectedSet = new Set((selectedKeys || []).filter(Boolean));
  const toAddKeys = [...selectedSet].filter(key => !initialSet.has(key));
  const toRemoveKeys = [...initialSet].filter(key => !selectedSet.has(key));
  return { toAddKeys, toRemoveKeys };
}

/**
 * Derives form readiness and validation messaging for the Manage / Create Playlist picker.
 */
export function getPlaylistPickerState({
  hasSong = false,
  initialKeys = [],
  selectedKeys = [],
  newPlaylistName = '',
  existingPlaylists = [],
} = {}) {
  const trimmedName = String(newPlaylistName || '').trim();
  const newKey = trimmedName ? getPlaylistKey(trimmedName) : '';
  const conflictingPlaylist = newKey
    ? (existingPlaylists || []).find(item => {
        if (!item) return false;
        const itemKey = typeof item === 'string' ? getPlaylistKey(item) : (item.playlistKey || getPlaylistKey(item.name || ''));
        return itemKey === newKey;
      })
    : null;
  const conflictingName = conflictingPlaylist
    ? (typeof conflictingPlaylist === 'string' ? conflictingPlaylist : (conflictingPlaylist.name || trimmedName))
    : '';

  if (!hasSong) {
    if (conflictingName) {
      const hint = `A playlist named ${quoted(conflictingName)} already exists.`;
      return {
        toAddKeys: [],
        toRemoveKeys: [],
        trimmedName,
        conflictingName,
        canSave: false,
        hint,
        validationMessage: hint,
      };
    }
    const canSave = trimmedName.length > 0;
    return {
      toAddKeys: [],
      toRemoveKeys: [],
      trimmedName,
      conflictingName: '',
      canSave,
      hint: canSave ? '' : 'Enter a playlist name to create.',
      validationMessage: 'Enter a playlist name to create.',
    };
  }

  const { toAddKeys, toRemoveKeys } = computePlaylistMembershipDiff({ initialKeys, selectedKeys });
  if (conflictingName) {
    const hint = `A playlist named ${quoted(conflictingName)} already exists. Select it above instead.`;
    return {
      toAddKeys,
      toRemoveKeys,
      trimmedName,
      conflictingName,
      canSave: false,
      hint,
      validationMessage: hint,
    };
  }

  const hasAdditions = toAddKeys.length > 0 || trimmedName.length > 0;
  const hasRemovals = toRemoveKeys.length > 0;
  const canSave = hasAdditions || hasRemovals;
  const hint = canSave
    ? ''
    : (initialKeys?.length || 0) > 0
      ? 'Select a playlist, uncheck an existing one, or enter a new playlist name.'
      : 'Select at least one playlist or enter a new playlist name.';

  return {
    toAddKeys,
    toRemoveKeys,
    trimmedName,
    conflictingName: '',
    canSave,
    hint,
    validationMessage: hint || 'Select at least one playlist or enter a new playlist name.',
  };
}
