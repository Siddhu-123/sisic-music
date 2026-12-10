import { useState, useEffect, useRef, useCallback } from 'react';
import { driveService } from '../services/GoogleDriveService';
import { workerAuthMessageAction } from '../services/driveAuth';
import { syncLibraryToDb, requestPersistentStorage } from '../db';
import {
  checkServerSession,
  getStoredRefreshToken,
  isAuthBackendAvailable,
  isSameOriginAuthAvailable,
  startTopLevelLogin,
} from '../services/cloudflareAuth';
import { clearAgentTestSession, isAgentTestSessionActive } from '../services/agentTestAuth';

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID?.trim() || '';
export const SPOTIFY_JSON_FILE_ID = import.meta.env.VITE_SPOTIFY_JSON_FILE_ID?.trim() || '';
export const DRIVE_FOLDER_ID = import.meta.env.VITE_DRIVE_FOLDER_ID?.trim() || '';
const RECONNECT_MESSAGE = 'Drive connection paused. Reconnect to continue syncing and streaming.';
const TEST_SESSION_MESSAGE = 'Agent test session active (Drive not connected).';
const DEV_UI_PREVIEW = import.meta.env.DEV && new URLSearchParams(window.location.search).has('ui-preview');
// Keep the bypass and its configured token out of production bundles.
const AGENT_TEST_SESSION = import.meta.env.DEV && isAgentTestSessionActive(
  import.meta.env.VITE_AGENT_TEST_TOKEN?.trim() || '',
  import.meta.env.VITE_AGENT_TEST_TOKEN_SHA256?.trim() || '',
);
const BYPASS_LOGIN_GATE = DEV_UI_PREVIEW || AGENT_TEST_SESSION;

const REQUIRED_CONFIG = {
  VITE_GOOGLE_CLIENT_ID: CLIENT_ID,
  VITE_SPOTIFY_JSON_FILE_ID: SPOTIFY_JSON_FILE_ID,
  VITE_DRIVE_FOLDER_ID: DRIVE_FOLDER_ID,
};

let googleIdentityScriptPromise;

function loadGoogleIdentityServices() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (googleIdentityScriptPromise) return googleIdentityScriptPromise;
  googleIdentityScriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-google-identity-services]');
    const script = existing || document.createElement('script');
    script.async = true;
    script.defer = true;
    script.src = 'https://accounts.google.com/gsi/client';
    script.dataset.googleIdentityServices = 'true';
    script.addEventListener('load', resolve, { once: true });
    script.addEventListener('error', () => {
      googleIdentityScriptPromise = null;
      script.remove();
      reject(new Error('Google sign-in could not load. Check your connection and try again.'));
    }, { once: true });
    if (!existing) document.head.appendChild(script);
  });
  return googleIdentityScriptPromise;
}

function scheduleIdle(callback, timeout = 1400) {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(callback, { timeout });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(callback, Math.min(timeout, 800));
  return () => window.clearTimeout(id);
}

function getMissingConfig() {
  return Object.entries(REQUIRED_CONFIG)
    .filter(([, value]) => !value)
    .map(([key]) => key);
}

export function getAuthSetupStatus() {
  const missing = getMissingConfig();
  return {
    missing,
    ready: missing.length === 0,
    hasClientId: Boolean(CLIENT_ID),
    hasDriveFolder: Boolean(DRIVE_FOLDER_ID),
    hasLibraryFile: Boolean(SPOTIFY_JSON_FILE_ID),
    hasAuthWorker: isAuthBackendAvailable(),
    hasOptionHAuth: isSameOriginAuthAvailable(),
    hasStoredRefreshToken: Boolean(getStoredRefreshToken()),
  };
}

function missingConfigMessage(missing = getMissingConfig()) {
  return missing.length > 0 ? `Missing required config: ${missing.join(', ')}.` : '';
}

function readInitialAuthError() {
  try {
    const authErr = new URL(window.location.href).searchParams.get('auth_error');
    return authErr ? `Google sign-in returned: ${authErr.replace(/_/g, ' ')}` : '';
  } catch {
    return '';
  }
}

export function useAuth() {
  const [isAuthenticated, setIsAuthenticated] = useState(() => driveService.isAuthenticated);
  const [hasAuthorizedSession, setHasAuthorizedSession] = useState(() => driveService.hasAuthorizedSession || BYPASS_LOGIN_GATE || Boolean(getStoredRefreshToken()));
  const [isAuthorizing, setIsAuthorizing] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState('');
  const [signedOutExplicitly, setSignedOutExplicitly] = useState(false);
  const [error, setError] = useState(() => (AGENT_TEST_SESSION
    ? (driveService.isAuthenticated ? '' : TEST_SESSION_MESSAGE)
    : (readInitialAuthError() || missingConfigMessage()
      || ((driveService.hasAuthorizedSession || DEV_UI_PREVIEW || Boolean(getStoredRefreshToken())) && !driveService.isAuthenticated ? RECONNECT_MESSAGE : ''))));
  const hasSyncedOnMount = useRef(false);
  const librarySyncPromise = useRef(null);

  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('auth_error')) {
        url.searchParams.delete('auth_error');
        window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
      }
    } catch {
      // Ignore malformed location URLs
    }

    const missing = getMissingConfig();
    if (missing.length > 0 && !isSameOriginAuthAvailable()) return undefined;
    // Automated test sessions intentionally run without Drive auth unless the user explicitly reconnects.
    if (AGENT_TEST_SESSION && !driveService.isAuthenticated) {
      return undefined;
    }

    const backendAvailable = isAuthBackendAvailable();
    const shouldAttemptSilentRestore = backendAvailable || driveService.hasAuthorizedSession || Boolean(getStoredRefreshToken());
    if (!shouldAttemptSilentRestore) return undefined;
    let cancelled = false;
    const restoreSessionFromBackend = async () => {
      if (!backendAvailable || driveService.isAuthenticated || navigator.onLine === false) return false;
      let canRefresh = Boolean(driveService.hasAuthorizedSession || getStoredRefreshToken());
      if (isSameOriginAuthAvailable()) {
        const session = await checkServerSession();
        canRefresh = Boolean(session?.authenticatedSession);
        if (canRefresh && !cancelled) {
          setHasAuthorizedSession(true);
          setSignedOutExplicitly(false);
        }
      }
      if (!canRefresh) return false;
      const refreshed = await driveService.refreshTokenSilently();
      if (refreshed && !cancelled) {
        setIsAuthenticated(true);
        setHasAuthorizedSession(true);
        setSignedOutExplicitly(false);
        setError('');
        driveService.syncTokenToServiceWorker();
        return true;
      }
      return false;
    };

    // Check Option H HttpOnly session immediately on mount to avoid a LoginScreen flash after redirect.
    if (backendAvailable && isSameOriginAuthAvailable() && !driveService.isAuthenticated && navigator.onLine !== false) {
      restoreSessionFromBackend().catch(() => {});
    }

    const init = async () => {
      try {
        if (!isSameOriginAuthAvailable()) {
          if (await restoreSessionFromBackend()) return;
        } else {
          // Option H signs in with a top-level redirect and restores through the session cookie
          // (above). A GIS popup token here would race it and never be backed by the vault.
          return;
        }

        if (!CLIENT_ID) return;
        await loadGoogleIdentityServices();
        if (cancelled) return;
        driveService.initTokenClient(CLIENT_ID);
        driveService.syncTokenToServiceWorker();
        if (driveService.hasAuthorizedSession && !driveService.isAuthenticated && navigator.onLine !== false) {
          driveService.requestToken({ prompt: '' })
            .then(() => {
              if (cancelled) return;
              setIsAuthenticated(true);
              setHasAuthorizedSession(true);
              setError('');
            })
            .catch(() => {
              // Silent restore is best-effort. The reconnect action remains
              // available when Google requires user interaction.
            });
        }
      } catch (error) {
        if (!cancelled && navigator.onLine !== false) {
          setError(error instanceof Error ? error.message : 'Google sign-in could not load.');
        }
      }
    };
    const cancel = scheduleIdle(init);
    return () => {
      cancelled = true;
      cancel();
    };
  }, []);

  useEffect(() => {
    const unsubscribe = driveService.subscribeAuthRequired(() => {
      setIsAuthenticated(false);
      setHasAuthorizedSession(true);
      setError(RECONNECT_MESSAGE);
      setSyncStatus('');
    });

    const handleServiceWorkerMessage = async event => {
      const action = workerAuthMessageAction(event.data, {
        isAuthenticated: driveService.isAuthenticated,
        tokenVersion: driveService.tokenVersion,
      });
      if (event.data?.type === 'SISIC_DRIVE_TOKEN_REFRESH') {
        const refreshed = await driveService.refreshTokenSilently().catch(() => false);
        if (refreshed) driveService.syncTokenToServiceWorker(event.source);
      } else if (action === 'sync-token') {
        driveService.syncTokenToServiceWorker(event.source);
      } else if (action === 'reauthorize' || (event.data?.type === 'SISIC_DRIVE_AUTH_ERROR'
        && (!event.data.tokenVersion || event.data.tokenVersion === driveService.tokenVersion))) {
        driveService.requireAuthentication(new Error(event.data.message || 'Google Drive authorization ended.'));
      } else if (event.data?.type === 'SISIC_DRIVE_TOKEN_REQUEST' && driveService.hasAuthorizedSession && navigator.onLine !== false) {
        const refreshed = await driveService.refreshTokenSilently().catch(() => false);
        if (refreshed && driveService.isAuthenticated) {
          setIsAuthenticated(true);
          setError('');
          driveService.syncTokenToServiceWorker(event.source);
        }
      }
    };
    const handleStoredToken = () => {
      if (!driveService.adoptStoredToken()) return;
      setIsAuthenticated(true);
      setHasAuthorizedSession(true);
      setError('');
    };
    const handleControllerChange = () => {
      driveService.syncTokenToServiceWorker();
    };
    navigator.serviceWorker?.addEventListener('message', handleServiceWorkerMessage);
    navigator.serviceWorker?.addEventListener('controllerchange', handleControllerChange);
    window.addEventListener('storage', handleStoredToken);

    return () => {
      unsubscribe();
      navigator.serviceWorker?.removeEventListener('message', handleServiceWorkerMessage);
      navigator.serviceWorker?.removeEventListener('controllerchange', handleControllerChange);
      window.removeEventListener('storage', handleStoredToken);
    };
  }, []);

  useEffect(() => {
    if (!isAuthBackendAvailable()) return undefined;

    const refreshIfStale = async () => {
      if (navigator.onLine === false) return;
      const expiringSoon = !driveService.isAuthenticated
        || (driveService.tokenExpiry && (driveService.tokenExpiry - Date.now() < 120_000));
      if (!expiringSoon) return;
      if (isSameOriginAuthAvailable()) {
        const session = await checkServerSession();
        if (!session?.authenticatedSession) return;
      } else if (!(driveService.hasAuthorizedSession || getStoredRefreshToken())) {
        return;
      }
      const refreshed = await driveService.refreshTokenSilently();
      if (refreshed) {
        setIsAuthenticated(true);
        setHasAuthorizedSession(true);
        setSignedOutExplicitly(false);
        setError('');
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') refreshIfStale().catch(() => {});
    };
    const handleOnline = () => { refreshIfStale().catch(() => {}); };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleOnline);
    window.addEventListener('online', handleOnline);

    let timer;
    let stopped = false;
    const scheduleRefresh = () => {
      if (stopped || !driveService.tokenExpiry) return;
      const delay = Math.max(1000, driveService.tokenExpiry - Date.now() - 120_000);
      timer = window.setTimeout(async () => {
        const refreshed = await driveService.refreshTokenSilently().catch(() => false);
        if (stopped) return;
        if (refreshed) {
          setIsAuthenticated(true);
          setError('');
          scheduleRefresh();
        } else if (!driveService.isAuthenticated && navigator.onLine !== false) {
          driveService.requireAuthentication(new Error('Google Drive authorization ended.'));
        } else {
          timer = window.setTimeout(scheduleRefresh, 30_000);
        }
      }, delay);
    };
    if (isAuthenticated) scheduleRefresh();

    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleOnline);
      window.removeEventListener('online', handleOnline);
      if (timer) window.clearTimeout(timer);
    };
  }, [isAuthenticated]);

  const syncLibrary = useCallback(() => {
    if (librarySyncPromise.current) return librarySyncPromise.current;
    const run = (async () => {
    setError('');
    if (!SPOTIFY_JSON_FILE_ID) {
      setError('Missing required config: VITE_SPOTIFY_JSON_FILE_ID.');
      return null;
    }

    setIsSyncing(true);
    setSyncStatus('Fetching library from Drive...');
    try {
      const data = await driveService.fetchSpotifyLibrary(SPOTIFY_JSON_FILE_ID);
      // The Spotify export belongs to whoever owns the file. Other accounts get the
      // song catalogue but not the owner's likes, playlists or history. If the
      // ownership check fails, keep the previous behaviour (link playlists).
      const ownsSpotifyExport = await driveService.isFolderOwnedByMe(SPOTIFY_JSON_FILE_ID).catch(() => true);
      const membership = name => (ownsSpotifyExport ? name : undefined);
      const allSongs = [];

      (data.saved_tracks || []).forEach(track => {
        allSongs.push({ ...track, playlistName: membership('Liked Songs'), source: 'spotify' });
      });

      (data.playlists || []).forEach(playlist => {
        (playlist.tracks || []).forEach(track => {
          allSongs.push({ ...track, playlistName: membership(playlist.playlist_name), source: 'spotify' });
        });
      });

      (data.history_tracks || []).forEach(track => {
        allSongs.push({ ...track, playlistName: membership('Listening History'), source: 'spotify-history' });
      });

      const result = await syncLibraryToDb(allSongs);
      setSyncStatus(
        `Synced ${result.totalSongs} tracks across ${result.playlistLinks} playlist links (${result.added} new, ${result.updated} updated).`
      );
      return result;
    } catch (e) {
      console.error('Sync failed:', e);
      let message = e instanceof Error ? e.message : 'Sync failed.';
      if (message.includes('Spotify library file failed: Drive API 404')) {
        message = 'Spotify library file was not found for this Google account. Check VITE_SPOTIFY_JSON_FILE_ID, sign in with the Drive account that owns the file, or share spotify_data.json with that account.';
      }
      setError(message);
      setSyncStatus('Sync failed.');
      return null;
    } finally {
      setIsSyncing(false);
    }
    })();
    librarySyncPromise.current = run;
    run.finally(() => { if (librarySyncPromise.current === run) librarySyncPromise.current = null; });
    return run;
  }, []);

  const login = useCallback(async () => {
    setSignedOutExplicitly(false);
    setIsAuthorizing(true);
    try {
      setError('');
      if (isSameOriginAuthAvailable()) {
        const currentPath = `${window.location.pathname || '/'}${window.location.search || ''}`;
        startTopLevelLogin({
          prompt: 'select_account',
          returnTo: currentPath,
        });
        return;
      }

      const missing = getMissingConfig();
      if (missing.length > 0) {
        setError(missingConfigMessage(missing));
        return;
      }
      if (!driveService.tokenClient) {
        await loadGoogleIdentityServices();
        driveService.initTokenClient(CLIENT_ID);
      }
      // A user-initiated reconnect may need an account picker or consent;
      // silent mode is reserved for the automatic refresh restore above.
      await driveService.requestToken({ prompt: driveService.hasAuthorizedSession ? 'select_account' : 'consent' });
      hasSyncedOnMount.current = true;
      setIsAuthenticated(true);
      setHasAuthorizedSession(true);
      setError('');
      await requestPersistentStorage();
      await syncLibrary();
    } catch (e) {
      console.error('Login failed:', e);
      setError(e instanceof Error ? e.message : 'Login failed.');
    } finally {
      setIsAuthorizing(false);
    }
  }, [syncLibrary]);

  const logout = useCallback(async () => {
    setIsAuthorizing(true);
    try {
      if (import.meta.env.DEV) clearAgentTestSession();
      const res = await driveService.logout();
      setIsAuthenticated(false);
      setHasAuthorizedSession(false);
      setSignedOutExplicitly(true);
      setSyncStatus('');
      setError(res?.warning || '');
    } finally {
      setIsAuthorizing(false);
    }
  }, []);

  useEffect(() => {
    if (isAuthenticated && !hasSyncedOnMount.current && !isSyncing) {
      const cancel = scheduleIdle(() => { hasSyncedOnMount.current = true; syncLibrary(); }, 1800);
      return cancel;
    }
    return undefined;
  }, [isAuthenticated, isSyncing, syncLibrary]);

  return { isAuthenticated, hasAuthorizedSession, isTestSession: AGENT_TEST_SESSION, signedOutExplicitly, isAuthorizing, isSyncing, syncStatus, error, login, logout, syncLibrary, setupStatus: getAuthSetupStatus() };
}
