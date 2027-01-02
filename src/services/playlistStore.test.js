import process from 'node:process';
import { setImmediate } from 'node:timers';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import {
  bringInMyPlaylists,
  exportRights,
  migrateLegacyPlaylistsOnce,
  saveMyPlaylists,
} from './playlistStore.js';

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
  delete process.env.VITE_USER_DATA_IN_DRIVE;
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
  else delete globalThis.localStorage;
});

function fakeApi({
  playlists = [],
  updatedAt = null,
  getStatus = 200,
  putStatus = 200,
} = {}) {
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(url, 'https://app.test');
    requests.push({ target, ...options });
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
    readSent: async function () { return this.sent; },
    writeSent: async function (value) { this.sent = value; },
    atOnce: work => work(),
  };
}

// The account, answering as functions/api/me does: a save based on an old version is refused.
function fakeAccount(playlists) {
  const account = { playlists, updatedAt: 1 };
  globalThis.fetch = async (url, { method, body } = {}) => {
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
  assert.equal(requests[0].target.pathname, '/api/me/playlists');
  assert.equal(requests[0].method, 'PUT');
  assert.deepEqual(JSON.parse(requests[0].body), { playlists: samplePlaylists, baseUpdatedAt: 5 });
  assert.equal(drive.calls.writes.length, 0);
});

test('API save failure rejects without falling back to Drive', async () => {
  fakeApi({ putStatus: 503 });
  const drive = fakeDrive();
  await assert.rejects(saveMyPlaylists({ ...options(drive), snapshot: async () => samplePlaylists, device: fakeDevice(samplePlaylists) }), /status 503/);
  assert.equal(drive.calls.writes.length, 0);
});

test('a build that keeps it in Drive: writes to Drive and propagates Drive write failures', async () => {
  fakeApi();
  process.env.VITE_USER_DATA_IN_DRIVE = '1';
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
  assert.deepEqual(JSON.parse(puts[0].body), { playlists: samplePlaylists, baseUpdatedAt: null });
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

  const requestsSavedEmpty = fakeApi({ playlists: [], updatedAt: 1700000000000 });
  await migrateLegacyPlaylistsOnce(options(drive));
  assert.equal(drive.calls.ownership.length, 0);
  assert.equal(drive.calls.reads.length, 0);
  assert.equal(requestsSavedEmpty.filter(request => request.method === 'PUT').length, 0);
});

test('a build that keeps it in Drive: prevents playlist migration', async () => {
  const requests = fakeApi();
  process.env.VITE_USER_DATA_IN_DRIVE = '1';
  const drive = fakeDrive();
  await migrateLegacyPlaylistsOnce(options(drive));
  assert.equal(requests.length, 0);
  assert.equal(drive.calls.ownership.length, 0);
  assert.equal(drive.calls.reads.length, 0);
});

test('playlists another device saves while the old ones are being moved are kept', async () => {
  for (const when of ['before the ownership answer', 'at the first save']) {
    const account = fakeAccount([]);
    account.updatedAt = null;
    const drive = fakeDrive({ playlists: [list('gym', 'a'), list('old', 'x')] }), phone = fakeDevice([list('gym', 'b'), list('new', 'n')]);
    const other = () => save(phone);
    if (when === 'before the ownership answer') drive.isFolderOwnedByMe = async () => { await other(); return true; };
    else { const { fetch } = globalThis; let done = false; globalThis.fetch = async (url, options) => { if (options?.method === 'PUT' && !done) { done = true; await other(); } return fetch(url, options); }; }
    await migrateLegacyPlaylistsOnce(options(drive));
    assert.deepEqual(songsOf(account.playlists), { gym: 'ab', new: 'n', old: 'x' }, when);
    assert.equal(storage.get(MIGRATION_KEY), '1');
    storage.clear();
  }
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
  account.updatedAt = 901;
  const browser = fakeDevice(start, { playlists: start, updatedAt: 900 });
  await bringInMyPlaylists(browser);
  assert.deepEqual(songsOf(browser.playlists), { mine: 'z' });
  await save(browser);
  assert.deepEqual(songsOf(account.playlists), { mine: 'z' });
});

test('a playlist deleted on one device and changed on another stays whole, whichever saves first', async () => {
  const changes = {
    'a song added': [list('trip', 'a', 'b', 'c')], 'a song taken out': [list('trip', 'b')], renamed: [{ ...list('trip', 'a', 'b'), name: 'Holiday' }],
    nothing: [list('trip', 'a', 'b')],
  };
  for (const [change, playlists] of Object.entries(changes)) {
    for (const first of ['the deletion', 'the change']) {
      const start = [list('trip', 'a', 'b')], account = fakeAccount(start);
      const phone = fakeDevice([], { playlists: start, updatedAt: 1 }), laptop = fakeDevice(playlists, { playlists: start, updatedAt: 1 });
      const steps = [() => save(phone, { deletedKey: 'trip' }), () => save(laptop)];
      for (const step of first === 'the deletion' ? steps : steps.reverse()) await step();
      await bringInMyPlaylists(phone);
      await bringInMyPlaylists(laptop);
      const expected = change === 'nothing' ? [] : playlists.map(({ name, songKeys }) => [name, songKeys]);
      for (const place of [account, phone, laptop]) assert.deepEqual(place.playlists.map(({ name, songKeys }) => [name, songKeys]), expected, `${change}, ${first} first`);
      // Deleting it once more, with the change seen, takes it away.
      phone.playlists = [];
      await save(phone, { deletedKey: 'trip' });
      assert.deepEqual(account.playlists, []);
    }
  }
});

test('the export brings playlists only to its owner, and not when that could not be found out', async () => {
  const none = { ownsSpotifyExport: false, alreadyLinked: false };
  const asked = (isOwner, knows = false) => exportRights({ isOwner, knowsImportedLinks: async () => knows });
  fakeApi({ updatedAt: 5, playlists: [{ ...list('gym', 'a'), source: 'sisic' }, { ...list('liked songs', 'a'), source: 'spotify' }] });
  assert.deepEqual(await asked(async () => { throw new Error('timeout'); }), none);
  assert.deepEqual(await asked(async () => false), none);
  assert.deepEqual(await asked(async () => true), { ownsSpotifyExport: true, alreadyLinked: true });
  fakeApi({ updatedAt: 5, playlists: [{ ...list('gym', 'a'), source: 'sisic' }] });
  assert.deepEqual(await asked(async () => true), { ownsSpotifyExport: true, alreadyLinked: false }, 'a playlist made in the app does not say that the export is in');
  fakeApi();
  assert.deepEqual(await asked(async () => true), { ownsSpotifyExport: true, alreadyLinked: false });
  const requests = fakeApi({ getStatus: 500 });
  assert.deepEqual(await asked(async () => true), none);
  const before = requests.length;
  assert.deepEqual(await asked(async () => true, true), { ownsSpotifyExport: true, alreadyLinked: false });
  assert.equal(requests.length, before, 'a device that remembers does not ask');
});

test('an answer that is older than what another tab has agreed on since changes nothing', async () => {
  const otherTab = await import('./playlistStore.js?tab=2'); // its own queue, as another tab has
  const start = [list('gym', 'a', 'b')];
  for (const late of ['the look', 'the save']) {
    const account = fakeAccount(start), { fetch } = globalThis;
    const phone = fakeDevice(start, { playlists: start, updatedAt: 1 });
    let answered, held = false;
    globalThis.fetch = async (url, options) => {
      const response = await fetch(url, options);
      if (!held) { held = true; await new Promise(resolve => { answered = resolve; }); }
      return response;
    };
    if (late === 'the save') phone.playlists = [list('gym', 'a', 'b', 'c')];
    const slow = late === 'the look' ? bringInMyPlaylists(phone) : save(phone);
    while (!answered) await new Promise(resolve => setImmediate(resolve));
    phone.playlists = [list('gym', ...phone.playlists[0].songKeys.filter(key => key !== 'a'), 'd')]; // a goes, d comes, in the other tab
    await otherTab.saveMyPlaylists({ ...options(fakeDrive()), snapshot: () => phone.snapshot(), device: phone });
    const agreed = [phone.playlists, phone.base];
    answered();
    await slow;
    assert.deepEqual([phone.playlists, phone.base], agreed, late);
    await save(phone);
    assert.deepEqual(songsOf(account.playlists), { gym: late === 'the look' ? 'bd' : 'bcd' }, late);
  }
});

test('what one tab brings in between two looks of another is not taken for a deletion', async () => {
  const start = [list('gym', 'a')], account = fakeAccount([list('gym', 'a', 'x')]);
  account.updatedAt = 2;
  const phone = fakeDevice(start, { playlists: start, updatedAt: 1 });
  let turn = Promise.resolve();
  phone.atOnce = work => { const run = turn.then(work); turn = run.catch(() => {}); return run; }; // as IndexedDB does
  const otherTab = await import('./playlistStore.js?tab=3');
  let begun = false;
  await save(phone, { snapshot: async () => {
    const seen = await phone.snapshot();
    if (!begun) { begun = true; const other = otherTab.bringInMyPlaylists(phone); await new Promise(resolve => setTimeout(resolve, 10)); phone.other = other; }
    return seen;
  } });
  await phone.other;
  assert.deepEqual([songsOf(account.playlists), songsOf(phone.playlists)], [{ gym: 'ax' }, { gym: 'ax' }]);
});

test('the account remembers that the export is in it, also when its playlists were edited here or all deleted', async () => {
  const account = fakeAccount([]), { fetch } = globalThis;
  let settings = { other: 1 }, puts = 0, down = false;
  globalThis.fetch = async (url, options = {}) => {
    if (!String(url).endsWith('/taste')) return fetch(url, options);
    if (down) return Response.json({}, { status: 500 });
    if (options.method === 'PUT') { puts += 1; settings = JSON.parse(options.body); }
    return Response.json(settings);
  };
  const rights = () => exportRights({ isOwner: async () => true, knowsImportedLinks: async () => false });
  const phone = fakeDevice([list('own', 'a')]);
  await save(phone);
  assert.deepEqual([settings, (await rights()).alreadyLinked], [{ other: 1 }, false]);
  down = true;
  phone.playlists = [list('own', 'a'), { ...list('liked songs', 'a', 'b'), source: 'spotify' }];
  await save(phone);
  assert.deepEqual(settings, { other: 1 }, 'a note that cannot be made does not stop the save');
  down = false;
  phone.playlists = [list('own', 'a')];
  await save(phone, { deletedKey: 'liked songs' });
  await save(phone);
  assert.deepEqual([account.playlists.length, settings, puts], [1, { other: 1, exportLinked: true }, 1]);
  assert.deepEqual(await rights(), { ownsSpotifyExport: true, alreadyLinked: true });
});

/** An account whose first save is stored, with the answer to it held back until `release()`. */
function heldAnswer() {
  const { fetch } = globalThis;
  let release, first = true;
  const held = new Promise(resolve => { release = resolve; }), stored = Promise.withResolvers();
  globalThis.fetch = async (url, options = {}) => {
    const answer = await fetch(url, options);
    if (options.method === 'PUT' && first) { first = false; stored.resolve(); await held; }
    return answer;
  };
  return { release, stored: stored.promise };
}

test('what is taken out here while the answer to adding it is on its way stays out', async () => {
  for (const [name, change, after] of [
    ['a song', device => { device.playlists = [list('gym', 'a')]; return {}; }, { gym: 'a' }],
    ['a playlist that is new', device => { device.playlists = [list('gym', 'a', 'b')]; return { deletedKey: 'new' }; }, { gym: 'ab' }],
  ]) {
    for (const meanwhile of ['saved', 'brought in first', 'saved, with an addition of another device']) {
      const start = [list('gym', 'a')], account = fakeAccount(start), { release, stored } = heldAnswer();
      const device = fakeDevice([list('gym', 'a', 'b'), list('new', 'n')], { playlists: start, updatedAt: 1 });
      const otherTab = await import('./playlistStore.js?tab=4');
      const first = save(device);
      await stored;
      assert.deepEqual(songsOf(account.playlists), { gym: 'ab', new: 'n' });
      const extra = change(device);
      const wanted = { ...(name === 'a song' ? { new: 'n' } : {}), ...after };
      if (name === 'a song') device.playlists = [...device.playlists, list('new', 'n')];
      if (meanwhile === 'brought in first') { await otherTab.bringInMyPlaylists(device); assert.deepEqual(songsOf(device.playlists), wanted); }
      if (meanwhile.includes('another')) { account.playlists = account.playlists.map(item => (item.playlistKey === 'gym' ? list('gym', ...item.songKeys, 'z') : item)); account.updatedAt += 1; wanted.gym += 'z'; }
      await otherTab.saveMyPlaylists({ ...options(fakeDrive()), snapshot: () => device.snapshot(), device, ...extra });
      release();
      await first;
      assert.deepEqual([songsOf(account.playlists), songsOf(device.playlists)], [wanted, wanted], `${name}, ${meanwhile}`);
      assert.equal(device.sent ?? null, null, 'nothing is on its way any more');
      await bringInMyPlaylists(device);
      assert.deepEqual(songsOf(device.playlists), wanted);
    }
  }
});

test('a save that never arrived takes nothing out: what was added here is still added, and what others added stays', async () => {
  const start = [list('gym', 'a')], account = fakeAccount(start), { fetch } = globalThis;
  const device = fakeDevice([list('gym', 'a', 'b')], { playlists: start, updatedAt: 1 });
  globalThis.fetch = async (url, options = {}) => { if (options.method === 'PUT') throw new TypeError('offline'); return fetch(url, options); };
  account.playlists = [list('gym', 'a', 'c')]; account.updatedAt = 2;
  await assert.rejects(save(device), /offline/);
  globalThis.fetch = async (url, options = {}) => { if (options.method === 'PUT' && JSON.parse(options.body).baseUpdatedAt === 2) throw new TypeError('offline'); return fetch(url, options); };
  await assert.rejects(save(device), /offline/); // sent with what the other device added, which never came here
  globalThis.fetch = fetch;
  await save(device);
  assert.deepEqual([songsOf(account.playlists), songsOf(device.playlists)], [{ gym: 'abc' }, { gym: 'abc' }]);
  // Taken out here and added elsewhere long after: that is an addition.
  device.playlists = [list('gym', 'a')];
  await save(device);
  account.playlists = [list('gym', 'a', 'b')]; account.updatedAt += 1;
  await bringInMyPlaylists(device);
  assert.deepEqual(songsOf(device.playlists), { gym: 'ab' });
});

test('what is still on its way when the account is looked at is remembered until it has arrived', async () => {
  const start = [list('gym', 'a')], account = fakeAccount(start), { fetch } = globalThis;
  const device = fakeDevice([list('gym', 'a', 'b')], { playlists: start, updatedAt: 1 });
  let arrive;
  globalThis.fetch = async (url, options = {}) => { if (options.method === 'PUT') { arrive = () => fetch(url, options); throw new TypeError('timeout'); } return fetch(url, options); };
  await assert.rejects(save(device), /timeout/);
  await bringInMyPlaylists(device);
  assert.deepEqual([songsOf(account.playlists), songsOf(device.playlists)], [{ gym: 'a' }, { gym: 'ab' }]);
  device.playlists = [list('gym', 'a')]; // taken out again, and only now the first save gets there
  await arrive();
  assert.deepEqual(songsOf(account.playlists), { gym: 'ab' });
  globalThis.fetch = fetch;
  await bringInMyPlaylists(device);
  assert.deepEqual(songsOf(device.playlists), { gym: 'a' });
});

test('the last imported playlist is only deleted from the account once that has a note of the import', async () => {
  const imported = { ...list('liked songs', 'a', 'b'), source: 'spotify' }, start = [list('own', 'a'), imported];
  const account = fakeAccount(start), { fetch } = globalThis;
  let settings = {}, down = true;
  globalThis.fetch = async (url, options = {}) => {
    if (!String(url).endsWith('/taste')) return fetch(url, options);
    if (down) return Response.json({}, { status: 503 });
    if (options.method === 'PUT') settings = JSON.parse(options.body);
    return Response.json(settings);
  };
  const device = fakeDevice([list('own', 'a')], { playlists: start, updatedAt: 1 });
  await assert.rejects(save(device, { deletedKey: 'liked songs' }), /503/);
  const rights = () => exportRights({ isOwner: async () => true, knowsImportedLinks: async () => false });
  down = false;
  assert.equal((await rights()).alreadyLinked, true);
  await save(device, { deletedKey: 'liked songs' });
  assert.deepEqual([songsOf(account.playlists), (await rights()).alreadyLinked], [{ own: 'a' }, true]);
});
