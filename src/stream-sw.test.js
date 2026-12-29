import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { enterAccount, openAccountStore, setOwnerStore } from './services/accountStore.js';
import { GoogleDriveService } from './services/GoogleDriveService.js';

function workerContext(more = {}) {
  const context = {
    ...more,
    URL,
    setTimeout,
    clearTimeout,
    self: {
      addEventListener() {},
      location: { origin: 'https://example.test' },
      ...more.self,
    },
  };
  vm.createContext(context);
  const source = fs.readFileSync(new URL('../public/stream-sw.js', import.meta.url), 'utf8');
  vm.runInContext(source, context);
  return context;
}

test('stream worker creates a valid Content-Range without reading Drive response headers', () => {
  const context = workerContext();
  assert.equal(
    vm.runInContext('partialContentRange(0, 262143, 9403245)', context),
    'bytes 0-262143/9403245',
  );
  assert.throws(
    () => vm.runInContext('partialContentRange(10, 9, 100)', context),
    /Invalid partial-content byte range/,
  );
});

test('stream ranges preserve full streaming, suffix seeks and reject invalid offsets', () => {
  const context = workerContext();
  const range = value => JSON.parse(vm.runInContext(`JSON.stringify(requestedRange(${JSON.stringify(value)}, 1000))`, context));
  assert.deepEqual(range(null), { start: 0, end: 999 });
  assert.deepEqual(range('bytes=100-'), { start: 100, end: 999 });
  assert.deepEqual(range('bytes=-50'), { start: 950, end: 999 });
  assert.deepEqual(range('bytes=500-2000'), { start: 500, end: 999 });
  for (const value of ['bytes=1000-', 'bytes=50-20', 'bytes=-0', 'bytes=-', 'bytes=0-1,4-5']) assert.equal(range(value), null);
});

test('an expired request cannot clear a newer service-worker token', async () => {
  const context = workerContext();
  vm.runInContext("driveAccessToken = 'new-token'; driveTokenVersion = 'new-version';", context);
  await vm.runInContext("notifyDriveAuthFailure('expired', 'old-version')", context);
  assert.equal(vm.runInContext('driveTokenVersion', context), 'new-version');
  assert.equal(vm.runInContext('Boolean(driveAccessToken)', context), true);
});

test('requestDriveToken waits for throttled background client replies past 350ms', async () => {
  const messages = [];
  const context = {
    URL,
    setTimeout,
    clearTimeout,
    self: {
      addEventListener() {},
      location: { origin: 'https://example.test' },
      clients: {
        async matchAll() {
          return [{
            postMessage(payload) {
              messages.push(payload.type);
            },
          }];
        },
      },
    },
  };
  vm.createContext(context);
  const source = fs.readFileSync(new URL('../public/stream-sw.js', import.meta.url), 'utf8');
  vm.runInContext(source, context);

  const timer = setTimeout(() => {
    vm.runInContext("driveAccessToken = 'woken-token'; tokenWaiters.forEach(resolve => resolve(true));", context);
  }, 450);
  const resolved = await vm.runInContext('requestDriveToken()', context);
  clearTimeout(timer);
  assert.equal(resolved, true);
  assert.ok(messages.includes('SISIC_DRIVE_TOKEN_REQUEST'));
});

test('rejected range refreshes once and retries the identical byte range', async () => {
  const requests = [];
  const context = workerContext();
  Object.assign(context, { Response, Headers, Request });
  context.self.clients = { matchAll: async () => [] };
  context.fetch = async (url, options) => {
    if (String(url).includes('/api/auth/refresh')) {
      return new Response(JSON.stringify({ access_token: 'renewed' }), { status: 200 });
    }
    if (String(url).includes('fields=size')) {
      return new Response(JSON.stringify({ size: '1000', mimeType: 'audio/mpeg' }), { status: 200 });
    }
    requests.push({ range: options.headers.Range, auth: options.headers.Authorization });
    return requests.length === 1
      ? new Response('expired', { status: 403 })
      : new Response(new Uint8Array(100), { status: 206 });
  };
  vm.runInContext("self.location.href = 'https://example.test/stream-sw.js'; driveAccessToken = 'old'; driveTokenVersion = 'old-version';", context);
  context.request = new Request('https://example.test/stream/file', { headers: { Range: 'bytes=200-299' } });
  const response = await vm.runInContext("streamDriveFile('file', request)", context);
  assert.equal(response.status, 206);
  assert.deepEqual(requests.map(item => item.range), ['bytes=200-299', 'bytes=200-299']);
  assert.deepEqual(requests.map(item => item.auth), ['Bearer old', 'Bearer renewed']);
});

function songWorker(song) {
  const context = workerContext(), kept = new Map(), asked = [], timers = [];
  const cache = {
    match: async url => kept.get(url)?.clone(),
    put: async (url, response) => { kept.set(url, response); },
    delete: async url => kept.delete(url),
    keys: async () => [...kept.keys()],
  };
  Object.assign(context, { Response, Headers, Request, Blob, ReadableStream, AbortController, Uint8Array, caches: { open: async () => cache },
    setTimeout: (run, ms) => { if (ms > 60000) { timers.push(run); return 0; } return setTimeout(run, ms); } });
  context.self.clients = { matchAll: async () => [] };
  context.fetch = async (url, options) => {
    if (String(url).includes('fields=size')) return Response.json({ size: String(song.length), mimeType: 'audio/mpeg', md5Checksum: 'v1' });
    const [from, to] = options.headers.Range.slice(6).split('-').map(Number);
    asked.push([from, to]);
    return new Response(song.slice(from, to + 1), { status: 206 });
  };
  vm.runInContext("self.location.href = 'https://example.test/stream-sw.js'; driveAccessToken = 'token';", context);
  const get = async (range, query = '') => {
    context.request = new Request(`https://example.test/stream/file${query}`, { headers: { Range: range } });
    const response = await vm.runInContext("streamDriveFile('file', request)", context);
    return { status: response.status, range: response.headers.get('Content-Range'), bytes: new Uint8Array(await response.arrayBuffer()) };
  };
  return { context, get, asked, timers };
}
const MB = 1024 * 1024;
const song = Uint8Array.from({ length: 3 * MB }, (_, i) => (i * 7) % 251);

test('a player asking for the whole song gets the next megabyte, and hearing it again asks Drive for nothing', async () => {
  const { get, asked } = songWorker(song);
  const first = await get('bytes=0-');
  assert.equal(first.range, `bytes 0-${MB - 1}/${song.length}`);
  assert.deepEqual(first.bytes, song.slice(0, MB));
  assert.deepEqual(asked, [[0, MB - 1]]);
  const again = await get('bytes=300000-');
  assert.deepEqual(again.bytes, song.slice(300000, MB));
  assert.equal(asked.length, 1);
});

test('the record reads exact bytes, and can ask for only what is kept', async () => {
  const { get, asked } = songWorker(song);
  assert.equal((await get('bytes=0-999', '?part=kept')).status, 504);
  assert.equal(asked.length, 0);
  assert.deepEqual((await get('bytes=1000-1999', '?part=')).bytes, song.slice(1000, 2000));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual((await get('bytes=5000-5999', '?part=kept')).bytes, song.slice(5000, 6000));
  assert.deepEqual(asked, [[0, (MB / 4) - 1]]);
});

test('Safari starts a song whose beginning is kept without asking Drive or needing a login', async () => {
  const { context, get, asked } = songWorker(song);
  await get('bytes=0-262143', '?part');
  await new Promise(resolve => setTimeout(resolve, 20));
  vm.runInContext("driveAccessToken = ''", context);
  const probe = await get('bytes=0-1');
  assert.equal(probe.status, 206);
  assert.equal(probe.range, `bytes 0-1/${song.length}`);
  const start = await get(`bytes=0-${song.length - 1}`);
  assert.equal(start.range, `bytes 0-${(MB / 4) - 1}/${song.length}`);
  assert.deepEqual(start.bytes, song.slice(0, MB / 4));
  vm.runInContext("driveAccessToken = 'token'", context);
  assert.deepEqual((await get(`bytes=${MB / 4}-${song.length - 1}`)).bytes, song.slice(MB / 4));
  assert.deepEqual(asked, [[0, (MB / 4) - 1], [MB / 4, song.length - 1]]);
});

test('the next megabyte waits for the needle; a long pause costs one small piece, not the song', async () => {
  const { context, get, asked, timers } = songWorker(song);
  await get('bytes=0-');
  vm.runInContext("needles.set('file', 0)", context);
  let answer = get(`bytes=${MB}-`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(asked.length, 1);
  timers.pop()(); // the longest a browser waits
  assert.equal((await answer).bytes.length, 4096);
  await new Promise(resolve => setTimeout(resolve, 20));
  answer = get(`bytes=${MB + 4096}-`);
  await new Promise(resolve => setTimeout(resolve, 20));
  timers.pop()();
  assert.deepEqual((await answer).bytes, song.slice(MB + 4096, MB + 8192));
  assert.deepEqual(asked, [[0, MB - 1], [MB, (MB * 1.25) - 1]]);
});

test('a cover stored inside the song is renamed without moving a byte', async () => {
  const withCover = song.slice();
  const mark = new TextEncoder().encode('APIC\0\0\0\0\0\0\0image/');
  withCover.set(mark, 40);
  const { get } = songWorker(withCover);
  const { bytes } = await get('bytes=0-');
  assert.equal(String.fromCharCode(...bytes.slice(40, 44)), 'XPIC');
  assert.deepEqual(bytes.slice(44, 2000), withCover.slice(44, 2000));
});

test('a 403 on the song size does not sign the listener out, a 401 does', async () => {
  for (const [status, asked] of [[403, 0], [401, 1]]) {
    const { context, get } = songWorker(song);
    const messages = [];
    context.self.clients = { matchAll: async () => [{ postMessage: message => messages.push(message.type) }] };
    context.fetch = async () => new Response('userRateLimitExceeded', { status });
    const response = await get('bytes=0-');
    assert.notEqual(response.status, 206);
    assert.equal(messages.filter(type => type === 'SISIC_DRIVE_AUTH_ERROR').length, asked, `${status}`);
  }
});

// The browser stops and starts this worker as it likes; `kept` is what outlives it.
function sessionWorker(kept, refresh) {
  const listeners = {};
  const context = workerContext({
    Response, Headers, Request, fetch: async () => refresh(),
    self: { addEventListener: (type, run) => { listeners[type] = run; }, location: { origin: 'https://example.test', href: 'https://example.test/stream-sw.js' }, clients: { matchAll: async () => [] } },
    caches: { open: async () => ({ match: async key => kept.get(key)?.clone(), put: async (key, value) => { kept.set(key, value); }, delete: async () => true }), delete: async () => true },
  });
  return {
    async tell(data) { const waits = []; listeners.message({ data, waitUntil: wait => waits.push(wait), ports: [], source: null }); await Promise.all(waits); },
    refresh: () => vm.runInContext('refreshTokenViaSessionCookie()', context),
    token: () => vm.runInContext('driveAccessToken', context),
  };
}
const tokenOf = (account, session = `session-${account}`) => ({ type: 'SISIC_DRIVE_TOKEN', accessToken: `token-${account}`, tokenVersion: `v-${account}`, account, session });
const endOf = (...sessions) => ({ type: 'SISIC_DRIVE_CLEAR_TOKEN', ended: true, sessions });
const answer = account => Response.json({ access_token: `renewed-${account}`, account });

test('signing out while the player renews its token leaves it without one, also after the browser restarts it', async () => {
  const kept = new Map();
  let send, asked = 0;
  const worker = sessionWorker(kept, () => { asked += 1; return new Promise(resolve => { send = () => resolve(answer('a')); }); });
  await worker.tell(tokenOf('a'));
  const renewing = worker.refresh();
  await new Promise(resolve => setTimeout(resolve, 5));
  await worker.tell(endOf('session-a'));
  send();
  assert.deepEqual([await renewing, worker.token()], [false, '']);
  assert.equal(await worker.refresh(), false);
  const restarted = sessionWorker(kept, () => { asked += 1; return answer('a'); });
  assert.deepEqual([await restarted.refresh(), restarted.token(), asked], [false, '', 1]);
  await restarted.tell(tokenOf('b'));
  assert.equal(restarted.token(), 'token-b');
});

test('the player never takes a token of another account than the page\'s', async () => {
  let send;
  const worker = sessionWorker(new Map(), () => new Promise(resolve => { send = resolve; }));
  await worker.tell(tokenOf('a'));
  const late = worker.refresh();
  await new Promise(resolve => setTimeout(resolve, 5));
  await worker.tell(tokenOf('b'));
  send(answer('a'));
  assert.deepEqual([await late, worker.token()], [false, 'token-b']);
  const wrong = worker.refresh();
  await new Promise(resolve => setTimeout(resolve, 5));
  send(answer('a'));
  assert.deepEqual([await wrong, worker.token()], [false, 'token-b']);
});

test('a token that only ran out is renewed, also by a restarted player', async () => {
  const kept = new Map(), worker = sessionWorker(kept, () => answer('a'));
  await worker.tell(tokenOf('a'));
  await worker.tell({ type: 'SISIC_DRIVE_CLEAR_TOKEN' });
  assert.deepEqual([await worker.refresh(), worker.token()], [true, 'renewed-a']);
  const restarted = sessionWorker(kept, () => answer('a'));
  assert.deepEqual([await restarted.refresh(), restarted.token()], [true, 'renewed-a']);
});

test('a page message from before a sign-out never brings the session back, also after the browser restarts the player', async () => {
  const kept = new Map(), worker = sessionWorker(kept, () => answer('a'));
  await worker.tell(tokenOf('a'));
  await worker.tell(endOf('session-a'));
  await worker.tell(tokenOf('a'));
  assert.deepEqual([worker.token(), await worker.refresh()], ['', false]);
  await worker.tell({ ...tokenOf('a'), session: undefined }); // a page from before sessions had names
  assert.equal(worker.token(), '');

  const restarted = sessionWorker(kept, () => answer('a'));
  await restarted.tell(tokenOf('a'));
  assert.deepEqual([restarted.token(), await restarted.refresh()], ['', false]);
  await restarted.tell(tokenOf('a', 'signed in again'));
  assert.equal(restarted.token(), 'token-a');
  // Another tab hears of the first sign-out only now.
  await restarted.tell(endOf('session-a'));
  assert.equal(restarted.token(), 'token-a');
  // Messages that arrive before the restarted player has read what it kept are taken in their order.
  const again = sessionWorker(kept, () => answer('a'));
  await Promise.all([again.tell(tokenOf('a', 'signed in again')), again.tell(endOf('signed in again')), again.tell(tokenOf('a', 'signed in again'))]);
  assert.equal(again.token(), '');
});

test('after a change of account the page of the account before cannot give the player its token', async () => {
  const kept = new Map(), worker = sessionWorker(kept, () => answer('b'));
  await worker.tell(tokenOf('a'));
  await worker.tell(tokenOf('b'));
  await worker.tell(tokenOf('a'));
  assert.equal(worker.token(), 'token-b');
  const restarted = sessionWorker(kept, () => answer('b'));
  await restarted.tell(tokenOf('a'));
  assert.equal(restarted.token(), '');
  await restarted.tell({ ...tokenOf('b'), accessToken: 'renewed' }); // two tabs of one account renew as they like
  assert.equal(restarted.token(), 'renewed');
});

test('a page from before an update cannot give the player its token once someone has signed in by name', async () => {
  const kept = new Map(), worker = sessionWorker(kept, () => answer('b'));
  const old = { type: 'SISIC_DRIVE_TOKEN', accessToken: 'token of A', tokenVersion: 'old' };
  await worker.tell(old);
  assert.equal(worker.token(), 'token of A', 'right after the update nobody has a name yet');
  await worker.tell(tokenOf('b'));
  for (const late of [old, { ...old, account: 'a' }, { ...old, session: '' }, { ...old, session: 7 }]) {
    await worker.tell(late);
    assert.equal(worker.token(), 'token-b');
  }
  const restarted = sessionWorker(kept, () => answer('b'));
  await restarted.tell(old);
  assert.equal(restarted.token(), '');
  await restarted.tell({ ...tokenOf('b'), accessToken: 'renewed' });
  assert.equal(restarted.token(), 'renewed', 'the session of B is still the one that counts');
});

test('two open tabs: what the second one still sends after the first has signed out is not used', async t => {
  const stored = new Map(), before = ['localStorage', 'navigator', 'window'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  t.after(() => { before.forEach(([name, own]) => (own ? Object.defineProperty(globalThis, name, own) : delete globalThis[name])); openAccountStore(); });
  const put = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  put('localStorage', { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)), removeItem: key => stored.delete(key) });
  put('window', { location: { protocol: 'https:', href: 'https://sisic.test/' } });
  const sent = [];
  put('navigator', { onLine: true, serviceWorker: { controller: { postMessage: message => sent.push(message) } } });
  setOwnerStore(async decide => decide('', true));
  openAccountStore();
  t.mock.method(globalThis, 'fetch', async url => (String(url).includes('refresh') ? Response.json({ access_token: 'token of A', expires_in: 3600, account: 'A' }) : Response.json({ ok: true, revoked: true })));
  const worker = sessionWorker(new Map(), () => answer('a'));
  const deliver = async () => { for (const message of sent.splice(0)) await worker.tell(message); };

  await enterAccount('A');
  const first = new GoogleDriveService(), second = new GoogleDriveService();
  assert.deepEqual([await first.refreshTokenSilently(), await second.refreshTokenSilently()], [true, true]);
  await deliver();
  assert.equal(worker.token(), 'token of A');
  await first.logout();
  await deliver();
  second.syncTokenToServiceWorker(); // it has not heard yet
  await deliver();
  assert.equal(worker.token(), '');
  // A signs in again in the first tab, and only then does the second hear of the sign-out.
  stored.delete('sisic_signed_out');
  await first.refreshTokenSilently();
  await deliver();
  second.endSession();
  await deliver();
  assert.equal(worker.token(), 'token of A');
});

test('a Drive file that is no song is never served, and no address of the player opens as a page', async () => {
  const listeners = {}, page = '<script>alert(1)</script>';
  let mimeType = '', keptType = '', asked = 0;
  const context = workerContext({
    Response, Headers, Request, Blob, ReadableStream, AbortController, Uint8Array,
    self: { addEventListener: (type, run) => { listeners[type] = run; }, location: { origin: 'https://example.test', href: 'https://example.test/stream-sw.js' }, clients: { matchAll: async () => [] } },
    caches: { open: async () => ({
      match: async url => (keptType && String(url).includes('/heard/') ? new Response(page, { headers: { 'Content-Type': keptType, 'X-Song-Size': String(page.length) } }) : undefined),
      put: async () => {}, keys: async () => [], delete: async () => true,
    }) },
    fetch: async url => { asked += 1; return String(url).includes('fields=size') ? Response.json({ size: String(page.length), mimeType }) : new Response(page, { status: 206, headers: { 'Content-Type': mimeType } }); },
  });
  vm.runInContext("driveAccessToken = 'token'", context);
  const open = async (path, more = {}) => {
    const request = { url: `https://example.test${path}`, method: 'GET', mode: 'no-cors', destination: 'audio', headers: new Headers(), ...more };
    let answered;
    listeners.fetch({ request, respondWith: value => { answered = value; } });
    return await answered;
  };
  const safe = response => { assert.match(response.headers.get('Content-Type') || 'text/plain', /^(audio\/|text\/plain)/); assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff'); };
  for (mimeType of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'audio/mpeg, text/html', 'application/json']) {
    for (const range of [null, 'bytes=0-', 'bytes=0-9']) {
      const response = await open('/stream/file', { headers: new Headers(range ? { Range: range } : {}) });
      assert.equal(response.status, 415, `${mimeType} ${range}`);
      safe(response);
    }
  }
  for (const [given, expected] of [['audio/mpeg', 'audio/mpeg'], ['audio/x-m4a', 'audio/x-m4a'], ['video/mp4', 'audio/mp4'], ['application/octet-stream', 'audio/mpeg'], ['application/ogg', 'audio/ogg']]) {
    mimeType = given;
    vm.runInContext('fileMetadataCache.clear()', context);
    for (const range of [null, 'bytes=0-', 'bytes=5-9']) {
      const response = await open('/stream/file', { headers: new Headers(range ? { Range: range } : {}) });
      assert.deepEqual([response.ok, response.headers.get('Content-Type')], [true, expected]);
      safe(response);
      await response.arrayBuffer();
    }
  }
  keptType = 'text/html'; // a piece kept by the version before
  assert.equal((await open('/stream/file', { headers: new Headers({ Range: 'bytes=0-1' }) })).headers.get('Content-Type'), 'audio/ogg');
  asked = 0;
  for (const path of ['/stream/file', '/offline-audio/file']) {
    for (const more of [{ mode: 'navigate', destination: 'document' }, { mode: 'navigate', destination: 'iframe' }, { destination: 'embed' }, { destination: 'object' }]) {
      const response = await open(path, more);
      assert.equal(response.status, 403);
      safe(response);
    }
    assert.equal((await open(path, { method: 'POST' })).status, 405);
  }
  assert.equal(asked, 0);
});
