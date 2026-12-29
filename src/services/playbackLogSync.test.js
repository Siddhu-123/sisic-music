import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { GoogleDriveService } from './GoogleDriveService.js';
import { buildListeningMemory, blockedForAppPick } from './listeningMemory.js';
import { outcomeWeight } from './behaviourLearning.js';
import { estimateListeningMinutes } from './tastePassportService.js';
import * as playbackLog from './playbackLogSync.js';
import {
  createPlaybackLogSyncer,
  compactEventsIntoSummaries,
  mergePlaybackLog,
  requestCrossTabLock,
  summariesToEvents,
  driveLogToEvents,
  dropShadowedSynthetic,
  MAX_PLAYBACK_LOG_EVENTS,
} from './playbackLogSync.js';

test('counted listens survive reload only within the current session and remain bounded', () => {
  const entries = new Map();
  const storage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  let sessionId = 'session-a';
  const make = () => playbackLog.createCountedPlaybackSet({ storage, getSessionId: () => sessionId, limit: 2 });
  const counted = make();
  counted.add('a'); counted.add('b'); counted.add('c');
  const reloaded = make();
  assert.equal(reloaded.has('a'), false);
  assert.equal(reloaded.has('c'), true);
  reloaded.delete('c');
  assert.equal(make().has('c'), false);
  sessionId = 'session-b';
  assert.equal(make().has('b'), false);
});

test('restoring a counted listen at zero does not erase it before playback resumes', () => {
  const entries = new Map();
  const storage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  let seconds = 0;
  const options = { storage, getSessionId: () => 'session', getListenSeconds: () => seconds };
  playbackLog.createCountedPlaybackSet(options).add('a');
  const restored = playbackLog.createCountedPlaybackSet(options);
  assert.equal(restored.has('a'), true);
  restored.delete('a');
  assert.equal(restored.has('a'), true);
  seconds = 3;
  assert.equal(restored.has('a'), true);
  seconds = 0;
  restored.delete('a');
  assert.equal(restored.has('a'), false);
});

test('summary round trip preserves each event source and picker, including snapshots', () => {
  const input = ['playback-start', 'playback-pause', 'playback-complete', 'user-skip'].map((eventType, i) => ({
    id: String(i), songKey: 'a::b', createdAt: `2026-10-01T10:0${i}:00Z`, eventType,
    pickedBy: i % 2 ? 'user' : 'dj', sourceType: i % 2 ? 'search' : 'dj', positionSeconds: 20,
  }));
  const output = summariesToEvents(compactEventsIntoSummaries({}, input));
  assert.deepEqual(output.map(e => [e.pickedBy, e.sourceType]), input.map(e => [e.pickedBy, e.sourceType]));
  const legacy = summariesToEvents({ '2026-10-01': { 'a::b': { starts: 1 } } });
  assert.equal(legacy[0].pickedBy, undefined);
  assert.equal(legacy[0].sourceType, undefined);
});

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

test('cap evicts oldest into dailySummaries without losing counts, provenance, dj completions, or timestamps', () => {
  const old = [];
  // 6 old events on one day (including qualifying dj-transition and short dj-transition), then fill the cap with newer ones
  old.push({ id: 'o1', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T08:00:00.000Z', userInitiated: true });
  old.push({ id: 'o2', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T09:00:00.000Z', pickedBy: 'dj' });
  old.push({ id: 'o3', eventType: 'playback-complete', songKey: 'a::b', createdAt: '2026-10-01T09:03:00.000Z' });
  old.push({ id: 'o3dj', eventType: 'dj-transition', songKey: 'a::b', createdAt: '2026-10-01T09:30:00.000Z', positionSeconds: 170, durationSeconds: 200 });
  old.push({ id: 'o3short', eventType: 'dj-transition', songKey: 'a::b', createdAt: '2026-10-01T09:45:00.000Z', positionSeconds: 40, durationSeconds: 200 });
  old.push({ id: 'o4', eventType: 'user-skip', songKey: 'a::b', createdAt: '2026-10-01T10:00:00.000Z', positionSeconds: 20, pickedBy: 'dj' });
  old.push({ id: 'o5', eventType: 'user-skip', songKey: 'a::b', createdAt: '2026-10-01T11:00:00.000Z', positionSeconds: 100, pickedBy: 'user' });
  const fresh = Array.from({ length: MAX_PLAYBACK_LOG_EVENTS }, (_, i) => ({ id: `f${i}`, eventType: 'pause', songKey: 'z::z', createdAt: new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString() }));
  const merged = mergePlaybackLog({ events: [...fresh, ...old] }, []);
  assert.equal(merged.events.length, MAX_PLAYBACK_LOG_EVENTS + 1);
  assert.ok(merged.events.some(e => e.id === 'o3short'));
  const summary = merged.dailySummaries['2026-10-01']['a::b'];
  assert.equal(summary.starts, 2);
  assert.equal(summary.userStarts, 1);
  assert.equal(summary.appStarts, 1);
  assert.deepEqual(summary.startPickers, { user: 1, dj: 1 });
  assert.equal(summary.completes, 1);
  assert.equal(summary.djCompletes, 1);
  assert.equal(summary.earlySkips, 1);
  assert.equal(summary.lateSkips, 1);
  assert.deepEqual(summary.earlySkipPickers, { dj: 1 });
  assert.deepEqual(summary.lateSkipPickers, { user: 1 });
  assert.equal(summary.lastPlayedAt, '2026-10-01T09:30:00.000Z');
  assert.equal(summary.lastSkippedAt, '2026-10-01T11:00:00.000Z');
  assert.equal(summary.represented.length, 6);

  // second compaction adds new evicted events and stays idempotent for already-compacted IDs
  const again = mergePlaybackLog(
    { events: merged.events, dailySummaries: merged.dailySummaries },
    [
      { id: 'o1', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T08:00:00.000Z', userInitiated: true },
      { id: 'late', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T12:00:00.000Z', pickedBy: 'autoplay' },
    ],
  );
  assert.equal(again.dailySummaries['2026-10-01']['a::b'].starts, 3);
  assert.deepEqual(again.dailySummaries['2026-10-01']['a::b'].startPickers, { user: 1, dj: 1, autoplay: 1 });
  assert.equal(again.events.length, MAX_PLAYBACK_LOG_EVENTS + 1);
  const evictedLate = mergePlaybackLog(
    { events: again.events, dailySummaries: again.dailySummaries },
    [{ id: 'late', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T12:00:00.000Z', pickedBy: 'autoplay' }],
    { cap: MAX_PLAYBACK_LOG_EVENTS },
  );
  assert.equal(evictedLate.dailySummaries['2026-10-01']['a::b'].starts, 3);
});

test('summariesToEvents expands counts into flagged synthetic events including dj completions and pickers', () => {
  const events = summariesToEvents({
    '2026-10-01': {
      'a::b': {
        starts: 2, userStarts: 1, appStarts: 1, startPickers: { user: 1, dj: 1 },
        completes: 1, djCompletes: 1,
        earlySkips: 1, lateSkips: 1, earlySkipPickers: { dj: 1 }, lateSkipPickers: { user: 1 },
        lastPlayedAt: '', lastSkippedAt: '',
      },
    },
  });
  assert.equal(events.length, 6);
  assert.ok(events.every(e => e.synthetic === true && e.createdAt === '2026-10-01T12:00:00.000Z' && e.songKey === 'a::b'));
  const starts = events.filter(e => e.eventType === 'playback-start');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts.map(e => e.pickedBy).sort(), ['dj', 'user']);
  assert.equal(events.filter(e => e.eventType === 'playback-complete').length, 1);
  const djCompletes = events.filter(e => e.eventType === 'dj-transition');
  assert.equal(djCompletes.length, 1);
  assert.ok(djCompletes[0].positionSeconds / djCompletes[0].durationSeconds >= 0.8);
  const skips = events.filter(e => e.eventType === 'user-skip').sort((x, y) => x.positionSeconds - y.positionSeconds);
  assert.deepEqual(skips.map(s => [s.positionSeconds, s.pickedBy]), [[15, 'dj'], [120, 'user']]);
  assert.equal(new Set(events.map(e => e.id)).size, 6);
  assert.deepEqual(summariesToEvents(null), []);
});

test('partially compacted UTC day preserves summarized events alongside raw events and drops only represented duplicates', () => {
  const sameDayCompacted = [
    { id: 'c1', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T01:00:00.000Z', pickedBy: 'user' },
    { id: 'c2', eventType: 'user-skip', songKey: 'a::b', createdAt: '2026-10-01T02:00:00.000Z', positionSeconds: 12, pickedBy: 'dj' },
    { id: 'c3', eventType: 'dj-transition', songKey: 'c::d', createdAt: '2026-10-01T03:00:00.000Z', positionSeconds: 180, durationSeconds: 200 },
  ];
  const sameDayRaw = [
    { id: 'r1', eventType: 'playback-start', songKey: 'a::b', createdAt: '2026-10-01T20:00:00.000Z', pickedBy: 'dj' },
    { id: 'r2', eventType: 'playback-complete', songKey: 'e::f', createdAt: '2026-10-01T21:00:00.000Z' },
  ];
  const newerPadding = Array.from({ length: MAX_PLAYBACK_LOG_EVENTS - sameDayRaw.length }, (_, i) => ({
    id: `pad-${i}`, eventType: 'pause', songKey: 'z::z', createdAt: new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString(),
  }));

  const compacted = mergePlaybackLog({ events: [...newerPadding, ...sameDayRaw, ...sameDayCompacted] }, []);
  const merged = driveLogToEvents(compacted);
  const aStarts = merged.filter(e => e.songKey === 'a::b' && e.eventType === 'playback-start');
  const aSkips = merged.filter(e => e.songKey === 'a::b' && e.eventType === 'user-skip');
  const cDj = merged.filter(e => e.songKey === 'c::d' && e.eventType === 'dj-transition');
  assert.equal(aStarts.length, 2, 'keeps both compacted and raw start on the same UTC day');
  assert.equal(aSkips.length, 1, 'keeps compacted early skip with dj picker');
  assert.equal(aSkips[0].pickedBy, 'dj');
  assert.equal(cDj.length, 1, 'keeps compacted qualifying dj-transition on the same UTC day');

  // If local IndexedDB still holds raw event c1 (but not c2 or c3), only c1 synthetic is dropped.
  const withLocalOverlap = dropShadowedSynthetic([...merged, sameDayCompacted[0]]);
  const aStartsWithLocal = withLocalOverlap.filter(e => e.songKey === 'a::b' && e.eventType === 'playback-start');
  assert.equal(aStartsWithLocal.length, 2);
  assert.equal(aStartsWithLocal.filter(e => e.synthetic).length, 0);
  assert.equal(withLocalOverlap.filter(e => e.songKey === 'a::b' && e.eventType === 'user-skip' && e.synthetic).length, 1);
  assert.equal(withLocalOverlap.filter(e => e.songKey === 'c::d' && e.eventType === 'dj-transition' && e.synthetic).length, 1);
});

test('anonymous summaries reconcile raw events by song, day and type, including retries', () => {
  const day = '2026-10-01';
  const dailySummaries = { [day]: { 'a::b': { starts: 2, earlySkips: 1 }, 'c::d': { starts: 1 } } };
  const start = { id: 'retry', songKey: 'a::b', eventType: 'playback-start', createdAt: `${day}T05:00:00Z` };
  const unrelated = { id: 'other', songKey: 'x::y', eventType: 'playback-start', createdAt: `${day}T06:00:00Z` };
  const expanded = driveLogToEvents({ events: [start, unrelated], dailySummaries });
  assert.equal(expanded.filter(e => e.songKey === 'a::b' && e.eventType === 'playback-start').length, 2);
  assert.equal(expanded.filter(e => e.songKey === 'a::b' && e.eventType === 'user-skip').length, 1);
  assert.equal(expanded.filter(e => e.songKey === 'c::d').length, 1);
  const compacted = mergePlaybackLog({ events: [start], dailySummaries }, [], { cap: 0 });
  const retried = mergePlaybackLog(compacted, [start], { cap: 0 });
  assert.equal(driveLogToEvents(retried).filter(e => e.songKey === 'a::b' && e.eventType === 'playback-start').length, 2);
  assert.equal(retried.dailySummaries[day]['a::b'].starts, 2);
});

test('anonymous listened seconds survive raw overlap and compaction', () => {
  const day = '2026-10-01';
  const dailySummaries = { [day]: { 'a::b': { earlySkips: 1, listenedSeconds: 100 } } };
  const skip = { id: 'skip', songKey: 'a::b', eventType: 'user-skip', positionSeconds: 30, createdAt: `${day}T05:00:00Z` };
  const seconds = rows => rows.reduce((n, e) => n + (e.positionSeconds || 0), 0);
  assert.equal(seconds(driveLogToEvents({ events: [skip], dailySummaries })), 100);
  const compacted = mergePlaybackLog({ events: [skip], dailySummaries }, [], { cap: 0 });
  assert.equal(seconds(driveLogToEvents(compacted)), 100);
});

test('merge retains evicted events the compactor cannot represent', () => {
  const event = { id: 'dj-early', songKey: 'a::b', eventType: 'dj-transition', positionSeconds: 40, durationSeconds: 200, createdAt: '2026-01-01T00:00:00Z' };
  const merged = mergePlaybackLog({ events: [event] }, [], { cap: 0 });
  assert.deepEqual(merged.events, [event]);
  assert.equal(driveLogToEvents(merged)[0].positionSeconds, 40);
});

test('compacted DJ completions and app-picked skips preserve listeningMemory and affinity signals', () => {
  const day = '2026-12-01';
  const old = [
    { id: 's1', eventType: 'user-skip', songKey: 'a::b', createdAt: `${day}T08:00:00.000Z`, positionSeconds: 10, durationSeconds: 200, pickedBy: 'dj' },
    { id: 's2', eventType: 'user-skip', songKey: 'a::b', createdAt: `${day}T09:00:00.000Z`, positionSeconds: 15, durationSeconds: 200, pickedBy: 'dj' },
    { id: 'd1', eventType: 'playback-start', songKey: 'c::d', createdAt: `${day}T10:00:00.000Z`, pickedBy: 'user' },
    { id: 'd2', eventType: 'dj-transition', songKey: 'c::d', createdAt: `${day}T10:03:00.000Z`, positionSeconds: 170, durationSeconds: 200 },
  ];
  const pad = Array.from({ length: MAX_PLAYBACK_LOG_EVENTS }, (_, i) => ({
    id: `p${i}`, eventType: 'pause', songKey: 'z::z', createdAt: new Date(Date.UTC(2026, 11, 2) + i * 1000).toISOString(),
  }));
  const merged = mergePlaybackLog({ events: [...pad, ...old] }, []);
  const events = driveLogToEvents(merged);
  const now = Date.parse(`${day}T13:00:00.000Z`);
  const memory = buildListeningMemory(events, { now });
  assert.equal(blockedForAppPick(memory, 'a::b', { now }), true, 'compacted dj skips trigger app-pick cooldown');
  const cdEvents = events.filter(e => e.songKey === 'c::d');
  assert.equal(cdEvents.length, 2);
  assert.ok(cdEvents.some(e => e.eventType === 'playback-start' && outcomeWeight(e) > 0), 'compacted user start keeps searchPlay weight');
  assert.ok(cdEvents.some(e => e.eventType === 'dj-transition' && outcomeWeight(e) > 0), 'compacted qualifying dj-transition keeps completion weight');
});

test('compacting into a legacy summary treats matching events as covered', () => {
  const old = { '2026-10-01': { 'a::b': { starts: 10, userStarts: 10 } } };
  const summaries = compactEventsIntoSummaries(old, [{ id: 'new', songKey: 'a::b', eventType: 'playback-start', createdAt: '2026-10-01T10:00:00Z' }]);
  assert.equal(summariesToEvents(summaries).filter(event => event.eventType === 'playback-start').length, 10);
});

test('compacted snapshots preserve real positions and playback boundaries', () => {
  const base = { songKey: 'a::b', sessionId: 's' };
  const events = ['playback-start', 'playback-stop', 'playback-resume', 'playback-complete'].map((eventType, i) => ({ ...base, id: String(i), eventType, positionSeconds: [0, 60, 60, 180][i], createdAt: `2026-10-01T10:0${i}:00Z` }));
  const expanded = summariesToEvents(compactEventsIntoSummaries({}, events));
  assert.deepEqual(expanded.map(event => [event.eventType, event.positionSeconds]), events.map(event => [event.eventType, event.positionSeconds]));
  assert.equal(estimateListeningMinutes(expanded), 3);
});

test('compactEventsIntoSummaries handles IndexedDB eventId and deterministic snapshot IDs, and dropShadowedSynthetic dedupes raw+synthetic overlaps', () => {
  const events = [
    { eventId: 'idb-1', songKey: 'a::b', eventType: 'playback-start', createdAt: '2026-10-01T10:00:00Z' },
    { eventId: 'idb-2', songKey: 'a::b', eventType: 'playback-pause', positionSeconds: 45, createdAt: '2026-10-01T10:00:45Z' },
  ];
  const s1 = compactEventsIntoSummaries({}, events);
  const s2 = compactEventsIntoSummaries(s1, events);
  assert.equal(s2['2026-10-01']['a::b'].starts, 1);
  assert.equal(s2['2026-10-01']['a::b'].represented.length, 2);

  // Snapshot IDs are per-(day, songKey) rather than shifting with earlier days.
  const withEarlierDay = compactEventsIntoSummaries(s1, [
    { id: 'prev-1', songKey: 'x::y', eventType: 'playback-start', createdAt: '2026-09-30T10:00:00Z' },
  ]);
  const snapA = summariesToEvents(s1).find(e => e.eventType === 'playback-pause');
  const snapB = summariesToEvents(withEarlierDay).find(e => e.eventType === 'playback-pause');
  assert.equal(snapA.id, snapB.id);

  // Duplicate raw events (id + eventId) and overlapping synthetic events are deduped.
  const combined = dropShadowedSynthetic([
    { id: 'idb-1', songKey: 'a::b', eventType: 'playback-start', createdAt: '2026-10-01T10:00:00Z' },
    { eventId: 'idb-1', songKey: 'a::b', eventType: 'playback-start', createdAt: '2026-10-01T10:00:00Z' },
    ...summariesToEvents(s1),
    ...summariesToEvents(s1),
  ]);
  assert.equal(combined.length, 2);
});

test('mergePlaybackLog preserves old song-day summaries and represented IDs, and retrying summarized events does not double count', () => {
  const oldDay = '2024-01-01';
  const oldEvents = [
    { id: 'old-start-1', songKey: 'a::b', eventType: 'playback-start', pickedBy: 'user', createdAt: `${oldDay}T01:00:00Z` },
    { id: 'old-pause-1', songKey: 'a::b', eventType: 'playback-pause', positionSeconds: 60, durationSeconds: 180, createdAt: `${oldDay}T01:01:00Z` },
    { id: 'old-complete-1', songKey: 'a::b', eventType: 'playback-complete', positionSeconds: 180, durationSeconds: 180, createdAt: `${oldDay}T01:03:00Z` },
    { id: 'old-skip-1', songKey: 'a::c', eventType: 'user-skip', positionSeconds: 20, durationSeconds: 180, pickedBy: 'dj', createdAt: `${oldDay}T02:00:00Z` },
  ];
  // Fill > 400 days of summaries (exceeding the removed 365-day / 4000-entry / 1000-represented limits)
  // so oldDay would have been pruned under the old logic.
  let state = { events: oldEvents, dailySummaries: {} };
  for (let d = 0; d < 420; d += 1) {
    const day = new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10);
    const batch = [];
    for (let i = 0; i < 11; i += 1) {
      batch.push(
        { id: `s-${d}-${i}`, songKey: `a::t${i}`, eventType: 'playback-start', createdAt: `${day}T01:${String(i).padStart(2, '0')}:00Z` },
        { id: `c-${d}-${i}`, songKey: `a::t${i}`, eventType: 'playback-complete', positionSeconds: 180, durationSeconds: 180, createdAt: `${day}T01:${String(i).padStart(2, '0')}:30Z` },
      );
    }
    state = mergePlaybackLog(state, batch, { cap: 20 });
  }

  assert.equal(state.events.length, 20);
  assert.ok(state.dailySummaries[oldDay]?.['a::b'], 'old song-day summary survives merge');
  assert.deepEqual(
    state.dailySummaries[oldDay]['a::b'].represented.map(r => r.id),
    ['old-start-1', 'old-pause-1', 'old-complete-1'],
  );
  assert.deepEqual(
    state.dailySummaries[oldDay]['a::c'].represented.map(r => r.id),
    ['old-skip-1'],
  );
  assert.ok(Object.values(state.dailySummaries).reduce((n, songs) => n + Object.keys(songs).length, 0) > 4000);
  assert.ok(Buffer.byteLength(JSON.stringify(state.dailySummaries)) > 1_000_000);

  // Retrying already-summarized old events (evicted again because events is full of newer rows) does not double count.
  const retriedEvicted = mergePlaybackLog(state, [oldEvents[0], oldEvents[2], oldEvents[3]], { cap: 20 });
  const summaryAB = retriedEvicted.dailySummaries[oldDay]['a::b'];
  const summaryAC = retriedEvicted.dailySummaries[oldDay]['a::c'];
  assert.equal(summaryAB.starts, 1);
  assert.equal(summaryAB.completes, 1);
  assert.equal(summaryAB.represented.length, 3);
  assert.equal(summaryAC.earlySkips, 1);
  assert.equal(summaryAC.represented.length, 1);

  // Even when a retried old event stays in raw `events`, driveLogToEvents deduplicates against represented IDs.
  const retriedWithSmallCap = mergePlaybackLog(state, [oldEvents[0]], { cap: 25 });
  const expanded = driveLogToEvents(retriedWithSmallCap).filter(e => e.songKey === 'a::b' && e.createdAt.startsWith(oldDay));
  assert.equal(expanded.filter(e => e.eventType === 'playback-start').length, 1);
  assert.equal(expanded.filter(e => e.eventType === 'playback-complete').length, 1);
  assert.equal(estimateListeningMinutes(expanded), 3);
});

test('createPlaybackLogSyncer serializes concurrent tabs through requestLock', async () => {
  const drive = fakeDrive();
  let lockChain = Promise.resolve();
  const sharedLock = (_name, fn) => {
    const next = lockChain.then(fn);
    lockChain = next.catch(() => {});
    return next;
  };
  const tabA = createPlaybackLogSyncer({ write: drive.write, lockName: 'sisic:playback-log-sync', requestLock: sharedLock, setTimer: () => 1, clearTimer: () => {} });
  const tabB = createPlaybackLogSyncer({ write: drive.write, lockName: 'sisic:playback-log-sync', requestLock: sharedLock, setTimer: () => 1, clearTimer: () => {} });
  await Promise.all([
    tabA.submit([ev(1), ev(2)]),
    tabB.submit([ev(3), ev(4)]),
  ]);
  assert.equal(drive.log.maxActive, 1);
  assert.equal(drive.stored.events.length, 4);
});

test('createPlaybackLogSyncer falls back to localStorage cross-tab lease when navigator.locks is missing', async () => {
  const store = new Map();
  const mockStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: key => { store.delete(key); },
  };
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'localStorage', { value: mockStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
  try {
    const drive = fakeDrive();
    const tabA = createPlaybackLogSyncer({ write: drive.write, lockName: 'sisic:playback-log-sync', setTimer: () => 1, clearTimer: () => {} });
    const tabB = createPlaybackLogSyncer({ write: drive.write, lockName: 'sisic:playback-log-sync', setTimer: () => 1, clearTimer: () => {} });
    await Promise.all([
      tabA.submit([ev(1), ev(2)]),
      tabB.submit([ev(3), ev(4)]),
    ]);
    assert.equal(drive.log.maxActive, 1);
    assert.equal(drive.stored.events.length, 4);
    assert.equal(store.size, 0, 'lease key is released after completion');

    // Stale lease left behind by a crashed tab is safely reclaimed after expiry.
    store.set('sisic:lock:sisic:playback-log-sync', JSON.stringify({ owner: 'dead-tab', expiresAt: Date.now() - 10 }));
    let ran = false;
    await requestCrossTabLock('sisic:playback-log-sync', async () => { ran = true; }, { storage: mockStorage, verifyMs: 2, retryMs: 2, leaseMs: 100 });
    assert.equal(ran, true);
    assert.equal(store.has('sisic:lock:sisic:playback-log-sync'), false);
  } finally {
    if (originalDescriptor) Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
    else delete globalThis.localStorage;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  }
});

test('the heard seconds stay with a play that is folded into a day', () => {
  const played = { id: 'one', eventId: 'one', songKey: 'a::b', eventType: 'playback-complete', createdAt: '2026-12-01T10:00:00Z', sessionId: 's', positionSeconds: 600, durationSeconds: 600, heardSeconds: 2 };
  const [back] = summariesToEvents(compactEventsIntoSummaries({}, [played]));
  assert.deepEqual([back.positionSeconds, back.heardSeconds], [600, 2]);
});
