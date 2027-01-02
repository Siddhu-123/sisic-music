import {
  asSongRecord,
  canonicalAudioFilename,
  compareSongSimilarity,
  findSimilarSongMatch,
  getSongKey,
} from '../songIdentity.js';
import { MAX_PLAYBACK_LOG_EVENTS, PLAYBACK_LOG_SCHEMA_VERSION, mergePlaybackLog, sanitizeEvent, driveLogToEvents } from './playbackLogSync.js';
import { cleanImportedFilename } from '../importIdentity.js';
import { tokenExpiryFromResponse } from './driveAuth.js';
import { getKnownDurationSeconds } from './downloadPolicy.js';
import { getDriveAudioStreamUrl } from './driveStream.js';
import { sanitizeRhythm } from './djBeatMath.js';
import { mergeDriveIndexes, sameIndex } from './driveIndexMerge.js';
import { forgetHomeTaste } from './homeTaste.js';
import { clearIndexCopies, keepIndexCopy, packText, readIndexCopy, unpackText } from './indexCopies.js';
import { canActOnJob, jobNeedsRequesterDecision } from './jobOwnership.js';
import {
  isAuthBackendAvailable,
  isAuthWorkerConfigured,
  isSameOriginAuthAvailable,
  getStoredRefreshToken,
  exchangeCodeWithWorker,
  refreshAccessTokenWithWorker,
  clearStoredRefreshToken,
  revokeGoogleToken,
  clearPersistentRefreshToken,
} from './cloudflareAuth.js';
import { currentAccount, enterAccount, isSignedOut, noteAnyoneMayComeNext, rememberSignedOut, sessionName } from './accountStore.js';

// Full Drive access is required by default because the local worker and the
// browser may create and update the shared index files through different OAuth
// clients. Deployments using a unified OAuth client can override via VITE_GOOGLE_DRIVE_SCOPE.
const CONFIGURED_DRIVE_SCOPE = typeof import.meta !== 'undefined' && import.meta.env?.VITE_GOOGLE_DRIVE_SCOPE?.trim();
export const SCOPES = [
  CONFIGURED_DRIVE_SCOPE || 'https://www.googleapis.com/auth/drive',
].join(' ');

const TOKEN_STORAGE_KEY = 'sisic_access_token';
const EXPIRY_STORAGE_KEY = 'sisic_token_expiry';
const TOKEN_SCOPE_STORAGE_KEY = 'sisic_token_scope';
const TOKEN_VERSION_STORAGE_KEY = 'sisic_token_version';
const AUTH_HISTORY_STORAGE_KEY = 'sisic_drive_authorized';
const JOB_MIME_TYPE = 'application/json';
const SONG_INDEX_FILENAME = 'sisic-songs.json';
const QUEUE_INDEX_FILENAME = 'sisic-queue.json';
export const SOURCE_FEEDBACK_FILENAME = 'sisic-source-feedback.json';
const CANONICAL_QUEUE_STORAGE_MODE = 'canonical';
const DELETED_INDEX_FILENAME = 'sisic-deleted.json';
const DUPLICATE_INDEX_FILENAME = 'sisic-duplicates.json';
const PLAYLIST_INDEX_FILENAME = 'sisic-playlists.json';
const PLAYBACK_LOG_FILENAME = 'sisic-playback-log.json';
// What a start looks up on Drive: found with one listing instead of one each.
const START_FILENAMES = new Set([
  SONG_INDEX_FILENAME, QUEUE_INDEX_FILENAME, DELETED_INDEX_FILENAME, DUPLICATE_INDEX_FILENAME, PLAYLIST_INDEX_FILENAME, PLAYBACK_LOG_FILENAME,
  'sisic-lyrics.json', 'sisic-best-part.json', 'sisic-covers.json', 'sisic-styles.json', 'sisic-sound.json', 'sisic-grooves.bin', 'vectors-v4.json',
]);
const START_LISTING_MS = 15000;
// Two devices that both found no list each make one. Files made this close together are that; older copies are not touched.
const MADE_TOGETHER_MS = 2 * 60 * 1000;
// Drive's search finds a list, and also one that was merged into another and put in the trash while the merge is not finished.
const IN_USE = "(trashed=false or appProperties has { key='sisicMerging' and value='true' })";
const INDEX_FILE_FIELDS = 'files(id,name,createdTime,modifiedTime,appProperties,version,headRevisionId,trashed)';

/** The file every device uses when there are several of one name, and those to be merged into it. */
function chooseIndexFile(files, filename) {
  if (files.length < 2) return { file: files[0] || null, extras: [] };
  const time = (file, field) => Date.parse(file[field]) || 0;
  const byAge = [...files].sort((a, b) => time(a, 'createdTime') - time(b, 'createdTime') || (a.id < b.id ? -1 : 1));
  if (time(byAge.at(-1), 'createdTime') - time(byAge[0], 'createdTime') < MADE_TOGETHER_MS) return { file: byAge[0], extras: byAge.slice(1) };
  // Copies from long ago: the one the Mac worker uses too.
  const marked = files.filter(file => file.appProperties?.sisicIndexName === filename);
  return { file: (marked.length ? marked : files).reduce((a, b) => (time(b, 'modifiedTime') > time(a, 'modifiedTime') ? b : a)), extras: [] };
}
async function nameAfter(parts) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)));
  return `song-${Array.from(new Uint8Array(digest, 0, 16), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
// A copy uploaded for an import is used again only while it is young, and thrown away only when it is old. So nobody
// throws away what someone else is about to use.
const SOURCE_REUSE_MS = 12 * 60 * 60 * 1000;
const SOURCE_KEEP_MS = 24 * 60 * 60 * 1000;
const CLIENT_INSTANCE_STORAGE_KEY = 'sisic_client_instance_id';
const JOB_FILE_FIELDS = 'files(id,name,modifiedTime,appProperties)';
const ACTIVE_JOB_STATUSES = ['queued', 'downloading'];
const MAC_WORKER = 'mac-worker'; // how it signs the lists it writes
const revisionNumber = body => Number(body?.revision) || 0;
/**
 * One waiting download per song, the same one on every device. One the Mac has taken up, or that brings its own file,
 * is never left out; one that replaces a file goes before one that only fetches the song.
 */
function oneJobPerSong(queue) {
  const bySong = new Map();
  for (const job of queue.jobs || []) if (job.songKey && ACTIVE_JOB_STATUSES.includes(job.status)) bySong.set(job.songKey, [...(bySong.get(job.songKey) || []), job]);
  const extra = new Set();
  for (const jobs of bySong.values()) {
    if (jobs.length < 2) continue;
    const [, ...others] = jobs.sort((a, b) => (
      (b.status === 'downloading') - (a.status === 'downloading')
      || Boolean(b.sourceFileId) - Boolean(a.sourceFileId)
      || Boolean(b.replacementForFileId) - Boolean(a.replacementForFileId)
      || String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      || String(a.jobId).localeCompare(String(b.jobId))
    ));
    for (const job of others) if (job.status === 'queued' && !job.sourceFileId) extra.add(job);
  }
  return extra.size ? { ...queue, jobs: queue.jobs.filter(job => !extra.has(job)) } : queue;
}
/** What keeps a list in order after a merge. */
const tidyFor = filename => (filename === QUEUE_INDEX_FILENAME ? oneJobPerSong : list => list);
const AUDIO_FILE_FIELDS = 'files(id,name,mimeType,size,modifiedTime,appProperties)';
const FILE_METADATA_FIELDS = 'id,name,mimeType,size,appProperties,trashed';

function safeSessionGet(key) {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeSessionSet(key, value) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, value);
  } catch (error) {
    console.warn(`Session storage set error for key ${key}:`, error);
  }
}

function safeSessionRemove(key) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key);
  // eslint-disable-next-line no-empty
  } catch {}
}

function safeStorageGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch (error) {
    console.warn(`Storage set error for key ${key}:`, error);
  }
}

function safeStorageRemove(key) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
  // eslint-disable-next-line no-empty
  } catch {}
}

function getClientInstanceId() {
  const existing = safeStorageGet(CLIENT_INSTANCE_STORAGE_KEY);
  if (existing) return existing;
  const next = typeof crypto !== 'undefined' && crypto.randomUUID ? `web-${crypto.randomUUID()}` : `web-${Date.now()}`;
  safeStorageSet(CLIENT_INSTANCE_STORAGE_KEY, next);
  return next;
}

const CLIENT_INSTANCE_ID = getClientInstanceId();

// Quota fields that Drive omits (for example the limit on unlimited accounts)
// stay null so callers can show "Unknown" instead of a fake 0.
export function normalizeStorageQuota(storageQuota) {
  const quota = storageQuota && typeof storageQuota === 'object' ? storageQuota : {};
  const bytes = value => {
    if (value === undefined || value === null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  return {
    limitBytes: bytes(quota.limit),
    usageBytes: bytes(quota.usage),
    usageInDriveBytes: bytes(quota.usageInDrive),
    usageInDriveTrashBytes: bytes(quota.usageInDriveTrash),
  };
}

// One entry per songKey. When duplicates share a key, the first entry wins
// unless it has no Drive file and a later one does. Entries without a songKey
// are kept as-is because they cannot be matched to a duplicate.
export function uniqueSongsByKey(songs = []) {
  const byKey = new Map();
  const unkeyed = [];
  for (const song of Array.isArray(songs) ? songs : []) {
    if (!song?.songKey) {
      unkeyed.push(song);
      continue;
    }
    const existing = byKey.get(song.songKey);
    if (!existing || (!existing.driveFileId && song.driveFileId)) byKey.set(song.songKey, song);
  }
  return [...byKey.values(), ...unkeyed];
}

export function escapeDriveQuery(value = '') {
  return String(value || '')
    .split('')
    .filter(ch => {
      const code = ch.charCodeAt(0);
      return (code >= 32 && code !== 127 && !(code >= 128 && code <= 159));
    })
    .join('')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");
}

function normalizeJob(raw, file = {}) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    ...raw,
    jobFileId: file.id || raw.jobFileId || '',
    jobFileName: file.name || raw.jobFileName || '',
    updatedAt: raw.updatedAt || file.modifiedTime || raw.createdAt || new Date().toISOString(),
  };
}

function candidateSourceUrl(candidate = {}) {
  const value = candidate.url || candidate.webpage_url || candidate.original_url || '';
  if (value) {
    const text = String(value).trim();
    if (/^https?:\/\//i.test(text)) return text;
    return `https://www.youtube.com/watch?v=${encodeURIComponent(text)}`;
  }
  const videoId = String(candidate.videoId || candidate.id || '').trim();
  return videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : '';
}

/** Whether these deletions are of this entry. A file that came after the deleted one, under the same song, is not meant. */
const isDeletedBy = (deletions, item) => deletions.some(({ songKey, previousDriveFileId }) => (
  item.driveFileId && previousDriveFileId ? item.driveFileId === previousDriveFileId : item.songKey === songKey));

/** Which file of which song a Deleted entry is about. */
const deletionId = ({ songKey, previousDriveFileId }) => `${songKey} ${previousDriveFileId || ''}`;

/** Older requests did not all say which file they replace; these are the other signs of it. */
const isReplacementJob = job => Boolean(job.replacementForFileId || job.previousUploadedFileId || job.replacementStatus
  || job.qualityStatus === 'pending-replacement' || job.reviewAction === 'reject-video');
const hasSource = job => Boolean(job.sourceVideoId || job.selectedSourceUrl || job.sourceUrl);
// Older requests can hold the length under these names too, and the worker reads them when durationSeconds is empty.
const NO_OTHER_LENGTH = { durationMs: undefined, duration_ms: undefined, duration: undefined, source_duration: undefined };

/** A job's length, only when it is known to describe the song and not one particular video or the file being replaced. */
function catalogueLength(job) {
  if (job.durationLimitExceeded) return null;
  const trusted = job.durationSource
    ? job.durationSource === 'catalogue'
    : !(isReplacementJob(job) || hasSource(job) || job.reviewAction === 'accepted-candidate');
  return (trusted && job.durationSeconds) || null;
}

/** Waiting since before lengths said where they come from: the replaced file's length would reject the right song. */
const holdsReplacedLength = job => Boolean(job.status === 'queued' && isReplacementJob(job) && !hasSource(job) && getKnownDurationSeconds(job) && !catalogueLength(job));

function candidateIdentity(candidate = {}) {
  return String(candidate.candidateId || candidate.videoId || candidate.id || candidate.url || candidate.webpage_url || '').trim();
}

export function isAudioFileMetadata(file = {}) {
  const name = String(file.name || '').toLowerCase();
  const mimeType = String(file.mimeType || '').toLowerCase();
  const appProperties = file.appProperties || {};

  if (appProperties.sisicJob === 'true') return false;
  if (appProperties.sisicImportSource === 'true') return false;
  if (name.startsWith('sisic-job-') || name.endsWith('.json')) return false;
  if (mimeType === JOB_MIME_TYPE || mimeType.includes('json')) return false;

  return mimeType.startsWith('audio/') || name.endsWith('.mp3');
}

function firstAudioFile(files = []) {
  return files.find(isAudioFileMetadata) || null;
}

function inferSongPartsFromFilename(name = '') {
  const withoutExt = cleanImportedFilename(name);
  const [artist = '', ...trackParts] = withoutExt.split(' - ');
  return {
    artist: artist.trim() || 'Unknown Artist',
    track: trackParts.join(' - ').trim() || withoutExt.trim() || 'Unknown Track',
  };
}

function isUnknownLabel(value = '', unknownValue = 'Unknown') {
  const normalized = String(value || '').trim().toLowerCase();
  return !normalized || normalized === unknownValue.toLowerCase();
}

function isStagedImportLabel(value = '') {
  return /^sisic-import-source-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i.test(String(value || '').trim());
}

function meaningfulValue(value, unknownValue) {
  return isUnknownLabel(value, unknownValue) || isStagedImportLabel(value) ? '' : String(value || '').trim();
}

function isUnknownSongKey(songKey = '') {
  return String(songKey || '').trim().toLowerCase() === 'unknown artist::unknown track';
}

function normalizeSongIndexEntry(file = {}, item = null) {
  const appProperties = file.appProperties || {};
  const filename = file.name || file.filename || '';
  const inferred = inferSongPartsFromFilename(filename);
  const normalizedItem = item ? asSongRecord(item) : null;
  const artist = (normalizedItem?.artist && !isStagedImportLabel(normalizedItem.artist) ? normalizedItem.artist : '')
    || meaningfulValue(appProperties.sisicArtist, 'Unknown Artist')
    || meaningfulValue(file.artist, 'Unknown Artist')
    || inferred.artist;
  const track = (normalizedItem?.track && !isStagedImportLabel(normalizedItem.track) ? normalizedItem.track : '')
    || meaningfulValue(appProperties.sisicTrack, 'Unknown Track')
    || meaningfulValue(file.track, 'Unknown Track')
    || inferred.track;
  const existingSongKey = appProperties.sisicSongKey || file.songKey || '';
  const songKey = normalizedItem?.songKey
    || (isUnknownSongKey(existingSongKey) ? '' : existingSongKey)
    || getSongKey({ artist, track });
  const numberOrNull = (value, minimum, maximum) => Number.isFinite(Number(value)) && Number(value) >= minimum && Number(value) <= maximum ? Number(value) : null;
  return {
    songKey,
    artist,
    track,
    album: normalizedItem?.album || appProperties.sisicAlbum || file.album || '',
    description: normalizedItem?.description || appProperties.sisicDescription || file.description || '',
    lyrics: normalizedItem?.lyrics || file.lyrics || '',
    genre: normalizedItem?.genre || file.genre || '',
    releaseDate: normalizedItem?.releaseDate || file.releaseDate || '',
    coverArtUrl: normalizedItem?.coverArtUrl || file.coverArtUrl || '',
    filename: isStagedImportLabel(filename) ? canonicalAudioFilename({ artist, track }) : (filename || canonicalAudioFilename({ artist, track })),
    driveFileId: file.id || file.driveFileId || '',
    mimeType: file.mimeType || 'audio/mpeg',
    size: Number(file.size || 0),
    modifiedTime: file.modifiedTime || '',
    sourceUrl: normalizedItem?.sourceUrl || appProperties.sisicSourceUrl || file.sourceUrl || '',
    sourceTitle: normalizedItem?.sourceTitle || appProperties.sisicSourceTitle || file.sourceTitle || '',
    sourceUploader: normalizedItem?.sourceUploader || appProperties.sisicSourceUploader || file.sourceUploader || '',
    sourceVideoId: normalizedItem?.sourceVideoId || appProperties.sisicSourceVideoId || file.sourceVideoId || '',
    sourceDuration: normalizedItem?.sourceDuration || appProperties.sisicSourceDuration || file.sourceDuration || '',
    sourceSelectionMode: normalizedItem?.sourceSelectionMode || appProperties.sisicSourceSelectionMode || file.sourceSelectionMode || '',
    qualityStatus: normalizedItem?.qualityStatus || appProperties.sisicQualityStatus || file.qualityStatus || '',
    qualityReviewedAt: normalizedItem?.qualityReviewedAt || appProperties.sisicQualityReviewedAt || file.qualityReviewedAt || '',
    bpm: numberOrNull(normalizedItem?.bpm ?? appProperties.sisicBpm ?? file.bpm, 40, 240),
    musicalKey: String(normalizedItem?.musicalKey || appProperties.sisicMusicalKey || file.musicalKey || '').trim().slice(0, 16),
    keyConfidence: numberOrNull(normalizedItem?.keyConfidence ?? appProperties.sisicKeyConfidence ?? file.keyConfidence, 0, 1),
    energy: numberOrNull(normalizedItem?.energy ?? appProperties.sisicEnergy ?? file.energy, 0, 1),
    loudnessLufs: numberOrNull(normalizedItem?.loudnessLufs ?? appProperties.sisicLoudnessLufs ?? file.loudnessLufs, -80, 0),
    djMetadataVersion: Math.max(0, Math.floor(Number(normalizedItem?.djMetadataVersion ?? appProperties.sisicDjMetadataVersion ?? file.djMetadataVersion) || 0)),
    djMetadataUpdatedAt: String(normalizedItem?.djMetadataUpdatedAt || appProperties.sisicDjMetadataUpdatedAt || file.djMetadataUpdatedAt || ''),
    djAnalysisStatus: String(normalizedItem?.djAnalysisStatus || appProperties.sisicDjAnalysisStatus || file.djAnalysisStatus || ''),
    djAudioWindows: normalizedItem?.djAudioWindows || file.djAudioWindows || [],
    djRhythm: sanitizeRhythm(normalizedItem?.djRhythm ?? file.djRhythm),
    updatedAt: new Date().toISOString(),
  };
}

function normalizeQueueIndexJob(job = {}) {
  return normalizeJob(job) || null;
}

function indexBody(type, values, previous = {}) {
  const body = {
    schemaVersion: 1,
    revision: (Number(previous.revision) || 0) + 1,
    updatedAt: new Date().toISOString(),
    updatedBy: CLIENT_INSTANCE_ID,
    [type]: values,
  };
  if (previous.storageMode) body.storageMode = previous.storageMode;
  return body;
}

function normalizePlaylistIndexEntry(playlist = {}) {
  const songKeys = Array.isArray(playlist.songKeys) ? playlist.songKeys.filter(Boolean) : [];
  return {
    playlistKey: playlist.playlistKey || '',
    name: playlist.name || 'Untitled Playlist',
    source: playlist.source || 'sisic',
    songKeys: [...new Set(songKeys)],
    updatedAt: playlist.updatedAt || new Date().toISOString(),
  };
}

function normalizeDeletedEntry(songInput = {}, extra = {}) {
  const song = asSongRecord(songInput);
  return {
    songKey: song.songKey,
    artist: song.artist,
    track: song.track,
    album: song.album || '',
    deletedAt: extra.deletedAt || new Date().toISOString(),
    reason: extra.reason || 'ready-offload',
    previousDriveFileId: extra.previousDriveFileId || song.driveFileId || '',
    // Written before the file is touched and taken off when the song is out of every list, so any device can finish it.
    ...(extra.pending && { pending: true }),
  };
}

function normalizeDuplicateEntry(songInput = {}, extra = {}) {
  const song = asSongRecord(songInput);
  return {
    songKey: song.songKey,
    artist: song.artist,
    track: song.track,
    album: song.album || '',
    driveFileId: extra.driveFileId || song.driveFileId || '',
    duplicateAt: extra.duplicateAt || new Date().toISOString(),
    duplicateOfSongKey: extra.duplicateOfSongKey || '',
    reason: extra.reason || 'user-marked-duplicate',
  };
}

/** Option H keeps Google tokens out of browser storage entirely. */
function canPersistAccessToken() {
  return false;
}

function clearSessionAccessToken() {
  safeSessionRemove(TOKEN_STORAGE_KEY);
  safeSessionRemove(EXPIRY_STORAGE_KEY);
  safeSessionRemove(TOKEN_VERSION_STORAGE_KEY);
}

export class GoogleDriveService {
  constructor() {
    this.tokenClient = null;
    // Clean up any legacy localStorage tokens from older builds.
    safeStorageRemove(TOKEN_STORAGE_KEY);
    safeStorageRemove(EXPIRY_STORAGE_KEY);
    safeStorageRemove(TOKEN_SCOPE_STORAGE_KEY);
    safeStorageRemove(TOKEN_VERSION_STORAGE_KEY);
    clearPersistentRefreshToken();

    // GIS / cross-origin worker mode keeps the access token in sessionStorage so a reload does not
    // ask to sign in again. Same-origin (Option H) mode never stores it: the HttpOnly session
    // cookie mints a fresh token through /api/auth/refresh after each reload.
    if (!canPersistAccessToken()) clearSessionAccessToken();
    const storedToken = canPersistAccessToken() ? safeSessionGet(TOKEN_STORAGE_KEY) : null;
    const storedExpiry = Number(safeSessionGet(EXPIRY_STORAGE_KEY)) || 0;
    if (storedToken && Date.now() < storedExpiry) {
      this.accessToken = storedToken;
      this.tokenExpiry = storedExpiry;
      this.tokenVersion = safeSessionGet(TOKEN_VERSION_STORAGE_KEY) || (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
      this.hasAuthorizedSession = true;
      this.authRequired = false;
      // Repair the non-secret marker if it was lost while the tab still had
      // a valid session token.
      safeStorageSet(AUTH_HISTORY_STORAGE_KEY, 'true');
    } else {
      this.accessToken = null;
      this.tokenExpiry = null;
      this.tokenVersion = '';
      // An expired session token still proves that this tab was previously
      // authorized. Keep the shell mounted so GIS can renew it silently.
      this.hasAuthorizedSession = safeStorageGet(AUTH_HISTORY_STORAGE_KEY) === 'true' || Boolean(storedToken);
      safeSessionRemove(TOKEN_STORAGE_KEY);
      safeSessionRemove(EXPIRY_STORAGE_KEY);
      safeSessionRemove(TOKEN_VERSION_STORAGE_KEY);
      if (storedToken) safeStorageSet(AUTH_HISTORY_STORAGE_KEY, 'true');
    }
    this.indexFileCache = new Map();
    this.checkedWrites = new Set(); // revisions known to miss nothing that they replaced
    this.unseenHistory = new Set(); // lists whose earlier versions Drive refused to show
    this.extraIndexFiles = new Map();
    this.startListing = null;
    this.songIndexCache = null;
    this.authRequiredListeners = new Set();
    this.authRequired = false;
    this.tokenRequestPromise = null;
    this.tokenErrorCallback = null;
    this.codeClient = null;
    this.tokenRefreshPromise = null;
    this.tokenSession = '';
    this.sessionRound = 0; // goes up at sign-out, so an answer asked for before it is not taken after it
    this.driveUserPromise = null;
    this.driveUserState = { user: null, tokenVersion: '' };
    this.driveUserListeners = new Set();
  }

  clearVolatileCaches() {
    this.indexFileCache.clear();
    this.startListing = null;
    this.songIndexCache = null;
  }

  _persistToken(token, expiry, tokenVersion = '', session = sessionName()) {
    this.clearVolatileCaches();
    this.accessToken = token;
    if (token) this.tokenSession = session;
    this.tokenExpiry = expiry;
    this.tokenVersion = token ? (tokenVersion || (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()))) : '';
    this.driveUserPromise = null;
    this.driveUserState = { user: null, tokenVersion: this.tokenVersion };
    this.driveUserListeners.forEach(listener => listener());
    if (token && expiry) this.authRequired = false;
    if (token && expiry) {
      this.hasAuthorizedSession = true;
      safeStorageSet(AUTH_HISTORY_STORAGE_KEY, 'true');
    }
    if (token && expiry && canPersistAccessToken()) {
      safeSessionSet(TOKEN_STORAGE_KEY, token);
      safeSessionSet(EXPIRY_STORAGE_KEY, String(expiry));
      safeSessionSet(TOKEN_VERSION_STORAGE_KEY, this.tokenVersion);
    } else {
      clearSessionAccessToken();
    }
    if (token) {
      this.syncTokenToServiceWorker();
    } else {
      this.clearServiceWorkerToken();
    }
  }

  /**
   * `ended`: signed out, or another account's turn. The worker then gets no token by itself, and takes none of
   * these sessions, however late a page's message arrives.
   */
  clearServiceWorkerToken({ ended = false, session = '' } = {}) {
    if (typeof navigator === 'undefined') return;
    const message = { type: 'SISIC_DRIVE_CLEAR_TOKEN', ended, sessions: [...new Set([this.tokenSession, session])].filter(Boolean) };
    const controller = navigator.serviceWorker?.controller;
    if (controller) controller.postMessage(message);
    navigator.serviceWorker?.ready?.then(registration => {
      if (registration.active && registration.active !== controller) {
        registration.active.postMessage(message);
      }
    }).catch(() => {});
  }

  syncTokenToServiceWorker(target = null) {
    if (!this.isAuthenticated || typeof navigator === 'undefined') return false;
    const message = {
      type: 'SISIC_DRIVE_TOKEN',
      accessToken: this.accessToken,
      tokenVersion: this.tokenVersion,
      account: currentAccount(),
      session: this.tokenSession,
    };
    if (target?.postMessage) target.postMessage(message);
    const controller = navigator.serviceWorker?.controller;
    if (controller && controller !== target) controller.postMessage(message);
    navigator.serviceWorker?.ready?.then(registration => {
      if (registration.active && registration.active !== target && registration.active !== controller) {
        registration.active.postMessage(message);
      }
    }).catch(() => {});
    return true;
  }

  adoptStoredToken() {
    // Kept as a migration hook for callers from older builds. Tokens are no
    // longer restored from localStorage.
    safeStorageRemove(TOKEN_STORAGE_KEY);
    safeStorageRemove(EXPIRY_STORAGE_KEY);
    safeStorageRemove(TOKEN_SCOPE_STORAGE_KEY);
    safeStorageRemove(TOKEN_VERSION_STORAGE_KEY);
    clearPersistentRefreshToken();
    return false;
  }

  subscribeAuthRequired(listener) {
    this.authRequiredListeners.add(listener);
    return () => this.authRequiredListeners.delete(listener);
  }

  requireAuthentication(reason = null) {
    const error = reason instanceof Error
      ? reason
      : new Error(String(reason || 'Google Drive authentication is required.'));
    const wasRequired = this.authRequired;
    this.authRequired = true;
    this._persistToken(null, null);
    if (!wasRequired) {
      this.authRequiredListeners.forEach(listener => listener(error));
    }
    return error;
  }

  initTokenClient(clientId) {
    if (!window.google?.accounts?.oauth2) {
      console.error('Google Identity Services not loaded yet');
      return;
    }
    if (isAuthWorkerConfigured() && window.google?.accounts?.oauth2?.initCodeClient) {
      this.codeClient = window.google.accounts.oauth2.initCodeClient({
        client_id: clientId,
        scope: SCOPES,
        ux_mode: 'popup',
        callback: (resp) => {
          if (resp.error) return;
        },
        error_callback: error => this.tokenErrorCallback?.(error),
      });
    }
    this.tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPES,
      callback: (resp) => {
        if (resp.error || isSignedOut()) return;
        this.acceptPopupToken(resp, this.sessionRound).catch(error => console.warn('Google sign-in was not used:', error));
      },
      error_callback: error => this.tokenErrorCallback?.(error),
    });
  }

  /** Whether the account the sign-in server names is the one whose data this page shows. If not, the page is opened again. */
  async isOwnAccount(named) {
    const session = sessionName();
    if (await enterAccount(named)) return true;
    this.clearServiceWorkerToken({ ended: true, session: session === sessionName() ? '' : session });
    return false;
  }

  async refreshTokenSilently() {
    if (!isAuthBackendAvailable() || isSignedOut()) return false;
    const refreshToken = getStoredRefreshToken();
    const cookieBacked = isSameOriginAuthAvailable();
    if (!refreshToken && !cookieBacked) return false;
    if (this.tokenRefreshPromise) return this.tokenRefreshPromise;

    const round = this.sessionRound, session = sessionName();
    const refresh = (async () => {
      try {
        const data = await refreshAccessTokenWithWorker(refreshToken);
        if (data.access_token && round === this.sessionRound && await this.isOwnAccount(data.account) && round === this.sessionRound) {
          this._persistToken(data.access_token, tokenExpiryFromResponse(data), '', session);
          return true;
        }
        return false;
      } catch (err) {
        if (round !== this.sessionRound) return false;
        if (err?.status === 401 || err?.code === 'invalid_grant' || err?.code === 'session_expired') {
          safeStorageRemove(AUTH_HISTORY_STORAGE_KEY);
          this.hasAuthorizedSession = false;
        }
        console.warn('Silent token refresh failed:', err);
        return false;
      } finally {
        if (this.tokenRefreshPromise === refresh) this.tokenRefreshPromise = null;
      }
    })();
    this.tokenRefreshPromise = refresh;
    return refresh;
  }

  /** Drops the session from this page; other tabs do the same when one of them signs out. */
  endSession(session = '') {
    this.sessionRound += 1;
    noteAnyoneMayComeNext();
    this.tokenRefreshPromise = null;
    clearStoredRefreshToken();
    this.hasAuthorizedSession = false;
    this.authRequired = false; // so the listeners hear of it even if a reconnect was already asked for
    this.requireAuthentication(new Error('User signed out.'));
    this.clearServiceWorkerToken({ ended: true, session });
  }

  /** Google's pop-up lets anyone sign in. Their token is used only on a page that shows their own data. */
  async acceptPopupToken(response, round) {
    const accessToken = String(response.access_token || '').trim();
    if (!accessToken) throw new Error('Google sign-in did not return an access token.');
    let named = response.account;
    if (named === undefined) {
      const about = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(permissionId)', { headers: { Authorization: `Bearer ${accessToken}` } });
      const id = about.ok && (await about.json()).user?.permissionId;
      if (!id) throw new Error('Google did not say which account signed in. Try again.');
      named = `drive-${id}`;
    }
    const signedOut = () => { if (round !== this.sessionRound) throw new Error('Signed out before Google sign-in finished.'); };
    signedOut();
    noteAnyoneMayComeNext(); // someone else may have been chosen in the pop-up without signing out here
    if (!await this.isOwnAccount(named)) throw new Error('This is another account. Its own library opens now; sign in there once more.');
    signedOut();
    this._persistToken(accessToken, tokenExpiryFromResponse(response));
    return accessToken;
  }

  async logout({ fetchImpl = fetch } = {}) {
    const refreshToken = getStoredRefreshToken();
    const accessToken = this.accessToken;
    const tokenToRevoke = refreshToken || accessToken || '';
    const session = sessionName();
    rememberSignedOut(true);
    safeStorageRemove(AUTH_HISTORY_STORAGE_KEY);
    this.endSession(session);
    clearIndexCopies();
    forgetHomeTaste();

    if (!tokenToRevoke && !isAuthBackendAvailable()) {
      return { signedOut: true, revoked: false, warning: '' };
    }

    let result = await revokeGoogleToken(tokenToRevoke, { fetchImpl });
    if (!result.revoked && refreshToken && accessToken && accessToken !== refreshToken) {
      result = await revokeGoogleToken(accessToken, { fetchImpl });
    }
    if (!result.revoked) {
      const warning = result.warning || 'Signed out locally, but remote Google grant revocation could not be completed.';
      this.authRequired = false;
      this.requireAuthentication(new Error(warning));
      return { signedOut: true, revoked: false, warning };
    }
    return { signedOut: true, revoked: true, warning: '' };
  }

  requestToken({ prompt } = {}) {
    if (this.tokenRequestPromise) return this.tokenRequestPromise;
    const round = this.sessionRound;
    this.tokenRequestPromise = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        this.tokenErrorCallback = null;
        callback(value);
      };

      if (isAuthWorkerConfigured() && this.codeClient) {
        this.codeClient.callback = async (resp) => {
          if (resp.error) {
            finish(reject, new Error(resp.error_description || resp.error));
            return;
          }
          const code = String(resp.code || '').trim();
          if (!code) {
            finish(reject, new Error('Google sign-in did not return an authorization code.'));
            return;
          }
          try {
            finish(resolve, await this.acceptPopupToken(await exchangeCodeWithWorker(code), round));
          } catch (err) {
            finish(reject, err);
          }
        };
        this.tokenErrorCallback = error => {
          const message = error?.type === 'popup_closed'
            ? 'Google sign-in was closed before it finished.'
            : 'Google sign-in could not open. Allow pop-ups and try again.';
          finish(reject, new Error(message));
        };
        this.codeClient.requestCode();
        return;
      }

      if (!this.tokenClient) {
        finish(reject, new Error('Token client not initialized'));
        return;
      }
      this.tokenClient.callback = (resp) => {
        if (resp.error) {
          finish(reject, new Error(resp.error_description || resp.error));
          return;
        }
        this.acceptPopupToken(resp, round).then(token => finish(resolve, token), error => finish(reject, error));
      };
      this.tokenErrorCallback = error => {
        const message = error?.type === 'popup_closed'
          ? 'Google sign-in was closed before it finished.'
          : 'Google sign-in could not open. Allow pop-ups and try again.';
        finish(reject, new Error(message));
      };
      const requestedPrompt = typeof prompt === 'string'
        ? prompt
        : (this.hasAuthorizedSession ? '' : 'consent');
      this.tokenClient.requestAccessToken({ prompt: requestedPrompt });
    }).finally(() => {
      this.tokenRequestPromise = null;
      this.tokenErrorCallback = null;
    });
    return this.tokenRequestPromise;
  }

  async getValidAccessToken() {
    if (this.isAuthenticated) return this.accessToken;
    if (isAuthBackendAvailable() && (isSameOriginAuthAvailable() || getStoredRefreshToken())) {
      const refreshed = await this.refreshTokenSilently();
      if (refreshed && this.isAuthenticated) return this.accessToken;
    }
    throw this.requireAuthentication(new Error('Google Drive authorization is required.'));
  }

  get isAuthenticated() {
    return Boolean(this.accessToken && Date.now() < (this.tokenExpiry || 0));
  }

  async authorizedFetch(url, options = {}, label = 'Drive request') {
    let token = await this.getValidAccessToken();
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    let resp = await fetch(url, { ...options, headers });
    if (resp.status === 401 && isAuthBackendAvailable() && (isSameOriginAuthAvailable() || getStoredRefreshToken())) {
      try {
        const refreshed = await this.refreshTokenSilently();
        if (refreshed) {
          token = this.accessToken;
          headers.set('Authorization', `Bearer ${token}`);
          resp = await fetch(url, { ...options, headers });
        }
      // eslint-disable-next-line no-empty
      } catch {}
    }
    if (resp.status === 401) {
      throw this.requireAuthentication(new Error(`${label} needs Google Drive reconnection.`));
    }
    return resp;
  }

  subscribeDriveUser(listener) {
    this.driveUserListeners.add(listener);
    return () => this.driveUserListeners.delete(listener);
  }

  async getCurrentDriveUser() {
    try {
      await this.getValidAccessToken();
      const tokenVersion = this.tokenVersion;
      if (!this.driveUserPromise) {
        this.driveUserPromise = (async () => {
          try {
            const resp = await this.driveGet('https://www.googleapis.com/drive/v3/about?fields=user(permissionId,displayName)', 'Drive user');
            const { user } = await resp.json();
            if (tokenVersion !== this.tokenVersion) return null;
            const requester = user?.permissionId ? {
              permissionId: user.permissionId,
              displayName: user.displayName || '',
            } : null;
            this.driveUserState = { user: requester, tokenVersion };
            this.driveUserListeners.forEach(listener => listener());
            return requester;
          } catch {
            if (tokenVersion === this.tokenVersion) this.driveUserPromise = null; // ask again next time
            return null;
          }
        })();
      }
      const user = await this.driveUserPromise;
      return tokenVersion === this.tokenVersion ? user : null;
    } catch {
      return null;
    }
  }

  async assertJobRequester(job) {
    if (!jobNeedsRequesterDecision(job) || job.requester == null) return;
    const user = await this.getCurrentDriveUser();
    if (!canActOnJob(job, user?.permissionId)) {
      throw new Error('Only the requester can review, confirm, or cancel this download request.');
    }
  }

  async driveGet(url, label = 'Drive request') {
    const resp = await this.authorizedFetch(url, {}, label);
    if (!resp.ok) {
      let details;
      try {
        const body = await resp.json();
        details = body.error?.message ? ` ${body.error.message}` : '';
      } catch {
        details = resp.statusText ? ` ${resp.statusText}` : '';
      }
      throw new Error(`${label} failed: Drive API ${resp.status}.${details}`);
    }
    return resp;
  }

  async driveList(query, fields = JOB_FILE_FIELDS, pageSize = 100) {
    const allFiles = [];
    let pageToken = '';
    const requestedFields = fields.includes('nextPageToken') ? fields : `nextPageToken,${fields}`;

    do {
      const params = new URLSearchParams({
        q: query,
        fields: requestedFields,
        pageSize: String(pageSize),
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const resp = await this.driveGet(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, 'Drive file list');
      const data = await resp.json();
      allFiles.push(...(data.files || []));
      pageToken = data.nextPageToken || '';
    } while (pageToken);

    return allFiles;
  }

  async fetchSpotifyLibrary(fileId) {
    const resp = await this.driveGet(
      `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
      'Spotify library file'
    );
    return await resp.json();
  }

  async fetchStorageQuota() {
    try {
      const resp = await this.driveGet(
        'https://www.googleapis.com/drive/v3/about?fields=storageQuota',
        'Drive storage quota'
      );
      const data = await resp.json();
      return normalizeStorageQuota(data.storageQuota);
    } catch (error) {
      console.warn('Drive storage quota unavailable:', error);
      return null;
    }
  }

  async findJsonIndexFile(folderId, filename, { forceRefresh = false } = {}) {
    const cacheKey = `${folderId}:${filename}`;
    const cached = this.indexFileCache.get(cacheKey);
    if (cached && !forceRefresh) return cached;

    const listed = START_FILENAMES.has(filename);
    const files = listed
      ? (await this.listStartFiles(folderId)).filter(file => file.name === filename)
      : await this.driveList(`name='${escapeDriveQuery(filename)}' and '${escapeDriveQuery(folderId)}' in parents and ${IN_USE}`, INDEX_FILE_FIELDS, 10);
    const { file, extras } = chooseIndexFile(files.filter(item => !item.trashed), filename);
    if (file) this.indexFileCache.set(cacheKey, file);
    this.extraIndexFiles.set(cacheKey, [...extras, ...files.filter(item => item.trashed)]);
    return file;
  }

  listStartFiles(folderId) {
    const now = Date.now();
    if (this.startListing?.folderId !== folderId || now - this.startListing.at > START_LISTING_MS) {
      const names = [...START_FILENAMES].map(name => `name='${name}'`).join(' or ');
      const files = this.driveList(`(${names}) and '${escapeDriveQuery(folderId)}' in parents and ${IN_USE}`, INDEX_FILE_FIELDS, 100);
      const listing = { folderId, at: now, files };
      this.startListing = listing;
      files.catch(() => { if (this.startListing === listing) this.startListing = null; });
    }
    return this.startListing.files;
  }

  /** The version the listing just gave, so a start does not ask again for each file. */
  async listedVersion(folderId, fileId) {
    if (this.startListing?.folderId !== folderId || Date.now() - this.startListing.at > START_LISTING_MS) return null;
    const file = (await this.startListing.files).find(item => item.id === fileId);
    return file?.version ? { version: String(file.version), revision: file.headRevisionId || '' } : null;
  }

  async createJsonIndexFile(folderId, filename, body) {
    const metadata = {
      name: filename,
      parents: [folderId],
      mimeType: JOB_MIME_TYPE,
      appProperties: {
        sisicIndex: 'true',
        sisicIndexName: filename,
      },
    };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: JOB_MIME_TYPE }));
    form.append('file', new Blob([JSON.stringify(body)], { type: JOB_MIME_TYPE }));
    const resp = await this.authorizedFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime,appProperties', {
      method: 'POST',
      body: form,
    }, 'Drive index create');
    if (!resp.ok) throw new Error(`Drive index create failed: ${resp.status} ${await resp.text()}`);
    const file = await resp.json();
    this.startListing = null;
    this.indexFileCache.set(`${folderId}:${filename}`, file);
    return file;
  }

  async indexFetch(url, options, label) {
    for (let attempt = 0; ; attempt++) {
      const resp = await this.authorizedFetch(url, options, label);
      let rateLimited = resp.status === 429;
      if (resp.status === 403) {
        const details = await resp.clone().text();
        rateLimited = /rateLimitExceeded|userRateLimitExceeded/i.test(details);
      }
      if (!rateLimited || attempt >= 2) return resp;
      await new Promise(resolve => setTimeout(resolve, (100 * 2 ** attempt) + Math.random() * 100));
    }
  }

  async indexMetadata(fileId) {
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,version,headRevisionId,trashed&supportsAllDrives=true`;
    const resp = await this.indexFetch(url, {}, 'Drive index metadata');
    if (!resp.ok) throw new Error(`Drive index metadata failed: ${resp.status} ${await resp.text()}`);
    const metadata = await resp.json();
    if (!metadata.version) throw new Error('Drive index metadata did not include a version');
    return { version: String(metadata.version), revision: metadata.headRevisionId || '', trashed: metadata.trashed === true };
  }

  /**
   * All revisions, and those others wrote between the content our write was made from and our write, which replaced
   * them. Where Drive does not show what our write replaced, this fails: the change of another device may be gone.
   */
  async overwrittenRevisions(fileId, before, ours) {
    for (let attempt = 0; before && ours && attempt < 4; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 300 * 2 ** attempt)); // the list can lag behind the write
      const ids = await this.revisionIds(fileId), end = ids.indexOf(ours);
      if (end < 0) continue; // a list from before our write cannot show what it replaced
      if (ids.includes(before)) return { ids, replaced: ids.slice(ids.indexOf(before) + 1, end) };
      // A list that no longer reaches back to `before` still shows what stood right before our write.
      if (end) return { ids, replaced: ids.slice(end - 1, end) };
    }
    throw new Error('Drive saved the list but does not show whether another device changed it at the same moment. Check the list and try again.');
  }

  async revisionIds(fileId) {
    const ids = [];
    let pageToken = '';
    do {
      const resp = await this.indexFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/revisions?fields=nextPageToken,revisions(id)&pageSize=1000${pageToken && `&pageToken=${encodeURIComponent(pageToken)}`}`, {}, 'Drive index revisions');
      if (!resp.ok) throw new Error(`Drive saved the list but could not confirm it: ${resp.status} ${await resp.text()}`);
      const page = await resp.json();
      ids.push(...(page.revisions || []).map(revision => revision.id));
      pageToken = page.nextPageToken || '';
    } while (pageToken);
    return ids;
  }

  async readIndexContent(fileId, label, revision = '', firstBytes = 0) {
    const resp = await this.indexFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}${revision && `/revisions/${encodeURIComponent(revision)}`}?alt=media`, firstBytes ? { headers: { Range: `bytes=0-${firstBytes - 1}` } } : {}, label);
    if (!resp.ok) throw new Error(`Drive index read failed: ${resp.status} ${await resp.text()}`);
    return await resp.text();
  }

  async updateJsonIndexFile(fileId, body) {
    this.startListing = null;
    const text = JSON.stringify(body);
    const params = new URLSearchParams({
      uploadType: 'media',
      fields: 'id,name,modifiedTime,appProperties,version,headRevisionId,trashed',
      supportsAllDrives: 'true',
    });
    const resp = await this.indexFetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': JOB_MIME_TYPE,
      },
      body: text,
    }, 'Drive index update');
    if (!resp.ok) {
      const error = new Error(`Drive index update failed: ${resp.status} ${await resp.text()}`);
      error.status = resp.status;
      throw error;
    }
    const { version, ...file } = await resp.json();
    // Our own write need not be downloaded again, but only once it is known that no change of another device is missing in it.
    const keepCopy = () => { if (version) packText(text).then(packed => keepIndexCopy(fileId, version, packed)).catch(() => {}); };
    return { ...file, keepCopy };
  }

  /** Reads revisions of a list, each once, and works out what a write replaced. */
  indexHistory(fileId, label) {
    const contents = new Map();
    const read = async revision => {
      if (!contents.has(revision)) contents.set(revision, JSON.parse(await this.readIndexContent(fileId, label, revision)));
      return contents.get(revision);
    };
    /** Number and writer of a revision. They stand before the entries, so the library's 14 MB are not read for them. */
    const signature = async revision => {
      if (contents.has(revision)) return contents.get(revision);
      const start = (await this.readIndexContent(fileId, label, revision, 400)).slice(0, 400).split('[')[0];
      const [number, updatedBy] = [/"revision":\s*(\d+)/, /"updatedBy":\s*"([^"]*)"/].map(find => find.exec(start)?.[1]);
      return number ? { revision: number, updatedBy } : read(revision);
    };
    /** The revision that one was made from, which is not always the one before it. Null when that cannot be told. */
    const baseOf = async (ids, revision, content) => {
      const { id, as } = content?.madeFrom || {};
      if (id && as === content.revision) return ids.includes(id) ? id : null;
      // The Mac worker does not say, but counts one up from the list it read. Two that were written at one moment have
      // the same number: the first of them is taken, so that what is in the other is looked at and not lost.
      const number = revisionNumber(content) - 1, at = ids.indexOf(revision);
      let base = null;
      for (let i = at - 1; number >= 0 && i >= Math.max(0, at - 30); i -= 1) {
        const older = await signature(ids[i]);
        if (revisionNumber(older) !== number) {
          if (base || revisionNumber(older) < number) break;
          continue;
        }
        base = ids[i];
        if (content.updatedBy === MAC_WORKER && older.updatedBy === MAC_WORKER) break; // it does not write beside itself
      }
      return base;
    };
    /** Unknown: nothing counts as taken out. */
    const madeFrom = async (ids, revision) => {
      const base = await baseOf(ids, revision, await read(revision));
      return base ? await read(base) : {};
    };
    /** What the one who wrote `head` replaced and never looked at: a device closed right after writing, or the Mac worker. */
    const leftBehind = async (ids, head, content) => {
      const base = ids.includes(head) ? await baseOf(ids, head, content) : null;
      return base ? ids.slice(ids.indexOf(base) + 1, ids.indexOf(head)) : [];
    };
    /** `candidate` with the changes of the revisions it replaced. `dropped`: `settle` left something out of them on purpose. */
    const putBack = async (ids, replaced, candidate, settle = list => list) => {
      let whole = candidate, dropped = false;
      for (const id of replaced) {
        const merged = mergeDriveIndexes(await read(id), whole, await madeFrom(ids, id));
        whole = settle(merged);
        dropped ||= whole !== merged;
      }
      return { whole, dropped };
    };
    return { contents, read, leftBehind, putBack };
  }

  /**
   * A device can be closed right after writing over a change that another one had been told was saved, and the Mac worker
   * never looks. A write shows what it was made from, so whoever reads it next sees that and puts the change back.
   * `checked` is false when that could not be seen yet; `body` is the whole list if something was missing.
   */
  async withOverwritten(fileId, label, revision, body) {
    if ((!body.madeFrom && !revisionNumber(body)) || this.checkedWrites.has(`${fileId} ${revision}`)) return { checked: true };
    let ids;
    try { ids = await this.revisionIds(fileId); } catch (error) {
      const denied = /: 40[34]\b/.test(error.message); // someone who may only read cannot see the revisions, and cannot write
      if (denied) this.unseenHistory.add(fileId);
      return { checked: denied };
    }
    if (ids.at(-1) !== revision) return { checked: false }; // written again meanwhile: the next look reads that
    const { contents, leftBehind, putBack } = this.indexHistory(fileId, label);
    contents.set(revision, body);
    const { whole } = await putBack(ids, await leftBehind(ids, revision, body), body, tidyFor(label));
    if (!sameIndex(whole, body)) return { checked: false, body: whole };
    this.checkedWrites.add(`${fileId} ${revision}`);
    return { checked: true };
  }

  async readJsonIndex(folderId, filename, defaultBody = {}) {
    const file = await this.findJsonIndexFile(folderId, filename);
    if (!file) return defaultBody;
    const metadata = await this.listedVersion(folderId, file.id) || await this.indexMetadata(file.id);
    let packed = await readIndexCopy(file.id, metadata.version);
    let body = null;
    if (packed) body = await unpackText(packed).then(JSON.parse).catch(() => null);
    if (body) this.checkedWrites.add(`${file.id} ${metadata.revision}`); // only what was checked is kept
    else {
      const text = await this.readIndexContent(file.id, filename);
      body = JSON.parse(text);
      packed = await packText(text);
      const { checked, body: whole } = await this.withOverwritten(file.id, filename, metadata.revision, body);
      if (checked) keepIndexCopy(file.id, metadata.version, packed);
      if (whole) {
        this.indexSnapshots ||= new WeakMap();
        this.indexSnapshots.set(body, { ...metadata, fileId: file.id, body });
        try {
          await this.writeJsonIndex(folderId, filename, { ...whole }, body);
          return await this.readJsonIndex(folderId, filename, defaultBody);
        } catch (error) {
          console.warn('A change that was written over is shown, but could not be put back in Drive yet:', error);
          body = whole;
        }
      }
    }
    this.indexSnapshots ||= new WeakMap();
    // What Drive held when this was read, for merging later. Packed, because a second live copy costs tens of MB.
    this.indexSnapshots.set(body, { ...metadata, fileId: file.id, ...(packed ? { packed } : { body: structuredClone(body) }) });
    this.latestIndexSnapshots ||= new Map();
    this.latestIndexSnapshots.set(`${folderId}:${filename}`, this.indexSnapshots.get(body));
    return body;
  }

  /**
   * Drive has no "write only if unchanged", so two devices can both pass the version check and the later write
   * replaces the earlier. Every write therefore looks at what it replaced, and puts another device's changes back.
   */
  async writeJsonIndex(folderId, filename, body, source, tries = 0, late = []) {
    const settle = tidyFor(filename);
    const cacheKey = `${folderId}:${filename}`;
    const lookAgain = () => {
      this.startListing = null;
      this.indexFileCache.delete(cacheKey);
      return this.findJsonIndexFile(folderId, filename);
    };
    const startOver = (changed = [], from = source) => {
      if (tries >= 3) throw new Error('Another device kept changing the same list in Drive. Try again in a moment.');
      this.startListing = null;
      this.indexFileCache.delete(cacheKey);
      return this.writeJsonIndex(folderId, filename, body, from, tries + 1, changed);
    };
    let file = await this.findJsonIndexFile(folderId, filename) || await lookAgain(); // another device may have made it since the listing
    if (!file) {
      const made = await this.createJsonIndexFile(folderId, filename, body);
      file = await lookAgain() || made; // or at the same moment as this one
      const others = (this.extraIndexFiles.get(cacheKey) || []).filter(extra => extra.id !== made.id);
      if (file.id === made.id && !others.length) {
        this.indexFileCache.set(cacheKey, made);
        return made;
      }
      this.extraIndexFiles.set(cacheKey, file.id === made.id ? others : [...others, made]);
    }
    const extras = [];
    let candidate = body;
    const listed = (this.extraIndexFiles.get(cacheKey) || []).filter(extra => !late.some(item => item.id === extra.id));
    // `late` were changed by another device while they were being merged: that change is only in them, trashed or not.
    for (const { id, content: seen, appProperties } of [...listed, ...late]) {
      let base = seen;
      const { revision, trashed } = await this.indexMetadata(id).catch(error => {
        if (!base && /failed: 404\b/.test(error.message)) return { trashed: true };
        throw error;
      });
      if (trashed && !base) {
        const merged = appProperties?.sisicMergedRevision;
        if (!merged || !revision) continue; // another device has merged it already
        // The tab that merged it was closed before it had looked whether it got everything.
        if (merged !== revision) base = await this.readIndexContent(id, filename, merged).then(JSON.parse, () => ({}));
        else { extras.push({ id, revision, trashed }); continue; }
      }
      const content = JSON.parse(await this.readIndexContent(id, filename));
      candidate = settle(mergeDriveIndexes(content, candidate, base));
      extras.push({ id, revision, trashed, content });
    }
    const written = await this.replaceIndexContent(file.id, cacheKey, candidate, source, settle);
    if (!written) return await startOver(late);
    if (candidate !== body || written.content !== candidate) Object.assign(body, written.content);
    this.latestIndexSnapshots?.delete(cacheKey);
    const changed = [];
    for (const { id, revision, trashed, content } of extras) {
      // The mark is set in one step with the trash and says what was merged: if this tab is closed now, any device goes on from it.
      if (!trashed) await this.trashFile(id, { sisicMerging: 'true', sisicMergedRevision: revision });
      if ((await this.indexMetadata(id)).revision !== revision) changed.push({ id, content });
      else await this.forgetMerge(id);
    }
    if (changed.length) {
      this.indexSnapshots ||= new WeakMap();
      this.indexSnapshots.set(body, { fileId: file.id, body: structuredClone(written.content) }); // what the list held after this round
      return await startOver(changed, body);
    }
    this.extraIndexFiles.delete(cacheKey);
    this.indexFileCache.set(cacheKey, written.file);
    return written.file;
  }

  /** Writes `candidate` over what the file holds. Returns null when another device has merged this file into another. */
  async replaceIndexContent(fileId, cacheKey, candidate, source, settle) {
    const { contents, read, leftBehind, putBack } = this.indexHistory(fileId, cacheKey);
    const snapshot = (source && this.indexSnapshots?.get(source)) || this.latestIndexSnapshots?.get(cacheKey);
    let { version, revision, trashed } = await this.indexMetadata(fileId);
    if (trashed) return null;
    if (this.unseenHistory.has(fileId)) {
      // The list may miss a change that was written over. Writing without seeing that would bury it.
      await this.revisionIds(fileId).catch(cause => { throw new Error('Drive does not show this account the earlier versions of the list, so nothing was changed.', { cause }); });
      this.unseenHistory.delete(fileId);
    }
    if (!snapshot || snapshot.fileId !== fileId || snapshot.version !== version) {
      const base = snapshot?.packed ? JSON.parse(await unpackText(snapshot.packed)) : snapshot?.body;
      candidate = settle(mergeDriveIndexes(await read(revision), candidate, base));
    }
    let looked = false; // `revision` is a write of our own, and what it replaced is merged in
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt * (0.5 + Math.random()))); // apart from the other device's next try
      // Every write counts up, so the number tells what a writer that only counts has read.
      const number = revisionNumber(contents.get(revision) || source) + 1;
      if (revisionNumber(candidate) < number) candidate = { ...candidate, revision: number };
      const content = { ...candidate, madeFrom: { id: revision, as: candidate.revision } };
      let written;
      try {
        written = await this.updateJsonIndexFile(fileId, content);
      } catch (error) {
        if (![409, 412].includes(error.status) || attempt === 4) throw error;
        const before = await read(revision);
        ({ revision, trashed } = await this.indexMetadata(fileId));
        if (trashed) return null;
        looked = false;
        candidate = settle(mergeDriveIndexes(await read(revision), candidate, before));
        continue;
      }
      const { headRevisionId, trashed: gone, keepCopy, ...file } = written;
      if (gone) return null;
      if (headRevisionId) contents.set(headRevisionId, content);
      const { ids, replaced } = await this.overwrittenRevisions(fileId, revision, headRevisionId);
      if (!looked && !this.checkedWrites.has(`${fileId} ${revision}`)) replaced.unshift(...await leftBehind(ids, revision, contents.get(revision) || source));
      const { whole, dropped } = await putBack(ids, replaced, candidate, settle);
      // Nothing of theirs is missing from what was written: writing again would only make them do the same. Something left
      // out on purpose needs a second write, or the next device would take it for forgotten and put it back.
      if (!replaced.length || (!dropped && sameIndex(whole, candidate))) {
        keepCopy();
        this.checkedWrites.add(`${fileId} ${headRevisionId}`);
        return { file, content: candidate };
      }
      candidate = whole;
      revision = headRevisionId;
      looked = true;
    }
    throw new Error('Another device kept changing the same list in Drive. Try again in a moment.');
  }

  async mutateJsonIndex(folderId, filename, key, defaultValues, mutator) {
    const current = await this.readJsonIndex(folderId, filename, indexBody(key, defaultValues || []));
    const currentValues = Array.isArray(current[key]) ? current[key] : [];
    const nextValues = await mutator([...currentValues], current);
    const body = indexBody(key, Array.isArray(nextValues) ? nextValues : [], current);
    await this.writeJsonIndex(folderId, filename, body, current);
    if (filename === SONG_INDEX_FILENAME) this.songIndexCache = body;
    return body;
  }

  /** Merges that a closed tab left half done; see writeJsonIndex. */
  async finishMerges(folderId) {
    const left = (await this.listStartFiles(folderId)).filter(file => file.trashed);
    const isDone = file => file.headRevisionId && file.headRevisionId === file.appProperties?.sisicMergedRevision;
    for (const file of left.filter(isDone)) await this.forgetMerge(file.id);
    for (const filename of new Set(left.filter(file => !isDone(file)).map(file => file.name))) {
      const current = await this.readJsonIndex(folderId, filename, {});
      await this.writeJsonIndex(folderId, filename, { ...current }, current);
    }
  }

  async forgetMerge(fileId) {
    const resp = await this.indexFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id&supportsAllDrives=true`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appProperties: { sisicMerging: null, sisicMergedRevision: null } }),
    }, 'Drive index merge');
    if (!resp.ok) console.warn('A merged list keeps its mark until the next start:', resp.status);
  }

  async trashFile(fileId, appProperties) {
    if (!fileId) throw new Error('Missing Drive file ID.');
    const params = new URLSearchParams({
      fields: 'id,name,trashed',
      supportsAllDrives: 'true',
    });
    const resp = await this.authorizedFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trashed: true, ...(appProperties && { appProperties }) }),
    }, 'Drive file trash');
    if (!resp.ok) throw new Error(`Drive file trash failed: ${resp.status} ${await resp.text()}`);
    return await resp.json();
  }

  async updateFileAppProperties(fileId, updates = {}) {
    if (!fileId) return null;
    const existing = await this.getAudioFileMetadata(fileId);
    if (!existing) return null;
    const params = new URLSearchParams({
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: 'true',
    });
    const resp = await this.authorizedFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        appProperties: { ...(existing.appProperties || {}), ...updates },
      }),
    }, 'Drive audio metadata update');
    if (!resp.ok) throw new Error(`Drive audio metadata update failed: ${resp.status} ${await resp.text()}`);
    return await resp.json();
  }

  async updateAudioFileMetadata(fileId, { name = '', appProperties = {} } = {}) {
    if (!fileId) return null;
    const existing = await this.getAudioFileMetadata(fileId);
    if (!existing) return null;
    const params = new URLSearchParams({
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: 'true',
    });
    const body = {
      appProperties: { ...(existing.appProperties || {}), ...appProperties },
    };
    if (name) body.name = name;
    const resp = await this.authorizedFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }, 'Drive audio metadata update');
    if (!resp.ok) throw new Error(`Drive audio metadata update failed: ${resp.status} ${await resp.text()}`);
    return await resp.json();
  }

  async listAudioFiles(folderId) {
    const escapedFolder = escapeDriveQuery(folderId);
    const q = `'${escapedFolder}' in parents and trashed=false`;
    const files = await this.driveList(q, AUDIO_FILE_FIELDS, 100);
    return files.filter(isAudioFileMetadata);
  }

  async syncSongIndex(folderId) {
    // Read before the listing, so a song the Mac adds meanwhile is merged in, not taken for a removed one.
    const previous = await this.readJsonIndex(folderId, SONG_INDEX_FILENAME, indexBody('songs', []));
    const audioFiles = await this.listAudioFiles(folderId);
    const previousSongs = Array.isArray(previous.songs) ? previous.songs : [];
    const previousByKey = new Map(previousSongs.filter(item => item.songKey).map(item => [item.songKey, item]));
    const previousByFileId = new Map(previousSongs.filter(item => item.driveFileId).map(item => [item.driveFileId, item]));
    const metadataFields = ['description', 'lyrics', 'genre', 'releaseDate', 'coverArtUrl', 'metadataStatus', 'metadataSource', 'metadataUpdatedAt', 'bpm', 'musicalKey', 'keyConfidence', 'energy', 'loudnessLufs', 'djMetadataVersion', 'djMetadataUpdatedAt', 'djAnalysisStatus', 'djAudioWindows', 'djRhythm'];
    const songs = audioFiles.map(file => {
      const entry = normalizeSongIndexEntry(file);
      const previousEntry = previousByKey.get(entry.songKey) || previousByFileId.get(entry.driveFileId);
      const newerAnalysis = (Date.parse(entry.djMetadataUpdatedAt) || 0) > (Date.parse(previousEntry?.djMetadataUpdatedAt) || 0);
      return previousEntry
        ? { ...entry, ...Object.fromEntries(metadataFields.filter(field => Object.prototype.hasOwnProperty.call(previousEntry, field)
          && (!newerAnalysis || !['bpm', 'musicalKey', 'keyConfidence', 'energy', 'loudnessLufs', 'djMetadataVersion', 'djMetadataUpdatedAt', 'djAnalysisStatus', 'djAudioWindows', 'djRhythm'].includes(field))).map(field => [field, previousEntry[field]])) }
        : entry;
    }).sort((a, b) => a.songKey.localeCompare(b.songKey));
    const body = indexBody('songs', songs, previous);
    await this.writeJsonIndex(folderId, SONG_INDEX_FILENAME, body, previous);
    this.songIndexCache = body;
    return body;
  }

  async readSongIndex(folderId, { forceRefresh = false } = {}) {
    if (this.songIndexCache && !forceRefresh) return this.songIndexCache;
    const body = await this.readJsonIndex(folderId, SONG_INDEX_FILENAME, indexBody('songs', []));
    this.songIndexCache = {
      ...body,
      songs: Array.isArray(body.songs) ? body.songs.map(song => normalizeSongIndexEntry(song)) : [],
    };
    return this.songIndexCache;
  }

  async findSongInIndex(song, folderId, { allowSimilarity = true } = {}) {
    const index = await this.readSongIndex(folderId);
    const songKey = getSongKey(song);
    const found = index.songs.find(entry => entry.songKey === songKey && entry.driveFileId);
    let matched = found;
    let similarity = null;

    if (!matched && allowSimilarity) {
      const match = findSimilarSongMatch(song, index.songs.filter(entry => entry.driveFileId), 'medium');
      if (match) {
        matched = match.song;
        similarity = match.similarity;
      }
    }

    if (!matched) return null;
    // The song index is metadata, not proof that the referenced Drive object
    // is still the audio file. Older queue versions could leave a job JSON ID
    // in this field after a replacement. Validate the object before returning
    // it to playback or to the download/review actions.
    const metadata = await this.getAudioFileMetadata(matched.driveFileId);
    if (!metadata) return null;
    return {
      id: metadata.id || matched.driveFileId,
      name: metadata.name || matched.filename,
      mimeType: metadata.mimeType || matched.mimeType || 'audio/mpeg',
      size: Number(metadata.size || matched.size || 0),
      modifiedTime: metadata.modifiedTime || matched.modifiedTime,
      similarity,
      appProperties: metadata.appProperties || {
        sisicAudio: 'true',
        sisicSongKey: matched.songKey,
        sisicArtist: matched.artist,
        sisicTrack: matched.track,
      },
    };
  }

  async confirmSongIndexMatch(folderId, songInput, matchedFile) {
    const song = asSongRecord(songInput);
    const entry = normalizeSongIndexEntry({
      id: matchedFile.id || matchedFile.driveFileId,
      name: matchedFile.name || matchedFile.filename || canonicalAudioFilename(song),
      mimeType: matchedFile.mimeType || 'audio/mpeg',
      size: matchedFile.size || 0,
      modifiedTime: matchedFile.modifiedTime || '',
      appProperties: matchedFile.appProperties || {},
    }, song);
    entry.confirmedMatch = true;
    entry.matchUpdatedAt = new Date().toISOString();
    const body = await this.mutateJsonIndex(folderId, SONG_INDEX_FILENAME, 'songs', [], songs => {
      const byKey = new Map(songs.filter(item => item.songKey).map(item => [item.songKey, item]));
      byKey.set(song.songKey, entry);
      return [...byKey.values()].sort((a, b) => a.songKey.localeCompare(b.songKey));
    });
    return body.songs.find(item => item.songKey === song.songKey) || entry;
  }

  async updateSongReview(folderId, songInput, reviewStatus, extra = {}) {
    const song = asSongRecord(songInput);
    const reviewedAt = new Date().toISOString();
    if (song.driveFileId) {
      await this.updateFileAppProperties(song.driveFileId, {
        sisicQualityStatus: reviewStatus,
        sisicQualityReviewedAt: reviewedAt,
      });
    }
    const body = await this.mutateJsonIndex(folderId, SONG_INDEX_FILENAME, 'songs', [], songs => {
      const byKey = new Map(songs.filter(item => item.songKey).map(item => [item.songKey, item]));
      const existing = byKey.get(song.songKey) || normalizeSongIndexEntry({
        id: song.driveFileId || '',
        name: song.filename || canonicalAudioFilename(song),
        mimeType: song.mimeType || 'audio/mpeg',
        size: song.size || 0,
        modifiedTime: song.modifiedTime || '',
        appProperties: {},
      }, song);
      byKey.set(song.songKey, {
        ...existing,
        qualityStatus: reviewStatus,
        qualityReviewedAt: reviewedAt,
        reviewNote: extra.reviewNote || existing.reviewNote || '',
      });
      return [...byKey.values()].sort((a, b) => a.songKey.localeCompare(b.songKey));
    });
    return body.songs.find(item => item.songKey === song.songKey) || null;
  }

  /**
   * The queue for a change. Old folders have one file per request, where two devices can make the same one twice: what
   * is in those files is taken into the one list with the next write, as the Mac worker does. The files stay.
   */
  async queueForChange(folderId) {
    const current = await this.readQueueIndex(folderId);
    if (current.storageMode === CANONICAL_QUEUE_STORAGE_MODE) return current;
    const jobs = new Map(current.jobs.map(job => [job.jobId, job]));
    for (const job of await this.listDownloadJobFiles(folderId, { strict: true })) {
      const known = jobs.get(job.jobId); // a request stopped in the browser is only stopped in the list
      if (job.jobId && !(String(known?.updatedAt || '') > String(job.updatedAt))) jobs.set(job.jobId, job);
    }
    const queue = {
      ...current, storageMode: CANONICAL_QUEUE_STORAGE_MODE,
      jobs: [...jobs.values()].map(job => ({ ...job, jobFileId: `queue:${job.jobId}`, jobFileName: QUEUE_INDEX_FILENAME })),
    };
    if (this.indexSnapshots?.has(current)) this.indexSnapshots.set(queue, this.indexSnapshots.get(current));
    return queue;
  }

  async readQueueIndex(folderId) {
    const body = await this.readJsonIndex(folderId, QUEUE_INDEX_FILENAME, indexBody('jobs', []));
    const queue = {
      ...body,
      jobs: Array.isArray(body.jobs) ? body.jobs : [],
    };
    // The copy remembers which Drive version it came from, for merging when it is written back.
    if (this.indexSnapshots?.has(body)) this.indexSnapshots.set(queue, this.indexSnapshots.get(body));
    return queue;
  }

  /**
   * `updates` may be a function of the job as Drive has it: the caller's copy can be older.
   * Returns the job as it stands in Drive afterwards, which the Mac may have decided in the meantime.
   */
  async updateQueueIndexJob(folderId, jobInput, updates = {}) {
    const current = await this.queueForChange(folderId);
    const existing = (current.jobs || []).find(job => job.jobId === jobInput?.jobId);
    if (!existing) throw new Error('The download job is no longer in the canonical Drive queue. Refresh and try again.');
    await this.assertJobRequester(existing);
    const updated = normalizeQueueIndexJob({
      ...existing,
      ...(typeof updates === 'function' ? updates(existing) : updates),
      requester: existing.requester,
      updatedAt: new Date().toISOString(),
    });
    const jobsById = new Map((current.jobs || []).map(job => [job.jobId, job]));
    jobsById.set(updated.jobId, updated);
    const body = indexBody(
      'jobs',
      [...jobsById.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))),
      current,
    );
    await this.writeJsonIndex(folderId, QUEUE_INDEX_FILENAME, body, current);
    return body.jobs.find(job => job.jobId === updated.jobId) || updated;
  }

  /** Changes a job unless the Mac has taken it up or finished it since `seen`, before this or while it is being written. */
  async changeWaitingJob(folderId, seen, updates) {
    const refuseIfTaken = ({ status }, doneBefore = false) => {
      if (status === 'downloading') throw new Error('Your Mac is already working on this download, so it was not changed.');
      if (status === 'done' && !doneBefore) throw new Error('This song is already downloaded, so nothing was changed.');
    };
    const saved = await this.updateQueueIndexJob(folderId, seen, job => {
      refuseIfTaken(job, seen.status === 'done');
      return updates(job);
    });
    refuseIfTaken(saved);
    return saved;
  }

  /** Takes the replaced file's length off requests nobody has touched since, before the Mac worker takes them up. */
  async forgetReplacedLengths(folderId) {
    if (!(await this.readQueueIndex(folderId)).jobs.some(holdsReplacedLength)) return;
    const current = await this.queueForChange(folderId);
    // The time stays as it was, so where the worker has taken the job meanwhile, what the worker wrote counts.
    const jobs = current.jobs.map(job => (holdsReplacedLength(job) ? { ...job, ...NO_OTHER_LENGTH, sourceDuration: '', durationSeconds: null, durationSource: '' } : job));
    await this.writeJsonIndex(folderId, QUEUE_INDEX_FILENAME, indexBody('jobs', jobs, current), current);
  }

  async recordSourceFeedback(folderId, songInput, candidate, decision) {
    if (songInput?.downloadJob?.jobId) {
      const queue = await this.readQueueIndex(folderId);
      const job = queue.jobs.find(item => item.jobId === songInput.downloadJob.jobId);
      if (job) await this.assertJobRequester(job);
    }
    const song = asSongRecord(songInput);
    const normalizedDecision = String(decision || '').toLowerCase();
    if (!['accepted', 'rejected'].includes(normalizedDecision)) throw new Error('Source feedback must be accepted or rejected.');
    const sourceUrl = candidateSourceUrl(candidate);
    const candidateId = candidateIdentity(candidate) || sourceUrl;
    if (!song.songKey || !candidateId || !sourceUrl) throw new Error('The YouTube candidate is missing its source URL.');
    const entry = {
      decisionId: crypto.randomUUID(),
      songKey: song.songKey,
      artist: song.artist || '',
      track: song.track || '',
      candidateId,
      sourceVideoId: candidate.videoId || candidate.id || '',
      sourceUrl,
      sourceTitle: candidate.title || '',
      sourceUploader: candidate.uploader || candidate.channel || '',
      decision: normalizedDecision,
      createdAt: new Date().toISOString(),
      createdBy: CLIENT_INSTANCE_ID,
    };
    await this.mutateJsonIndex(folderId, SOURCE_FEEDBACK_FILENAME, 'decisions', [], decisions => {
      const sameCandidate = item => (
        item.songKey === entry.songKey
        && (item.candidateId === entry.candidateId || item.sourceUrl === entry.sourceUrl)
      );
      return [...decisions.filter(item => !sameCandidate(item)), entry].slice(-500);
    });
    return entry;
  }

  async selectDownloadCandidate(folderId, songInput, candidate, options = {}) {
    const song = asSongRecord(songInput);
    const sourceUrl = candidateSourceUrl(candidate);
    if (!sourceUrl) throw new Error('The selected candidate has no YouTube URL.');
    const { allowLongDownload = false } = options;
    const candidateDurationSeconds = getKnownDurationSeconds(candidate);
    const existing = songInput?.downloadJob?.jobId
      ? songInput.downloadJob
      : await this.findDownloadJob(song, folderId);
    if (!existing?.jobId) {
      const result = await this.requestSongDownload(song, folderId, sourceUrl, {
        allowRedownload: true,
        replaceExisting: Boolean(song.driveFileId),
        replacementForFileId: song.driveFileId || '',
        reviewAction: 'accepted-candidate',
        allowLongDownload,
        durationSeconds: candidateDurationSeconds,
      });
      await this.recordSourceFeedback(folderId, song, candidate, 'accepted');
      return result;
    }
    const now = new Date().toISOString();
    const sourceVideoId = candidate.videoId || candidate.id || '';
    const lengthFor = job => {
      if (candidateDurationSeconds) return { durationSeconds: candidateDurationSeconds, durationSource: 'video' };
      const sameSource = Boolean(sourceVideoId && job.sourceVideoId === sourceVideoId) || (job.selectedSourceUrl || job.sourceUrl) === sourceUrl;
      if (sameSource && job.durationSeconds) return { durationSeconds: job.durationSeconds, durationSource: job.durationSource || 'video' };
      return { durationSeconds: catalogueLength(job), durationSource: catalogueLength(job) ? 'catalogue' : '' };
    };
    const updated = await this.changeWaitingJob(folderId, existing, job => ({
      status: 'queued',
      attempts: 0,
      lastError: '',
      nextAttemptAt: '',
      uploadedFileId: '',
      sourceUrl,
      selectedSourceUrl: sourceUrl,
      sourceVideoId,
      sourceTitle: candidate.title || '',
      sourceUploader: candidate.uploader || candidate.channel || '',
      sourceDuration: candidate.duration || '',
      ...NO_OTHER_LENGTH,
      ...lengthFor(job),
      sourceSelectionMode: 'reviewed-youtube-candidate',
      reviewState: 'accepted',
      reviewDecision: 'accepted',
      reviewDecisionAt: now,
      reviewCandidates: [],
      reviewAction: 'accepted-candidate',
      durationLimitExceeded: false,
      allowLongDownload: Boolean(allowLongDownload),
    }));
    await this.recordSourceFeedback(folderId, song, candidate, 'accepted');
    return { queued: true, alreadyQueued: false, job: updated };
  }

  async retryDownloadSearch(folderId, songInput, options = {}) {
    const song = asSongRecord(songInput);
    const { allowLongDownload = false } = options;
    const existing = songInput?.downloadJob?.jobId
      ? songInput.downloadJob
      : await this.findDownloadJob(song, folderId);
    if (!existing?.jobId) {
      return await this.requestSongDownload(song, folderId, '', { allowRedownload: true, allowLongDownload });
    }
    const updated = await this.changeWaitingJob(folderId, existing, job => ({
      status: 'queued',
      attempts: 0,
      lastError: '',
      nextAttemptAt: '',
      sourceUrl: '',
      selectedSourceUrl: '',
      sourceVideoId: '',
      sourceTitle: '',
      sourceUploader: '',
      sourceDuration: '',
      ...NO_OTHER_LENGTH,
      durationSeconds: catalogueLength(job),
      durationSource: catalogueLength(job) ? 'catalogue' : '',
      sourceSelectionMode: '',
      reviewState: 'search-again',
      reviewDecision: '',
      reviewDecisionAt: '',
      reviewCandidates: [],
      durationLimitExceeded: false,
      allowLongDownload: Boolean(allowLongDownload),
    }));
    return { queued: true, alreadyQueued: false, job: updated };
  }

  async trashDownloadRequest(folderId, jobInput) {
    const song = asSongRecord(jobInput || {});
    const existing = jobInput?.downloadJob?.jobId
      ? jobInput.downloadJob
      : await this.findDownloadJob(song, folderId);
    if (!existing?.jobId) {
      return { trashed: false, alreadyTrashed: true, queued: false, job: null };
    }
    if (existing.status === 'downloading') {
      throw new Error('This request is already active or uploaded and cannot be trashed here.');
    }
    if (existing.status === 'done' && existing.uploadedFileId) {
      return { trashed: false, alreadyTrashed: true, queued: false, job: existing };
    }
    const updated = await this.changeWaitingJob(folderId, existing, () => ({
      status: 'cancelled',
      lastError: 'Download request trashed by user.',
      nextAttemptAt: '',
      reviewState: 'trashed',
      reviewDecision: 'trashed',
      reviewDecisionAt: new Date().toISOString(),
      reviewCandidates: [],
      durationLimitExceeded: false,
      cancelledAt: new Date().toISOString(),
    }));
    return { trashed: true, alreadyTrashed: false, queued: false, job: updated };
  }

  async ensureDeletedIndex(folderId) {
    return await this.readJsonIndex(folderId, DELETED_INDEX_FILENAME, indexBody('deleted', []));
  }

  async readDeletedIndex(folderId) {
    const body = await this.ensureDeletedIndex(folderId);
    return {
      ...body,
      deleted: Array.isArray(body.deleted) ? body.deleted : [],
    };
  }

  findDeletedMatch(songInput, deleted = [], minimumConfidence = 'high') {
    const song = asSongRecord(songInput);
    const exact = deleted.find(item => item.songKey === song.songKey);
    if (exact) {
      return { deleted: exact, similarity: compareSongSimilarity(song, exact) };
    }
    const match = findSimilarSongMatch(song, deleted, minimumConfidence);
    return match ? { deleted: match.song, similarity: match.similarity } : null;
  }

  async removeDeletedSong(folderId, songInput) {
    const song = asSongRecord(songInput);
    const body = await this.mutateJsonIndex(folderId, DELETED_INDEX_FILENAME, 'deleted', [], deleted => (
      deleted.filter(item => item.songKey !== song.songKey && compareSongSimilarity(song, item).confidence !== 'high')
    ));
    return body.deleted;
  }

  async ensureDuplicateIndex(folderId) {
    return await this.readJsonIndex(folderId, DUPLICATE_INDEX_FILENAME, indexBody('duplicates', []));
  }

  async readDuplicateIndex(folderId) {
    const body = await this.ensureDuplicateIndex(folderId);
    return {
      ...body,
      duplicates: Array.isArray(body.duplicates) ? body.duplicates : [],
    };
  }

  async addDuplicateSong(folderId, songInput, extra = {}) {
    const entry = normalizeDuplicateEntry(songInput, extra);
    const body = await this.mutateJsonIndex(folderId, DUPLICATE_INDEX_FILENAME, 'duplicates', [], duplicates => {
      const byKey = new Map(duplicates.filter(item => item.songKey).map(item => [item.songKey, item]));
      byKey.set(entry.songKey, entry);
      return [...byKey.values()].sort((a, b) => String(b.duplicateAt || '').localeCompare(String(a.duplicateAt || '')));
    });
    return body.duplicates.find(item => item.songKey === entry.songKey) || entry;
  }

  async removeDuplicateSong(folderId, songInput) {
    const song = asSongRecord(songInput);
    const body = await this.mutateJsonIndex(folderId, DUPLICATE_INDEX_FILENAME, 'duplicates', [], duplicates => (
      duplicates.filter(item => item.songKey !== song.songKey)
    ));
    return body.duplicates;
  }

  async updateSongMetadata(folderId, songInput, updates = {}) {
    const song = asSongRecord(songInput);
    const allowedFields = ['artist', 'track', 'album', 'description', 'lyrics', 'genre', 'releaseDate', 'coverArtUrl', 'metadataStatus', 'metadataSource'];
    const patch = Object.fromEntries(
      allowedFields
        .filter(field => Object.prototype.hasOwnProperty.call(updates, field))
        .map(field => [field, String(updates[field] || '').trim()]),
    );
    const updatedAt = new Date().toISOString();
    let nextSong, driveFileId;

    const songBody = await this.mutateJsonIndex(folderId, SONG_INDEX_FILENAME, 'songs', [], songs => {
      const byKey = new Map(songs.filter(item => item.songKey).map(item => [item.songKey, item]));
      const existing = byKey.get(song.songKey) || {};
      // What is in Drive now, which another device may have changed since this one read it, plus this change.
      nextSong = asSongRecord({ ...song, ...existing, ...patch, songKey: song.songKey });
      driveFileId = existing.driveFileId || song.driveFileId || '';
      byKey.set(song.songKey, {
        ...existing,
        ...nextSong,
        songKey: song.songKey,
        filename: canonicalAudioFilename(nextSong),
        driveFileId,
        updatedAt,
        metadataUpdatedAt: updatedAt,
      });
      return [...byKey.values()].sort((a, b) => String(a.songKey).localeCompare(String(b.songKey)));
    });

    // Another device may have changed other fields of the song at the same moment: the file and the lists below get what
    // the song list holds after both, and are looked at again in case the other one came in between.
    let row = songBody.songs.find(item => item.songKey === song.songKey);
    for (let look = 0, named = ''; row && look < 4; look += 1) {
      const filename = canonicalAudioFilename(row);
      if (row.filename !== filename) {
        const { songs } = await this.mutateJsonIndex(folderId, SONG_INDEX_FILENAME, 'songs', [], songs => songs.map(item => (
          item.songKey === song.songKey ? { ...item, filename: canonicalAudioFilename(item) } : item
        )));
        row = songs.find(item => item.songKey === song.songKey);
        continue;
      }
      nextSong = asSongRecord(row);
      driveFileId = row.driveFileId || '';
      const properties = { sisicSongKey: song.songKey, sisicArtist: nextSong.artist, sisicTrack: nextSong.track, sisicAlbum: nextSong.album || '' };
      const name = JSON.stringify([driveFileId, filename, properties]);
      if (!driveFileId || name === named) break;
      await this.updateAudioFileMetadata(driveFileId, { name: filename, appProperties: properties });
      named = name;
      this.startListing = null;
      row = (await this.readJsonIndex(folderId, SONG_INDEX_FILENAME, songBody)).songs?.find(item => item.songKey === song.songKey);
    }

    const importJobId = song.driveImportJobId || song.downloadJob?.jobId || '';
    if (importJobId) {
      await this.mutateJsonIndex(folderId, QUEUE_INDEX_FILENAME, 'jobs', [], jobs => jobs.map(job => (
        job.jobId === importJobId || job.songKey === song.songKey
          ? { ...job, ...patch, songKey: song.songKey, expectedFilename: canonicalAudioFilename({ ...nextSong, ...job, ...patch }), metadataUpdatedAt: updatedAt, updatedAt }
          : job
      )));
    }

    try {
      const duplicateIndex = await this.readDuplicateIndex(folderId);
      if (duplicateIndex.duplicates.some(item => item.songKey === song.songKey)) {
        await this.mutateJsonIndex(folderId, DUPLICATE_INDEX_FILENAME, 'duplicates', [], duplicates => duplicates.map(item => (
          item.songKey === song.songKey ? { ...item, ...nextSong, songKey: song.songKey, driveFileId: driveFileId || item.driveFileId || '', updatedAt } : item
        )));
      }
    } catch (error) {
      console.warn('Duplicate metadata refresh skipped:', error);
    }
    return row || { ...nextSong, updatedAt };
  }

  async deleteReadySong(folderId, songInput) {
    const song = asSongRecord(songInput);
    if (!song.driveFileId) throw new Error('This Ready song does not have a Drive file ID.');
    const { finished, failed } = await this.deleteSongs(folderId, [song], 'ready-offload');
    if (failed.length) throw failed[0].error;
    return finished[0];
  }

  /** Notes the deletion first, so whatever fails after it, the song is not downloaded again and the rest can be finished. */
  async deleteSongs(folderId, songs, reason, onProgress) {
    const entries = songs.map(song => normalizeDeletedEntry(song, { reason, pending: true }));
    await this.changeDeleted(folderId, deleted => {
      const keys = new Set(entries.map(entry => entry.songKey)), ids = new Set(entries.map(deletionId));
      // An older file of the same song may still be waiting to be deleted.
      return [...entries, ...deleted.filter(item => !(item.pending ? ids.has(deletionId(item)) : keys.has(item.songKey)))];
    });
    return await this.finishDeletions(folderId, entries, onProgress);
  }

  async changeDeleted(folderId, change) {
    return await this.mutateJsonIndex(folderId, DELETED_INDEX_FILENAME, 'deleted', [], deleted => (
      change(deleted).sort((a, b) => String(b.deletedAt || '').localeCompare(String(a.deletedAt || '')))
    ));
  }

  /** Every step may be repeated. A file Drive refuses to trash keeps its song; a lost connection is tried again next time. */
  async finishDeletions(folderId, entries, onProgress = () => {}) {
    const gone = [], failed = [];
    for (const [index, entry] of entries.entries()) {
      try {
        if (entry.previousDriveFileId) await this.trashFile(entry.previousDriveFileId);
        gone.push(entry);
      } catch (error) {
        if (/\b404\b/.test(String(error?.message))) gone.push(entry); // already gone
        else failed.push({ entry, error });
      }
      onProgress(index + 1, entries.length);
    }
    const keys = new Set(gone.map(entry => entry.songKey));
    let back = new Set();
    if (gone.length) {
      const { songs: left } = await this.mutateJsonIndex(folderId, SONG_INDEX_FILENAME, 'songs', [], songs => songs.filter(item => !isDeletedBy(gone, item)));
      back = new Set(left.map(item => item.songKey).filter(key => keys.has(key))); // in Drive again, as another file
      if (gone.some(entry => entry.reason === 'duplicate-removed')) {
        await this.mutateJsonIndex(folderId, DUPLICATE_INDEX_FILENAME, 'duplicates', [], duplicates => (
          duplicates.filter(item => !isDeletedBy(gone, item))
        ));
      }
    }
    const refused = new Set(failed.filter(({ error }) => /failed: 40[03]\b/.test(error?.message)).map(({ entry }) => deletionId(entry)));
    if (gone.length || refused.size) {
      const done = new Set(gone.map(deletionId)), finished = new Set();
      await this.changeDeleted(folderId, deleted => deleted
        .filter(item => !(item.pending && (refused.has(deletionId(item)) || (done.has(deletionId(item)) && back.has(item.songKey)))))
        .map(({ pending, ...item }) => (pending && !done.has(deletionId(item)) ? { ...item, pending } : item))
        // One finished entry per song; the list has the newest first.
        .filter(item => item.pending || (!finished.has(item.songKey) && finished.add(item.songKey))));
    }
    return { finished: gone.map(({ pending: _, ...entry }) => entry), failed };
  }

  // Trashes the Drive audio (recoverable from Drive trash) for songs already marked as duplicates,
  // then drops them from the song and duplicate indexes with one write each.
  async removeDuplicateSongs(folderId, songInputs = [], onProgress) {
    const songs = songInputs.map(asSongRecord).filter(song => song.songKey);
    if (!songs.length) return { removed: [], failed: [] };
    const { finished, failed } = await this.deleteSongs(folderId, songs, 'duplicate-removed', onProgress);
    const byKey = new Map(songs.map(song => [song.songKey, song]));
    return {
      removed: finished.map(entry => byKey.get(entry.songKey)),
      failed: failed.map(({ entry, error }) => ({ song: byKey.get(entry.songKey), error })),
    };
  }

  async isFolderOwnedByMe(folderId) {
    const params = new URLSearchParams({ fields: 'ownedByMe' });
    const response = await this.driveGet(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?${params}`,
      'Drive folder ownership',
    );
    return (await response.json()).ownedByMe === true;
  }

  async readPlaylistIndex(folderId) {
    const body = await this.readJsonIndex(folderId, PLAYLIST_INDEX_FILENAME, indexBody('playlists', []));
    return {
      ...body,
      playlists: Array.isArray(body.playlists) ? body.playlists.map(normalizePlaylistIndexEntry) : [],
    };
  }

  async writePlaylistIndex(folderId, playlists = []) {
    const normalized = playlists
      .map(normalizePlaylistIndexEntry)
      .filter(playlist => playlist.playlistKey && String(playlist.name || '').trim());
    return await this.mutateJsonIndex(folderId, PLAYLIST_INDEX_FILENAME, 'playlists', [], () => normalized);
  }

  async readPlaybackLog(folderId) {
    const body = await this.readJsonIndex(folderId, PLAYBACK_LOG_FILENAME, indexBody('events', []));
    return {
      ...body,
      events: Array.isArray(body.events) ? body.events : [],
      dailySummaries: body.dailySummaries && typeof body.dailySummaries === 'object' && !Array.isArray(body.dailySummaries)
        ? body.dailySummaries
        : {},
    };
  }

  // One read-modify-write for a whole batch. Rejects on failure so the caller's
  // IndexedDB outbox can retry. Callers must serialize calls (see playbackLogSync).
  async appendPlaybackLogs(folderId, events = []) {
    const entries = (Array.isArray(events) ? events : []).map(event => {
      const clean = sanitizeEvent(event);
      return {
        ...clean,
        id: clean.id || crypto.randomUUID(),
        eventType: clean.eventType || 'playback-event',
        createdAt: clean.createdAt || new Date().toISOString(),
        createdBy: clean.createdBy || CLIENT_INSTANCE_ID,
      };
    });
    if (!entries.length) return [];
    const current = await this.readJsonIndex(folderId, PLAYBACK_LOG_FILENAME, indexBody('events', []));
    const merged = mergePlaybackLog(current, entries, { cap: MAX_PLAYBACK_LOG_EVENTS });
    const body = {
      ...indexBody('events', merged.events, current),
      schemaVersion: PLAYBACK_LOG_SCHEMA_VERSION,
      dailySummaries: merged.dailySummaries,
    };
    await this.writeJsonIndex(folderId, PLAYBACK_LOG_FILENAME, body, current);
    return entries;
  }

  async appendPlaybackLog(folderId, event = {}) {
    const [entry] = await this.appendPlaybackLogs(folderId, [event]);
    return entry;
  }

  /** With `perUser`, plays and playlists come from the account's own data, so the shared Drive files stay unread. */
  async loadDriveIndexes(folderId, { perUser = false } = {}) {
    const [songs, queue, deleted, duplicates, playlists, quota, playback] = await Promise.all([
      this.readSongIndex(folderId),
      this.readQueueIndex(folderId),
      this.readDeletedIndex(folderId),
      this.readDuplicateIndex(folderId),
      perUser ? {} : this.readPlaylistIndex(folderId),
      this.fetchStorageQuota(),
      perUser ? {} : this.readPlaybackLog(folderId),
    ]);
    // A deletion that was interrupted, here or on another device.
    const started = deleted.deleted.filter(entry => entry.pending);
    const isGoing = item => isDeletedBy(started, item);
    const staying = new Set(started.length ? (songs.songs || []).filter(item => !isGoing(item)).map(item => item.songKey) : []);
    if (started.length) this.finishDeletions(folderId, started).catch(error => console.warn('A deletion could not be finished yet:', error));
    this.finishMerges(folderId).catch(error => console.warn('A list could not be merged yet:', error));
    if ((queue.jobs || []).some(holdsReplacedLength)) this.forgetReplacedLengths(folderId).catch(error => console.warn('Waiting replacements could not be corrected yet:', error));
    return {
      songs: started.length ? (songs.songs || []).filter(item => !isGoing(item)) : songs.songs || [],
      jobs: queue.jobs || [],
      deleted: uniqueSongsByKey(deleted.deleted.filter(entry => !(entry.pending && staying.has(entry.songKey)))),
      duplicates: duplicates.duplicates.filter(item => !isGoing(item)),
      playlists: playlists.playlists || [],
      playbackEvents: playback.events || [],
      playbackSummaries: playback.dailySummaries || {},
      playbackEventsWithSummaries: perUser ? [] : driveLogToEvents(playback),
      quota,
    };
  }

  async getAudioFileMetadata(fileId) {
    if (!fileId) return null;
    const params = new URLSearchParams({
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: 'true',
    });
    try {
      const resp = await this.driveGet(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`,
        'Drive audio metadata'
      );
      const file = await resp.json();
      return isAudioFileMetadata(file) && !file.trashed ? file : null;
    } catch (error) {
      // Only a 404 says the file is gone. A dropped connection or a rate limit must not make a song look missing.
      if (/Drive API 404\b/.test(String(error?.message))) return null;
      throw error;
    }
  }

  getAudioStreamUrl(fileId) {
    if (!fileId) return '';
    const baseHref = typeof window === 'undefined' ? 'http://localhost/' : window.location.href;
    return getDriveAudioStreamUrl(fileId, import.meta.env?.BASE_URL || './', baseHref);
  }

  async findSongFile(songOrTitle, folderId, maybeArtist = '') {
    const song = typeof songOrTitle === 'object'
      ? asSongRecord(songOrTitle)
      : asSongRecord({ track: songOrTitle, artist: maybeArtist });
    const indexed = await this.findSongInIndex(song, folderId);
    if (indexed) return indexed;

    const songKey = getSongKey(song);
    const escapedFolder = escapeDriveQuery(folderId);
    const escapedKey = escapeDriveQuery(songKey);

    const metadataQuery = [
      `'${escapedFolder}' in parents`,
      'trashed=false',
      `appProperties has { key='sisicSongKey' and value='${escapedKey}' }`,
    ].join(' and ');
    const metadataMatches = await this.driveList(metadataQuery, AUDIO_FILE_FIELDS, 10);
    const metadataAudio = firstAudioFile(metadataMatches);
    if (metadataAudio) return metadataAudio;

    const escapedName = escapeDriveQuery(canonicalAudioFilename(song));
    const filenameQuery = `name='${escapedName}' and '${escapedFolder}' in parents and trashed=false`;
    const filenameMatches = await this.driveList(filenameQuery, AUDIO_FILE_FIELDS, 10);
    return firstAudioFile(filenameMatches);
  }

  async readJsonFile(fileId, label = 'Drive JSON file') {
    const resp = await this.driveGet(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, label);
    return await resp.json();
  }

  async listDownloadJobFiles(folderId, { strict = false } = {}) {
    const escapedFolder = escapeDriveQuery(folderId);
    const q = `name contains 'sisic-job-' and '${escapedFolder}' in parents and trashed=false`;
    const files = await this.driveList(q, JOB_FILE_FIELDS, 100);
    const jobs = [];
    for (const file of files) {
      try {
        const content = await this.readJsonFile(file.id, 'Drive job file');
        const job = normalizeJob(content, file);
        if (job) jobs.push(job);
      } catch (error) {
        if (strict && !(error instanceof SyntaxError)) throw error; // one that is not JSON will never be readable
        console.error('Failed to read Drive job file:', file.name, error);
      }
    }
    return jobs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  async listDownloadJobs(folderId) {
    const index = await this.readQueueIndex(folderId);
    if (Array.isArray(index.jobs)) {
      return index.jobs.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    }
    return [];
  }

  async findDownloadJob(song, folderId) {
    const songKey = getSongKey(song);
    const queueIndex = await this.readQueueIndex(folderId);
    const indexed = [...(queueIndex.jobs || [])]
      .filter(job => job.songKey === songKey)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
    // The old files stay when they are taken into the one list, so from then on only the list counts.
    if (indexed || queueIndex.storageMode === CANONICAL_QUEUE_STORAGE_MODE) return indexed || null;

    const escapedFolder = escapeDriveQuery(folderId);
    const escapedKey = escapeDriveQuery(songKey);
    const q = [
      `name contains 'sisic-job-'`,
      `'${escapedFolder}' in parents`,
      'trashed=false',
      `appProperties has { key='sisicSongKey' and value='${escapedKey}' }`,
    ].join(' and ');
    const files = await this.driveList(q, JOB_FILE_FIELDS, 20);
    const jobs = [];
    for (const file of files) {
      try {
        const content = await this.readJsonFile(file.id, 'Drive job file');
        const job = normalizeJob(content, file);
        if (job) jobs.push(job);
      } catch (error) {
        console.error('Failed to read Drive job file:', file.name, error);
      }
    }
    return jobs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] || null;
  }

  /**
   * A job of the same song that is already waiting is returned instead of adding a second one; see oneJobPerSong.
   * `unless(row)`: whether the job of this name that is in Drive by now is to be returned instead of written over.
   */
  async createJobFile(job, folderId, { unless = () => false } = {}) {
    const requester = await this.getCurrentDriveUser();
    const currentQueue = await this.queueForChange(folderId);
    // Two devices that ask for a song at one moment see the same jobs, and so give theirs the same name: it is one job.
    const jobId = job.jobId || await nameAfter([job.songKey, ...(currentQueue.jobs || []).filter(item => item.songKey === job.songKey).map(item => item.jobId).sort()]);
    job = { ...job, jobId, requester };
    const there = currentQueue.jobs.find(item => item.jobId === jobId);
    if (there && unless(there)) return there;
    const normalized = normalizeJob(job, {
      id: `queue:${job.jobId}`,
      name: QUEUE_INDEX_FILENAME,
    });
    const jobsById = new Map((currentQueue.jobs || []).map(item => [item.jobId, item]));
    jobsById.set(normalized.jobId, normalized);
    const body = oneJobPerSong(indexBody(
      'jobs',
      [...jobsById.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))),
      currentQueue,
    ));
    const mine = () => body.jobs.find(item => item.jobId === normalized.jobId);
    if (mine()) {
      body.storageMode = CANONICAL_QUEUE_STORAGE_MODE;
      await this.writeJsonIndex(folderId, QUEUE_INDEX_FILENAME, body, currentQueue);
    }
    return { ...normalized, ...(mine() || body.jobs.find(item => item.songKey === normalized.songKey && ACTIVE_JOB_STATUSES.includes(item.status))) }; // as it stands in Drive, which another device may have decided
  }

  async uploadImportSource(file, folderId, jobId) {
    const safeName = String(file?.name || 'source-audio').replace(/[\\/]/g, '_');
    const metadata = {
      name: `sisic-import-source-${jobId}-${safeName}`,
      parents: [folderId],
      mimeType: file?.type || 'audio/mpeg',
      appProperties: {
        sisicImportSource: 'true',
        sisicImportJobId: jobId,
      },
    };
    const createForm = () => {
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: JOB_MIME_TYPE }));
      form.append('file', file, safeName);
      return form;
    };

    const resp = await this.authorizedFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime,appProperties', {
      method: 'POST',
      body: createForm(),
    }, 'Drive import source upload');
    if (!resp.ok) throw new Error(`Drive import source upload failed: ${resp.status} ${await resp.text()}`);
    return await resp.json();
  }

  async createImportedAudioJob(songInput, file, folderId) {
    const song = asSongRecord(songInput);
    // The same file is the same import, so trying again after a lost answer finds what the first try left.
    const jobId = /^[0-9a-f]{64}$/.test(song.fileIdentity) ? `import-${song.fileIdentity}` : crypto.randomUUID();
    const inQueue = async () => {
      this.startListing = null;
      return (await this.readQueueIndex(folderId)).jobs;
    };
    const queued = await inQueue();
    const earlier = queued.find(item => item.jobId === jobId);
    if (earlier && ACTIVE_JOB_STATUSES.includes(earlier.status)) return earlier;
    // Imported already, also when the answer to that was lost. One that failed is tried again below.
    if (earlier?.status === 'done' && earlier.songKey === song.songKey && await this.getAudioFileMetadata(earlier.uploadedFileId)) return earlier;
    const sources = await this.driveList(`'${escapeDriveQuery(folderId)}' in parents and trashed=false and appProperties has { key='sisicImportSource' and value='true' }`, 'files(id,size,createdTime,appProperties)', 100);
    const age = item => Date.now() - Date.parse(item.createdTime);
    const left = sources.find(item => item.appProperties?.sisicImportJobId === jobId && (!item.size || Number(item.size) === file.size)
      && (item.id === earlier?.sourceFileId || !(age(item) > SOURCE_REUSE_MS)));
    const source = left || await this.uploadImportSource(file, folderId, jobId);
    for (const { id } of sources.filter(item => item.id !== source.id && age(item) > SOURCE_KEEP_MS && !queued.some(job => job.sourceFileId === item.id))) {
      this.trashFile(id).catch(error => console.warn('An old import source could not be removed:', error));
    }
    const now = new Date().toISOString();
    const job = {
      schemaVersion: 1,
      jobId,
      songKey: song.songKey,
      track: song.track,
      artist: song.artist,
      album: song.album || '',
      description: song.description || '',
      lyrics: song.lyrics || '',
      genre: song.genre || '',
      releaseDate: song.releaseDate || '',
      expectedFilename: canonicalAudioFilename(song),
      status: 'queued',
      attempts: 0,
      lastError: '',
      createdAt: now,
      updatedAt: now,
      uploadedFileId: '',
      sourceUrl: '',
      sourceFileId: source.id,
      sourceFileName: file.name || '',
      sourceMimeType: file.type || 'audio/mpeg',
      durationSeconds: getKnownDurationSeconds(song) || null,
      requestedBy: 'browser-import',
      allowRedownload: true,
    };

    try {
      // Uploading takes time: another tab may have made this very job meanwhile, and the Mac may even be done with it.
      return await this.createJobFile(job, folderId, {
        unless: row => (row.status !== earlier?.status || row.createdAt !== earlier.createdAt) && [...ACTIVE_JOB_STATUSES, 'done'].includes(row.status),
      });
    } catch (error) {
      // The job may be in Drive although the answer to it was lost, and the worker may even be done with it. The source
      // stays in any case: another try, here or on another device, may be about to use it.
      const jobs = await inQueue().catch(() => null);
      const saved = jobs?.find(item => item.jobId === jobId && item.createdAt === now);
      if (saved) return saved;
      throw error;
    }
  }

  /** Asking again while the first request is still being written is the same request. */
  requestSongDownload(songInput, folderId, sourceUrl = '', options = {}) {
    const song = asSongRecord(songInput);
    this.songRequests ||= new Map();
    let request = this.songRequests.get(song.songKey);
    if (!request) {
      request = this.requestSongOnce(song, folderId, sourceUrl, options).finally(() => this.songRequests.delete(song.songKey));
      this.songRequests.set(song.songKey, request);
    }
    return request;
  }

  async requestSongOnce(song, folderId, sourceUrl, options) {
    const {
      auto = false,
      allowRedownload = false,
      allowLongDownload = false,
      durationSeconds = null,
      replaceExisting = false,
      replacementForFileId = '',
      reviewAction = '',
      facts = {},
    } = options;
    const deletedIndex = await this.readDeletedIndex(folderId);
    const deletedMatch = this.findDeletedMatch(song, deletedIndex.deleted, 'high');
    if (deletedMatch && !allowRedownload) {
      return {
        queued: false,
        alreadyQueued: false,
        blocked: true,
        deleted: deletedMatch.deleted,
        job: {
          jobId: `deleted-${song.songKey}`,
          songKey: song.songKey,
          artist: song.artist,
          track: song.track,
          status: 'blocked',
          lastError: 'This song was intentionally deleted from Drive.',
          updatedAt: deletedMatch.deleted.deletedAt || new Date().toISOString(),
        },
      };
    }
    if (deletedMatch && allowRedownload) {
      await this.removeDeletedSong(folderId, song);
    }

    const existing = await this.findDownloadJob(song, folderId);
    if (existing) await this.assertJobRequester(existing);
    if (existing && ACTIVE_JOB_STATUSES.includes(existing.status)) {
      if (holdsReplacedLength(existing)) {
        const { durationSeconds: known = null } = await facts;
        const job = await this.updateQueueIndexJob(folderId, existing, current => (holdsReplacedLength(current)
          ? { ...NO_OTHER_LENGTH, sourceDuration: '', durationSeconds: known, durationSource: known ? 'catalogue' : '' } : {}));
        return { queued: false, alreadyQueued: true, job };
      }
      return { queued: false, alreadyQueued: existing.status !== 'done', job: existing };
    }
    // Finished once, but its file may have been deleted since.
    if (existing?.status === 'done' && !replaceExisting && await this.getAudioFileMetadata(existing.uploadedFileId)) {
      return { queued: false, alreadyQueued: false, job: existing };
    }

    const found = await facts; // looked up while the lists above were read
    // A replaced file's length is the wrong version's length; matching on it would reject the right one.
    const replacing = replaceExisting || Boolean(existing && isReplacementJob(existing)); // also after a replacement that failed
    const before = existing || {};
    // A length without a video to go with it is only as good as where the song got it: often from its last request.
    const fromJob = getKnownDurationSeconds(song) === getKnownDurationSeconds(before) && !catalogueLength(before);
    const songLength = (!replacing && !fromJob && getKnownDurationSeconds(song)) || found.durationSeconds || catalogueLength(before);
    const videoLength = sourceUrl ? getKnownDurationSeconds({ durationSeconds }) : null;
    const now = new Date().toISOString();
    const job = {
      schemaVersion: 1,
      songKey: song.songKey,
      track: song.track,
      artist: song.artist,
      album: song.album || found.album || '',
      description: song.description || '',
      lyrics: song.lyrics || '',
      genre: song.genre || found.genre || '',
      releaseDate: song.releaseDate || found.releaseDate || '',
      coverArtUrl: [song.coverArtUrl, found.coverArtUrl].find(url => /^https:/.test(url)) || '', // not a drawn stand-in
      expectedFilename: canonicalAudioFilename(song),
      status: 'queued',
      attempts: 0,
      lastError: '',
      createdAt: now,
      updatedAt: now,
      uploadedFileId: '',
      sourceUrl,
      durationSeconds: videoLength || songLength,
      durationSource: videoLength ? 'video' : songLength ? 'catalogue' : '',
      durationLimitExceeded: false,
      allowLongDownload: Boolean(allowLongDownload),
      qualityStatus: replacing && (reviewAction || before.reviewAction) === 'reject-video' ? 'pending-replacement' : '',
      reviewAction: reviewAction || (replacing && before.reviewAction) || '',
      // Asked again after a replacement that failed: still for the same file.
      replacementForFileId: replacementForFileId || (replacing ? before.replacementForFileId || before.previousUploadedFileId || song.driveFileId || '' : ''),
      requestedBy: auto ? 'playlist-readiness' : 'browser',
      allowRedownload: Boolean(allowRedownload),
    };
    const created = await this.createJobFile(job, folderId);
    if (created.createdAt !== job.createdAt) return { queued: false, alreadyQueued: true, job: created };
    return { queued: true, alreadyQueued: false, job: created };
  }
}

export const driveService = new GoogleDriveService();
