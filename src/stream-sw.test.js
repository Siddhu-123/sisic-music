import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

function workerContext() {
  const context = {
    URL,
    setTimeout,
    clearTimeout,
    self: {
      addEventListener() {},
      location: { origin: 'https://example.test' },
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
