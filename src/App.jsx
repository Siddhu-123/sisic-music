import React, { Suspense, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, useDeferredValue, startTransition } from 'react';
import { ChevronRight, CloudUpload, Compass, Copy, Download, FileDown, FileUp, FolderPlus, HardDrive, Home, Library, ListMusic, LogOut, Menu, Music2, Orbit, Play, Plus, RefreshCw, Search, Sliders, Trash2, UserRound, X } from 'lucide-react';
import {
  db,
  addSongToPlaylist,
  addSongsToPlaylist,
  createPlaylist,
  deletePlaylist,
  clearSongPlayable,
  enqueueSyncOutbox,
  claimSyncOutbox,
  useLibrarySnapshot,
  getPlaylistSnapshotForDrive,
  markSongPlayable,
  removeSongFromPlaylist,
  removeSongsFromPlaylist,
  resetLocalDatabase,
  recordPlaybackEvent,
  syncDownloadJobsToDb,
  touchSongPlayed,
  syncPlaylistIndexToDb,
  updateSongPipelineStatus,
  updateSongMetadataInDb,
  updateSyncOutbox,
  upsertSongToDb,
} from './db.js';
import { driveService } from './services/GoogleDriveService.js';
import { isUserDataApiAvailable } from './services/userDataApi.js';
import { loadMyPlaybackEvents, migrateLegacyDriveHistoryOnce, writePlaybackEvents } from './services/playbackHistory.js';
import { bringInMyPlaylists, migrateLegacyPlaylistsOnce, saveMyPlaylists } from './services/playlistStore.js';
import { isRealListen, isVerificationFresh, rememberVerification } from './services/playbackSource.js';
import { createCountedPlaybackSet, createPlaybackLogSyncer, dropShadowedSynthetic } from './services/playbackLogSync.js';
import { expandPlaybackSummaries } from './services/playbackRetention.js';
import { useAudioPlayer } from './hooks/useAudioPlayer.js';
import { useAuth, DRIVE_FOLDER_ID } from './hooks/useAuth.js';
import { seedTestLibraryIfEmpty } from './services/testLibrarySeed.js';
import { displayTrackTitle } from './services/titleClean.js';
import { AsyncArtworkImage, DownloadStatusPanel, ImportStatusPanel, MacWorkerTasksPanel, PlayerBar, SongCard, SongInfoPanel, SongReviewPanel, LoginScreen, SyncBanner } from './components/Components.jsx';
import { PlaylistTile } from './components/PlaylistTile.jsx';
import { groupAlbums, groupArtists, songMatchesFilter, albumFilterLabel } from './services/libraryGroups.js';
import { VirtualSongGrid } from './components/VirtualSongGrid.jsx';
import { ThemeToggle } from './components/ThemeToggle.jsx';
import { SisicMark } from './components/SisicMark.jsx';
import { StudioTopBar, TasteDeckHud } from './components/TasteDeckHud.jsx';
import { getSoundMatchDisplay } from './components/studioDisplay.js';
import { CompactShelf, PhoneSheet } from './components/PhoneLayout.jsx';
import { SongMenu } from './components/SongMenu.jsx';
import { SongMenuContext } from './hooks/useSongMenu.js';
import { hydrateFromDevCache } from './services/devCacheHydration.js';
import { ToastContainer } from './components/Toast.jsx';
import { AsyncBoundary } from './components/AsyncBoundary.jsx';
import { lazyWithRetry } from './utils/lazyWithRetry.js';
import { useToast, TOAST_DURATIONS } from './hooks/useToast.js';
import { useDialogFocus } from './hooks/useDialogFocus.js';
import { asSongRecord, getSongKey, normalizeText } from './songIdentity.js';
import { collectAudioFiles, importAudioFiles } from './services/importService.js';
import { enrichPlaybackEvent } from './services/contextualRecommendationService.js';
import { computeUpNextRecommendationsAsync } from './services/recsWorkerClient.js';
import {
  applyPersonalRankerState,
  loadExternalHistoryPack,
  loadPersonalRankerState,
  refreshPersonalRanker,
  resolvePersonalRankerCollab,
  saveExternalHistoryPack,
} from './services/personalRanker.js';
import { importExternalListeningFile, mergeExternalHistoryPack } from './services/externalHistoryImporter.js';
import {
  buildPlaylistVisibleSongs,
  getPlaylistPickerState,
  mergeExternalAndNativeEvents,
  mergeLikedSongKeys,
  resolveLibrarySearchSongs,
  resolveSongPlaylistKeys,
  selectCanonicalDriveSongs,
  substringMatchSongs,
} from './services/libraryViewModel.js';
import {
  computeLibraryStats,
  computeListenedSeconds,
  dedupeDuplicateSongs,
  dedupeReadySongs,
  resolveActiveAudioSpace,
} from './services/libraryStats.js';
import { parseFiniteNumber } from './services/matchCalibration.js';
import { EMBEDDING_DIMENSIONS } from './services/tasteEmbeddingService.js';
import {
  GEMMA2_DIMENSIONS,
  GEMMA2_MODEL,
  RECS_V3_DIMENSIONS,
  RECS_V3_MODEL,
  RECS_V4_DIMENSIONS,
  RECS_V4_MODEL,
  canonicalGemmaModel,
  importGemmaVectors,
  loadPreferredSongVectors,
  syncFusionVectorsFromDrive,
  syncGemmaVectorsFromService,
} from './services/gemmaVectors.js';
import { getGemmaServiceConfig } from './services/gemmaServiceConfig.js';
import { loadCachedLyricsPack, syncLyricsPackFromDrive } from './services/syncedLyrics.js';
import { readYouTubeLink, requestFacts } from './services/discover.js';
import { YouTubeDock } from './components/YouTubeDock.jsx';
import { YOUTUBE_SONG } from './components/componentUtils.jsx';
import { askAssistant, runAction, soundPack } from './services/assistant.js';
import { loadCachedCovers, syncCoversFromDrive } from './services/covers.js';
import { newSongsPack } from './services/drivePack.js';
import { loadCachedStyles, syncStylesFromDrive, useStyles, withStyles } from './services/songStyles.js';
import { loadCachedBestParts, syncBestPartsFromDrive } from './services/bestPart.js';
import { useAdaptiveDjMode } from './hooks/useAdaptiveDjMode.js';
import { REAL_LISTEN_FRACTION, REAL_LISTEN_SECONDS, blockedForAppPick, buildListeningMemory } from './services/listeningMemory.js';
import { getActiveRadio } from './services/infiniteRadio.js';
import {
  formatDurationSeconds,
  getKnownDurationSeconds,
  MAX_DOWNLOAD_DURATION_SECONDS,
} from './services/downloadPolicy.js';
import { formatStorageError, STORAGE_QUOTA_EVENT } from './services/storageQuota.js';
import {
  flushOfflineOutbox,
  getOfflineStorageSummary,
  isOffline,
  setActiveOfflineSong,
  subscribeOffline,
  formatOfflineBytes,
} from './services/offlineService.js';
import { broadcastTabMessage, subscribeStorageKey, subscribeTabMessages } from './services/tabSync.js';
import { useSteadySongs } from './hooks/useSteadySongs.js';
import { useScrollPlace } from './hooks/useScrollPlace.js';
import { useHashRoute, metadataPath } from './hooks/useHashRoute.js';
import { ConfirmDialog } from './components/ConfirmDialog.jsx';
import './theme.css';
import './shell.css';
import './pages.css';
import './panels.css';
import './player.css';

const ExploreView = lazyWithRetry(() => import('./components/ExploreView.jsx'), 'ExploreView');
const DeletePlaylistModal = lazyWithRetry(() => import('./components/DeletePlaylistModal.jsx'), 'DeletePlaylistModal');
const GemmaServicePanel = lazyWithRetry(() => import('./components/GemmaServicePanel.jsx'), 'GemmaServicePanel');
const QueuePanel = lazyWithRetry(() => import('./components/QueuePanel.jsx'), 'QueuePanel');
const YouTubeResults = lazyWithRetry(() => import('./components/DiscoverShelves.jsx'), 'YouTubeResults');
const AskPanel = lazyWithRetry(() => import('./components/AskPanel.jsx'), 'AskPanel');
const ConstellationView = lazyWithRetry(() => import('./components/views/ConstellationView.jsx'), 'ConstellationView');
const EqualizerModal = lazyWithRetry(() => import('./components/EqualizerModal.jsx'), 'EqualizerModal');
const RecommendationsModal = lazyWithRetry(() => import('./components/RecommendationsModal.jsx'), 'RecommendationsModal');
const loadTasteProfile = () => import('./components/TasteProfileModal.jsx');
const TasteProfileModal = lazyWithRetry(loadTasteProfile, 'TasteProfileModal');

const VIEWS = { HOME: 'home', EXPLORE: 'explore', LIBRARY: 'library', DUPLICATES: 'duplicates', DELETED: 'deleted', DOWNLOADS: 'downloads', CONSTELLATION: 'constellation' };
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
    `${message}\n\nCancel drops this request.`,
    { title: 'Download it anyway?', action: 'Download' },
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

function timestampValue(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number(value) || 0;
}

function isPlayable(song) {
  return Boolean(song?.driveFileId);
}

function mergePlaybackEvents(playbackEvents = [], drivePlaybackEvents = [], syncOutbox = [], playbackSummaries = {}, expandedSummaries = null) {
  const queuedEvents = syncOutbox
    .filter(item => item.entityType === 'playback-event' && item.payload?.id)
    .map(item => item.payload);
  const summaryEvents = expandedSummaries || expandPlaybackSummaries(playbackSummaries);
  const eventsById = new Map();
  let anonIndex = 0;
  for (const event of [...drivePlaybackEvents, ...summaryEvents, ...playbackEvents, ...queuedEvents]) {
    if (!event) continue;
    const key = event.synthetic && event.sourceEventId
      ? `source:${event.sourceEventId}`
      : (event.id || event.eventId || `anon:${anonIndex++}`);
    eventsById.set(key, event);
  }
  return dropShadowedSynthetic([...eventsById.values()]).sort((a, b) => {
    const left = String(a.createdAt || '');
    const right = String(b.createdAt || '');
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

function buildAnalyticsExport({ songs = [], playlists = [], downloadJobs = [], importJobs = [], embeddingJobs = [], playbackEvents = [], drivePlaybackEvents = [], syncOutbox = [], playbackSummaries = {}, externalEvents = [] }) {
  const nativeEvents = mergePlaybackEvents(playbackEvents, drivePlaybackEvents, syncOutbox, playbackSummaries);
  const events = externalEvents?.length ? mergeExternalAndNativeEvents(externalEvents, nativeEvents) : nativeEvents;
  const starts = events.filter(event => ['playback-start', 'playback-resume'].includes(event.eventType));
  const songByKey = new Map(songs.map(song => [song.songKey, song]));
  const { totalSeconds: listenedSeconds, byArtist: artistListeningSeconds } = computeListenedSeconds(events, songByKey);
  const countBy = (items, key) => items.reduce((counts, item) => {
    const value = String(item[key] || 'Unknown').trim() || 'Unknown';
    counts[value] = (counts[value] || 0) + 1;
    return counts;
  }, {});
  const artistListening = {};
  const startsBySong = {};
  for (const event of starts) {
    const artist = event.artist || songByKey.get(event.songKey)?.artist || 'Unknown';
    artistListening[artist] = (artistListening[artist] || 0) + 1;
    startsBySong[event.songKey] = (startsBySong[event.songKey] || 0) + 1;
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
      totalArtists: new Set(
        songs
          .map(song => String(song.artist || '').trim().toLowerCase())
          .filter(artist => artist && artist !== 'unknown' && artist !== 'unknown artist'),
      ).size,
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
  // A question asked from this panel stands above it and must not take away what is typed in it.
  const top = route.panel === 'confirm' ? route.panels.at(-2) : route.panel;
  return [top === name ? (matches ? selection : fallback) : null, setValue];
}

function App() {
  const { isAuthenticated, hasAuthorizedSession, isTestSession, signedOutExplicitly, isAuthorizing, isSyncing, syncStatus, error: authError, login, logout, syncLibrary, setupStatus } = useAuth();


  useEffect(() => {
    if (!import.meta.env.DEV || !isTestSession) return;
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
    return 'dark';
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0e1713' : '#e9efe6');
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
  const mainScroll = useScrollPlace(route.path, searchQuery);
  const setSearchQuery = useCallback(value => updateParams({ q: value }), [updateParams]);
  const [playlistFilterQuery, setPlaylistFilterQuery] = useState('');
  const [duplicatesFilterQuery, setDuplicatesFilterQuery] = useState('');
  const [deletedFilterQuery, setDeletedFilterQuery] = useState('');
  // "Find in this list" belongs to one list: going to another starts it empty.
  const listKey = `${selectedPlaylistKey || ''}|${route.filter?.type || ''}|${route.filter?.name || ''}`;
  const [filteredListKey, setFilteredListKey] = useState(listKey);
  if (filteredListKey !== listKey) { setFilteredListKey(listKey); setPlaylistFilterQuery(''); }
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
  const confirmAction = useCallback((message, options) => new Promise(resolve => {
    confirmationRef.current?.(false);
    confirmationRef.current = resolve;
    setConfirmation({ message, ...options });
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
  const [rawReviewSong, setReviewSong] = usePanelValue('review', routing);
  const [recommendationTarget, setRecommendationTarget] = usePanelValue('similar', routing);
  const [playlistToDelete, setPlaylistToDelete] = usePanelValue('delete-playlist', routing);
  const [deletePlaylistError, setDeletePlaylistError] = useState('');
  const goToMetadata = useCallback((type, song) => navigate(metadataPath(type, song)), [navigate]);
  const openReadySong = useCallback(song => navigate('/ready', { params: new URLSearchParams({ panel: 'info', 'info-songKey': song.songKey, 'info-track': song.track || '', 'info-artist': song.artist || '' }) }), [navigate]);
  const [downloadingKeys, setDownloadingKeys] = useState(new Set());
  const [stream, setStream] = useState(null); // { songs, index }: YouTube songs playing in YouTube's own player
  const [streamSaving, setStreamSaving] = useState(new Set());
  const [draggedSong, setDraggedSong] = useState(null);
  const [actionError, setActionError] = useState('');
  const wasSyncingRef = useRef(false);
  useEffect(() => {
    if (wasSyncingRef.current && !isSyncing && !authError && syncStatus && syncStatus !== 'Sync failed.') {
      setActionError('');
    }
    wasSyncingRef.current = isSyncing;
  }, [authError, isSyncing, syncStatus]);
  const handleSyncLibrary = useCallback(async () => {
    setActionError('');
    const result = await syncLibrary();
    if (result) setActionError('');
    return result;
  }, [syncLibrary]);
  const [catalogue, setCatalogue] = useState([]);
  const [catalogueLoading, setCatalogueLoading] = useState(false);
  const [rawDriveIndexSongs, setDriveIndexSongs] = useState([]);
  useEffect(() => scheduleIdleWork(() => { loadTasteProfile().catch(() => {}); }, 2500), []);
  const [driveIndexesLoaded, setDriveIndexesLoaded] = useState(false);
  const [driveIndexError, setDriveIndexError] = useState('');
  const [driveJobError, setDriveJobError] = useState('');
  const driveLoadError = driveIndexError || driveJobError;
  const [driveRetry, setDriveRetry] = useState(0);
  const vectorSyncRef = useRef(null);
  const [driveDeletedSongs, setDriveDeletedSongs] = useState([]);
  const [driveDuplicateSongs, setDriveDuplicateSongs] = useState([]);
  const [drivePlaybackEvents, setDrivePlaybackEvents] = useState([]);
  // One serialized, batched writer for sisic-playback-log.json (never two overlapping writes).
  const [playbackLogSyncer] = useState(() => createPlaybackLogSyncer({
      lockName: 'sisic:playback-log-sync',
      write: events => writePlaybackEvents({ driveService, folderId: DRIVE_FOLDER_ID, events }),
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
  const [personalRankerState, setPersonalRankerState] = useState(null);
  const [externalHistoryPack, setExternalHistoryPack] = useState(null);
  const [gemmaServiceStatus, setGemmaServiceStatus] = useState(null);
  const [gemmaConfigRevision, setGemmaConfigRevision] = useState(0);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [isMobileMoreOpen, setIsMobileMoreOpen] = useState(false);
  const [syncRetryTick, setSyncRetryTick] = useState(0);
  const [hasPendingJobs, setHasPendingJobs] = useState(false);
  const [offlineStorageSummary, setOfflineStorageSummary] = useState(null);
  const outboxFlushInFlightRef = useRef(false);
  const appActiveRef = useRef(true);
  useEffect(() => {
    appActiveRef.current = true;
    return () => { appActiveRef.current = false; };
  }, []);
  useEffect(() => {
    setActiveOfflineSong(player.currentSong);
  }, [player.currentSong]);
  useEffect(() => {
    if (!showStoragePanel) return undefined;
    let active = true;
    const refresh = () => {
      getOfflineStorageSummary().then(summary => {
        if (active) setOfflineStorageSummary(summary);
      }).catch(() => {});
    };
    refresh();
    const unsubscribe = subscribeOffline(refresh);
    return () => { active = false; unsubscribe(); };
  }, [showStoragePanel]);
  const catalogueLoadStartedRef = useRef(false);
  const fileInputRef = useRef(null);
  const gemmaFileInputRef = useRef(null);
  const autoGemmaSyncFailureToastRef = useRef(false);
  const storageDialogRef = useDialogFocus(showStoragePanel, () => setShowStoragePanel(false));
  const playlistDialogRef = useDialogFocus(Boolean(playlistPicker), () => setPlaylistPicker(null), { canClose: !playlistPicker?.busy });

  const closeMobileMore = () => setIsMobileMoreOpen(false);

  const songClickRequestRef = useRef(0);
  const countedPlaybackRef = useRef(null);
  if (!countedPlaybackRef.current) {
    // Song keys already counted in this playback session; survives reloads (song keys only).
    countedPlaybackRef.current = createCountedPlaybackSet({ getSessionId: () => player.getPlaybackSnapshot().sessionId });
  }
  const lastListenInstanceRef = useRef({ songKey: '', id: -1 });
  const eventWritesRef = useRef(new Set());
  const pendingEventsRef = useRef(new Map());
  const enrichedEventsRef = useRef(new Map());
  const [eventRetry, setEventRetry] = useState(0);
  const playbackSessionRef = useRef({ id: '', lastTimestamp: 0, sequence: 0 });
  const processedPlaybackEventIdsRef = useRef(new Set());
  const autoQueuedSongKeysRef = useRef(new Set());
  const { currentSongKey, isPlaying, playbackEventQueue, configurePlayback } = player;

  useEffect(() => {
    const needsCatalogueForSearch = view === VIEWS.LIBRARY && !selectedPlaylistKey && Boolean(searchQuery.trim());
    if ((![VIEWS.EXPLORE, VIEWS.DOWNLOADS].includes(view) && !needsCatalogueForSearch) || catalogue.length || catalogueLoadStartedRef.current) return undefined;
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
        startTransition(() => setCatalogue([...bySongKey.values()]));
      } catch (error) {
        if (!cancelled) console.error('Failed to load search catalogue:', error);
      } finally {
        if (!cancelled) setCatalogueLoading(false);
      }
    };
    const cancel = scheduleIdleWork(loadCatalogue, (view === VIEWS.EXPLORE || needsCatalogueForSearch) ? 80 : 1200);
    return () => {
      cancelled = true;
      cancel();
      if (!catalogue.length) catalogueLoadStartedRef.current = false;
    };
  }, [catalogue.length, searchQuery, selectedPlaylistKey, view]);


  const libraryData = useLibrarySnapshot();
  const safeLibraryData = libraryData || EMPTY_LIBRARY;
  const styles = useStyles();
  const allSongs = useMemo(() => withStyles(safeLibraryData.songs, styles), [safeLibraryData.songs, styles]);
  const driveIndexSongs = useMemo(() => withStyles(rawDriveIndexSongs, styles), [rawDriveIndexSongs, styles]);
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
    const { rows } = await loadPreferredSongVectors();
    setGemmaVectors(new Map(rows.map(row => [row.songKey, row])));
  }, []);

  const isUiPreview = import.meta.env.DEV && typeof window !== 'undefined' && window.location.search.includes('ui-preview');

  useEffect(() => {
    reloadGemmaVectors().catch(error => console.error('Failed to load EmbeddingGemma vectors:', error));
    return subscribeTabMessages(msg => {
      if (msg.type === 'library-updated') {
        reloadGemmaVectors().catch(() => {});
      }
    });
  }, [reloadGemmaVectors]);

  useEffect(() => {
    if (!import.meta.env.DEV) return undefined;
    const previewRequested = typeof window !== 'undefined' && window.location.search.includes('ui-preview');
    if (!previewRequested && !isAuthenticated && !hasAuthorizedSession) return undefined;
    let cancelled = false;
    hydrateFromDevCache().then(result => {
      if (cancelled || !result) return;
      if (result.driveIndexSongs?.length) {
        setDriveIndexSongs(prev => selectCanonicalDriveSongs(prev, result.driveIndexSongs, { isDev: import.meta.env.DEV }));
      }
      if (result.drivePlaybackEvents?.length) {
        setDrivePlaybackEvents(prev => (prev.length > 0 ? prev : result.drivePlaybackEvents));
      }
      if (result.hydrated || result.vectorCount > 0) {
        reloadGemmaVectors().catch(err => console.error('Failed to reload hydrated vectors:', err));
      }
      if (result.externalHistoryHydrated) {
        loadExternalHistoryPack().then(pack => {
          if (pack) setExternalHistoryPack(pack);
        }).catch(() => {});
      }
    });
    return () => { cancelled = true; };
  }, [hasAuthorizedSession, isAuthenticated, reloadGemmaVectors]);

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
      setActionError('');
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
    if (event.dataTransfer?.types?.includes(YOUTUBE_SONG)) return;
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
    if (!isAuthenticated || !isOnline) return undefined;
    const retryTimes = syncOutbox
      .filter(item => (item.status === 'queued' && item.nextAttemptAt) || item.status === 'processing')
      .map(item => item.status === 'processing' ? Number(item.leaseUntil) || Date.now() : Date.parse(item.nextAttemptAt))
      .filter(Number.isFinite);
    if (!retryTimes.length) return undefined;
    const delay = Math.max(1000, Math.min(...retryTimes) - Date.now());
    const timer = window.setTimeout(() => setSyncRetryTick(value => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [isAuthenticated, isOnline, syncOutbox]);

  const onlineRetryIds = useRef(new Set());
  useEffect(() => {
    const retryOnOnline = () => {
      for (const item of syncOutbox) {
        if (item.status === 'queued') onlineRetryIds.current.add(item.opId);
      }
      setSyncRetryTick(value => value + 1);
    };
    window.addEventListener('online', retryOnOnline);
    return () => window.removeEventListener('online', retryOnOnline);
  }, [syncOutbox]);

  useEffect(() => {
    if (!isOnline || !isAuthenticated || !DRIVE_FOLDER_ID || !driveService.isAuthenticated) return undefined;
    if (outboxFlushInFlightRef.current) return undefined;
    const hasReady = syncOutbox.some(item => (item.status === 'queued' && (isSyncRetryReady(item) || onlineRetryIds.current.has(item.opId)))
      || (item.status === 'processing' && !(Number(item.leaseUntil) > Date.now())));
    if (!hasReady) return undefined;

    outboxFlushInFlightRef.current = true;
    flushOfflineOutbox({
      syncOutbox,
      isOnline,
      isAuthenticated,
      driveAuthenticated: driveService.isAuthenticated,
      driveFolderId: DRIVE_FOLDER_ID,
      onlineRetryIds: onlineRetryIds.current,
      isSyncRetryReady,
      syncRetryDelayMs,
      claimSyncOutbox,
      updateSyncOutbox,
      updateSongPipelineStatus,
      playbackLogSyncer,
      driveService,
      getPlaylistSnapshotForDrive,
      excludePlaylistKeys: [LISTENING_HISTORY_KEY],
      errorMessage,
      isCancelled: () => !appActiveRef.current,
    }).then(result => {
      if (appActiveRef.current && result.flushed > 0 && !result.stoppedEarly) {
        setSyncRetryTick(value => value + 1);
      }
    }).catch(err => {
      console.warn('Outbox flush failed:', err);
    }).finally(() => {
      outboxFlushInFlightRef.current = false;
    });
    return undefined;
  }, [isAuthenticated, isOnline, syncOutbox, syncRetryTick, playbackLogSyncer]);

  const jobBySongKey = useMemo(() => {
    const map = new Map();
    for (const job of safeLibraryData.downloadJobs || []) {
      const previous = map.get(job.songKey);
      if (!previous || String(job.updatedAt || '') > String(previous.updatedAt || '')) map.set(job.songKey, job);
    }
    return map;
  }, [safeLibraryData.downloadJobs]);
  // Changes only when another download is done, not with every progress step.
  const finishedJobKeys = useMemo(() => [...jobBySongKey.values()].filter(job => job.status === 'done').map(job => `${job.songKey} ${job.uploadedFileId}`).join('\n'), [jobBySongKey]);
  const finishedJobs = useMemo(() => new Map([...jobBySongKey].filter(([, job]) => job.status === 'done')), [finishedJobKeys]); // eslint-disable-line react-hooks/exhaustive-deps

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

  const duplicateSongKeySet = useMemo(() => (
    new Set(driveDuplicateSongs.map(song => song.songKey).filter(Boolean))
  ), [driveDuplicateSongs]);

  const deletedSongKeySet = useMemo(() => {
    return new Set(driveDeletedSongs.map(song => song.songKey).filter(Boolean));
  }, [driveDeletedSongs]);

  const metadataSongs = useMemo(() => withStyles(safeLibraryData.metadataSongs, styles) || allSongs, [allSongs, safeLibraryData.metadataSongs, styles]);

  const exploreLibrarySongs = useSteadySongs(useMemo(() => {
    return [...allSongsByKey.values()]
      .filter(song => song?.songKey)
      .filter(song => !deletedSongKeySet.has(song.songKey) && !duplicateSongKeySet.has(song.songKey) && !song.isDeleted && !song.isDuplicate);
  }, [allSongsByKey, deletedSongKeySet, duplicateSongKeySet]));
  const exploreLibrarySongsRef = useRef(exploreLibrarySongs);
  exploreLibrarySongsRef.current = exploreLibrarySongs;

  // Keep driveSongKeySet and driveReadySongs derived from the same authoritative source
  // so Ready, Playlist coverage, and downloads stay consistent offline or before Drive sync.
  const effectiveDriveSongs = useMemo(() => {
    const dbReady = allSongs.filter(song => song?.songKey && song.driveFileId && !deletedSongKeySet.has(song.songKey));
    if (import.meta.env.DEV && dbReady.length > driveIndexSongs.length) {
      return dbReady;
    }
    if (driveIndexSongs.length > 0) return driveIndexSongs;
    return dbReady;
  }, [allSongs, deletedSongKeySet, driveIndexSongs]);

  const driveSongKeySet = useMemo(() => {
    return new Set(effectiveDriveSongs.filter(song => song.driveFileId).map(song => song.songKey).filter(Boolean));
  }, [effectiveDriveSongs]);

  const driveReadySongs = useSteadySongs(useMemo(() => (
    dedupeReadySongs(effectiveDriveSongs, {
      allSongsByKey,
      jobBySongKey,
      deletedSongKeys: deletedSongKeySet,
      duplicateSongKeys: duplicateSongKeySet,
      mergeJob,
      normalizeSong: asSongRecord,
      collator: TRACK_COLLATOR,
    })
  ), [allSongsByKey, deletedSongKeySet, duplicateSongKeySet, effectiveDriveSongs, jobBySongKey]));

  const readySongKeySet = useMemo(() => (
    new Set(driveReadySongs.map(song => song.songKey).filter(Boolean))
  ), [driveReadySongs]);

  const availableSongs = driveReadySongs;

  const duplicateSongs = useSteadySongs(useMemo(() => {
    return dedupeDuplicateSongs(driveDuplicateSongs, { deletedSongKeys: deletedSongKeySet })
      .map(entry => mergeJob(allSongsByKey.get(entry.songKey) || asSongRecord(entry), jobBySongKey))
      .map(song => ({ ...song, isDuplicate: true }))
      .sort((a, b) => TRACK_COLLATOR.compare(a.track || '', b.track || ''));
  }, [allSongsByKey, deletedSongKeySet, driveDuplicateSongs, jobBySongKey]));

  // The last one deleted comes first. Its file is gone, whatever an older copy of the song says.
  const deletedSongs = useSteadySongs(useMemo(() => (
    [...new Map(driveDeletedSongs.filter(entry => entry.songKey).map(entry => [entry.songKey, entry])).values()]
      .sort((a, b) => String(b.deletedAt || '').localeCompare(String(a.deletedAt || '')))
      .map(entry => ({ ...mergeJob(allSongsByKey.get(entry.songKey) || asSongRecord(entry), jobBySongKey), driveFileId: null, isDeleted: true }))
  ), [allSongsByKey, driveDeletedSongs, jobBySongKey]));

  const removableDuplicateSongs = useMemo(() => (
    duplicateSongs.filter(song => song.driveFileId)
  ), [duplicateSongs]);

  const activeAudioSpace = useMemo(() => resolveActiveAudioSpace(gemmaVectors,
    dedupeReadySongs(driveReadySongs, { deletedSongKeys: deletedSongKeySet, duplicateSongKeys: duplicateSongKeySet }),
  ), [gemmaVectors, driveReadySongs, deletedSongKeySet, duplicateSongKeySet]);
  const activeVectorDimensions = activeAudioSpace?.dimensions || EMBEDDING_DIMENSIONS;
  const activeVectorModel = activeAudioSpace?.model || ''; 

  const libraryStats = useMemo(() => (
    computeLibraryStats({
      librarySongs: exploreLibrarySongs,
      readySongs: driveReadySongs,
      duplicateSongs,
      gemmaVectors,
      deletedSongKeys: deletedSongKeySet,
      duplicateSongKeys: duplicateSongKeySet,
    })
  ), [deletedSongKeySet, driveReadySongs, duplicateSongKeySet, duplicateSongs, exploreLibrarySongs, gemmaVectors]);

  const rawVisiblePlaylists = useMemo(() => {
    return playlists.filter(playlist => playlist.playlistKey !== LISTENING_HISTORY_KEY);
  }, [playlists]);

  const playlistVisibleSongs = useMemo(() => (
    buildPlaylistVisibleSongs({
      songs: exploreLibrarySongs,
      playlists: rawVisiblePlaylists,
      deletedSongKeys: deletedSongKeySet,
      duplicateSongKeys: duplicateSongKeySet,
      collator: TRACK_COLLATOR,
    })
  ), [deletedSongKeySet, duplicateSongKeySet, exploreLibrarySongs, rawVisiblePlaylists]);

  const visiblePlaylists = useMemo(() => (
    rawVisiblePlaylists.map(playlist => ({
      ...playlist,
      count: (playlistVisibleSongs.get(playlist.playlistKey) || EMPTY_SONGS).length,
    }))
  ), [playlistVisibleSongs, rawVisiblePlaylists]);

  const visiblePlaylistKeySet = useMemo(() => {
    return new Set(visiblePlaylists.map(playlist => playlist.playlistKey));
  }, [visiblePlaylists]);

  const likedPlaylist = useMemo(() => visiblePlaylists.find(playlist => normalizeText(playlist.name) === 'liked songs'), [visiblePlaylists]);

  const playlistPreviewSongs = useMemo(() => {
    const map = new Map();
    for (const [key, list] of playlistVisibleSongs.entries()) {
      map.set(key, list.slice(0, 4));
    }
    return map;
  }, [playlistVisibleSongs]);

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
    return [...exploreLibrarySongs]
      .filter(song => (song.playCount || 0) > 0)
      .sort((a, b) => (b.playCount || 0) - (a.playCount || 0))
      .slice(0, 8);
  }, [exploreLibrarySongs]);

  const catalogueByKey = useMemo(() => new Map(catalogue.map(song => [song.songKey, song])), [catalogue]);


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
      .filter(song => !readySongKeySet.has(song.songKey))
      .filter(song => !deletedSongKeySet.has(song.songKey));
  }, [allSongs, deletedSongKeySet, readySongKeySet, visiblePlaylistKeySet]);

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

  const expandedPlaybackSummaries = useMemo(
    () => expandPlaybackSummaries(safeLibraryData.playbackSummaries),
    [safeLibraryData.playbackSummaries],
  );
  const queuedPlaybackOutboxRef = useRef([]);
  const queuedPlaybackOutbox = useMemo(() => {
    const next = syncOutbox.filter(item => item.entityType === 'playback-event' && item.payload?.id);
    const prev = queuedPlaybackOutboxRef.current;
    if (prev.length === next.length && next.every((item, i) => (item.opId || item.payload.id) === (prev[i]?.opId || prev[i]?.payload?.id) && item.updatedAt === prev[i]?.updatedAt)) {
      return prev;
    }
    queuedPlaybackOutboxRef.current = next;
    return next;
  }, [syncOutbox]);
  const mergedPlaybackEvents = useMemo(
    () => mergePlaybackEvents(playbackEvents, drivePlaybackEvents, queuedPlaybackOutbox, safeLibraryData.playbackSummaries, expandedPlaybackSummaries),
    [playbackEvents, drivePlaybackEvents, queuedPlaybackOutbox, safeLibraryData.playbackSummaries, expandedPlaybackSummaries],
  );

  const librarySummary = useMemo(() => {
    const metrics = isTasteProfileOpen
      ? buildAnalyticsExport({
          songs: exploreLibrarySongs,
          playlists: visiblePlaylists,
          playbackEvents: mergedPlaybackEvents,
          externalEvents: externalHistoryPack?.events,
        }).metrics
      : EMPTY_METRICS;
    return {
      totalSongs: libraryStats.library,
      readySongs: libraryStats.ready,
      playlistCount: visiblePlaylists.length,
      metrics,
      playbackEvents: mergedPlaybackEvents,
    };
  }, [isTasteProfileOpen, exploreLibrarySongs, externalHistoryPack?.events, libraryStats.library, libraryStats.ready, mergedPlaybackEvents, visiblePlaylists]);

  const selectedPlaylist = useMemo(() => {
    return visiblePlaylists.find(playlist => playlist.playlistKey === selectedPlaylistKey) || null;
  }, [visiblePlaylists, selectedPlaylistKey]);

  const librarySongs = useMemo(() => {
    if (route.filter) {
      const byKey = new Map([...catalogue, ...allSongs, ...driveReadySongs].map(song => [song.songKey, song]));
      return [...byKey.values()].filter(song => !duplicateSongKeySet.has(song.songKey) && !deletedSongKeySet.has(song.songKey) && !song.isDeleted && !song.isDuplicate)
        .filter(song => songMatchesFilter(song, route.filter));
    }
    if (!selectedPlaylistKey) return driveReadySongs;
    return playlistVisibleSongs.get(selectedPlaylistKey) || EMPTY_SONGS;
  }, [allSongs, catalogue, deletedSongKeySet, driveReadySongs, duplicateSongKeySet, playlistVisibleSongs, route.filter, selectedPlaylistKey]);

  // Explore's browse shell (genres/moods/shelves) does not depend on playlist membership;
  // derive it from playlist-independent metadataSongs so Like/playlist writes keep shellCache warm.
  const exploreBrowseSongs = useMemo(() => {
    const byKey = new Map();
    for (const song of metadataSongs) {
      if (!song?.songKey) continue;
      if (deletedSongKeySet.has(song.songKey) || duplicateSongKeySet.has(song.songKey)) continue;
      byKey.set(song.songKey, mergeJob(song, finishedJobs));
    }
    for (const indexedSong of driveIndexSongs) {
      const normalized = asSongRecord(indexedSong);
      if (!normalized.songKey || deletedSongKeySet.has(normalized.songKey) || duplicateSongKeySet.has(normalized.songKey)) continue;
      const local = byKey.get(normalized.songKey);
      byKey.set(normalized.songKey, mergeJob({
        ...normalized,
        ...local,
        driveFileId: indexedSong.driveFileId || local?.driveFileId || null,
      }, finishedJobs));
    }
    if (!catalogue.length && !driveIndexSongs.length) return [...byKey.values()];
    for (const catalogueSong of catalogue) {
      if (deletedSongKeySet.has(catalogueSong.songKey) || duplicateSongKeySet.has(catalogueSong.songKey)) continue;
      if (!byKey.has(catalogueSong.songKey)) byKey.set(catalogueSong.songKey, mergeJob(catalogueSong, finishedJobs));
    }
    return [...byKey.values()].sort((a, b) => TRACK_COLLATOR.compare(String(a.track || ''), String(b.track || '')));
  }, [catalogue, deletedSongKeySet, driveIndexSongs, duplicateSongKeySet, finishedJobs, metadataSongs]);

  const songInfo = rawSongInfo ? { ...rawSongInfo, ...(allSongsByKey.get(rawSongInfo.songKey) || catalogueByKey.get(rawSongInfo.songKey) || (!rawSongInfo.songKey ? player.currentSong : null) || {}) } : null;
  const songInfoKeyRef = useRef('');
  songInfoKeyRef.current = songInfo?.songKey || '';

  const reviewSong = useMemo(() => {
    if (!rawReviewSong) return null;
    const resolved = rawReviewSong.songKey
      ? (allSongsByKey.get(rawReviewSong.songKey) || catalogueByKey.get(rawReviewSong.songKey) || null)
      : null;
    const base = resolved ? { ...rawReviewSong, ...resolved } : rawReviewSong;
    return base.songKey ? mergeJob(base, jobBySongKey) : base;
  }, [allSongsByKey, catalogueByKey, jobBySongKey, rawReviewSong]);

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
      if (!song.driveFileId) continue;
      const ts = timestampValue(song.createdAt || song.dateAdded || song.updatedAt);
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
        setDriveIndexSongs(prev => selectCanonicalDriveSongs(prev, refreshedSongs.songs, { isDev: import.meta.env.DEV }));
      }
      setHasPendingJobs(pending);
      setDriveJobError('');
      return true;
    } catch (error) {
      setDriveJobError(`Drive jobs could not be refreshed: ${errorMessage(error)}`);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated || !DRIVE_FOLDER_ID || !driveService.isAuthenticated) return undefined;
    let cancelled = false;

    const loadIndexes = async () => {
      try {
        // Per-user history and playlists live in /api/me when it exists; Drive stays the fallback.
        const perUser = await isUserDataApiAvailable();
        if (perUser) {
          await Promise.all([
            migrateLegacyDriveHistoryOnce({ driveService, folderId: DRIVE_FOLDER_ID })
              .catch(error => console.warn('Playback history migration failed:', error)),
            migrateLegacyPlaylistsOnce({ driveService, folderId: DRIVE_FOLDER_ID })
              .catch(error => console.warn('Playlist migration failed:', error)),
          ]);
          if (cancelled) return;
        }
        const [result, myHistory] = await Promise.all([
          driveService.loadDriveIndexes(DRIVE_FOLDER_ID, { perUser }),
          perUser ? loadMyPlaybackEvents({ driveService, folderId: DRIVE_FOLDER_ID })
            .catch(error => { console.warn('Playback history could not be loaded:', error); return null; }) : null,
          perUser ? bringInMyPlaylists().catch(error => console.warn('Playlists could not be brought in:', error)) : null,
        ]);
        if (cancelled) return;
        await syncDownloadJobsToDb(result.jobs || [], { replaceSnapshot: true });
        if (!perUser) await syncPlaylistIndexToDb(result.playlists || []);
        if (cancelled) return;
        setDriveIndexSongs(prev => selectCanonicalDriveSongs(prev, result.songs, { isDev: import.meta.env.DEV }));
        setDriveDeletedSongs(result.deleted || []);
        setDriveDuplicateSongs(result.duplicates || []);
        if (!perUser) setDrivePlaybackEvents(result.playbackEventsWithSummaries || result.playbackEvents || []);
        else if (myHistory) setDrivePlaybackEvents(myHistory.events);
        setDriveQuota(result.quota || null);
        setHasPendingJobs((result.jobs || []).some(job => job.status === 'queued' || job.status === 'downloading'));
        setDriveIndexesLoaded(true);
        setDriveIndexError('');
      } catch (error) {
        if (!cancelled) setDriveIndexError(`Drive indexes could not be loaded: ${errorMessage(error)}`);
      }
    };

    const cancel = scheduleIdleWork(loadIndexes, 1800);
    return () => {
      cancelled = true;
      cancel();
    };
  }, [isAuthenticated, driveRetry]);

  useEffect(() => {
    if (!isAuthenticated || !DRIVE_FOLDER_ID || !libraryLoaded || !driveIndexesLoaded) return undefined;
    let cancelled = false;
    const syncVectors = async () => {
      if (vectorSyncRef.current || !driveService.isAuthenticated) return vectorSyncRef.current;
      const run = (async () => {
      try {
        const result = await syncFusionVectorsFromDrive({
          driveService,
          folderId: DRIVE_FOLDER_ID,
          librarySongs: exploreLibrarySongsRef.current,
        });
        if (!cancelled && result?.imported) {
          await reloadGemmaVectors();
          broadcastTabMessage('library-updated', { reason: 'fusion-vectors' });
        }
      } catch (error) {
        if (!cancelled) console.warn('Drive fusion vector sync failed:', error);
      } finally {
        vectorSyncRef.current = null;
      }
      })();
      vectorSyncRef.current = run;
      return run;
    };
    const cancel = scheduleIdleWork(syncVectors, 2500);
    const interval = window.setInterval(syncVectors, 30 * 60 * 1000);
    return () => {
      cancelled = true;
      cancel();
      window.clearInterval(interval);
    };
  }, [driveIndexesLoaded, isAuthenticated, libraryLoaded, reloadGemmaVectors]);

  // Lyrics, best-part and cover packs: shown from the local copy at once, refreshed from Drive only when a file changed.
  useEffect(() => { loadCachedLyricsPack().catch(() => {}); loadCachedBestParts().catch(() => {}); loadCachedCovers().catch(() => {}); loadCachedStyles().catch(() => {}); newSongsPack.loadCached().catch(() => {}); }, []);
  useEffect(() => {
    if (!isAuthenticated || !DRIVE_FOLDER_ID || !driveIndexesLoaded) return undefined;
    const sync = () => {
      if (!driveService.isAuthenticated) return;
      syncLyricsPackFromDrive({ driveService, folderId: DRIVE_FOLDER_ID })
        .catch(error => console.warn('Drive lyrics sync failed:', error));
      syncBestPartsFromDrive({ driveService, folderId: DRIVE_FOLDER_ID })
        .catch(error => console.warn('Drive best-part sync failed:', error));
      syncCoversFromDrive({ driveService, folderId: DRIVE_FOLDER_ID })
        .catch(error => console.warn('Drive cover sync failed:', error));
      syncStylesFromDrive({ driveService, folderId: DRIVE_FOLDER_ID })
        .catch(error => console.warn('Drive style sync failed:', error));
      newSongsPack.syncFromDrive({ driveService, folderId: DRIVE_FOLDER_ID })
        .catch(error => console.warn('Drive new-songs sync failed:', error));
    };
    const cancel = scheduleIdleWork(sync, 4000);
    const interval = window.setInterval(sync, 30 * 60 * 1000);
    return () => { cancel(); window.clearInterval(interval); };
  }, [driveIndexesLoaded, isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated || !hasPendingJobs) return undefined;
    // While the worker runs, every answer is the whole queue (0.7 MB); nobody sees it on a hidden page.
    const interval = window.setInterval(() => { if (!document.hidden) refreshDownloadJobs(); }, isPlaying ? 60000 : 20000);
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
    const result = await driveService.requestSongDownload(song, DRIVE_FOLDER_ID, song.videoUrl || '', {
      ...options,
      allowLongDownload: Boolean(decision.allowLongDownload),
      durationSeconds: decision.durationSeconds || options.durationSeconds || null,
      facts: requestFacts(song),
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
      facts: requestFacts(song),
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
      setActionError('');
      if (result.durationLimitExceeded) {
        addToast(result.message || durationLimitMessage(song, result.durationSeconds));
      } else if (result.blocked) {
        addToast(`You deleted “${displayTrackTitle(song.track)}” earlier, so it is not requested.`);
      } else if (result.queued) {
        addToast(`Requested “${displayTrackTitle(song.track)}”`);
      } else {
        addToast(`"${displayTrackTitle(song.track)}" is already ${result.job?.status || 'queued'}`);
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
      setActionError('');
      addToast(`Trashed the download request for "${displayTrackTitle(song.track)}"`);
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
      setActionError('');
      setDriveIndexSongs(prev => prev.map(item => item.songKey === song.songKey ? { ...item, ...updated } : item));
      setReviewSong(prev => prev ? { ...prev, ...updated } : prev);
      addToast(`Marked "${displayTrackTitle(song.track)}" as the correct studio song`);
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
        setActionError('');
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
      setActionError('');
      if (result.durationLimitExceeded) {
        addToast(result.message || durationLimitMessage(song, result.durationSeconds));
      } else if (result.queued) {
        addToast(song.downloadJob?.status === 'needs-review'
          ? `Looking for another source for “${displayTrackTitle(song.track)}”`
          : `Your Mac will replace “${displayTrackTitle(song.track)}”`);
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
        setActionError('');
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
      setActionError('');
      addToast(`Queued "${displayTrackTitle(song.track)}" from "${candidate.title || 'the selected YouTube result'}"`);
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
      setActionError('');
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
      setActionError('');
      if (result.durationLimitExceeded) {
        addToast(result.message || durationLimitMessage(song, result.durationSeconds));
      } else if (result.queued) {
        addToast(`Queued the YouTube replacement for "${displayTrackTitle(song.track)}"`);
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
          if (duplicateSongKeySet.has(song.songKey)) return false;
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
  }, [addToast, duplicateSongKeySet, isAuthenticated, isPlaying, jobBySongKey, missingRequiredSongs, queueSongForDownload]);

  const ensureLocalSong = useCallback(async (song, playlistName = '') => {
    const normalized = asSongRecord(song);
    const existing = allSongsByKey.get(normalized.songKey);
    if (existing && !song.isCatalogueOnly) return existing;
    const stored = await upsertSongToDb(normalized, playlistName);
    return { ...normalized, ...stored, downloadJob: jobBySongKey.get(normalized.songKey) || null };
  }, [allSongsByKey, jobBySongKey]);

  const audioVerificationRef = useRef(new Map());
  useEffect(() => {
    const invalidate = event => {
      if (event.data?.type === 'SISIC_DRIVE_FILE_FAILURE') audioVerificationRef.current.delete(event.data.fileId);
    };
    navigator.serviceWorker?.addEventListener('message', invalidate);
    return () => navigator.serviceWorker?.removeEventListener('message', invalidate);
  }, []);
  const resolvePlayableSong = useCallback(async (song, { queueIfMissing = true, showToast = false } = {}) => {
    const knownSong = allSongsByKey.get(getSongKey(song));
    const localSong = song.driveFileId ? { ...knownSong, ...song } : await ensureLocalSong(song, song.playlistName || '');
    const resolved = { ...song, ...localSong, downloadJob: jobBySongKey.get(localSong.songKey) || localSong.downloadJob || null };

    if (isTestSession && resolved.isTestTrack) {
      return resolved;
    }

    const resolveMissing = async resolved => {
      if (DRIVE_FOLDER_ID && driveService.isAuthenticated && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        const found = await driveService.findSongFile(resolved, DRIVE_FOLDER_ID);
        if (found) {
          if (found.similarity?.confidence === 'medium') {
            const confidenceScore = parseFiniteNumber(found.similarity?.score);
            const confidenceLine = confidenceScore !== null ? `\nConfidence: ${Math.round(confidenceScore * 100)}%` : '';
            const confirmed = await confirmAction(
              `“${displayTrackTitle(resolved.track)}” by ${resolved.artist}\n\nFile in Drive: ${found.name}${confidenceLine}`,
              { title: 'Is this the song?', action: 'Use this file' },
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
            ? `You deleted “${displayTrackTitle(resolved.track)}” earlier. Use Save to Drive to get it back.`
            : result.queued
            ? `Requested “${displayTrackTitle(resolved.track)}”`
            : `“${displayTrackTitle(resolved.track)}” is already requested`);
        }
        return null;
      }

      return null;
    };

    if (resolved.driveFileId) {
      const fileId = resolved.driveFileId;
      if (!driveService.isAuthenticated || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        return resolved;
      }
      // Coalesce click/selection verification and keep the metadata request off the transport path.
      if (isVerificationFresh(audioVerificationRef.current, fileId)) return resolved;
      rememberVerification(audioVerificationRef.current, fileId);
      window.setTimeout(async () => {
        if (!knownSong) ensureLocalSong(resolved, resolved.playlistName || '').catch(error => console.warn('Local audio record update failed:', error));
        if (await isOffline(resolved).catch(() => false)) return;
        driveService.getAudioFileMetadata(fileId).then(async metadata => {
          if (metadata) return;
          audioVerificationRef.current.delete(fileId);
          const current = await db.songs.where('songKey').equals(resolved.songKey).first();
          if (current?.driveFileId && current.driveFileId !== fileId) return;
          if (current?.driveFileId === fileId) await clearSongPlayable(resolved.songKey);
          setDriveIndexSongs(previous => previous.filter(item => item.songKey !== resolved.songKey || item.driveFileId !== fileId));
          await resolveMissing({ ...resolved, driveFileId: null });
        }).catch(error => { audioVerificationRef.current.delete(fileId); console.warn('Background audio verification failed:', error); });
      }, 0);
      return resolved;
    }

    return resolveMissing(resolved);
  }, [addToast, allSongsByKey, ensureLocalSong, isTestSession, jobBySongKey, queueSongForDownload, confirmAction]);

  const canonicalLikedKeys = useMemo(
    () => mergeLikedSongKeys(likedSongKeys, externalHistoryPack?.likedSongKeys),
    [externalHistoryPack?.likedSongKeys, likedSongKeys],
  );

  const canonicalPlaybackEvents = useMemo(
    () => mergeExternalAndNativeEvents(externalHistoryPack?.events, librarySummary.playbackEvents),
    [externalHistoryPack?.events, librarySummary.playbackEvents],
  );

  const canonicalLibrarySummary = useMemo(
    () => ({ ...librarySummary, playbackEvents: canonicalPlaybackEvents }),
    [canonicalPlaybackEvents, librarySummary],
  );

  const collabScoring = useMemo(() => resolvePersonalRankerCollab(personalRankerState), [personalRankerState]);

  const handleGetRecommendations = useCallback(async ({ currentSong, manualQueue = [], signal }) => {
    if (!currentSong) return [];
    const key = currentSong.songKey || getSongKey(currentSong);
    let seedVectors = gemmaVectors;
    if (!seedVectors.has(key)) {
      const { rows } = await loadPreferredSongVectors(key).catch(() => ({ rows: [] }));
      seedVectors = new Map(rows.map(row => [row.songKey, row]));
    }
    const learnedWeights = personalRankerState?.rankerEnabled ? personalRankerState.rankerWeights : undefined;
    const recs = await computeUpNextRecommendationsAsync({
      currentSong,
      librarySongs: exploreLibrarySongs,
      playbackEvents: canonicalPlaybackEvents,
      gemmaVectors: seedVectors,
      metadataOnly: seedVectors.size === 0,
      ...(learnedWeights ? { rankerWeights: learnedWeights } : {}),
      ...(collabScoring.collabGraph ? { collabGraph: collabScoring.collabGraph, collabWeight: collabScoring.collabWeight } : {}),
      likedSongKeys: canonicalLikedKeys,
      manualQueue,
      limit: 6,
      signal,
    });
    return signal?.aborted ? [] : recs;
  }, [canonicalLikedKeys, canonicalPlaybackEvents, collabScoring.collabGraph, collabScoring.collabWeight, exploreLibrarySongs, gemmaVectors, personalRankerState]);

  const handleImportListeningHistory = useCallback(async file => {
    if (!file) return null;
    const imported = await importExternalListeningFile(file, exploreLibrarySongs);
    const merged = mergeExternalHistoryPack(externalHistoryPack, imported);
    await saveExternalHistoryPack(merged);
    setExternalHistoryPack(merged);
    return { imported, merged };
  }, [exploreLibrarySongs, externalHistoryPack]);

  useEffect(() => {
    let active = true;
    loadPersonalRankerState().then(saved => {
      if (!active || !saved) return;
      applyPersonalRankerState(saved);
      setPersonalRankerState(saved);
    }).catch(() => {});
    loadExternalHistoryPack().then(pack => {
      if (active && pack) setExternalHistoryPack(pack);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!exploreLibrarySongs.length || !canonicalPlaybackEvents.length) return undefined;
    let cancelIdle = () => {};
    let timer;
    let active = true;
    const schedule = () => {
      clearTimeout(timer);
      cancelIdle();
      timer = setTimeout(() => {
        cancelIdle = scheduleIdleWork(() => {
          refreshPersonalRanker({
            songs: exploreLibrarySongs,
            playbackEvents: canonicalPlaybackEvents,
            likedSongKeys: canonicalLikedKeys,
            gemmaVectors: gemmaVectors.size ? gemmaVectors : null,
            vectorModel: activeVectorModel, vectorDimensions: activeVectorDimensions,
          }).then(nextState => {
            if (active && nextState) setPersonalRankerState(nextState);
          }).catch(() => {});
        });
      }, 1200);
    };
    const interactionEvents = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove'];
    interactionEvents.forEach(type => window.addEventListener(type, schedule, { passive: true }));
    schedule();
    return () => {
      active = false;
      clearTimeout(timer);
      cancelIdle();
      interactionEvents.forEach(type => window.removeEventListener(type, schedule));
    };
  }, [canonicalLikedKeys, canonicalPlaybackEvents, exploreLibrarySongs, gemmaVectors, activeVectorModel, activeVectorDimensions]);

  const memoryPanelOpen = showQueue || isTasteProfileOpen || Boolean(songInfo);
  // Read on demand: a press logs several events in a row, and only the last one is worth reading.
  const listeningMemory = useMemo(() => {
    // Opening a panel refreshes time-decayed penalties even if no new events arrived.
    const now = Date.now();
    let memory;
    return { panelOpen: memoryPanelOpen, now, get memory() { memory ??= buildListeningMemory(canonicalPlaybackEvents, { now }); return memory; } };
  }, [canonicalPlaybackEvents, memoryPanelOpen]);
  useEffect(() => scheduleIdleWork(() => listeningMemory.memory, 3000), [listeningMemory]);
  const isBlockedForAppPick = useCallback(key => blockedForAppPick(listeningMemory.memory, key), [listeningMemory]);
  const hasLocalLibrary = allSongs.length > 0;
  useEffect(() => {
    configurePlayback({
      enabled: !signedOutExplicitly && (isAuthenticated || isTestSession || hasAuthorizedSession || hasLocalLibrary),
      resolveSong: resolvePlayableSong,
      getRecommendations: handleGetRecommendations,
      getRadioExtension: getActiveRadio,
      isBlockedForAppPick,
    });
  }, [configurePlayback, handleGetRecommendations, hasAuthorizedSession, hasLocalLibrary, isAuthenticated, isTestSession, resolvePlayableSong, isBlockedForAppPick, signedOutExplicitly]);

  useAdaptiveDjMode(
    player,
    exploreLibrarySongs,
    canonicalPlaybackEvents,
    canonicalLikedKeys,
    personalRankerState?.rankerEnabled ? personalRankerState.rankerWeights : null,
  );

  const listeningMemoryView = listeningMemory.panelOpen ? listeningMemory : null;

  // Count each real listen directly from the progress subscription without rendering App.
  const { progressStore, getPlaybackSnapshot } = player;
  useEffect(() => {
    const countListen = () => {
      const { playedSeconds, duration, listenInstanceId } = progressStore.getSnapshot();
      const { currentSongKey, isPlaying } = getPlaybackSnapshot();
      if (!currentSongKey || !isPlaying || !(duration > 0)) return;
      const counted = countedPlaybackRef.current;
      // A new play of a song (replay, repeat-one, picked again) may count again; the first play
      // seen after a reload is usually the resumed one, which the saved session set already covers.
      const seen = lastListenInstanceRef.current;
      if (seen.songKey !== currentSongKey || seen.id !== listenInstanceId) {
        if (seen.songKey) counted.delete(currentSongKey);
        lastListenInstanceRef.current = { songKey: currentSongKey, id: listenInstanceId };
      }
      if (counted.has(currentSongKey) || !isRealListen({ playedSeconds, duration }, REAL_LISTEN_SECONDS, REAL_LISTEN_FRACTION)) return;
      counted.add(currentSongKey);
      touchSongPlayed(currentSongKey).catch(error => console.error('Play count update failed:', error));
    };
    countListen();
    return progressStore.subscribe(countListen);
  }, [currentSongKey, isPlaying, progressStore, getPlaybackSnapshot]);

  useEffect(() => {
    for (const item of playbackEventQueue || []) {
      if (item?.id && !processedPlaybackEventIdsRef.current.has(item.id)) pendingEventsRef.current.set(item.id, item);
    }
    if (processedPlaybackEventIdsRef.current.size > 500) {
      const liveIds = new Set((playbackEventQueue || []).map(item => item?.id));
      processedPlaybackEventIdsRef.current = new Set([...processedPlaybackEventIdsRef.current].filter(id => liveIds.has(id)));
    }
    const pending = [...pendingEventsRef.current.values()];
    if (!pending.length) return;
    let retryTimer;
    const syncPlaybackEvent = async playbackEvent => {
      if (eventWritesRef.current.has(playbackEvent.id)) return;
      eventWritesRef.current.add(playbackEvent.id);
      let event = enrichedEventsRef.current.get(playbackEvent.id);
      if (!event) {
        event = enrichPlaybackEvent(playbackEvent, playbackSessionRef.current, {
          userAgent: typeof navigator === 'undefined' ? '' : navigator.userAgent,
        });
        enrichedEventsRef.current.set(playbackEvent.id, event);
      }
      try {
        await recordPlaybackEvent(event);
        if (!isOnline || !isAuthenticated || !DRIVE_FOLDER_ID || !driveService.isAuthenticated) {
          await enqueueSyncOutbox({ entityType: 'playback-event', entityKey: event.id, payload: event });
        } else {
          playbackLogSyncer.add(event);
        }
        processedPlaybackEventIdsRef.current.add(event.id);
        enrichedEventsRef.current.delete(event.id);
        pendingEventsRef.current.delete(event.id);
        setActionError(current => current.startsWith('Playback history could not be saved; retrying:') ? '' : current);
      } catch (error) {
        setActionError(`Playback history could not be saved; retrying: ${errorMessage(error)}`);
        retryTimer = window.setTimeout(() => setEventRetry(tick => tick + 1), 5000);
      } finally {
        eventWritesRef.current.delete(playbackEvent.id);
      }
    };
    pending.forEach(syncPlaybackEvent);
    return () => window.clearTimeout(retryTimer);
  }, [isAuthenticated, isOnline, playbackEventQueue, playbackLogSyncer, eventRetry]);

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
      playbackSummaries: safeLibraryData.playbackSummaries,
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
  }, [addToast, allSongs, drivePlaybackEvents, embeddingJobs, importJobs, playbackEvents, playlists, safeLibraryData.downloadJobs, safeLibraryData.playbackSummaries, syncOutbox]);

  const handleImportGemmaVectors = useCallback(async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const payload = JSON.parse(await file.text());
      const isSupportedModel = (payload?.model === GEMMA2_MODEL && payload?.dimensions === GEMMA2_DIMENSIONS)
        || (payload?.model === RECS_V3_MODEL && payload?.dimensions === RECS_V3_DIMENSIONS)
        || (canonicalGemmaModel(payload?.model) === RECS_V4_MODEL && payload?.dimensions === RECS_V4_DIMENSIONS);
      if (!isSupportedModel || !Array.isArray(payload?.songs)) {
        throw new Error('This file is not a supported EmbeddingGemma vectors export.');
      }
      const result = await importGemmaVectors(payload, exploreLibrarySongs, { replaceFusionPack: true });
      await reloadGemmaVectors();
      addToast(`EmbeddingGemma import: ${result.imported} imported · ${result.unmatched} unmatched · ${result.skipped} skipped`);
    } catch (error) {
      addToast(`EmbeddingGemma import failed: ${errorMessage(error)}`);
    } finally {
      event.target.value = '';
    }
  }, [addToast, exploreLibrarySongs, reloadGemmaVectors]);

  // Drive audio uses native streaming; no whole-track JavaScript audio buffer is created.

  const handlePlaySong = useCallback(async (song, songList, options = {}) => {
    const request = ++songClickRequestRef.current;
    setActionError('');
    const selectedKey = getSongKey(song);
    const isSearch = Boolean(options.isSearch || (searchQuery.trim().length >= 1 && (!selectedPlaylistKey || view === VIEWS.LIBRARY || view === VIEWS.DUPLICATES)));
    const sourceType = options.sourceType || (isSearch ? 'search' : selectedPlaylistKey ? 'playlist' : 'library');
    const sourceId = options.sourceId || (sourceType === 'search' ? sourceHash(String(options.searchText ?? searchQuery).trim()) : sourceType === 'playlist' ? selectedPlaylistKey : '');
    const sourceSongs = (isSearch ? [song] : (songList || [song]))
      .map(item => {
        const key = getSongKey(item);
        return mergeJob(allSongsByKey.get(key) || asSongRecord(item), jobBySongKey);
      });
    const startIdx = Math.max(0, sourceSongs.findIndex(item => item.songKey === selectedKey));
    // A YouTube song plays from YouTube at once; whether it is worth keeping in Drive is decided while it plays.
    if (song.videoUrl && !isPlayable(sourceSongs[startIdx])) {
      const songs = (songList || [song]).filter(item => item.videoUrl && !allSongsByKey.get(getSongKey(item))?.driveFileId);
      player.pause();
      const index = songs.findIndex(item => getSongKey(item) === selectedKey);
      setStream(index < 0 ? { songs: [song], index: 0 } : { songs, index });
      return;
    }

    try {
      const resolved = await resolvePlayableSong(sourceSongs[startIdx] || song, { queueIfMissing: true, showToast: true });
      if (request !== songClickRequestRef.current || resolved?.downloadBlocked) return;
      if (resolved) {
        sourceSongs[startIdx] = { ...sourceSongs[startIdx], ...resolved };
        player.setQueueAndPlay(sourceSongs, startIdx, { isSearch, sourceType, sourceId });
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

  // Library music and a YouTube song never sound together: whichever starts last wins.
  const libraryPlays = player.isPlayRequested;
  useEffect(() => { if (libraryPlays) setStream(null); }, [libraryPlays]);
  const saveStreamToDrive = async song => {
    const songKey = getSongKey(song);
    if (streamSaving.has(songKey)) return;
    setStreamSaving(prev => new Set(prev).add(songKey));
    try {
      if (await resolvePlayableSong(song, { queueIfMissing: false })) { addToast(`"${displayTrackTitle(song.track)}" is already in your Drive`); return; }
      setDriveDeletedSongs(prev => prev.filter(item => item.songKey !== songKey));
      await handleQueueDownload({ ...asSongRecord(song), videoUrl: song.videoUrl }, { allowRedownload: true });
    } catch (error) {
      addToast(errorMessage(error));
    } finally {
      setStreamSaving(prev => { const next = new Set(prev); next.delete(songKey); return next; });
    }
  };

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
        addToast(`"${displayTrackTitle(localSong.track)}" is ready to stream`);
      } else {
        const result = await queueSongForDownload(localSong, { allowRedownload: true });
        if (result.durationLimitExceeded) {
          addToast(result.message || durationLimitMessage(localSong, result.durationSeconds));
        } else {
          setDriveDeletedSongs(prev => prev.filter(item => item.songKey !== localSong.songKey));
          addToast(result.blocked
          ? `You deleted “${displayTrackTitle(localSong.track)}” earlier, so it is not requested.`
          : result.queued
          ? `Requested “${displayTrackTitle(localSong.track)}”`
          : `“${displayTrackTitle(localSong.track)}” is already requested`);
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
    await saveMyPlaylists({
      driveService,
      folderId: DRIVE_FOLDER_ID,
      snapshot: () => getPlaylistSnapshotForDrive({ excludePlaylistKeys: [LISTENING_HISTORY_KEY] }),
    });
  }, []);

  const openPlaylistPicker = useCallback((song) => {
    setPlaylistQuery('');
    const songKey = song ? getSongKey(song) : '';
    const hydratedSong = (songKey && allSongsByKey.get(songKey)) || song;
    const initialKeys = hydratedSong ? resolveSongPlaylistKeys(hydratedSong, visiblePlaylists) : [];
    setPlaylistPicker({
      song,
      initialKeys,
      selectedKeys: initialKeys,
      newPlaylistName: '',
      validationError: '',
      busy: false,
    });
  }, [allSongsByKey, setPlaylistPicker, visiblePlaylists]);

  const pickerPlaylists = useMemo(() => {
    const query = normalizeText(playlistQuery);
    return query ? visiblePlaylists.filter(playlist => normalizeText(playlist.name).includes(query)) : visiblePlaylists;
  }, [playlistQuery, visiblePlaylists]);

  const playlistPickerState = useMemo(() => {
    if (!playlistPicker) {
      return getPlaylistPickerState();
    }
    return getPlaylistPickerState({
      hasSong: Boolean(playlistPicker.song),
      initialKeys: playlistPicker.initialKeys,
      selectedKeys: playlistPicker.selectedKeys,
      newPlaylistName: playlistPicker.newPlaylistName,
      existingPlaylists: visiblePlaylists,
    });
  }, [playlistPicker, visiblePlaylists]);

  const handleRemoveFromActivePlaylist = useCallback(async (song) => {
    if (!selectedPlaylist || selectedPlaylist.playlistKey === LISTENING_HISTORY_KEY) return;
    const songKey = song?.songKey || getSongKey(song);
    if (!songKey) return;
    try {
      await removeSongFromPlaylist(songKey, selectedPlaylist.playlistKey);
      await persistPlaylistIndex();
      setActionError('');
      addToast(`Removed "${displayTrackTitle(song.track)}" from "${selectedPlaylist.name}"`);
    } catch (error) {
      console.error('Remove from playlist failed:', error);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }
  }, [addToast, persistPlaylistIndex, selectedPlaylist]);

  // A cover dropped into one playlist's folder in the open player.
  const handleFileInPlaylist = useCallback(async (song, playlist) => {
    const songKey = song.songKey || getSongKey(song), title = displayTrackTitle(song.track);
    if (resolveSongPlaylistKeys(allSongsByKey.get(songKey) || song, visiblePlaylists).includes(playlist.playlistKey)) {
      addToast(`"${title}" is already in "${playlist.name}"`);
      return;
    }
    try {
      const localSong = await ensureLocalSong(song, '');
      await addSongToPlaylist(localSong, playlist.name, 'sisic');
      await persistPlaylistIndex();
      setActionError('');
      broadcastTabMessage('library-updated', { reason: 'playlist-update' });
      addToast(`Added "${title}" to "${playlist.name}"`);
    } catch (error) {
      console.error('Playlist update failed:', error);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }
  }, [addToast, allSongsByKey, ensureLocalSong, persistPlaylistIndex, visiblePlaylists]);

  const handlePlaylistPickerConfirm = useCallback(async () => {
    if (!playlistPicker || playlistPicker.busy) return;
    if (!playlistPickerState.canSave) {
      setPlaylistPicker(prev => prev ? { ...prev, validationError: playlistPickerState.validationMessage } : prev);
      return;
    }
    if (!playlistPicker.song) {
      setPlaylistPicker(prev => ({ ...prev, validationError: '', busy: true }));
      try {
        const playlist = await createPlaylist(playlistPickerState.trimmedName);
        await persistPlaylistIndex();
        setActionError('');
        setPlaylistPicker(null); setSelectedPlaylistKey(playlist.playlistKey); setPlaylistFilterQuery('');
        addToast(`Created "${playlist.name}"`);
      } catch (error) {
        addToast(errorMessage(error));
        setPlaylistPicker(prev => prev ? { ...prev, busy: false, validationError: errorMessage(error) } : prev);
      }
      return;
    }
    const { toAddKeys, toRemoveKeys, trimmedName } = playlistPickerState;
    const addNames = visiblePlaylists
      .filter(playlist => toAddKeys.includes(playlist.playlistKey))
      .map(playlist => playlist.name);
    const removePlaylists = visiblePlaylists
      .filter(playlist => toRemoveKeys.includes(playlist.playlistKey));
    const targetAddNames = [...addNames, ...(trimmedName ? [trimmedName] : [])];

    setPlaylistPicker(prev => prev ? { ...prev, validationError: '', busy: true } : prev);
    try {
      const songKey = playlistPicker.song.songKey || getSongKey(playlistPicker.song);
      let localSong = allSongsByKey.get(songKey) || playlistPicker.song;
      if (targetAddNames.length > 0) {
        localSong = await ensureLocalSong(playlistPicker.song, '');
        for (const playlistName of targetAddNames) {
          await addSongToPlaylist(localSong, playlistName, 'sisic');
        }
      }
      for (const playlist of removePlaylists) {
        await removeSongFromPlaylist(localSong.songKey || songKey, playlist.playlistKey);
      }
      await persistPlaylistIndex();
      if (targetAddNames.length > 0 && !localSong.driveFileId && !driveSongKeySet.has(localSong.songKey)) {
        const result = await queueSongForDownload(localSong, { allowRedownload: deletedSongKeySet.has(localSong.songKey) });
        if (result.durationLimitExceeded) {
          addToast(result.message || durationLimitMessage(localSong, result.durationSeconds));
        } else if (result.queued) {
          addToast(`Requested “${displayTrackTitle(localSong.track)}”`);
        }
      }
      setActionError('');
      setPlaylistPicker(null);
      broadcastTabMessage('library-updated', { reason: 'playlist-update' });
      if (targetAddNames.length > 0 && removePlaylists.length > 0) {
        addToast(`Updated playlists for "${displayTrackTitle(localSong.track)}"`);
      } else if (removePlaylists.length === 1 && targetAddNames.length === 0) {
        addToast(`Removed "${displayTrackTitle(localSong.track)}" from "${removePlaylists[0].name}"`);
      } else if (removePlaylists.length > 1 && targetAddNames.length === 0) {
        addToast(`Removed "${displayTrackTitle(localSong.track)}" from ${removePlaylists.length} playlists`);
      } else {
        addToast(`Added "${displayTrackTitle(localSong.track)}" to ${targetAddNames.length} playlist${targetAddNames.length === 1 ? '' : 's'}`);
      }
    } catch (error) {
      console.error('Playlist update failed:', error);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
      setPlaylistPicker(prev => prev ? { ...prev, busy: false } : prev);
    }
  }, [
    addToast,
    allSongsByKey,
    deletedSongKeySet,
    driveSongKeySet,
    ensureLocalSong,
    persistPlaylistIndex,
    playlistPicker,
    playlistPickerState,
    queueSongForDownload,
    setPlaylistPicker,
    setSelectedPlaylistKey,
    visiblePlaylists,
  ]);

  const setSongLiked = useCallback((song, liked, withUndo = true) => {
    const key = getSongKey(song);
    const feedback = { liked, pending: true };
    updateLikeFeedback(key, feedback);
    player.event(liked ? 'song-like' : 'song-unlike', song, { userInitiated: true });
    addToast(liked ? `Liked "${displayTrackTitle(song.track)}"` : `Removed "${displayTrackTitle(song.track)}" from liked songs`, !liked && withUndo ? {
      duration: TOAST_DURATIONS.undo, actionLabel: 'Undo', onAction: () => setSongLiked(song, true, false),
    } : undefined);

    // Serialize local edits per song so fast toggles and Undo keep click order. Drive retries use the outbox.
    const write = (likeWritesRef.current.get(key) || Promise.resolve()).then(async () => {
      const localSong = await ensureLocalSong(song, '');
      if (liked) await addSongToPlaylist(localSong, 'Liked Songs', 'sisic');
      else await removeSongFromPlaylist(key, likedPlaylist?.playlistKey || 'liked songs');
      updateLikeFeedback(key, { liked, pending: false }, feedback);
      setActionError('');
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
      const msg = 'This playlist cannot be deleted.';
      setDeletePlaylistError(msg);
      addToast(msg);
      return;
    }
    if (isDeletingPlaylist) return;
    setDeletePlaylistError('');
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
          await saveMyPlaylists({
            driveService,
            folderId: DRIVE_FOLDER_ID,
            deletedKey: playlist.playlistKey,
            snapshot: () => getPlaylistSnapshotForDrive({ excludePlaylistKeys: [LISTENING_HISTORY_KEY, playlist.playlistKey] }),
          });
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

      setActionError('');
      setDeletePlaylistError('');
      broadcastTabMessage('library-updated', { reason: 'playlist-delete' });
      addToast(queuedForDrive
        ? `Deleted "${playlist.name}" locally · Drive update queued`
        : `Deleted playlist "${playlist.name}"`);

      setPlaylistToDelete(null);
      // In place of the playlist's page, so Back does not return to a list that is gone.
      if (selectedPlaylistKey === playlist.playlistKey) navigate('/ready', { replace: true });
    } catch (error) {
      console.error('Failed to delete playlist:', error);
      const message = errorMessage(error);
      setDeletePlaylistError(message);
      addToast(message);
    } finally {
      setIsDeletingPlaylist(false);
    }
  }, [addToast, isDeletingPlaylist, navigate, selectedPlaylistKey, setPlaylistToDelete]);

  const handleDeleteReadySong = useCallback(async (song) => {
    if (!DRIVE_FOLDER_ID) {
      setActionError('Missing required config: VITE_DRIVE_FOLDER_ID.');
      return;
    }
    const confirmed = await confirmAction(`“${displayTrackTitle(song.track)}” is deleted from Drive and will not be downloaded again by itself.`, { title: 'Delete this song?', action: 'Delete', danger: true });
    if (!confirmed) return;

    try {
      const deletedEntry = await driveService.deleteReadySong(DRIVE_FOLDER_ID, song);
      await clearSongPlayable(song.songKey);
      setDriveIndexSongs(prev => prev.filter(item => item.songKey !== song.songKey && item.driveFileId !== song.driveFileId));
      setDriveDeletedSongs(prev => {
        const next = prev.filter(item => item.songKey !== deletedEntry.songKey);
        return [deletedEntry, ...next];
      });
      if (player.currentSongKey === song.songKey) player.stop();
      if (duplicateSongKeySet.has(song.songKey)) {
        await driveService.removeDuplicateSong(DRIVE_FOLDER_ID, song);
        setDriveDuplicateSongs(prev => prev.filter(item => item.songKey !== song.songKey));
      }
      if (songInfoKeyRef.current === song.songKey) setSongInfo(null);
      setActionError('');
      addToast(`Deleted "${displayTrackTitle(song.track)}" from Drive`);
    } catch (error) {
      console.error('Ready delete failed:', error);
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    }
  }, [addToast, duplicateSongKeySet, player, confirmAction, setSongInfo]);

  const handleMarkDuplicate = useCallback(async song => {
    if (!DRIVE_FOLDER_ID) {
      setActionError('Missing required config: VITE_DRIVE_FOLDER_ID.');
      return;
    }
    const confirmed = await confirmAction(`“${displayTrackTitle(song.track)}” leaves your library. Its file stays in Drive, and you can restore it from Duplicates.`, { title: 'Move to Duplicates?', action: 'Move' });
    if (!confirmed) return;
    try {
      const entry = await driveService.addDuplicateSong(DRIVE_FOLDER_ID, song);
      setDriveDuplicateSongs(prev => [entry, ...prev.filter(item => item.songKey !== entry.songKey)]);
      if (player.currentSongKey === song.songKey) player.stop();
      setSongInfo(null);
      setActionError('');
      addToast(`Moved "${displayTrackTitle(song.track)}" to Duplicates`);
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
      setActionError('');
      addToast(`Restored "${displayTrackTitle(song.track)}" to Ready`);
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
    const targets = removableDuplicateSongs;
    if (!targets.length) return;
    const confirmed = await confirmAction('The files go to the Drive trash, where you can get them back for 30 days. They will not be downloaded again.', { title: `Remove ${targets.length} ${targets.length === 1 ? 'duplicate' : 'duplicates'} from Drive?`, action: 'Remove', danger: true });
    if (!confirmed) return;
    setIsRemovingDuplicates(true);
    try {
      const { removed, failed } = await driveService.removeDuplicateSongs(DRIVE_FOLDER_ID, targets);
      const removedKeys = new Set(removed.map(song => song.songKey));
      setDriveDuplicateSongs(prev => prev.filter(item => !removedKeys.has(item.songKey)));
      if (removedKeys.has(player.currentSongKey)) player.stop();
      if (!failed.length) setActionError('');
      addToast(failed.length ? `Removed ${removed.length}, ${failed.length} failed` : `Removed ${removed.length} duplicate${removed.length === 1 ? '' : 's'}`);
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      addToast(message);
    } finally {
      setIsRemovingDuplicates(false);
    }
  }, [addToast, isRemovingDuplicates, player, confirmAction, removableDuplicateSongs]);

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
    if (songInfoKeyRef.current === song.songKey) setSongInfo(updated); // an edit made elsewhere must not open the panel
    addToast(queuedForDrive
      ? `Saved “${displayTrackTitle(updated.track)}” on this device. Drive follows shortly.`
      : DRIVE_FOLDER_ID
        ? `Saved “${displayTrackTitle(updated.track)}” in Drive`
        : `Saved “${displayTrackTitle(updated.track)}” on this device only`);
  }, [addToast, setSongInfo]);

  const handleReconcileDriveIndex = useCallback(async () => {
    if (!DRIVE_FOLDER_ID) return;
    try {
      const result = await driveService.syncSongIndex(DRIVE_FOLDER_ID);
      setDriveIndexSongs(prev => selectCanonicalDriveSongs(prev, result.songs, { isDev: import.meta.env.DEV }));
      setActionError('');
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
      'This clears the copy of your library kept in this browser, then reloads it from Drive. Nothing in Drive changes.',
      { title: 'Reset this device?', action: 'Reset' }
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

  // The question goes to the site itself (the address is not one the app's worker answers), so a slow connection
  // is waited for instead of getting the saved copy, and without one the song plays on.
  const handleRefreshApp = useCallback(async () => {
    addToast('Refreshing…');
    try {
      const response = await fetch(`./index.html?fresh=${Date.now()}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`The site answered ${response.status}`);
      window.location.reload();
    } catch (error) {
      console.warn('Refresh failed:', error);
      addToast('Could not reach Sisic. Check your connection and try again.');
    }
  }, [addToast]);

  const cardPlay = useEventCallback(handlePlaySong);
  const cardPrepare = useEventCallback(handlePrepare);
  const cardQueue = useEventCallback(selected => { player.addToQueue(selected); addToast(`Added "${displayTrackTitle(selected.track)}" to queue`); });
  const cardNext = useEventCallback(selected => { player.enqueueNext(selected); addToast(`Playing "${displayTrackTitle(selected.track)}" next`); });
  const cardPlaylist = useEventCallback(openPlaylistPicker);
  const cardRemoveFromPlaylist = useEventCallback(handleRemoveFromActivePlaylist);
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
  const cardGetAgain = useEventCallback(async song => {
    if (await confirmAction(`Your Mac downloads “${displayTrackTitle(song.track)}” and puts it back in Drive.`, { title: 'Get this song again?', action: 'Get it' })) handlePrepare(song);
  });
  // The song menu, for songs shown anywhere but on a tile.
  const [songMenu, setSongMenu] = useState(null); // { song, play }
  const openSongMenu = useEventCallback((song, play = () => handlePlaySong(song, [song])) => {
    setSongMenu({ song, play });
    openPanel('actions');
  });
  const closeSongMenu = useEventCallback(() => { setSongMenu(null); closePanel('actions'); });
  const menuSong = useMemo(() => {
    if (!songMenu) return null;
    const songKey = getSongKey(songMenu.song);
    return { ...(allSongsByKey.get(songKey) || songMenu.song), songKey, isDeleted: deletedSongKeySet.has(songKey) };
  }, [allSongsByKey, deletedSongKeySet, songMenu]);
  const cardModels = useRef(new WeakMap()).current;

  const activeLibraryQuery = (selectedPlaylist || route.filter) ? playlistFilterQuery : searchQuery;
  const setActiveLibraryQuery = (selectedPlaylist || route.filter) ? setPlaylistFilterQuery : setSearchQuery;
  const deferredLibraryQuery = useDeferredValue(activeLibraryQuery);
  const trimmedLibraryQuery = deferredLibraryQuery.trim();
  const filteredLibrarySongs = useMemo(() => resolveLibrarySearchSongs({
    searchQuery: deferredLibraryQuery,
    selectedPlaylistKey: selectedPlaylistKey || (route.filter ? '__route_filter__' : null),
    playlistSongs: librarySongs,
    driveReadySongs,
    browseSongs: exploreBrowseSongs,
  }), [deferredLibraryQuery, driveReadySongs, exploreBrowseSongs, librarySongs, route.filter, selectedPlaylistKey]);

  const trimmedDuplicatesQuery = duplicatesFilterQuery.trim();
  const filteredDuplicateSongs = useMemo(() => {
    if (trimmedDuplicatesQuery.length < 1) return duplicateSongs;
    return substringMatchSongs(trimmedDuplicatesQuery, duplicateSongs);
  }, [duplicateSongs, trimmedDuplicatesQuery]);

  const filteredDeletedSongs = useMemo(() => (
    deletedFilterQuery.trim() ? substringMatchSongs(deletedFilterQuery.trim(), deletedSongs) : deletedSongs
  ), [deletedFilterQuery, deletedSongs]);

  const libraryTab = view === VIEWS.LIBRARY && !selectedPlaylistKey && !route.filter ? route.libraryTab : null;
  const libraryGroups = useMemo(() => {
    if (!libraryTab) return [];
    const groups = libraryTab === 'playlists' ? visiblePlaylists : libraryTab === 'albums' ? groupAlbums(driveReadySongs) : groupArtists(driveReadySongs);
    const query = normalizeText(deferredLibraryQuery);
    return query ? groups.filter(group => normalizeText(`${group.name} ${group.artist || ''}`).includes(query)) : groups;
  }, [deferredLibraryQuery, driveReadySongs, libraryTab, visiblePlaylists]);

  const getLibrarySongList = useEventCallback(() => (trimmedLibraryQuery ? null : filteredLibrarySongs));
  const getDuplicateSongList = useEventCallback(() => (trimmedDuplicatesQuery ? null : filteredDuplicateSongs));

  // Ask: one message in, one action out. The songs always come from this library (services/assistant.js).
  const [askMessages, setAskMessages] = useState([]);
  const [askBusy, setAskBusy] = useState(false);
  const askTopArtists = useMemo(() => {
    const plays = new Map();
    for (const song of driveReadySongs) if (song.artist && song.playCount) plays.set(song.artist, (plays.get(song.artist) || 0) + song.playCount);
    return [...plays].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([artist]) => artist);
  }, [driveReadySongs]);
  const askSuggestions = [
    player.currentSong ? 'Play something like this' : 'Play something calm',
    askTopArtists[0] ? `Queue 10 songs by ${askTopArtists[0]}` : 'Queue 10 happy songs',
    'Make a playlist for a late night drive',
    'Loud, fast songs for the gym',
  ];
  const isAskOpen = route.panel === 'ask';
  useEffect(() => {
    if (!isAskOpen) return;
    soundPack.loadCached()
      .then(() => isAuthenticated && soundPack.syncFromDrive({ driveService, folderId: DRIVE_FOLDER_ID }))
      .catch(error => console.warn('Sound pack sync failed:', error));
  }, [isAskOpen, isAuthenticated]);
  const playlistUploadRef = useRef(Promise.resolve());
  const saveAskPlaylist = async (name, songs) => {
    const existing = visiblePlaylists.find(playlist => playlist.name.toLowerCase() === name.toLowerCase());
    const inside = new Set((existing && playlistVisibleSongs.get(existing.playlistKey) || []).map(song => song.songKey));
    const added = songs.filter(song => !inside.has(song.songKey));
    const playlist = existing || await createPlaylist(name);
    const local = [];
    for (const song of added) local.push(await ensureLocalSong(song, ''));
    await addSongsToPlaylist(local, playlist.name);
    // Saved on this device already; the Drive copy follows without holding up the answer.
    const publish = () => {
      broadcastTabMessage('library-updated', { reason: 'playlist-update' });
      // One at a time, so a quick Undo cannot be overwritten by the save before it.
      playlistUploadRef.current = playlistUploadRef.current.then(persistPlaylistIndex).catch(error => addToast(errorMessage(error)));
    };
    publish();
    return {
      name: playlist.name, playlistKey: playlist.playlistKey, created: !existing, added: added.length,
      undo: existing && !added.length ? null : async () => {
        if (existing) await removeSongsFromPlaylist(added.map(song => song.songKey), playlist.playlistKey);
        else await deletePlaylist(playlist.playlistKey);
        publish();
      },
    };
  };
  const isDeletedSong = useCallback(song => deletedSongKeySet.has(song.songKey), [deletedSongKeySet]);
  const saveYouTubePlaylist = async (name, songs) => {
    try {
      const saved = await saveAskPlaylist(name, songs);
      setSelectedPlaylistKey(saved.playlistKey);
      addToast(saved.added ? `Saved “${saved.name}”` : `Already in “${saved.name}”`);
    } catch (error) { addToast(errorMessage(error)); }
  };
  const addAskReply = reply => setAskMessages(list => [...list, { id: crypto.randomUUID(), role: 'assistant', ...reply }]);
  const sendAsk = useEventCallback(async content => {
    if (readYouTubeLink(content)) { navigate('/ready', { params: new URLSearchParams({ q: content }) }); return; }
    const history = [...askMessages, { id: crypto.randomUUID(), role: 'user', content }];
    setAskMessages(history);
    setAskBusy(true);
    try {
      const answer = await askAssistant({
        messages: history.slice(-6).map(({ role, content: said }) => ({ role, content: said })),
        nowPlaying: player.currentSong ? `${player.currentSong.track} by ${player.currentSong.artist}` : '',
        playlists: visiblePlaylists.map(playlist => playlist.name),
        artists: askTopArtists,
      });
      const { text, ...result } = await runAction(answer, {
        songs: driveReadySongs,
        vectors: gemmaVectors,
        currentSong: player.currentSong,
        play: songs => handlePlaySong(songs[0], songs, { sourceType: 'mix', sourceId: 'ask' }),
        queue: songs => songs.forEach(song => player.addToQueue(song)),
        control: name => ({ pause: player.pause, resume: player.play, next: () => player.playNext({ reason: 'user-next' }), previous: player.playPrev })[name]?.(),
        savePlaylist: saveAskPlaylist,
      });
      addAskReply({ content: text, action: answer.action.action, ...result });
    } catch (error) {
      addAskReply({ content: errorMessage(error) });
    } finally {
      setAskBusy(false);
    }
  });
  const undoAsk = useEventCallback(async message => {
    try {
      await message.undo();
      setAskMessages(list => list.map(item => (item.id === message.id ? { ...item, content: 'Undone.', songs: [], undo: null, playlistKey: '' } : item)));
    } catch (error) { addToast(errorMessage(error)); }
  });

  if (signedOutExplicitly || (!isAuthenticated && !hasAuthorizedSession && allSongs.length === 0)) {
    return <LoginScreen onLogin={login} error={authError} busy={isAuthorizing} setupStatus={setupStatus} />;
  }

  const bannerError = authError || driveLoadError || actionError || player.error || localDbError;
  const bannerStatus = bannerError || syncStatus;
  const navItems = [
    { id: VIEWS.HOME, icon: Home, label: 'Home' },
    { id: VIEWS.EXPLORE, icon: Compass, label: 'Explore' },
    { id: VIEWS.LIBRARY, icon: Library, label: 'Library' },
    { id: VIEWS.CONSTELLATION, icon: Orbit, label: 'Galaxy' },
    { id: VIEWS.DOWNLOADS, icon: Download, label: 'Downloads' },
  ];
  const mobilePrimaryNavItems = navItems.filter(item => item.id !== VIEWS.DOWNLOADS);
  const mobileMoreActive = view === VIEWS.DOWNLOADS || isTasteProfileOpen || isEqOpen;
  const goTo = (nextView, tab) => {
    if (tab) navigate(`/${nextView}/${tab}`);
    else setView(nextView);
    setSelectedPlaylistKey(null);
    setSearchQuery('');
  };
  const isCurrentNav = item => (item.id === VIEWS.LIBRARY && [VIEWS.DUPLICATES, VIEWS.DELETED].includes(view))
    || (view === item.id && !selectedPlaylistKey && !route.filter);
  const activeDownloads = workerTasks.filter(task => ['queued', 'downloading'].includes(task.workerJob?.status)).length;
  const signOut = async () => {
    if (!await confirmAction('Music stops. Your library stays in Drive.', { title: 'Sign out on this device?', action: 'Sign out' })) return;
    player.stop();
    logout();
  };
  const canSignOut = isAuthenticated || hasAuthorizedSession;
  const signOutButton = canSignOut && (
    <button type="button" className="icon-btn" onClick={signOut} disabled={isAuthorizing} title="Sign out of Google Drive" aria-label="Sign out of Google Drive">
      <LogOut size={17} />
    </button>
  );
  const playlistRows = (
    <div className="playlist-list">
      {visiblePlaylists.length === 0 && <p className="playlist-list__empty">No playlists yet.</p>}
      {visiblePlaylists.map(playlist => (
        <div key={playlist.playlistKey} className={`playlist-list__row${selectedPlaylistKey === playlist.playlistKey ? ' is-current' : ''}`}>
          <button
            type="button"
            className="playlist-list__open"
            aria-current={selectedPlaylistKey === playlist.playlistKey ? 'page' : undefined}
            title={playlist.name}
            onClick={() => { setSelectedPlaylistKey(playlist.playlistKey); setPlaylistFilterQuery(''); }}
          >
            {playlist.name}
          </button>
          {isDeletablePlaylist(playlist) && (
            <button type="button" className="playlist-list__delete" onClick={() => setPlaylistToDelete(playlist)} title={`Delete "${playlist.name}"`} aria-label={`Delete "${playlist.name}" playlist`}>
              <Trash2 size={15} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
  const libraryTabs = (
    <div className="tabs" role="tablist" aria-label="Group library">
      {[['', 'Songs'], ['playlists', 'Playlists'], ['albums', 'Albums'], ['artists', 'Artists'], ['duplicates', 'Duplicates'], ['deleted', 'Deleted']].map(([tab, label]) => {
        const selected = [VIEWS.DUPLICATES, VIEWS.DELETED].includes(view) ? tab === view : (libraryTab || '') === tab;
        const count = { duplicates: libraryStats.duplicates, deleted: deletedSongs.length }[tab];
        return (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={selected}
            className={`tabs__tab${selected ? ' is-active' : ''}`}
            onClick={() => (count !== undefined ? goTo(tab) : navigate(tab ? `/library/${tab}` : '/library'))}
          >
            {label}{count > 0 ? <small>{count.toLocaleString()}</small> : null}
          </button>
        );
      })}
    </div>
  );
  const formatQuota = value => {
    if (value !== null) return formatOfflineBytes(value);
    return driveIndexesLoaded ? 'Unknown' : 'Loading…';
  };
  const soundMatch = getSoundMatchDisplay({ model: activeVectorModel, dimensions: activeVectorDimensions, vectorCount: libraryStats.analysed, readyCount: libraryStats.ready });
  const quotaUsed = parseFiniteNumber(driveQuota?.usageBytes);
  const quotaLimit = parseFiniteNumber(driveQuota?.limitBytes);
  const quotaFree = quotaLimit !== null && quotaLimit > 0 && quotaUsed !== null ? Math.max(0, quotaLimit - quotaUsed) : null;

  const streamKey = stream && getSongKey(stream.songs[stream.index]);
  const renderSongCard = (song, list, options = {}) => {
    const isDeleted = deletedSongKeySet.has(song.songKey);
    const isDuplicate = duplicateSongKeySet.has(song.songKey);
    const downloadJob = jobBySongKey.get(song.songKey) || song.downloadJob || null;
    let model = cardModels.get(song);
    if (!model || model.isDeleted !== isDeleted || model.isDuplicate !== isDuplicate || model.downloadJob !== downloadJob) {
      model = { ...song, downloadJob, isDeleted, isDuplicate, status: playableStatus({ ...song, downloadJob, isDeleted }) };
      cardModels.set(song, model);
    }
    return (
      <SongCard
        key={song.songKey}
        song={model}
        onPlay={options.onPlay || cardPlay}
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
        onRemoveFromPlaylist={selectedPlaylist && view === VIEWS.LIBRARY && song.playlistKeys?.includes(selectedPlaylist.playlistKey) ? cardRemoveFromPlaylist : undefined}
        activePlaylistName={selectedPlaylist && view === VIEWS.LIBRARY ? selectedPlaylist.name : ''}
        onGoToArtist={cardArtist}
        onGoToAlbum={cardAlbum}
        onGoToGenre={cardGenre}
        onToggleLike={cardLike}
        isLiked={likedSongKeySet.has(song.songKey)}
        onReview={cardReview}
        onInfo={cardInfo}
        onDragToDrive={setDraggedSong}
        onMoreLikeThis={cardSimilar}
        onDeleteReady={cardDelete}
        onMarkDuplicate={isDuplicate ? undefined : cardDuplicate}
        onRestoreDuplicate={isDuplicate ? cardRestore : undefined}
        isReadyLoose={!selectedPlaylistKey && view === VIEWS.LIBRARY}
        isCurrentSong={(streamKey || player.currentSongKey) === song.songKey}
        isPlaying={streamKey ? streamKey === song.songKey : player.currentSongKey === song.songKey && player.isPlaying}
        isDownloading={downloadingKeys.has(song.songKey)}
      />
    );
  };

  return (
    <SongMenuContext.Provider value={openSongMenu}>
    <div className={`app-shell${stream ? ' has-stream' : ''}`}>
      <aside className="sidebar" aria-label="Main">
        <button type="button" className="wordmark" onClick={() => goTo(VIEWS.HOME)} aria-label="Go to Sisic Music home" title="Home">
          <SisicMark />
          <span className="wordmark__name">Sisic</span>
        </button>

        <nav className="sidebar__nav" aria-label="Main navigation">
          {navItems.map(item => (
            <button
              key={item.id}
              type="button"
              className={`nav-item${isCurrentNav(item) ? ' is-current' : ''}`}
              onClick={() => goTo(item.id)}
              aria-current={isCurrentNav(item) ? 'page' : undefined}
            >
              <item.icon size={20} />
              <span>{item.label}</span>
              {item.id === VIEWS.DOWNLOADS && activeDownloads > 0 && <small className="nav-item__count" title={`${activeDownloads} in progress`}>{activeDownloads.toLocaleString()}</small>}
            </button>
          ))}
          <button type="button" className={`nav-item${isTasteProfileOpen ? ' is-current' : ''}`} onClick={() => setIsTasteProfileOpen(true)}>
            <UserRound size={20} />
            <span>Taste</span>
          </button>
          <button
            type="button"
            className={`nav-item nav-item--rail-only${libraryTab === 'playlists' || selectedPlaylistKey ? ' is-current' : ''}`}
            onClick={() => goTo(VIEWS.LIBRARY, 'playlists')}
          >
            <ListMusic size={20} />
            <span>Playlists</span>
          </button>
        </nav>

        <section className="sidebar__playlists" aria-label="Playlists">
          <header>
            <h2>Playlists</h2>
            <button type="button" className="icon-btn" onClick={() => openPlaylistPicker(null)} aria-label="Create playlist" title="Create playlist"><Plus size={18} /></button>
          </header>
          {playlistRows}
        </section>

        <input ref={fileInputRef} className="import-input" type="file" accept="audio/*,.aac,.aiff,.flac,.m4a,.mp3,.ogg,.opus,.wav" multiple onChange={handleImportInput} />
        <input ref={gemmaFileInputRef} className="import-input" type="file" accept=".json,application/json" onChange={handleImportGemmaVectors} />

        <footer className="sidebar__footer">
          <button type="button" className="nav-item" onClick={() => fileInputRef.current?.click()} disabled={isImporting} aria-label={isImporting ? 'Importing music' : 'Import music'}>
            <FolderPlus size={20} />
            <span>{isImporting ? 'Importing…' : 'Import music'}</span>
          </button>
          <div className="sidebar__footer-row">
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
            {signOutButton}
          </div>
        </footer>
      </aside>

      <main {...mainScroll} className={`main-view ${view === VIEWS.CONSTELLATION ? 'main-view--constellation' : ''}`} onDragOver={event => event.preventDefault()} onDrop={handleDrop}>
        <StudioTopBar
          isAuthenticated={isAuthenticated}
          isSyncing={isSyncing}
          hasLocalData={allSongs.length > 0}
          readyCount={libraryStats.ready}
          searchQuery={searchQuery}
          placeholder={view === VIEWS.EXPLORE ? 'Search inside Explore' : 'Songs, artists, albums'}
          onSearchChange={value => {
            const searchesInPlace = view === VIEWS.EXPLORE || (view === VIEWS.LIBRARY && !selectedPlaylistKey && !route.filter);
            if (value.trim() && !searchesInPlace) navigate('/ready', { params: new URLSearchParams({ q: value }), replace: true });
            else setSearchQuery(value);
          }}
          onSearchSubmit={submitted => {
            const activeQuery = String(submitted ?? searchQuery).trim();
            if (activeQuery && view !== VIEWS.EXPLORE) navigate('/ready', { params: new URLSearchParams({ q: activeQuery }) });
          }}
          onOpenStorage={() => setShowStoragePanel(true)}
          onReconnect={login}
          onAsk={() => openPanel('ask')}
        />
        {!isOnline && (
          <div className="sync-banner sync-banner--offline" role="status">
            <span>You are offline. Songs saved on this device still play.</span>
          </div>
        )}
        {(isSyncing || (bannerError && (localDbError || driveLoadError || actionError || player.error || isTestSession || (!isUiPreview && !String(authError || '').startsWith('Drive connection paused'))))) && (
          <SyncBanner
            isSyncing={isSyncing}
            syncStatus={bannerStatus}
            error={Boolean(bannerError) && !(isTestSession && bannerError === authError)}
            onSync={handleSyncLibrary}
            actionLabel={!isAuthenticated ? 'Reconnect Drive' : localDbError ? 'Reset local library' : driveLoadError ? 'Retry' : ''}
            onAction={!isAuthenticated ? login : localDbError ? handleResetLocalLibrary : driveLoadError ? () => { if (driveIndexError) setDriveRetry(tick => tick + 1); if (driveJobError) refreshDownloadJobs(); } : undefined}
            actionDisabled={isAuthorizing}
          />
        )}
        {view !== VIEWS.CONSTELLATION && <ImportStatusPanel jobs={importJobs} embeddingJobs={embeddingJobs} showFailed={view === VIEWS.DOWNLOADS} />}


        {view === VIEWS.HOME && (
          <>
            <TasteDeckHud
              songs={exploreLibrarySongs}
              playbackEvents={canonicalPlaybackEvents}
              gemmaVectors={gemmaVectors}
              likedSongKeys={canonicalLikedKeys}
              queue={player.queue}
              queueIndex={player.queueIndex}
              currentSong={player.currentSong}
              isPlaying={player.isPlaying}
              resumeSong={continueListening[0]}
              onTogglePlay={player.togglePlay}
              onOpenPlayer={() => openPanel('expanded')}
              onPlaySong={(song, list) => handlePlaySong(song, list)}
              onOpenTasteProfile={() => setIsTasteProfileOpen(true)}
            />

            {visiblePlaylists.length > 0 && (
              <CompactShelf
                title="Your playlists"
                action={visiblePlaylists.length > 4 ? (
                  <button type="button" className="text-btn" onClick={() => goTo(VIEWS.LIBRARY, 'playlists')}>
                    See all {visiblePlaylists.length}
                  </button>
                ) : null}
                items={visiblePlaylists.slice(0, 12)}
                renderItem={playlist => (
                  <PlaylistTile
                    key={playlist.playlistKey}
                    playlist={playlist}
                    songs={playlistPreviewSongs.get(playlist.playlistKey) || []}
                    onOpen={() => { setSelectedPlaylistKey(playlist.playlistKey); setPlaylistFilterQuery(''); }}
                  />
                )}
              />
            )}
            {topPlayed.length > 0 && <CompactShelf title="Most played" items={topPlayed} renderItem={song => renderSongCard(song, topPlayed)} />}
            {continueListening.length > 0 && <CompactShelf title="Continue listening" items={continueListening} renderItem={song => renderSongCard(song, continueListening)} />}
            {recentlyAdded.length > 0 && <CompactShelf title="Recently added" items={recentlyAdded} renderItem={song => renderSongCard(song, recentlyAdded)} />}
            {availableSongs.length > 0 && (
              <CompactShelf
                title="Ready to play"
                action={<button type="button" className="text-btn" onClick={() => goTo(VIEWS.LIBRARY)}>Open library</button>}
                items={availableSongs.slice(0, 8)}
                renderItem={song => renderSongCard(song, availableSongs)}
              />
            )}

            {allSongs.length === 0 && !isSyncing && (
              <div className="empty-state">
                <Music2 size={40} />
                <h3>Your library is empty</h3>
                <p>Songs appear here once your Drive has synced. You can also add your own files.</p>
                <button type="button" className="btn-primary" onClick={() => fileInputRef.current?.click()} disabled={isImporting}><FolderPlus size={18} />Import music</button>
              </div>
            )}
          </>
        )}

        {view === VIEWS.DOWNLOADS && (
          <>
            <header className="page-head">
              <div>
                <h1>Downloads</h1>
                <p>Your Mac fetches requested songs and puts them in Drive.</p>
              </div>
              <button type="button" className="btn-primary" onClick={() => fileInputRef.current?.click()} disabled={isImporting}>
                <FolderPlus size={18} /> {isImporting ? 'Importing…' : 'Import a file'}
              </button>
            </header>
            <MacWorkerTasksPanel
              tasks={workerTasks}
              playableSongs={driveReadySongs}
              onOpenReadySong={openReadySong}
              canonicalRecordCount={(safeLibraryData.downloadJobs || []).length}
              onRetry={song => handleQueueDownload(song, { allowRedownload: true })}
              onReview={song => setReviewSong(allSongsByKey.get(song.songKey) || song)}
              onRefresh={async () => { if (await refreshDownloadJobs()) addToast('Requests are up to date.', 'success'); }}
            />
            <DownloadStatusPanel
              playableSongs={driveReadySongs}
              onOpenReadySong={openReadySong}
              manualSongs={manualImportSongs}
              notQueuedSongs={notQueuedSongs}
              onRetry={song => handleQueueDownload(song, { allowRedownload: true })}
              onQueue={song => handleQueueDownload(song)}
            />
            <section className="block" aria-label="Drive storage summary">
              <header className="block__head">
                <h2>Drive</h2>
                <button type="button" className="text-btn" onClick={() => setShowStoragePanel(true)}>Storage details</button>
              </header>
              <dl className="facts">
                <div><dt>Ready to play</dt><dd>{libraryStats.ready.toLocaleString()} {libraryStats.ready === 1 ? 'song' : 'songs'}</dd></div>
                <div><dt>Music folder</dt><dd>{driveIndexesLoaded ? formatOfflineBytes(driveFolderUsedBytes) : 'Loading…'}</dd></div>
                <div><dt>Free in Drive</dt><dd>{formatQuota(quotaFree)}</dd></div>
              </dl>
            </section>
          </>
        )}

        {view === VIEWS.EXPLORE && (
          <AsyncBoundary label="Explore" variant="inline">
            <Suspense fallback={<div className="view-loading" role="status">Loading Explore…</div>}>
              <ExploreView
                query={searchQuery}
                onQueryChange={setSearchQuery}
                browseSongs={exploreBrowseSongs}
                librarySongs={exploreLibrarySongs}
                playbackEvents={canonicalPlaybackEvents}
                {...(gemmaVectors.size ? { gemmaVectors } : {})}
                likedSongKeys={canonicalLikedKeys}
                catalogueLoading={catalogueLoading}
                renderSong={renderSongCard}
                onRecommendationShown={handleRecommendationShown}
                onPlayMix={(songs, options) => songs.length && handlePlaySong(songs[0], songs, options)}
                topArtists={askTopArtists}
                isHiddenSong={isDeletedSong}
                onSavePlaylist={saveYouTubePlaylist}
              />
            </Suspense>
          </AsyncBoundary>
        )}

        {view === VIEWS.LIBRARY && (() => {
          const isMissingPlaylist = Boolean(selectedPlaylistKey && !selectedPlaylist && !route.filter);
          const showsRequests = !selectedPlaylist && Boolean(route.filter || trimmedLibraryQuery);
          const readyMatches = showsRequests ? filteredLibrarySongs.filter(song => Boolean(song.driveFileId)).length : 0;
          const catalogueMatches = showsRequests ? filteredLibrarySongs.length - readyMatches : 0;
          const isYouTubeLink = !selectedPlaylist && !route.filter && Boolean(readYouTubeLink(trimmedLibraryQuery));
          const youTubeResults = trimmedLibraryQuery && !selectedPlaylist && !route.filter && (
            <Suspense fallback={null}><YouTubeResults query={trimmedLibraryQuery} library={driveReadySongs} renderSong={renderSongCard} onSavePlaylist={saveYouTubePlaylist} /></Suspense>
          );
          const filterLabel = route.filter
            ? (route.filter.type === 'album' ? albumFilterLabel(route.filter) : route.filter.name)
            : '';

          return (
            <>
              <header className={!selectedPlaylist && !route.filter ? 'page-head page-head--play' : 'page-head'}>
                <div>
                  {selectedPlaylist && <span className="page-head__kind">Playlist</span>}
                  {route.filter && <span className="page-head__kind">{{ album: 'Album', artist: 'Artist', genre: 'Genre' }[route.filter.type]}</span>}
                  <h1>
                    {route.filter
                      ? filterLabel
                      : isMissingPlaylist
                        ? 'Playlist not found'
                        : (selectedPlaylist?.name || (isYouTubeLink ? 'From YouTube' : trimmedLibraryQuery ? `Results for “${trimmedLibraryQuery}”` : 'Library'))}
                  </h1>
                  {!isMissingPlaylist && !isYouTubeLink && filteredLibrarySongs.length > 0 && !libraryTab && (
                    <p>
                      {!selectedPlaylist && !route.filter && !trimmedLibraryQuery
                        ? `${libraryStats.ready.toLocaleString()} ${libraryStats.ready === 1 ? 'song' : 'songs'} ready to play`
                        : `${filteredLibrarySongs.length.toLocaleString()} ${filteredLibrarySongs.length === 1 ? 'song' : 'songs'}`}
                      {showsRequests && (trimmedLibraryQuery || catalogueMatches > 0) && `: ${readyMatches.toLocaleString()} ready, ${catalogueMatches.toLocaleString()} to request`}
                    </p>
                  )}
                  {libraryTab && <p>{`${libraryGroups.length.toLocaleString()} ${libraryTab}`}</p>}
                </div>
                {!isMissingPlaylist && (
                  <div className="page-head__tools">
                    {(selectedPlaylist || route.filter) && (
                      <div className="search-box">
                        <Search size={18} className="search-box__icon" />
                        <input
                          type="search"
                          placeholder="Find in this list"
                          aria-label={selectedPlaylist ? `Filter songs in ${selectedPlaylist.name}` : 'Filter songs'}
                          value={activeLibraryQuery}
                          onChange={event => setActiveLibraryQuery(event.target.value)}
                          autoComplete="off"
                        />
                      </div>
                    )}
                    {selectedPlaylist && isDeletablePlaylist(selectedPlaylist) && (
                      <button type="button" className="icon-btn" onClick={() => setPlaylistToDelete(selectedPlaylist)} title="Delete playlist" aria-label={`Delete playlist "${selectedPlaylist.name}"`}>
                        <Trash2 size={18} />
                      </button>
                    )}
                    {libraryTab === 'playlists' && (
                      <button type="button" className="panel-action-btn" onClick={() => openPlaylistPicker(null)}><Plus size={18} /> New playlist</button>
                    )}
                    {!libraryTab && !isYouTubeLink && filteredLibrarySongs.length > 0 && (
                      <button type="button" className="btn-primary" onClick={() => handlePlaySong(filteredLibrarySongs[0], filteredLibrarySongs)} aria-label="Play all">
                        <Play size={16} fill="currentColor" /> <span>Play all</span>
                      </button>
                    )}
                  </div>
                )}
              </header>

              {!selectedPlaylist && !route.filter && !isMissingPlaylist && !isYouTubeLink && libraryTabs}

              {libraryTab ? (
                <>
                  <VirtualSongGrid
                    songs={libraryGroups}
                    keyExtractor={group => group.playlistKey || group.key}
                    renderSong={group => (libraryTab === 'playlists' ? (
                      <PlaylistTile
                        playlist={group}
                        songs={playlistPreviewSongs.get(group.playlistKey) || []}
                        onOpen={() => { setSelectedPlaylistKey(group.playlistKey); setPlaylistFilterQuery(''); }}
                      />
                    ) : (
                      <PlaylistTile
                        playlist={{ playlistKey: group.key, name: group.name, count: group.songs.length }}
                        songs={group.songs.slice(0, 4)}
                        kind={group.type === 'album' ? (group.artist || 'Album') : 'Artist'}
                        onOpen={() => navigate(group.type === 'album'
                          ? metadataPath('album', { artist: group.routeArtist, album: group.routeAlbum })
                          : metadataPath('artist', { artist: group.name }))}
                      />
                    ))}
                  />
                </>
              ) : isMissingPlaylist ? (
                <div className="empty-state">
                  <ListMusic size={40} />
                  <h3>This playlist is gone</h3>
                  <p>It may have been deleted on another device.</p>
                  <button type="button" className="panel-action-btn" onClick={() => setView(VIEWS.LIBRARY)}>
                    Open library
                  </button>
                </div>
              ) : isYouTubeLink ? (
                youTubeResults
              ) : filteredLibrarySongs.length === 0 ? (
                <>
                <div className={youTubeResults ? 'empty-state is-short' : 'empty-state'}>
                  <Music2 size={40} />
                  <h3>{trimmedLibraryQuery ? 'Nothing found' : 'No songs yet'}</h3>
                  <p>
                    {trimmedLibraryQuery
                      ? (selectedPlaylist
                        ? `No songs matching "${trimmedLibraryQuery}" in ${selectedPlaylist.name}.`
                        : route.filter
                          ? `No songs matching "${trimmedLibraryQuery}" in ${filterLabel}.`
                          : catalogueLoading
                            ? 'Searching library and catalogue…'
                            : `No library or catalogue songs matching "${trimmedLibraryQuery}".`)
                      : (route.filter
                        ? `No songs found for ${filterLabel}.`
                        : selectedPlaylist
                          ? 'Hold or right-click a song and choose Add to playlist.'
                          : 'Songs appear here once they are in your Drive.')}
                  </p>
                </div>
                {youTubeResults}
                </>
              ) : (
                <>
                  <VirtualSongGrid
                    songs={filteredLibrarySongs}
                    renderSong={song => renderSongCard(song, null, { isSearch: Boolean(trimmedLibraryQuery), getSongList: getLibrarySongList })}
                  />
                  {youTubeResults}
                </>
              )}
            </>
          );
        })()}

        {view === VIEWS.DUPLICATES && (
          <>
            <header className="page-head">
              <div>
                <h1>Library</h1>
                <p>{libraryStats.duplicates.toLocaleString()} {libraryStats.duplicates === 1 ? 'song' : 'songs'} you marked as duplicate, kept out of your library.</p>
              </div>
              <div className="page-head__tools">
                <div className="search-box">
                  <Search size={18} className="search-box__icon" />
                  <input type="search" placeholder="Find" aria-label="Filter duplicate songs" value={duplicatesFilterQuery} onChange={event => setDuplicatesFilterQuery(event.target.value)} autoComplete="off" />
                </div>
                {removableDuplicateSongs.length > 0 && filteredDuplicateSongs.length > 0 && (
                  <button
                    type="button"
                    className="panel-action-btn panel-action-btn--danger"
                    onClick={handleRemoveAllDuplicates}
                    disabled={isRemovingDuplicates}
                    title={`Remove ${removableDuplicateSongs.length.toLocaleString()} duplicate ${removableDuplicateSongs.length === 1 ? 'track' : 'tracks'} stored in Drive`}
                  >
                    {isRemovingDuplicates ? 'Removing…' : `Remove ${removableDuplicateSongs.length.toLocaleString()} from Drive`}
                  </button>
                )}
              </div>
            </header>
            {libraryTabs}
            {filteredDuplicateSongs.length === 0 ? (
              <div className="empty-state">
                <Copy size={40} />
                <h3>{trimmedDuplicatesQuery ? 'No matching duplicates' : 'No duplicates'}</h3>
                <p>{trimmedDuplicatesQuery ? `No duplicate songs matching "${trimmedDuplicatesQuery}".` : 'Hold or right-click a song and choose Mark as duplicate to move it here.'}</p>
              </div>
            ) : (
              <>
                <VirtualSongGrid
                  songs={filteredDuplicateSongs}
                  renderSong={song => renderSongCard(song, null, { isSearch: Boolean(trimmedDuplicatesQuery), getSongList: getDuplicateSongList })}
                />
              </>
            )}
          </>
        )}

        {view === VIEWS.DELETED && (
          <>
            <header className="page-head">
              <div>
                <h1>Library</h1>
                <p>{deletedSongs.length.toLocaleString()} {deletedSongs.length === 1 ? 'song' : 'songs'} you deleted. Tap one to get it again.</p>
              </div>
              <div className="page-head__tools">
                <div className="search-box">
                  <Search size={18} className="search-box__icon" />
                  <input type="search" placeholder="Find" aria-label="Filter deleted songs" value={deletedFilterQuery} onChange={event => setDeletedFilterQuery(event.target.value)} autoComplete="off" />
                </div>
              </div>
            </header>
            {libraryTabs}
            {filteredDeletedSongs.length === 0 ? (
              <div className="empty-state">
                <Trash2 size={40} />
                <h3>{deletedFilterQuery.trim() ? 'No matching songs' : 'No deleted songs'}</h3>
                <p>{deletedFilterQuery.trim() ? `No deleted songs matching "${deletedFilterQuery.trim()}".` : 'Songs you delete are listed here, so you can get them again.'}</p>
              </div>
            ) : (
              <VirtualSongGrid songs={filteredDeletedSongs} renderSong={song => renderSongCard(song, null, { onPlay: cardGetAgain })} />
            )}
          </>
        )}

        {view === VIEWS.CONSTELLATION && (
          <AsyncBoundary label="Galaxy" variant="inline">
            <Suspense fallback={<div className="view-loading" role="status">Mapping your music…</div>}>
              <ConstellationView
                songs={driveReadySongs}
                libraryStats={libraryStats}
                gemmaVectors={gemmaVectors}
                playbackEvents={canonicalPlaybackEvents}
                likedSongKeys={canonicalLikedKeys}
                currentSong={player.currentSong}
                isPlaying={player.isPlaying}
                isQueueOpen={showQueue}
                onPlaySong={(song) => handlePlaySong(song, driveReadySongs)}
                onPlayGroup={(groupSongs) => groupSongs.length && handlePlaySong(groupSongs[0], groupSongs)}
                onAddToQueue={(song) => { player.addToQueue(song); addToast(`Added "${displayTrackTitle(song.track)}" to queue`); }}
                onAddAllToQueue={list => { list.forEach(song => player.addToQueue(song)); addToast(`Added ${list.length} ${list.length === 1 ? 'song' : 'songs'} to queue`); }}
              />
            </Suspense>
          </AsyncBoundary>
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
            <div className="panel-body">
              <dl className="facts">
                <div><dt>Music folder in Drive</dt><dd>{driveIndexesLoaded ? formatOfflineBytes(driveFolderUsedBytes) : 'Loading…'}</dd></div>
                <div><dt>Drive used</dt><dd>{formatQuota(quotaUsed)}</dd></div>
                <div><dt>Drive free</dt><dd>{formatQuota(quotaFree)}</dd></div>
                <div>
                  <dt>Saved on this device</dt>
                  <dd>{offlineStorageSummary ? `${formatOfflineBytes(offlineStorageSummary.offlineBytes)} of ${formatOfflineBytes(offlineStorageSummary.budget)}, ${offlineStorageSummary.songCount} ${offlineStorageSummary.songCount === 1 ? 'song' : 'songs'}` : 'Loading…'}</dd>
                </div>
                <div><dt>Songs in no playlist</dt><dd>{readyFolderSongs.length.toLocaleString()}</dd></div>
                <div><dt>Playlist songs not in Drive</dt><dd>{missingRequiredSongs.length.toLocaleString()}</dd></div>
                <div><dt>Songs you deleted</dt><dd>{driveDeletedSongs.length.toLocaleString()}{deletedRequiredSongs.length > 0 && `, ${deletedRequiredSongs.length.toLocaleString()} in playlists`}</dd></div>
                <div><dt>Duplicates</dt><dd>{libraryStats.duplicates.toLocaleString()}</dd></div>
                <div><dt>Songs analysed for matching</dt><dd title={soundMatch.title}>{libraryStats.analysed.toLocaleString()} of {libraryStats.ready.toLocaleString()}</dd></div>
              </dl>
              <div className="button-row">
                <button type="button" className="panel-action-btn" onClick={handleReconcileDriveIndex}><RefreshCw size={16} />Recheck Drive</button>
                <button type="button" className="panel-action-btn" onClick={handleExportData}><FileDown size={16} />Export my data</button>
              </div>
            {largestReadySongs.length > 0 && (
              <div className="storage-list">
                <h3>Largest songs</h3>
                {largestReadySongs.map(song => (
                  <button key={song.songKey} type="button" className="storage-list__row" onClick={() => setSongInfo(song)}>
                    <span className="track-row__name"><strong>{displayTrackTitle(song.track)}</strong><small>{song.artist}</small></span>
                    <em>{formatOfflineBytes(song.size)}</em>
                  </button>
                ))}
              </div>
            )}
              <details className="advanced">
                <summary>Sound matching service <ChevronRight size={16} /></summary>
                <p>{soundMatch.label}</p>
                <button type="button" className="panel-action-btn" onClick={() => gemmaFileInputRef.current?.click()}><FileUp size={16} />Import vectors file</button>
                <AsyncBoundary label="Embedding controls" variant="inline">
                  <Suspense fallback={<div className="view-loading" role="status">Loading…</div>}>
                    <GemmaServicePanel
                      librarySongs={allSongs}
                      onSynced={reloadGemmaVectors}
                      status={gemmaServiceStatus}
                      onStatusChange={setGemmaServiceStatus}
                      onConfigChange={() => setGemmaConfigRevision(revision => revision + 1)}
                    />
                  </Suspense>
                </AsyncBoundary>
              </details>
            </div>
          </section>
        </div>
      )}

      {playlistPicker && (
        <div className="modal-backdrop" role="presentation" onClick={() => !playlistPicker.busy && setPlaylistPicker(null)}>
          <section ref={playlistDialogRef} className="playlist-picker" role="dialog" aria-modal="true" aria-label={playlistPicker.song ? 'Manage playlists' : 'Create playlist'} tabIndex={-1} onClick={event => event.stopPropagation()}>
            <div className="panel-header">
              <h2>{playlistPicker.song ? 'Add to playlists' : 'New playlist'}</h2>
              <button data-dialog-autofocus className="icon-btn" onClick={() => setPlaylistPicker(null)} aria-label="Close playlist picker" disabled={playlistPicker.busy}>
                <X size={18} />
              </button>
            </div>
            <form
              className="playlist-picker__form"
              onSubmit={event => {
                event.preventDefault();
                handlePlaylistPickerConfirm();
              }}
            >
              {playlistPicker.song && <><div className="playlist-picker__song">
                <AsyncArtworkImage song={playlistPicker.song} className="playlist-picker__song-art" size={100} sizes="52px" />
                <div>
                  <strong>{displayTrackTitle(playlistPicker.song.track)}</strong>
                  <span>{playlistPicker.song.artist}</span>
                </div>
              </div>
              <div className="playlist-picker__toolbar">
                <input
                  type="search"
                  placeholder="Find a playlist"
                  value={playlistQuery}
                  onChange={event => setPlaylistQuery(event.target.value)}
                  disabled={playlistPicker.busy}
                  aria-label="Find a playlist"
                />
                </div>
              <div className="playlist-picker__bulk-actions">
                <span>{playlistPicker.selectedKeys.length} selected</span>
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => setPlaylistPicker(prev => prev ? {
                    ...prev,
                    validationError: '',
                    selectedKeys: [...new Set([...prev.selectedKeys, ...pickerPlaylists.map(item => item.playlistKey)])],
                  } : prev)}
                  disabled={playlistPicker.busy || pickerPlaylists.length === 0}
                >
                  Select all shown
                </button>
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => setPlaylistPicker(prev => prev ? { ...prev, validationError: '', selectedKeys: [] } : prev)}
                  disabled={playlistPicker.busy || playlistPicker.selectedKeys.length === 0}
                >
                  Clear
                </button>
              </div>
              <div className="playlist-picker__list">
                {pickerPlaylists.map(playlist => {
                  const wasMember = Boolean(playlistPicker.initialKeys?.includes(playlist.playlistKey));
                  const isSelected = playlistPicker.selectedKeys.includes(playlist.playlistKey);
                  const statusLabel = wasMember && isSelected
                    ? 'In playlist'
                    : wasMember && !isSelected
                      ? 'Will remove'
                      : !wasMember && isSelected
                        ? 'Will add'
                        : '';
                  const statusTone = wasMember && !isSelected
                    ? 'remove'
                    : !wasMember && isSelected
                      ? 'add'
                      : 'member';
                  return (
                    <label key={playlist.playlistKey} className={`playlist-picker__option ${isSelected ? 'is-selected' : ''} ${wasMember ? 'is-member' : ''}`}>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={event => {
                          setPlaylistPicker(prev => {
                            if (!prev) return prev;
                            const selected = new Set(prev.selectedKeys);
                            if (event.target.checked) selected.add(playlist.playlistKey);
                            else selected.delete(playlist.playlistKey);
                            return { ...prev, validationError: '', selectedKeys: [...selected] };
                          });
                        }}
                      />
                      <span className="playlist-picker__name">{playlist.name}</span>
                      {statusLabel && <em className={`playlist-picker__badge playlist-picker__badge--${statusTone}`}>{statusLabel}</em>}
                    </label>
                  );
                })}
                {pickerPlaylists.length === 0 && <p className="playlist-picker__empty">No matching playlists. Create one below.</p>}
              </div>
              </>}
              <input
                maxLength={120}
                aria-label="New playlist name"
                aria-describedby={!playlistPickerState.canSave || playlistPicker.validationError ? 'playlist-picker-hint' : undefined}
                className="playlist-picker__new"
                type="text"
                placeholder={playlistPicker.song ? 'Or name a new playlist' : 'Playlist name'}
                value={playlistPicker.newPlaylistName}
                onChange={event => setPlaylistPicker(prev => prev ? { ...prev, validationError: '', newPlaylistName: event.target.value } : prev)}
                disabled={playlistPicker.busy}
              />
              {(playlistPicker.validationError || !playlistPickerState.canSave) && (
                <p
                  id="playlist-picker-hint"
                  className={playlistPicker.validationError ? 'playlist-picker__error' : 'playlist-picker__hint'}
                  role={playlistPicker.validationError ? 'alert' : 'note'}
                >
                  {playlistPicker.validationError || playlistPickerState.hint}
                </p>
              )}
              <button
                type="submit"
                className="btn-primary playlist-picker__save"
                disabled={playlistPicker.busy || !playlistPickerState.canSave}
              >
                {playlistPicker.song
                  ? (playlistPicker.busy ? 'Saving…' : 'Save')
                  : (playlistPicker.busy ? 'Creating…' : 'Create')}
              </button>
            </form>
          </section>
        </div>
      )}

      {route.panel === 'ask' && (
        <AsyncBoundary label="Ask" variant="modal" onDismiss={() => closePanel('ask')}>
          <Suspense fallback={<div className="queue-loading" role="status">Loading…</div>}>
            <AskPanel
              messages={askMessages}
              busy={askBusy}
              suggestions={askSuggestions}
              onSend={sendAsk}
              onPlay={(song, songs) => handlePlaySong(song, songs, { sourceType: 'mix', sourceId: 'ask' })}
              onQueue={songs => { songs.forEach(song => player.addToQueue(song)); addToast(`Added ${songs.length} songs to queue`); }}
              onOpenPlaylist={key => { setSelectedPlaylistKey(key); setPlaylistFilterQuery(''); }}
              onUndo={undoAsk}
              onClose={() => closePanel('ask')}
            />
          </Suspense>
        </AsyncBoundary>
      )}

      {showQueue && (
        <AsyncBoundary label="the Queue panel" variant="modal" onDismiss={() => setShowQueue(false)}>
          <Suspense fallback={<div className="queue-loading" role="status">Loading queue…</div>}>
            <QueuePanel player={player} jobBySongKey={jobBySongKey} onClose={() => setShowQueue(false)} onRetry={handlePrepare} addToast={addToast} />
          </Suspense>
        </AsyncBoundary>
      )}
      {songInfo && (songInfo.songKey ? (
        <SongInfoPanel
          key={songInfo.songKey}
          song={songInfo}
          library={effectiveDriveSongs}
          songsByKey={allSongsByKey}
          listeningMemory={listeningMemoryView}
          onClose={() => setSongInfo(null)}
          onPlay={song => handlePlaySong(song, [song])}
          onPlayNext={song => { player.enqueueNext(song); addToast(`Playing "${displayTrackTitle(song.track)}" next`); }}
          onAddToQueue={song => { player.addToQueue(song); addToast(`Added "${displayTrackTitle(song.track)}" to queue`); }}
          onAddToPlaylist={openPlaylistPicker}
          onReview={song => { setReviewSong(allSongsByKey.get(song.songKey) || song); }}
          onDelete={songInfo.driveFileId && !songInfo.isDeleted && !deletedSongKeySet.has(songInfo.songKey) ? handleDeleteReadySong : undefined}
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
      {stream && (() => {
        const song = stream.songs[stream.index];
        const own = allSongsByKey.get(getSongKey(song));
        return (
          <YouTubeDock
            song={song}
            videoId={readYouTubeLink(song.videoUrl)?.id}
            job={jobBySongKey.get(getSongKey(song))}
            ready={Boolean(own?.driveFileId)}
            saving={streamSaving.has(getSongKey(song))}
            muted={player.muted}
            volume={player.volume}
            hasNext={stream.index < stream.songs.length - 1}
            onNext={() => setStream(current => current && { ...current, index: Math.min(current.index + 1, current.songs.length - 1) })}
            onSave={() => saveStreamToDrive(song)}
            onPlayReady={() => { setStream(null); handlePlaySong(own, [own]); }}
            onClose={() => setStream(null)}
          />
        );
      })()}
      {draggedSong && (
        <div
          className={`drive-drop${draggedSong.over ? ' is-over' : ''}`}
          onDragOver={event => { event.preventDefault(); if (!draggedSong.over) setDraggedSong({ ...draggedSong, over: true }); }}
          onDragLeave={() => setDraggedSong({ ...draggedSong, over: false })}
          onDrop={event => { event.preventDefault(); setDraggedSong(null); saveStreamToDrive(draggedSong.song); }}
        >
          <CloudUpload size={22} /> Drop here to save to Drive
        </div>
      )}
      <PlayerBar
        player={player}
        onToggleLike={handleToggleLike}
        isLiked={likedSongKeys.includes(player.currentSongKey)}
        onGoToArtist={song => goToMetadata('artist', song)}
        onGoToAlbum={song => goToMetadata('album', song)}
        onToggleQueue={() => setShowQueue(open => !open)}
        onOpenSongInfo={setSongInfo}
        onAddToPlaylist={openPlaylistPicker}
        onFileInPlaylist={handleFileInPlaylist}
        playlists={visiblePlaylists}
        playlistPreviews={playlistPreviewSongs}
        details={{ library: effectiveDriveSongs, songsByKey: allSongsByKey, onSave: handleSaveSongMetadata }}
        queueTools={{ jobBySongKey, onRetry: handlePrepare, addToast }}
        onDelete={handleDeleteReadySong}
        onReview={song => setReviewSong(allSongsByKey.get(song.songKey) || song)}
        onPrepare={handlePrepare}
        onOpenEqualizer={() => setIsEqOpen(true)}
        onMoreLikeThis={song => setRecommendationTarget(song)}
        onSearchLibrary={query => {
          setView(VIEWS.LIBRARY);

          setSearchQuery(query);
        }}
      />
      {menuSong && route.panels.includes('actions') && (
        <SongMenu
          key={menuSong.songKey}
          song={menuSong}
          isLiked={likedSongKeySet.has(menuSong.songKey)}
          isDownloading={downloadingKeys.has(menuSong.songKey)}
          onClose={closeSongMenu}
          handlers={{
            ...(songMenu.play && { onPlay: songMenu.play, onPlayNext: cardNext, onAddToQueue: cardQueue }),
            onAddToPlaylist: cardPlaylist, onToggleLike: cardLike, onMoreLikeThis: cardSimilar, onInfo: cardInfo, onGoToArtist: cardArtist, onGoToAlbum: cardAlbum,
            onPrepare: cardPrepare, onReview: cardReview, onDelete: cardDelete,
            ...(duplicateSongKeySet.has(menuSong.songKey) ? { onRestoreDuplicate: cardRestore } : { onMarkDuplicate: cardDuplicate }),
          }}
        />
      )}
      {route.panel === 'confirm' && confirmation && <ConfirmDialog {...confirmation} onClose={() => settleConfirmation(false)} onConfirm={() => settleConfirmation(true)} />}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />

      {isEqOpen && (
        <AsyncBoundary label="Equalizer" variant="modal" onDismiss={() => setIsEqOpen(false)}>
          <Suspense fallback={<div className="modal-overlay"><div className="async-boundary async-boundary--modal" role="status">Loading equalizer…</div></div>}>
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
        </AsyncBoundary>
      )}

      {recommendationTarget && (
        <AsyncBoundary label="Recommendations" variant="modal" onDismiss={() => setRecommendationTarget(null)}>
          <Suspense fallback={null}>
            <RecommendationsModal
              isOpen
              onClose={() => setRecommendationTarget(null)}
              targetSong={recommendationTarget}
              librarySongs={exploreLibrarySongs}
              onRecommendationShown={handleRecommendationShown}
              onPlaySong={song => handlePlaySong(song, [song], { sourceType: 'mix', sourceId: getSongKey(recommendationTarget) })}
              onAddToQueue={song => { player.addToQueue(song); addToast(`Added "${displayTrackTitle(song.track)}" to queue`); }}
            />
          </Suspense>
        </AsyncBoundary>
      )}

      {isTasteProfileOpen && (
        <AsyncBoundary label="Taste Profile" variant="modal" onDismiss={() => setIsTasteProfileOpen(false)}>
          <Suspense fallback={<div className="modal-overlay"><div className="async-boundary async-boundary--modal" role="status">Loading taste profile…</div></div>}>
            <TasteProfileModal
              isOpen
              onClose={() => setIsTasteProfileOpen(false)}
              libraryStats={libraryStats}
              librarySummary={canonicalLibrarySummary}
              listeningMemory={listeningMemoryView}
              songs={exploreLibrarySongs}
              likedSongKeys={canonicalLikedKeys}
              gemmaVectors={gemmaVectors}
              externalHistoryPack={externalHistoryPack}
              personalRankerState={personalRankerState}
              onImportListeningHistory={handleImportListeningHistory}
              onPlayMix={mixSongs => {
                if (!mixSongs.length) return;
                setIsTasteProfileOpen(false);
                handlePlaySong(mixSongs[0], mixSongs, { sourceType: 'mix', sourceId: 'taste-profile' });
              }}
            />
          </Suspense>
        </AsyncBoundary>
      )}

      {playlistToDelete && (
        <AsyncBoundary label="Delete Playlist" variant="modal" onDismiss={() => { if (!isDeletingPlaylist) { setDeletePlaylistError(''); setPlaylistToDelete(null); } }}>
          <Suspense fallback={null}>
            <DeletePlaylistModal
              isOpen={Boolean(playlistToDelete)}
              playlist={playlistToDelete}
              onClose={() => { if (!isDeletingPlaylist) { setDeletePlaylistError(''); setPlaylistToDelete(null); } }}
              onConfirm={handleDeletePlaylist}
              isDeleting={isDeletingPlaylist}
              error={deletePlaylistError}
            />
          </Suspense>
        </AsyncBoundary>
      )}

      <nav className="mobile-nav" aria-label="Mobile navigation">
        {mobilePrimaryNavItems.map(item => (
          <button
            key={item.id}
            type="button"
            className={`mobile-nav__btn${isCurrentNav(item) || (item.id === VIEWS.LIBRARY && view === VIEWS.LIBRARY) ? ' is-current' : ''}`}
            onClick={() => { goTo(item.id); closeMobileMore(); }}
            aria-current={isCurrentNav(item) ? 'page' : undefined}
          >
            <item.icon size={22} />
            {item.label}
          </button>
        ))}
        <button
          type="button"
          className={`mobile-nav__btn${mobileMoreActive ? ' is-current' : ''}`}
          onClick={() => setIsMobileMoreOpen(true)}
          aria-expanded={isMobileMoreOpen}
          aria-haspopup="dialog"
          aria-label="More navigation options"
        >
          <Menu size={22} />
          More
          {activeDownloads > 0 && <i className="mobile-nav__dot" />}
        </button>
      </nav>
      <PhoneSheet open={isMobileMoreOpen} title="More" onClose={closeMobileMore}>
        <div className="more-list">
          {[
            { icon: Download, label: 'Downloads', note: activeDownloads ? `${activeDownloads.toLocaleString()} in progress` : '', run: () => goTo(VIEWS.DOWNLOADS) },
            { icon: UserRound, label: 'Your taste', run: () => setIsTasteProfileOpen(true) },
            { icon: Sliders, label: 'Equalizer', note: player.eqEnabled ? 'On' : 'Off', run: () => setIsEqOpen(true) },
            { icon: HardDrive, label: 'Storage', run: () => setShowStoragePanel(true) },
            { icon: FolderPlus, label: isImporting ? 'Importing…' : 'Import music', disabled: isImporting, run: () => fileInputRef.current?.click() },
            { icon: RefreshCw, label: 'Refresh', note: 'Get the newest version', disabled: isImporting, run: handleRefreshApp },
          ].map(({ icon: Icon, label, note, disabled, run }) => (
            <button key={label} type="button" className="more-list__row" disabled={disabled} onClick={() => { closeMobileMore(); run(); }}>
              <Icon size={21} />
              <span>{label}</span>
              {note && <small>{note}</small>}
              <ChevronRight size={18} className="more-list__go" />
            </button>
          ))}
          <div className="more-list__foot">
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
            {canSignOut && (
              <button type="button" className="panel-action-btn" onClick={() => { closeMobileMore(); signOut(); }} disabled={isAuthorizing}>
                <LogOut size={17} /> Sign out
              </button>
            )}
          </div>
        </div>
      </PhoneSheet>
    </div>
    </SongMenuContext.Provider>
  );
}

export default App;
