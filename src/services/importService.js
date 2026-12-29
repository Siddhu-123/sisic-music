import {
  createImportJob,
  enqueueEmbeddingJob,
  enqueueSyncOutbox,
  findSongByFileIdentity,
  updateImportJob,
  upsertSongToDb,
} from '../db.js';
import { asSongRecord } from '../songIdentity.js';
import { dedupeFileList, extensionFor, isSupportedAudioFile, parseAudioFilename, fileSignature } from '../importIdentity.js';

let embeddingServicePromise;

function loadEmbeddingService() {
  embeddingServicePromise ||= import('./embeddingService.js');
  return embeddingServicePromise;
}

async function hashFile(file) {
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return fileSignature(file);
}

async function readAudioMetadata(file) {
  const fallback = parseAudioFilename(file.name);
  if (typeof Audio === 'undefined' || typeof URL === 'undefined') return { ...fallback, durationSeconds: null };
  const url = URL.createObjectURL(file);
  const audio = new Audio();
  try {
    const metadata = await new Promise(resolve => {
      const timeout = window.setTimeout(() => resolve(null), 4000);
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        window.clearTimeout(timeout);
        resolve({ durationSeconds: Number.isFinite(audio.duration) ? audio.duration : null });
      };
      audio.onerror = () => {
        window.clearTimeout(timeout);
        resolve(null);
      };
      audio.src = url;
    });
    return { ...fallback, ...(metadata || {}) };
  } finally {
    audio.onloadedmetadata = null;
    audio.onerror = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    URL.revokeObjectURL(url);
  }
}

export async function collectAudioFiles(items = []) {
  const files = [];
  const visitEntry = async entry => {
    if (!entry) return;
    if (entry.isFile) {
      await new Promise(resolve => entry.file(file => { files.push(file); resolve(); }, resolve));
      return;
    }
    if (entry.isDirectory) {
      const reader = entry.createReader();
      const readBatch = () => new Promise(resolve => reader.readEntries(async entries => {
        if (!entries.length) return resolve();
        for (const child of entries) await visitEntry(child);
        await readBatch();
        resolve();
      }, resolve));
      await readBatch();
    }
  };

  for (const item of items) {
    const entry = item?.webkitGetAsEntry?.();
    if (entry) await visitEntry(entry);
    else {
      const file = item?.getAsFile ? item.getAsFile() : item;
      if (file) files.push(file);
    }
  }
  return files.filter(isSupportedAudioFile);
}

async function saveSong(file, fileIdentity, { update, onProgress, job }) {
  await update({ status: 'reading-metadata', progress: 0.35, fileIdentity, message: 'Reading audio metadata' });
  onProgress?.({ ...job, status: 'reading-metadata', progress: 0.35 });
  const metadata = await readAudioMetadata(file);
  const { getEmbeddingProvider } = await loadEmbeddingService();
  const hasEmbeddingProvider = typeof getEmbeddingProvider() === 'function';
  const song = asSongRecord({
    ...metadata,
    album: '',
    fileIdentity,
    localFileName: file.name,
    format: extensionFor(file.name),
    durationSeconds: metadata.durationSeconds,
    sourceType: 'local-import',
    importStatus: 'importing',
    syncStatus: 'queued',
    embeddingStatus: hasEmbeddingProvider ? 'queued' : '',
  });
  await update({ status: 'importing', progress: 0.6, songKey: song.songKey, message: 'Saving import metadata' });
  await upsertSongToDb(song);
  const storedSong = await upsertSongToDb({ ...song, importStatus: 'complete' });
  if (hasEmbeddingProvider) {
    await enqueueEmbeddingJob(storedSong || song);
  }
  await enqueueSyncOutbox({ entityType: 'song', entityKey: song.songKey, songKey: song.songKey, payload: {
    songKey: song.songKey,
    artist: song.artist,
    track: song.track,
    album: song.album,
    fileIdentity,
    localFileName: file.name,
    durationSeconds: song.durationSeconds,
    format: song.format,
    sourceType: 'local-import',
  } });
  return storedSong || song;
}

export async function importAudioFile(file, { onProgress, driveService = null, driveFolderId = '' } = {}) {
  if (!isSupportedAudioFile(file)) throw new Error(`Unsupported audio format: ${file?.name || 'unknown file'}`);
  const job = await createImportJob({ fileName: file.name, status: 'waiting', progress: 0 });
  const update = updates => updateImportJob(job.jobId, updates);
  try {
    await update({ status: 'importing', progress: 0.1, message: 'Calculating file identity' });
    onProgress?.({ ...job, status: 'importing', progress: 0.1 });
    const fileIdentity = await hashFile(file);
    const stored = await findSongByFileIdentity(fileIdentity);
    const canUpload = Boolean(driveService && driveFolderId);
    // Saved here before, but its file never reached Drive: choosing it again sends it.
    const unsent = stored?.sourceType === 'local-import' && !stored.driveImportJobId && !stored.driveFileId;
    if (stored && !(unsent && canUpload)) {
      await update({ status: 'duplicate', progress: 1, songKey: stored.songKey, fileIdentity, message: `Already imported as ${stored.track}` });
      return { status: 'duplicate', song: stored, jobId: job.jobId };
    }
    const saved = stored || await saveSong(file, fileIdentity, { update, onProgress, job });
    let driveJob = null;
    let finalSong = saved;
    if (canUpload) {
      await update({ status: 'importing', progress: 0.85, songKey: saved.songKey, fileIdentity, message: 'Uploading source to Drive for the Mac worker' });
      onProgress?.({ ...job, status: 'importing', progress: 0.85, message: 'Uploading source to Drive for the Mac worker' });
      driveJob = await driveService.createImportedAudioJob(saved, file, driveFolderId);
      finalSong = await upsertSongToDb({ ...saved, driveImportJobId: driveJob.jobId, syncStatus: driveJob.status === 'done' ? 'done' : 'queued' });
    }
    const completionMessage = driveJob?.status === 'done' ? 'Already in Drive' : driveJob
      ? 'Imported locally · Queued for Mac upload'
      : 'Imported metadata only · Re-import the source after signing in to queue Mac upload';
    await update({ status: 'complete', progress: 1, message: completionMessage, driveJobId: driveJob?.jobId || '' });
    onProgress?.({ ...job, status: 'complete', progress: 1 });
    return { status: 'complete', song: finalSong, jobId: job.jobId, driveJob };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await update({ status: 'failed', error: message, message });
    onProgress?.({ ...job, status: 'failed', error: message });
    return { status: 'failed', error: message, jobId: job.jobId };
  }
}

export async function importAudioFiles(files, options = {}) {
  const results = [];
  for (const file of dedupeFileList(files)) {
    results.push(await importAudioFile(file, options));
  }
  return results;
}
