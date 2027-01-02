import { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import Dexie from 'dexie';
import { asSongRecord, getPlaylistKey, getSongKey } from './songIdentity.js';
import { parseDurationSeconds } from './services/downloadPolicy.js';
import { sanitizeRhythm } from './services/djBeatMath.js';
import { activeDeletedPlaylistKeys, buildDrivePlaylistSnapshot, mergePlaylists } from './services/playlistSyncPolicy.js';
import { formatStorageError, runWithQuotaGuard } from './services/storageQuota.js';
import { createNewestPlaybackEventsReader, getPlaybackSummaries, schedulePlaybackRetention } from './services/playbackRetention.js';
import { useSteadySongs } from './hooks/useSteadySongs.js';
import { forAccount, setOwnerStore } from './services/accountStore.js';

export const db = new Dexie(forAccount('SisicMusicDB'));
const OWNED = ['songs', 'playlists', 'playbackEvents', 'syncOutbox'];
setOwnerStore(decide => db.transaction('rw', db.metadata, ...OWNED.map(name => db.table(name)), async () => {
  const owner = (await db.metadata.get('owner'))?.value || '';
  const counts = await Promise.all(OWNED.map(name => db.table(name).count()));
  const next = decide(owner, counts.every(count => !count));
  if (next !== owner) await db.metadata.put({ key: 'owner', value: next });
  return next;
}));

const LEGACY_AUDIO_FIELDS = new Set([
  'blob',
  'isDownloaded',
  'isCached',
  'hasBlob',
  'cacheSizeBytes',
  'cachedAt',
  'audioData',
  'audioMimeType',
  'imageData',
  'imageMimeType',
]);

db.version(2).stores({
  songs: '++id, track, artist, album, driveFileId, isDownloaded, playlistName, playCount',
  metadata: 'key',
});

db.version(3).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, isDownloaded, isCached, playCount, lastPlayedAt, cachedAt',
  playlists: '&playlistKey, name, source',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  metadata: 'key',
}).upgrade(async tx => {
  const songsTable = tx.table('songs');
  const playlistsTable = tx.table('playlists');
  const playlistSongsTable = tx.table('playlistSongs');
  const bySongKey = new Map();
  const playlistLinks = new Map();

  await songsTable.toCollection().each(old => {
    // Read one legacy record at a time and never retain its binary payload in
    // the migration maps. Version 4 drops the payload instead of migrating it.
    const metadataOnly = Object.fromEntries(
      Object.entries(old).filter(([key]) => !LEGACY_AUDIO_FIELDS.has(key)),
    );
    const base = asSongRecord(metadataOnly);
    const previous = bySongKey.get(base.songKey);
    const candidate = {
      track: base.track,
      artist: base.artist,
      album: base.album || previous?.album || '',
      songKey: base.songKey,
      driveFileId: base.driveFileId || previous?.driveFileId || null,
      playCount: Math.max(base.playCount || 0, previous?.playCount || 0),
      lastPlayedAt: base.lastPlayedAt || previous?.lastPlayedAt || null,
      dateAdded: base.dateAdded || previous?.dateAdded || Date.now(),
    };
    bySongKey.set(base.songKey, candidate);

    const playlistName = old.playlistName || 'Saved Tracks';
    const playlistKey = getPlaylistKey(playlistName);
    playlistLinks.set(`${playlistKey}|||${base.songKey}`, {
      playlistKey,
      songKey: base.songKey,
      playlistName,
      addedAt: old.dateAdded || Date.now(),
    });
  });

  await songsTable.clear();
  if (bySongKey.size > 0) await songsTable.bulkAdd([...bySongKey.values()]);

  const playlists = new Map();
  for (const link of playlistLinks.values()) {
    playlists.set(link.playlistKey, {
      playlistKey: link.playlistKey,
      name: link.playlistName,
      source: 'spotify',
    });
  }
  if (playlists.size > 0) await playlistsTable.bulkPut([...playlists.values()]);
  if (playlistLinks.size > 0) await playlistSongsTable.bulkPut([...playlistLinks.values()]);
  await tx.table('metadata').put({ key: 'schemaVersion', value: 3 });
});

db.version(4).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, isDownloaded, isCached, playCount, lastPlayedAt, cachedAt',
  playlists: '&playlistKey, name, source',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  songAudio: '&songKey, cachedAt, cacheSizeBytes, explicit',
  metadata: 'key',
}).upgrade(async tx => {
  const songsTable = tx.table('songs');
  const audioTable = tx.table('songAudio');
  // Do not deserialize or copy legacy media. This migration intentionally
  // drops old browser audio instead of moving it into another binary store.
  await songsTable.toCollection().modify(song => {
    LEGACY_AUDIO_FIELDS.forEach(field => delete song[field]);
  });
  await audioTable.clear();
  await tx.table('metadata').put({ key: 'schemaVersion', value: 4 });
});

db.version(5).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, isDownloaded, isCached, playCount, lastPlayedAt, cachedAt',
  playlists: '&playlistKey, name, source, updatedAt',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  songAudio: '&songKey, cachedAt, cacheSizeBytes, explicit',
  metadata: 'key',
}).upgrade(async tx => {
  await tx.table('metadata').put({ key: 'schemaVersion', value: 5 });
});

db.version(6).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, isDownloaded, isCached, playCount, lastPlayedAt, cachedAt, fileIdentity, importStatus, syncStatus, embeddingStatus',
  playlists: '&playlistKey, name, source, updatedAt',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  songAudio: '&songKey, cachedAt, cacheSizeBytes, explicit',
  importJobs: '&jobId, songKey, status, updatedAt, createdAt, fileIdentity',
  embeddingJobs: '&jobId, songKey, status, updatedAt, createdAt',
  syncOutbox: '&opId, entityType, status, updatedAt, createdAt',
  metadata: 'key',
}).upgrade(async tx => {
  await tx.table('metadata').put({ key: 'schemaVersion', value: 6 });
});

db.version(7).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, isDownloaded, isCached, playCount, lastPlayedAt, cachedAt, fileIdentity, importStatus, syncStatus, embeddingStatus',
  playlists: '&playlistKey, name, source, updatedAt',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  songAudio: '&songKey, cachedAt, cacheSizeBytes, explicit',
  importJobs: '&jobId, songKey, status, updatedAt, createdAt, fileIdentity',
  embeddingJobs: '&jobId, songKey, status, updatedAt, createdAt',
  syncOutbox: '&opId, entityType, status, updatedAt, createdAt',
  playbackEvents: '&eventId, songKey, eventType, createdAt',
  metadata: 'key',
}).upgrade(async tx => {
  await tx.table('metadata').put({ key: 'schemaVersion', value: 7 });
});

db.version(8).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, isDownloaded, isCached, playCount, lastPlayedAt, cachedAt, fileIdentity, importStatus, syncStatus, embeddingStatus, coverArtUrl',
  playlists: '&playlistKey, name, source, updatedAt',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  songAudio: '&songKey, cachedAt, cacheSizeBytes, explicit',
  songArt: '&songKey, coverArtUrl, cachedAt',
  songEmbeddings: '&songKey, updatedAt',
  importJobs: '&jobId, songKey, status, updatedAt, createdAt, fileIdentity',
  embeddingJobs: '&jobId, songKey, status, updatedAt, createdAt',
  syncOutbox: '&opId, entityType, status, updatedAt, createdAt',
  playbackEvents: '&eventId, songKey, eventType, createdAt',
  metadata: 'key',
}).upgrade(async tx => {
  await tx.table('metadata').put({ key: 'schemaVersion', value: 8 });
});

// Remove persisted media bytes from existing installations before dropping the
// old stores in version 10. Library metadata, playlists, jobs, and embeddings
// remain intact.
db.version(9).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, isDownloaded, isCached, playCount, lastPlayedAt, cachedAt, fileIdentity, importStatus, syncStatus, embeddingStatus, coverArtUrl',
  playlists: '&playlistKey, name, source, updatedAt',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  songAudio: '&songKey, cachedAt, cacheSizeBytes, explicit',
  songArt: '&songKey, coverArtUrl, cachedAt',
  songEmbeddings: '&songKey, updatedAt',
  importJobs: '&jobId, songKey, status, updatedAt, createdAt, fileIdentity',
  embeddingJobs: '&jobId, songKey, status, updatedAt, createdAt',
  syncOutbox: '&opId, entityType, status, updatedAt, createdAt',
  playbackEvents: '&eventId, songKey, eventType, createdAt',
  metadata: 'key',
}).upgrade(async tx => {
  const songs = tx.table('songs');
  await songs.toCollection().modify(song => {
    LEGACY_AUDIO_FIELDS.forEach(field => delete song[field]);
  });
  await tx.table('songAudio').clear();
  await tx.table('songArt').clear();
  await tx.table('metadata').put({ key: 'schemaVersion', value: 9 });
});

db.version(10).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, playCount, lastPlayedAt, fileIdentity, importStatus, syncStatus, embeddingStatus, coverArtUrl',
  playlists: '&playlistKey, name, source, updatedAt',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  songEmbeddings: '&songKey, updatedAt',
  importJobs: '&jobId, songKey, status, updatedAt, createdAt, fileIdentity',
  embeddingJobs: '&jobId, songKey, status, updatedAt, createdAt',
  syncOutbox: '&opId, entityType, status, updatedAt, createdAt',
  playbackEvents: '&eventId, songKey, eventType, createdAt',
  metadata: 'key',
}).upgrade(async tx => {
  await tx.table('metadata').put({ key: 'schemaVersion', value: 10 });
});

// DJ metadata lives with the song record so it is available offline. Scores
// are derived and cached separately because a score is invalidated whenever
// either track's analysis changes.
db.version(11).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, playCount, lastPlayedAt, fileIdentity, importStatus, syncStatus, embeddingStatus, coverArtUrl, bpm, musicalKey, djMetadataVersion',
  playlists: '&playlistKey, name, source, updatedAt',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  songEmbeddings: '&songKey, updatedAt',
  importJobs: '&jobId, songKey, status, updatedAt, createdAt, fileIdentity',
  embeddingJobs: '&jobId, songKey, status, updatedAt, createdAt',
  syncOutbox: '&opId, entityType, status, updatedAt, createdAt',
  playbackEvents: '&eventId, songKey, eventType, createdAt',
  djTransitionScores: '&cacheKey, sourceSongKey, candidateSongKey, updatedAt',
  metadata: 'key',
}).upgrade(async tx => {
  await tx.table('metadata').put({ key: 'schemaVersion', value: 11 });
});

db.version(12).stores({
  songs: '++id, &songKey, track, artist, album, driveFileId, playCount, lastPlayedAt, fileIdentity, importStatus, syncStatus, embeddingStatus, coverArtUrl, bpm, musicalKey, djMetadataVersion',
  playlists: '&playlistKey, name, source, updatedAt',
  playlistSongs: '[playlistKey+songKey], playlistKey, songKey',
  downloadJobs: '&jobId, songKey, status, updatedAt, createdAt',
  songEmbeddings: '&songKey, updatedAt',
  songVectors: '&[songKey+embeddingModel], songKey, embeddingModel, fileHash, updatedAt',
  importJobs: '&jobId, songKey, status, updatedAt, createdAt, fileIdentity',
  embeddingJobs: '&jobId, songKey, status, updatedAt, createdAt',
  syncOutbox: '&opId, entityType, status, updatedAt, createdAt',
  playbackEvents: '&eventId, songKey, eventType, createdAt',
  djTransitionScores: '&cacheKey, sourceSongKey, candidateSongKey, updatedAt',
  metadata: 'key',
}).upgrade(async tx => {
  await tx.table('metadata').put({ key: 'schemaVersion', value: 12 });
});

db.version(13).stores({ playbackSummaries: '[day+songKey], day' });

function errorMessage(error) {
  return formatStorageError(error, 'Unknown IndexedDB error.');
}

function completedAudioFileId(job = {}) {
  const fileId = String(job.uploadedFileId || '');
  if (!fileId || fileId.startsWith('queue:') || fileId === String(job.jobFileId || '')) return '';
  return fileId;
}

function normalizeSongInput(input = {}) {
  const song = asSongRecord(input);
  const durationSeconds = parseDurationSeconds(song.durationSeconds ?? song.duration)
    || parseDurationSeconds(Number(song.durationMs || 0) / 1000);
  const bounded = (value, minimum, maximum) => value != null && value !== '' && Number.isFinite(Number(value)) && Number(value) >= minimum && Number(value) <= maximum ? Number(value) : null;
  return {
    songKey: song.songKey,
    track: song.track,
    artist: song.artist,
    album: song.album || '',
    description: song.description || '',
    lyrics: song.lyrics || '',
    genre: song.genre || '',
    releaseDate: song.releaseDate || '',
    dateCreated: song.dateCreated || '',
    coverArtUrl: song.coverArtUrl || '',
    ...(song.videoUrl ? { videoUrl: song.videoUrl } : {}), // the exact YouTube video he picked, for its download request
    metadataStatus: song.metadataStatus || '',
    metadataSource: song.metadataSource || '',
    driveFileId: song.driveFileId || null,
    playCount: song.playCount || 0,
    lastPlayedAt: song.lastPlayedAt || null,
    dateAdded: song.dateAdded || Date.now(),
    durationSeconds,
    format: song.format || '',
    fileIdentity: song.fileIdentity || '',
    localFileName: song.localFileName || '',
    sourceType: song.sourceType || '',
    driveImportJobId: song.driveImportJobId || '',
    importStatus: song.importStatus || '',
    syncStatus: song.syncStatus || '',
    embeddingStatus: song.embeddingStatus || '',
    bpm: bounded(song.bpm, 40, 240),
    musicalKey: String(song.musicalKey || '').trim().slice(0, 16),
    keyConfidence: bounded(song.keyConfidence, 0, 1),
    energy: bounded(song.energy, 0, 1),
    djAudioWindows: Array.isArray(song.djAudioWindows) ? song.djAudioWindows.slice(0, 120).filter(item => item && bounded(item.startSeconds, 0, 600) != null && bounded(item.energy, 0, 1) != null)
      .map(item => ({ startSeconds: Number(item.startSeconds), energy: Number(item.energy) })) : [],
    djRhythm: sanitizeRhythm(song.djRhythm),
    loudnessLufs: bounded(song.loudnessLufs, -80, 0),
    djMetadataVersion: Math.max(0, Math.floor(Number(song.djMetadataVersion) || 0)),
    djMetadataUpdatedAt: String(song.djMetadataUpdatedAt || ''),
    djAnalysisStatus: String(song.djAnalysisStatus || ''),
  };
}

function bestSongMerge(previous, incoming) {
  if (!previous) return incoming;
  const analysisFields = ['bpm', 'musicalKey', 'keyConfidence', 'energy', 'loudnessLufs', 'djAudioWindows', 'djRhythm', 'djMetadataVersion', 'djMetadataUpdatedAt', 'djAnalysisStatus'];
  const incomingAnalysisTime = Date.parse(incoming.djMetadataUpdatedAt) || 0;
  const previousAnalysisTime = Date.parse(previous.djMetadataUpdatedAt) || 0;
  const authoritativeAnalysis = incoming.djAnalysisStatus === 'ready' && incomingAnalysisTime >= previousAnalysisTime
    ? incoming : previousAnalysisTime > incomingAnalysisTime ? previous : null;
  const previousWithoutLegacyAudio = Object.fromEntries(
    Object.entries(previous).filter(([key]) => !LEGACY_AUDIO_FIELDS.has(key)),
  );
  return {
    ...previousWithoutLegacyAudio,
    track: incoming.track || previous.track,
    artist: incoming.artist || previous.artist,
    album: incoming.album || previous.album || '',
    description: incoming.description || previous.description || '',
    lyrics: incoming.lyrics || previous.lyrics || '',
    genre: incoming.genre || previous.genre || '',
    releaseDate: incoming.releaseDate || previous.releaseDate || '',
    dateCreated: incoming.dateCreated || previous.dateCreated || '',
    coverArtUrl: incoming.coverArtUrl || previous.coverArtUrl || '',
    metadataStatus: incoming.metadataStatus || previous.metadataStatus || '',
    metadataSource: incoming.metadataSource || previous.metadataSource || '',
    driveFileId: incoming.driveFileId || previous.driveFileId || null,
    playCount: Math.max(previous.playCount || 0, incoming.playCount || 0),
    lastPlayedAt: previous.lastPlayedAt || incoming.lastPlayedAt || null,
    dateAdded: previous.dateAdded || incoming.dateAdded || Date.now(),
    durationSeconds: previous.durationSeconds || incoming.durationSeconds || null,
    format: previous.format || incoming.format || '',
    fileIdentity: previous.fileIdentity || incoming.fileIdentity || '',
    localFileName: previous.localFileName || incoming.localFileName || '',
    sourceType: previous.sourceType || incoming.sourceType || '',
    driveImportJobId: incoming.driveImportJobId || previous.driveImportJobId || '',
    importStatus: incoming.importStatus || previous.importStatus || '',
    syncStatus: incoming.syncStatus || previous.syncStatus || '',
    embeddingStatus: incoming.embeddingStatus || previous.embeddingStatus || '',
    bpm: incoming.bpm ?? previous.bpm ?? null,
    musicalKey: incoming.musicalKey || previous.musicalKey || '',
    keyConfidence: incoming.keyConfidence ?? previous.keyConfidence ?? null,
    energy: incoming.energy ?? previous.energy ?? null,
    djAudioWindows: incoming.djAudioWindows?.length ? incoming.djAudioWindows : previous.djAudioWindows || [],
    djRhythm: incoming.djRhythm || previous.djRhythm || null,
    loudnessLufs: incoming.loudnessLufs ?? previous.loudnessLufs ?? null,
    djMetadataVersion: incoming.djMetadataVersion || previous.djMetadataVersion || 0,
    djMetadataUpdatedAt: incoming.djMetadataUpdatedAt || previous.djMetadataUpdatedAt || '',
    djAnalysisStatus: incoming.djAnalysisStatus || previous.djAnalysisStatus || '',
    // A newer analysis can intentionally clear an uncertain key/BPM; an older
    // index must never restore measurements from a replaced recording.
    ...(authoritativeAnalysis ? Object.fromEntries(analysisFields.map(field => [field, authoritativeAnalysis[field]])) : {}),
  };
}

function withoutLegacyAudioState(song) {
  const copy = { ...song };
  LEGACY_AUDIO_FIELDS.forEach(field => delete copy[field]);
  return copy;
}

async function putPlaylistMembership(tables, playlistName, songKey, source = 'spotify') {
  if (!playlistName) return false;
  const playlistKey = getPlaylistKey(playlistName);
  // An imported playlist stays one when a song is added here: it tells the account's other devices that the export is in.
  const before = (await tables.playlists.get(playlistKey))?.source;
  await tables.playlists.put({ playlistKey, name: playlistName, source: String(before).startsWith('spotify') ? before : source, updatedAt: new Date().toISOString() });
  await tables.playlistSongs.put({
    playlistKey,
    songKey,
    playlistName,
    addedAt: Date.now(),
  });
  return true;
}

async function clearPlaylistDeleteTombstones(tables, playlistKey) {
  if (!playlistKey || !tables?.syncOutbox) return;
  const tombstones = await tables.syncOutbox
    .where('entityType')
    .equals('playlist-delete')
    .filter(op => op.entityKey === playlistKey)
    .toArray();
  for (const op of tombstones) {
    await tables.syncOutbox.delete(op.opId);
  }
}

export async function requestPersistentStorage() {
  if (navigator.storage?.persist) {
    const granted = await navigator.storage.persist();
    console.log(`Persistent storage ${granted ? 'granted' : 'denied'}`);
    return granted;
  }
  return false;
}

export async function upsertSongToDb(input, playlistName = '') {
  const incoming = normalizeSongInput(input);
  const result = await runWithQuotaGuard(() => db.transaction('rw', db.songs, db.playlists, db.playlistSongs, db.syncOutbox, async () => {
    const previous = await db.songs.where('songKey').equals(incoming.songKey).first();
    const merged = bestSongMerge(previous, incoming);
    if (previous) {
      await db.songs.update(previous.id, merged);
    } else {
      await db.songs.add(merged);
    }
    if (playlistName) {
      await clearPlaylistDeleteTombstones(db, getPlaylistKey(playlistName));
      await putPlaylistMembership(db, playlistName, incoming.songKey, input.source || 'spotify');
      await playlistsChanged();
    }
    return await db.songs.where('songKey').equals(incoming.songKey).first();
  }));
  if (input.vector && Array.isArray(input.vector) && db.songEmbeddings) {
    await saveSongEmbedding(incoming.songKey, input);
  }
  return result;
}

function jobTimestamp() {
  return new Date().toISOString();
}

export async function findSongByFileIdentity(fileIdentity) {
  if (!fileIdentity) return null;
  return await db.songs.where('fileIdentity').equals(fileIdentity).first();
}

export async function createImportJob(input = {}) {
  const now = jobTimestamp();
  const job = {
    schemaVersion: 1,
    jobId: input.jobId || crypto.randomUUID(),
    songKey: input.songKey || '',
    fileIdentity: input.fileIdentity || '',
    fileName: input.fileName || '',
    status: input.status || 'waiting',
    progress: Number(input.progress || 0),
    message: input.message || '',
    error: input.error || '',
    createdAt: input.createdAt || now,
    updatedAt: now,
  };
  await db.importJobs.put(job);
  return job;
}

export async function updateImportJob(jobId, updates = {}) {
  const existing = await db.importJobs.get(jobId);
  if (!existing) return null;
  const next = { ...existing, ...updates, updatedAt: jobTimestamp() };
  await db.importJobs.put(next);
  return next;
}

export async function enqueueEmbeddingJob(songInput) {
  const song = asSongRecord(songInput);
  const existing = await db.embeddingJobs.where('songKey').equals(song.songKey).toArray();
  const active = existing.find(job => ['queued', 'processing', 'done'].includes(job.status));
  if (active) return active;
  const now = jobTimestamp();
  const job = {
    schemaVersion: 1,
    jobId: crypto.randomUUID(),
    songKey: song.songKey,
    status: 'queued',
    attempts: 0,
    progress: 0,
    provider: '',
    error: '',
    createdAt: now,
    updatedAt: now,
  };
  await db.transaction('rw', db.embeddingJobs, db.songs, async () => {
    await db.embeddingJobs.put(job);
    const stored = await db.songs.where('songKey').equals(song.songKey).first();
    if (stored) await db.songs.update(stored.id, { embeddingStatus: 'queued' });
  });
  return job;
}

export async function enqueueSyncOutbox(input = {}) {
  const entityKey = input.entityKey || input.songKey || '';
  if (!entityKey) return null;
  return db.transaction('rw', db.syncOutbox, async () => {
    const existing = await db.syncOutbox
      .where('entityType').equals(input.entityType || 'song')
      .filter(item => item.entityKey === entityKey && item.status === 'queued')
      .first();
    if (existing) {
      const updated = { ...existing, payload: { ...existing.payload, ...input.payload, ...(input.entityType === 'song-metadata' ? { updates: { ...existing.payload?.updates, ...input.payload?.updates } } : {}) }, updatedAt: jobTimestamp() };
      await db.syncOutbox.put(updated);
      return updated;
    }
    const now = jobTimestamp();
    const operation = {
      schemaVersion: 1,
      opId: crypto.randomUUID(),
      entityType: input.entityType || 'song',
      entityKey,
      payload: input.payload || {},
      status: input.status || 'queued',
      attempts: 0,
      error: input.error || '',
      nextAttemptAt: input.nextAttemptAt || '',
      createdAt: now,
      updatedAt: now,
    };
    await db.syncOutbox.put(operation);
    return operation;
  });
}

export async function claimSyncOutbox(opId, now = Date.now()) {
  return db.transaction('rw', db.syncOutbox, async () => {
    const operation = await db.syncOutbox.get(opId);
    if (!operation || !['queued', 'processing'].includes(operation.status)) return null;
    if (operation.status === 'processing' && Number(operation.leaseUntil) > now) return null;
    const busy = await db.syncOutbox.where('entityType').equals(operation.entityType)
      .filter(item => item.opId !== opId && item.entityKey === operation.entityKey && item.status === 'processing' && Number(item.leaseUntil) > now).first();
    if (busy) return null;
    const claimed = { ...operation, status: 'processing', claimId: crypto.randomUUID(), leaseUntil: now + 120000, updatedAt: jobTimestamp() };
    await db.syncOutbox.put(claimed);
    return claimed;
  });
}

export async function updateSyncOutbox(opId, updates = {}, claimId = null) {
  return db.transaction('rw', db.syncOutbox, async () => {
    const existing = await db.syncOutbox.get(opId);
    if (!existing || (claimId && existing.claimId !== claimId)) return null;
    const next = { ...existing, ...updates, updatedAt: jobTimestamp() };
    // Only what still has to be sent is kept; the change itself is in its own table.
    if (next.status === 'done') await db.syncOutbox.delete(opId);
    else await db.syncOutbox.put(next);
    return next;
  });
}

/** Rows that earlier versions kept after sending them. */
export const forgetSentOutbox = () => db.syncOutbox.where('status').equals('done').delete();

export async function updateSongPipelineStatus(songKey, updates = {}) {
  const song = await db.songs.where('songKey').equals(songKey).first();
  if (!song) return null;
  await db.songs.update(song.id, updates);
  return await db.songs.get(song.id);
}

export async function updateSongMetadataInDb(songKey, updates = {}) {
  const song = await db.songs.where('songKey').equals(songKey).first();
  if (!song) return null;
  const allowedFields = ['artist', 'track', 'album', 'description', 'lyrics', 'genre', 'releaseDate', 'coverArtUrl', 'metadataStatus', 'metadataSource', 'syncStatus'];
  const patch = Object.fromEntries(
    allowedFields
      .filter(field => Object.prototype.hasOwnProperty.call(updates, field))
      .map(field => [field, String(updates[field] || '').trim()]),
  );
  patch.metadataUpdatedAt = new Date().toISOString();
  await db.songs.update(song.id, patch);
  return await db.songs.get(song.id);
}

function songNeedsDbUpdate(previous, merged) {
  if (!previous) return true;
  for (const field of LEGACY_AUDIO_FIELDS) {
    if (field in previous) return true;
  }
  for (const [key, nextVal] of Object.entries(merged)) {
    const prevVal = previous[key];
    if (prevVal === nextVal) continue;
    if (prevVal == null && nextVal == null) continue;
    if ((prevVal == null || prevVal === '') && (nextVal == null || nextVal === '')) continue;
    if (Array.isArray(nextVal) && nextVal.length === 0 && (prevVal == null || (Array.isArray(prevVal) && prevVal.length === 0))) continue;
    if ((key === 'playCount' || key === 'djMetadataVersion') && (prevVal == null || prevVal === 0) && (nextVal == null || nextVal === 0)) continue;
    if (key === 'dateAdded' && prevVal == null) return true;
    if (typeof prevVal === 'object' && typeof nextVal === 'object' && JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue;
    return true;
  }
  return false;
}

// Noted together with the change itself, so closing the app in between cannot leave a change that is never sent.
const playlistsChanged = () => enqueueSyncOutbox({ entityType: 'playlist-index', entityKey: 'playlists' });

export async function addSongToPlaylist(songInput, playlistName, source = 'sisic') {
  const song = normalizeSongInput(songInput);
  const cleanName = String(playlistName || '').trim();
  if (!cleanName) throw new Error('Choose a playlist first.');
  const playlistKey = getPlaylistKey(cleanName);
  return await runWithQuotaGuard(() => db.transaction('rw', db.songs, db.playlists, db.playlistSongs, db.syncOutbox, async () => {
    await clearPlaylistDeleteTombstones(db, playlistKey);
    const previous = await db.songs.where('songKey').equals(song.songKey).first();
    const merged = bestSongMerge(previous, song);
    const shouldWriteSong = !previous || songNeedsDbUpdate(previous, merged);
    if (previous) {
      if (shouldWriteSong) await db.songs.update(previous.id, merged);
    } else {
      await db.songs.add(merged);
    }
    await putPlaylistMembership(db, cleanName, song.songKey, source);
    await playlistsChanged();
    return shouldWriteSong ? await db.songs.where('songKey').equals(song.songKey).first() : previous;
  }));
}

/** Many songs in one write, so the screen refreshes once instead of once per song. */
export async function addSongsToPlaylist(songs, playlistName, source = 'sisic') {
  await runWithQuotaGuard(() => db.transaction('rw', db.songs, db.playlists, db.playlistSongs, db.syncOutbox, async () => {
    for (const song of songs) await addSongToPlaylist(song, playlistName, source);
  }));
}

export async function removeSongFromPlaylist(songKeyOrSong, playlistKey) {
  const songKey = typeof songKeyOrSong === 'string' ? songKeyOrSong : getSongKey(songKeyOrSong);
  if (!songKey || !playlistKey) return false;
  await removeSongsFromPlaylist([songKey], playlistKey);
  return true;
}

export async function removeSongsFromPlaylist(songKeys, playlistKey) {
  await db.transaction('rw', db.playlistSongs, db.syncOutbox, async () => {
    await db.playlistSongs.bulkDelete(songKeys.map(songKey => [playlistKey, songKey]));
    await playlistsChanged();
  });
}

export async function markSongPlayable(songKeyOrSong, driveFileId) {
  const songKey = typeof songKeyOrSong === 'string' ? songKeyOrSong : getSongKey(songKeyOrSong);
  await db.songs.where('songKey').equals(songKey).modify({ driveFileId });
}

export async function clearSongPlayable(songKeyOrSong) {
  const songKey = typeof songKeyOrSong === 'string' ? songKeyOrSong : getSongKey(songKeyOrSong);
  await db.transaction('rw', db.songs, async () => {
    const song = await db.songs.where('songKey').equals(songKey).first();
    if (!song) return;
    await db.songs.update(song.id, {
      driveFileId: null,
    });
  });
}

export async function touchSongPlayed(songKey) {
  if (!songKey) return;
  await db.songs.where('songKey').equals(songKey).modify(song => {
    song.playCount = (song.playCount || 0) + 1;
    song.lastPlayedAt = Date.now();
  });
}

export async function createPlaylist(name) {
  const cleanName = String(name || '').trim().slice(0, 120);
  if (!cleanName) throw new Error('Enter a playlist name.');
  const playlistKey = getPlaylistKey(cleanName);
  return runWithQuotaGuard(() => db.transaction('rw', db.playlists, db.syncOutbox, async () => {
    await clearPlaylistDeleteTombstones(db, playlistKey);
    const existing = await db.playlists.get(playlistKey);
    if (existing) return existing;
    const playlist = { playlistKey, name: cleanName, source: 'sisic', updatedAt: new Date().toISOString() };
    await db.playlists.put(playlist);
    await playlistsChanged();
    return playlist;
  }));
}

async function dropPlaylist(playlistKey) {
  await db.playlistSongs.where('playlistKey').equals(playlistKey).delete();
  await db.playlists.delete(playlistKey);
}

export async function deletePlaylist(playlistKey) {
  if (!playlistKey) return null;
  return await db.transaction('rw', db.playlists, db.playlistSongs, db.syncOutbox, async () => {
    const existing = await db.playlists.get(playlistKey);
    if (!existing) return null;
    const songs = await db.playlistSongs.where('playlistKey').equals(playlistKey).toArray();
    await dropPlaylist(playlistKey);
    await enqueueSyncOutbox({ entityType: 'playlist-delete', entityKey: playlistKey, payload: { playlistKey, name: existing.name } });
    return {
      playlist: existing,
      songKeys: songs.map(s => s.songKey),
      deletedCount: songs.length,
    };
  });
}

export async function restorePlaylist(playlist, songKeys = []) {
  if (!playlist?.playlistKey) return false;
  return await db.transaction('rw', db.playlists, db.playlistSongs, db.syncOutbox, async () => {
    await clearPlaylistDeleteTombstones(db, playlist.playlistKey);
    await db.playlists.put({
      ...playlist,
      updatedAt: new Date().toISOString(),
    });
    for (const songKey of songKeys) {
      if (!songKey) continue;
      await db.playlistSongs.put({
        playlistKey: playlist.playlistKey,
        songKey,
        playlistName: playlist.name,
        addedAt: Date.now(),
      });
    }
    await playlistsChanged();
    return true;
  });
}

/** Kept here and noted for the account in one step. `sendAfter`: until then this page sends it by itself. */
export async function recordPlaybackEvent(event = {}, { sendAfter = '' } = {}) {
  if (!event?.id) return null;
  const row = { eventId: event.id, ...event };
  await runWithQuotaGuard(() => db.transaction('rw', db.playbackEvents, db.syncOutbox, async () => {
    await db.playbackEvents.put(row);
    await enqueueSyncOutbox({ entityType: 'playback-event', entityKey: event.id, payload: event, nextAttemptAt: sendAfter });
  }));
  return row;
}

/** The account has these events. */
export async function playbackEventsSent(events) {
  const ids = new Set(events.map(event => event.id));
  await db.syncOutbox.where('entityType').equals('playback-event').filter(item => ids.has(item.entityKey)).delete();
}

const IMPORTED_LINKS = 'importedLinks';
/** Whether this device remembers which songs of the Spotify export it has put into playlists. */
export const knowsImportedLinks = async () => Boolean((await db.metadata.get(IMPORTED_LINKS))?.value || (!await db.metadata.get(IMPORTED_LINKS) && await db.metadata.get('lastSync')));

/**
 * A song of the export goes into its playlist once: when it is missing there later, it was taken out.
 * `alreadyLinked`: the account has the playlists of the export already, from another device.
 */
export async function syncLibraryToDb(songs, { alreadyLinked = false } = {}) {
  const syncResult = await runWithQuotaGuard(() => db.transaction('rw', db.songs, db.playlists, db.playlistSongs, db.metadata, db.syncOutbox, async () => {
    let added = 0;
    let updated = 0;
    let playlistLinks = 0;
    let newLinks = 0;
    const remembered = await db.metadata.get(IMPORTED_LINKS);
    const known = new Set(remembered?.value || []), before = known.size;
    const knownPlaylists = new Set([...known].map(link => link.split('\n')[0]));
    // Before this was remembered, every sync put all of them in.
    const allIn = !remembered?.value && (alreadyLinked || (!remembered && Boolean(await db.metadata.get('lastSync'))));

    for (const raw of songs) {
      const incoming = normalizeSongInput(raw);
      const previous = await db.songs.where('songKey').equals(incoming.songKey).first();
      const merged = bestSongMerge(previous, incoming);
      if (previous) {
        await db.songs.update(previous.id, merged);
        updated++;
      } else {
        await db.songs.add(merged);
        added++;
      }
      if (raw.playlistName) {
        playlistLinks++;
        const playlistKey = getPlaylistKey(raw.playlistName), link = `${playlistKey}\n${incoming.songKey}`;
        if (known.has(link)) continue;
        if (!allIn && knownPlaylists.has(playlistKey) && !await db.playlists.get(playlistKey)) continue; // deleted here
        known.add(link);
        if (allIn) continue;
        await putPlaylistMembership(db, raw.playlistName, incoming.songKey, raw.source || 'spotify');
        newLinks++;
      }
    }
    if (newLinks) await playlistsChanged();
    if (known.size > before) await db.metadata.put({ key: IMPORTED_LINKS, value: [...known] });
    else if (!remembered && !playlistLinks && !await db.metadata.get('lastSync')) await db.metadata.put({ key: IMPORTED_LINKS, value: null }); // not asked for yet

    await db.metadata.put({ key: 'lastSync', value: new Date().toISOString() });
    return { added, updated, playlistLinks, totalSongs: await db.songs.count() };
  }));

  if (db.songEmbeddings) {
    for (const raw of songs) {
      if (raw.vector && Array.isArray(raw.vector)) {
        await saveSongEmbedding(raw.songKey || normalizeSongInput(raw).songKey, raw);
      }
    }
  }

  return syncResult;
}

export async function syncPlaylistIndexToDb(playlists = []) {
  if (!Array.isArray(playlists) || playlists.length === 0) return;
  const pendingDeletes = await db.syncOutbox
    .where('entityType')
    .equals('playlist-delete')
    .toArray()
    .catch(() => []);
  const deletedKeys = activeDeletedPlaylistKeys(pendingDeletes);

  await db.transaction('rw', db.playlists, db.playlistSongs, async () => {
    for (const playlist of playlists) {
      const name = String(playlist.name || '').trim();
      const playlistKey = playlist.playlistKey || getPlaylistKey(name);
      if (!playlistKey || !name || !Array.isArray(playlist.songKeys) || deletedKeys.has(playlistKey)) continue;
      await db.playlists.put({
        playlistKey,
        name,
        source: playlist.source || 'sisic',
        updatedAt: playlist.updatedAt || new Date().toISOString(),
      });
      for (const songKey of playlist.songKeys) {
        if (!songKey) continue;
        await db.playlistSongs.put({
          playlistKey,
          songKey,
          playlistName: name,
          addedAt: Date.now(),
        });
      }
    }
  });
}

/**
 * Brings to this device what the account has. `after` was worked out from this device's playlists as they were `before`;
 * what has been changed here since then stays, and is noted for the next save.
 */
export async function applyPlaylistChanges(before, after) {
  if (before === after) return;
  await db.transaction('rw', db.playlists, db.playlistSongs, db.syncOutbox, async () => {
    const now = await getPlaylistSnapshotForDrive();
    await changePlaylists(now, mergePlaylists(before, now, after));
  });
}

async function changePlaylists(before, after) {
  const old = new Map(before.map(item => [item.playlistKey, item])), wanted = new Set(after.map(item => item.playlistKey));
  const changed = [];
  for (const playlist of after) {
    const previous = old.get(playlist.playlistKey), had = new Set(previous?.songKeys), keeps = new Set(playlist.songKeys);
    const added = playlist.songKeys.filter(key => !had.has(key)), gone = (previous?.songKeys || []).filter(key => !keeps.has(key));
    if (!previous || added.length || previous.name !== playlist.name) changed.push({ ...playlist, songKeys: added });
    if (gone.length) await db.playlistSongs.bulkDelete(gone.map(songKey => [playlist.playlistKey, songKey]));
  }
  // Deleted here, but changed on another device since, so it stays: the noted deletion must not take it away later.
  for (const { playlistKey } of changed) if (!old.has(playlistKey)) await clearPlaylistDeleteTombstones(db, playlistKey);
  await syncPlaylistIndexToDb(changed);
  for (const playlist of before) if (!wanted.has(playlist.playlistKey)) await dropPlaylist(playlist.playlistKey);
}

/** The playlists this device and the account last agreed on: `{ playlists, updatedAt }`. */
export const readPlaylistBase = async () => (await db.metadata.get('playlistBase'))?.value || null;
export const writePlaylistBase = value => db.metadata.put({ key: 'playlistBase', value });
/** What this device sent to the account and has no answer to yet: `{ playlists, base }`, `base` being the version it was sent for. */
export const readPlaylistsSent = async () => (await db.metadata.get('playlistsSent'))?.value || null;
export const writePlaylistsSent = value => (value ? db.metadata.put({ key: 'playlistsSent', value }) : db.metadata.delete('playlistsSent'));
/** Reads and writes the playlists and that base as one step, which another tab cannot come between. */
export const withPlaylists = work => db.transaction('rw', db.playlists, db.playlistSongs, db.syncOutbox, db.metadata, work);

export async function getPlaylistSnapshotForDrive({ excludePlaylistKeys = [] } = {}) {
  const pendingDeletes = await db.syncOutbox
    .where('entityType')
    .equals('playlist-delete')
    .toArray()
    .catch(() => []);
  const activeDeletedKeys = activeDeletedPlaylistKeys(pendingDeletes);

  const [playlistsRaw, links] = await Promise.all([
    db.playlists.toArray(),
    db.playlistSongs.toArray(),
  ]);
  return buildDrivePlaylistSnapshot(playlistsRaw, links, {
    excludePlaylistKeys,
    activeDeletedKeys,
  });
}

export async function syncDownloadJobsToDb(jobs = [], { replaceSnapshot = false } = {}) {
  if (!replaceSnapshot && !jobs.length) return;
  await db.transaction('rw', db.downloadJobs, db.songs, async () => {
    if (replaceSnapshot) {
      const remoteJobIds = new Set(jobs.map(job => job?.jobId).filter(Boolean));
      const staleJobIds = (await db.downloadJobs.toArray())
        .map(job => job.jobId)
        .filter(jobId => jobId && !remoteJobIds.has(jobId));
      if (staleJobIds.length) await db.downloadJobs.bulkDelete(staleJobIds);
    }
    const latestJobsBySongKey = new Map();
    const considerLatestJob = job => {
      if (!job?.jobId || !job?.songKey) return;
      const previous = latestJobsBySongKey.get(job.songKey);
      if (!previous || String(job.updatedAt || '') >= String(previous.updatedAt || '')) {
        latestJobsBySongKey.set(job.songKey, job);
      }
    };
    (await db.downloadJobs.toArray()).forEach(considerLatestJob);
    jobs.forEach(considerLatestJob);

    for (const job of jobs) {
      if (!job?.jobId || !job?.songKey) continue;
      await db.downloadJobs.put({
        ...job,
        updatedAt: job.updatedAt || new Date().toISOString(),
      });
    }

    for (const job of latestJobsBySongKey.values()) {
      const uploadedFileId = completedAudioFileId(job);
      if (job.status !== 'done' || !uploadedFileId) continue;
      const song = await db.songs.where('songKey').equals(job.songKey).first();
      if (song) {
        await db.songs.update(song.id, { driveFileId: uploadedFileId });
      }
    }
  });
}

const EMPTY_STRINGS = [];
const TRACK_COLLATOR = new Intl.Collator();
const songRowIdentityCache = new WeakMap();
const snapshotMembershipCache = new WeakMap();

function sameStringArray(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function applyPlaylistNamesToSong(base, playlistKeys, playlistByKey) {
  if (!playlistKeys || playlistKeys.length === 0) return base;
  const playlistNames = playlistKeys.map(key => playlistByKey.get(key)?.name).filter(Boolean);
  const playlists = playlistNames.length ? playlistNames : EMPTY_STRINGS;
  return {
    ...base,
    playlistKeys,
    playlists,
    playlistName: playlists[0] || '',
  };
}

function collectPlaylistLinks(links, firstSongByKey) {
  const linksBySong = new Map();
  const countsByPlaylist = new Map();
  const countedLinks = new Set();
  for (const link of links) {
    let list = linksBySong.get(link.songKey);
    if (!list) {
      list = [];
      linksBySong.set(link.songKey, list);
    }
    list.push(link.playlistKey);
    const linkId = `${link.playlistKey}|||${link.songKey}`;
    const linkedSong = firstSongByKey.get(link.songKey);
    if (linkedSong && !linkedSong.isDeleted && !linkedSong.isDuplicate && !countedLinks.has(linkId)) {
      countedLinks.add(linkId);
      countsByPlaylist.set(link.playlistKey, (countsByPlaylist.get(link.playlistKey) || 0) + 1);
    }
  }
  return { linksBySong, countsByPlaylist };
}

function buildSortedPlaylists(playlistsRaw, countsByPlaylist) {
  return playlistsRaw
    .map(pl => ({ ...pl, count: countsByPlaylist.get(pl.playlistKey) || 0 }))
    .sort((a, b) => TRACK_COLLATOR.compare(a.name || '', b.name || ''));
}

function samePlaylistCounts(a, b) {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

export function updateLibraryPlaylistMembership(prevState, {
  metadataSongs = EMPTY_ROWS,
  playlistsRaw = EMPTY_ROWS,
  links = EMPTY_ROWS,
} = {}) {
  if (!prevState || prevState.metadataSongs !== metadataSongs) {
    const songIndicesByKey = new Map();
    const firstSongByKey = new Map();
    for (let index = 0; index < metadataSongs.length; index += 1) {
      const song = metadataSongs[index];
      const key = song?.songKey;
      if (!key) continue;
      if (!firstSongByKey.has(key)) firstSongByKey.set(key, song);
      const existing = songIndicesByKey.get(key);
      if (existing === undefined) {
        songIndicesByKey.set(key, index);
      } else if (typeof existing === 'number') {
        songIndicesByKey.set(key, [existing, index]);
      } else {
        existing.push(index);
      }
    }
    const playlistByKey = new Map(playlistsRaw.map(pl => [pl.playlistKey, pl]));
    const { linksBySong, countsByPlaylist } = collectPlaylistLinks(links, firstSongByKey);
    const songs = new Array(metadataSongs.length);
    for (let index = 0; index < metadataSongs.length; index += 1) {
      const base = metadataSongs[index];
      songs[index] = applyPlaylistNamesToSong(base, linksBySong.get(base?.songKey), playlistByKey);
    }
    const playlists = buildSortedPlaylists(playlistsRaw, countsByPlaylist);
    return {
      metadataSongs,
      songIndicesByKey,
      firstSongByKey,
      playlistsRaw,
      playlistByKey,
      links,
      linksBySong,
      countsByPlaylist,
      songs,
      playlists,
    };
  }

  if (prevState.playlistsRaw === playlistsRaw && prevState.links === links) {
    return prevState;
  }

  let nextPlaylistByKey = prevState.playlistByKey;
  let changedPlaylistNameKeys = null;
  if (playlistsRaw !== prevState.playlistsRaw) {
    nextPlaylistByKey = new Map(playlistsRaw.map(pl => [pl.playlistKey, pl]));
    const changed = new Set();
    for (const [key, prevPlaylist] of prevState.playlistByKey) {
      if (nextPlaylistByKey.get(key)?.name !== prevPlaylist?.name) changed.add(key);
    }
    for (const [key, nextPlaylist] of nextPlaylistByKey) {
      if (prevState.playlistByKey.get(key)?.name !== nextPlaylist?.name) changed.add(key);
    }
    if (changed.size > 0) changedPlaylistNameKeys = changed;
  }

  let nextLinksBySong = prevState.linksBySong;
  let nextCountsByPlaylist = prevState.countsByPlaylist;
  let nextSongs = prevState.songs;

  if (links === prevState.links) {
    if (changedPlaylistNameKeys) {
      let nextSongsCopy = null;
      for (const [songKey, pKeys] of prevState.linksBySong) {
        if (!pKeys.some(key => changedPlaylistNameKeys.has(key))) continue;
        const indices = prevState.songIndicesByKey.get(songKey);
        if (indices === undefined) continue;
        if (!nextSongsCopy) nextSongsCopy = prevState.songs.slice();
        if (typeof indices === 'number') {
          nextSongsCopy[indices] = applyPlaylistNamesToSong(metadataSongs[indices], pKeys, nextPlaylistByKey);
        } else {
          for (const idx of indices) {
            nextSongsCopy[idx] = applyPlaylistNamesToSong(metadataSongs[idx], pKeys, nextPlaylistByKey);
          }
        }
      }
      if (nextSongsCopy) nextSongs = nextSongsCopy;
    }
  } else {
    ({ linksBySong: nextLinksBySong, countsByPlaylist: nextCountsByPlaylist } = collectPlaylistLinks(links, prevState.firstSongByKey));
    let nextSongsCopy = null;
    const setSongForKey = (songKey, pKeys) => {
      const indices = prevState.songIndicesByKey.get(songKey);
      if (indices === undefined) return;
      if (!nextSongsCopy) nextSongsCopy = prevState.songs.slice();
      if (typeof indices === 'number') {
        nextSongsCopy[indices] = applyPlaylistNamesToSong(metadataSongs[indices], pKeys, nextPlaylistByKey);
      } else {
        for (const idx of indices) {
          nextSongsCopy[idx] = applyPlaylistNamesToSong(metadataSongs[idx], pKeys, nextPlaylistByKey);
        }
      }
    };

    for (const [songKey, nextKeys] of nextLinksBySong) {
      const prevKeys = prevState.linksBySong.get(songKey);
      if (prevKeys && sameStringArray(prevKeys, nextKeys)) {
        nextLinksBySong.set(songKey, prevKeys);
        if (changedPlaylistNameKeys && prevKeys.some(key => changedPlaylistNameKeys.has(key))) {
          setSongForKey(songKey, prevKeys);
        }
      } else {
        setSongForKey(songKey, nextKeys);
      }
    }

    for (const songKey of prevState.linksBySong.keys()) {
      if (!nextLinksBySong.has(songKey)) {
        setSongForKey(songKey, EMPTY_STRINGS);
      }
    }

    if (nextSongsCopy) nextSongs = nextSongsCopy;
  }

  const nextPlaylists = (playlistsRaw === prevState.playlistsRaw && samePlaylistCounts(prevState.countsByPlaylist, nextCountsByPlaylist))
    ? prevState.playlists
    : buildSortedPlaylists(playlistsRaw, nextCountsByPlaylist);

  return {
    ...prevState,
    playlistsRaw,
    playlistByKey: nextPlaylistByKey,
    links,
    linksBySong: nextLinksBySong,
    countsByPlaylist: nextCountsByPlaylist,
    songs: nextSongs,
    playlists: nextPlaylists,
  };
}

export function buildLibraryRows(songsRaw, playlistsRaw, links, jobsRaw, embeddingRows, { alreadySorted = false, identityKey = null } = {}) {
  const playlistByKey = new Map(playlistsRaw.map(pl => [pl.playlistKey, pl]));
  const embeddingsBySongKey = new Map(embeddingRows.map(embedding => [embedding.songKey, embedding]));
  const rawSongByKey = new Map();
  for (const rawSong of songsRaw) {
    if (rawSong?.songKey && !rawSongByKey.has(rawSong.songKey)) {
      rawSongByKey.set(rawSong.songKey, rawSong);
    }
  }
  const linksBySong = new Map();
  const countsByPlaylist = new Map();
  const countedLinks = new Set();
  for (const link of links) {
    let list = linksBySong.get(link.songKey);
    if (!list) {
      list = [];
      linksBySong.set(link.songKey, list);
    }
    list.push(link.playlistKey);
    const linkId = `${link.playlistKey}|||${link.songKey}`;
    const linkedSong = rawSongByKey.get(link.songKey);
    if (linkedSong && !linkedSong.isDeleted && !linkedSong.isDuplicate && !countedLinks.has(linkId)) {
      countedLinks.add(linkId);
      countsByPlaylist.set(link.playlistKey, (countsByPlaylist.get(link.playlistKey) || 0) + 1);
    }
  }

  const jobsBySong = new Map();
  const jobFileIds = new Set();
  for (const job of jobsRaw) {
    if (job.jobFileId) jobFileIds.add(job.jobFileId);
    const prev = jobsBySong.get(job.songKey);
    if (!prev || String(job.updatedAt || '') > String(prev.updatedAt || '')) {
      jobsBySong.set(job.songKey, job);
    }
  }

  const prevCache = identityKey ? songRowIdentityCache.get(identityKey) : null;
  const nextCache = identityKey ? new Map() : null;

  const songs = songsRaw.map(rawSong => {
    const playlistKeys = linksBySong.get(rawSong.songKey) || EMPTY_STRINGS;
    const playlistNames = playlistKeys.length
      ? playlistKeys.map(key => playlistByKey.get(key)?.name).filter(Boolean)
      : EMPTY_STRINGS;
    const embedding = embeddingsBySongKey.get(rawSong.songKey) || null;
    const downloadJob = jobsBySong.get(rawSong.songKey) || null;
    const hasJobFileAsDriveFile = Boolean(rawSong.driveFileId && jobFileIds.has(rawSong.driveFileId));
    const driveFileId = hasJobFileAsDriveFile ? null : (rawSong.driveFileId ?? undefined);

    const cached = prevCache?.get(rawSong.songKey);
    if (
      cached &&
      cached.rawSong === rawSong &&
      cached.driveFileId === driveFileId &&
      cached.downloadJob === downloadJob &&
      cached.embedding === embedding &&
      sameStringArray(cached.playlistKeys, playlistKeys) &&
      sameStringArray(cached.playlistNames, playlistNames)
    ) {
      nextCache.set(rawSong.songKey, cached);
      return cached.result;
    }

    const song = withoutLegacyAudioState(rawSong);
    const result = {
      ...song,
      driveFileId: hasJobFileAsDriveFile ? null : song.driveFileId,
      playlistKeys,
      playlists: playlistNames,
      playlistName: playlistNames[0] || '',
      downloadJob,
      ...(embedding?.vector?.length ? {
        vector: embedding.vector,
        embeddingProvider: embedding.provider || '',
        embeddingModel: embedding.model || (embedding.vectorType === 'learned-audio' ? 'unknown-audio-model' : 'metadata-ngram-v1'),
        embeddingModelVersion: embedding.modelVersion || '1.0.0',
        embeddingDimensions: embedding.dimensions || embedding.vector.length,
        vectorType: embedding.vectorType || 'metadata',
        embeddingUpdatedAt: embedding.updatedAt || '',
      } : {}),
    };
    if (nextCache) {
      nextCache.set(rawSong.songKey, {
        rawSong,
        driveFileId,
        downloadJob,
        embedding,
        playlistKeys,
        playlistNames,
        result,
      });
    }
    return result;
  });

  if (!alreadySorted) {
    songs.sort((a, b) => TRACK_COLLATOR.compare(a.track || '', b.track || ''));
  }

  if (identityKey && nextCache) {
    songRowIdentityCache.set(identityKey, nextCache);
  }

  const playlists = playlistsRaw
    .map(pl => ({ ...pl, count: countsByPlaylist.get(pl.playlistKey) || 0 }))
    .sort((a, b) => TRACK_COLLATOR.compare(a.name || '', b.name || ''));

  return { songs, playlists };
}

const EMPTY_ROWS = [];
const EMPTY_SUMMARIES = {};
const EMPTY_SNAPSHOT_ROWS = { songs: EMPTY_ROWS, playlists: EMPTY_ROWS };
function useLibraryTable(tableName) {
  return useLiveQuery(async () => {
    try { return { rows: await db.table(tableName).toArray(), error: '' }; }
    catch (error) { return { rows: EMPTY_ROWS, error: `Local library is unavailable: ${errorMessage(error)}` }; }
  }, [tableName]);
}
const newestFirst = rows => [...rows].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

// Each query observes one table. Telemetry/outbox writes retain the grid's rows and derived objects.
export function useLibrarySnapshot() {
  useEffect(() => {
    forgetSentOutbox().catch(() => {}); // only costs a little reading
    schedulePlaybackRetention(db);
    const timer = setInterval(() => schedulePlaybackRetention(db), 24 * 60 * 60 * 1000);
    return () => clearInterval(timer);
  }, []);
  const [readNewestPlaybackEvents] = useState(() => createNewestPlaybackEventsReader());
  const songs = useLibraryTable('songs');
  const playlists = useLibraryTable('playlists');
  const links = useLibraryTable('playlistSongs');
  const jobs = useLibraryTable('downloadJobs');
  const embeddings = useLibraryTable('songEmbeddings');
  const imports = useLibraryTable('importJobs');
  const embeddingJobs = useLibraryTable('embeddingJobs');
  const outbox = useLibraryTable('syncOutbox');
  const events = useLiveQuery(async () => {
    try {
      return { rows: await readNewestPlaybackEvents(db.playbackEvents), error: '' };
    } catch (error) { return { rows: EMPTY_ROWS, error: `Local library is unavailable: ${errorMessage(error)}` }; }
  }, []);
  const summaries = useLiveQuery(async () => {
    try {
      return { summaries: await getPlaybackSummaries(db), error: '' };
    } catch (error) { return { summaries: EMPTY_SUMMARIES, error: `Local library is unavailable: ${errorMessage(error)}` }; }
  }, []);
  // Sort raw songs only when the songs table changes; playlist/job/embedding writes skip O(N log N) collation.
  const sortedSongsRaw = useMemo(
    () => (songs?.rows?.length
      ? [...songs.rows].sort((a, b) => TRACK_COLLATOR.compare(a.track || '', b.track || ''))
      : EMPTY_ROWS),
    [songs],
  );
  // Playlist-independent song rows stay referentially identical across Like/playlist writes.
  const metadataSongs = useSteadySongs(useMemo(
    () => (songs && jobs && embeddings
      ? buildLibraryRows(
        sortedSongsRaw,
        EMPTY_ROWS,
        EMPTY_ROWS,
        jobs.rows || EMPTY_ROWS,
        embeddings.rows || EMPTY_ROWS,
        { alreadySorted: true, identityKey: sortedSongsRaw },
      ).songs
      : EMPTY_ROWS),
    [songs, sortedSongsRaw, jobs, embeddings],
  ));
  // Update playlist membership incrementally by songKey so playlistSongs/Like writes keep object identity for unchanged songs.
  const rows = useMemo(() => {
    if (!songs || !playlists || !links) return EMPTY_SNAPSHOT_ROWS;
    const prevState = snapshotMembershipCache.get(metadataSongs);
    const nextState = updateLibraryPlaylistMembership(prevState, {
      metadataSongs,
      playlistsRaw: playlists.rows || EMPTY_ROWS,
      links: links.rows || EMPTY_ROWS,
    });
    snapshotMembershipCache.set(metadataSongs, nextState);
    return { songs: nextState.songs, playlists: nextState.playlists };
  }, [songs, metadataSongs, playlists, links]);
  const importRows = useMemo(() => newestFirst(imports?.rows || EMPTY_ROWS), [imports]);
  const embeddingRows = useMemo(() => newestFirst(embeddingJobs?.rows || EMPTY_ROWS), [embeddingJobs]);
  const outboxRows = useMemo(() => newestFirst(outbox?.rows || EMPTY_ROWS), [outbox]);
  const eventRows = events?.rows || EMPTY_ROWS;
  const summaryRows = summaries?.summaries || EMPTY_SUMMARIES;
  return useMemo(() => {
    const tables = [songs, playlists, links, jobs, embeddings, imports, embeddingJobs, outbox, events, summaries];
    if (tables.some(table => !table)) return undefined;
    return { ...rows, metadataSongs, downloadJobs: jobs.rows, importJobs: importRows, embeddingJobs: embeddingRows,
      syncOutbox: outboxRows, playbackEvents: eventRows, playbackSummaries: summaryRows, error: tables.find(table => table.error)?.error || '' };
  }, [songs, playlists, links, jobs, embeddings, imports, embeddingJobs, outbox, events, summaries, rows, metadataSongs, importRows, embeddingRows, outboxRows, eventRows, summaryRows]);
}

export async function resetLocalDatabase() {
  await db.delete();
  await db.open();
}

export async function saveSongEmbedding(songKey, embeddingData = {}) {
  if (!songKey || !db?.songEmbeddings) return;
  const vector = embeddingData.vector || [];
  const dimensions = Number(embeddingData.dimensions || embeddingData.embeddingDimensions || vector.length);
  const rawModel = embeddingData.model || embeddingData.embeddingModel;
  const isLearned = (embeddingData.vectorType === 'learned-audio' || embeddingData.embeddingType === 'learned-audio') && Boolean(rawModel);
  const vectorType = isLearned ? 'learned-audio' : (embeddingData.vectorType || embeddingData.embeddingType || 'metadata');
  await runWithQuotaGuard(() => db.songEmbeddings.put({
    songKey,
    vector,
    dimensions,
    vectorType,
    model: rawModel || (vectorType === 'learned-audio' ? 'unknown-audio-model' : 'metadata-ngram-v1'),
    modelVersion: embeddingData.modelVersion || embeddingData.embeddingModelVersion || '1.0.0',
    tags: embeddingData.tags || [],
    provider: embeddingData.provider || embeddingData.embeddingProvider || (isLearned ? 'local-mac-worker' : 'sisic-client'),
    updatedAt: new Date().toISOString(),
  }));
}

export async function saveSongVectors(rows = [], { chunkSize = 500 } = {}) {
  if (!db?.songVectors || !rows.length) return 0;
  const updatedAt = new Date().toISOString();
  const valid = rows.filter(row => row?.songKey && row?.embeddingModel).map(row => ({ updatedAt, ...row }));
  for (let start = 0; start < valid.length; start += chunkSize) {
    await runWithQuotaGuard(() => db.songVectors.bulkPut(valid.slice(start, start + chunkSize)));
  }
  return valid.length;
}

export async function getSongVectors(embeddingModel) {
  if (!db?.songVectors) return [];
  return db.songVectors.where('embeddingModel').equals(embeddingModel).toArray();
}

export async function getSongVector(songKey, embeddingModel) {
  if (!songKey || !embeddingModel || !db?.songVectors) return null;
  return db.songVectors.get([songKey, embeddingModel]);
}

/**
 * Fast one-shot seed used by local dev cache hydration when the DB is empty.
 */
export async function bulkSeedSnapshotToDb({ songs = [], playlists = [], playbackEvents = [] } = {}) {
  const deduped = new Map();
  for (const raw of songs) {
    const normalized = normalizeSongInput(raw);
    if (normalized.songKey && !deduped.has(normalized.songKey)) {
      deduped.set(normalized.songKey, normalized);
    }
  }
  const songRows = [...deduped.values()];
  const chunkSize = 500;
  for (let start = 0; start < songRows.length; start += chunkSize) {
    await db.songs.bulkAdd(songRows.slice(start, start + chunkSize));
  }

  if (Array.isArray(playlists) && playlists.length > 0) {
    const playlistRows = [];
    const linkRows = [];
    for (const playlist of playlists) {
      const name = String(playlist?.name || '').trim();
      const playlistKey = playlist?.playlistKey || getPlaylistKey(name);
      if (!playlistKey || !name || !Array.isArray(playlist?.songKeys)) continue;
      playlistRows.push({
        playlistKey,
        name,
        source: playlist.source || 'sisic',
        updatedAt: playlist.updatedAt || new Date().toISOString(),
      });
      for (const songKey of playlist.songKeys) {
        if (songKey) {
          linkRows.push({
            playlistKey,
            songKey,
            playlistName: name,
            addedAt: Date.now(),
          });
        }
      }
    }
    if (playlistRows.length > 0) await db.playlists.bulkPut(playlistRows);
    for (let start = 0; start < linkRows.length; start += chunkSize) {
      await db.playlistSongs.bulkPut(linkRows.slice(start, start + chunkSize));
    }
  }

  if (Array.isArray(playbackEvents) && playbackEvents.length > 0) {
    const validEvents = playbackEvents
      .filter(evt => evt && (evt.id || evt.eventId))
      .map(evt => ({ ...evt, eventId: evt.eventId || evt.id }));
    if (validEvents.length > 0) await db.playbackEvents.bulkPut(validEvents);
  }

  await db.metadata.put({ key: 'lastSync', value: new Date().toISOString() });
  return { totalSongs: songRows.length, playlistCount: playlists.length, eventCount: playbackEvents.length };
}
