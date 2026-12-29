const MAX_FILE_METADATA_ENTRIES = 128;
const TOKEN_REQUEST_TIMEOUT_MS = 2500;
const TOKEN_REQUEST_RETRY_MS = 600;

let driveAccessToken = '';
let driveTokenVersion = '';
let cookieRefreshPromise = null;
// Whose token this is, and whether the pages have signed out. Kept, because the browser stops and restarts this worker.
const SESSION_CACHE = 'sisic-stream-session-v1';
const MAX_ENDED_SESSIONS = 20;
let session = null; // { ended, account, name, over: names of sessions no page may bring back }
let sessionLoading = null;
let sessionRound = 0;
let tokenRequestPromise = null;
const fileMetadataCache = new Map();
const tokenWaiters = new Set();

async function readSession() {
  if (session) return session;
  sessionLoading ||= (async () => {
    let kept = null;
    try { kept = await (await (await caches.open(SESSION_CACHE)).match('./session'))?.json(); } catch { /* nothing kept */ }
    session = { ended: false, account: '', name: '', over: [], ...kept };
  })();
  await sessionLoading;
  return session;
}

/** Runs what a page's message asks for once it is known which sessions are over, one message after the other. */
function withSession(work) {
  return session ? work() : readSession().then(work);
}

function changeSession(next) {
  if (JSON.stringify(session) === JSON.stringify(next)) return null;
  session = next;
  sessionRound += 1;
  cookieRefreshPromise = null;
  if (typeof caches === 'undefined') return null;
  return caches.open(SESSION_CACHE).then(cache => cache.put('./session', new Response(JSON.stringify(next)))).catch(() => {});
}

async function refreshTokenViaSessionCookie() {
  if (cookieRefreshPromise) return await cookieRefreshPromise;
  if (typeof fetch !== 'function' || !self.location?.origin) return false;
  const round = sessionRound;
  const refresh = (async () => {
    try {
      const { ended, account } = await readSession();
      if (ended || round !== sessionRound) return false;
      const refreshUrl = new URL('./api/auth/refresh', self.location.href).toString();
      const response = await fetch(refreshUrl, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Sisic-SW': '1',
        },
        body: '{}',
      });
      if (!response?.ok) return false;
      const data = await response.json().catch(() => null);
      const nextToken = typeof data?.access_token === 'string' ? data.access_token.trim() : '';
      if (!nextToken || nextToken.length > 4096) return false;
      // Signed out, or another account's turn, while this was on its way.
      if (round !== sessionRound || (account && data.account !== undefined && (data.account || 'none') !== account)) return false;
      const nextVersion = `sw-${Date.now()}`;
      if (nextToken !== driveAccessToken) fileMetadataCache.clear();
      driveAccessToken = nextToken;
      driveTokenVersion = nextVersion;
      tokenWaiters.forEach(resolve => resolve(true));
      return true;
    } catch {
      return false;
    } finally {
      if (cookieRefreshPromise === refresh) cookieRefreshPromise = null;
    }
  })();
  cookieRefreshPromise = refresh;
  return await refresh;
}

function rememberFileMetadata(fileId, metadata) {
  fileMetadataCache.delete(fileId);
  fileMetadataCache.set(fileId, metadata);
  while (fileMetadataCache.size > MAX_FILE_METADATA_ENTRIES) {
    fileMetadataCache.delete(fileMetadataCache.keys().next().value);
  }
  return metadata;
}

async function requestDriveToken() {
  if (driveAccessToken) return true;
  if (tokenRequestPromise) return await tokenRequestPromise;
  tokenRequestPromise = (async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!clients.length) return false;
    let retryTimer = null;
    let timeout = null;
    const result = new Promise(resolve => {
      const waiter = tokenAvailable => {
        clearTimeout(timeout);
        clearTimeout(retryTimer);
        tokenWaiters.delete(waiter);
        resolve(tokenAvailable);
      };
      timeout = setTimeout(() => waiter(false), TOKEN_REQUEST_TIMEOUT_MS);
      // Locked iOS Safari pages can take >350ms to thaw their event loop and respond.
      retryTimer = setTimeout(() => {
        if (!driveAccessToken) {
          clients.forEach(client => client.postMessage({ type: 'SISIC_DRIVE_TOKEN_REQUEST' }));
        }
      }, TOKEN_REQUEST_RETRY_MS);
      tokenWaiters.add(waiter);
    });
    clients.forEach(client => client.postMessage({ type: 'SISIC_DRIVE_TOKEN_REQUEST' }));
    return await result;
  })().finally(() => {
    tokenRequestPromise = null;
  });
  return await tokenRequestPromise;
}

async function refreshRejectedToken(failedVersion) {
  if (failedVersion !== driveTokenVersion && driveAccessToken) return true;
  if (await refreshTokenViaSessionCookie()) return true;
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (!clients.length) return false;
  return await new Promise(resolve => {
    let timeout;
    const waiter = available => {
      if (available && driveTokenVersion === failedVersion) return;
      clearTimeout(timeout);
      tokenWaiters.delete(waiter);
      resolve(available);
    };
    tokenWaiters.add(waiter);
    timeout = setTimeout(() => { tokenWaiters.delete(waiter); resolve(false); }, TOKEN_REQUEST_TIMEOUT_MS);
    clients.forEach(client => client.postMessage({ type: 'SISIC_DRIVE_TOKEN_REFRESH', tokenVersion: failedVersion }));
  });
}

async function notifyDriveAuthFailure(message, failedVersion = driveTokenVersion) {
  // An old in-flight request must not revoke a freshly refreshed token.
  if (failedVersion !== driveTokenVersion) return;
  driveAccessToken = '';
  fileMetadataCache.clear();
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  clients.forEach(client => client.postMessage({
    type: 'SISIC_DRIVE_AUTH_ERROR',
    message,
    tokenVersion: failedVersion,
  }));
}

const OFFLINE_CACHE = 'sisic-offline-fallback-v1';
const AUDIO_CACHE = 'sisic-offline-audio-v1';
// The songs heard last, in pieces, so a replay, a jump back or the record under a hand costs no data.
const HEARD_CACHE = 'sisic-heard-audio-v1';
const PIECE_BYTES = 256 * 1024;
const PIECES_AT_ONCE = 4;       // 1 MB, about 26 seconds of a 320 kbps song
const MAX_HEARD_PIECES = 480;   // 120 MB, about 16 songs
const AHEAD_BYTES = 768 * 1024; // the next megabyte is fetched once the needle is this close to needing it
const AHEAD_BYTES_SLOW = 6 * 1024 * 1024; // on a line that is hardly faster than the song
const CRUMB_BYTES = 4 * 1024;
const HOLD_MS = 4 * 60 * 1000;  // browsers give a service worker five minutes for an answer
const needles = new Map();      // file id -> share of the song already played, told by the page
const heldBack = new Set();
let slowLine = false;
const SHELL_PREFIX = 'sisic-app-shell-';
function shellMarker() { return new URL('./__sisic_shell_version__', self.location.href).href; }
let activeShellName = '';

async function readShellMarker(cache) {
  const marker = await cache.match(shellMarker());
  return marker ? (await marker.text()).trim() : '';
}

async function shellCache() {
  if (!activeShellName) {
    const cache = await caches.open(OFFLINE_CACHE);
    activeShellName = await readShellMarker(cache) || `${SHELL_PREFIX}v1`;
  }
  return caches.open(activeShellName);
}

// Serve the cached app shell only for the app's own routes (root, index.html,
// extensionless paths). Other documents such as offline.html go to the network.
function isShellNavigation(url) {
  if (url.origin !== self.location.origin) return false;
  // Server routes such as /api/auth/login must reach the network, never the cached app page.
  if (url.pathname.startsWith(new URL('./api/', self.location.href).pathname)) return false;
  const last = url.pathname.split('/').pop();
  return last === '' || last === 'index.html' || !last.includes('.');
}

function indexUrl() {
  return new URL('./index.html', self.location.href).href;
}

// Hosts such as Cloudflare Pages redirect /index.html to /. Browsers refuse a redirected response
// as the answer to a navigation from a service worker, so store and serve a plain copy instead.
async function fetchPlain(url) {
  const response = await fetch(url, { cache: 'no-cache' });
  if (!response.redirected) return response;
  return new Response(await response.blob(), { status: response.status, statusText: response.statusText, headers: response.headers });
}

function fetchIndex() {
  return fetchPlain(indexUrl());
}

function offlineAudioUrl(fileId) {
  return new URL(`./offline-audio/${encodeURIComponent(fileId)}`, self.location.href).href;
}

function offlineAudioFileId(url, offlineBase) {
  if (!url.pathname.startsWith(offlineBase)) return '';
  const rest = url.pathname.slice(offlineBase.length);
  if (!rest || rest.includes('/')) return '';
  try { return decodeURIComponent(rest); } catch { return ''; }
}

function isHashedAsset(url) {
  const assetsPath = new URL('./assets/', self.location.href).pathname;
  return url.pathname.startsWith(assetsPath) && /-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/.test(url.pathname);
}

async function cacheShellResponse(cache, response) {
  if (!response.ok || response.status !== 200) throw new Error('Unable to fetch app shell.');
  const html = await response.clone().text();
  const paths = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/gi)].map(match => match[1]);
  await Promise.all(paths.map(async path => {
    let url;
    try { url = new URL(path, indexUrl()); } catch { return; }
    if (url.origin !== self.location.origin || !isHashedAsset(url)) return;
    const existing = await cache.match(url.href);
    if (existing) return;
    const asset = await fetch(url.href);
    if (!asset.ok || asset.status !== 200 || isPage(asset)) throw new Error('Unable to fetch app shell asset.');
    await cache.put(url.href, asset);
  }));
  // Publish the new HTML only once every referenced asset is available.
  await cache.put(indexUrl(), response);
}

function offlineFallbackUrl() {
  return new URL('./offline.html', self.location.href).href;
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(OFFLINE_CACHE);
      const existingShellName = activeShellName || await readShellMarker(cache);
      if (existingShellName) activeShellName = existingShellName;
      const offlinePage = await fetchPlain(offlineFallbackUrl());
      if (!offlinePage.ok) throw new Error('Unable to fetch offline page.');
      await cache.put(offlineFallbackUrl(), offlinePage);
      const response = await fetchIndex();
      if (response.ok) {
        const html = await response.clone().text();
        let hash = 2166136261;
        for (const char of html) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
        const nextShellName = `${SHELL_PREFIX}${(hash >>> 0).toString(16)}`;
        try {
          await cacheShellResponse(await caches.open(nextShellName), response);
          await cache.put(shellMarker(), new Response(nextShellName));
          activeShellName = nextShellName;
        } catch {
          if (nextShellName !== existingShellName && nextShellName !== activeShellName) {
            await caches.delete(nextShellName).catch(() => {});
          }
        }
      }
    } catch {
      // Best-effort offline shell precache.
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await shellCache();
    const cacheNames = await caches.keys();
    await Promise.all(
      cacheNames
        .filter(name => (name.startsWith(SHELL_PREFIX) && name !== activeShellName) || (name.startsWith('sisic-offline-fallback-') && name !== OFFLINE_CACHE))
        .map(name => caches.delete(name)),
    );
    fileMetadataCache.clear();
    await self.clients.claim();
  })());
});

function isTrustedMessage(event) {
  if (event.origin && event.origin !== self.location.origin) return false;
  const sourceUrl = event.source?.url;
  if (!sourceUrl) return true;
  try {
    return new URL(sourceUrl).origin === self.location.origin;
  } catch {
    return false;
  }
}

self.addEventListener('message', event => {
  if (!isTrustedMessage(event)) return;
  if (event.data?.type === 'SISIC_DRIVE_TOKEN') {
    if (typeof event.data.accessToken !== 'string') return;
    const nextToken = event.data.accessToken.trim();
    if (!nextToken || nextToken.length > 4096) return;
    const nextVersion = typeof event.data.tokenVersion === 'string'
      ? event.data.tokenVersion.slice(0, 128)
      : '';
    const account = typeof event.data.account === 'string' ? event.data.account : '';
    const name = typeof event.data.session === 'string' ? event.data.session.slice(0, 64) : '';
    const { source } = event;
    event.waitUntil?.(withSession(() => {
      // Sent by a page before the sign-out, however late it gets here. A page from before sessions had names cannot say
      // whose token it sends, so it is heard only while no page has given a name.
      if (name ? session.over.includes(name) : (session.ended || session.name || session.over.length)) return null;
      if (nextToken !== driveAccessToken || nextVersion !== driveTokenVersion) fileMetadataCache.clear();
      const over = session.account !== account && session.name !== name ? endedSessions(session.name) : session.over;
      const kept = changeSession({ ended: false, account, name, over });
      driveAccessToken = nextToken;
      driveTokenVersion = nextVersion;
      tokenWaiters.forEach(resolve => resolve(true));
      source?.postMessage?.({ type: 'SISIC_DRIVE_TOKEN_READY', tokenVersion: nextVersion });
      return kept;
    }));
  } else if (event.data?.type === 'SISIC_NEEDLE') {
    const { fileId, share } = event.data;
    if (typeof fileId !== 'string' || !(share >= 0)) return;
    needles.delete(fileId);
    needles.set(fileId, Math.min(1, share));
    if (needles.size > 8) needles.delete(needles.keys().next().value);
    heldBack.forEach(look => look());
  } else if (event.data?.type === 'SISIC_DRIVE_CLEAR_TOKEN') {
    const names = Array.isArray(event.data.sessions) ? event.data.sessions.filter(item => typeof item === 'string' && item).map(item => item.slice(0, 64)) : [];
    const clear = () => {
      driveAccessToken = '';
      driveTokenVersion = '';
      fileMetadataCache.clear();
      if (typeof caches !== 'undefined') event.waitUntil?.(caches.delete(HEARD_CACHE).catch(() => {}));
      tokenWaiters.forEach(resolve => resolve(false));
    };
    if (!session) clear();
    event.waitUntil?.(withSession(() => {
      const ended = event.data.ended === true, over = ended ? endedSessions(...names) : session.over;
      // Another tab hears of a sign-out late: whoever has signed in since stays signed in.
      if (names.length && session.name && !session.ended && !names.includes(session.name)) return changeSession({ ...session, over });
      clear();
      return ended ? changeSession({ ended: true, account: '', name: '', over }) : null;
    }));
  }
});

function endedSessions(...names) {
  return [...new Set([...session.over, ...names.filter(Boolean)])].slice(-MAX_ENDED_SESSIONS);
}

// These addresses are for the player. Opened as a page or in a frame, a file from Drive would run as part of this app.
const PAGE_DESTINATIONS = new Set(['document', 'iframe', 'frame', 'embed', 'object']);
function playerOnly(request) {
  if (request.mode === 'navigate' || PAGE_DESTINATIONS.has(request.destination)) return streamError('This address only plays in Sisic.', 403, 'Forbidden');
  return ['GET', 'HEAD'].includes(request.method) ? null : new Response('Method not allowed.', { status: 405, headers: { ...PLAIN, Allow: 'GET, HEAD' } });
}

/** The type a song is sent with, or null for a file that is no song. Drive calls some MP4 and WebM songs videos. */
function audioType(mimeType) {
  const type = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (!type || type === 'application/octet-stream') return 'audio/mpeg';
  if (type === 'application/ogg') return 'audio/ogg';
  const [, name] = /^(?:audio|video)\/([a-z0-9][a-z0-9.+-]*)$/.exec(type) || [];
  return name ? `audio/${name}` : null;
}

function streamFileId(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const streamIndex = parts.lastIndexOf('stream');
  if (streamIndex < 0 || !parts[streamIndex + 1]) return '';
  try { return decodeURIComponent(parts[streamIndex + 1]); } catch { return ''; }
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const streamBase = new URL('./stream/', self.location.href).pathname;
  if (url.pathname.startsWith(streamBase)) {
    const fileId = streamFileId(url);
    if (fileId) event.respondWith(playerOnly(event.request) || streamDriveFile(fileId, event.request));
    return;
  }
  const offlineBase = new URL('./offline-audio/', self.location.href).pathname;
  if (url.pathname.startsWith(offlineBase)) {
    const fileId = offlineAudioFileId(url, offlineBase);
    event.respondWith(playerOnly(event.request) || (fileId
      ? serveOfflineAudio(fileId, event.request)
      : Promise.resolve(new Response('Offline copy not found.', { status: 404, headers: { 'Cache-Control': 'no-store' } }))));
    return;
  }
  if (event.request.method !== 'GET') return;
  if ((event.request.mode === 'navigate' && isShellNavigation(url)) || url.href === indexUrl()) {
    const shell = shellResponse();
    event.respondWith(shell.response);
    event.waitUntil(shell.done);
  } else if (isHashedAsset(url)) {
    event.respondWith(assetResponse(event.request));
  }

});

// Network first, so a new deploy shows on the next open; the cached shell answers when the
// network is down or slower than SHELL_NETWORK_TIMEOUT_MS.
const SHELL_NETWORK_TIMEOUT_MS = 3000;

function shellResponse() {
  const cachePromise = shellCache();
  const network = cachePromise.then(() => fetchIndex()).then(response => (
    response.ok && response.status === 200 ? { serve: response, store: response.clone() } : null
  )).catch(() => null);
  const update = Promise.all([cachePromise, network]).then(([cache, fresh]) => (
    fresh ? cacheShellResponse(cache, fresh.store).catch(() => {}) : undefined
  ));
  const timeout = new Promise(resolve => setTimeout(() => resolve(null), SHELL_NETWORK_TIMEOUT_MS));
  const response = Promise.race([network, timeout]).then(async fresh => {
    if (fresh) return fresh.serve;
    const cached = await (await cachePromise).match(indexUrl());
    return cached || (await network)?.serve || await caches.match(offlineFallbackUrl()) || new Response('Offline', { status: 503 });
  });
  return { response, done: update.then(() => {}) };
}

// The site answers a file it no longer has with the app page. Kept as a script, that part of the app would stay broken.
const isPage = response => /^text\/html\b/i.test(response.headers.get('Content-Type') || '');

async function assetResponse(request) {
  const cache = await shellCache();
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (isPage(response)) return new Response('Not found.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  if (response.ok && response.status === 200) {
    await cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}

async function serveOfflineAudio(fileId, request) {
  const method = String(request?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method not allowed.', {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' },
    });
  }
  const cache = await caches.open(AUDIO_CACHE);
  const url = offlineAudioUrl(fileId);
  const cached = await cache.match(url);
  if (!cached || !cached.ok || cached.status !== 200) {
    if (cached) await cache.delete?.(url).catch(() => {});
    return new Response('Offline copy not found.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  const cachedType = cached.headers.get('Content-Type') || '';
  if (cachedType && !cachedType.toLowerCase().startsWith('audio/')) {
    await cache.delete?.(url).catch(() => {});
    return new Response('Offline copy is invalid.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  const blob = await cached.blob();
  const declaredLength = cached.headers.get('Content-Length');
  const hasDeclaredLength = declaredLength !== null && declaredLength.trim() !== '';
  const expectedSize = hasDeclaredLength ? Number(declaredLength) : NaN;
  if (blob.size <= 0 || (hasDeclaredLength && (!Number.isFinite(expectedSize) || expectedSize <= 0 || blob.size !== expectedSize))) {
    await cache.delete?.(url).catch(() => {});
    return new Response('Offline copy is incomplete.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  const rawRange = request.headers.get('Range');
  const trimmedRange = typeof rawRange === 'string' ? rawRange.trim() : '';
  const isByteRange = /^bytes=/i.test(trimmedRange);
  const range = isByteRange ? requestedRange(trimmedRange, blob.size) : { start: 0, end: blob.size - 1 };
  if (!range) {
    return new Response(null, {
      status: 416,
      statusText: 'Range Not Satisfiable',
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes */${blob.size}`,
        'Cache-Control': 'no-store',
      },
    });
  }
  const headers = new Headers({
    'Content-Type': cachedType || blob.type || 'audio/mpeg',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Content-Length': String(range.end - range.start + 1),
  });
  if (isByteRange) headers.set('Content-Range', partialContentRange(range.start, range.end, blob.size));
  const body = method === 'HEAD' ? null : (isByteRange ? blob.slice(range.start, range.end + 1) : blob);
  return new Response(body, {
    status: isByteRange ? 206 : 200,
    statusText: isByteRange ? 'Partial Content' : 'OK',
    headers,
  });
}

function partialContentRange(start, end, totalSize) {
  if (
    !Number.isSafeInteger(start)
    || !Number.isSafeInteger(end)
    || !Number.isSafeInteger(totalSize)
    || start < 0
    || end < start
    || end >= totalSize
  ) {
    throw new Error('Invalid partial-content byte range.');
  }
  return `bytes ${start}-${end}/${totalSize}`;
}

// Safari asks for exact ranges, first two bytes and then all of it. While the start of the song is kept it gets that and
// asks on from there: on a locked iPhone the next song must start before the system puts the silent page to sleep.
async function keptStart(fileId, request) {
  const match = /^bytes=(\d+)-(\d+)$/i.exec(request.headers.get('Range') || '');
  if (!match || typeof caches === 'undefined' || new URL(request.url).searchParams.has('part')) return null;
  const start = Number(match[1]);
  if (start >= PIECE_BYTES || Number(match[2]) < start) return null;
  const found = await readPiece(await caches.open(HEARD_CACHE), fileId, 0);
  if (!found || start >= found.metadata.size) return null;
  const end = Math.min(Number(match[2]), found.bytes.byteLength - 1);
  return pieceResponse(found.bytes.slice(start, end + 1), start, end, found.metadata);
}

async function streamDriveFile(fileId, request) {
  const start = await keptStart(fileId, request).catch(() => null);
  if (start) return start;
  if (!driveAccessToken && !(await requestDriveToken()) && !(await refreshTokenViaSessionCookie())) {
    return new Response('Drive connection is not ready.', {
      status: 503,
      headers: {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/plain',
        'Retry-After': '1',
      },
    });
  }

  try {
    const rangeHeader = request.headers.get('Range');
    const pieceRange = heardRange(rangeHeader, request.url);
    if (pieceRange) {
      if (pieceRange.end === null && !await untilNeeded(fileId, pieceRange.start, request.signal)) {
        // Still paused, and the browser will not wait longer: a few bytes keep the song open, and it asks again.
        return await streamPieces(fileId, { start: pieceRange.start, end: pieceRange.start + CRUMB_BYTES - 1 });
      }
      return await streamPieces(fileId, pieceRange, new URL(request.url).searchParams.get('part') === 'kept');
    }
    const metadata = await getFileMetadata(fileId, request.signal);
    const range = requestedRange(rangeHeader, metadata.size);
    if (!range) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${metadata.size}`, 'Cache-Control': 'no-store' } });
    const { start, end } = range;
    let requestVersion = driveTokenVersion;
    let upstream = await fetchDriveRange(fileId, start, end, request.signal);

    if ((upstream.status === 401 || upstream.status === 403) && await refreshRejectedToken(requestVersion)) {
      requestVersion = driveTokenVersion;
      upstream = await fetchDriveRange(fileId, start, end, request.signal);
    }

    if (!upstream.ok && upstream.status !== 206) {
      const message = await upstream.text();
      fileMetadataCache.delete(fileId);
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      clients.forEach(client => client.postMessage({ type: 'SISIC_DRIVE_FILE_FAILURE', fileId }));
      // 403 can be a rate limit or file permission; only 401 means the sign-in is gone.
      if (upstream.status === 401) await notifyDriveAuthFailure(message || 'Google Drive access expired.', requestVersion);
      return streamError(message || `Drive stream failed: ${upstream.status}`, upstream.status, upstream.statusText);
    }

    if (!upstream.body) throw new Error(`Drive returned an empty range for bytes ${start}-${end}.`);
    const contentLength = upstream.headers.get('Content-Length')
      || String(upstream.status === 206 ? end - start + 1 : metadata.size);
    const responseStatus = upstream.status === 206 && rangeHeader ? 206 : 200;
    const responseHeaders = new Headers({
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Length': contentLength,
      'Content-Type': metadata.mimeType,
      'X-Content-Type-Options': 'nosniff',
    });
    // Google Drive does return Content-Range, but does not expose it to a
    // cross-origin browser fetch. Construct the required header from the
    // request we sent and the verified Drive file size instead.
    if (responseStatus === 206) {
      responseHeaders.set('Content-Range', partialContentRange(start, end, metadata.size));
    }

    return new Response(upstream.body, {
      status: responseStatus,
      statusText: responseStatus === 206 ? 'Partial Content' : 'OK',
      headers: responseHeaders,
    });
  } catch (error) {
    if (error?.name !== 'AbortError') {
      fileMetadataCache.delete(fileId);
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      clients.forEach(client => client.postMessage({ type: 'SISIC_DRIVE_FILE_FAILURE', fileId }));
    }
    const candidateStatus = Number(error?.status);
    const status = Number.isInteger(candidateStatus) && candidateStatus >= 400 && candidateStatus <= 599
      ? candidateStatus
      : 502;
    return streamError(
      error instanceof Error ? error.message : 'Drive stream failed.',
      status,
      status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Bad Gateway',
    );
  }
}

// A player asking for "everything from here on" would be sent the whole song, and the whole next song too, even when
// both are skipped after ten seconds. It gets the next megabyte instead and asks again when it needs more.
// The record in the player asks for exact bytes with ?part. Other exact ranges (Safari) go straight to Drive.
function heardRange(rangeHeader, url) {
  if (typeof caches === 'undefined') return null;
  const match = /^bytes=(\d+)-(\d*)$/i.exec(String(rangeHeader || '').trim());
  if (!match || (match[2] && !new URL(url).searchParams.has('part'))) return null;
  const start = Number(match[1]), end = match[2] ? Number(match[2]) : null;
  return Number.isSafeInteger(start) && (end === null || end >= start) ? { start, end } : null;
}

// Browsers read a song as fast as the line allows. Holding the answer back keeps them about half a minute ahead of
// the needle, and a song that is only waiting its turn at its first megabyte.
async function untilNeeded(fileId, start, signal) {
  const tooEarly = () => {
    const share = needles.get(fileId), size = fileMetadataCache.get(fileId)?.size;
    if (share === undefined || !size || start >= size - PIECE_BYTES * PIECES_AT_ONCE) return false; // the end holds the table of contents
    return start > (share * size) + (slowLine ? AHEAD_BYTES_SLOW : AHEAD_BYTES);
  };
  if (!tooEarly()) return true;
  let needed = true;
  await new Promise(resolve => {
    const finish = () => { clearTimeout(timer); heldBack.delete(look); signal?.removeEventListener('abort', finish); resolve(); };
    const look = () => { if (!tooEarly()) finish(); };
    const timer = setTimeout(() => { needed = false; finish(); }, HOLD_MS);
    heldBack.add(look);
    signal?.addEventListener('abort', finish, { once: true });
  });
  signal?.throwIfAborted();
  return needed;
}

const pieceUrl = (fileId, piece) => new URL(`./heard/${encodeURIComponent(fileId)}/${piece}`, self.location.href).href;
const piecesOnTheWay = new Map(); // piece URL -> settles once it is kept, or was given up

async function readPiece(cache, fileId, piece) {
  const url = pieceUrl(fileId, piece);
  await piecesOnTheWay.get(url);
  const kept = await cache.match(url);
  if (!kept) return null;
  const metadata = { size: Number(kept.headers.get('X-Song-Size')), version: kept.headers.get('X-Song-Version') || '', mimeType: audioType(kept.headers.get('Content-Type')) };
  if (!metadata.mimeType) return null;
  const known = fileMetadataCache.get(fileId);
  if (known && (known.size !== metadata.size || known.version !== metadata.version)) return null; // the song was replaced on Drive
  return { metadata, bytes: await kept.arrayBuffer() };
}

function pieceResponse(body, start, end, metadata) {
  return new Response(body, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Length': String(end - start + 1),
      'Content-Range': partialContentRange(start, end, metadata.size),
      'Content-Type': metadata.mimeType,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function streamPieces(fileId, { start, end }, keptOnly = false) {
  const cache = await caches.open(HEARD_CACHE);
  const first = Math.floor(start / PIECE_BYTES);
  const last = end === null ? first + PIECES_AT_ONCE - 1 : Math.floor(end / PIECE_BYTES);
  const kept = [];
  for (let piece = first; piece <= last; piece += 1) {
    const found = await readPiece(cache, fileId, piece);
    if (!found) break;
    kept.push(found);
    if ((piece + 1) * PIECE_BYTES >= found.metadata.size) break;
  }
  if (kept.length) {
    // The first use after a pause also looks, on the side, whether Drive still has the same file.
    if (!fileMetadataCache.has(fileId)) getFileMetadata(fileId).catch(() => {});
    const { metadata } = kept[0];
    const until = Math.min((first + kept.length) * PIECE_BYTES, metadata.size, end === null ? Infinity : end + 1);
    if (start >= until) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${metadata.size}`, 'Cache-Control': 'no-store' } });
    const offset = first * PIECE_BYTES;
    return pieceResponse(new Blob(kept.map(piece => piece.bytes)).slice(start - offset, until - offset), start, until - 1, metadata);
  }

  if (keptOnly) return new Response(null, { status: 504, headers: { 'Cache-Control': 'no-store' } });
  let final = first;
  while (final < last && !(await cache.match(pieceUrl(fileId, final + 1)))) final += 1;
  const from = first * PIECE_BYTES, to = ((final + 1) * PIECE_BYTES) - 1;
  const stop = new AbortController();
  // Size and sound are asked for together: waiting for the size first would delay every start by a round trip.
  let requestVersion = driveTokenVersion;
  const sizeRequest = getFileMetadata(fileId, stop.signal);
  sizeRequest.catch(() => {});
  let upstream = await fetchDriveRange(fileId, from, to, stop.signal);
  if ((upstream.status === 401 || upstream.status === 403) && await refreshRejectedToken(requestVersion)) {
    requestVersion = driveTokenVersion;
    upstream = await fetchDriveRange(fileId, from, to, stop.signal);
  }
  const metadata = await sizeRequest.catch(error => { stop.abort(); throw error; });
  if (start >= metadata.size) {
    stop.abort();
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${metadata.size}`, 'Cache-Control': 'no-store' } });
  }
  if (upstream.status !== 206 || !upstream.body) {
    stop.abort();
    const error = new Error(`Drive stream failed: ${upstream.status}`);
    error.status = upstream.status;
    if (upstream.status === 401) await notifyDriveAuthFailure('Google Drive access expired.', requestVersion);
    throw error;
  }
  const until = Math.min(to + 1, metadata.size), wanted = Math.min(until, end === null ? Infinity : end + 1);
  let wantedNow = true;
  const body = new ReadableStream({
    start(controller) {
      // Not awaited: the bytes are taken in at once, so nothing is left open for the browser to cut off later.
      keepPieces({ cache, fileId, metadata, upstream, from, until, stop,
        stillWanted: () => wantedNow,
        onBytes(bytes, at) {
          if (!wantedNow || at >= wanted || at + bytes.length <= start) return;
          controller.enqueue(bytes.slice(Math.max(0, start - at), Math.min(bytes.length, wanted - at)));
          if (at + bytes.length >= wanted) { wantedNow = end !== null && 'rest'; controller.close(); }
        },
        onError(error) { if (wantedNow === true) controller.error(error); wantedNow = false; },
      });
    },
    cancel() { wantedNow = false; },
  });
  return pieceResponse(body, start, wanted - 1, metadata);
}

/** Reads the answer to its end, handing the bytes on and keeping every finished piece. */
async function keepPieces({ cache, fileId, metadata, upstream, from, until, stop, stillWanted, onBytes, onError }) {
  const settle = new Map();
  for (let at = from; at < until; at += PIECE_BYTES) {
    const url = pieceUrl(fileId, at / PIECE_BYTES);
    piecesOnTheWay.set(url, new Promise(resolve => settle.set(url, resolve)));
  }
  const done = url => { const resolve = settle.get(url); if (resolve) { settle.delete(url); piecesOnTheWay.delete(url); resolve(); } };
  const begun = Date.now();
  try {
    let at = from, parts = [], held = 0;
    for await (const value of withoutCover(upstream.body.getReader(), from, metadata.size)) {
      onBytes(value, at);
      let used = 0;
      while (used < value.length) {
        const room = Math.min(PIECE_BYTES, until - (Math.floor(at / PIECE_BYTES) * PIECE_BYTES)) - held;
        const taken = value.subarray(used, used + room);
        parts.push(taken); held += taken.length; used += taken.length; at += taken.length;
        if (taken.length < room) continue;
        const url = pieceUrl(fileId, Math.ceil(at / PIECE_BYTES) - 1);
        await cache.put(url, new Response(new Blob(parts), { headers: { 'Content-Type': metadata.mimeType, 'X-Song-Size': String(metadata.size), 'X-Song-Version': metadata.version || '' } })).catch(() => {});
        done(url);
        parts = []; held = 0;
      }
      // Skipped: stop paying for it. The very first piece is finished, because a player that jumps to the end
      // of the file for its table of contents comes back for it a moment later.
      if (!stillWanted() && !(from === 0 && at < Math.min(PIECE_BYTES, until))) break;
    }
    if (at < until && stillWanted()) throw new Error('Drive ended the stream early.');
    if (at - from >= PIECE_BYTES) slowLine = (at - from) / (Date.now() - begun) < 100; // under 0.8 Mbps
  } catch (error) {
    onError(error);
  } finally {
    stop.abort();
    [...settle.keys()].forEach(done);
    trimHeard(cache).catch(() => {});
  }
}

// Chrome reads 2 to 3 MB before a song may start when a cover picture is stored inside the file, looking for a video.
// Renaming that entry, without moving a byte, lets the song start from its first few KB.
const COVER_MARK = 17;
function hideCover(bytes) {
  const says = (at, text) => { for (let i = 0; i < text.length; i += 1) if (bytes[at + i] !== text.charCodeAt(i)) return false; return true; };
  for (let at = 0; at + 12 <= bytes.length; at += 1) {
    if (bytes[at] === 0x63 && says(at, 'covr') && says(at + 8, 'data')) bytes.set([0x66, 0x72, 0x65, 0x65], at); // MP4: "free"
    else if (bytes[at] === 0x41 && at + COVER_MARK <= bytes.length && says(at, 'APIC') && says(at + 11, 'image/')) bytes[at] = 0x58; // MP3: "XPIC"
  }
}
/** The stream's chunks, covers hidden near the start and the end, where players look for the song's details. */
async function* withoutCover(reader, from, size) {
  let held = new Uint8Array(0), at = from;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const near = at < 2 * PIECE_BYTES || at + value.length > size - (4 * PIECE_BYTES);
    at += value.length;
    if (!near && !held.length) { yield value; continue; }
    const bytes = new Uint8Array(held.length + value.length);
    bytes.set(held); bytes.set(value, held.length);
    hideCover(bytes);
    const ready = near && at < size ? Math.max(0, bytes.length - COVER_MARK) : bytes.length; // a mark can lie across two chunks
    held = bytes.slice(ready);
    if (ready) yield bytes.subarray(0, ready);
  }
  if (held.length) yield held;
}

let trimming = false;
async function trimHeard(cache) {
  if (trimming) return;
  trimming = true;
  try {
    const kept = await cache.keys(); // oldest first
    if (kept.length > MAX_HEARD_PIECES) await Promise.all(kept.slice(0, kept.length - Math.floor(MAX_HEARD_PIECES * 0.9)).map(entry => cache.delete(entry)));
  } finally { trimming = false; }
}

async function getFileMetadata(fileId, signal) {
  let requestVersion = driveTokenVersion;
  const cached = fileMetadataCache.get(fileId);
  if (cached) return rememberFileMetadata(fileId, cached);

  let response = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=size,mimeType,md5Checksum`,
    {
      cache: 'no-store',
      signal,
      headers: {
        Authorization: `Bearer ${driveAccessToken}`,
      },
    }
  );

  if ((response.status === 401 || response.status === 403) && await refreshRejectedToken(requestVersion)) {
    requestVersion = driveTokenVersion;
    response = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=size,mimeType,md5Checksum`,
      {
        cache: 'no-store',
        signal,
        headers: {
          Authorization: `Bearer ${driveAccessToken}`,
        },
      }
    );
  }

  if (!response.ok) {
    const message = await response.text();
    // 403 can be a rate limit or this file's permission; only 401 means the sign-in is gone.
    if (response.status === 401) {
      await notifyDriveAuthFailure(message || 'Google Drive access expired.', requestVersion);
    }
    const error = new Error(message || `Drive metadata failed: ${response.status}`);
    error.status = response.status;
    throw error;
  }

  const MAX_AUDIO_FILE_SIZE_BYTES = 500 * 1024 * 1024;
  const metadata = await response.json();
  const size = Number(metadata.size || 0);
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error('Drive file size is unavailable.');
  }
  if (size > MAX_AUDIO_FILE_SIZE_BYTES) {
    throw new Error(`Drive file size (${size} bytes) exceeds maximum supported limit (500MB).`);
  }

  const mimeType = audioType(metadata.mimeType);
  if (!mimeType) throw Object.assign(new Error('This Drive file is not a song.'), { status: 415 });

  const normalized = {
    mimeType,
    size,
    version: metadata.md5Checksum || '',
  };
  if (requestVersion === driveTokenVersion) rememberFileMetadata(fileId, normalized);
  return normalized;
}

function requestedRange(rangeHeader, fileSize) {
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) return null;
  if (!rangeHeader) return { start: 0, end: fileSize - 1 };
  const match = /^bytes=\s*(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, fileSize - suffix), end: fileSize - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : fileSize - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= fileSize || end < start) return null;
  return { start, end: Math.min(end, fileSize - 1) };
}

async function fetchDriveRange(fileId, start, end, signal, attempt = 0) {
  try {
    signal?.throwIfAborted();
    const response = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      {
        cache: 'no-store',
        signal,
        headers: {
          Authorization: `Bearer ${driveAccessToken}`,
          Range: `bytes=${start}-${end}`,
        },
      }
    );
    if (response.status >= 500 && attempt < 2) {
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
      return fetchDriveRange(fileId, start, end, signal, attempt + 1);
    }
    return response;
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError' || attempt >= 2) throw error;
    await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
    return fetchDriveRange(fileId, start, end, signal, attempt + 1);
  }
}

const PLAIN = { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' };
function streamError(message, status, statusText = '') {
  return new Response(message, {
    status,
    statusText,
    headers: PLAIN,
  });
}
