import test from 'node:test';
import assert from 'node:assert/strict';
import { currentAccount, enterAccount, forAccount, isSignedOut, noteAnyoneMayComeNext, openAccountStore, setOwnerStore } from './accountStore.js';
import { GoogleDriveService } from './GoogleDriveService.js';

// One browser: its storage outlives the pages opened in it. `rows` is what each database name holds.
function browser(t, { stored = {}, rows = {} } = {}) {
  const kept = new Map(Object.entries(stored)), before = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: {
    getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, String(value)), removeItem: key => kept.delete(key),
  } });
  let owner = '';
  setOwnerStore(async decide => { owner = decide(owner, !rows.SisicMusicDB?.length); return owner; });
  t.after(() => { Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: before }); openAccountStore(); });
  const page = {
    reloads: 0,
    open() { openAccountStore(); return forAccount('SisicMusicDB'); },
    async signIn(account) {
      const entered = await enterAccount(account, { reload: () => { page.reloads += 1; } });
      return entered ? forAccount('SisicMusicDB') : page.open();
    },
    save(row) { (rows[forAccount('SisicMusicDB')] ||= []).push(row); },
    shown: () => rows[forAccount('SisicMusicDB')] || [],
  };
  page.open();
  return page;
}

test('A signs out, the page is opened again, B signs in: B sees nothing of A, and A finds everything again', async t => {
  const page = browser(t);
  assert.equal(await page.signIn('A'), 'SisicMusicDB');
  page.save('playlist of A never sent');
  page.open();
  noteAnyoneMayComeNext();
  assert.equal(await page.signIn('B'), 'SisicMusicDB:B');
  assert.deepEqual(page.shown(), []);
  assert.equal(page.reloads, 1);
  page.save('B');
  assert.equal(await page.signIn('B'), 'SisicMusicDB:B', 'no reload when it is already right');
  await page.signIn('A');
  assert.deepEqual(page.shown(), ['playlist of A never sent']);
  assert.equal(currentAccount(), 'A');
  assert.equal(page.reloads, 2);
});

test('data from before accounts were told apart stays with the person who never left', async t => {
  const page = browser(t, { stored: { sisic_drive_authorized: 'true' }, rows: { SisicMusicDB: ['old'] } });
  await page.signIn('A');
  assert.deepEqual([page.shown(), page.reloads], [['old'], 0]);
});

test('old data whose owner is not known is shown to nobody and kept', async t => {
  for (const stored of [{}, { sisic_drive_authorized: 'true' }]) {
    const rows = { SisicMusicDB: ['old'] };
    const page = browser(t, { stored, rows });
    noteAnyoneMayComeNext(); // chose an account on Google's page
    await page.signIn('B');
    assert.deepEqual(page.shown(), []);
    assert.deepEqual(rows.SisicMusicDB, ['old']);
  }
});

test('the owner of old data stays unknown after the page is opened again, and in a tab whose storage is full', async t => {
  for (const way of ['opened again', 'storage full']) {
    const rows = { SisicMusicDB: ['old'] };
    const page = browser(t, { stored: { sisic_drive_authorized: 'true' }, rows });
    const { setItem } = globalThis.localStorage;
    if (way === 'storage full') globalThis.localStorage.setItem = () => { throw new Error('quota'); };
    noteAnyoneMayComeNext(); // the way to Google's page, before anybody signed out
    if (way === 'opened again') page.open();
    const entered = await enterAccount('B', { reload: () => {} });
    assert.equal(entered, false, way);
    globalThis.localStorage.setItem = setItem;
  }
});

// A tab is a copy of the module: what it has read into its variables is its own, the storage is everybody's.
const tab = async name => import(`./accountStore.js?tab=${name}`);

test('two tabs that ask at one moment whose the store is: one gets it, the other opens its own', async t => {
  let round = 0;
  for (const start of ['new browser', 'old data']) {
    for (const order of [['A', 'B'], ['B', 'A'], ['A', 'A']]) {
      const rows = start === 'old data' ? { SisicMusicDB: ['old'] } : {};
      browser(t, { rows, stored: start === 'old data' ? { sisic_drive_authorized: 'true' } : {} });
      let owner = '';
      const tabs = await Promise.all([0, 1].map(i => tab(`${round}-${i}`)));
      round += 1;
      const waiting = [];
      tabs.forEach(own => own.setOwnerStore(async decide => {
        await new Promise(resolve => waiting.push(resolve)); // both are here before either has decided
        owner = decide(owner, !rows.SisicMusicDB?.length);
        return owner;
      }));
      let reloads = 0;
      const entering = tabs.map((own, i) => own.enterAccount(order[i], { reload: () => { reloads += 1; } }));
      await new Promise(resolve => setTimeout(resolve, 1));
      assert.equal(waiting.length, 2);
      waiting[0]();
      assert.equal(await entering[0], true);
      waiting[1]();
      const same = order[0] === order[1];
      assert.deepEqual([await entering[1], reloads], [same, same ? 0 : 1], `${start}, ${order}`);
      if (!same) tabs[1].openAccountStore(); // the reload
      assert.deepEqual(tabs.map(own => own.forAccount('SisicMusicDB')), ['SisicMusicDB', same ? 'SisicMusicDB' : `SisicMusicDB:${order[1]}`]);
      assert.equal(globalThis.localStorage.getItem('sisic_first_account'), order[0]);
    }
  }
});

test('a tab opened before anyone signed in never takes the store another tab has given to somebody', async t => {
  const page = browser(t), late = await tab('late');
  await page.signIn('A');
  let asked = 0;
  late.setOwnerStore(async decide => { asked += 1; return decide('', true); });
  assert.equal(await late.enterAccount('B', { reload: () => {} }), false);
  late.openAccountStore();
  assert.deepEqual([late.forAccount('SisicMusicDB'), asked, globalThis.localStorage.getItem('sisic_first_account')], ['SisicMusicDB:B', 0, 'A']);
});

test('a store that cannot be asked whose it is stays shut', async t => {
  const page = browser(t, { stored: { sisic_drive_authorized: 'true' }, rows: { SisicMusicDB: ['old'] } });
  setOwnerStore(async () => { throw new Error('the disk is full'); });
  await page.signIn('A');
  assert.deepEqual([page.shown(), page.reloads], [[], 1]);
});

test('a session that names nobody does not open the last person\'s data; an older server changes nothing', async t => {
  const page = browser(t);
  await page.signIn('A');
  page.save('A');
  await page.signIn(undefined);
  assert.deepEqual(page.shown(), ['A']);
  await page.signIn(null);
  assert.deepEqual(page.shown(), []);
});

test('an answer to a refresh asked for before signing out is not taken after it', async t => {
  const page = browser(t);
  await page.signIn('A');
  const windowBefore = globalThis.window;
  globalThis.window = { location: { protocol: 'https:', href: 'https://sisic.test/' } };
  t.after(() => { globalThis.window = windowBefore; });
  const service = new GoogleDriveService();
  let answer;
  t.mock.method(globalThis, 'fetch', async url => (String(url).endsWith('/refresh')
    ? new Promise(resolve => { answer = () => resolve(Response.json({ access_token: 'late', expires_in: 3600, account: 'A' })); })
    : Response.json({ ok: true, revoked: true })));
  const refresh = service.refreshTokenSilently();
  await service.logout();
  answer();
  assert.equal(await refresh, false);
  assert.deepEqual([service.accessToken, service.isAuthenticated, isSignedOut()], [null, false, true]);
  // Opened again: still signed out, whatever the server's cookie says.
  assert.equal(await new GoogleDriveService().refreshTokenSilently(), false);
});

test('a token of another account is never used on this account\'s page', async t => {
  const page = browser(t);
  await page.signIn('A');
  page.save('A');
  const windowBefore = globalThis.window;
  globalThis.window = { location: { protocol: 'https:', href: 'https://sisic.test/' } };
  t.after(() => { globalThis.window = windowBefore; });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ access_token: 'token of B', expires_in: 3600, account: 'B' }));
  const service = new GoogleDriveService();
  assert.equal(await service.refreshTokenSilently(), false);
  assert.equal(service.accessToken, null);
  page.open();
  assert.deepEqual(page.shown(), []);
  assert.equal(await service.refreshTokenSilently(), true);
});

test('Google\'s pop-up cannot put one person\'s token on another person\'s library', async t => {
  const page = browser(t), windowBefore = globalThis.window;
  await page.signIn('drive-A');
  page.save('A');
  globalThis.window = { location: { protocol: 'https:', href: 'https://sisic.test/' } };
  t.after(() => { globalThis.window = windowBefore; });
  let who = { user: { permissionId: 'B' } };
  t.mock.method(globalThis, 'fetch', async url => (String(url).includes('/about') ? Response.json(who) : Response.json({ ok: true, revoked: true })));
  const sent = [], popup = { access_token: 'token of B', expires_in: 3600 };
  const open = () => { const service = new GoogleDriveService(); service._syncServiceWorkerToken = token => sent.push(token); return service; };

  // A signs out, the page is opened again, and B signs in through the pop-up.
  await open().logout();
  page.open();
  const service = open();
  await assert.rejects(service.acceptPopupToken(popup, service.sessionRound), /another account/);
  assert.deepEqual([service.accessToken, service.isAuthenticated], [null, false]);
  page.open(); // the reload
  assert.deepEqual(page.shown(), []);
  const own = open();
  assert.equal(await own.acceptPopupToken(popup, own.sessionRound), 'token of B');

  // Google does not say who it is: the token is not used.
  who = {};
  const unknown = open();
  await assert.rejects(unknown.acceptPopupToken(popup, unknown.sessionRound), /which account/);
  assert.equal(unknown.accessToken, null);

  // Signed out while the pop-up was open.
  const late = open();
  await assert.rejects(late.acceptPopupToken({ ...popup, account: 'drive-B' }, late.sessionRound - 1), /Signed out/);
  assert.equal(late.accessToken, null);
});

test('someone who signs in after a sign-out in the same tab never gets the data from before accounts were told apart', async t => {
  const windowBefore = globalThis.window;
  globalThis.window = { location: { protocol: 'https:', href: 'https://sisic.test/' } };
  t.after(() => { globalThis.window = windowBefore; });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, revoked: true }));
  const popup = { access_token: 'token of B', expires_in: 3600, account: 'B' };
  for (const way of ['signed out here', 'signed out in another tab', 'chosen in the pop-up']) {
    const rows = { SisicMusicDB: ['playlist of A', 'play of A', 'unsent change of A'] };
    const page = browser(t, { stored: { sisic_drive_authorized: 'true' }, rows });
    const service = new GoogleDriveService();
    if (way === 'signed out here') await service.logout();
    if (way === 'signed out in another tab') service.endSession();
    await assert.rejects(service.acceptPopupToken(popup, service.sessionRound), /another account/, way);
    assert.deepEqual([currentAccount(), service.accessToken], ['', null], way);
    page.open(); // the reload
    assert.deepEqual([forAccount('SisicMusicDB'), page.shown()], ['SisicMusicDB:B', []], way);
    assert.equal(await service.acceptPopupToken(popup, service.sessionRound), 'token of B');
    assert.deepEqual(rows.SisicMusicDB, ['playlist of A', 'play of A', 'unsent change of A'], way);
    assert.equal(rows['SisicMusicDB:B'], undefined);
  }
});
