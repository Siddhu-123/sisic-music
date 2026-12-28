import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function setup() {
  const stores = new Map();
  const listeners = {};
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      const key = value => typeof value === 'string' ? value : value.url;
      return {
        async match(value) { return store.get(key(value))?.clone(); },
        async put(value, response) { store.set(key(value), response.clone()); },
        async delete(value) { return store.delete(key(value)); },
        async add(value) { store.set(key(value), new Response('offline fallback')); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
    async match(value) {
      for (const name of stores.keys()) {
        const response = await (await this.open(name)).match(value);
        if (response) return response;
      }
    },
  };
  const context = { URL, Request, Response, Headers, Blob, caches, setTimeout, clearTimeout,
    self: { skipWaiting: async () => {}, clients: { claim: async () => {} }, location: { origin: 'https://example.test', href: 'https://example.test/app/stream-sw.js' },
      addEventListener(type, fn) { listeners[type] = fn; } } };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../public/stream-sw.js', import.meta.url), 'utf8'), context);
  return { context, caches, listeners };
}

test('offline audio serves full content, byte ranges, suffix ranges, HEAD, and unsatisfiable ranges', async () => {
  const { context, caches } = setup();
  const cache = await caches.open('sisic-offline-audio-v1');
  await cache.put('https://example.test/app/offline-audio/abc', new Response('0123456789', {
    headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '10' },
  }));

  context.req = new Request('https://example.test/app/offline-audio/abc', { headers: { Range: 'bytes=2-5' } });
  let response = await vm.runInContext("serveOfflineAudio('abc', req)", context);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(response.headers.get('Content-Range'), 'bytes 2-5/10');
  assert.equal(response.headers.get('Content-Length'), '4');
  assert.equal(await response.text(), '2345');

  context.req = new Request('https://example.test/app/offline-audio/abc', { headers: { Range: 'bytes=-3' } });
  response = await vm.runInContext("serveOfflineAudio('abc', req)", context);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 7-9/10');
  assert.equal(response.headers.get('Content-Length'), '3');
  assert.equal(await response.text(), '789');

  // Suffix larger than file size clamps to byte 0.
  context.req = new Request('https://example.test/app/offline-audio/abc', { headers: { Range: 'bytes=-999' } });
  response = await vm.runInContext("serveOfflineAudio('abc', req)", context);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 0-9/10');
  assert.equal(response.headers.get('Content-Length'), '10');
  assert.equal(await response.text(), '0123456789');

  // Open-ended byte range serves from start to EOF as 206.
  context.req = new Request('https://example.test/app/offline-audio/abc', { headers: { Range: 'bytes=0-' } });
  response = await vm.runInContext("serveOfflineAudio('abc', req)", context);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 0-9/10');
  assert.equal(await response.text(), '0123456789');

  // HEAD request returns headers with empty body.
  context.req = new Request('https://example.test/app/offline-audio/abc', { method: 'HEAD', headers: { Range: 'bytes=2-5' } });
  response = await vm.runInContext("serveOfflineAudio('abc', req)", context);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 2-5/10');
  assert.equal(response.headers.get('Content-Length'), '4');
  assert.equal(await response.text(), '');

  // Unsupported method returns 405.
  context.req = new Request('https://example.test/app/offline-audio/abc', { method: 'POST' });
  response = await vm.runInContext("serveOfflineAudio('abc', req)", context);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('Allow'), 'GET, HEAD');

  // Unsatisfiable ranges return 416 with total size.
  context.req = new Request('https://example.test/app/offline-audio/abc', { headers: { Range: 'bytes=20-' } });
  response = await vm.runInContext("serveOfflineAudio('abc', req)", context);
  assert.equal(response.status, 416);
  assert.equal(response.headers.get('Content-Range'), 'bytes */10');

  // Full request without Range returns 200.
  context.req = new Request('https://example.test/app/offline-audio/abc');
  response = await vm.runInContext("serveOfflineAudio('abc', req)", context);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(await response.text(), '0123456789');
});

test('offline audio rejects and cleans up incomplete or non-audio cached entries and malformed routes', async () => {
  const { context, caches, listeners } = setup();
  const cache = await caches.open('sisic-offline-audio-v1');

  await cache.put('https://example.test/app/offline-audio/partial', new Response('0123', {
    headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '10' },
  }));
  context.req = new Request('https://example.test/app/offline-audio/partial');
  let response = await vm.runInContext("serveOfflineAudio('partial', req)", context);
  assert.equal(response.status, 404);
  assert.equal(await cache.match('https://example.test/app/offline-audio/partial'), undefined);

  await cache.put('https://example.test/app/offline-audio/html', new Response('<html>bad</html>', {
    headers: { 'Content-Type': 'text/html' },
  }));
  context.req = new Request('https://example.test/app/offline-audio/html');
  response = await vm.runInContext("serveOfflineAudio('html', req)", context);
  assert.equal(response.status, 404);
  assert.equal(await cache.match('https://example.test/app/offline-audio/html'), undefined);

  // Malformed offline-audio route is answered locally with 404 instead of hitting network.
  let responded;
  listeners.fetch({
    request: new Request('https://example.test/app/offline-audio/'),
    respondWith(p) { responded = p; },
  });
  assert.equal((await responded).status, 404);
});

test('shell serves the network index first, stores it, and serves hashed assets cache first', async () => {
  const { context, caches, listeners } = setup();
  const cache = await caches.open('sisic-app-shell-v1');
  await cache.put('https://example.test/app/index.html', new Response('old shell'));
  await cache.put('https://example.test/app/assets/main-12345678.js', new Response('old asset'));
  let calls = 0;
  context.fetch = async () => { calls++; return new Response('new shell'); };
  let result;
  let background;
  listeners.fetch({ request: { url: 'https://example.test/app/', method: 'GET', mode: 'navigate' }, respondWith(p) { result = p; }, waitUntil(p) { background = p; } });
  assert.equal(await (await result).text(), 'new shell');
  await background;
  assert.equal(await (await cache.match('https://example.test/app/index.html')).text(), 'new shell');
  listeners.fetch({ request: new Request('https://example.test/app/assets/main-12345678.js'), respondWith(p) { result = p; } });
  assert.equal(await (await result).text(), 'old asset');
  assert.equal(calls, 1);
});

test('shell falls back to the cached index when offline or when the network is too slow', async () => {
  const { context, caches, listeners } = setup();
  const cache = await caches.open('sisic-app-shell-v1');
  await cache.put('https://example.test/app/index.html', new Response('old shell'));
  const open = () => {
    let result;
    listeners.fetch({ request: { url: 'https://example.test/app/', method: 'GET', mode: 'navigate' }, respondWith(p) { result = p; }, waitUntil() {} });
    return result;
  };
  context.fetch = async () => { throw new TypeError('offline'); };
  assert.equal(await (await open()).text(), 'old shell');
  context.fetch = () => new Promise(() => {});
  context.setTimeout = fn => { fn(); return 0; };
  assert.equal(await (await open()).text(), 'old shell');
});

test('a redirected index (Cloudflare Pages /index.html -> /) is stored and served as a plain response', async () => {
  const { context, caches, listeners } = setup();
  const cache = await caches.open('sisic-app-shell-v1');
  context.fetch = async () => {
    const response = new Response('shell after redirect', { status: 200 });
    Object.defineProperty(response, 'redirected', { value: true });
    return response;
  };
  let result;
  let background;
  listeners.fetch({ request: { url: 'https://example.test/app/', method: 'GET', mode: 'navigate' }, respondWith(p) { result = p; }, waitUntil(p) { background = p; } });
  const served = await result;
  assert.equal(served.redirected, false);
  assert.equal(await served.text(), 'shell after redirect');
  await background;
  const stored = await cache.match('https://example.test/app/index.html');
  assert.equal(stored.redirected, false);
  assert.equal(await stored.text(), 'shell after redirect');
});

test('server routes like /api/auth/login are never answered with the cached app page', async () => {
  const { context, listeners } = setup();
  context.fetch = async () => new Response('shell');
  for (const url of ['https://example.test/app/api/auth/login', 'https://example.test/app/api/auth/callback?code=x']) {
    let used = false;
    listeners.fetch({ request: { url, method: 'GET', mode: 'navigate' }, respondWith() { used = true; }, waitUntil() {} });
    assert.equal(used, false, url);
  }
});

test('shell is served for app routes but not for other documents', async () => {
  const { context, listeners } = setup();
  context.fetch = async () => new Response('shell');
  const answered = url => {
    let used = false;
    listeners.fetch({ request: { url, method: 'GET', mode: 'navigate' }, respondWith() { used = true; }, waitUntil() {} });
    return used;
  };
  assert.equal(answered('https://example.test/app/'), true);
  assert.equal(answered('https://example.test/app/index.html'), true);
  assert.equal(answered('https://example.test/app/library'), true);
  assert.equal(answered('https://example.test/app/offline.html'), false);
  assert.equal(answered('https://example.test/app/tests/e2e/recommendations.html'), false);
});

test('a failed shell asset fetch keeps the previously working index', async () => {
  const { context, caches } = setup();
  const cache = await caches.open('sisic-app-shell-v1');
  const index = 'https://example.test/app/index.html';
  await cache.put(index, new Response('working shell'));
  context.cache = cache;
  context.response = new Response('<script src="/app/assets/new-12345678.js"></script>');
  context.fetch = async () => new Response('unavailable', { status: 503 });
  await assert.rejects(vm.runInContext('cacheShellResponse(cache, response)', context), /shell asset/);
  assert.equal(await (await cache.match(index)).text(), 'working shell');
});


test('failed install keeps the old shell when the worker activates', async () => {
  const { context, caches, listeners } = setup();
  const previous = await caches.open('sisic-app-shell-old');
  await previous.put('https://example.test/app/index.html', new Response('working shell'));
  const fallback = await caches.open('sisic-offline-fallback-v1');
  await fallback.put('https://example.test/app/__sisic_shell_version__', new Response('sisic-app-shell-old'));
  context.fetch = async url => url.endsWith('index.html')
    ? new Response('<script src="/app/assets/new-12345678.js"></script>')
    : new Response('unavailable', { status: 503 });
  let pending;
  listeners.install({ waitUntil(p) { pending = p; } });
  await pending;
  listeners.activate({ waitUntil(p) { pending = p; } });
  await pending;
  assert.ok((await caches.keys()).includes('sisic-app-shell-old'));
  assert.equal(await (await previous.match('https://example.test/app/index.html')).text(), 'working shell');
});

test('failed install for an unchanged shell preserves the existing active shell cache', async () => {
  const html = '<script src="/app/assets/unchanged-12345678.js"></script>';
  let hash = 2166136261;
  for (const char of html) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  const activeShellName = `sisic-app-shell-${(hash >>> 0).toString(16)}`;

  const { context, caches, listeners } = setup();
  const existingShell = await caches.open(activeShellName);
  await existingShell.put('https://example.test/app/index.html', new Response('working shell'));
  const fallback = await caches.open('sisic-offline-fallback-v1');
  await fallback.put('https://example.test/app/__sisic_shell_version__', new Response(activeShellName));

  // Unchanged index.html matches activeShellName, while asset precache fails (e.g. 503/offline).
  context.fetch = async url => url.endsWith('index.html')
    ? new Response(html)
    : new Response('unavailable', { status: 503 });

  let pending;
  listeners.install({ waitUntil(p) { pending = p; } });
  await pending;
  listeners.activate({ waitUntil(p) { pending = p; } });
  await pending;

  assert.ok((await caches.keys()).includes(activeShellName));
  assert.equal(await (await existingShell.match('https://example.test/app/index.html')).text(), 'working shell');
});

test('the app page sent for a missing script is never kept or served as that script', async () => {
  const { context, caches } = setup();
  context.fetch = async () => new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  context.req = new Request('https://example.test/app/assets/part-12345678.js');
  const response = await vm.runInContext('assetResponse(req)', context);
  assert.equal(response.status, 404);
  for (const name of await caches.keys()) assert.equal(await (await caches.open(name)).match(context.req), undefined);

  context.cache = await caches.open('new-shell');
  context.page = new Response('<script src="/app/assets/part-12345678.js"></script>');
  await assert.rejects(vm.runInContext('cacheShellResponse(cache, page)', context));
});
