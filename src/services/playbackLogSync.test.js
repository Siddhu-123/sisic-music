import test from 'node:test';
import assert from 'node:assert/strict';
import { GoogleDriveService } from './GoogleDriveService.js';
import {
  createPlaybackLogSyncer,
  mergePlaybackLog,
  summariesToEvents,
  driveLogToEvents,
  dropShadowedSynthetic,
  MAX_PLAYBACK_LOG_EVENTS,
} from './playbackLogSync.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function fakeDrive() {
  let stored = { events: [] };
  const log = { writes: 0, active: 0, maxActive: 0 };
  const write = async events => {
    log.active += 1;
    log.maxActive = Math.max(log.maxActive, log.active);
    const snapshot = stored; // read
    await sleep(15); // artificial Drive latency: concurrent writers would clobber each other
    stored = mergePlaybackLog(snapshot, events);
    log.writes += 1;
    log.active -= 1;
  };
  return { write, log, get stored() { return stored; } };
}

const ev = (i, extra = {}) => ({ id: `e${i}`, eventType: 'playback-start', songKey: `a::t${i % 3}`, createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(), ...extra });

test('25 events in a burst: at most 2 Drive writes, none overlapping, no lost ids', async () => {
  const drive = fakeDrive();
  const syncer = createPlaybackLogSyncer({ write: drive.write, setTimer: () => 1, clearTimer: () => {} });
  const pending = [];
  for (let i = 0; i < 25; i += 1) pending.push(syncer.add(ev(i)));
  await syncer.flush();
  await Promise.all(pending.filter(Boolean));
  assert.ok(drive.log.writes <= 2, `writes=${drive.log.writes}`);
  assert.equal(drive.log.maxActive, 1);
  assert.equal(new Set(drive.stored.events.map(e => e.id)).size, 25);
});

test('timer-based flush and pagehide flush send buffered events', async () => {
  const drive = fakeDrive();
  let fire;
  const syncer = createPlaybackLogSyncer({ write: drive.write, setTimer: fn => { fire = fn; return 7; }, clearTimer: () => { fire = null; } });
  syncer.add(ev(1));
  syncer.add(ev(2));
  assert.equal(syncer.pending(), 2);
  fire(); // 8 s timer
  await syncer.flush();
  assert.equal(drive.stored.events.length, 2);
  syncer.add(ev(3));
  await syncer.flush(); // what pagehide / visibilitychange call
  assert.equal(drive.stored.events.length, 3);
  assert.equal(drive.log.writes, 2);
});

test('failed write is handed back for the outbox and later writes still run', async () => {
  const failed = [];
  let fail = true;
  const written = [];
  const syncer = createPlaybackLogSyncer({
    write: async events => { if (fail) throw new Error('offline'); written.push(...events); },
    onFailure: (events, error) => failed.push({ ids: events.map(e => e.id), message: error.message }),
    setTimer: () => 1, clearTimer: () => {},
  });
  syncer.add(ev(1));
  syncer.add(ev(2));
  await syncer.flush();
  assert.deepEqual(failed, [{ ids: ['e1', 'e2'], message: 'offline' }]);
  fail = false;
  syncer.add(ev(3));
  await syncer.flush();
  assert.deepEqual(written.map(e => e.id), ['e3']);
  fail = true;
  await assert.rejects(syncer.submit([ev(4)]), /offline/);
});

test('appendPlaybackLogs round-trips every field and writes schemaVersion 2 in one read + one write', async () => {
  const service = new GoogleDriveService();
  let body = { schemaVersion: 1, revision: 4, events: [{ id: 'old', createdAt: '2026-11-01T00:00:00.000Z', eventType: 'user-skip', songKey: 'x::y' }] };
  let reads = 0; let writes = 0;
  service.readJsonIndex = async () => { reads += 1; return body; };
  service.writeJsonIndex = async (_f, _n, next) => { writes += 1; body = next; };
  const full = {
    id: 'n1', eventType: 'playback-start', songKey: 'a::b', artist: 'A', track: 'B', createdAt: '2026-12-01T10:00:00.000Z',
    sourceType: 'playlist', sourceId: 'pl1', queueId: 'q1', songKeys: ['a::b', 'c::d'], pickedBy: 'dj', startedBy: 'dj',
    sessionId: 's1', positionSeconds: 3, durationSeconds: 200, context: { hour: 10 }, skip: undefined, fn: () => 1,
  };
  await service.appendPlaybackLogs('folder', [full, { id: 'n2', eventType: 'user-skip', songKey: 'a::b', createdAt: '2026-12-01T10:01:00.000Z' }]);
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.equal(body.schemaVersion, 2);
  assert.equal(body.events.length, 3);
  const saved = body.events.find(e => e.id === 'n1');
  for (const key of ['sourceType', 'sourceId', 'queueId', 'songKeys', 'pickedBy', 'startedBy', 'sessionId', 'positionSeconds', 'durationSeconds', 'context']) {
    assert.deepEqual(saved[key], full[key], key);
  }
  assert.equal('fn' in saved, false);
  assert.equal('skip' in saved, false);
  // old events and ordering (newest first) preserved
  assert.deepEqual(body.events.map(e => e.id), ['n2', 'n1', 'old']);
});

test('appendPlaybackLog stays idempotent by id and rejects on failure', async () => {
  const service = new GoogleDriveService();
  service.readJsonIndex = async () => { throw new Error('offline'); };
  await assert.rejects(service.appendPlaybackLog('folder', { id: 'event-1' }), /offline/);
  let body = { events: [{ id: 'event-1', createdAt: '2026-12-01T00:00:00.000Z' }] };
  service.readJsonIndex = async () => body;
  service.writeJsonIndex = async (_f, _n, next) => { body = next; };
  await service.appendPlaybackLog('folder', { id: 'event-1', eventType: 'user-skip', createdAt: '2026-12-01T00:00:00.000Z' });
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0].eventType, 'user-skip');
});

test('cap evicts oldest into dailySummaries without losing counts or timestamps', () => {
  const old = [];
  // 5 old events on one day, then fill the cap with newer ones
  old.push({ id: 'o1', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T08:00:00.000Z', userInitiated: true });
  old.push({ id: 'o2', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T09:00:00.000Z' });
  old.push({ id: 'o3', eventType: 'playback-complete', songKey: 'a::b', createdAt: '2026-10-01T09:03:00.000Z' });
  old.push({ id: 'o4', eventType: 'user-skip', songKey: 'a::b', createdAt: '2026-10-01T10:00:00.000Z', positionSeconds: 20 });
  old.push({ id: 'o5', eventType: 'user-skip', songKey: 'a::b', createdAt: '2026-10-01T11:00:00.000Z', positionSeconds: 100 });
  const fresh = Array.from({ length: MAX_PLAYBACK_LOG_EVENTS }, (_, i) => ({ id: `f${i}`, eventType: 'pause', songKey: 'z::z', createdAt: new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString() }));
  const merged = mergePlaybackLog({ events: [...fresh, ...old] }, []);
  assert.equal(merged.events.length, MAX_PLAYBACK_LOG_EVENTS);
  assert.ok(merged.events.every(e => e.id.startsWith('f')));
  assert.deepEqual(merged.dailySummaries['2026-10-01']['a::b'], {
    starts: 2, userStarts: 1, appStarts: 1, completes: 1, earlySkips: 1, lateSkips: 1,
    lastPlayedAt: '2026-10-01T09:03:00.000Z', lastSkippedAt: '2026-10-01T11:00:00.000Z',
  });
  // second compaction adds to existing summaries rather than replacing them
  const again = mergePlaybackLog({ events: merged.events, dailySummaries: merged.dailySummaries }, [{ id: 'late', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T12:00:00.000Z' }]);
  assert.equal(again.dailySummaries['2026-10-01']['a::b'].starts, 3);
  assert.equal(again.events.length, MAX_PLAYBACK_LOG_EVENTS);
  const evictedLate = mergePlaybackLog({ events: merged.events, dailySummaries: merged.dailySummaries }, [{ id: 'late', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T12:00:00.000Z' }], { cap: MAX_PLAYBACK_LOG_EVENTS });
  assert.equal(evictedLate.dailySummaries['2026-10-01']['a::b'].starts, 3);
});

test('summariesToEvents expands counts into flagged synthetic events', () => {
  const events = summariesToEvents({ '2026-10-01': { 'a::b': { starts: 2, userStarts: 1, appStarts: 1, completes: 1, earlySkips: 1, lateSkips: 1, lastPlayedAt: '', lastSkippedAt: '' } } });
  assert.equal(events.length, 5);
  assert.ok(events.every(e => e.synthetic === true && e.createdAt === '2026-10-01T12:00:00.000Z' && e.songKey === 'a::b'));
  assert.equal(events.filter(e => e.eventType === 'playback-start').length, 2);
  assert.equal(events.filter(e => e.eventType === 'playback-complete').length, 1);
  const skips = events.filter(e => e.eventType === 'user-skip').map(e => e.positionSeconds).sort((x, y) => x - y);
  assert.deepEqual(skips, [15, 120]);
  assert.equal(new Set(events.map(e => e.id)).size, 5);
  assert.deepEqual(summariesToEvents(null), []);
});

test('synthetic events are only used for days without raw events', () => {
  const dailySummaries = {
    '2026-10-01': { 'a::b': { starts: 1 } },
    '2026-12-01': { 'a::b': { starts: 5 } },
  };
  const raw = [{ id: 'r1', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-12-01T05:00:00.000Z' }];
  const merged = driveLogToEvents({ events: raw, dailySummaries });
  assert.equal(merged.filter(e => e.synthetic).length, 1);
  assert.equal(merged.filter(e => e.synthetic)[0].createdAt.slice(0, 10), '2026-10-01');
  // local-only raw event on a summarized day also suppresses the synthetic ones
  const withLocal = dropShadowedSynthetic([...summariesToEvents(dailySummaries), { id: 'local', createdAt: '2026-10-01T01:00:00.000Z' }]);
  assert.equal(withLocal.filter(e => e.synthetic && e.createdAt.startsWith('2026-10-01')).length, 0);
});
