import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { GoogleDriveService } from './GoogleDriveService.js';
import {
  loadMyPlaybackEvents,
  migrateLegacyDriveHistoryOnce,
  playbackEventToApi,
  rowToPlaybackEvent,
  writePlaybackEvent,
} from './playbackHistory.js';
import { resetUserDataApiAvailabilityCache } from './userDataApi.js';

const MIGRATION_KEY = 'sisic_history_migrated_v1';
const row = {
  id: 'event-1', song_key: 'artist::track', event_type: 'user-skip',
  seconds_played: 21, duration_seconds: 180, skip_reason: 'next',
  session_id: 'session-1', context_json: '{"hour":9}',
  source_surface: 'radio', created_at: 1796850000000,
};
const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
let storage;

beforeEach(() => {
  resetUserDataApiAvailabilityCache();
  storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
  else delete globalThis.localStorage;
  resetUserDataApiAvailabilityCache();
});

function fakeApi({ available = true, rows = [], getStatus = 200, postStatus = 200 } = {}) {
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const target = new URL(url, 'https://app.test');
    requests.push({ target, ...options });
    const status = target.pathname.endsWith('/taste') ? (available ? 200 : 404)
      : options.method === 'POST' ? postStatus : getStatus;
    return new Response(JSON.stringify(options.method === 'POST'
      ? { ok: status === 200, accepted: JSON.parse(options.body).events.length }
      : { events: rows }), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return requests;
}

function fakeDrive({ owner = true, events = [rowToPlaybackEvent(row)] } = {}) {
  const calls = { ownership: [], reads: [], writes: [] };
  return {
    calls,
    async isFolderOwnedByMe(folderId) { calls.ownership.push(folderId); return owner; },
    async readPlaybackLog(folderId) { calls.reads.push(folderId); return { events }; },
    async appendPlaybackLog(folderId, event) { calls.writes.push({ folderId, event }); return event; },
  };
}

const options = driveService => ({ driveService, folderId: 'shared-folder' });

test('API row maps to camelCase history with ISO date and round-trips all API fields', () => {
  const event = rowToPlaybackEvent(row);
  assert.equal(event.createdAt, new Date(row.created_at).toISOString());
  assert.equal(event.positionSeconds, 21);
  assert.deepEqual(event.context, { hour: 9 });
  assert.deepEqual(playbackEventToApi(event), row);
});

test('history context handles null, malformed JSON, and non-object JSON', () => {
  for (const context_json of [null, 'bad-json', 'null', '[]', '4', '"text"']) {
    const event = rowToPlaybackEvent({ ...row, context_json });
    assert.equal(event.context, null);
    assert.equal(playbackEventToApi(event).context_json, null);
  }
});

test('event mapping uses position and source fallbacks and preserves epoch zero', () => {
  const mapped = playbackEventToApi({ id: 'minimal', positionSeconds: 5, source: 'queue', createdAt: 0 });
  assert.equal(mapped.seconds_played, 5);
  assert.equal(mapped.source_surface, 'queue');
  assert.equal(mapped.created_at, 0);
  assert.equal(mapped.context_json, null);
});

test('API history is used without reading the shared Drive log', async () => {
  const requests = fakeApi({ rows: [row] });
  const drive = fakeDrive();
  const result = await loadMyPlaybackEvents(options(drive));
  assert.equal(result.source, 'api');
  assert.deepEqual(result.events, [rowToPlaybackEvent(row)]);
  assert.equal(drive.calls.reads.length, 0);
  assert.equal(requests[1].credentials, 'same-origin');
});

test('a later start asks only for the last days and adds the kept rows', async () => {
  const DAY = 86400000, now = row.created_at + DAY;
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...row, id: `e${i}`, created_at: row.created_at - i * DAY }));
  let kept = null;
  const copy = { read: async () => kept, write: async value => { kept = value; } };
  const server = [...rows];
  const asked = [];
  globalThis.fetch = async url => {
    const target = new URL(url, 'https://app.test');
    if (target.pathname.endsWith('/taste')) return new Response('null', { headers: { 'Content-Type': 'application/json' } });
    const since = Number(target.searchParams.get('since') || 0);
    const events = server.filter(item => item.created_at >= since).sort((a, b) => b.created_at - a.created_at);
    asked.push(events.length);
    return new Response(JSON.stringify({ events }), { headers: { 'Content-Type': 'application/json' } });
  };
  const load = at => loadMyPlaybackEvents({ ...options(fakeDrive()), copy, now: at });
  assert.equal((await load(now)).events.length, 30);
  server.push({ ...row, id: 'new', created_at: now }, { ...row, id: 'late', created_at: now - 1.5 * DAY });
  const second = await load(now + 1);
  assert.deepEqual(asked, [30, 6], 'the second time only three days');
  assert.deepEqual(second.events.map(event => event.id).slice(0, 4), ['new', 'e0', 'late', 'e1']);
  assert.equal(second.events.length, 32);
  await load(now + 8 * DAY);
  assert.equal(asked.at(-1), 32, 'everything once a week');
  // Another account signed in on this device: nothing of the kept copy may show.
  server.splice(0, server.length, { ...row, id: 'theirs', created_at: now + 9 * DAY });
  assert.deepEqual((await load(now + 9 * DAY)).events.map(event => event.id), ['theirs']);
});

test('once the API has answered, a bad moment never falls back to the shared Drive log', async () => {
  fakeApi();
  await loadMyPlaybackEvents(options(fakeDrive()));
  for (const fetchImpl of [async () => { throw new TypeError('offline'); }, async () => new Response('', { status: 503 })]) {
    resetUserDataApiAvailabilityCache();
    globalThis.fetch = fetchImpl;
    const drive = fakeDrive();
    await assert.rejects(loadMyPlaybackEvents(options(drive)));
    await assert.rejects(writePlaybackEvent({ ...options(drive), event: rowToPlaybackEvent(row) }));
    assert.deepEqual([drive.calls.reads.length, drive.calls.writes.length], [0, 0]);
  }
});

test('unavailable API falls back to Drive history', async () => {
  fakeApi({ available: false });
  const drive = fakeDrive();
  const result = await loadMyPlaybackEvents(options(drive));
  assert.deepEqual(result, { source: 'drive', events: [rowToPlaybackEvent(row)] });
  assert.deepEqual(drive.calls.reads, ['shared-folder']);
});

test('API read failures reject without exposing shared Drive history', async () => {
  fakeApi({ getStatus: 401 });
  const drive = fakeDrive();
  await assert.rejects(loadMyPlaybackEvents(options(drive)), /status 401/);
  assert.equal(drive.calls.reads.length, 0);
});

test('API writes serialize events and never append to the shared log', async () => {
  const requests = fakeApi();
  const drive = fakeDrive();
  await writePlaybackEvent({ ...options(drive), event: rowToPlaybackEvent(row) });
  assert.deepEqual(JSON.parse(requests[1].body), { events: [row] });
  assert.equal(drive.calls.writes.length, 0);
});

test('API write failure rejects for outbox retry without a Drive fallback', async () => {
  fakeApi({ postStatus: 503 });
  const drive = fakeDrive();
  await assert.rejects(writePlaybackEvent({ ...options(drive), event: rowToPlaybackEvent(row) }), /status 503/);
  assert.equal(drive.calls.writes.length, 0);
});

test('unavailable API writes to Drive and propagates Drive write failures', async () => {
  fakeApi({ available: false });
  const drive = fakeDrive();
  const event = rowToPlaybackEvent(row);
  await writePlaybackEvent({ ...options(drive), event });
  assert.deepEqual(drive.calls.writes, [{ folderId: 'shared-folder', event }]);
  drive.appendPlaybackLog = async () => { throw new Error('offline'); };
  await assert.rejects(writePlaybackEvent({ ...options(drive), event }), /offline/);
});

test('empty owner history migrates in chunks of 200 and persists a done flag', async () => {
  const requests = fakeApi();
  const events = Array.from({ length: 451 }, (_, i) => ({ ...rowToPlaybackEvent(row), id: `legacy-${i}` }));
  const drive = fakeDrive({ events });
  await Promise.all([migrateLegacyDriveHistoryOnce(options(drive)), migrateLegacyDriveHistoryOnce(options(drive))]);
  const posts = requests.filter(request => request.method === 'POST');
  assert.deepEqual(posts.map(request => JSON.parse(request.body).events.length), [200, 200, 51]);
  assert.deepEqual(posts.flatMap(request => JSON.parse(request.body).events), events.map(playbackEventToApi));
  assert.deepEqual(drive.calls.ownership, ['shared-folder']);
  assert.equal(storage.get(MIGRATION_KEY), '1');
  const count = requests.length;
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.equal(requests.length, count);
  assert.equal(drive.calls.reads.length, 1);
});

test('non-owner never reads or migrates the shared Drive log', async () => {
  const requests = fakeApi();
  const drive = fakeDrive({ owner: false });
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.deepEqual(drive.calls.ownership, ['shared-folder']);
  assert.equal(drive.calls.reads.length, 0);
  assert.equal(requests.filter(request => request.method === 'POST').length, 0);
  assert.equal(storage.has(MIGRATION_KEY), false);
});

test('existing API history prevents legacy migration and ownership lookup', async () => {
  const requests = fakeApi({ rows: [row] });
  const drive = fakeDrive();
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.equal(requests[1].target.searchParams.get('limit'), '1');
  assert.equal(drive.calls.ownership.length, 0);
  assert.equal(drive.calls.reads.length, 0);
});

test('unavailable API prevents migration', async () => {
  const requests = fakeApi({ available: false });
  const drive = fakeDrive();
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.equal(requests.length, 1);
  assert.equal(drive.calls.ownership.length, 0);
  assert.equal(drive.calls.reads.length, 0);
});

test('failed migration does not mark history migrated and can be retried', async () => {
  fakeApi({ postStatus: 500 });
  const drive = fakeDrive();
  await assert.rejects(migrateLegacyDriveHistoryOnce(options(drive)), /status 500/);
  assert.equal(storage.has(MIGRATION_KEY), false);
  const requests = fakeApi();
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.equal(requests.filter(request => request.method === 'POST').length, 1);
  assert.equal(storage.get(MIGRATION_KEY), '1');
});

test('ownership request checks ownedByMe with one encoded files.get', async () => {
  const service = new GoogleDriveService();
  const urls = [];
  service.driveGet = async url => { urls.push(new URL(url)); return { json: async () => ({ ownedByMe: true }) }; };
  assert.equal(await service.isFolderOwnedByMe('folder/id'), true);
  assert.equal(urls.length, 1);
  assert.equal(urls[0].pathname, '/drive/v3/files/folder%2Fid');
  assert.equal(urls[0].searchParams.get('fields'), 'ownedByMe');
  service.driveGet = async () => ({ json: async () => ({}) });
  assert.equal(await service.isFolderOwnedByMe('folder'), false);
});
