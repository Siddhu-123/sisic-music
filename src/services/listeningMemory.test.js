import test from 'node:test';
import assert from 'node:assert/strict';
import { compactPlaybackBatch, expandPlaybackSummaries } from './playbackRetention.js';
import {
  buildListeningMemory,
  isCoolingDown,
  recentlyStartedKeys,
  skipWeight,
  penaltyFromScore,
  blockedForAppPick,
  exposurePenalty, EXPOSURE_MAX_PENALTY,
} from './listeningMemory.js';

const T0 = Date.parse('2026-12-04T20:00:00.000Z');
const H = 3600 * 1000;
const ev = (songKey, eventType, atMs, extra = {}) => ({
  songKey, eventType, createdAt: new Date(T0 + atMs).toISOString(), durationSeconds: 200, positionSeconds: 0, ...extra,
});
const skip = (key, atMs, positionSeconds, pickedBy = 'user') => ev(key, 'user-skip', atMs, { positionSeconds, pickedBy });
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

const shown = (at, keys = ['s'], surface = 'radio') => ev('', 'recommendation-shown', at, { songKeys: keys, surface });
test('unplayed exposure decays, expires, and is forgiven by later engagement', () => {
  const events = [shown(0)];
  const fresh = buildListeningMemory(events, { now: T0 });
  assert.ok(exposurePenalty(fresh, 's') > 0);
  near(buildListeningMemory(events, { now: T0 + 12 * H }).get('s').exposureScore, 0.5);
  assert.equal(exposurePenalty(buildListeningMemory(events, { now: T0 + 49 * H }), 's'), 0);
  for (const type of ['playback-start', 'song-like', 'playback-complete', 'dj-transition']) {
    const memory = buildListeningMemory([...events, ev('s', type, 1000, { positionSeconds: 180 })], { now: T0 + 2000 });
    assert.equal(exposurePenalty(memory, 's'), 0, type);
  }
  assert.ok(exposurePenalty(buildListeningMemory([shown(2000), ev('s', 'playback-start', 1000)], { now: T0 + 2000 }), 's') > 0);
});

test('exposures dedupe per song and surface and saturate below the cap', () => {
  const events = [shown(0, ['s', 's', 'b']), shown(1000, ['b', 's']), shown(2000, ['s'], 'dj'), shown(600000)];
  const memory = buildListeningMemory(events, { now: T0 + 600000 });
  assert.equal(memory.get('s').exposureCount, 3);
  assert.equal(memory.get('b').exposureCount, 1);
  const many = Array.from({ length: 100 }, (_, i) => shown(i * 600000));
  const penalty = exposurePenalty(buildListeningMemory(many, { now: T0 + 100 * 600000 }), 's');
  assert.ok(penalty > 0.119 && penalty <= EXPOSURE_MAX_PENALTY);
  assert.equal(blockedForAppPick(memory, 's', { now: T0 + 600000 }), false);
});

test('skip weight depends on how far into the song the skip happened', () => {
  const w = positionSeconds => skipWeight({ positionSeconds, durationSeconds: 200 });
  assert.equal(w(5), 1);
  assert.equal(w(10), 0.8);
  assert.equal(w(29), 0.8);
  assert.equal(w(30), 0.6);
  assert.equal(w(59), 0.6);
  assert.equal(w(60), 0.25);
  assert.equal(w(159), 0.25);
  assert.equal(w(160), 0);
});

test('penalty saturates below 0.6 and is zero without skips', () => {
  assert.equal(penaltyFromScore(0), 0);
  near(penaltyFromScore(1.5), 0.6 * (1 - Math.exp(-1)));
  assert.ok(penaltyFromScore(100) < 0.6 + 1e-9);
});

test('app-picked skips weigh 1.25x a user-picked skip', () => {
  const now = T0 + 1000;
  const user = buildListeningMemory([skip('s', 0, 5, 'user')], { now }).get('s');
  const app = buildListeningMemory([skip('s', 0, 5, 'dj')], { now }).get('s');
  near(app.skipScore / user.skipScore, 1.25, 1e-6);
});

test('a skip with no pickedBy inherits the picker of the latest start', () => {
  const events = [ev('s', 'playback-start', 0, { pickedBy: 'autoplay' }), { ...skip('s', 5000, 5), pickedBy: undefined }];
  const entry = buildListeningMemory(events, { now: T0 + 6000 }).get('s');
  near(entry.skipScore, 1.25, 1e-3);
});

test('skip score halves every 24 hours', () => {
  const events = [skip('s', 0, 5)];
  const fresh = buildListeningMemory(events, { now: T0 }).get('s').skipScore;
  const day = buildListeningMemory(events, { now: T0 + 24 * H }).get('s').skipScore;
  const three = buildListeningMemory(events, { now: T0 + 72 * H }).get('s');
  near(day, fresh / 2, 1e-9);
  near(three.skipScore, fresh / 8, 1e-9);
  assert.ok(three.penalty < 0.1);
});

test('a later complete, long dj-transition, like or user pick forgives (x0.25)', () => {
  const base = [skip('s', 0, 5, 'dj')];
  const plain = buildListeningMemory(base, { now: T0 + 10 }).get('s').skipScore;
  const cases = [
    ev('s', 'playback-complete', 5),
    ev('s', 'dj-transition', 5, { positionSeconds: 170 }),
    ev('s', 'song-like', 5),
    ev('s', 'playback-start', 5, { pickedBy: 'user' }),
  ];
  for (const forgiving of cases) {
    const got = buildListeningMemory([...base, forgiving], { now: T0 + 10 }).get('s').skipScore;
    near(got, plain * 0.25, 1e-6);
  }
  // A short dj-transition is neutral.
  const shortMix = buildListeningMemory([...base, ev('s', 'dj-transition', 5, { positionSeconds: 60 })], { now: T0 + 10 }).get('s').skipScore;
  near(shortMix, plain, 1e-6);
  // An app-picked start is neutral too.
  const appStart = buildListeningMemory([...base, ev('s', 'playback-start', 5, { pickedBy: 'dj' })], { now: T0 + 10 }).get('s').skipScore;
  near(appStart, plain, 1e-6);
});

test('two early app-picked skips within 6 h start a 6 h cooldown that only blocks app picks and expires', () => {
  const events = [skip('s', 0, 13, 'dj'), skip('s', 10 * 60 * 1000, 21, 'dj')];
  const now = T0 + 20 * 60 * 1000;
  const memory = buildListeningMemory(events, { now });
  const entry = memory.get('s');
  assert.equal(entry.cooldownUntil, T0 + 10 * 60 * 1000 + 6 * H);
  assert.equal(entry.rejectedRecently, true);
  assert.ok(isCoolingDown(memory, 's', now));
  assert.ok(blockedForAppPick(memory, 's', { now }));
  const later = buildListeningMemory(events, { now: T0 + 7 * H });
  assert.equal(later.get('s').cooldownUntil, null);
  assert.ok(!isCoolingDown(later, 's', T0 + 7 * H));
});

test('cooldown needs two early app picks: one skip, user-picked skips and late skips do not trigger it', () => {
  const now = T0 + H;
  assert.equal(buildListeningMemory([skip('s', 0, 13, 'dj')], { now }).get('s').cooldownUntil, null);
  assert.equal(buildListeningMemory([skip('s', 0, 13, 'user'), skip('s', 1000, 13, 'user')], { now }).get('s').cooldownUntil, null);
  assert.equal(buildListeningMemory([skip('s', 0, 100, 'dj'), skip('s', 1000, 100, 'dj')], { now }).get('s').cooldownUntil, null);
});

test('a later user pick or completion ends the cooldown early', () => {
  const skips = [skip('s', 0, 13, 'dj'), skip('s', 1000, 21, 'dj')];
  const now = T0 + H;
  assert.equal(buildListeningMemory([...skips, ev('s', 'playback-start', 2000, { pickedBy: 'user' })], { now }).get('s').cooldownUntil, null);
  assert.equal(buildListeningMemory([...skips, ev('s', 'playback-complete', 2000)], { now }).get('s').cooldownUntil, null);
});

test('reasons are short human strings; unskipped songs have none; future events are ignored', () => {
  const now = T0 + H;
  const events = [skip('s', 0, 13, 'dj'), skip('s', 1000, 21, 'dj'), skip('s', 2000, 24, 'dj'), ev('quiet', 'playback-start', 0, { pickedBy: 'user' }), skip('future', 10 * H, 3)];
  const memory = buildListeningMemory(events, { now });
  const reasons = memory.get('s').reasons;
  assert.match(reasons[0], /^skipped 3× tonight \(avg 19 s\)$/);
  assert.match(reasons[1], /^cooling down until \d\d:\d\d$/);
  assert.deepEqual(memory.get('quiet').reasons, []);
  assert.equal(memory.has('future'), false);
  for (const reason of reasons) assert.ok(reason.length < 60);
});

test('recentlyStartedKeys returns only starts from the last 3 hours', () => {
  const now = T0 + 5 * H;
  const keys = recentlyStartedKeys([ev('old', 'playback-start', 0), ev('new', 'playback-start', 4 * H), ev('skipped', 'user-skip', 4.5 * H)], { now });
  assert.deepEqual([...keys], ['new']);
});

// Regression tests from the GPT-6.1 review (2026-12-05).
test('a later harmless skip does not restart an expired cooldown', () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  const h = n => new Date(t0 + n * 3600e3).toISOString();
  const events = [
    { songKey: 's', eventType: 'user-skip', pickedBy: 'dj', positionSeconds: 5, durationSeconds: 200, createdAt: h(0) },
    { songKey: 's', eventType: 'user-skip', pickedBy: 'dj', positionSeconds: 5, durationSeconds: 200, createdAt: h(1) },
    { songKey: 's', eventType: 'user-skip', pickedBy: 'user', positionSeconds: 180, durationSeconds: 200, createdAt: h(72) },
  ];
  const memory = buildListeningMemory(events, { now: t0 + 72 * 3600e3 });
  assert.equal(memory.get('s').cooldownUntil, null);
});

test('missing pickedBy falls back to startedBy/sourceType', () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  const h = n => new Date(t0 + n * 3600e3).toISOString();
  const djStarts = [0, 1].flatMap(n => [
    { songKey: 's', eventType: 'playback-start', startedBy: 'dj', sourceType: 'dj', createdAt: h(n) },
    { songKey: 's', eventType: 'user-skip', positionSeconds: 5, durationSeconds: 200, createdAt: new Date(t0 + n * 3600e3 + 5000).toISOString() },
  ]);
  const cooled = buildListeningMemory(djStarts, { now: t0 + 2 * 3600e3 });
  assert.ok(cooled.get('s').cooldownUntil, 'DJ-started skips without pickedBy still trigger the cooldown');
  const forgiven = buildListeningMemory([...djStarts,
    { songKey: 's', eventType: 'playback-start', startedBy: 'user-pick', createdAt: h(2) }], { now: t0 + 2 * 3600e3 + 1000 });
  assert.equal(forgiven.get('s').cooldownUntil, null, 'a user pick without pickedBy forgives');
});

test('a completion at the same millisecond as the last skip, later in the log, clears the cooldown', () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  const h = n => new Date(t0 + n * 3600e3).toISOString();
  const events = [
    { songKey: 's', eventType: 'user-skip', pickedBy: 'dj', positionSeconds: 5, durationSeconds: 200, createdAt: h(0) },
    { songKey: 's', eventType: 'user-skip', pickedBy: 'dj', positionSeconds: 5, durationSeconds: 200, createdAt: h(1) },
    { songKey: 's', eventType: 'playback-complete', pickedBy: 'dj', positionSeconds: 200, durationSeconds: 200, createdAt: h(1) },
  ];
  assert.equal(buildListeningMemory(events, { now: t0 + 2 * 3600e3 }).get('s').cooldownUntil, null);
});

test('buildListeningMemory does not double count skips present in both raw events and summaries', () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  const raw = [
    { eventId: 'sk1', songKey: 's', eventType: 'user-skip', pickedBy: 'dj', positionSeconds: 5, durationSeconds: 200, createdAt: new Date(t0).toISOString() },
  ];
  const { summaries } = compactPlaybackBatch({}, raw);
  const single = buildListeningMemory(raw, { now: t0 + 1000 }).get('s');
  const overlap = buildListeningMemory([...raw, ...expandPlaybackSummaries(summaries)], { now: t0 + 1000 }).get('s');
  const withOption = buildListeningMemory(raw, { now: t0 + 1000, playbackSummaries: summaries }).get('s');
  assert.equal(overlap.cooldownUntil, null);
  assert.equal(withOption.cooldownUntil, null);
  assert.equal(overlap.skipScore, single.skipScore);
  assert.equal(withOption.skipScore, single.skipScore);
});
