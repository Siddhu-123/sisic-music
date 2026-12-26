import { driveService } from './GoogleDriveService.js';
import { getDriveAppBaseUrl, getDriveStreamWorkerUrl, isAudioStreamResponse, isDriveStreamWorker, streamFailureMessage } from './driveStream.js';
import { isAgentTestSessionActive } from './agentTestAuth.js';
import { createSynthWavUrl } from './testLibrarySeed.js';
import { getOfflinePlaybackUrl } from './offlineService.js';
import { displayTrackTitle } from './titleClean.js';

export function isRealListen({ playedSeconds, duration }, seconds, fraction) {
  return duration > 0 && Number.isFinite(playedSeconds)
    && playedSeconds >= Math.min(seconds, duration * fraction);
}

export function rememberVerification(cache, key, now = Date.now(), limit = 500) {
  cache.delete(key);
  cache.set(key, now);
  while (cache.size > limit) cache.delete(cache.keys().next().value);
}

export function isVerificationFresh(cache, key, now = Date.now(), ttl = 30 * 60 * 1000) {
  return cache.has(key) && now - cache.get(key) < ttl;
}

const STREAM_WORKER_READY_TIMEOUT_MS = 5000;
const STREAM_TOKEN_READY_TIMEOUT_MS = 2500;
async function waitForStreamWorker(signal) {
  signal?.throwIfAborted();
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return null;
  const baseUrl = import.meta.env.BASE_URL || './';
  const appBase = getDriveAppBaseUrl(baseUrl, window.location.href);
  const expectedWorkerUrl = getDriveStreamWorkerUrl(baseUrl, window.location.href);
  const currentStreamWorker = () => {
    const controller = navigator.serviceWorker.controller;
    return isDriveStreamWorker(controller, expectedWorkerUrl) ? controller : null;
  };

  const controlledWorker = currentStreamWorker();
  if (controlledWorker) return controlledWorker;

  try {
    const registration = await navigator.serviceWorker.register(expectedWorkerUrl, { scope: appBase.pathname });
    registration.update().catch(() => {});
    if (currentStreamWorker()) return currentStreamWorker();

    return await new Promise(resolve => {
      let settled = false;
      let timeout = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timeout !== null) window.clearTimeout(timeout);
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
        signal?.removeEventListener('abort', finish);
        resolve(currentStreamWorker());
      };
      const onControllerChange = () => {
        if (currentStreamWorker()) finish();
      };
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted) { finish(); return; }
      timeout = window.setTimeout(finish, STREAM_WORKER_READY_TIMEOUT_MS);
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
      navigator.serviceWorker.ready.then(() => {
        if (currentStreamWorker()) finish();
      }).catch(() => {});
      if (currentStreamWorker()) finish();
    });
  } catch {
    return null;
  }
}

async function syncDriveStreamWorkerToken(worker, signal) {
  signal?.throwIfAborted();
  if (!worker || !driveService.isAuthenticated || typeof window === 'undefined') return false;
  const expectedTokenVersion = driveService.tokenVersion;

  return await new Promise(resolve => {
    let settled = false;
    let timeout = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (timeout !== null) window.clearTimeout(timeout);
      navigator.serviceWorker.removeEventListener('message', onMessage);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish(false);
    const onMessage = event => {
      if (event.data?.type !== 'SISIC_DRIVE_TOKEN_READY') return;
      if (expectedTokenVersion && event.data.tokenVersion !== expectedTokenVersion) return;
      finish(true);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) { finish(false); return; }
    navigator.serviceWorker.addEventListener('message', onMessage);
    if (!driveService.syncTokenToServiceWorker(worker)) {
      finish(false);
      return;
    }
    timeout = window.setTimeout(() => finish(false), STREAM_TOKEN_READY_TIMEOUT_MS);
  });
}

async function probeDriveStream(streamUrl, signal) {
  try {
    const response = await fetch(streamUrl, {
      cache: 'no-store',
      signal,
      headers: { Range: 'bytes=0-0' },
    });
    const ready = isAudioStreamResponse(response);
    const message = ready ? '' : streamFailureMessage(response);
    try {
      await response.body?.cancel?.();
    } catch {
      // The response was already consumed or does not expose a cancelable body.
    }
    return { ready, message };
  } catch {
    return {
      ready: false,
      message: 'The Drive stream could not be reached. Check your connection and try again.',
    };
  }
}

export async function resolveDrivePlaybackUrl(song, signal) {
  signal?.throwIfAborted();
  if (!song?.driveFileId) throw new Error(`“${displayTrackTitle(song?.track) || 'This song'}” is not in Drive yet. Your Mac has the request.`);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw Object.assign(
      new Error('You are offline. Save this track offline or reconnect to stream.'),
      { name: 'OfflineError' },
    );
  }
  if (!driveService.isAuthenticated && driveService.hasAuthorizedSession) {
    await driveService.refreshTokenSilently?.().catch(() => false);
    signal?.throwIfAborted();
  }
  if (!driveService.isAuthenticated) {
    const error = Object.assign(new Error('Reconnect Google Drive to continue streaming.'), { name: 'AuthenticationError' });
    driveService.requireAuthentication(error);
    throw error;
  }
  const worker = await waitForStreamWorker(signal);
  signal?.throwIfAborted();
  if (!worker) throw new Error('Drive streaming is not ready. Reload the app once, then try again.');
  const streamUrl = driveService.getAudioStreamUrl(song.driveFileId);
  const tokenReady = await syncDriveStreamWorkerToken(worker, signal);
  signal?.throwIfAborted();
  if (!tokenReady) {
    const probe = await probeDriveStream(streamUrl, signal);
    signal?.throwIfAborted();
    if (!probe.ready) throw new Error(probe.message);
  }
  return streamUrl;
}

/** Has the stream worker fetch the first quarter megabyte of a song, so it can start at once on a locked phone. */
export function warmStart(url, signal) {
  if (!/\/stream\/[^/?]+$/.test(url)) return;
  fetch(`${url}?part`, { signal, headers: { Range: 'bytes=0-262143' } }).then(response => response.arrayBuffer()).catch(() => {});
}

export async function resolvePlaybackUrl(song, signal) {
  signal?.throwIfAborted();
  if (song?.isTestTrack && typeof window !== 'undefined' && import.meta.env.DEV
    && isAgentTestSessionActive(import.meta.env.VITE_AGENT_TEST_TOKEN, import.meta.env.VITE_AGENT_TEST_TOKEN_SHA256)) {
    if (song.testAudioUrl) {
      return new URL(song.testAudioUrl, window.location.href).href;
    }
    return createSynthWavUrl(song.testFreqHz || 220);
  }
  if (!song?.driveFileId) throw new Error(`“${displayTrackTitle(song?.track) || 'This song'}” is not in Drive yet. Your Mac has the request.`);
  const offlineUrl = await getOfflinePlaybackUrl(song).catch(() => null);
  signal?.throwIfAborted();
  if (offlineUrl) {
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      const worker = await waitForStreamWorker(signal);
      signal?.throwIfAborted();
      if (worker) return offlineUrl;
      if (navigator.onLine === false) {
        throw new Error('Offline playback requires the service worker to be active. Reload once to activate it.');
      }
    } else {
      return offlineUrl;
    }
  }
  return resolveDrivePlaybackUrl(song, signal);
}
