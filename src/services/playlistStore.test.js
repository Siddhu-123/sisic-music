import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import {
  loadMyPlaylists,
  migrateLegacyPlaylistsOnce,
  saveMyPlaylists,
} from './playlistStore.js';
import { resetUserDataApiAvailabilityCache } from './userDataApi.js';

const MIGRATION_KEY = 'sisic_playlists_migrated_v1';
const samplePlaylists = [
  {
    playlistKey: 'liked-songs',
    name: 'Liked Songs',
    source: 'sisic',
    songKeys: ['artist::song-1', 'artist::song-2'],
    updatedAt: '2026-12-10T00:00:00.000Z',
  },
  {
    playlistKey: 'chill-vibes',
    name: 'Chill Vibes',
    source: 'sisic',
    songKeys: ['artist::song-3'],
    updatedAt: '2026-12-10T00:00:00.000Z',
  },
];

const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
let storage;

beforeEach(() => {
  resetUserDataApiAvailabilityCache();
  storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
  else delete globalThis.localStorage;
  resetUserDataApiAvailabilityCache();
});

function fakeApi({
  available = true,
  playlists = [],
  updatedAt = null,
  getStatus = 200,
  putStatus = 200,
} = {}) {
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(url, 'https://app.test');
    requests.push({ target, ...options });
    if (target.pathname.endsWith('/taste')) {
      return new Response(JSON.stringify(available ? { ok: true } : { error: 'not_found' }), {
        status: available ? 200 : 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (options.method === 'PUT') {
      return new Response(JSON.stringify({ ok: putStatus === 200, updatedAt: 1700000000000 }), {
        status: putStatus,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ playlists, updatedAt }), {
      status: getStatus,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return requests;
}

function fakeDrive({ owner = true, playlists = samplePlaylists } = {}) {
  const calls = { ownership: [], reads: [], writes: [] };
  return {
    calls,
    async isFolderOwnedByMe(folderId) {
      calls.ownership.push(folderId);
      return owner;
    },
    async readPlaylistIndex(folderId) {
      calls.reads.push(folderId);
      return { playlists };
    },
    async writePlaylistIndex(folderId, nextPlaylists) {
      calls.writes.push({ folderId, playlists: nextPlaylists });
      return { playlists: nextPlaylists };
    },
  };
}

const options = driveService => ({ driveService, folderId: 'shared-folder' });

test('API playlists are loaded without reading the shared Drive playlist index', async () => {
  const requests = fakeApi({ playlists: samplePlaylists, updatedAt: 1700000000000 });
  const drive = fakeDrive({ playlists: [{ playlistKey: 'other', songKeys: ['x'] }] });
  const result = await loadMyPlaylists(options(drive));
  assert.deepEqual(result, { source: 'api', playlists: samplePlaylists });
  assert.equal(drive.calls.reads.length, 0);
  assert.equal(requests[1].target.pathname, '/api/me/playlists');
  assert.equal(requests[1].credentials, 'same-origin');
});

test('unavailable API falls back to Drive playlist index', async () => {
  fakeApi({ available: false });
  const drive = fakeDrive();
  const result = await loadMyPlaylists(options(drive));
  assert.deepEqual(result, { source: 'drive', playlists: samplePlaylists });
  assert.deepEqual(drive.calls.reads, ['shared-folder']);
});

test('API read failure rejects without falling back to shared Drive playlists', async () => {
  fakeApi({ getStatus: 401 });
  const drive = fakeDrive();
  await assert.rejects(loadMyPlaylists(options(drive)), /status 401/);
  assert.equal(drive.calls.reads.length, 0);
});

test('API saves write to /api/me/playlists and never write to the shared Drive index', async () => {
  const requests = fakeApi();
  const drive = fakeDrive();
  await saveMyPlaylists({ ...options(drive), playlists: samplePlaylists });
  assert.equal(requests[1].target.pathname, '/api/me/playlists');
  assert.equal(requests[1].method, 'PUT');
  assert.deepEqual(JSON.parse(requests[1].body), { playlists: samplePlaylists });
  assert.equal(drive.calls.writes.length, 0);
});

test('API save failure rejects without falling back to Drive', async () => {
  fakeApi({ putStatus: 503 });
  const drive = fakeDrive();
  await assert.rejects(saveMyPlaylists({ ...options(drive), playlists: samplePlaylists }), /status 503/);
  assert.equal(drive.calls.writes.length, 0);
});

test('unavailable API writes to Drive and propagates Drive write failures', async () => {
  fakeApi({ available: false });
  const drive = fakeDrive();
  await saveMyPlaylists({ ...options(drive), playlists: samplePlaylists });
  assert.deepEqual(drive.calls.writes, [{ folderId: 'shared-folder', playlists: samplePlaylists }]);

  drive.writePlaylistIndex = async () => {
    throw new Error('drive offline');
  };
  await assert.rejects(saveMyPlaylists({ ...options(drive), playlists: samplePlaylists }), /drive offline/);
});

test('empty owner playlists migrate once from Drive and persist flag; concurrent calls deduplicate', async () => {
  const requests = fakeApi();
  const drive = fakeDrive({ owner: true, playlists: samplePlaylists });

  await Promise.all([
    migrateLegacyPlaylistsOnce(options(drive)),
    migrateLegacyPlaylistsOnce(options(drive)),
  ]);

  const puts = requests.filter(request => request.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.deepEqual(JSON.parse(puts[0].body), { playlists: samplePlaylists });
  assert.deepEqual(drive.calls.ownership, ['shared-folder']);
  assert.deepEqual(drive.calls.reads, ['shared-folder']);
  assert.equal(storage.get(MIGRATION_KEY), '1');

  const requestCountBeforeRepeat = requests.length;
  await migrateLegacyPlaylistsOnce(options(drive));
  assert.equal(requests.length, requestCountBeforeRepeat);
  assert.equal(drive.calls.reads.length, 1);
});

test('brother (non-owner) never reads or migrates the shared Drive playlist index', async () => {
  const requests = fakeApi();
  const drive = fakeDrive({ owner: false, playlists: samplePlaylists });
  await migrateLegacyPlaylistsOnce(options(drive));
  assert.deepEqual(drive.calls.ownership, ['shared-folder']);
  assert.equal(drive.calls.reads.length, 0);
  assert.equal(requests.filter(request => request.method === 'PUT').length, 0);
  assert.equal(storage.has(MIGRATION_KEY), false);

  // Brother still starts empty when loading playlists from API
  const loaded = await loadMyPlaylists(options(drive));
  assert.deepEqual(loaded, { source: 'api', playlists: [] });
});

test('existing API playlists or saved empty row prevents migration and ownership check', async () => {
  const requests = fakeApi({ playlists: samplePlaylists, updatedAt: 1700000000000 });
  const drive = fakeDrive();
  await migrateLegacyPlaylistsOnce(options(drive));
  assert.equal(drive.calls.ownership.length, 0);
  assert.equal(drive.calls.reads.length, 0);
  assert.equal(requests.filter(request => request.method === 'PUT').length, 0);

  resetUserDataApiAvailabilityCache();
  const requestsSavedEmpty = fakeApi({ playlists: [], updatedAt: 1700000000000 });
  await migrateLegacyPlaylistsOnce(options(drive));
  assert.equal(drive.calls.ownership.length, 0);
  assert.equal(drive.calls.reads.length, 0);
  assert.equal(requestsSavedEmpty.filter(request => request.method === 'PUT').length, 0);
});

test('unavailable API prevents playlist migration', async () => {
  const requests = fakeApi({ available: false });
  const drive = fakeDrive();
  await migrateLegacyPlaylistsOnce(options(drive));
  assert.equal(requests.length, 1);
  assert.equal(drive.calls.ownership.length, 0);
  assert.equal(drive.calls.reads.length, 0);
});

test('failed playlist migration does not set flag and can be retried', async () => {
  fakeApi({ putStatus: 500 });
  const drive = fakeDrive();
  await assert.rejects(migrateLegacyPlaylistsOnce(options(drive)), /status 500/);
  assert.equal(storage.has(MIGRATION_KEY), false);

  const requests = fakeApi();
  await migrateLegacyPlaylistsOnce(options(drive));
  assert.equal(requests.filter(request => request.method === 'PUT').length, 1);
  assert.equal(storage.get(MIGRATION_KEY), '1');
});

test('empty Drive playlist index sets migration flag without writing empty payload', async () => {
  const requests = fakeApi();
  const drive = fakeDrive({ owner: true, playlists: [] });
  await migrateLegacyPlaylistsOnce(options(drive));
  assert.deepEqual(drive.calls.reads, ['shared-folder']);
  assert.equal(requests.filter(request => request.method === 'PUT').length, 0);
  assert.equal(storage.get(MIGRATION_KEY), '1');
});
