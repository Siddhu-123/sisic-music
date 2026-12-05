import React, { lazy, Suspense, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { BarChart3, Home, Search, Library, Music2, RefreshCw, TrendingUp, X, FolderOpen, HardDriveDownload, FileDown, Sliders, Sparkles, Compass, Copy, MoreHorizontal, Plus, Trash2 } from 'lucide-react';
import {
  addSongToPlaylist,
  createPlaylist,
  deletePlaylist,
  clearSongPlayable,
  enqueueSyncOutbox,
  claimSyncOutbox,
  useLibrarySnapshot,
  getPlaylistSnapshotForDrive,
  markSongPlayable,
  removeSongFromPlaylist,
  resetLocalDatabase,
  recordPlaybackEvent,
  syncDownloadJobsToDb,
  touchSongPlayed,
  syncPlaylistIndexToDb,
  updateSongPipelineStatus,
  updateSongMetadataInDb,
  updateSyncOutbox,
  upsertSongToDb,
  db,
} from './db.js';
import { driveService } from './services/GoogleDriveService.js';
import { createPlaybackLogSyncer, dropShadowedSynthetic } from './services/playbackLogSync.js';
import { useAudioPlayer } from './hooks/useAudioPlayer.js';
import { useAuth, DRIVE_FOLDER_ID } from './hooks/useAuth.js';
import { seedTestLibraryIfEmpty } from './services/testLibrarySeed.js';
import { AsyncArtworkImage, DownloadStatusPanel, ImportStatusPanel, MacWorkerTasksPanel, PlayerBar, SongCard, SongInfoPanel, SongReviewPanel, LoginScreen, SyncBanner } from './components/Components.jsx';
import { PlaylistTile } from './components/PlaylistTile.jsx';
import { VirtualSongGrid } from './components/VirtualSongGrid.jsx';
import { ExploreView } from './components/ExploreView.jsx';
import { DeletePlaylistModal } from './components/DeletePlaylistModal.jsx';
import { ThemeToggle } from './components/ThemeToggle.jsx';
import { ToastContainer } from './components/Toast.jsx';
import { useToast } from './hooks/useToast.js';
import { useDialogFocus } from './hooks/useDialogFocus.js';
import { asSongRecord, getSongKey, normalizeText } from './songIdentity.js';
import { collectAudioFiles, importAudioFiles } from './services/importService.js';
import { buildUpNextRecommendations, enrichPlaybackEvent } from './services/contextualRecommendationService.js';
import { GEMMA2_DIMENSIONS, GEMMA2_MODEL, getSongVectors, importGemmaVectors, syncGemmaVectorsFromService } from './services/gemmaVectors.js';
import { getGemmaServiceConfig } from './services/gemmaServiceConfig.js';
import { GemmaServicePanel } from './components/GemmaServicePanel.jsx';
import { useAdaptiveDjMode } from './hooks/useAdaptiveDjMode.js';
import { REAL_LISTEN_FRACTION, REAL_LISTEN_SECONDS, blockedForAppPick, buildListeningMemory } from './services/listeningMemory.js';
import { getActiveRadio } from './services/infiniteRadio.js';
import {
  formatDurationSeconds,
  getKnownDurationSeconds,
  MAX_DOWNLOAD_DURATION_SECONDS,
} from './services/downloadPolicy.js';
import { formatStorageError, STORAGE_QUOTA_EVENT } from './services/storageQuota.js';
import { broadcastTabMessage, subscribeStorageKey, subscribeTabMessages } from './services/tabSync.js';
import { useHashRoute, metadataPath } from './hooks/useHashRoute.js';
import { ConfirmDialog } from './components/ConfirmDialog.jsx';
import './App.css';
import './responsive-ui.css';
import './player-reference.css';
import './navigation.css';

const QueuePanel = lazy(() => import('./components/QueuePanel.jsx').then(module => ({ default: module.QueuePanel })));
const ConstellationView = lazy(() => import('./components/views/ConstellationView.jsx').then(module => ({ default: module.ConstellationView })));
const EqualizerModal = lazy(() => import('./components/EqualizerModal.jsx').then(module => ({ default: module.EqualizerModal })));
const RecommendationsModal = lazy(() => import('./components/RecommendationsModal.jsx').then(module => ({ default: module.RecommendationsModal })));
const TasteProfileModal = lazy(() => import('./components/TasteProfileModal.jsx').then(module => ({ default: module.TasteProfileModal })));

const VIEWS = { HOME: 'home', EXPLORE: 'explore', LIBRARY: 'library', DUPLICATES: 'duplicates', DOWNLOADS: 'downloads', CONSTELLATION: 'constellation' };
const EMPTY_LIBRARY = { songs: [], playlists: [], downloadJobs: [], importJobs: [], embeddingJobs: [], syncOutbox: [], playbackEvents: [], error: '' };
const EMPTY_SONGS = [];
const EMPTY_METRICS = {};
const TRACK_COLLATOR = new Intl.Collator();
const AUTO_QUEUE_LIMIT = 10;
const LISTENING_HISTORY_KEY = 'listening history';
function useEventCallback(handler) {
  const ref = useRef(handler);
  useLayoutEffect(() => { ref.current = handler; }, [handler]);
  return useCallback((...args) => ref.current(...args), []);
}

function sourceHash(value = '') {
  let hash = 2166136261;
  for (const character of String(value)) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(36);
}

function isDeletablePlaylist(playlist) {
  if (!playlist || !playlist.playlistKey) return false;
  const key = playlist.playlistKey;
  const norm = normalizeText(playlist.name || '');
  if (key === LISTENING_HISTORY_KEY) return false;
  if (key === 'liked songs' || norm === 'liked songs') return false;
  return true;
}

function errorMessage(error) {
  return formatStorageError(error, 'Unknown browser storage error.');
}

function durationLimitMessage(song = {}, durationSeconds = getKnownDurationSeconds(song)) {
  const label = song.track || song.title || 'This song';
  return `"${label}" is ${formatDurationSeconds(durationSeconds)} long and exceeds the ${formatDurationSeconds(MAX_DOWNLOAD_DURATION_SECONDS)} download limit.`;
}

async function downloadDurationDecision(song = {}, { automatic = false, allowLongDownload = false } = {}, confirmAction) {
  const durationSeconds = getKnownDurationSeconds(song);
  if (allowLongDownload || !durationSeconds || durationSeconds <= MAX_DOWNLOAD_DURATION_SECONDS) {
    return { allowed: true, durationSeconds, allowLongDownload };
  }

  const message = durationLimitMessage(song, durationSeconds);
  if (automatic) {
    return {
      allowed: false,
      durationSeconds,
      durationLimitExceeded: true,
      requestTrashed: true,
      message: `${message} No automatic download request was created.`,
    };
  }

  const confirmed = await confirmAction(
    `${message}\n\nConfirm to download anyway. Cancel to trash this download request.`,
  );
  return {
    allowed: confirmed,
    durationSeconds,
    durationLimitExceeded: true,
    allowLongDownload: confirmed,
    requestTrashed: !confirmed,
    message: confirmed ? `${message} Download approved.` : `${message} Download request trashed.`,
  };
}

function youtubeFeedbackCandidate(song) {
  const sourceUrl = song?.sourceUrl || song?.selectedSourceUrl || '';
  if (!sourceUrl) return null;
  let parsed;
  try {
    parsed = new URL(sourceUrl);
    const hostname = parsed.hostname.toLowerCase();
    if (!['youtube.com', 'www.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be'].includes(hostname)) return null;
  } catch {
    return null;
  }
  const pathParts = parsed.pathname.split('/').filter(Boolean);
  const videoId = song.sourceVideoId || parsed.searchParams.get('v') || pathParts[pathParts.length - 1] || '';
  return {
    candidateId: videoId || sourceUrl,
    videoId,
    url: sourceUrl,
    title: song.sourceTitle || '',
    uploader: song.sourceUploader || '',
  };
}

const CATALOGUE_CHUNK_SIZE = 150;

function scheduleIdleWork(callback, timeout = 1200) {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(callback, { timeout });
    return () => window.cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(callback, Math.min(timeout, 250));
  return () => window.clearTimeout(id);
}

function isSyncRetryReady(operation) {
  if (!operation.nextAttemptAt) return true;
  const retryAt = Date.parse(operation.nextAttemptAt);
  return !Number.isFinite(retryAt) || retryAt <= Date.now();
}

function syncRetryDelayMs(attempts) {
  return Math.min(5 * 60 * 1000, 30 * 1000 * (2 ** Math.max(0, attempts - 1)));
}

function formatBytes(bytes = 0) {
  if (!bytes) return '0 MB';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes) || 0;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value >= 10 || unitIndex < 2 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

function currentGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function timestampValue(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number(value) || 0;
}

function isPlayable(song) {
  return Boolean(song?.driveFileId);
}

function mergePlaybackEvents(playbackEvents = [], drivePlaybackEvents = [], syncOutbox = []) {
  const queuedEvents = syncOutbox
    .filter(item => item.entityType === 'playback-event' && item.payload?.id)
    .map(item => item.payload);
  const eventsById = new Map([...drivePlaybackEvents, ...playbackEvents, ...queuedEvents].map(event => [event.id || event.eventId, event]));
  return dropShadowedSynthetic([...eventsById.values()]).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

function buildAnalyticsExport({ songs = [], playlists = [], downloadJobs = [], importJobs = [], embeddingJobs = [], playbackEvents = [], drivePlaybackEvents = [], syncOutbox = [] }) {
  const events = mergePlaybackEvents(playbackEvents, drivePlaybackEvents, syncOutbox);
  const starts = events.filter(event => ['playback-start', 'playback-resume'].includes(event.eventType));
  const listenedSeconds = events
    .filter(event => ['playback-complete', 'playback-short-ended', 'playback-pause', 'playback-stop', 'user-skip', 'user-prev', 'playback-stream-error'].includes(event.eventType))
    .reduce((total, event) => total + Math.max(0, Number(event.positionSeconds) || 0), 0);
  const songByKey = new Map(songs.map(song => [song.songKey, song]));
  const countBy = (items, key) => items.reduce((counts, item) => {
    const value = String(item[key] || 'Unknown').trim() || 'Unknown';
    counts[value] = (counts[value] || 0) + 1;
    return counts;
  }, {});
  const artistListening = {};
  const artistListeningSeconds = {};
  const startsBySong = {};
  for (const event of starts) {
    const artist = event.artist || songByKey.get(event.songKey)?.artist || 'Unknown';
    artistListening[artist] = (artistListening[artist] || 0) + 1;
    startsBySong[event.songKey] = (startsBySong[event.songKey] || 0) + 1;
  }
  for (const event of events.filter(item => ['playback-complete', 'playback-short-ended', 'playback-pause', 'playback-stop', 'user-skip', 'user-prev', 'playback-stream-error'].includes(item.eventType))) {
    const artist = event.artist || songByKey.get(event.songKey)?.artist || 'Unknown';
    artistListeningSeconds[artist] = (artistListeningSeconds[artist] || 0) + Math.max(0, Number(event.positionSeconds) || 0);
  }

  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    songs: songs.map(song => ({ ...song })),
    playlists: playlists.map(playlist => ({ ...playlist })),
    downloadJobs: downloadJobs.map(job => ({ ...job })),
    importJobs: importJobs.map(job => ({ ...job })),
    embeddingJobs: embeddingJobs.map(job => ({ ...job })),
    metrics: {
      totalSongs: songs.length,
      totalArtists: new Set(songs.map(song => song.artist).filter(Boolean)).size,
      totalPlayCount: songs.reduce((total, song) => total + (Number(song.playCount) || 0), 0),
      totalPlaybackEvents: events.length,
      totalPlaybackStarts: starts.length,
      replayCount: Object.values(startsBySong).reduce((total, count) => total + Math.max(0, count - 1), 0),
      skipCount: events.filter(event => event.eventType === 'user-skip').length,
      estimatedListeningSeconds: Math.round(listenedSeconds),
      estimatedListeningMinutes: Math.round(listenedSeconds / 60),
      uniquePlayedSongs: new Set(starts.map(event => event.songKey).filter(Boolean)).size,
      uniquePlayedArtists: new Set(starts.map(event => event.artist || songByKey.get(event.songKey)?.artist).filter(Boolean)).size,
      playbackEventTypes: countBy(events, 'eventType'),
      topArtistsByStarts: Object.entries(artistListening)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 25)
        .map(([artist, plays]) => ({ artist, plays })),
      topArtistsByListeningSeconds: Object.entries(artistListeningSeconds)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 25)
        .map(([artist, seconds]) => ({ artist, seconds: Math.round(seconds) })),
      replaysBySong: Object.entries(startsBySong)
        .map(([songKey, count]) => ({ songKey, track: songByKey.get(songKey)?.track || '', artist: songByKey.get(songKey)?.artist || '', plays: count, replays: Math.max(0, count - 1) }))
        .filter(item => item.replays > 0)
        .sort((a, b) => b.replays - a.replays),
    },
    playbackEvents: events,
  };
}

function mergeJob(song, jobBySongKey) {
  if (!song?.songKey) return song;
  const job = jobBySongKey.get(song.songKey) || song.downloadJob || null;
  if (!job) return song.downloadJob === null ? song : { ...song, downloadJob: null };
  const uploadedFileId = String(job.uploadedFileId || '');
  const isJobFileReference = uploadedFileId && (
    uploadedFileId.startsWith('queue:') || uploadedFileId === String(job.jobFileId || '')
  );
  const uploadedDriveFileId = job.status === 'done' && uploadedFileId && !isJobFileReference
    ? uploadedFileId
    : '';
  return {
    ...song,
    driveFileId: uploadedDriveFileId || song.driveFileId || null,
    filename: job.filename || song.filename || '',
    sourceUrl: job.sourceUrl || song.sourceUrl || '',
    sourceTitle: job.sourceTitle || song.sourceTitle || '',
    sourceUploader: job.sourceUploader || song.sourceUploader || '',
    sourceSelectionMode: job.sourceSelectionMode || song.sourceSelectionMode || '',
    qualityStatus: job.qualityStatus || song.qualityStatus || '',
    downloadJob: job,
  };
}

function playableStatus(song) {
  if (song?.isDeleted) return 'deleted';
  if (song?.driveFileId) return 'ready';
  return song?.downloadJob?.status || (song?.isCatalogueOnly ? 'catalogue' : 'missing');
}

function usePanelValue(name, { route, openPanel, closePanel }) {
  const [selection, setSelection] = useState(null);
  const setValue = useCallback(value => {
    if (typeof value === 'function') { setSelection(value); return; }
    if (!value) { closePanel(name); return; }
    setSelection(value);
    const params = {};
    for (const key of ['songKey', 'artist', 'track', 'album', 'genre', 'playlistKey', 'name']) {
      if (value[key]) params[`${name}-${key}`] = value[key];
    }
    openPanel(name, params);
  }, [name, openPanel, closePanel]);
  const fallback = Object.fromEntries(['songKey', 'artist', 'track', 'album', 'genre', 'playlistKey', 'name'].map(key => [key, route.params.get(`${name}-${key}`) || '']));
  if (name === 'playlist') Object.assign(fallback, { song: null, selectedKeys: [], newPlaylistName: '', busy: false });
  if (name === 'info' && !fallback.songKey) fallback.songKey = route.params.get('song') || '';
  const matches = selection && (selection.songKey || selection.playlistKey || '') === (fallback.songKey || fallback.playlistKey || '');
  return [route.panel === name ? (matches ? selection : fallback) : null, setValue];
}

function App() {
  const { isAuthenticated, hasAuthorizedSession, isTestSession, isAuthorizing, isSyncing, syncStatus, error: authError, login, syncLibrary, setupStatus } = useAuth();

  useEffect(() => {
    if (!isTestSession) return;
    seedTestLibraryIfEmpty().catch(err => console.warn('Test library seed failed:', err));
  }, [isTestSession]);
  const player = useAudioPlayer();
  const { toasts, addToast, dismissToast } = useToast();
  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true));
  const lastQuotaNoticeRef = useRef(0);

  const [theme, setTheme] = useState(() => {
    try {
      const saved = localStorage.getItem('sisic_theme');
      if (saved === 'dark' || saved === 'light') return saved;
      if (typeof document !== 'undefined') {
        const docTheme = document.documentElement.getAttribute('data-theme');
        if (docTheme === 'dark' || docTheme === 'light') return docTheme;
      }
      if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
      }
    } catch (e) {
      console.warn('Unable to read initial theme:', e);
    }
    return 'light';
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#070a13' : '#e7e8ec');
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme(prev => {
      const next = prev === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem('sisic_theme', next);
      } catch (e) {
        console.warn('Unable to persist theme:', e);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    try {
      if (localStorage.getItem('sisic_theme')) return undefined;
      const media = window.matchMedia('(prefers-color-scheme: dark)');
      const handleChange = e => {
        const next = e.matches ? 'dark' : 'light';
        setTheme(next);
      };
      media.addEventListener('change', handleChange);
      return () => media.removeEventListener('change', handleChange);
    } catch (e) {
      console.warn('Theme preference listener unavailable:', e);
      return undefined;
    }
  }, []);

  useEffect(() => subscribeStorageKey('sisic_theme', next => {
    if (next === 'dark' || next === 'light') setTheme(next);
  }), []);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    const onQuotaExceeded = event => {
      const now = Date.now();
      if (now - lastQuotaNoticeRef.current < 4000) return;
      lastQuotaNoticeRef.current = now;
      const message = event?.detail?.message || formatStorageError({ name: 'QuotaExceededError' });
      setActionError(message);
      addToast(message, 6000);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener(STORAGE_QUOTA_EVENT, onQuotaExceeded);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener(STORAGE_QUOTA_EVENT, onQuotaExceeded);
    };
  }, [addToast]);

  const routing = useHashRoute();
  const { route, navigate, openPanel, closePanel, updateParams } = routing;
  const view = route.view;
  const selectedPlaylistKey = route.playlistKey;
  const searchQuery = route.params.get('q') || '';
  const setSearchQuery = useCallback(value => updateParams({ q: value }), [updateParams]);
  const setView = useCallback(value => navigate(`/${value === VIEWS.CONSTELLATION ? 'galaxy' : value === VIEWS.LIBRARY ? 'ready' : value}`), [navigate]);
  const setSelectedPlaylistKey = useCallback(key => {
    if (key) navigate(`/library/playlist/${encodeURIComponent(key)}`);
  }, [navigate]);
  const setShowQueue = useCallback(value => {
    const current = new URLSearchParams(window.location.hash.split('?')[1]).getAll('panel').at(-1) === 'queue';
    if (typeof value === 'function' ? value(current) : value) openPanel('queue');
    else closePanel('queue');
  }, [openPanel, closePanel]);
  const showQueue = route.panel === 'queue';
  const setShowStoragePanel = useCallback(value => value ? openPanel('storage') : closePanel('storage'), [openPanel, closePanel]);
  const showStoragePanel = route.panel === 'storage';
  const setIsEqOpen = useCallback(value => value ? openPanel('eq') : closePanel('eq'), [openPanel, closePanel]);
  const isEqOpen = route.panel === 'eq';
  const setIsTasteProfileOpen = useCallback(value => value ? openPanel('taste') : closePanel('taste'), [openPanel, closePanel]);
  const isTasteProfileOpen = route.panel === 'taste';
  const [confirmation, setConfirmation] = useState(null);
  const confirmationRef = useRef(null);
  const confirmAction = useCallback(message => new Promise(resolve => {
    confirmationRef.current?.(false);
    confirmationRef.current = resolve;
    setConfirmation({ message });
    openPanel('confirm');
  }), [openPanel]);
  const settleConfirmation = useCallback(approved => {
    confirmationRef.current?.(approved);
    confirmationRef.current = null;
    setConfirmation(null);
    closePanel('confirm');
  }, [closePanel]);
  useEffect(() => {
    if (route.panel !== 'confirm' && confirmationRef.current) {
      confirmationRef.current(false);
      confirmationRef.current = null;
      queueMicrotask(() => setConfirmation(null));
    }
  }, [route.panel]);
  const [rawSongInfo, setSongInfo] = usePanelValue('info', routing);
  const [reviewSong, setReviewSong] = usePanelValue('review', routing);
  const [recommendationTarget, setRecommendationTarget] = usePanelValue('similar', routing);
  const [playlistToDelete, setPlaylistToDelete] = usePanelValue('delete-playlist', routing);
  const goToMetadata = useCallback((type, song) => navigate(metadataPath(type, song)), [navigate]);
  const openReadySong = useCallback(song => navigate('/ready', { params: new URLSearchParams({ panel: 'info', 'info-songKey': song.songKey, 'info-track': song.track || '', 'info-artist': song.artist || '' }) }), [navigate]);
  const [downloadingKeys, setDownloadingKeys] = useState(new Set());
  const [actionError, setActionError] = useState('');
  const [catalogue, setCatalogue] = useState([]);
  const [catalogueLoading, setCatalogueLoading] = useState(false);
  const [driveIndexSongs, setDriveIndexSongs] = useState([]);
  const [driveDeletedSongs, setDriveDeletedSongs] = useState([]);
  const [driveDuplicateSongs, setDriveDuplicateSongs] = useState([]);
  const [drivePlaybackEvents, setDrivePlaybackEvents] = useState([]);
  // One serialized, batched writer for sisic-playback-log.json (never two overlapping writes).
  const [playbackLogSyncer] = useState(() => createPlaybackLogSyncer({
      write: events => driveService.appendPlaybackLogs(DRIVE_FOLDER_ID, events),
      onFailure: (events, error) => {
        console.warn('Playback log write failed; queued for retry:', error);
        for (const event of events) {
          enqueueSyncOutbox({
            entityType: 'playback-event',
            entityKey: event.id,
            payload: event,
            error: errorMessage(error),
          }).catch(queueError => console.warn('Playback outbox enqueue failed:', queueError));
        }
      },
  }));
  const [driveQuota, setDriveQuota] = useState(null);
  const [playlistPicker, setPlaylistPicker] = usePanelValue('playlist', routing);
  const [playlistQuery, setPlaylistQuery] = useState('');
  const [isDeletingPlaylist, setIsDeletingPlaylist] = useState(false);
  const [isRemovingDuplicates, setIsRemovingDuplicates] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [gemmaVectors, setGemmaVectors] = useState(() => new Map());
  const [gemmaServiceStatus, setGemmaServiceStatus] = useState(null);
  const [gemmaConfigRevision, setGemmaConfigRevision] = useState(0);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [isMobileMoreOpen, setIsMobileMoreOpen] = useState(false);
  const [syncRetryTick, setSyncRetryTick] = useState(0);
  const [hasPendingJobs, setHasPendingJobs] = useState(false);
  const catalogueLoadStartedRef = useRef(false);
  const fileInputRef = useRef(null);
  const gemmaFileInputRef = useRef(null);
  const autoGemmaSyncFailureToastRef = useRef(false);
  const mobileMoreRef = useRef(null);
  const storageDialogRef = useDialogFocus(showStoragePanel, () => setShowStoragePanel(false));
  const playlistDialogRef = useDialogFocus(Boolean(playlistPicker), () => setPlaylistPicker(null), { canClose: !playlistPicker?.busy });

  useEffect(() => {
    if (!isMobileMoreOpen) return undefined;
    const handleEscape = event => {
      if (event.key === 'Escape') setIsMobileMoreOpen(false);
    };
    const handlePointerDownOutside = event => {
      if (!mobileMoreRef.current?.contains(event.target)) setIsMobileMoreOpen(false);
    };
    document.addEventListener('keydown', handleEscape);
    document.addEventListener('pointerdown', handlePointerDownOutside);
    return () => {
      document.removeEventListener('keydown', handleEscape);
      document.removeEventListener('pointerdown', handlePointerDownOutside);
    };
  }, [isMobileMoreOpen]);

  const songClickRequestRef = useRef(0);
  const countedPlaybackRef = useRef(new Set());
  const playbackSessionRef = useRef({ id: '', lastTimestamp: 0, sequence: 0 });
  const processedPlaybackEventIdsRef = useRef(new Set());
  const autoQueuedSongKeysRef = useRef(new Set());
  const { currentSongKey, isPlaying, playbackEventQueue, configurePlayback } = player;

  useEffect(() => {
    if (![VIEWS.EXPLORE, VIEWS.DOWNLOADS].includes(view) || catalogue.length || catalogueLoadStartedRef.current) return undefined;
    let cancelled = false;
    catalogueLoadStartedRef.current = true;
    const loadCatalogue = async () => {
      setCatalogueLoading(true);
      try {
        const response = await fetch(`${import.meta.env.BASE_URL}unique_songs.json`);
        if (!response.ok) throw new Error(`Catalogue request failed: ${response.status}`);
        const data = await response.json();
        if (cancelled) return;
        const bySongKey = new Map();
        // Map rows in small slices and yield between them so no single task blocks input or paint.
        for (let start = 0; start < data.length; start += CATALOGUE_CHUNK_SIZE) {
          if (start > 0) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (cancelled) return;
          }
          const end = Math.min(start + CATALOGUE_CHUNK_SIZE, data.length);
          for (let index = start; index < end; index += 1) {
            const raw = data[index];
            const song = asSongRecord({
              _catalogueId: index,
              artist: raw.artistName || raw.artist,
              track: raw.trackName || raw.track,
              album: raw.album || '',
              isCatalogueOnly: true,
            });
            if (!bySongKey.has(song.songKey)) bySongKey.set(song.songKey, song);
          }
        }
        setCatalogue([...bySongKey.values()]);
      } catch (error) {
        if (!cancelled) console.error('Failed to load search catalogue:', error);
      } finally {
        if (!cancelled) setCatalogueLoading(false);
      }
    };
    const cancel = scheduleIdleWork(loadCatalogue, view === VIEWS.EXPLORE ? 150 : 1200);
    return () => {
      cancelled = true;
      cancel();
      if (!catalogue.length) catalogueLoadStartedRef.current = false;
    };
  }, [catalogue.length, view]);


  const libraryData = useLibrarySnapshot();
  const safeLibraryData = libraryData || EMPTY_LIBRARY;
  const allSongs = safeLibraryData.songs;
  const allSongsRef = useRef(allSongs);
  allSongsRef.current = allSongs;
  const libraryLoaded = libraryData !== undefined && libraryData !== EMPTY_LIBRARY;
  const playlists = safeLibraryData.playlists;
  const localDbError = safeLibraryData.error;
  const importJobs = useMemo(() => safeLibraryData.importJobs || [], [safeLibraryData.importJobs]);
  const embeddingJobs = useMemo(() => safeLibraryData.embeddingJobs || [], [safeLibraryData.embeddingJobs]);
  const syncOutbox = useMemo(() => safeLibraryData.syncOutbox || [], [safeLibraryData.syncOutbox]);
  const playbackEvents = useMemo(() => safeLibraryData.playbackEvents || [], [safeLibraryData.playbackEvents]);

  const reloadGemmaVectors = useCallback(async () => {
    const rows = await getSongVectors(GEMMA2_MODEL);
    setGemmaVectors(new Map(rows.map(row => [row.songKey, row])));
  }, []);

  useEffect(() => {
    reloadGemmaVectors().catch(error => console.error('Failed to load EmbeddingGemma vectors:', error));
    return subscribeTabMessages(msg => {
      if (msg.type === 'library-updated') {
        reloadGemmaVectors().catch(() => {});
      }
    });
  }, [reloadGemmaVectors]);

  useEffect(() => {
    if (!libraryLoaded) return undefined;
    const sync = async () => {
      const config = getGemmaServiceConfig();
      if (!config?.baseUrl || !config?.token) return;
      try {
        const result = await syncGemmaVectorsFromService({ ...config, librarySongs: allSongsRef.current });
        setGemmaServiceStatus({ ...result, lastSync: new Date().toISOString(), error: '' });
        await reloadGemmaVectors();
      } catch (error) {
        setGemmaServiceStatus(current => ({ ...current, error: error?.message || 'Sync failed.' }));
        if (!autoGemmaSyncFailureToastRef.current) {
          autoGemmaSyncFailureToastRef.current = true;
          addToast('EmbeddingGemma service sync failed. Check the service settings.');
        }
      }
    };
    const initialTimer = window.setTimeout(sync, 10_000);
    const interval = window.setInterval(sync, 30 * 60 * 1000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [addToast, gemmaConfigRevision, libraryLoaded, reloadGemmaVectors]);

  const runImport = useCallback(async (files = []) => {
    const audioFiles = files.filter(file => file?.name);
    if (!audioFiles.length) {
      addToast('No supported audio files found.');
      return;
    }
    setIsImporting(true);
    try {
      const results = await importAudioFiles(audioFiles, {
        driveService: isAuthenticated && DRIVE_FOLDER_ID ? driveService : null,
        driveFolderId: DRIVE_FOLDER_ID,
      });
      const completed = results.filter(result => result.status === 'complete').length;
      const duplicates = results.filter(result => result.status === 'duplicate').length;
      const failed = results.filter(result => result.status === 'failed').length;
      const driveQueued = results.filter(result => result.driveJob?.jobId).length;
      const localOnly = Math.max(0, completed - driveQueued);
      const driveJobs = results.map(result => result.driveJob).filter(job => job?.jobId);
      if (driveJobs.length) {
        await syncDownloadJobsToDb(driveJobs);
        setHasPendingJobs(true);
      }
      addToast(`Imported ${completed}${driveQueued ? ` · ${driveQueued} queued for Mac upload` : ''}${localOnly ? ` · ${localOnly} local-only` : ''}${duplicates ? ` · ${duplicates} duplicate${duplicates === 1 ? '' : 's'}` : ''}${failed ? ` · ${failed} failed` : ''}`);
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(`Import failed: ${message}`);
    } finally {
      setIsImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, [addToast, isAuthenticated]);

  const handleImportInput = useCallback(async event => {
    await runImport([...event.target.files]);
  }, [runImport]);

  const handleDrop = useCallback(async event => {
    event.preventDefault();
    const items = event.dataTransfer?.items?.length
      ? [...event.dataTransfer.items]
      : [...(event.dataTransfer?.files || [])];
    const files = await collectAudioFiles(items);
    await runImport(files);
  }, [runImport]);

  useEffect(() => {
    if (!embeddingJobs.length) return undefined;
    let cancelled = false;
    const cancel = scheduleIdleWork(() => {
      if (!cancelled) {
        import('./services/embeddingService.js')
          .then(({ processPendingEmbeddingJobs }) => processPendingEmbeddingJobs({ limit: 2 }))
          .catch(error => console.warn('Embedding queue processing failed:', error));
      }
    }, 1800);
    return () => {
      cancelled = true;
      cancel();
    };
  }, [embeddingJobs]);

  useEffect(() => {
    if (!isAuthenticated) return undefined;
    const retryTimes = syncOutbox
      .filter(item => (item.status === 'queued' && item.nextAttemptAt) || item.status === 'processing')
      .map(item => item.status === 'processing' ? Number(item.leaseUntil) || Date.now() : Date.parse(item.nextAttemptAt))
      .filter(Number.isFinite);
    if (!retryTimes.length) return undefined;
    const delay = Math.max(1000, Math.min(...retryTimes) - Date.now());
    const timer = window.setTimeout(() => setSyncRetryTick(value => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [isAuthenticated, syncOutbox]);

  useEffect(() => {
    if (!isAuthenticated || !DRIVE_FOLDER_ID || !driveService.isAuthenticated) return undefined;
    const pending = syncOutbox
      .filter(item => (item.status === 'queued' && isSyncRetryReady(item)) || (item.status === 'processing' && !(Number(item.leaseUntil) > Date.now())))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(0, 3);
    if (!pending.length) return undefined;
    let cancelled = false;
    const flushSyncOutbox = async () => {
      for (const candidate of pending) {
        if (cancelled) return;
        const operation = await claimSyncOutbox(candidate.opId);
        if (!operation) continue;
        try {
          if (operation.entityType === 'playback-event') {
            await playbackLogSyncer.submit([operation.payload]);
          } else if (operation.entityType === 'song-metadata') {
            await driveService.updateSongMetadata(
              DRIVE_FOLDER_ID,
              operation.payload.song || { songKey: operation.entityKey },
              operation.payload.updates || {},
            );
          } else if (operation.entityType === 'playlist-index') {
            const playlistsForDrive = await getPlaylistSnapshotForDrive({ excludePlaylistKeys: [LISTENING_HISTORY_KEY] });
            await driveService.writePlaylistIndex(DRIVE_FOLDER_ID, playlistsForDrive);
          } else if (operation.entityType === 'playlist-delete') {
            const playlistsForDrive = await getPlaylistSnapshotForDrive({
              excludePlaylistKeys: [LISTENING_HISTORY_KEY, operation.entityKey],
            });
            await driveService.writePlaylistIndex(DRIVE_FOLDER_ID, playlistsForDrive);
          } else {
            await driveService.mutateJsonIndex(DRIVE_FOLDER_ID, 'sisic-imports.json', 'imports', [], imports => {
              const byKey = new Map(imports.filter(item => item.entityKey).map(item => [item.entityKey, item]));
              byKey.set(operation.entityKey, {
                ...operation.payload,
                entityKey: operation.entityKey,
                updatedAt: new Date().toISOString(),
              });
              return [...byKey.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
            });
          }
          await updateSyncOutbox(operation.opId, { status: 'done', error: '', leaseUntil: 0 }, operation.claimId);
          if (['song', 'song-metadata'].includes(operation.entityType)) {
            await updateSongPipelineStatus(operation.entityKey, { syncStatus: 'done' });
          }
        } catch (error) {
          const attempts = Number(operation.attempts || 0) + 1;
          await updateSyncOutbox(operation.opId, {
            status: 'queued',
            attempts,
            error: errorMessage(error),
            nextAttemptAt: new Date(Date.now() + syncRetryDelayMs(attempts)).toISOString(),
            leaseUntil: 0,
          }, operation.claimId);
          if (['song', 'song-metadata'].includes(operation.entityType)) {
            await updateSongPipelineStatus(operation.entityKey, { syncStatus: 'queued' });
          }
        }
      }
    };
    flushSyncOutbox();
    return () => { cancelled = true; };
  }, [isAuthenticated, syncOutbox, syncRetryTick, playbackLogSyncer]);

  const visiblePlaylists = useMemo(() => {
    return playlists.filter(playlist => playlist.playlistKey !== LISTENING_HISTORY_KEY);
  }, [playlists]);

  const visiblePlaylistKeySet = useMemo(() => {
    return new Set(visiblePlaylists.map(playlist => playlist.playlistKey));
  }, [visiblePlaylists]);

  const likedPlaylist = useMemo(() => visiblePlaylists.find(playlist => normalizeText(playlist.name) === 'liked songs'), [visiblePlaylists]);

  const jobBySongKey = useMemo(() => {
    const map = new Map();
    for (const job of safeLibraryData.downloadJobs || []) {
      const previous = map.get(job.songKey);
      if (!previous || String(job.updatedAt || '') > String(previous.updatedAt || '')) map.set(job.songKey, job);
    }
    return map;
  }, [safeLibraryData.downloadJobs]);

  const allSongsByKey = useMemo(() => {
    const byKey = new Map(allSongs.map(song => [song.songKey, mergeJob(song, jobBySongKey)]));
    for (const indexedSong of driveIndexSongs) {
      const normalized = asSongRecord(indexedSong);
      const local = byKey.get(normalized.songKey);
      byKey.set(normalized.songKey, mergeJob({
        ...normalized,
        ...local,
        driveFileId: indexedSong.driveFileId || local?.driveFileId || null,
      }, jobBySongKey));
    }
    return byKey;
  }, [allSongs, driveIndexSongs, jobBySongKey]);

  const playlistPreviewSongs = useMemo(() => {
    const map = new Map();
    for (const song of allSongsByKey.values()) {
      for (const key of song.playlistKeys || []) {
        const list = map.get(key) || [];
        if (list.length < 4) {
          list.push(song);
          map.set(key, list);
        }
      }
    }
    return map;
  }, [allSongsByKey]);

  const duplicateSongKeySet = useMemo(() => (
    new Set(driveDuplicateSongs.map(song => song.songKey).filter(Boolean))
  ), [driveDuplicateSongs]);

  // Stable list for the galaxy so it doesn't re-cluster on every player tick or playlist/like write.
  const metadataSongs = safeLibraryData.metadataSongs || allSongs;
  const galaxySongs = useMemo(
    () => metadataSongs.filter(song => !duplicateSongKeySet.has(song.songKey)),
    [metadataSongs, duplicateSongKeySet],
  );

  const driveSongKeySet = useMemo(() => {
    return new Set(driveIndexSongs.filter(song => song.driveFileId).map(song => song.songKey).filter(Boolean));
  }, [driveIndexSongs]);

  const deletedSongKeySet = useMemo(() => {
    return new Set(driveDeletedSongs.map(song => song.songKey).filter(Boolean));
  }, [driveDeletedSongs]);

  const workerTasks = useMemo(() => {
    const priority = { downloading: 0, queued: 1, 'needs-review': 2, error: 3, failed: 4, blocked: 5 };
    return [...jobBySongKey.values()]
      .filter(job => !(job.status === 'done' && job.uploadedFileId))
      .filter(job => job.status !== 'cancelled')
      .filter(job => !driveSongKeySet.has(job.songKey) || job.replacementForFileId)
      .map(job => ({
        ...mergeJob(allSongsByKey.get(job.songKey) || asSongRecord(job), jobBySongKey),
        workerJob: job,
      }))
      .sort((a, b) => {
        const statusDifference = (priority[a.workerJob.status] ?? 5) - (priority[b.workerJob.status] ?? 5);
        if (statusDifference !== 0) return statusDifference;
        return String(b.workerJob.updatedAt || '').localeCompare(String(a.workerJob.updatedAt || ''));
      });
  }, [allSongsByKey, driveSongKeySet, jobBySongKey]);

  const topPlayed = useMemo(() => {
    return [...allSongs]
      .filter(song => !duplicateSongKeySet.has(song.songKey))
      .filter(song => (song.playCount || 0) > 0)
      .sort((a, b) => (b.playCount || 0) - (a.playCount || 0))
      .slice(0, 8)
      .map(song => mergeJob(allSongsByKey.get(song.songKey) || song, jobBySongKey));
  }, [allSongs, allSongsByKey, duplicateSongKeySet, jobBySongKey]);

  const driveReadySongs = useMemo(() => {
    return driveIndexSongs
      .filter(song => song.songKey && song.driveFileId)
      .filter(song => !duplicateSongKeySet.has(song.songKey))
      .map(indexedSong => {
        const normalized = asSongRecord({
          ...indexedSong,
          track: indexedSong.track,
          artist: indexedSong.artist,
          driveFileId: indexedSong.driveFileId,
        });
        const local = allSongsByKey.get(normalized.songKey);
        return mergeJob({
          ...normalized,
          ...local,
          driveFileId: indexedSong.driveFileId || local?.driveFileId || null,
        }, jobBySongKey);
      })
      .sort((a, b) => TRACK_COLLATOR.compare(a.track || '', b.track || ''));
  }, [allSongsByKey, driveIndexSongs, duplicateSongKeySet, jobBySongKey]);

  const availableSongs = driveReadySongs;

  const catalogueByKey = useMemo(() => new Map(catalogue.map(song => [song.songKey, song])), [catalogue]);

  const downloadQueueSongs = useMemo(() => {
    return [...jobBySongKey.values()]
      .filter(job => job.status === 'queued' || job.status === 'downloading')
      .filter(job => !driveSongKeySet.has(job.songKey) || job.replacementForFileId)
      .map(job => mergeJob(allSongsByKey.get(job.songKey) || catalogueByKey.get(job.songKey) || asSongRecord(job), jobBySongKey))
      .sort((a, b) => String(a.downloadJob?.updatedAt || '').localeCompare(String(b.downloadJob?.updatedAt || '')));
  }, [allSongsByKey, catalogueByKey, driveSongKeySet, jobBySongKey]);

  const manualImportSongs = useMemo(() => {
    return [...jobBySongKey.values()]
      .filter(job => job.status === 'failed' || job.status === 'error' || job.status === 'blocked')
      .filter(job => !driveSongKeySet.has(job.songKey))
      .map(job => mergeJob(allSongsByKey.get(job.songKey) || catalogueByKey.get(job.songKey) || asSongRecord(job), jobBySongKey))
      .sort((a, b) => TRACK_COLLATOR.compare(a.track || '', b.track || ''));
  }, [allSongsByKey, catalogueByKey, driveSongKeySet, jobBySongKey]);

  const isDownloadsView = view === VIEWS.DOWNLOADS;
  const notQueuedSongs = useMemo(() => {
    if (!isDownloadsView) return EMPTY_SONGS;
    return allSongs
      .map(song => mergeJob(allSongsByKey.get(song.songKey) || song, jobBySongKey))
      .filter(song => !driveSongKeySet.has(song.songKey))
      .filter(song => !deletedSongKeySet.has(song.songKey))
      .filter(song => !duplicateSongKeySet.has(song.songKey))
      .filter(song => !isPlayable(song))
      .filter(song => !song.downloadJob || ['cancelled', 'done'].includes(song.downloadJob.status) && !song.downloadJob.uploadedFileId)
      .sort((a, b) => TRACK_COLLATOR.compare(a.track || '', b.track || ''));
  }, [isDownloadsView, allSongs, allSongsByKey, deletedSongKeySet, driveSongKeySet, duplicateSongKeySet, jobBySongKey]);

  const readyFolderSongs = useMemo(() => {
    return driveReadySongs.filter(song => !song.playlistKeys?.some(key => visiblePlaylistKeySet.has(key)));
  }, [driveReadySongs, visiblePlaylistKeySet]);

  const missingRequiredSongs = useMemo(() => {
    return allSongs
      .filter(song => song.playlistKeys?.some(key => visiblePlaylistKeySet.has(key)))
      .filter(song => !driveSongKeySet.has(song.songKey))
      .filter(song => !deletedSongKeySet.has(song.songKey));
  }, [allSongs, deletedSongKeySet, driveSongKeySet, visiblePlaylistKeySet]);

  const deletedRequiredSongs = useMemo(() => {
    return allSongs
      .filter(song => song.playlistKeys?.some(key => visiblePlaylistKeySet.has(key)))
      .filter(song => deletedSongKeySet.has(song.songKey));
  }, [allSongs, deletedSongKeySet, visiblePlaylistKeySet]);

  const driveFolderUsedBytes = useMemo(() => {
    return driveIndexSongs.reduce((sum, song) => sum + (Number(song.size) || 0), 0);
  }, [driveIndexSongs]);

  const largestReadySongs = useMemo(() => {
    if (!showStoragePanel || !driveReadySongs.length) return EMPTY_SONGS;
    return [...driveReadySongs]
      .sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0))
      .slice(0, 8);
  }, [showStoragePanel, driveReadySongs]);

  const mergedPlaybackEvents = useMemo(
    () => mergePlaybackEvents(playbackEvents, drivePlaybackEvents, syncOutbox),
    [playbackEvents, drivePlaybackEvents, syncOutbox],
  );

  const librarySummary = useMemo(() => {
    const metrics = isTasteProfileOpen
      ? buildAnalyticsExport({
          songs: allSongs,
          playlists: visiblePlaylists,
          playbackEvents,
          drivePlaybackEvents,
          syncOutbox,
        }).metrics
      : EMPTY_METRICS;
    return {
      totalSongs: allSongs.length,
      readySongs: driveReadySongs.length,
      playlistCount: visiblePlaylists.length,
      metrics,
      playbackEvents: mergedPlaybackEvents,
    };
  }, [isTasteProfileOpen, allSongs, drivePlaybackEvents, driveReadySongs.length, mergedPlaybackEvents, playbackEvents, syncOutbox, visiblePlaylists]);

  const selectedPlaylist = useMemo(() => {
    return visiblePlaylists.find(playlist => playlist.playlistKey === selectedPlaylistKey) || null;
  }, [visiblePlaylists, selectedPlaylistKey]);

  const librarySongs = useMemo(() => {
    if (route.filter) {
      const byKey = new Map([...catalogue, ...allSongs, ...driveReadySongs].map(song => [song.songKey, song]));
      const same = (a, b) => normalizeText(a) === normalizeText(b);
      return [...byKey.values()].filter(song => !duplicateSongKeySet.has(song.songKey) && !deletedSongKeySet.has(song.songKey) && !song.isDeleted)
        .filter(song => route.filter.type === 'album'
          ? same(song.artist, route.filter.artist) && same(song.album, route.filter.name)
          : same(song[route.filter.type], route.filter.name));
    }
    if (!selectedPlaylistKey) return driveReadySongs;
    return allSongs
      .filter(song => song.playlistKeys?.includes(selectedPlaylistKey))
      .filter(song => !duplicateSongKeySet.has(song.songKey))
      .map(song => mergeJob(allSongsByKey.get(song.songKey) || song, jobBySongKey));
  }, [allSongs, allSongsByKey, driveReadySongs, duplicateSongKeySet, selectedPlaylistKey, jobBySongKey, route.filter, catalogue, deletedSongKeySet]);

  const exploreLibrarySongs = useMemo(() => {
    return [...allSongsByKey.values()]
      .filter(song => song?.songKey)
      .filter(song => !deletedSongKeySet.has(song.songKey) && !duplicateSongKeySet.has(song.songKey));
  }, [allSongsByKey, deletedSongKeySet, duplicateSongKeySet]);

  // Explore's browse shell (genres/moods/shelves) does not depend on playlist membership;
  // derive it from playlist-independent metadataSongs so Like/playlist writes keep shellCache warm.
  const exploreBrowseSongs = useMemo(() => {
    const byKey = new Map();
    for (const song of metadataSongs) {
      if (!song?.songKey) continue;
      if (deletedSongKeySet.has(song.songKey) || duplicateSongKeySet.has(song.songKey)) continue;
      byKey.set(song.songKey, mergeJob(song, jobBySongKey));
    }
    for (const indexedSong of driveIndexSongs) {
      const normalized = asSongRecord(indexedSong);
      if (!normalized.songKey || deletedSongKeySet.has(normalized.songKey) || duplicateSongKeySet.has(normalized.songKey)) continue;
      const local = byKey.get(normalized.songKey);
      byKey.set(normalized.songKey, mergeJob({
        ...normalized,
        ...local,
        driveFileId: indexedSong.driveFileId || local?.driveFileId || null,
      }, jobBySongKey));
    }
    if (!catalogue.length && !driveIndexSongs.length) return [...byKey.values()];
    for (const catalogueSong of catalogue) {
      if (deletedSongKeySet.has(catalogueSong.songKey) || duplicateSongKeySet.has(catalogueSong.songKey)) continue;
      if (!byKey.has(catalogueSong.songKey)) byKey.set(catalogueSong.songKey, mergeJob(catalogueSong, jobBySongKey));
    }
    return [...byKey.values()].sort((a, b) => TRACK_COLLATOR.compare(String(a.track || ''), String(b.track || '')));
  }, [catalogue, deletedSongKeySet, driveIndexSongs, duplicateSongKeySet, jobBySongKey, metadataSongs]);

  const songInfo = rawSongInfo ? { ...rawSongInfo, ...(allSongsByKey.get(rawSongInfo.songKey) || catalogueByKey.get(rawSongInfo.songKey) || (!rawSongInfo.songKey ? player.currentSong : null) || {}) } : null;

  const [optimisticLikes, setOptimisticLikes] = useState(() => new Map());
  const optimisticLikesRef = useRef(new Map());
  const likeWritesRef = useRef(new Map());
  const updateLikeFeedback = useCallback((key, value, expected) => {
    const previous = optimisticLikesRef.current;
    if (expected && previous.get(key) !== expected) return;
    const next = new Map(previous);
    if (value) next.set(key, value);
    else next.delete(key);
    optimisticLikesRef.current = next;
    setOptimisticLikes(next);
  }, []);
  useEffect(() => {
    for (const [key, feedback] of optimisticLikes) {
      const stored = allSongsByKey.get(key);
      const liked = Boolean(likedPlaylist && stored?.playlistKeys?.includes(likedPlaylist.playlistKey));
      if (!feedback.pending && liked === feedback.liked) updateLikeFeedback(key, null, feedback);
    }
  }, [allSongsByKey, likedPlaylist, optimisticLikes, updateLikeFeedback]);

  const likedSongKeys = useMemo(() => {
    const keys = new Set(likedPlaylist ? exploreLibrarySongs
      .filter(song => song.playlistKeys?.includes(likedPlaylist.playlistKey)).map(song => song.songKey) : []);
    for (const [key, feedback] of optimisticLikes) {
      if (feedback.liked) keys.add(key);
      else keys.delete(key);
    }
    return [...keys];
  }, [exploreLibrarySongs, likedPlaylist, optimisticLikes]);
  const likedSongKeySet = useMemo(() => new Set(likedSongKeys), [likedSongKeys]);

  const recentlyAdded = useMemo(() => {
    const top = [];
    for (const song of exploreLibrarySongs) {
      const ts = timestampValue(song.updatedAt || song.createdAt);
      if (top.length < 10 || ts > top[top.length - 1].ts) {
        let insertAt = top.length;
        while (insertAt > 0 && ts > top[insertAt - 1].ts) insertAt -= 1;
        top.splice(insertAt, 0, { song, ts });
        if (top.length > 10) top.pop();
      }
    }
    return top.map(entry => entry.song);
  }, [exploreLibrarySongs]);

  const continueListening = useMemo(() => {
    return [...exploreLibrarySongs]
      .filter(song => Number(song.lastPlayedAt) || Number(song.playCount))
      .sort((a, b) => Number(b.lastPlayedAt || 0) - Number(a.lastPlayedAt || 0) || (Number(b.playCount) || 0) - (Number(a.playCount) || 0))
      .slice(0, 10);
  }, [exploreLibrarySongs]);

  const duplicateSongs = useMemo(() => {
    return driveDuplicateSongs
      .map(entry => mergeJob(allSongsByKey.get(entry.songKey) || asSongRecord(entry), jobBySongKey))
      .map(song => ({ ...song, isDuplicate: true }))
      .sort((a, b) => (a.track || '').localeCompare(b.track || ''));
  }, [allSongsByKey, driveDuplicateSongs, jobBySongKey]);

  const refreshDownloadJobs = useCallback(async () => {
    if (!isAuthenticated || !DRIVE_FOLDER_ID || !driveService.isAuthenticated) return;
    try {
      const jobs = await driveService.listDownloadJobs(DRIVE_FOLDER_ID);
      await syncDownloadJobsToDb(jobs, { replaceSnapshot: true });
      // Only keep polling if there are active (queued/downloading) jobs
      const pending = jobs.some(j => j.status === 'queued' || j.status === 'downloading');
      if (!pending) {
        // Completed jobs may be compacted out of the queue. Refresh the song
        // index once so an open tab picks up replacement Drive file IDs.
        const refreshedSongs = await driveService.readSongIndex(DRIVE_FOLDER_ID, { forceRefresh: true });
        setDriveIndexSongs(refreshedSongs.songs || []);
      }
      setHasPendingJobs(pending);
    } catch (error) {
      console.error('Failed to refresh Drive jobs:', error);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated || !DRIVE_FOLDER_ID || !driveService.isAuthenticated) return undefined;
    let cancelled = false;

    const loadIndexes = async () => {
      try {
        const result = await driveService.loadDriveIndexes(DRIVE_FOLDER_ID);
        if (cancelled) return;
        setDriveIndexSongs(result.songs || []);
        setDriveDeletedSongs(result.deleted || []);
        setDriveDuplicateSongs(result.duplicates || []);
        setDrivePlaybackEvents(result.playbackEventsWithSummaries || result.playbackEvents || []);
        setDriveQuota(result.quota || null);
        await syncDownloadJobsToDb(result.jobs || [], { replaceSnapshot: true });
        await syncPlaylistIndexToDb(result.playlists || []);
        setHasPendingJobs((result.jobs || []).some(job => job.status === 'queued' || job.status === 'downloading'));
      } catch (error) {
        console.error('Drive index load failed:', error);
      }
    };

    const cancel = scheduleIdleWork(loadIndexes, 1800);
    return () => {
      cancelled = true;
      cancel();
    };
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated || !hasPendingJobs) return undefined;
    const interval = window.setInterval(refreshDownloadJobs, isPlaying ? 60000 : 20000);
    return () => {
      window.clearInterval(interval);
    };
  }, [isAuthenticated, refreshDownloadJobs, hasPendingJobs, isPlaying]);

  const discardDownloadRequest = useCallback(async song => {
    if (!DRIVE_FOLDER_ID) throw new Error('Missing required config: VITE_DRIVE_FOLDER_ID.');
    const result = await driveService.trashDownloadRequest(DRIVE_FOLDER_ID, song);
    if (result.job) await syncDownloadJobsToDb([result.job]);
    await refreshDownloadJobs();
    return result;
  }, [refreshDownloadJobs]);

  const queueSongForDownload = useCallback(async (song, options = {}) => {
    if (!DRIVE_FOLDER_ID) throw new Error('Missing required config: VITE_DRIVE_FOLDER_ID.');
    const decision = await downloadDurationDecision(song, {
      automatic: Boolean(options.auto),
      allowLongDownload: Boolean(options.allowLongDownload),
    }, confirmAction);
    if (!decision.allowed) {
      const discarded = options.auto ? null : await discardDownloadRequest(song);
      return {
        queued: false,
        alreadyQueued: false,
        durationLimitExceeded: true,
        requestTrashed: Boolean(decision.requestTrashed),
        durationSeconds: decision.durationSeconds,
        message: decision.message,
        job: discarded?.job || null,
      };
    }
    const result = await driveService.requestSongDownload(song, DRIVE_FOLDER_ID, '', {
      ...options,
      allowLongDownload: Boolean(decision.allowLongDownload),
      durationSeconds: decision.durationSeconds || options.durationSeconds || null,
    });
    if (result.job) {
      await syncDownloadJobsToDb([result.job]);
      if (!result.blocked) setHasPendingJobs(true); // Start polling to track this job
    }
    return result;
  }, [discardDownloadRequest, confirmAction]);

  const queueSongReplacement = useCallback(async (song, sourceUrl = '', reviewAction = 'reject-video', options = {}) => {
    if (!DRIVE_FOLDER_ID) throw new Error('Missing required config: VITE_DRIVE_FOLDER_ID.');
    const decision = await downloadDurationDecision(song, options, confirmAction);
    if (!decision.allowed) {
      const discarded = await discardDownloadRequest(song);
      return {
        queued: false,
        alreadyQueued: false,
        durationLimitExceeded: true,
        requestTrashed: Boolean(decision.requestTrashed),
        durationSeconds: decision.durationSeconds,
        message: decision.message,
        job: discarded.job || null,
      };
    }
    let replacementForFileId = '';
    if (song.driveFileId) {
      const currentAudio = await driveService.getAudioFileMetadata(song.driveFileId);
      replacementForFileId = currentAudio?.id || '';
    }
    if (!replacementForFileId) {
      const currentAudio = await driveService.findSongFile(song, DRIVE_FOLDER_ID);
      replacementForFileId = currentAudio?.id || '';
    }
    const result = await driveService.requestSongDownload(song, DRIVE_FOLDER_ID, sourceUrl, {
      allowRedownload: true,
      replaceExisting: true,
      replacementForFileId,
      reviewAction,
      allowLongDownload: Boolean(decision.allowLongDownload),
      durationSeconds: decision.durationSeconds || null,
    });
    if (result.job) {
      await syncDownloadJobsToDb([result.job]);
      setHasPendingJobs(true);
    }
    return result;
  }, [discardDownloadRequest, confirmAction]);

  const handleQueueDownload = useCallback(async (song, { allowRedownload = false } = {}) => {
    try {
      const result = await queueSongForDownload(song, { allowRedownload });
      if (result.durationLimitExceeded) {
        addToast(result.message || durationLimitMessage(song, result.durationSeconds));
      } else if (result.blocked) {
        addToast(`"${song.track}" is blocked by deleted history.`);
      } else if (result.queued) {
        addToast(`Queued "${song.track}" for the Mac worker`);
      } else {
        addToast(`"${song.track}" is already ${result.job?.status || 'queued'}`);
      }
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }
  }, [addToast, queueSongForDownload]);

  const handleTrashDownloadRequest = useCallback(async song => {
    setReviewBusy(true);
    try {
      await discardDownloadRequest(song);
      addToast(`Trashed the download request for "${song.track}"`);
      setReviewSong(null);
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    } finally {
      setReviewBusy(false);
    }
  }, [addToast, discardDownloadRequest, setReviewSong]);

  const handleApproveSongReview = useCallback(async song => {
    if (!DRIVE_FOLDER_ID) return;
    setReviewBusy(true);
    try {
      const updated = await driveService.updateSongReview(DRIVE_FOLDER_ID, song, 'approved-studio');
      const acceptedSource = youtubeFeedbackCandidate(song);
      if (acceptedSource) {
        try {
          await driveService.recordSourceFeedback(DRIVE_FOLDER_ID, song, acceptedSource, 'accepted');
        } catch (feedbackError) {
          console.warn('Accepted source feedback could not be saved:', feedbackError);
        }
      }
      setDriveIndexSongs(prev => prev.map(item => item.songKey === song.songKey ? { ...item, ...updated } : item));
      setReviewSong(prev => prev ? { ...prev, ...updated } : prev);
      addToast(`Marked "${song.track}" as the correct studio song`);
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    } finally {
      setReviewBusy(false);
    }
  }, [addToast, setReviewSong]);

  const handleRetryStudioReview = useCallback(async song => {
    if (!DRIVE_FOLDER_ID) return;
    setReviewBusy(true);
    try {
      const retryingSearch = song.downloadJob?.status === 'needs-review';
      const decision = retryingSearch ? await downloadDurationDecision(song, {}, confirmAction) : null;
      if (decision && !decision.allowed) {
        await discardDownloadRequest(song);
        addToast(decision.message);
        setReviewSong(null);
        return;
      }
      const rejectedSource = song.downloadJob?.status === 'needs-review' ? null : youtubeFeedbackCandidate(song);
      if (rejectedSource) {
        try {
          await driveService.recordSourceFeedback(DRIVE_FOLDER_ID, song, rejectedSource, 'rejected');
        } catch (feedbackError) {
          console.warn('Rejected source feedback could not be saved:', feedbackError);
        }
      }
      const result = retryingSearch
        ? await driveService.retryDownloadSearch(DRIVE_FOLDER_ID, song, {
          allowLongDownload: Boolean(decision?.allowLongDownload),
        })
        : await queueSongReplacement(song);
      if (result.job) {
        await syncDownloadJobsToDb([result.job]);
        setHasPendingJobs(true);
      }
      if (result.durationLimitExceeded) {
        addToast(result.message || durationLimitMessage(song, result.durationSeconds));
      } else if (result.queued) {
        addToast(song.downloadJob?.status === 'needs-review'
          ? `Queued another source search for "${song.track}"`
          : `Queued a studio replacement for "${song.track}"`);
        setReviewSong(null);
      } else {
        addToast(`Replacement is already ${result.job?.status || 'queued'}`);
      }
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    } finally {
      setReviewBusy(false);
    }
  }, [addToast, discardDownloadRequest, queueSongReplacement, confirmAction, setReviewSong]);

  const handleSelectReviewCandidate = useCallback(async (song, candidate) => {
    if (!DRIVE_FOLDER_ID) return;
    setReviewBusy(true);
    try {
      const durationSeconds = getKnownDurationSeconds(candidate) || getKnownDurationSeconds(song);
      const decision = await downloadDurationDecision({
        ...song,
        durationSeconds,
      }, {}, confirmAction);
      if (!decision.allowed) {
        await discardDownloadRequest(song);
        addToast(decision.message);
        setReviewSong(null);
        return;
      }
      const result = await driveService.selectDownloadCandidate(DRIVE_FOLDER_ID, song, candidate, {
        allowLongDownload: Boolean(decision.allowLongDownload),
      });
      if (result.job) {
        await syncDownloadJobsToDb([result.job]);
        setHasPendingJobs(true);
      }
      addToast(`Queued "${song.track}" from "${candidate.title || 'the selected YouTube result'}"`);
      setReviewSong(null);
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    } finally {
      setReviewBusy(false);
    }
  }, [addToast, discardDownloadRequest, confirmAction, setReviewSong]);

  const handleRejectReviewCandidate = useCallback(async (song, candidate) => {
    if (!DRIVE_FOLDER_ID) return;
    setReviewBusy(true);
    try {
      await driveService.recordSourceFeedback(DRIVE_FOLDER_ID, song, candidate, 'rejected');
      addToast(`Saved your rejection for "${candidate.title || 'this source'}"`);
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    } finally {
      setReviewBusy(false);
    }
  }, [addToast]);

  const handleYoutubeReplacement = useCallback(async (song, sourceUrl) => {
    let parsed;
    try {
      parsed = new URL(sourceUrl.trim());
    } catch {
      addToast('Enter a valid YouTube URL.');
      return;
    }
    if (!['youtube.com', 'www.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be'].includes(parsed.hostname.toLowerCase())) {
      addToast('The replacement link must be from YouTube.');
      return;
    }
    setReviewBusy(true);
    try {
      const rejectedSource = youtubeFeedbackCandidate(song);
      if (rejectedSource) {
        try {
          await driveService.recordSourceFeedback(DRIVE_FOLDER_ID, song, rejectedSource, 'rejected');
        } catch (feedbackError) {
          console.warn('Rejected source feedback could not be saved:', feedbackError);
        }
      }
      const result = await queueSongReplacement(song, parsed.toString(), 'explicit-youtube-link');
      if (result.durationLimitExceeded) {
        addToast(result.message || durationLimitMessage(song, result.durationSeconds));
      } else if (result.queued) {
        addToast(`Queued the YouTube replacement for "${song.track}"`);
        setReviewSong(null);
      } else {
        addToast(`Replacement is already ${result.job?.status || 'queued'}`);
      }
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    } finally {
      setReviewBusy(false);
    }
  }, [addToast, queueSongReplacement, setReviewSong]);

  useEffect(() => {
    if (!isAuthenticated || !DRIVE_FOLDER_ID || !driveService.isAuthenticated || missingRequiredSongs.length === 0) return undefined;
    let cancelled = false;

    const enqueueMissingPlaylistSongs = async () => {
      const candidates = missingRequiredSongs
        .filter(song => {
          if (autoQueuedSongKeysRef.current.has(song.songKey)) return false;
          const job = jobBySongKey.get(song.songKey);
          return !['queued', 'downloading', 'done', 'blocked', 'cancelled'].includes(job?.status);
        })
        .slice(0, isPlaying ? Math.min(5, AUTO_QUEUE_LIMIT) : AUTO_QUEUE_LIMIT);

      if (candidates.length === 0) return;
      let queuedCount = 0;
      let durationLimitCount = 0;
      for (const song of candidates) {
        if (cancelled) return;
        autoQueuedSongKeysRef.current.add(song.songKey);
        try {
          const result = await queueSongForDownload(song, { auto: true });
          if (result.queued) queuedCount++;
          if (result.durationLimitExceeded) durationLimitCount++;
        } catch (error) {
          console.error('Playlist readiness queue failed:', song.songKey, error);
        }
      }
      if (!cancelled && (queuedCount > 0 || durationLimitCount > 0)) {
        const queuedMessage = queuedCount > 0
          ? `Queued ${queuedCount} missing playlist song${queuedCount === 1 ? '' : 's'}`
          : '';
        const skippedMessage = durationLimitCount > 0
          ? `Skipped ${durationLimitCount} song${durationLimitCount === 1 ? '' : 's'} over the 8-minute limit`
          : '';
        addToast([queuedMessage, skippedMessage].filter(Boolean).join(' · '));
      }
    };

    const cancel = scheduleIdleWork(enqueueMissingPlaylistSongs, 2200);
    return () => {
      cancelled = true;
      cancel();
    };
  }, [addToast, isAuthenticated, isPlaying, jobBySongKey, missingRequiredSongs, queueSongForDownload]);

  const ensureLocalSong = useCallback(async (song, playlistName = '') => {
    const normalized = asSongRecord(song);
    const existing = allSongsByKey.get(normalized.songKey);
    if (existing && !song.isCatalogueOnly) return existing;
    const stored = await upsertSongToDb(normalized, playlistName);
    return { ...normalized, ...stored, downloadJob: jobBySongKey.get(normalized.songKey) || null };
  }, [allSongsByKey, jobBySongKey]);

  const audioVerificationRef = useRef(new Map());
  const resolvePlayableSong = useCallback(async (song, { queueIfMissing = true, showToast = false } = {}) => {
    const knownSong = allSongsByKey.get(getSongKey(song));
    const localSong = song.driveFileId ? { ...knownSong, ...song } : await ensureLocalSong(song, song.playlistName || '');
    const resolved = { ...song, ...localSong, downloadJob: jobBySongKey.get(localSong.songKey) || localSong.downloadJob || null };

    if (isTestSession && resolved.isTestTrack) {
      return resolved;
    }

    const resolveMissing = async resolved => {
      if (DRIVE_FOLDER_ID) {
        const found = await driveService.findSongFile(resolved, DRIVE_FOLDER_ID);
        if (found) {
          if (found.similarity?.confidence === 'medium') {
            const confirmed = await confirmAction(
              `Use this Drive file for "${resolved.track}" by ${resolved.artist}?\n\nMatched file: ${found.name}\nConfidence: ${(found.similarity.score * 100).toFixed(0)}%`
            );
            if (!confirmed) return null;
          }
          if (found.similarity?.confidence && found.similarity.confidence !== 'exact') {
            await driveService.confirmSongIndexMatch(DRIVE_FOLDER_ID, resolved, found);
          }
          await markSongPlayable(resolved.songKey, found.id);
          setDriveIndexSongs(prev => {
            if (prev.some(item => item.songKey === resolved.songKey)) return prev;
            return [...prev, {
              songKey: resolved.songKey,
              artist: resolved.artist,
              track: resolved.track,
              album: resolved.album || '',
              driveFileId: found.id,
              filename: found.name,
              mimeType: found.mimeType || 'audio/mpeg',
              size: Number(found.size || 0),
              updatedAt: new Date().toISOString(),
            }];
          });
          return { ...resolved, driveFileId: found.id };
        }
      }

      if (queueIfMissing) {
        const result = await queueSongForDownload(resolved);
        const status = result.job?.status || 'queued';
        if (result.durationLimitExceeded) {
          const message = result.message || durationLimitMessage(resolved, result.durationSeconds);
          if (showToast) addToast(message);
          return {
            ...resolved,
            downloadBlocked: true,
            downloadPolicyMessage: message,
          };
        }
        if (showToast) {
          addToast(result.blocked
            ? `"${resolved.track}" was previously deleted. Use Download to restore it.`
            : result.queued
            ? `Queued "${resolved.track}" for Mac preparation`
            : `"${resolved.track}" is already ${status}`);
        }
        return null;
      }

      return null;
    };

    if (resolved.driveFileId) {
      const fileId = resolved.driveFileId;
      // Coalesce click/selection verification and keep the metadata request off the transport path.
      if (Date.now() - (audioVerificationRef.current.get(fileId) || 0) < 60000) return resolved;
      audioVerificationRef.current.set(fileId, Date.now());
      window.setTimeout(() => {
        if (!knownSong) ensureLocalSong(resolved, resolved.playlistName || '').catch(error => console.warn('Local audio record update failed:', error));
        driveService.getAudioFileMetadata(fileId).then(async metadata => {
          if (metadata) return;
          const current = await db.songs.where('songKey').equals(resolved.songKey).first();
          if (current?.driveFileId && current.driveFileId !== fileId) return;
          if (current?.driveFileId === fileId) await clearSongPlayable(resolved.songKey);
          setDriveIndexSongs(previous => previous.filter(item => item.songKey !== resolved.songKey || item.driveFileId !== fileId));
          await resolveMissing({ ...resolved, driveFileId: null });
        }).catch(error => console.warn('Background audio verification failed:', error));
      }, 0);
      return resolved;
    }

    return resolveMissing(resolved);
  }, [addToast, allSongsByKey, ensureLocalSong, isTestSession, jobBySongKey, queueSongForDownload, confirmAction]);

  const handleGetRecommendations = useCallback(async ({ currentSong, manualQueue = [], signal }) => {
    return await buildUpNextRecommendations({
      currentSong,
      librarySongs: exploreLibrarySongs,
      playbackEvents: librarySummary.playbackEvents,
      ...(gemmaVectors.size ? { gemmaVectors } : {}),
      likedSongKeys,
      manualQueue,
      limit: 6,
      signal,
      getEmbedding: async (key) => {
        try { return await db.songEmbeddings.get(key); } catch { return null; }
      },
    });
  }, [exploreLibrarySongs, gemmaVectors, librarySummary.playbackEvents, likedSongKeys]);

  const memoryPanelOpen = showQueue || isTasteProfileOpen || Boolean(songInfo);
  const listeningMemory = useMemo(() => {
    // Opening a panel refreshes time-decayed penalties even if no new events arrived.
    const now = Date.now();
    return { panelOpen: memoryPanelOpen, now, memory: buildListeningMemory(librarySummary.playbackEvents, { now }) };
  }, [librarySummary.playbackEvents, memoryPanelOpen]);
  const isBlockedForAppPick = useCallback(key => blockedForAppPick(listeningMemory.memory, key), [listeningMemory]);
  useEffect(() => {
    configurePlayback({
      enabled: isAuthenticated || isTestSession,
      resolveSong: resolvePlayableSong,
      getRecommendations: handleGetRecommendations,
      getRadioExtension: getActiveRadio,
      isBlockedForAppPick,
    });
  }, [configurePlayback, handleGetRecommendations, isAuthenticated, isTestSession, resolvePlayableSong, isBlockedForAppPick]);

  useAdaptiveDjMode(player, exploreLibrarySongs, librarySummary.playbackEvents, likedSongKeys);

  const listeningMemoryView = listeningMemory.panelOpen ? listeningMemory : null;

  // Count each real listen directly from the progress subscription without rendering App.
  const { progressStore, getPlaybackSnapshot } = player;
  useEffect(() => {
    const countListen = () => {
      const { progress, duration } = progressStore.getSnapshot();
      const { currentSongKey, isPlaying } = getPlaybackSnapshot();
      if (!currentSongKey || !isPlaying || !(duration > 0)) return;
      const listened = progress / 100 * duration;
      const counted = countedPlaybackRef.current;
      if (counted.has(currentSongKey)) {
        if (listened < 2) counted.delete(currentSongKey);
        return;
      }
      if (listened < Math.min(REAL_LISTEN_SECONDS, duration * REAL_LISTEN_FRACTION)) return;
      counted.add(currentSongKey);
      touchSongPlayed(currentSongKey).catch(error => console.error('Play count update failed:', error));
    };
    countListen();
    return progressStore.subscribe(countListen);
  }, [currentSongKey, isPlaying, progressStore, getPlaybackSnapshot]);

  useEffect(() => {
    const pending = (playbackEventQueue || []).filter(item => item?.id && !processedPlaybackEventIdsRef.current.has(item.id));
    if (!pending.length) return;
    pending.forEach(item => processedPlaybackEventIdsRef.current.add(item.id));
    // Rebuild from the live queue (not just this batch) so older queued ids are never replayed to Drive.
    if (processedPlaybackEventIdsRef.current.size > 500) processedPlaybackEventIdsRef.current = new Set(playbackEventQueue.map(item => item?.id).filter(Boolean));
    const syncPlaybackEvent = async playbackEvent => {
      const event = enrichPlaybackEvent(playbackEvent, playbackSessionRef.current, {
        userAgent: typeof navigator === 'undefined' ? '' : navigator.userAgent,
      });
      if (event.eventType === 'unexpected-playback-skip' || event.eventType === 'playback-short-ended') console.warn('Playback anomaly:', event);
      await recordPlaybackEvent(event);
      if (!isAuthenticated || !DRIVE_FOLDER_ID || !driveService.isAuthenticated) {
        await enqueueSyncOutbox({ entityType: 'playback-event', entityKey: event.id, payload: event });
        return;
      }
      playbackLogSyncer.add(event);
    };
    pending.forEach(item => syncPlaybackEvent(item).catch(error => console.warn('Playback telemetry queue failed:', error)));
  }, [isAuthenticated, playbackEventQueue, playbackLogSyncer]);

  useEffect(() => {
    const syncer = playbackLogSyncer;
    const flushNow = () => { syncer.flush(); };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushNow(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flushNow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flushNow);
    };
  }, [playbackLogSyncer]);

  const handleExportData = useCallback(() => {
    const exportData = buildAnalyticsExport({
      songs: allSongs,
      playlists,
      downloadJobs: safeLibraryData.downloadJobs || [],
      importJobs,
      embeddingJobs,
      playbackEvents,
      drivePlaybackEvents,
      syncOutbox,
    });
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `sisic-music-export-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    addToast(`Exported ${exportData.songs.length} songs and ${exportData.playbackEvents.length} playback events`);
  }, [addToast, allSongs, drivePlaybackEvents, embeddingJobs, importJobs, playbackEvents, playlists, safeLibraryData.downloadJobs, syncOutbox]);

  const handleImportGemmaVectors = useCallback(async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const payload = JSON.parse(await file.text());
      if (payload?.model !== GEMMA2_MODEL || payload?.dimensions !== GEMMA2_DIMENSIONS || !Array.isArray(payload?.songs)) {
        throw new Error('This file is not a supported EmbeddingGemma vectors export.');
      }
      const result = await importGemmaVectors(payload, allSongs);
      await reloadGemmaVectors();
      addToast(`EmbeddingGemma import: ${result.imported} imported · ${result.unmatched} unmatched · ${result.skipped} skipped`);
    } catch (error) {
      addToast(`EmbeddingGemma import failed: ${errorMessage(error)}`);
    } finally {
      event.target.value = '';
    }
  }, [addToast, allSongs, reloadGemmaVectors]);

  // Drive audio uses native streaming; no whole-track JavaScript audio buffer is created.

  const handlePlaySong = useCallback(async (song, songList, options = {}) => {
    const request = ++songClickRequestRef.current;
    setActionError('');
    const selectedKey = getSongKey(song);
    const isSearch = Boolean(options.isSearch || (searchQuery.trim().length >= 1 && (!selectedPlaylistKey || view === VIEWS.LIBRARY || view === VIEWS.DUPLICATES)));
    const sourceType = options.sourceType || (isSearch ? 'search' : selectedPlaylistKey ? 'playlist' : 'library');
    const sourceId = options.sourceId || (sourceType === 'search' ? sourceHash(String(options.searchText ?? searchQuery).trim()) : sourceType === 'playlist' ? selectedPlaylistKey : '');
    const sourceSongs = (isSearch ? [song] : (songList || [song]))
      .map(asSongRecord)
      .map(item => mergeJob(allSongsByKey.get(item.songKey) || item, jobBySongKey));
    const startIdx = Math.max(0, sourceSongs.findIndex(item => item.songKey === selectedKey));

    try {
      const resolved = await resolvePlayableSong(sourceSongs[startIdx] || song, { queueIfMissing: true, showToast: true });
      if (request !== songClickRequestRef.current || resolved?.downloadBlocked) return;
      if (resolved) {
        const updated = sourceSongs.map(item => item.songKey === selectedKey ? { ...item, ...resolved } : item);
        player.setQueueAndPlay(updated, startIdx, { isSearch, sourceType, sourceId });
        return;
      }

      if (player.currentSong) {
        const queuedSong = mergeJob(allSongsByKey.get(selectedKey) || sourceSongs[startIdx] || song, jobBySongKey);
        player.enqueueNext(queuedSong);
        return;
      }

      const playable = sourceSongs.filter(isPlayable);
      if (playable.length > 0) {
        player.setQueueAndPlay(playable, 0, { isSearch, sourceType, sourceId });
      }
    } catch (error) {
      if (request !== songClickRequestRef.current) return;
      console.error('Play failed:', error);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }
  }, [addToast, allSongsByKey, jobBySongKey, player, resolvePlayableSong, searchQuery, selectedPlaylistKey, view]);

  // player is a new object each render; its controller methods are stable, so depend on the method itself.
  const logPlayerEvent = player.event;
  const handleRecommendationShown = useCallback((surface, songKeys, sourceId = '') => {
    logPlayerEvent('recommendation-shown', null, { surface, songKeys: (songKeys || []).slice(0, 50), sourceId });
  }, [logPlayerEvent]);

  const handlePrepare = useCallback(async (song) => {
    const selectedKey = getSongKey(song);
    if (downloadingKeys.has(selectedKey)) return;
    if (!DRIVE_FOLDER_ID) {
      setActionError('Missing required config: VITE_DRIVE_FOLDER_ID.');
      return;
    }

    setActionError('');
    setDownloadingKeys(prev => new Set(prev).add(selectedKey));
    try {
      const localSong = await ensureLocalSong(song, song.playlistName || '');
      let fileId = localSong.driveFileId;
      if (fileId) {
        const metadata = await driveService.getAudioFileMetadata(fileId);
        if (!metadata) {
          await clearSongPlayable(localSong.songKey);
          fileId = null;
        }
      }
      if (!fileId) {
        const found = await driveService.findSongFile(localSong, DRIVE_FOLDER_ID);
        if (found) {
          fileId = found.id;
          await markSongPlayable(localSong.songKey, fileId);
        }
      }

      if (fileId) {
        if (deletedSongKeySet.has(localSong.songKey)) {
          await driveService.removeDeletedSong(DRIVE_FOLDER_ID, localSong);
          setDriveDeletedSongs(prev => prev.filter(item => item.songKey !== localSong.songKey));
        }
        addToast(`"${localSong.track}" is ready to stream`);
      } else {
        const result = await queueSongForDownload(localSong, { allowRedownload: true });
        if (result.durationLimitExceeded) {
          addToast(result.message || durationLimitMessage(localSong, result.durationSeconds));
        } else {
          setDriveDeletedSongs(prev => prev.filter(item => item.songKey !== localSong.songKey));
          addToast(result.blocked
          ? `"${localSong.track}" is blocked by deleted history`
          : result.queued
          ? `Queued "${localSong.track}" for Mac preparation`
          : `"${localSong.track}" is already ${result.job?.status || 'queued'}`);
        }
      }
    } catch (error) {
      console.error('Drive preparation request failed:', error);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    } finally {
      setDownloadingKeys(prev => {
        const next = new Set(prev);
        next.delete(selectedKey);
        return next;
      });
    }
  }, [addToast, deletedSongKeySet, downloadingKeys, ensureLocalSong, queueSongForDownload]);

  const persistPlaylistIndex = useCallback(async () => {
    if (!DRIVE_FOLDER_ID || !driveService.isAuthenticated) return;
    const playlistsForDrive = await getPlaylistSnapshotForDrive({
      excludePlaylistKeys: [LISTENING_HISTORY_KEY],
    });
    await driveService.writePlaylistIndex(DRIVE_FOLDER_ID, playlistsForDrive);
  }, []);

  const openPlaylistPicker = useCallback((song) => {
    setPlaylistQuery('');
    setPlaylistPicker({
      song,
      selectedKeys: [],
      newPlaylistName: '',
      busy: false,
    });
  }, [setPlaylistPicker]);

  const pickerPlaylists = useMemo(() => {
    const query = normalizeText(playlistQuery);
    return query ? visiblePlaylists.filter(playlist => normalizeText(playlist.name).includes(query)) : visiblePlaylists;
  }, [playlistQuery, visiblePlaylists]);

  const handlePlaylistPickerConfirm = useCallback(async () => {
    if (!playlistPicker || playlistPicker.busy) return;
    if (!playlistPicker.song) {
      setPlaylistPicker(prev => ({ ...prev, busy: true }));
      try {
        const playlist = await createPlaylist(playlistPicker.newPlaylistName);
        await persistPlaylistIndex();
        setSelectedPlaylistKey(playlist.playlistKey);
        addToast(`Created "${playlist.name}"`);
      } catch (error) {
        addToast(errorMessage(error));
        setPlaylistPicker(prev => prev ? { ...prev, busy: false } : prev);
      }
      return;
    }
    const selectedNames = visiblePlaylists
      .filter(playlist => playlistPicker.selectedKeys.includes(playlist.playlistKey))
      .map(playlist => playlist.name);
    const newName = playlistPicker.newPlaylistName.trim();
    const targetNames = [...selectedNames, ...(newName ? [newName] : [])];

    if (targetNames.length === 0) {
      addToast('Choose at least one playlist');
      return;
    }

    setPlaylistPicker(prev => prev ? { ...prev, busy: true } : prev);
    try {
      const localSong = await ensureLocalSong(playlistPicker.song, '');
      for (const playlistName of targetNames) {
        await addSongToPlaylist(localSong, playlistName, 'sisic');
      }
      await persistPlaylistIndex();
      if (!localSong.driveFileId && !driveSongKeySet.has(localSong.songKey)) {
        const result = await queueSongForDownload(localSong, { allowRedownload: deletedSongKeySet.has(localSong.songKey) });
        if (result.durationLimitExceeded) {
          addToast(result.message || durationLimitMessage(localSong, result.durationSeconds));
        } else if (result.queued) {
          addToast(`Queued "${localSong.track}" for Mac preparation`);
        }
      }
      setPlaylistPicker(null);
      broadcastTabMessage('library-updated', { reason: 'playlist-update' });
      addToast(`Added "${localSong.track}" to ${targetNames.length} playlist${targetNames.length === 1 ? '' : 's'}`);
    } catch (error) {
      console.error('Playlist update failed:', error);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
      setPlaylistPicker(prev => prev ? { ...prev, busy: false } : prev);
    }
  }, [addToast, deletedSongKeySet, driveSongKeySet, ensureLocalSong, persistPlaylistIndex, playlistPicker, queueSongForDownload, visiblePlaylists, setSelectedPlaylistKey, setPlaylistPicker]);

  const setSongLiked = useCallback((song, liked, withUndo = true) => {
    const key = getSongKey(song);
    const feedback = { liked, pending: true };
    updateLikeFeedback(key, feedback);
    player.event(liked ? 'song-like' : 'song-unlike', song, { userInitiated: true });
    addToast(liked ? `Liked "${song.track}"` : `Removed "${song.track}" from liked songs`, !liked && withUndo ? {
      duration: 6500, actionLabel: 'Undo', onAction: () => setSongLiked(song, true, false),
    } : undefined);

    // Serialize local edits per song so fast toggles and Undo keep click order. Drive retries use the outbox.
    const write = (likeWritesRef.current.get(key) || Promise.resolve()).then(async () => {
      const localSong = await ensureLocalSong(song, '');
      if (liked) await addSongToPlaylist(localSong, 'Liked Songs', 'sisic');
      else await removeSongFromPlaylist(key, likedPlaylist?.playlistKey || 'liked songs');
      updateLikeFeedback(key, { liked, pending: false }, feedback);
      broadcastTabMessage('library-updated', { reason: liked ? 'song-like' : 'song-unlike' });
      await enqueueSyncOutbox({ entityType: 'playlist-index', entityKey: 'playlists' });
    }).catch(error => {
      updateLikeFeedback(key, null, feedback);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }).finally(() => {
      if (likeWritesRef.current.get(key) === write) likeWritesRef.current.delete(key);
    });
    likeWritesRef.current.set(key, write);
    return write;
  }, [addToast, ensureLocalSong, likedPlaylist, player, updateLikeFeedback]);

  const handleToggleLike = useCallback(song => {
    const key = getSongKey(song);
    const liked = optimisticLikesRef.current.get(key)?.liked ?? likedSongKeySet.has(key);
    return setSongLiked(song, !liked);
  }, [likedSongKeySet, setSongLiked]);

  const handleDeletePlaylist = useCallback(async (playlist) => {
    if (!playlist || !isDeletablePlaylist(playlist)) {
      addToast('This playlist cannot be deleted.');
      return;
    }
    if (isDeletingPlaylist) return;
    setIsDeletingPlaylist(true);
    try {
      const deleted = await deletePlaylist(playlist.playlistKey);
      if (!deleted) {
        addToast(`Playlist "${playlist.name}" not found.`);
        setPlaylistToDelete(null);
        return;
      }

      let queuedForDrive = false;
      if (DRIVE_FOLDER_ID && driveService.isAuthenticated) {
        try {
          const playlistsForDrive = await getPlaylistSnapshotForDrive({
            excludePlaylistKeys: [LISTENING_HISTORY_KEY, playlist.playlistKey],
          });
          await driveService.writePlaylistIndex(DRIVE_FOLDER_ID, playlistsForDrive);
          await enqueueSyncOutbox({
            entityType: 'playlist-delete',
            entityKey: playlist.playlistKey,
            payload: { playlistKey: playlist.playlistKey, name: playlist.name },
            status: 'done',
          });
        } catch (error) {
          console.warn('Drive playlist deletion queued for retry:', error);
          queuedForDrive = true;
          await enqueueSyncOutbox({
            entityType: 'playlist-delete',
            entityKey: playlist.playlistKey,
            payload: { playlistKey: playlist.playlistKey, name: playlist.name },
            error: errorMessage(error),
          });
        }
      } else if (DRIVE_FOLDER_ID) {
        queuedForDrive = true;
        await enqueueSyncOutbox({
          entityType: 'playlist-delete',
          entityKey: playlist.playlistKey,
          payload: { playlistKey: playlist.playlistKey, name: playlist.name },
        });
      }

      if (selectedPlaylistKey === playlist.playlistKey) {

        setView(VIEWS.LIBRARY);
      }

      broadcastTabMessage('library-updated', { reason: 'playlist-delete' });
      addToast(queuedForDrive
        ? `Deleted "${playlist.name}" locally · Drive update queued`
        : `Deleted playlist "${playlist.name}"`);

      setPlaylistToDelete(null);
    } catch (error) {
      console.error('Failed to delete playlist:', error);
      addToast(errorMessage(error));
    } finally {
      setIsDeletingPlaylist(false);
    }
  }, [addToast, isDeletingPlaylist, selectedPlaylistKey, setPlaylistToDelete, setView]);

  const handleDeleteReadySong = useCallback(async (song) => {
    if (!DRIVE_FOLDER_ID) {
      setActionError('Missing required config: VITE_DRIVE_FOLDER_ID.');
      return;
    }
    const confirmed = await confirmAction(`Delete "${song.track}" from Drive and keep it in deleted history?`);
    if (!confirmed) return;

    try {
      const deletedEntry = await driveService.deleteReadySong(DRIVE_FOLDER_ID, song);
      if (duplicateSongKeySet.has(song.songKey)) {
        await driveService.removeDuplicateSong(DRIVE_FOLDER_ID, song);
        setDriveDuplicateSongs(prev => prev.filter(item => item.songKey !== song.songKey));
      }
      await clearSongPlayable(song.songKey);
      setDriveIndexSongs(prev => prev.filter(item => item.songKey !== song.songKey && item.driveFileId !== song.driveFileId));
      setDriveDeletedSongs(prev => {
        const next = prev.filter(item => item.songKey !== deletedEntry.songKey);
        return [deletedEntry, ...next];
      });
      if (player.currentSongKey === song.songKey) player.stop();
      addToast(`Deleted "${song.track}" from Drive`);
    } catch (error) {
      console.error('Ready delete failed:', error);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }
  }, [addToast, duplicateSongKeySet, player, confirmAction]);

  const handleMarkDuplicate = useCallback(async song => {
    if (!DRIVE_FOLDER_ID) {
      setActionError('Missing required config: VITE_DRIVE_FOLDER_ID.');
      return;
    }
    const confirmed = await confirmAction(`Move "${song.track}" to Duplicates? The Drive audio will be kept, but it will leave the Ready library.`);
    if (!confirmed) return;
    try {
      const entry = await driveService.addDuplicateSong(DRIVE_FOLDER_ID, song);
      setDriveDuplicateSongs(prev => [entry, ...prev.filter(item => item.songKey !== entry.songKey)]);
      if (player.currentSongKey === song.songKey) player.stop();
      setSongInfo(null);
      addToast(`Moved "${song.track}" to Duplicates`);
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }
  }, [addToast, player, confirmAction, setSongInfo]);

  const handleRestoreDuplicate = useCallback(async song => {
    if (!DRIVE_FOLDER_ID) {
      setActionError('Missing required config: VITE_DRIVE_FOLDER_ID.');
      return;
    }
    try {
      await driveService.removeDuplicateSong(DRIVE_FOLDER_ID, song);
      setDriveDuplicateSongs(prev => prev.filter(item => item.songKey !== song.songKey));
      addToast(`Restored "${song.track}" to Ready`);
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }
  }, [addToast]);

  const handleRemoveAllDuplicates = useCallback(async () => {
    if (!DRIVE_FOLDER_ID) {
      setActionError('Missing required config: VITE_DRIVE_FOLDER_ID.');
      return;
    }
    if (isRemovingDuplicates) return;
    const targets = duplicateSongs.filter(song => song.driveFileId);
    if (!targets.length) return;
    const confirmed = await confirmAction(`Remove ${targets.length} duplicate song${targets.length === 1 ? '' : 's'} from Drive? Files go to the Drive trash (recoverable for 30 days) and will not be downloaded again.`);
    if (!confirmed) return;
    setIsRemovingDuplicates(true);
    try {
      const { removed, failed } = await driveService.removeDuplicateSongs(DRIVE_FOLDER_ID, targets);
      const removedKeys = new Set(removed.map(song => song.songKey));
      setDriveDuplicateSongs(prev => prev.filter(item => !removedKeys.has(item.songKey)));
      if (removedKeys.has(player.currentSongKey)) player.stop();
      addToast(failed.length ? `Removed ${removed.length}, ${failed.length} failed` : `Removed ${removed.length} duplicate${removed.length === 1 ? '' : 's'}`);
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    } finally {
      setIsRemovingDuplicates(false);
    }
  }, [addToast, duplicateSongs, isRemovingDuplicates, player, confirmAction]);

  const handleSaveSongMetadata = useCallback(async (song, updates) => {
    const nextUpdates = Object.fromEntries(
      ['artist', 'track', 'album', 'description', 'lyrics', 'genre', 'releaseDate']
        .filter(field => Object.prototype.hasOwnProperty.call(updates || {}, field))
        .map(field => [field, String(updates[field] || '').trim()]),
    );
    if (!nextUpdates.artist || !nextUpdates.track) {
      addToast('Artist and title are required.');
      return;
    }

    const localSong = await updateSongMetadataInDb(song.songKey, nextUpdates);
    let remoteSong = null;
    let queuedForDrive = false;
    if (DRIVE_FOLDER_ID) {
      try {
        remoteSong = await driveService.updateSongMetadata(DRIVE_FOLDER_ID, song, nextUpdates);
      } catch (error) {
        console.warn('Drive metadata update queued for retry:', error);
        queuedForDrive = true;
        await enqueueSyncOutbox({
          entityType: 'song-metadata',
          entityKey: song.songKey,
          payload: { song: { ...song, ...nextUpdates, songKey: song.songKey }, updates: nextUpdates },
        });
        await updateSongMetadataInDb(song.songKey, { syncStatus: 'queued' });
      }
    }

    const updated = { ...song, ...(localSong || {}), ...(remoteSong || {}), ...nextUpdates, songKey: song.songKey, syncStatus: queuedForDrive ? 'queued' : 'done' };
    setDriveIndexSongs(prev => prev.map(item => item.songKey === song.songKey ? { ...item, ...updated } : item));
    setDriveDuplicateSongs(prev => prev.map(item => item.songKey === song.songKey ? { ...item, ...updated } : item));
    setSongInfo(updated);
    addToast(queuedForDrive
      ? `Saved "${updated.track}" locally · Drive update queued`
      : DRIVE_FOLDER_ID
        ? `Updated "${updated.track}" in Drive`
        : `Saved "${updated.track}" locally · Drive is not configured`);
  }, [addToast, setSongInfo]);

  const handleReconcileDriveIndex = useCallback(async () => {
    if (!DRIVE_FOLDER_ID) return;
    try {
      const result = await driveService.syncSongIndex(DRIVE_FOLDER_ID);
      setDriveIndexSongs(result.songs || []);
      addToast(`Reconciled ${result.songs?.length || 0} Drive songs`);
    } catch (error) {
      console.error('Drive reconciliation failed:', error);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }
  }, [addToast]);

  const handleResetLocalLibrary = useCallback(async () => {
    const confirmed = await confirmAction(
      'Reset local library metadata on this device? This removes synced library rows from this browser, then reloads the app.'
    );
    if (!confirmed) return;

    try {
      await resetLocalDatabase();
      window.location.reload();
    } catch (error) {
      console.error('Local library reset failed:', error);
      setActionError(`Local library reset failed: ${errorMessage(error)}`);
    }
  }, [confirmAction]);

  const cardPlay = useEventCallback(handlePlaySong);
  const cardPrepare = useEventCallback(handlePrepare);
  const cardQueue = useEventCallback(selected => { player.addToQueue(selected); addToast(`Added "${selected.track}" to queue`); });
  const cardNext = useEventCallback(selected => { player.enqueueNext(selected); addToast(`Playing "${selected.track}" next`); });
  const cardPlaylist = useEventCallback(openPlaylistPicker);
  const cardArtist = useEventCallback(song => goToMetadata('artist', song));
  const cardAlbum = useEventCallback(song => goToMetadata('album', song));
  const cardGenre = useEventCallback(song => goToMetadata('genre', song));
  const cardLike = useEventCallback(handleToggleLike);
  const cardDelete = useEventCallback(handleDeleteReadySong);
  const cardDuplicate = useEventCallback(handleMarkDuplicate);
  const cardRestore = useEventCallback(handleRestoreDuplicate);
  const cardInfo = useEventCallback(setSongInfo);
  const cardReview = useEventCallback(setReviewSong);
  const cardSimilar = useEventCallback(setRecommendationTarget);
  const cardModels = useMemo(() => ({ deleted: deletedSongKeySet, duplicates: duplicateSongKeySet, cache: new WeakMap() }), [deletedSongKeySet, duplicateSongKeySet]);

  const filteredLibrarySongs = useMemo(() => {
    if (searchQuery.trim().length < 1) return librarySongs;
    const q = searchQuery.toLowerCase();
    return librarySongs.filter(song => String(song.track || '').toLowerCase().includes(q) || String(song.artist || '').toLowerCase().includes(q));
  }, [librarySongs, searchQuery]);

  const filteredDuplicateSongs = useMemo(() => {
    if (searchQuery.trim().length < 1) return duplicateSongs;
    const q = searchQuery.toLowerCase();
    return duplicateSongs.filter(song => String(song.track || '').toLowerCase().includes(q) || String(song.artist || '').toLowerCase().includes(q));
  }, [duplicateSongs, searchQuery]);

  const getLibrarySongList = useEventCallback(() => (searchQuery.trim() ? null : filteredLibrarySongs));
  const getDuplicateSongList = useEventCallback(() => (searchQuery.trim() ? null : filteredDuplicateSongs));

  if (!isAuthenticated && !hasAuthorizedSession) {
    return <LoginScreen onLogin={login} error={authError} busy={isAuthorizing} setupStatus={setupStatus} />;
  }

  const bannerError = authError || actionError || player.error || localDbError;
  const bannerStatus = bannerError || syncStatus;
  const navItems = [
    { id: VIEWS.HOME, icon: Home, label: 'Home', mobileLabel: 'Home' },
    { id: VIEWS.EXPLORE, icon: Search, label: 'Explore', mobileLabel: 'Explore' },
    { id: VIEWS.LIBRARY, icon: Library, label: 'Ready', mobileLabel: 'Ready' },
    { id: VIEWS.DUPLICATES, icon: Copy, label: `Duplicates${duplicateSongs.length ? ` (${duplicateSongs.length})` : ''}`, mobileLabel: 'Duplicates' },
    { id: VIEWS.DOWNLOADS, icon: HardDriveDownload, label: 'Drive Tasks', mobileLabel: 'Tasks' },
    { id: VIEWS.CONSTELLATION, icon: Sparkles, label: 'Galaxy', mobileLabel: 'Galaxy' },
  ];
  const mobilePrimaryNavItems = navItems.filter(item => item.id !== VIEWS.DUPLICATES);
  const mobileMoreActive = view === VIEWS.DUPLICATES || isTasteProfileOpen || isEqOpen;

  const renderSongCard = (song, list, options = {}) => {
    let model = cardModels.cache.get(song);
    if (!model) {
      const isDeleted = cardModels.deleted.has(song.songKey);
      model = { ...song, isDeleted, isDuplicate: cardModels.duplicates.has(song.songKey), status: playableStatus({ ...song, isDeleted }) };
      cardModels.cache.set(song, model);
    }
    return (
      <SongCard
        key={song.songKey}
        song={model}
        onPlay={cardPlay}
        songList={list}
        getSongList={options.getSongList}
        isSearch={options.isSearch}
        sourceType={options.sourceType}
        sourceId={options.sourceId}
        searchText={options.searchText}
        onPrepare={cardPrepare}
        onAddToQueue={cardQueue}
        onPlayNext={cardNext}
        onAddToPlaylist={cardPlaylist}
        onGoToArtist={cardArtist}
        onGoToAlbum={cardAlbum}
        onGoToGenre={cardGenre}
        onToggleLike={cardLike}
        isLiked={likedSongKeySet.has(song.songKey)}
        onReview={cardReview}
        onInfo={cardInfo}
        onMoreLikeThis={cardSimilar}
        onDeleteReady={cardDelete}
        onMarkDuplicate={!selectedPlaylistKey && view !== VIEWS.DUPLICATES ? cardDuplicate : undefined}
        onRestoreDuplicate={view === VIEWS.DUPLICATES ? cardRestore : undefined}
        isReadyLoose={!selectedPlaylistKey && view === VIEWS.LIBRARY}
        isCurrentSong={player.currentSongKey === song.songKey}
        isPlaying={player.currentSongKey === song.songKey && player.isPlaying}
        isDownloading={downloadingKeys.has(song.songKey)}
      />
    );
  };

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar__top-row">
          <button
            type="button"
            className="sidebar__logo"
            onClick={() => { setView(VIEWS.HOME);  setSearchQuery(''); }}
            aria-label="Go to Sisic Music home"
          >
            <span>♪</span> Sisic Music
          </button>
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
        </div>

        <nav className="sidebar__nav" aria-label="Main navigation">
          {navItems.map(item => (
            <button
              key={item.id}
              className={`sidebar__nav-item ${view === item.id ? 'sidebar__nav-item--active' : ''}`}
              onClick={() => { setView(item.id);  setSearchQuery(''); }}
              aria-current={view === item.id ? 'page' : undefined}
            >
              <item.icon size={20} />
              {item.label}
            </button>
          ))}
          <button
            className="sidebar__nav-item"
            onClick={() => setIsTasteProfileOpen(true)}
            aria-label="View personal taste profile"
          >
            <Compass size={20} />
            Taste Profile
          </button>
          <button
            className="sidebar__nav-item"
            onClick={() => setIsEqOpen(true)}
            aria-label="Open audio equalizer"
          >
            <Sliders size={20} />
            Equalizer
          </button>
          <button className="sidebar__nav-item" onClick={() => setShowStoragePanel(true)}><BarChart3 size={20} />Storage</button>
        </nav>

        <button className="sidebar__import-btn" onClick={() => fileInputRef.current?.click()} disabled={isImporting}>
          <FolderOpen size={18} />
          {isImporting ? 'Importing…' : 'Import music'}
        </button>
        <input
          ref={fileInputRef}
          className="import-input"
          type="file"
          accept="audio/*,.aac,.aiff,.flac,.m4a,.mp3,.ogg,.opus,.wav"
          multiple
          onChange={handleImportInput}
        />
        <input
          ref={gemmaFileInputRef}
          className="import-input"
          type="file"
          accept=".json,application/json"
          onChange={handleImportGemmaVectors}
        />

          <div className="sidebar__playlists">
            <div className="sidebar__section-label">Playlists</div>
            <button className="panel-action-btn" onClick={() => openPlaylistPicker(null)} aria-label="Create playlist"><Plus size={14} /> New playlist</button>
            <div className="sidebar__playlist-list">
              {visiblePlaylists.map(playlist => (
                <div key={playlist.playlistKey} className="sidebar__playlist-row">
                  <button
                    className={`playlist-item ${selectedPlaylistKey === playlist.playlistKey ? 'playlist-item--active' : ''}`}
                    onClick={() => { setSelectedPlaylistKey(playlist.playlistKey); }}
                  >
                    <span className="sidebar__playlist-name">{playlist.name}</span>
                  </button>
                  {isDeletablePlaylist(playlist) && (
                    <button
                      type="button"
                      className="sidebar__playlist-delete-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPlaylistToDelete(playlist);
                      }}
                      title={`Delete "${playlist.name}"`}
                      aria-label={`Delete "${playlist.name}" playlist`}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
      </aside>

      <main className="main-view" onDragOver={event => event.preventDefault()} onDrop={handleDrop}>
        {!isOnline && (
          <div className="sync-banner sync-banner--offline" role="status">
            <span>You are offline. Imported and cached tracks remain playable; Drive sync and remote streaming require a connection.</span>
          </div>
        )}
        <SyncBanner
          isSyncing={isSyncing}
          syncStatus={bannerStatus}
          error={Boolean(bannerError)}
          onSync={syncLibrary}
          actionLabel={!isAuthenticated ? 'Reconnect Drive' : localDbError ? 'Reset local library' : ''}
          onAction={!isAuthenticated ? login : localDbError ? handleResetLocalLibrary : undefined}
          actionDisabled={isAuthorizing}
        />
        <ImportStatusPanel jobs={importJobs} embeddingJobs={embeddingJobs} />

        {(view === VIEWS.HOME || view === VIEWS.DOWNLOADS) && (
        <section className="drive-summary" aria-label="Drive storage summary">
          <div>
            <span className="drive-summary__label">Drive folder</span>
            <strong>{formatBytes(driveFolderUsedBytes)}</strong>
          </div>
          <div>
            <span className="drive-summary__label">Ready</span>
            <strong>{driveReadySongs.length.toLocaleString()} songs</strong>
          </div>
          <div className={missingRequiredSongs.length > 0 ? 'drive-summary__warn' : ''}>
            <span className="drive-summary__label">Playlist coverage</span>
            <strong>{missingRequiredSongs.length.toLocaleString()} missing</strong>
          </div>
          <div className={deletedRequiredSongs.length > 0 ? 'drive-summary__warn' : ''}>
            <span className="drive-summary__label">Deleted history</span>
            <strong>{driveDeletedSongs.length.toLocaleString()} songs</strong>
          </div>
          <div>
            <span className="drive-summary__label">Account free</span>
            <strong>{driveQuota?.limitBytes > 0 ? formatBytes(Math.max(0, driveQuota.limitBytes - driveQuota.usageBytes)) : '—'}</strong>
          </div>
          <button className="drive-summary__button" onClick={() => setShowStoragePanel(true)}>
            <BarChart3 size={16} />
            <span>Storage</span>
          </button>
        </section>
        )}

        {view === VIEWS.HOME && (
          <>
            <header className="main-view__header">
              <h1 className="main-view__title">{currentGreeting()}</h1>
            </header>

            {visiblePlaylists.length > 0 && (
              <section className="home-section">
                <h2 className="home-section__title">Your Playlists</h2>
                <div className="content-rail">
                  {visiblePlaylists.slice(0, 12).map(playlist => (
                    <PlaylistTile
                      key={playlist.playlistKey}
                      playlist={playlist}
                      songs={playlistPreviewSongs.get(playlist.playlistKey) || []}
                      onOpen={() => { setSelectedPlaylistKey(playlist.playlistKey); }}
                    />
                  ))}
                </div>
              </section>
            )}

            {topPlayed.length > 0 && (
              <section className="home-section">
                <h2 className="home-section__title">
                  <TrendingUp size={18} style={{ marginRight: 8, verticalAlign: 'middle' }} />
                  Most Played
                </h2>
                <div className="content-rail">
                  {topPlayed.map(song => renderSongCard(song, topPlayed))}
                </div>
              </section>
            )}

            {continueListening.length > 0 && (
              <section className="home-section">
                <h2 className="home-section__title">Continue listening</h2>
                <div className="content-rail">
                  {continueListening.map(song => renderSongCard(song, continueListening))}
                </div>
              </section>
            )}

            {recentlyAdded.length > 0 && (
              <section className="home-section">
                <h2 className="home-section__title">Recently added</h2>
                <div className="content-rail">
                  {recentlyAdded.map(song => renderSongCard(song, recentlyAdded))}
                </div>
              </section>
            )}

            {availableSongs.length > 0 && (
              <section className="home-section">
                <h2 className="home-section__title">Ready to Play</h2>
                <div className="content-rail">
                  {availableSongs.slice(0, 8).map(song => renderSongCard(song, availableSongs))}
                </div>
              </section>
            )}

            {allSongs.length === 0 && (
              <div className="empty-state">
                <Music2 size={48} color="var(--text-muted)" />
                <h3>Library is empty</h3>
                <p>Your library will appear here after syncing with Drive.</p>
              </div>
            )}
          </>
        )}

        {view === VIEWS.DOWNLOADS && (
          <>
            <header className="main-view__header">
              <h1 className="main-view__title">Drive Tasks</h1>
            </header>
            <MacWorkerTasksPanel
              tasks={workerTasks}
              playableSongs={driveReadySongs}
              onOpenReadySong={openReadySong}
              canonicalRecordCount={jobBySongKey.size}
              onRetry={song => handleQueueDownload(song, { allowRedownload: true })}
              onReview={song => setReviewSong(allSongsByKey.get(song.songKey) || song)}
              onRefresh={refreshDownloadJobs}
            />
            <DownloadStatusPanel
              readyCount={driveReadySongs.length}
              playableSongs={driveReadySongs}
              onOpenReadySong={openReadySong}
              queuedSongs={downloadQueueSongs}
              manualSongs={manualImportSongs}
              notQueuedSongs={notQueuedSongs}
              onRetry={song => handleQueueDownload(song, { allowRedownload: true })}
              onQueue={song => handleQueueDownload(song)}
              onImport={() => fileInputRef.current?.click()}
            />
          </>
        )}

        {view === VIEWS.EXPLORE && (
          <ExploreView
            browseSongs={exploreBrowseSongs}
            librarySongs={exploreLibrarySongs}
            playbackEvents={librarySummary.playbackEvents}
            {...(gemmaVectors.size ? { gemmaVectors } : {})}
            likedSongKeys={likedSongKeys}
            catalogueLoading={catalogueLoading}
            renderSong={renderSongCard}
            onRecommendationShown={handleRecommendationShown}
            onPlayMix={(songs, options) => songs.length && handlePlaySong(songs[0], songs, options)}
          />
        )}

        {view === VIEWS.LIBRARY && (
          <>
            <header className="main-view__header">
              <div className="main-view__title-row">
                <h1 className="main-view__title">{route.filter ? `${route.filter.type === 'album' ? `${route.filter.artist} · ` : ''}${route.filter.name}` : selectedPlaylist?.name || 'Ready'}</h1>
                {selectedPlaylist && isDeletablePlaylist(selectedPlaylist) && (
                  <button
                    type="button"
                    className="playlist-header-delete-btn"
                    onClick={() => setPlaylistToDelete(selectedPlaylist)}
                    title={`Delete playlist "${selectedPlaylist.name}"`}
                    aria-label={`Delete playlist "${selectedPlaylist.name}"`}
                  >
                    <Trash2 size={16} />
                    <span>Delete playlist</span>
                  </button>
                )}
              </div>
              <div className="search-box">
                <Search size={18} className="search-box__icon" />
                <input
                  type="search"
                  placeholder="Filter"
                  value={searchQuery}
                  onChange={event => setSearchQuery(event.target.value)}
                  autoComplete="off"
                />
              </div>
            </header>

            {filteredLibrarySongs.length === 0 ? (
              <div className="empty-state">
                <Music2 size={48} color="var(--text-muted)" />
                <h3>No songs</h3>
                <p>{selectedPlaylist ? 'This playlist is empty' : 'No Drive-ready songs yet'}</p>
              </div>
            ) : (
              <>
                <div className="library-count">
                  {filteredLibrarySongs.length} songs
                  <button type="button" className="panel-action-btn" onClick={() => handlePlaySong(filteredLibrarySongs[0], filteredLibrarySongs)}>Play all</button>
                  <button type="button" className="btn-primary" style={{ marginLeft: 12, padding: '4px 12px' }} onClick={handleRemoveAllDuplicates} disabled={isRemovingDuplicates}>
                    {isRemovingDuplicates ? 'Removing duplicates…' : `Remove duplicates (${duplicateSongs.length})`}
                  </button>
                </div>
                <VirtualSongGrid
                  songs={filteredLibrarySongs}
                  renderSong={song => renderSongCard(song, null, { isSearch: Boolean(searchQuery.trim()), getSongList: getLibrarySongList })}
                />
              </>
            )}
          </>
        )}

        {view === VIEWS.DUPLICATES && (
          <>
            <header className="main-view__header">
              <div>
                <h1 className="main-view__title">Duplicates</h1>
                <p className="main-view__subtitle">Songs kept out of Ready because you marked them as duplicate.</p>
              </div>
              <div className="search-box">
                <Search size={18} className="search-box__icon" />
                <input
                  type="search"
                  placeholder="Filter"
                  value={searchQuery}
                  onChange={event => setSearchQuery(event.target.value)}
                  autoComplete="off"
                />
              </div>
            </header>
            {filteredDuplicateSongs.length === 0 ? (
              <div className="empty-state">
                <Copy size={48} color="var(--text-muted)" />
                <h3>No duplicates</h3>
                <p>Use Song actions → Mark as duplicate to move a song here.</p>
              </div>
            ) : (
              <>
                <div className="library-count">{filteredDuplicateSongs.length} songs</div>
                <VirtualSongGrid
                  songs={filteredDuplicateSongs}
                  renderSong={song => renderSongCard(song, null, { isSearch: Boolean(searchQuery.trim()), getSongList: getDuplicateSongList })}
                />
              </>
            )}
          </>
        )}

        {view === VIEWS.CONSTELLATION && (
          <Suspense fallback={<div className="view-loading" role="status">Loading music clusters…</div>}>
            <ConstellationView
              songs={galaxySongs}
              currentSong={player.currentSong}
              onPlaySong={(song) => handlePlaySong(song, galaxySongs)}
              onPlayCluster={(clusterSongs) => clusterSongs.length && handlePlaySong(clusterSongs[0], clusterSongs)}
              onAddToQueue={(song) => { player.addToQueue(song); addToast(`Added "${song.track}" to queue`); }}
            />
          </Suspense>
        )}
      </main>

      {showStoragePanel && (
        <div className="modal-backdrop" role="presentation" onClick={() => setShowStoragePanel(false)}>
          <section ref={storageDialogRef} className="storage-panel" role="dialog" aria-modal="true" aria-label="Storage dashboard" tabIndex={-1} onClick={event => event.stopPropagation()}>
            <div className="panel-header">
              <h2>Storage</h2>
              <button data-dialog-autofocus className="icon-btn" onClick={() => setShowStoragePanel(false)} aria-label="Close storage dashboard">
                <X size={18} />
              </button>
            </div>
            <div className="storage-metrics">
              <div><span>Folder used</span><strong>{formatBytes(driveFolderUsedBytes)}</strong></div>
              <div><span>Account used</span><strong>{formatBytes(driveQuota?.usageBytes || 0)}</strong></div>
              <div><span>Account free</span><strong>{driveQuota?.limitBytes ? formatBytes(Math.max(0, driveQuota.limitBytes - driveQuota.usageBytes)) : 'Unknown'}</strong></div>
              <div><span>Ready loose</span><strong>{readyFolderSongs.length.toLocaleString()}</strong></div>
              <div><span>Missing playlists</span><strong>{missingRequiredSongs.length.toLocaleString()}</strong></div>
              <div><span>Deleted blocked</span><strong>{deletedRequiredSongs.length.toLocaleString()}</strong></div>
              <div><span>Duplicates</span><strong>{duplicateSongs.length.toLocaleString()}</strong></div>
            </div>
            <div className="panel-actions">
              <button className="panel-action-btn" onClick={handleReconcileDriveIndex}>
                <RefreshCw size={16} />
                <span>Reconcile</span>
              </button>
              <button className="panel-action-btn" onClick={handleExportData}>
                <FileDown size={16} />
                <span>Export full data</span>
              </button>
              <button className="panel-action-btn" onClick={() => gemmaFileInputRef.current?.click()}>
                <FileDown size={16} />
                <span>Import EmbeddingGemma vectors</span>
              </button>
            </div>
            <GemmaServicePanel
              librarySongs={allSongs}
              onSynced={reloadGemmaVectors}
              status={gemmaServiceStatus}
              onStatusChange={setGemmaServiceStatus}
              onConfigChange={() => setGemmaConfigRevision(revision => revision + 1)}
            />
            {largestReadySongs.length > 0 && (
              <div className="storage-list">
                <h3>Largest Ready Songs</h3>
                {largestReadySongs.map(song => (
                  <button key={song.songKey} type="button" className="storage-list__row" onClick={() => setSongInfo(song)}>
                    <span>{song.track}<small>{song.artist}</small></span>
                    <em>{formatBytes(song.size)}</em>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {playlistPicker && (
        <div className="modal-backdrop" role="presentation" onClick={() => !playlistPicker.busy && setPlaylistPicker(null)}>
          <section ref={playlistDialogRef} className="playlist-picker" role="dialog" aria-modal="true" aria-label={playlistPicker.song ? 'Choose playlist' : 'Create playlist'} tabIndex={-1} onClick={event => event.stopPropagation()}>
            <div className="panel-header">
              <div>
                <span className="playlist-picker__eyebrow">Organize your library</span>
                <h2>{playlistPicker.song ? 'Add to playlist' : 'Create playlist'}</h2>
              </div>
              <button data-dialog-autofocus className="icon-btn" onClick={() => setPlaylistPicker(null)} aria-label="Close playlist picker" disabled={playlistPicker.busy}>
                <X size={18} />
              </button>
            </div>
            {playlistPicker.song && <><div className="playlist-picker__song">
              <AsyncArtworkImage song={playlistPicker.song} className="playlist-picker__song-art" fallbackSize={18} size={100} sizes="52px" />
              <div>
                <strong>{playlistPicker.song.track}</strong>
                <span>{playlistPicker.song.artist}</span>
              </div>
            </div>
            <div className="playlist-picker__toolbar">
              <input
                className="playlist-picker__search"
                type="search"
                placeholder="Find a playlist"
                value={playlistQuery}
                onChange={event => setPlaylistQuery(event.target.value)}
                disabled={playlistPicker.busy}
                aria-label="Find a playlist"
              />
              <span>{playlistPicker.selectedKeys.length} selected</span>
            </div>
            <div className="playlist-picker__bulk-actions">
              <button type="button" onClick={() => setPlaylistPicker(prev => prev ? { ...prev, selectedKeys: [...new Set([...prev.selectedKeys, ...pickerPlaylists.map(item => item.playlistKey)])] } : prev)} disabled={playlistPicker.busy || pickerPlaylists.length === 0}>Select visible</button>
              <button type="button" onClick={() => setPlaylistPicker(prev => prev ? { ...prev, selectedKeys: [] } : prev)} disabled={playlistPicker.busy || playlistPicker.selectedKeys.length === 0}>Clear</button>
            </div>
            <div className="playlist-picker__list">
              {pickerPlaylists.map(playlist => (
                <label key={playlist.playlistKey} className="playlist-picker__option">
                  <input
                    type="checkbox"
                    checked={playlistPicker.selectedKeys.includes(playlist.playlistKey)}
                    onChange={event => {
                      setPlaylistPicker(prev => {
                        if (!prev) return prev;
                        const selected = new Set(prev.selectedKeys);
                        if (event.target.checked) selected.add(playlist.playlistKey);
                        else selected.delete(playlist.playlistKey);
                        return { ...prev, selectedKeys: [...selected] };
                      });
                    }}
                  />
                  <span>{playlist.name}</span>
                </label>
              ))}
              {pickerPlaylists.length === 0 && <p className="playlist-picker__empty">No matching playlists. Create one below.</p>}
            </div>
            </>}
            <input
              maxLength={120}
              aria-label="New playlist name"
              className="playlist-picker__new"
              type="text"
              placeholder="Create a new playlist"
              value={playlistPicker.newPlaylistName}
              onChange={event => setPlaylistPicker(prev => prev ? { ...prev, newPlaylistName: event.target.value } : prev)}
              disabled={playlistPicker.busy}
            />
            <button className="btn-primary playlist-picker__save" onClick={handlePlaylistPickerConfirm} disabled={playlistPicker.busy}>
              {playlistPicker.busy ? 'Saving...' : `Save${playlistPicker.selectedKeys.length ? ` · ${playlistPicker.selectedKeys.length}` : ''}`}
            </button>
          </section>
        </div>
      )}

      {showQueue && (
        <Suspense fallback={<div className="queue-loading" role="status">Loading queue…</div>}>
          <QueuePanel player={player} jobBySongKey={jobBySongKey} onClose={() => setShowQueue(false)} onRetry={handlePrepare} addToast={addToast} />
        </Suspense>
      )}
      {songInfo && (songInfo.songKey ? (
        <SongInfoPanel
          key={songInfo.songKey}
          song={songInfo}
          listeningMemory={listeningMemoryView}
          onClose={() => setSongInfo(null)}
          onPlay={song => handlePlaySong(song, [song])}
          onPlayNext={song => { player.enqueueNext(song); addToast(`Playing "${song.track}" next`); }}
          onAddToQueue={song => { player.addToQueue(song); addToast(`Added "${song.track}" to queue`); }}
          onAddToPlaylist={openPlaylistPicker}
          onReview={song => { setReviewSong(allSongsByKey.get(song.songKey) || song); }}
          onDelete={handleDeleteReadySong}
          onMarkDuplicate={duplicateSongKeySet.has(songInfo.songKey) ? undefined : handleMarkDuplicate}
          onRestoreDuplicate={duplicateSongKeySet.has(songInfo.songKey) ? handleRestoreDuplicate : undefined}
          onInfo={setSongInfo}
          onToggleLike={handleToggleLike}
          isLiked={likedSongKeys.includes(songInfo.songKey)}
          onMoreLikeThis={setRecommendationTarget}
          onGoToArtist={song => goToMetadata('artist', song)}
          onGoToAlbum={song => goToMetadata('album', song)}
          onGoToGenre={song => goToMetadata('genre', song)}
          onSave={handleSaveSongMetadata}
          onPrepare={handlePrepare}
          isDownloading={downloadingKeys.has(songInfo.songKey)}
        />
      ) : <ConfirmDialog message="Choose a song to view its information." onConfirm={() => setSongInfo(null)} onClose={() => setSongInfo(null)} />)}
      {reviewSong && (
        <SongReviewPanel
          song={reviewSong}
          onClose={() => setReviewSong(null)}
          onApprove={handleApproveSongReview}
          onRetryStudio={handleRetryStudioReview}
          onUseYoutubeLink={handleYoutubeReplacement}
          onSelectCandidate={handleSelectReviewCandidate}
          onRejectCandidate={handleRejectReviewCandidate}
          onTrashRequest={handleTrashDownloadRequest}
          busy={reviewBusy}
        />
      )}
      <PlayerBar
        player={player}
        onPlay={song => handlePlaySong(song, [song])}
        onToggleLike={handleToggleLike}
        isLiked={likedSongKeys.includes(player.currentSongKey)}
        onGoToArtist={song => goToMetadata('artist', song)}
        onGoToAlbum={song => goToMetadata('album', song)}
        onGoToGenre={song => goToMetadata('genre', song)}
        onToggleQueue={() => setShowQueue(open => !open)}
        onOpenSongInfo={setSongInfo}
        onAddToPlaylist={openPlaylistPicker}
        onDelete={handleDeleteReadySong}
        onReview={song => setReviewSong(allSongsByKey.get(song.songKey) || song)}
        onPrepare={handlePrepare}
        onPlayNext={song => { player.enqueueNext(song); addToast(`Playing "${song.track}" next`); }}
        onAddToQueue={song => { player.addToQueue(song); addToast(`Added "${song.track}" to queue`); }}
        onOpenEqualizer={() => setIsEqOpen(true)}
        onMoreLikeThis={song => setRecommendationTarget(song)}
        onSearchLibrary={query => {
          setView(VIEWS.LIBRARY);

          setSearchQuery(query);
        }}
      />
      {route.panel === 'confirm' && confirmation && <ConfirmDialog message={confirmation.message} onClose={() => settleConfirmation(false)} onConfirm={() => settleConfirmation(true)} />}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />

      {isEqOpen && (
        <Suspense fallback={null}>
          <EqualizerModal
            isOpen
            onClose={() => setIsEqOpen(false)}
            eqPreset={player.eqPreset}
            eqGains={player.eqGains}
            eqEnabled={player.eqEnabled}
            onSetEnabled={player.setEqEnabled}
            onSetGains={player.setEqGains}
            onSetPreset={player.setEqPreset}
            onSetGain={player.setBandGain}
          />
        </Suspense>
      )}

      {recommendationTarget && (
        <Suspense fallback={null}>
          <RecommendationsModal
            isOpen
            onClose={() => setRecommendationTarget(null)}
            targetSong={recommendationTarget}
            librarySongs={allSongs}
            onRecommendationShown={handleRecommendationShown}
            onPlaySong={song => handlePlaySong(song, [song], { sourceType: 'mix', sourceId: getSongKey(recommendationTarget) })}
            onAddToQueue={song => { player.addToQueue(song); addToast(`Added "${song.track}" to queue`); }}
          />
        </Suspense>
      )}

      {isTasteProfileOpen && (
        <Suspense fallback={null}>
          <TasteProfileModal
            isOpen
            onClose={() => setIsTasteProfileOpen(false)}
            librarySummary={librarySummary}
            listeningMemory={listeningMemoryView}
            songs={allSongs}
            likedSongKeys={likedSongKeys}
            onPlayMix={mixSongs => {
              if (!mixSongs.length) return;
              setIsTasteProfileOpen(false);
              handlePlaySong(mixSongs[0], mixSongs, { sourceType: 'mix', sourceId: 'taste-profile' });
            }}
          />
        </Suspense>
      )}

      {playlistToDelete && (
        <DeletePlaylistModal
          isOpen={Boolean(playlistToDelete)}
          playlist={playlistToDelete}
          onClose={() => { if (!isDeletingPlaylist) setPlaylistToDelete(null); }}
          onConfirm={handleDeletePlaylist}
          isDeleting={isDeletingPlaylist}
        />
      )}

      <nav className="mobile-nav" aria-label="Mobile navigation">
        {mobilePrimaryNavItems.map(item => (
          <button
            key={item.id}
            className={`mobile-nav__btn ${view === item.id ? 'mobile-nav__btn--active' : ''}`}
            onClick={() => { setView(item.id);  setSearchQuery(''); setIsMobileMoreOpen(false); }}
            aria-current={view === item.id ? 'page' : undefined}
          >
            <item.icon size={22} />
            {item.mobileLabel}
          </button>
        ))}
        <div ref={mobileMoreRef} className="mobile-nav__more">
          <button
            type="button"
            className={`mobile-nav__btn ${mobileMoreActive ? 'mobile-nav__btn--active' : ''}`}
            onClick={() => setIsMobileMoreOpen(open => !open)}
            aria-expanded={isMobileMoreOpen}
            aria-controls="mobile-more-menu"
            aria-label="More navigation options"
          >
            <MoreHorizontal size={22} />
            More
          </button>
          {isMobileMoreOpen && (
            <div id="mobile-more-menu" className="mobile-nav__more-menu" role="menu" aria-label="More navigation options">
              <button type="button" role="menuitem" onClick={() => { openPlaylistPicker(null); setIsMobileMoreOpen(false); }}><Plus size={18} />Create playlist</button>
              <button type="button" role="menuitem" onClick={() => { setView(VIEWS.DUPLICATES);  setSearchQuery(''); setIsMobileMoreOpen(false); }}>
                <Copy size={18} />
                Duplicates{duplicateSongs.length ? ` (${duplicateSongs.length})` : ''}
              </button>
              <button type="button" role="menuitem" onClick={() => { setIsTasteProfileOpen(true); setIsMobileMoreOpen(false); }}>
                <Compass size={18} />
                Taste profile
              </button>
              <button type="button" role="menuitem" onClick={() => { setIsEqOpen(true); setIsMobileMoreOpen(false); }}>
                <Sliders size={18} />
                Equalizer
              </button>
              <button type="button" role="menuitem" onClick={() => { setIsMobileMoreOpen(false); fileInputRef.current?.click(); }} disabled={isImporting}><FolderOpen size={18} />Import music</button>
              <button type="button" role="menuitem" onClick={() => { setShowStoragePanel(true); setIsMobileMoreOpen(false); }}><BarChart3 size={18} />Storage</button>
              {visiblePlaylists.map(playlist => <button type="button" role="menuitem" key={playlist.playlistKey} onClick={() => { setSelectedPlaylistKey(playlist.playlistKey); setIsMobileMoreOpen(false); }}>{playlist.name}</button>)}
              <div className="mobile-more-theme-row">
                <span>Theme</span>
                <ThemeToggle theme={theme} onToggle={toggleTheme} />
              </div>
            </div>
          )}
        </div>
      </nav>
    </div>
  );
}

export default App;
