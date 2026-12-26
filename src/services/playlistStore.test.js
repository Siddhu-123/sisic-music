import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import {
  bringInMyPlaylists,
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

const list = (playlistKey, ...songKeys) => ({ playlistKey, name: playlistKey, songKeys });
const songsOf = playlists => Object.fromEntries(playlists.map(item => [item.playlistKey, [...item.songKeys].sort().join('')]));

// One device: its own playlists, and what it last agreed on with the account.
function fakeDevice(playlists, base = null) {
  return {
    playlists,
    base,
    snapshot: async function () { return this.playlists; },
    async apply(before, after) { this.playlists = after; },
    readBase: async function () { return this.base; },
    writeBase: async function (value) { this.base = value; },
  };
}

// The account, answering as functions/api/me does: a save based on an old version is refused.
function fakeAccount(playlists) {
  const account = { playlists, updatedAt: 1 };
  globalThis.fetch = async (url, { method, body } = {}) => {
    if (String(url).endsWith('/taste')) return Response.json({});
    if (method !== 'PUT') return Response.json(account);
    const sent = JSON.parse(body);
    if (sent.baseUpdatedAt !== account.updatedAt) return Response.json({ error: 'conflict' }, { status: 409 });
    account.playlists = sent.playlists; account.updatedAt += 1;
    return Response.json({ ok: true, updatedAt: account.updatedAt });
  };
  return account;
}
const save = (device, extra) => saveMyPlaylists({ ...options(fakeDrive()), snapshot: () => device.snapshot(), device, ...extra });

const options = driveService => ({ driveService, folderId: 'shared-folder' });

test('the account\'s playlists come in without reading the shared Drive playlist index', async () => {
  const requests = fakeApi({ playlists: samplePlaylists, updatedAt: 1700000000000 });
  const phone = fakeDevice([]);
  await bringInMyPlaylists(phone);
  assert.deepEqual(songsOf(phone.playlists), songsOf(samplePlaylists));
  assert.deepEqual(phone.base, { playlists: samplePlaylists, updatedAt: 1700000000000 });
  assert.equal(requests[0].target.pathname, '/api/me/playlists');
  assert.equal(requests[0].credentials, 'same-origin');
});

test('when the account cannot be read, the playlists on the device stay', async () => {
  fakeApi({ getStatus: 401 });
  const phone = fakeDevice(samplePlaylists);
  await assert.rejects(bringInMyPlaylists(phone), /status 401/);
  assert.equal(phone.playlists, samplePlaylists);
});

test('API saves write to /api/me/playlists and never write to the shared Drive index', async () => {
  const requests = fakeApi();
  const drive = fakeDrive();
  const device = fakeDevice(samplePlaylists, { playlists: samplePlaylists, updatedAt: 5 });
  await saveMyPlaylists({ ...options(drive), snapshot: () => device.snapshot(), device });
  assert.equal(requests[1].target.pathname, '/api/me/playlists');
  assert.equal(requests[1].method, 'PUT');
  assert.deepEqual(JSON.parse(requests[1].body), { playlists: samplePlaylists, baseUpdatedAt: 5 });
  assert.equal(drive.calls.writes.length, 0);
});

test('API save failure rejects without falling back to Drive', async () => {
  fakeApi({ putStatus: 503 });
  const drive = fakeDrive();
  await assert.rejects(saveMyPlaylists({ ...options(drive), snapshot: async () => samplePlaylists, device: fakeDevice(samplePlaylists) }), /status 503/);
  assert.equal(drive.calls.writes.length, 0);
});

test('unavailable API writes to Drive and propagates Drive write failures', async () => {
  fakeApi({ available: false });
  const drive = fakeDrive();
  await saveMyPlaylists({ ...options(drive), snapshot: async () => samplePlaylists, device: fakeDevice(samplePlaylists) });
  assert.deepEqual(drive.calls.writes, [{ folderId: 'shared-folder', playlists: samplePlaylists }]);

  drive.writePlaylistIndex = async () => {
    throw new Error('drive offline');
  };
  await assert.rejects(saveMyPlaylists({ ...options(drive), snapshot: async () => samplePlaylists, device: fakeDevice(samplePlaylists) }), /drive offline/);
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

test('changes made on two devices are both kept', async () => {
  const start = [list('gym', 'a', 'b'), list('old', 'x')];
  const account = fakeAccount(start);
  const phone = fakeDevice(start, { playlists: start, updatedAt: 1 });
  const laptop = fakeDevice(start, { playlists: start, updatedAt: 1 });

  phone.playlists = [list('gym', 'b', 'c'), list('new', 'n')]; // took out a, added c, deleted "old", made "new"
  await save(phone, { deletedKey: 'old' });
  laptop.playlists = [list('gym', 'a', 'b', 'd'), list('old', 'x')]; // added d, knows nothing of the phone's changes
  await save(laptop);

  const both = { gym: 'bcd', new: 'n' };
  assert.deepEqual(songsOf(account.playlists), both);
  assert.deepEqual(songsOf(laptop.playlists), both);
  await bringInMyPlaylists(phone);
  assert.deepEqual(songsOf(phone.playlists), both);
});

test('two saves in a row do not drop what the first one brought in from another device', async () => {
  const start = [list('gym', 'a')];
  const account = fakeAccount([list('gym', 'a', 'x')]);
  account.updatedAt = 2;
  const phone = fakeDevice(start, { playlists: start, updatedAt: 1 });
  await Promise.all([save(phone), save(phone)]);
  assert.deepEqual(songsOf(account.playlists), { gym: 'ax' });
});

test('a device that never agreed on anything takes nothing out, but its own deletion counts', async () => {
  const account = fakeAccount([list('gym', 'a'), list('gone', 'x')]);
  const phone = fakeDevice([list('gym', 'b')]);
  await save(phone, { deletedKey: 'gone' });
  assert.deepEqual(songsOf(account.playlists), { gym: 'ab' });
});

test('what is not saved yet survives a reload of the account', async () => {
  const start = [list('gym', 'a', 'b')];
  const phone = fakeDevice([list('gym', 'b', 'c')], { playlists: start, updatedAt: 1 });
  fakeAccount([list('gym', 'a', 'b', 'd')]);
  await bringInMyPlaylists(phone);
  assert.deepEqual(songsOf(phone.playlists), { gym: 'bcd' });
});

test('the last playlist deleted on another device goes here too; an account never used takes nothing', async () => {
  const start = [list('gym', 'a')];
  const account = fakeAccount([]);
  account.updatedAt = 2;
  const phone = fakeDevice(start, { playlists: start, updatedAt: 1 });
  await bringInMyPlaylists(phone);
  assert.deepEqual(phone.playlists, []);

  account.updatedAt = null;
  const other = fakeDevice(start, { playlists: start, updatedAt: 1 });
  await bringInMyPlaylists(other);
  assert.deepEqual(songsOf(other.playlists), { gym: 'a' });
});

test('another person signing in on the same browser does not get the first one\'s playlists', async () => {
  const start = [list('gym', 'a')];
  const account = fakeAccount([list('mine', 'z')]);
  const browser = fakeDevice(start, { playlists: start, updatedAt: 900 });
  await bringInMyPlaylists(browser);
  assert.deepEqual(songsOf(browser.playlists), { mine: 'z' });
  await save(browser);
  assert.deepEqual(songsOf(account.playlists), { mine: 'z' });
});
