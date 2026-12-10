import { getSongKey } from '../songIdentity.js';
import { saveMyPlaylists } from './playlistStore.js';
import {
  QUOTA_EXCEEDED_MESSAGE,
  formatStorageError,
  isQuotaExceededError,
  notifyStorageQuotaExceeded,
} from './storageQuota.js';

export const OFFLINE_AUDIO_CACHE = 'sisic-offline-audio-v1';
const META_CACHE = 'sisic-offline-metadata-v1';
export const DEFAULT_OFFLINE_BUDGET = 2 * 1024 * 1024 * 1024;
const QUOTA_RESERVE_THRESHOLD_BYTES = 64 * 1024 * 1024;
const QUOTA_RESERVE_MAX_BYTES = 32 * 1024 * 1024;
const PROGRESS_NOTIFY_INTERVAL_MS = 60;

const ACTIVE_SONGS_STORAGE_KEY = 'sisic-offline-active-songs';
const ACTIVE_SONG_TTL_MS = 10 * 60 * 1000;
const ACTIVE_SONG_HEARTBEAT_MS = 60 * 1000;
const OFFLINE_TAB_ID = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
  ? crypto.randomUUID()
  : `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const listeners = new Set();
const inFlightSaves = new Map();
const failedSaves = new Map();
const savedBytesByFileId = new Map();
const remoteActiveSongs = new Map();

let pending = Promise.resolve();
let persistRequested = false;
let channel = null;
let activePlaybackDriveFileId = '';
let activeHeartbeatTimer = null;
let lifecycleListenersBound = false;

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

function cacheRequestKey(request) {
  return typeof request === 'string' ? request : request?.url || '';
}

// Cross-tab safety relies on Web Locks (including iOS Safari 15.4+); the fallback is per-tab only.
function serialized(task) {
  const run = () => globalThis.navigator?.locks?.request
    ? navigator.locks.request('sisic-offline-storage', task)
    : task();
  const result = pending.then(run, run);
  pending = result.catch(() => {});
  return result;
}

function getOfflineLocalStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function readStoredActiveSongs(now = Date.now()) {
  const storage = getOfflineLocalStorage();
  if (!storage?.getItem) return {};
  try {
    const raw = storage.getItem(ACTIVE_SONGS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const valid = {};
    for (const [tabId, entry] of Object.entries(parsed)) {
      const fileId = typeof entry?.fileId === 'string' ? entry.fileId : '';
      const updatedAt = Number(entry?.updatedAt);
      if (fileId && Number.isFinite(updatedAt) && now - updatedAt <= ACTIVE_SONG_TTL_MS) {
        valid[tabId] = { fileId, updatedAt };
      }
    }
    return valid;
  } catch {
    return {};
  }
}

function writeStoredActiveSong(fileId, now = Date.now()) {
  const storage = getOfflineLocalStorage();
  if (!storage?.setItem) return;
  try {
    const current = readStoredActiveSongs(now);
    if (fileId) {
      current[OFFLINE_TAB_ID] = { fileId, updatedAt: now };
    } else {
      delete current[OFFLINE_TAB_ID];
    }
    if (Object.keys(current).length > 0) {
      storage.setItem(ACTIVE_SONGS_STORAGE_KEY, JSON.stringify(current));
    } else {
      storage.removeItem?.(ACTIVE_SONGS_STORAGE_KEY);
    }
  } catch {
    // Ignore storage unavailability or quota failures when recording active playback.
  }
}

function handleChannelMessage(event) {
  const data = event?.data;
  if (data && typeof data === 'object' && data.type === 'active-song') {
    const remoteTabId = typeof data.tabId === 'string' ? data.tabId : '';
    if (!remoteTabId || remoteTabId === OFFLINE_TAB_ID) return;
    if (data.fileId) {
      remoteActiveSongs.set(remoteTabId, {
        fileId: String(data.fileId),
        updatedAt: Number(data.updatedAt) || Date.now(),
      });
    } else {
      remoteActiveSongs.delete(remoteTabId);
    }
    return;
  }
  const changedId = typeof data === 'string' && data !== 'changed' ? data : '';
  if (changedId) savedBytesByFileId.delete(changedId);
  else savedBytesByFileId.clear();
  notifyListeners(changedId);
}

function bindLifecycleCleanup() {
  if (lifecycleListenersBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  lifecycleListenersBound = true;
  const clearOnExit = event => {
    if (event?.type === 'pagehide' && event.persisted) return;
    stopActiveHeartbeat();
    publishActiveOfflineSong('');
  };
  window.addEventListener('pagehide', clearOnExit);
  window.addEventListener('beforeunload', clearOnExit);
  window.addEventListener('pageshow', () => {
    if (activePlaybackDriveFileId) setActiveOfflineSong({ driveFileId: activePlaybackDriveFileId });
  });
}

function ensureChannel() {
  if (!channel && typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel('sisic-offline-changes');
      channel.unref?.();
      channel.onmessage = handleChannelMessage;
    } catch {
      channel = null;
    }
  }
  bindLifecycleCleanup();
  return channel;
}

function stopActiveHeartbeat() {
  if (activeHeartbeatTimer) {
    clearInterval(activeHeartbeatTimer);
    activeHeartbeatTimer = null;
  }
}

function publishActiveOfflineSong(fileId) {
  const now = Date.now();
  writeStoredActiveSong(fileId, now);
  ensureChannel()?.postMessage({
    type: 'active-song',
    tabId: OFFLINE_TAB_ID,
    fileId: fileId || '',
    updatedAt: now,
  });
}

function getProtectedOfflineFileIds(extraIds = []) {
  const now = Date.now();
  const protectedIds = new Set(extraIds.filter(Boolean));
  if (activePlaybackDriveFileId) protectedIds.add(activePlaybackDriveFileId);
  for (const [tabId, entry] of remoteActiveSongs.entries()) {
    if (!entry?.fileId || now - entry.updatedAt > ACTIVE_SONG_TTL_MS) {
      remoteActiveSongs.delete(tabId);
    } else {
      protectedIds.add(entry.fileId);
    }
  }
  for (const entry of Object.values(readStoredActiveSongs(now))) {
    if (entry?.fileId) protectedIds.add(entry.fileId);
  }
  return protectedIds;
}

function notifyListeners(fileId = '') {
  for (const listener of listeners) {
    try { listener(fileId); } catch { /* A UI subscriber must not interrupt storage. */ }
  }
}

function changed(fileId = '') {
  notifyListeners(fileId);
  ensureChannel()?.postMessage(fileId || 'changed');
}

export function subscribeOffline(listener) {
  ensureChannel();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Records the driveFileId currently playing across tabs so LRU eviction never removes it. */
export function setActiveOfflineSong(song) {
  activePlaybackDriveFileId = song?.driveFileId || '';
  publishActiveOfflineSong(activePlaybackDriveFileId);
  stopActiveHeartbeat();
  if (activePlaybackDriveFileId) {
    activeHeartbeatTimer = setInterval(() => {
      if (activePlaybackDriveFileId) publishActiveOfflineSong(activePlaybackDriveFileId);
    }, ACTIVE_SONG_HEARTBEAT_MS);
    activeHeartbeatTimer.unref?.();
  }
}

export function getActiveOfflineDriveFileId() {
  return activePlaybackDriveFileId;
}

export function formatOfflineBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num < 0) return '—';
  if (num === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = num;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 || unitIndex < 2 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

async function readMetadata(cache, fileId) {
  if (!cache?.match) return null;
  const response = await cache.match(metadataUrl(fileId));
  return response ? response.json() : null;
}

async function writeMetadata(cache, metadata) {
  if (!cache?.put) return;
  await cache.put(metadataUrl(metadata.driveFileId), new Response(JSON.stringify(metadata), {
    headers: { 'Content-Type': 'application/json' },
  }));
}

async function allMetadata(cache) {
  if (!cache?.keys) return [];
  const requests = await cache.keys();
  return (await Promise.all(requests.map(async request => {
    const response = await cache.match(cacheRequestKey(request));
    return response ? response.json().catch(() => null) : null;
  }))).filter(Boolean);
}

async function cleanupOfflineEntry(audio, metadata, fileId) {
  if (!fileId) return false;
  const deletedAudio = audio?.delete ? await audio.delete(offlineAudioUrl(fileId)).catch(() => false) : false;
  if (metadata?.delete) await metadata.delete(metadataUrl(fileId)).catch(() => false);
  savedBytesByFileId.delete(fileId);
  return Boolean(deletedAudio);
}

/** Validates cached offline audio headers, metadata completeness, and optional blob byte length. */
export function isValidOfflineResponse(response, entry = null, { blobSize = null } = {}) {
  if (!response || !response.ok || response.status !== 200) return false;
  const contentType = String(response.headers?.get?.('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('audio/')) return false;

  if (entry) {
    if (entry.complete === false || entry.status === 'saving') return false;
    if (entry.bytes !== undefined && (!Number.isFinite(Number(entry.bytes)) || Number(entry.bytes) <= 0)) {
      return false;
    }
  }

  const rawLength = response.headers?.get?.('Content-Length');
  const hasLengthHeader = rawLength !== null && rawLength !== undefined && String(rawLength).trim() !== '';
  const declaredBytes = hasLengthHeader ? Number(rawLength) : NaN;
  if (hasLengthHeader) {
    if (!Number.isFinite(declaredBytes) || declaredBytes <= 0) return false;
    if (entry && Number(entry.bytes) > 0 && declaredBytes !== Number(entry.bytes)) return false;
  }

  if (blobSize !== null) {
    if (!Number.isFinite(blobSize) || blobSize <= 0) return false;
    if (hasLengthHeader && blobSize !== declaredBytes) return false;
    if (entry && Number(entry.bytes) > 0 && blobSize !== Number(entry.bytes)) return false;
  }

  return true;
}

/** Computes the effective offline budget, clamping below browser storage quota on smaller devices (e.g. iOS Safari). */
export function computeEffectiveOfflineBudget({
  budget = DEFAULT_OFFLINE_BUDGET,
  estimate = null,
  offlineBytes = 0,
} = {}) {
  if (!Number.isFinite(budget) || budget < 0) return 0;
  const quota = Number(estimate?.quota);
  if (!Number.isFinite(quota) || quota <= 0) return budget;
  const rawUsage = Number(estimate?.usage);
  const usage = Number.isFinite(rawUsage) && rawUsage >= 0 ? rawUsage : 0;
  const currentOffline = Math.max(0, Number(offlineBytes) || 0);
  const otherUsage = Math.max(0, usage - currentOffline);
  const reserve = quota >= QUOTA_RESERVE_THRESHOLD_BYTES
    ? Math.min(QUOTA_RESERVE_MAX_BYTES, Math.floor(quota * 0.1))
    : 0;
  const quotaCap = Math.max(0, quota - reserve - otherUsage);
  return Math.min(budget, quotaCap);
}

/** Selects least-recently-played offline entries to evict while protecting any active/excluded file IDs. */
export function selectOfflineEvictions(entries, incomingBytes, budget = DEFAULT_OFFLINE_BUDGET, { protectedFileIds = [] } = {}) {
  const protectedSet = new Set([...protectedFileIds].filter(Boolean));
  const incoming = Math.max(0, Number(incomingBytes) || 0);
  const normalized = entries.map(entry => ({
    ...entry,
    bytes: Math.max(0, Number(entry?.bytes) || 0),
  }));
  let total = normalized.reduce((sum, entry) => sum + entry.bytes, 0) + incoming;
  const result = [];
  const sorted = [...normalized].sort((a, b) => {
    const aTime = Number(a.lastPlayedAt || a.savedAt) || 0;
    const bTime = Number(b.lastPlayedAt || b.savedAt) || 0;
    if (aTime !== bTime) return aTime - bTime;
    return (Number(a.savedAt) || 0) - (Number(b.savedAt) || 0);
  });
  for (const entry of sorted) {
    if (total <= budget) break;
    if (protectedSet.has(entry.driveFileId)) continue;
    result.push(entry);
    total -= entry.bytes;
  }
  return result;
}

export async function estimateOfflineStorage() {
  return globalThis.navigator?.storage?.estimate?.() ?? null;
}

export async function getOfflineStorageSummary({ budget = DEFAULT_OFFLINE_BUDGET } = {}) {
  let offlineBytes = 0;
  let songCount = 0;
  if (globalThis.caches) {
    try {
      const metadata = await caches.open(META_CACHE);
      const entries = (await allMetadata(metadata)).filter(entry => entry?.complete !== false && entry?.status !== 'saving');
      for (const entry of entries) {
        const bytes = Math.max(0, Number(entry?.bytes) || 0);
        if (bytes > 0) {
          offlineBytes += bytes;
          songCount += 1;
        }
      }
    } catch {
      // Cache storage unavailable.
    }
  }
  const estimate = await estimateOfflineStorage().catch(() => null);
  const persisted = await globalThis.navigator?.storage?.persisted?.().catch(() => null) ?? null;
  const effectiveBudget = computeEffectiveOfflineBudget({ budget, estimate, offlineBytes });
  const quota = Number.isFinite(Number(estimate?.quota)) ? Number(estimate.quota) : null;
  const usage = Number.isFinite(Number(estimate?.usage)) ? Number(estimate.usage) : null;
  return {
    offlineBytes,
    songCount,
    budget: effectiveBudget,
    configuredBudget: budget,
    quota,
    usage,
    persisted,
  };
}

/** Synchronous snapshot of a song's current offline state for UI rendering. */
export function getOfflineState(song) {
  const fileId = song?.driveFileId || '';
  if (!fileId) return { status: 'idle', loaded: 0, total: null, progress: null, bytes: 0, error: '' };

  const active = inFlightSaves.get(fileId);
  if (active) {
    const progress = active.total > 0 ? Math.min(100, Math.round((active.loaded / active.total) * 100)) : null;
    return { status: 'saving', loaded: active.loaded, total: active.total, progress, bytes: 0, error: '' };
  }

  const failure = failedSaves.get(fileId);
  if (failure) {
    return { status: 'failed', loaded: 0, total: null, progress: null, bytes: 0, error: failure.error, operation: failure.operation };
  }

  if (savedBytesByFileId.has(fileId)) {
    return { status: 'saved', loaded: 0, total: null, progress: 100, bytes: savedBytesByFileId.get(fileId) || 0, error: '' };
  }

  return { status: 'idle', loaded: 0, total: null, progress: null, bytes: 0, error: '' };
}

/** Compares two UI offline state snapshots for equality. */
export function sameOfflineState(a, b) {
  return a.status === b.status && a.loaded === b.loaded && a.total === b.total && a.progress === b.progress && a.bytes === b.bytes && a.error === b.error && a.operation === b.operation;
}

/** Runs the offline cache action matching a song's current UI status. */
export async function toggleOfflineAction(song, status) {
  if (status === 'saved') return removeOffline(song);
  if (status === 'failed') return retryOffline(song);
  return saveOffline(song);
}

/** Resolves a UI failed state after an offline action throws. */
export function offlineStateAfterError(song, error) {
  const current = getOfflineState(song);
  if (current.status === 'failed') return current;
  return {
    status: 'failed',
    loaded: 0,
    total: null,
    progress: null,
    bytes: 0,
    error: formatStorageError(error, 'Could not update offline storage.'),
  };
}

/** Shared UI labels and status text for offline states across SongCard and SongInfoPanel. */
export function offlineStatusDetails(state) {
  const status = state?.status || 'idle';
  if (status === 'saving') {
    const hasProgress = Number.isFinite(state.progress);
    const hasTotals = Number(state.total) > 0;
    return {
      status,
      actionLabel: hasProgress ? `Saving ${state.progress}%` : 'Saving…',
      badgeText: hasProgress ? `Saving ${state.progress}%` : 'Saving offline…',
      badgeTitle: hasTotals
        ? `Saving offline: ${formatOfflineBytes(state.loaded)} / ${formatOfflineBytes(state.total)}`
        : 'Saving offline…',
      busy: true,
      failed: false,
    };
  }
  if (status === 'saved') {
    const sizeText = Number(state.bytes) > 0 ? formatOfflineBytes(state.bytes) : '';
    return {
      status,
      actionLabel: 'Remove offline',
      badgeText: 'Available offline',
      badgeTitle: sizeText ? `Available offline (${sizeText})` : 'Available offline',
      busy: false,
      failed: false,
    };
  }
  if (status === 'failed') {
    return {
      status,
      actionLabel: 'Retry offline',
      badgeText: 'Offline failed',
      badgeTitle: state.error || 'Could not update offline storage.',
      busy: false,
      failed: true,
    };
  }
  return {
    status: 'idle',
    actionLabel: 'Save offline',
    badgeText: '',
    badgeTitle: '',
    busy: false,
    failed: false,
  };
}

export async function isOffline(song) {
  if (!song?.driveFileId || !globalThis.caches) return false;
  const fileId = song.driveFileId;
  return serialized(async () => {
    const audio = await caches.open(OFFLINE_AUDIO_CACHE);
    const response = await audio.match(offlineAudioUrl(fileId));
    if (!response) {
      savedBytesByFileId.delete(fileId);
      return false;
    }
    const metadata = await caches.open(META_CACHE).catch(() => null);
    const entry = await readMetadata(metadata, fileId).catch(() => null);
    if (!isValidOfflineResponse(response, entry)) {
      if (await cleanupOfflineEntry(audio, metadata, fileId)) changed(fileId);
      return false;
    }
    const knownBytes = Number(entry?.bytes) || Number(response.headers?.get?.('Content-Length')) || 0;
    savedBytesByFileId.set(fileId, knownBytes);
    return true;
  });
}

export async function getOfflinePlaybackUrl(song) {
  if (!song?.driveFileId || !globalThis.caches) return null;
  const fileId = song.driveFileId;
  return serialized(async () => {
    const audio = await caches.open(OFFLINE_AUDIO_CACHE);
    const metadata = await caches.open(META_CACHE).catch(() => null);
    const url = offlineAudioUrl(fileId);
    const response = await audio.match(url);
    if (!response) {
      savedBytesByFileId.delete(fileId);
      return null;
    }
    const entry = await readMetadata(metadata, fileId).catch(() => null);
    if (!isValidOfflineResponse(response, entry)) {
      if (await cleanupOfflineEntry(audio, metadata, fileId)) changed(fileId);
      return null;
    }
    let blobSize = null;
    if (typeof response.blob === 'function') {
      try {
        const blob = await response.clone().blob();
        blobSize = blob.size;
      } catch {
        if (await cleanupOfflineEntry(audio, metadata, fileId)) changed(fileId);
        return null;
      }
    }
    if (!isValidOfflineResponse(response, entry, { blobSize })) {
      if (await cleanupOfflineEntry(audio, metadata, fileId)) changed(fileId);
      return null;
    }
    savedBytesByFileId.set(fileId, Number(entry?.bytes) || blobSize || 0);
    if (entry && metadata?.put) {
      await writeMetadata(metadata, { ...entry, lastPlayedAt: Date.now() }).catch(() => {});
    }
    return url;
  });
}

export async function removeOffline(song) {
  if (!song?.driveFileId) return;
  const fileId = song.driveFileId;
  if (!globalThis.caches) {
    const error = new Error('Offline storage is unavailable in this browser.');
    failedSaves.set(fileId, { operation: 'remove', error: formatStorageError(error, 'Offline storage is unavailable in this browser.') });
    notifyListeners(fileId);
    throw error;
  }
  failedSaves.delete(fileId);
  return serialized(async () => {
    try {
      const audio = await caches.open(OFFLINE_AUDIO_CACHE);
      const metadata = await caches.open(META_CACHE);
      await cleanupOfflineEntry(audio, metadata, fileId);
      changed(fileId);
    } catch (error) {
      failedSaves.set(fileId, { operation: 'remove', error: formatStorageError(error, 'Could not remove offline copy.') });
      notifyListeners(fileId);
      throw error;
    }
  });
}

export function cancelOffline(song) {
  const fileId = song?.driveFileId;
  if (!fileId) return false;
  const active = inFlightSaves.get(fileId);
  if (!active || active.committed) return false;
  active.userAborted = true;
  active.abortController.abort();
  return true;
}

function createAbortError(message = 'Offline download was cancelled.') {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

async function readAudioBlob(response, { expectedBytes = NaN, maxBytes = Infinity, signal, onChunk } = {}) {
  const contentType = String(response.headers?.get?.('Content-Type') || '').split(';')[0].trim() || 'audio/mpeg';
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw createAbortError();
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw createAbortError();
        }
        if (value && value.byteLength > 0) {
          loaded += value.byteLength;
          if (loaded > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error('This song exceeds the offline storage budget.');
          }
          chunks.push(value);
          onChunk?.(loaded, Number.isFinite(expectedBytes) && expectedBytes > 0 ? expectedBytes : null);
        }
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }
    return new Blob(chunks, { type: contentType });
  }
  const blob = await response.blob();
  if (signal?.aborted) throw createAbortError();
  return blob;
}

export async function saveOffline(
  song,
  {
    budget = DEFAULT_OFFLINE_BUDGET,
    signal,
    onProgress,
    activeDriveFileId,
    streamUrl: explicitStreamUrl,
  } = {},
) {
  if (!song?.driveFileId) throw new Error('This song has no Drive audio to save.');
  if (signal?.aborted) throw createAbortError();
  const fileId = song.driveFileId;
  if (!globalThis.caches) {
    const error = new Error('Offline storage is unavailable in this browser.');
    failedSaves.set(fileId, { operation: 'save', error: formatStorageError(error, 'Offline storage is unavailable in this browser.') });
    notifyListeners(fileId);
    throw error;
  }
  if (!Number.isFinite(budget) || budget < 0) {
    const error = new Error('Invalid offline storage budget.');
    failedSaves.set(fileId, { operation: 'save', error: formatStorageError(error, 'Invalid offline storage budget.') });
    notifyListeners(fileId);
    throw error;
  }
  const existingSave = inFlightSaves.get(fileId);
  if (existingSave) {
    if (onProgress) existingSave.progressCallbacks.add(onProgress);
    return existingSave.promise;
  }

  failedSaves.delete(fileId);

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const state = {
    abortController: controller,
    userAborted: false,
    loaded: 0,
    total: Number(song.size) > 0 ? Number(song.size) : null,
    progressCallbacks: new Set(onProgress ? [onProgress] : []),
    promise: null,
  };
  let lastProgressNotify = 0;

  const emitProgress = (loaded, total, force = false) => {
    state.loaded = loaded;
    if (total > 0) state.total = total;
    for (const cb of state.progressCallbacks) {
      try { cb({ loaded, total: state.total }); } catch { /* Ignore UI progress callback errors. */ }
    }
    const now = Date.now();
    if (force || now - lastProgressNotify >= PROGRESS_NOTIFY_INTERVAL_MS) {
      lastProgressNotify = now;
      notifyListeners(fileId);
    }
  };

  const run = (async () => {
    if (await isOffline(song)) {
      if (controller.signal.aborted) throw createAbortError();
      notifyListeners(fileId);
      return;
    }
    if (controller.signal.aborted) throw createAbortError();
    notifyListeners(fileId);

    // Resolve stream URL & download OUTSIDE the storage lock so playback of already-cached songs is never blocked.
    let streamUrl = explicitStreamUrl;
    if (!streamUrl) {
      const { resolveDrivePlaybackUrl } = await import('./playbackSource.js');
      streamUrl = await resolveDrivePlaybackUrl(song, controller.signal);
    }
    if (controller.signal.aborted) throw createAbortError();

    const response = await fetch(streamUrl, { cache: 'no-store', signal: controller.signal });
    const contentType = String(response.headers?.get?.('Content-Type') || '').split(';')[0].trim();
    if (!response.ok || response.status !== 200 || !contentType.toLowerCase().startsWith('audio/')) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('Could not download this song for offline playback.');
    }

    const rawDeclared = response.headers?.get?.('Content-Length');
    const hasDeclaredLength = rawDeclared !== null && rawDeclared !== undefined && String(rawDeclared).trim() !== '';
    const declaredBytes = hasDeclaredLength ? Number(rawDeclared) : NaN;
    if (hasDeclaredLength && (!Number.isFinite(declaredBytes) || declaredBytes <= 0)) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('The audio download has an invalid size.');
    }
    if (Number.isFinite(declaredBytes) && declaredBytes > budget) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('This song exceeds the offline storage budget.');
    }
    if (Number.isFinite(declaredBytes) && declaredBytes > 0) {
      emitProgress(0, declaredBytes, true);
    }

    const blob = await readAudioBlob(response, {
      expectedBytes: declaredBytes,
      maxBytes: budget,
      signal: controller.signal,
      onChunk: (loaded, total) => emitProgress(loaded, total, false),
    });

    if (controller.signal.aborted) throw createAbortError();
    if (!blob.size || blob.size > budget || (Number.isFinite(declaredBytes) && declaredBytes > 0 && blob.size !== declaredBytes)) {
      throw new Error('The audio download is incomplete or exceeds the offline storage budget.');
    }
    emitProgress(blob.size, blob.size, true);

    return serialized(async () => {
      if (controller.signal.aborted) throw createAbortError();
      const audio = await caches.open(OFFLINE_AUDIO_CACHE);
      const metadata = await caches.open(META_CACHE);
      const url = offlineAudioUrl(fileId);
      const existingResponse = await audio.match(url);
      const existingEntry = await readMetadata(metadata, fileId).catch(() => null);
      if (existingResponse && isValidOfflineResponse(existingResponse, existingEntry)) {
        if (controller.signal.aborted) throw createAbortError();
        savedBytesByFileId.set(fileId, Number(existingEntry?.bytes) || blob.size);
        return;
      }

      if (!persistRequested) {
        persistRequested = true;
        const alreadyPersisted = await globalThis.navigator?.storage?.persisted?.().catch(() => false);
        if (!alreadyPersisted) {
          await globalThis.navigator?.storage?.persist?.().catch(() => false);
        }
      }

      if (controller.signal.aborted) throw createAbortError();

      const rawEntries = await allMetadata(metadata);
      const entries = [];
      let evictedAny = false;
      for (const entry of rawEntries) {
        if (!entry?.driveFileId) continue;
        if (entry.complete === false || entry.status === 'saving') {
          if (controller.signal.aborted) {
            if (evictedAny) changed();
            throw createAbortError();
          }
          evictedAny = await cleanupOfflineEntry(audio, metadata, entry.driveFileId) || evictedAny;
          continue;
        }
        entries.push(entry);
      }

      const cleanEntries = entries.filter(item => item.driveFileId !== fileId);
      const offlineBytes = cleanEntries.reduce((sum, entry) => sum + Math.max(0, Number(entry.bytes) || 0), 0);
      const estimate = await estimateOfflineStorage().catch(() => null);
      const effectiveBudget = computeEffectiveOfflineBudget({ budget, estimate, offlineBytes });

      if (controller.signal.aborted) {
        if (evictedAny) changed();
        throw createAbortError();
      }

      if (blob.size > effectiveBudget) {
        if (evictedAny) changed();
        const isQuotaTight = effectiveBudget < budget;
        const quotaError = Object.assign(
          new Error(isQuotaTight ? QUOTA_EXCEEDED_MESSAGE : 'This song exceeds the offline storage budget.'),
          isQuotaTight ? { name: 'QuotaExceededError', isQuotaExceeded: true } : {},
        );
        if (isQuotaTight) notifyStorageQuotaExceeded(quotaError);
        throw quotaError;
      }

      const getProtectedIds = () => getProtectedOfflineFileIds([fileId, activeDriveFileId]);
      let remainingEntries = [...cleanEntries];

      const evictToBudget = async (forceOne = false) => {
        try {
          while (true) {
            const protectedFileIds = getProtectedIds();
            const currentBytes = remainingEntries.reduce((sum, entry) => sum + Math.max(0, Number(entry.bytes) || 0), 0);
            if (!forceOne && currentBytes + blob.size <= effectiveBudget) break;
            const evictions = selectOfflineEvictions(remainingEntries, blob.size, effectiveBudget, { protectedFileIds });
            const selectedIds = new Set(evictions.map(item => item.driveFileId));
            const remainingBytes = remainingEntries.filter(item => !selectedIds.has(item.driveFileId))
              .reduce((sum, entry) => sum + Math.max(0, Number(entry.bytes) || 0), 0);
            if (remainingBytes + blob.size > effectiveBudget) throw new Error(
              protectedFileIds.size > 1
                ? 'Not enough offline storage space without removing the currently playing song.'
                : 'This song exceeds the offline storage budget.',
            );
            const candidates = evictions.length ? evictions : selectOfflineEvictions(remainingEntries, 0, 0, { protectedFileIds });
            const victim = candidates[0];
            if (!victim) throw new Error(protectedFileIds.size > 1
              ? 'Not enough offline storage space without removing the currently playing song.'
              : 'This song exceeds the offline storage budget.');
            if (getProtectedIds().has(victim.driveFileId)) continue;
            evictedAny = await cleanupOfflineEntry(audio, metadata, victim.driveFileId) || evictedAny;
            remainingEntries = remainingEntries.filter(item => item.driveFileId !== victim.driveFileId);
            forceOne = false;
          }
        } finally {
          if (evictedAny) changed();
        }
      };

      // Check feasibility without deleting anything before the new copy is written.
      const planned = selectOfflineEvictions(remainingEntries, blob.size, effectiveBudget, { protectedFileIds: getProtectedIds() });
      const plannedIds = new Set(planned.map(item => item.driveFileId));
      const bytesAfterEviction = remainingEntries.filter(item => !plannedIds.has(item.driveFileId))
        .reduce((sum, entry) => sum + Math.max(0, Number(entry.bytes) || 0), 0);
      if (bytesAfterEviction + blob.size > effectiveBudget) {
        throw new Error(getProtectedIds().size > 1
          ? 'Not enough offline storage space without removing the currently playing song.'
          : 'This song exceeds the offline storage budget.');
      }

      const now = Date.now();
      const pendingMeta = {
        songKey: getSongKey(song),
        driveFileId: fileId,
        bytes: blob.size,
        savedAt: now,
        lastPlayedAt: now,
        complete: false,
        status: 'saving',
      };

      const audioHeaders = {
        'Content-Type': contentType || blob.type || 'audio/mpeg',
        'Content-Length': String(blob.size),
      };

      try {
        if (controller.signal.aborted) throw createAbortError();
        await writeMetadata(metadata, pendingMeta);
        try {
          await audio.put(url, new Response(blob, { headers: audioHeaders }));
        } catch (putError) {
          if (controller.signal.aborted) throw createAbortError();
          if (!isQuotaExceededError(putError)) throw putError;
          if (!remainingEntries.some(entry => !getProtectedIds().has(entry.driveFileId))) throw putError;
          await evictToBudget(true);
          if (controller.signal.aborted) throw createAbortError();
          await audio.put(url, new Response(blob, { headers: audioHeaders }));
        }
        if (controller.signal.aborted) throw createAbortError();
        await writeMetadata(metadata, { ...pendingMeta, complete: true, status: 'saved' });
        if (controller.signal.aborted) throw createAbortError();
        state.committed = true;
        await evictToBudget();
      } catch (writeError) {
        await cleanupOfflineEntry(audio, metadata, fileId);
        if (writeError?.name === 'AbortError' || controller.signal.aborted) {
          throw createAbortError();
        }
        if (isQuotaExceededError(writeError)) {
          notifyStorageQuotaExceeded(writeError);
          throw Object.assign(new Error(QUOTA_EXCEEDED_MESSAGE), {
            name: 'QuotaExceededError',
            isQuotaExceeded: true,
            cause: writeError,
          });
        }
        throw writeError;
      }

      savedBytesByFileId.set(fileId, blob.size);
      failedSaves.delete(fileId);
      changed(fileId);
    });
  })();

  state.promise = run.catch(error => {
    if (state.userAborted) {
      failedSaves.delete(fileId);
    } else if (error?.name !== 'AbortError' || !signal?.aborted) {
      failedSaves.set(fileId, { operation: 'save', error: formatStorageError(error, 'Could not update offline storage.') });
    }
    throw error;
  }).finally(() => {
    signal?.removeEventListener('abort', onExternalAbort);
    if (inFlightSaves.get(fileId) === state) {
      inFlightSaves.delete(fileId);
    }
    notifyListeners(fileId);
  });

  inFlightSaves.set(fileId, state);
  return state.promise;
}

export async function retryOffline(song, options = {}) {
  const operation = failedSaves.get(song?.driveFileId)?.operation;
  return operation === 'remove' ? removeOffline(song) : saveOffline(song, options);
}

function isAbortOrAuthOrNetworkError(error, driveService, message) {
  if (error?.name === 'AbortError' || error?.name === 'AuthenticationError') return true;
  if (Number(error?.status) === 401) return true;
  if (driveService && !driveService.isAuthenticated) return true;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  return /network|failed to fetch|offline|unauthorized|401/i.test(message);
}

/**
 * Flushes pending Drive outbox operations in batches to minimise Drive API calls.
 * Defers when offline or unauthenticated, and stops early on auth/network errors.
 */
export async function flushOfflineOutbox({
  syncOutbox = [],
  isOnline = true,
  isAuthenticated = false,
  driveAuthenticated = false,
  driveFolderId = '',
  onlineRetryIds = new Set(),
  now = Date.now(),
  isSyncRetryReady,
  syncRetryDelayMs,
  claimSyncOutbox,
  updateSyncOutbox,
  updateSongPipelineStatus,
  playbackLogSyncer,
  driveService,
  getPlaylistSnapshotForDrive,
  excludePlaylistKeys = [],
  errorMessage = error => (error instanceof Error ? error.message : String(error || 'Sync failed.')),
  isCancelled = () => false,
} = {}) {
  if (!isOnline || !isAuthenticated || !driveAuthenticated || !driveFolderId) {
    return { flushed: 0, failed: 0, deferred: true };
  }

  const ready = syncOutbox
    .filter(item => (item.status === 'queued' && (isSyncRetryReady(item) || onlineRetryIds.has(item.opId)))
      || (item.status === 'processing' && !(Number(item.leaseUntil) > now)))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

  if (!ready.length) return { flushed: 0, failed: 0, deferred: false };

  let flushed = 0;
  let failed = 0;
  let stoppedEarly = false;

  const markRequeued = async (operations, error) => {
    const message = errorMessage(error);
    for (const op of operations) {
      const attempts = Number(op.attempts || 0) + 1;
      await updateSyncOutbox(op.opId, {
        status: 'queued',
        attempts,
        error: message,
        nextAttemptAt: new Date(Date.now() + syncRetryDelayMs(attempts)).toISOString(),
        leaseUntil: 0,
      }, op.claimId);
      if (['song', 'song-metadata'].includes(op.entityType) && updateSongPipelineStatus) {
        await updateSongPipelineStatus(op.entityKey, { syncStatus: 'queued' });
      }
      failed += 1;
    }
    if (isAbortOrAuthOrNetworkError(error, driveService, message)) {
      stoppedEarly = true;
    }
  };

  const claimBatch = async candidates => {
    const claimed = [];
    for (const candidate of candidates) {
      if (isCancelled()) break;
      onlineRetryIds.delete(candidate.opId);
      const op = await claimSyncOutbox(candidate.opId);
      if (op) claimed.push(op);
    }
    return claimed;
  };

  // 1. Batch playback events into ONE Drive log write.
  const playbackCandidates = ready.filter(item => item.entityType === 'playback-event').slice(0, 25);
  if (playbackCandidates.length && !isCancelled() && !stoppedEarly) {
    const claimed = await claimBatch(playbackCandidates);
    if (claimed.length) {
      try {
        await playbackLogSyncer.submit(claimed.map(op => op.payload));
        for (const op of claimed) {
          await updateSyncOutbox(op.opId, { status: 'done', error: '', leaseUntil: 0 }, op.claimId);
          flushed += 1;
        }
      } catch (error) {
        await markRequeued(claimed, error);
      }
    }
  }

  // 2. Batch import/song index writes into ONE sisic-imports.json mutation.
  const importCandidates = ready.filter(item => !['playback-event', 'song-metadata', 'playlist-index', 'playlist-delete'].includes(item.entityType)).slice(0, 10);
  if (importCandidates.length && !isCancelled() && !stoppedEarly) {
    const claimed = await claimBatch(importCandidates);
    if (claimed.length) {
      try {
        await driveService.mutateJsonIndex(driveFolderId, 'sisic-imports.json', 'imports', [], imports => {
          const byKey = new Map(imports.filter(item => item.entityKey).map(item => [item.entityKey, item]));
          const stamp = new Date().toISOString();
          for (const op of claimed) {
            byKey.set(op.entityKey, {
              ...op.payload,
              entityKey: op.entityKey,
              updatedAt: stamp,
            });
          }
          return [...byKey.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        });
        for (const op of claimed) {
          await updateSyncOutbox(op.opId, { status: 'done', error: '', leaseUntil: 0 }, op.claimId);
          if (op.entityType === 'song' && updateSongPipelineStatus) {
            await updateSongPipelineStatus(op.entityKey, { syncStatus: 'done' });
          }
          flushed += 1;
        }
      } catch (error) {
        await markRequeued(claimed, error);
      }
    }
  }

  // 3. Coalesce redundant playlist-index writes into ONE Drive write.
  const playlistIndexCandidates = ready.filter(item => item.entityType === 'playlist-index');
  if (playlistIndexCandidates.length && !isCancelled() && !stoppedEarly) {
    const claimed = await claimBatch(playlistIndexCandidates);
    if (claimed.length) {
      try {
        const playlistsForDrive = await getPlaylistSnapshotForDrive({ excludePlaylistKeys });
        await saveMyPlaylists({ driveService, folderId: driveFolderId, playlists: playlistsForDrive });
        for (const op of claimed) {
          await updateSyncOutbox(op.opId, { status: 'done', error: '', leaseUntil: 0 }, op.claimId);
          flushed += 1;
        }
      } catch (error) {
        await markRequeued(claimed, error);
      }
    }
  }

  // 4. Process song-metadata and playlist-delete operations sequentially (capped per pass).
  const singleCandidates = ready
    .filter(item => item.entityType === 'song-metadata' || item.entityType === 'playlist-delete')
    .slice(0, 5);
  for (const candidate of singleCandidates) {
    if (isCancelled() || stoppedEarly) break;
    onlineRetryIds.delete(candidate.opId);
    const operation = await claimSyncOutbox(candidate.opId);
    if (!operation) continue;
    try {
      if (operation.entityType === 'song-metadata') {
        await driveService.updateSongMetadata(
          driveFolderId,
          operation.payload.song || { songKey: operation.entityKey },
          operation.payload.updates || {},
        );
      } else {
        const playlistsForDrive = await getPlaylistSnapshotForDrive({
          excludePlaylistKeys: [...excludePlaylistKeys, operation.entityKey],
        });
        await saveMyPlaylists({ driveService, folderId: driveFolderId, playlists: playlistsForDrive });
      }
      await updateSyncOutbox(operation.opId, { status: 'done', error: '', leaseUntil: 0 }, operation.claimId);
      if (operation.entityType === 'song-metadata' && updateSongPipelineStatus) {
        await updateSongPipelineStatus(operation.entityKey, { syncStatus: 'done' });
      }
      flushed += 1;
    } catch (error) {
      await markRequeued([operation], error);
    }
  }

  return { flushed, failed, deferred: false, stoppedEarly };
}
