import { getSongKey } from '../songIdentity.js';
import { canonicalGemmaModel, GEMMA_MODEL_PREFERENCE } from './gemmaVectors.js';
import { dropShadowedSynthetic } from './playbackLogSync.js';
import { expandPlaybackSummaries } from './playbackRetention.js';

const POSITION_EVENT_TYPES = new Set([
  'playback-complete',
  'playback-short-ended',
  'playback-pause',
  'playback-stop',
  'user-skip',
  'user-prev',
  'playback-stream-error',
  'dj-transition',
]);

const TERMINAL_EVENT_TYPES = new Set([
  'playback-complete',
  'playback-short-ended',
  'user-skip',
  'user-prev',
  'playback-stream-error',
  'dj-transition',
]);

function toKeySet(keys) {
  if (!keys) return new Set();
  if (keys instanceof Set) return keys;
  const set = new Set();
  for (const key of keys) {
    if (key) set.add(key);
  }
  return set;
}

function resolveSongKey(song) {
  if (!song || typeof song !== 'object') return '';
  return song.songKey || getSongKey(song);
}

function isFiniteVector(vector) {
  if (!vector || typeof vector.length !== 'number' || vector.length === 0) return false;
  if (!Array.isArray(vector) && !ArrayBuffer.isView(vector)) return false;
  for (let i = 0; i < vector.length; i += 1) {
    if (typeof vector[i] !== 'number' || !Number.isFinite(vector[i])) return false;
  }
  return true;
}

/**
 * Deduplicates library songs by `songKey` while excluding deleted and duplicate tracks.
 */
export function dedupeValidLibrarySongs(songs = [], { deletedSongKeys = null, duplicateSongKeys = null } = {}) {
  const deletedSet = toKeySet(deletedSongKeys);
  const duplicateSet = toKeySet(duplicateSongKeys);
  const byKey = new Map();

  for (const song of songs || []) {
    const key = resolveSongKey(song);
    if (!key) continue;
    if (deletedSet.has(key) || song.isDeleted) continue;
    if (duplicateSet.has(key) || song.isDuplicate) continue;
    const prev = byKey.get(key);
    if (!prev || (!prev.driveFileId && song.driveFileId)) {
      byKey.set(key, song.songKey ? song : { ...song, songKey: key });
    }
  }
  return [...byKey.values()];
}

/**
 * Deduplicates Drive-ready playable songs by `songKey`, requiring `driveFileId`
 * and excluding deleted and duplicate entries.
 */
export function dedupeReadySongs(
  songs = [],
  {
    allSongsByKey = null,
    jobBySongKey = null,
    deletedSongKeys = null,
    duplicateSongKeys = null,
    mergeJob = null,
    normalizeSong = null,
    collator = null,
  } = {},
) {
  const deletedSet = toKeySet(deletedSongKeys);
  const duplicateSet = toKeySet(duplicateSongKeys);
  const byKey = new Map();

  for (const rawSong of songs || []) {
    if (!rawSong?.driveFileId) continue;
    const normalized = normalizeSong ? normalizeSong(rawSong) : rawSong;
    const key = resolveSongKey(normalized);
    if (!key) continue;
    if (deletedSet.has(key) || normalized.isDeleted) continue;
    if (duplicateSet.has(key) || normalized.isDuplicate) continue;
    if (byKey.has(key)) continue;

    const local = allSongsByKey?.get?.(key);
    if (local && (local.isDeleted || local.isDuplicate)) continue;
    const combined = local
      ? {
          ...normalized,
          ...local,
          songKey: key,
          driveFileId: rawSong.driveFileId || local.driveFileId || null,
        }
      : (normalized.songKey ? normalized : { ...normalized, songKey: key });
    const finalSong = mergeJob && jobBySongKey ? mergeJob(combined, jobBySongKey) : combined;
    if (finalSong.driveFileId && !finalSong.isDeleted && !finalSong.isDuplicate) {
      byKey.set(key, finalSong);
    }
  }

  const list = [...byKey.values()];
  if (collator) {
    list.sort((a, b) => collator.compare(a.track || '', b.track || ''));
  }
  return list;
}

/**
 * Deduplicates duplicate-marked songs by `songKey` and excludes deleted tracks.
 */
export function dedupeDuplicateSongs(songs = [], { deletedSongKeys = null } = {}) {
  const deletedSet = toKeySet(deletedSongKeys);
  const byKey = new Map();

  for (const song of songs || []) {
    const key = resolveSongKey(song);
    if (!key) continue;
    if (deletedSet.has(key) || song.isDeleted) continue;
    if (!byKey.has(key)) {
      byKey.set(key, song.songKey ? song : { ...song, songKey: key });
    }
  }
  return [...byKey.values()];
}

/**
 * Determines the active sound-match audio space represented in `gemmaVectors`
 * (preferring the dominant space among `readyDeduped`, or across all vector rows).
 */
export function resolveActiveAudioSpace(
  gemmaVectors = null,
  readyDeduped = [],
  { activeVectorModel = '', activePackRevision = '' } = {},
) {
  if (!(gemmaVectors instanceof Map) || gemmaVectors.size === 0) return null;

  const requestedModel = activeVectorModel ? canonicalGemmaModel(activeVectorModel) : '';
  const groups = new Map();

  const considerRow = row => {
    if (!row || !isFiniteVector(row.vector)) return;
    const model = canonicalGemmaModel(row.embeddingModel || '');
    const dimensions = Number(row.dimensions || row.vector.length) || 0;
    const packRevision = String(row.packRevision || '');
    if (requestedModel && model && model !== requestedModel) return;
    if (activePackRevision && packRevision !== activePackRevision) return;
    const id = `${model}|${dimensions}|${packRevision}`;
    const entry = groups.get(id) || { model, dimensions, packRevision, count: 0 };
    entry.count += 1;
    groups.set(id, entry);
  };

  for (const song of readyDeduped) {
    const row = gemmaVectors.get(song.songKey);
    if (row) considerRow(row);
  }
  if (groups.size === 0) {
    for (const row of gemmaVectors.values()) {
      considerRow(row);
    }
  }
  if (groups.size === 0) return null;

  const preferenceIndex = model => {
    const idx = GEMMA_MODEL_PREFERENCE.indexOf(model);
    return idx === -1 ? GEMMA_MODEL_PREFERENCE.length : idx;
  };

  const [best] = [...groups.values()].sort(
    (a, b) => b.count - a.count || preferenceIndex(a.model) - preferenceIndex(b.model),
  );
  return best ? { model: best.model, dimensions: best.dimensions, packRevision: best.packRevision } : null;
}

/**
 * Computes the canonical `libraryStats` object shared across shell, Home, Ready,
 * Duplicates, Galaxy, and Taste Profile.
 */
export function computeLibraryStats({
  librarySongs = [],
  readySongs = [],
  duplicateSongs = [],
  gemmaVectors = null,
  deletedSongKeys = null,
  duplicateSongKeys = null,
  activeVectorModel = '',
  activePackRevision = '',
} = {}) {
  const libraryDeduped = dedupeValidLibrarySongs(librarySongs, { deletedSongKeys, duplicateSongKeys });
  const readyDeduped = dedupeReadySongs(readySongs, { deletedSongKeys, duplicateSongKeys });
  const duplicatesDeduped = dedupeDuplicateSongs(duplicateSongs, { deletedSongKeys });
  const activeSpace = resolveActiveAudioSpace(gemmaVectors, readyDeduped, {
    activeVectorModel,
    activePackRevision,
  });

  let analysed = 0;
  if (activeSpace && gemmaVectors instanceof Map) {
    for (const song of readyDeduped) {
      const row = gemmaVectors.get(song.songKey);
      if (!row || !isFiniteVector(row.vector)) continue;
      const model = canonicalGemmaModel(row.embeddingModel || '');
      const dimensions = Number(row.dimensions || row.vector.length) || 0;
      const packRevision = String(row.packRevision || '');
      if (activeSpace.model && model && model !== activeSpace.model) continue;
      if (activeSpace.dimensions && dimensions !== activeSpace.dimensions) continue;
      if (activeSpace.packRevision && packRevision !== activeSpace.packRevision) continue;
      analysed += 1;
    }
  }

  return {
    library: libraryDeduped.length,
    ready: readyDeduped.length,
    duplicates: duplicatesDeduped.length,
    analysed,
  };
}

/**
 * Tells which play an event belongs to, for events given in order of time. The same song can sound on two devices at
 * once, so a play is one song in one session. A play paused for long goes on in a new session, with its seconds.
 */
export function playFinder() {
  const songs = new Map(); // the open plays of each song, by session
  return (event, row) => {
    const instance = event.playbackInstanceId || event.playInstanceId;
    if (instance) return `instance:${instance}`;
    const song = event.songKey || event.track;
    if (!song) return `row:${row}`;
    const type = String(event.eventType || '');
    const own = `song:${event.sessionId || event.playSessionId || ''}:${song}`;
    if (!songs.has(song)) songs.set(song, new Map());
    const open = songs.get(song);
    const heard = Number(event.heardSeconds ?? event.positionSeconds) || 0;
    if (type === 'playback-start') {
      open.delete(own); // so that the newest is last
      open.set(own, { key: own, heard: 0, paused: false });
      return own;
    }
    let play = open.get(own);
    if (!play && type !== 'playback-replay') {
      play = [...open.values()].findLast(item => item.paused && item.heard <= heard) || { key: own, heard: 0 };
      open.set(own, play);
    }
    if (!play) return own;
    play.heard = Math.max(play.heard, heard);
    play.paused = type === 'playback-pause' || (play.paused && type !== 'playback-resume');
    if (TERMINAL_EVENT_TYPES.has(type)) for (const [name, item] of open) if (item === play) open.delete(name);
    return play.key;
  };
}

/**
 * Computes deduplicated listened seconds from playback events so intermediate
 * pause/stop events within a single play segment are not added on top of the
 * final completion or skip.
 */
export function computeListenedSeconds(events = [], songByKey = new Map(), options = {}) {
  const rawEvents = Array.isArray(events) ? events : [];
  const combined = options?.playbackSummaries
    ? [...expandPlaybackSummaries(options.playbackSummaries), ...rawEvents]
    : rawEvents;
  const deduped = dropShadowedSynthetic(combined);
  if (deduped.length === 0) {
    return { totalSeconds: 0, byArtist: {} };
  }

  const ordered = deduped
    .map((event, index) => ({
      event,
      index,
      ts: Date.parse(event.createdAt || '') || 0,
    }))
    .sort((a, b) => a.ts - b.ts || a.index - b.index)
    .map(item => item.event);

  let totalSeconds = 0;
  const byArtist = {};
  const activeSegments = new Map();

  const flushSegment = key => {
    const seg = activeSegments.get(key);
    if (!seg) return;
    activeSegments.delete(key);
    if (seg.heardSeconds > 0) {
      totalSeconds += seg.heardSeconds;
      byArtist[seg.artist] = (byArtist[seg.artist] || 0) + seg.heardSeconds;
    }
  };

  const playOf = playFinder();
  for (const [row, event] of ordered.entries()) {
    const key = playOf(event, row);
    const eventType = String(event.eventType || '');
    const artist = event.artist || songByKey.get(event.songKey)?.artist || 'Unknown';

    if (eventType === 'playback-start' || eventType === 'playback-replay') {
      flushSegment(key);
      activeSegments.set(key, { heardSeconds: 0, artist });
      continue;
    }

    if (!POSITION_EVENT_TYPES.has(eventType)) continue;
    const heard = Math.max(0, Number(event.heardSeconds ?? event.positionSeconds) || 0);
    const existing = activeSegments.get(key) || { heardSeconds: 0, artist };
    existing.heardSeconds = Math.max(existing.heardSeconds, heard);
    if (artist !== 'Unknown') existing.artist = artist;
    activeSegments.set(key, existing);

    if (TERMINAL_EVENT_TYPES.has(eventType)) {
      flushSegment(key);
    }
  }

  for (const key of [...activeSegments.keys()]) {
    flushSegment(key);
  }

  return { totalSeconds, byArtist };
}
