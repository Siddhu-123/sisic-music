import { getSongKey } from '../songIdentity.js';

export const OFFLINE_AUDIO_CACHE = 'sisic-offline-audio-v1';
const META_CACHE = 'sisic-offline-metadata-v1';
export const DEFAULT_OFFLINE_BUDGET = 2 * 1024 * 1024 * 1024;
const listeners = new Set();
let pending = Promise.resolve();
let persistRequested = false;
let channel = null;

function appUrl(path) {
  const base = import.meta.env?.BASE_URL || './';
  const href = globalThis.location?.href || 'http://localhost/';
  return new URL(path, new URL(base, href)).href;
}

export function offlineAudioUrl(fileId) {
  return appUrl(`offline-audio/${encodeURIComponent(fileId)}`);
}

function metadataUrl(fileId) {
  return appUrl(`offline-metadata/${encodeURIComponent(fileId)}`);
}

function serialized(task) {
  const run = () => globalThis.navigator?.locks?.request
    ? navigator.locks.request('sisic-offline-storage', task)
    : task();
  const result = pending.then(run, run);
  pending = result.catch(() => {});
  return result;
}

function notifyListeners() {
  for (const listener of listeners) {
    try { listener(); } catch { /* A UI subscriber must not interrupt storage. */ }
  }
}

function changed() {
  notifyListeners();
  channel?.postMessage('changed');
}

export function subscribeOffline(listener) {
  if (!channel && typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('sisic-offline-changes');
    channel.onmessage = notifyListeners;
  }
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function readMetadata(cache, fileId) {
  const response = await cache.match(metadataUrl(fileId));
  return response ? response.json() : null;
}

async function writeMetadata(cache, metadata) {
  await cache.put(metadataUrl(metadata.driveFileId), new Response(JSON.stringify(metadata), {
    headers: { 'Content-Type': 'application/json' },
  }));
}

async function allMetadata(cache) {
  const requests = await cache.keys();
  return (await Promise.all(requests.map(async request => {
    const response = await cache.match(request);
    return response ? response.json() : null;
  }))).filter(Boolean);
}

export function selectOfflineEvictions(entries, incomingBytes, budget = DEFAULT_OFFLINE_BUDGET) {
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0) + incomingBytes;
  const result = [];
  for (const entry of [...entries].sort((a, b) => (a.lastPlayedAt || a.savedAt) - (b.lastPlayedAt || b.savedAt))) {
    if (total <= budget) break;
    result.push(entry);
    total -= entry.bytes;
  }
  return result;
}

export async function estimateOfflineStorage() {
  return globalThis.navigator?.storage?.estimate?.() ?? null;
}

export async function isOffline(song) {
  if (!song?.driveFileId || !globalThis.caches) return false;
  const audio = await caches.open(OFFLINE_AUDIO_CACHE);
  return Boolean(await audio.match(offlineAudioUrl(song.driveFileId)));
}

export async function getOfflinePlaybackUrl(song) {
  if (!song?.driveFileId || !globalThis.caches) return null;
  return serialized(async () => {
    const audio = await caches.open(OFFLINE_AUDIO_CACHE);
    const url = offlineAudioUrl(song.driveFileId);
    if (!await audio.match(url)) return null;
    const metadata = await caches.open(META_CACHE);
    const entry = await readMetadata(metadata, song.driveFileId);
    if (entry) await writeMetadata(metadata, { ...entry, lastPlayedAt: Date.now() }).catch(() => {});
    return url;
  });
}

export async function removeOffline(song) {
  if (!song?.driveFileId || !globalThis.caches) return;
  return serialized(async () => {
    const audio = await caches.open(OFFLINE_AUDIO_CACHE);
    const metadata = await caches.open(META_CACHE);
    await audio.delete(offlineAudioUrl(song.driveFileId));
    await metadata.delete(metadataUrl(song.driveFileId));
    changed();
  });
}

export async function saveOffline(song, { budget = DEFAULT_OFFLINE_BUDGET } = {}) {
  if (!song?.driveFileId) throw new Error('This song has no Drive audio to save.');
  if (!globalThis.caches) throw new Error('Offline storage is unavailable in this browser.');
  if (!Number.isFinite(budget) || budget < 0) throw new Error('Invalid offline storage budget.');
  if (await isOffline(song)) return;
  // Resolve outside the storage lock because resolution also checks the offline cache.
  const { resolvePlaybackUrl } = await import('./playbackSource.js');
  const streamUrl = await resolvePlaybackUrl(song);
  return serialized(async () => {
    const audio = await caches.open(OFFLINE_AUDIO_CACHE);
    const metadata = await caches.open(META_CACHE);
    const url = offlineAudioUrl(song.driveFileId);
    if (await audio.match(url)) return;
    if (!persistRequested) {
      persistRequested = true;
      await globalThis.navigator?.storage?.persist?.().catch(() => false);
    }
    const response = await fetch(streamUrl, { cache: 'no-store' });
    if (!response.ok || response.status !== 200 || !response.headers.get('Content-Type')?.toLowerCase().startsWith('audio/')) {
      throw new Error('Could not download this song for offline playback.');
    }
    const declaredBytes = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(declaredBytes) && declaredBytes > budget) throw new Error('This song exceeds the offline storage budget.');
    const blob = await response.blob();
    if (!blob.size || blob.size > budget || (declaredBytes > 0 && blob.size !== declaredBytes)) {
      throw new Error('The audio download is incomplete or exceeds the offline storage budget.');
    }
    const entries = await allMetadata(metadata);
    let evicted = false;
    try {
      for (const entry of selectOfflineEvictions(entries.filter(item => item.driveFileId !== song.driveFileId), blob.size, budget)) {
        evicted = await audio.delete(offlineAudioUrl(entry.driveFileId)) || evicted;
        await metadata.delete(metadataUrl(entry.driveFileId));
      }
    } finally {
      if (evicted) changed();
    }
    const now = Date.now();
    await audio.put(url, new Response(blob, { headers: { 'Content-Type': blob.type || 'audio/mpeg', 'Content-Length': String(blob.size) } }));
    try {
      await writeMetadata(metadata, { songKey: getSongKey(song), driveFileId: song.driveFileId, bytes: blob.size, savedAt: now, lastPlayedAt: now });
    } catch (error) {
      await audio.delete(url);
      throw error;
    }
    changed();
  });
}
