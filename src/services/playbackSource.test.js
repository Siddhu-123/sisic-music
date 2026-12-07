import test from 'node:test';
import assert from 'node:assert/strict';
import { isRealListen, isVerificationFresh, rememberVerification, resolvePlaybackUrl } from './playbackSource.js';
import { driveService } from './GoogleDriveService.js';

test('real listens depend on played seconds and duration, not position', () => {
  assert.equal(isRealListen({ playedSeconds: 2, duration: 200, progress: 99 }, 30, 0.5), false);
  assert.equal(isRealListen({ playedSeconds: 30, duration: 200, progress: 10 }, 30, 0.5), true);
  assert.equal(isRealListen({ playedSeconds: 5, duration: 10 }, 30, 0.5), true);
});

test('verification cache expires and remains bounded', () => {
  const cache = new Map();
  rememberVerification(cache, 'a', 100, 2);
  rememberVerification(cache, 'b', 200, 2);
  assert.equal(isVerificationFresh(cache, 'a', 109, 10), true);
  assert.equal(isVerificationFresh(cache, 'a', 110, 10), false);
  rememberVerification(cache, 'c', 300, 2);
  assert.equal(cache.has('a'), false);
  cache.delete('c');
  assert.equal(isVerificationFresh(cache, 'c', 301), false);
});

test('playback prefers valid complete cached audio before Drive authentication, even offline', async () => {
  const previousCaches = globalThis.caches;
  const previousNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: false },
  });
  globalThis.caches = {
    async open(name) {
      return {
        async match(url) {
          return name === 'sisic-offline-audio-v1' && url.endsWith('/offline-audio/file-1')
            ? new Response('audio', { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '5' } })
            : undefined;
        },
      };
    },
  };
  try {
    assert.equal(await resolvePlaybackUrl({ driveFileId: 'file-1' }), 'http://localhost/offline-audio/file-1');
  } finally {
    if (previousCaches === undefined) delete globalThis.caches;
    else globalThis.caches = previousCaches;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: previousNav });
  }
});

test('playback rejects broken offline copies and falls back cleanly without auth errors when offline', async () => {
  const previousCaches = globalThis.caches;
  const previousNav = globalThis.navigator;
  const stores = new Map();
  globalThis.caches = {
    async open(name) {
      if (!stores.has(name)) {
        const entries = new Map();
        stores.set(name, {
          async match(key) { return entries.get(String(key))?.clone(); },
          async put(key, response) { entries.set(String(key), response.clone()); },
          async delete(key) { return entries.delete(String(key)); },
          async keys() { return [...entries.keys()]; },
        });
      }
      return stores.get(name);
    },
  };

  let refreshCalls = 0;
  let authRequiredCalls = 0;
  const origRefresh = driveService.refreshTokenSilently;
  const origRequire = driveService.requireAuthentication;
  const origHasAuth = Object.getOwnPropertyDescriptor(driveService, 'hasAuthorizedSession');
  driveService.refreshTokenSilently = async () => { refreshCalls += 1; return false; };
  driveService.requireAuthentication = () => { authRequiredCalls += 1; };
  Object.defineProperty(driveService, 'hasAuthorizedSession', { configurable: true, get: () => true });

  try {
    const audio = await caches.open('sisic-offline-audio-v1');
    // Put an HTML error page pretending to be offline audio.
    await audio.put('http://localhost/offline-audio/bad-type', new Response('<html>err</html>', {
      headers: { 'Content-Type': 'text/html' },
    }));
    // Put a truncated audio response.
    await audio.put('http://localhost/offline-audio/truncated', new Response('ab', {
      headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '10' },
    }));

    // Online + unauthenticated falls back cleanly from broken offline copy to AuthenticationError.
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });
    await assert.rejects(resolvePlaybackUrl({ driveFileId: 'bad-type' }), err => err.name === 'AuthenticationError');
    assert.equal(await audio.match('http://localhost/offline-audio/bad-type'), undefined);
    assert.equal(refreshCalls, 1);
    assert.equal(authRequiredCalls, 1);

    // Offline + expired token rejects uncached/truncated track with OfflineError without calling Drive refresh/auth.
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
    await assert.rejects(resolvePlaybackUrl({ driveFileId: 'truncated' }), err => err.name === 'OfflineError');
    assert.equal(await audio.match('http://localhost/offline-audio/truncated'), undefined);
    assert.equal(refreshCalls, 1);
    assert.equal(authRequiredCalls, 1);
  } finally {
    driveService.refreshTokenSilently = origRefresh;
    driveService.requireAuthentication = origRequire;
    if (origHasAuth) Object.defineProperty(driveService, 'hasAuthorizedSession', origHasAuth);
    else delete driveService.hasAuthorizedSession;
    if (previousCaches === undefined) delete globalThis.caches;
    else globalThis.caches = previousCaches;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: previousNav });
  }
});
