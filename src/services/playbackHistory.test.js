import process from 'node:process';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { GoogleDriveService } from './GoogleDriveService.js';
import { RETENTION_MS } from '../../functions/api/me/[[path]].js';
import {
  ACCOUNT_KEEPS_DAYS,
  loadAllMyPlaybackEvents,
  loadMyPlaybackEvents,
  migrateLegacyDriveHistoryOnce,
  playbackEventToApi,
  playsLeftOut,
  rowToPlaybackEvent,
  writePlaybackEvent,
} from './playbackHistory.js';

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
  storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  });
});

afterEach(() => {
  delete process.env.VITE_USER_DATA_IN_DRIVE;
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
  else delete globalThis.localStorage;
});

function fakeApi({ rows = [], getStatus = 200, postStatus = 200 } = {}) {
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const target = new URL(url, 'https://app.test');
    requests.push({ target, ...options });
    const status = options.method === 'POST' ? postStatus : getStatus;
    return new Response(JSON.stringify(options.method === 'POST'
      ? { ok: status === 200, accepted: JSON.parse(options.body).events.length }
      : { events: rows }), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return requests;
}

function fakeDrive({ owner = true, events = [rowToPlaybackEvent(row)], dailySummaries = {} } = {}) {
  const calls = { ownership: [], reads: [], writes: [] };
  return {
    calls,
    async isFolderOwnedByMe(folderId) { calls.ownership.push(folderId); return owner; },
    async readPlaybackLog(folderId) { calls.reads.push(folderId); return { events, dailySummaries }; },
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
  assert.equal(requests[0].credentials, 'same-origin');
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

// The account as functions/api/me answers: at most 2,000 at a time, newest first, and the page after a given row.
function fakeHistory(rows) {
  const asked = [];
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST') { rows.push(...JSON.parse(init.body).events.filter(event => !rows.some(known => known.id === event.id))); return Response.json({ ok: true }); }
    const query = new URL(url, 'https://app.test').searchParams, before = query.has('before') && [Number(query.get('before')), query.get('beforeId')];
    const events = [...rows].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))
      .filter(item => item.created_at >= Number(query.get('since') || 0) && (!before || item.created_at < before[0] || (item.created_at === before[0] && item.id < before[1])))
      .slice(0, Math.min(2000, Number(query.get('limit') || 2000)));
    asked.push(events.length);
    return Response.json({ events });
  };
  return asked;
}

test('a new device gets more than 2,000 plays that came over from Drive, single and folded ones', async () => {
  const events = Array.from({ length: 1500 }, (_, i) => ({ ...rowToPlaybackEvent(row), id: `single-${i}`, createdAt: new Date(row.created_at - Math.floor(i / 7) * 1000).toISOString() }));
  const dailySummaries = Object.fromEntries(Array.from({ length: 30 }, (_, day) => [`2026-10-${String(day + 1).padStart(2, '0')}`, { 'artist::song': { starts: 20, userStarts: 20 } }]));
  const rows = [], asked = fakeHistory(rows);
  await migrateLegacyDriveHistoryOnce(options(fakeDrive({ events, dailySummaries })));
  assert.equal(rows.length, 2100);
  let kept = null;
  const copy = { read: async () => kept, write: async value => { kept = value; } };
  const { events: loaded, since } = await loadMyPlaybackEvents({ ...options(fakeDrive()), copy });
  assert.deepEqual([new Set(loaded.map(event => event.id)).size, since, asked], [2100, '', [2000, 100]]);
  assert.deepEqual([loaded.filter(event => event.eventType === 'playback-start').length, loaded.filter(event => event.eventType === 'user-skip').length], [600, 1500]);
});

test('a device works with the newest 6,000 plays, says from when on, and can read the older ones', async () => {
  const now = row.created_at + 1000;
  const rows = Array.from({ length: 6500 }, (_, i) => ({ ...row, id: `e${i}`, created_at: row.created_at - i * 60000 }));
  const asked = fakeHistory(rows);
  let kept = null;
  const copy = { read: async () => kept, write: async value => { kept = value; } };
  const load = () => loadMyPlaybackEvents({ ...options(fakeDrive()), copy, now });
  const first = await load();
  assert.deepEqual([first.events.length, first.since], [6000, new Date(rows[5999].created_at).toISOString()]);
  asked.length = 0;
  rows.push({ ...row, id: 'new', created_at: row.created_at + 1 });
  const second = await load();
  assert.deepEqual([second.events.length, second.events[0].id, second.since], [6000, 'new', new Date(rows[5998].created_at).toISOString()], 'still says so when only the last days were asked for');
  assert.ok(asked.length <= 3);
  assert.equal(new Set((await loadAllMyPlaybackEvents()).map(event => event.id)).size, 6501);
  globalThis.fetch = async () => Response.json({ events: rows.slice(0, 2000) });
  await assert.rejects(loadAllMyPlaybackEvents(), /same plays again/, 'a server that does not know pages');
});

test('no answer of the server, not even 404 or a web page, sends plays to the shared Drive log', async () => {
  for (const fetchImpl of [async () => { throw new TypeError('offline'); }, async () => new Response('', { status: 503 }), async () => new Response('', { status: 404 }),
    async () => new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })]) {
    globalThis.fetch = fetchImpl;
    const drive = fakeDrive();
    await assert.rejects(loadMyPlaybackEvents(options(drive)));
    await assert.rejects(writePlaybackEvent({ ...options(drive), event: rowToPlaybackEvent(row) }));
    assert.deepEqual([drive.calls.reads.length, drive.calls.writes.length], [0, 0]);
  }
});

test('a build that keeps it in Drive: falls back to Drive history', async () => {
  fakeApi();
  process.env.VITE_USER_DATA_IN_DRIVE = '1';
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
  assert.deepEqual(JSON.parse(requests[0].body), { events: [row] });
  assert.equal(drive.calls.writes.length, 0);
});

test('API write failure rejects for outbox retry without a Drive fallback', async () => {
  fakeApi({ postStatus: 503 });
  const drive = fakeDrive();
  await assert.rejects(writePlaybackEvent({ ...options(drive), event: rowToPlaybackEvent(row) }), /status 503/);
  assert.equal(drive.calls.writes.length, 0);
});

test('a build that keeps it in Drive: writes to Drive and propagates Drive write failures', async () => {
  fakeApi();
  process.env.VITE_USER_DATA_IN_DRIVE = '1';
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
  assert.equal(storage.get(MIGRATION_KEY), '2');
  const count = requests.length;
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.equal(requests.length, count);
  assert.equal(drive.calls.reads.length, 1);
});

test('old plays the account does not keep are counted, so an export can say that they are missing', async () => {
  assert.equal(ACCOUNT_KEEPS_DAYS * 86400000, RETENTION_MS);
  const cutoff = Date.now() - RETENTION_MS;
  globalThis.fetch = async (_url, { body }) => { const { events } = JSON.parse(body); return Response.json({ ok: true, tooOld: events.filter(event => event.created_at < cutoff).length }); };
  const at = (count, days) => Array.from({ length: count }, (_, i) => ({ ...rowToPlaybackEvent(row), id: `${days}-${i}`, createdAt: new Date(Date.now() - days * 86400000).toISOString() }));
  const drive = () => fakeDrive({ events: [...at(250, 731), ...at(3, 10)] });
  assert.equal(playsLeftOut(), 0);
  await migrateLegacyDriveHistoryOnce(options(drive()));
  assert.equal(playsLeftOut(), 250);
  storage.clear();
  storage.set(MIGRATION_KEY, '1'); // the single plays were sent by an earlier version, which said nothing
  await migrateLegacyDriveHistoryOnce(options(drive()));
  assert.equal(playsLeftOut(), 250);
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

test('200 of 201 old plays sent by an earlier version: the last one follows, and it is done once', async () => {
  const events = Array.from({ length: 201 }, (_, i) => ({ ...rowToPlaybackEvent(row), id: `legacy-${i}` }));
  const drive = fakeDrive({ events });
  const saved = new Set(events.slice(0, 200).map(event => event.id));
  let posts = 0;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method !== 'POST') return Response.json({ events: [...saved].slice(0, 1).map(id => ({ ...row, id })) });
    posts += 1;
    JSON.parse(init.body).events.forEach(event => saved.add(event.id));
    return Response.json({ ok: true });
  };
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.deepEqual([saved.size, posts, storage.get(MIGRATION_KEY)], [201, 2, '2']);
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.equal(posts, 2);
});

test('a browser that keeps nothing sends old plays only to an account without any', async () => {
  delete globalThis.localStorage;
  const requests = fakeApi({ rows: [row] });
  const drive = fakeDrive();
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.deepEqual([requests.length, drive.calls.ownership.length], [1, 0]);
});

test('the seconds heard travel beside the position', () => {
  const event = { ...rowToPlaybackEvent(row), positionSeconds: 599, secondsPlayed: undefined, heardSeconds: 1.2 };
  const back = rowToPlaybackEvent(playbackEventToApi(event));
  assert.deepEqual([back.positionSeconds, back.heardSeconds, back.context], [599, 1.2, { hour: 9 }]);
  assert.equal(rowToPlaybackEvent(playbackEventToApi({ ...event, context: null })).context, null);
});

test('a build that keeps it in Drive: prevents migration', async () => {
  const requests = fakeApi();
  process.env.VITE_USER_DATA_IN_DRIVE = '1';
  const drive = fakeDrive();
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.equal(requests.length, 0);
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
  assert.equal(storage.get(MIGRATION_KEY), '2');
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

test('a migration that broke off after its first batch sends the rest the next time', async () => {
  const events = Array.from({ length: 201 }, (_, i) => ({ ...rowToPlaybackEvent(row), id: i ? `legacy-${i}` : '' }));
  const drive = fakeDrive({ events });
  const saved = new Set();
  let posts = 0;
  globalThis.fetch = async (url, init = {}) => {
    const json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    if (init.method !== 'POST') return json({ events: [...saved].slice(0, 1).map(id => ({ ...row, id })) });
    if (++posts === 2) return new Response('', { status: 503 });
    JSON.parse(init.body).events.forEach(event => saved.add(event.id));
    return json({ ok: true });
  };
  await assert.rejects(migrateLegacyDriveHistoryOnce(options(drive)), /status 503/);
  assert.equal(saved.size, 200);
  await migrateLegacyDriveHistoryOnce(options(drive));
  assert.equal(saved.size, 201);
  assert.ok(![...saved].some(id => !id), 'plays without an id get one, the same each time');
  assert.equal(storage.get(MIGRATION_KEY), '2');
});

test('plays folded into days come over too, once each, also in a browser that moved only the single plays', async () => {
  const songKey = `artist::${'long name '.repeat(20)}`;
  const known = { id: 'known', kind: 'start', eventType: 'playback-start', createdAt: '2026-09-01T10:00:00Z', pickedBy: 'autoplay' };
  const dailySummaries = {
    '2026-09-01': { 'artist::song': { starts: 3, userStarts: 1, appStarts: 2, completes: 2, represented: [known, { id: 'known end', kind: 'complete', eventType: 'playback-complete', createdAt: '2026-09-01T10:03:00Z', positionSeconds: 180, heardSeconds: 170 }] } },
    '2026-09-02': { [songKey]: { starts: 2, userStarts: 2 } },
  };
  // One of the folded plays is among the single ones as well.
  const single = { id: 'known end', songKey: 'artist::song', eventType: 'playback-complete', positionSeconds: 180, heardSeconds: 170, createdAt: '2026-09-01T10:03:00.000Z' };
  for (const before of [undefined, '1']) {
    storage.clear();
    if (before) storage.set(MIGRATION_KEY, before);
    const saved = new Map(before ? [[single.id, playbackEventToApi(single)]] : []);
    let sent = 0;
    globalThis.fetch = async (url, init = {}) => {
      if (init.method !== 'POST') return Response.json({ events: [...saved.values()] });
      for (const event of JSON.parse(init.body).events) { sent += 1; if (!saved.has(event.id)) saved.set(event.id, event); }
      return Response.json({ ok: true });
    };
    const drive = fakeDrive({ events: [single], dailySummaries });
    await migrateLegacyDriveHistoryOnce(options(drive));
    const count = (key, type) => [...saved.values()].filter(event => event.song_key === key && event.event_type === type).length;
    assert.deepEqual([count('artist::song', 'playback-start'), count('artist::song', 'playback-complete'), count(songKey, 'playback-start')], [3, 2, 2], `mark ${before}`);
    assert.equal(rowToPlaybackEvent(saved.get('known')).pickedBy, 'autoplay');
    assert.ok([...saved.keys()].every(id => id.length <= 128));
    assert.equal(storage.get(MIGRATION_KEY), '2');
    // A second browser of the same account sends the same ids.
    const size = saved.size, once = sent;
    storage.clear();
    await migrateLegacyDriveHistoryOnce(options(drive));
    assert.equal(saved.size, size);
    await migrateLegacyDriveHistoryOnce(options(drive));
    assert.ok(sent <= once * 2 + 1);
  }
});

test('while the account cannot be read the plays kept here show, and nothing says that these are all', async () => {
  const now = row.created_at + 1000, rows = Array.from({ length: 30 }, (_, i) => ({ ...row, id: `e${i}`, created_at: row.created_at - i * 60000 }));
  fakeHistory(rows);
  let kept = null, writes = 0;
  const copy = { read: async () => kept, write: async value => { writes += 1; kept = value; } };
  const load = (account = 'me') => loadMyPlaybackEvents({ ...options(fakeDrive()), copy, account, now });
  assert.equal((await load()).since, '');
  const answer = globalThis.fetch;
  rows.push({ ...row, id: 'elsewhere', created_at: row.created_at + 1 });
  globalThis.fetch = async () => new Response('', { status: 503 });
  const without = await load();
  assert.deepEqual([without.events.length, without.source, without.since, writes], [30, 'device', null, 1]);
  await assert.rejects(loadAllMyPlaybackEvents(), /503/);
  for (const [who, owner] of [['someone else', 'me'], [null, 'me'], ['me', undefined], [null, null]]) {
    kept.account = owner;
    await assert.rejects(load(who), /503/, 'a copy that is not known to be of this account is not shown');
  }
  kept.account = 'me';
  globalThis.fetch = answer;
  assert.deepEqual([(await load()).events.length, (await loadAllMyPlaybackEvents()).length], [31, 31]);
});
