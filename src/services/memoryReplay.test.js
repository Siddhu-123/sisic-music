import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUpNextRecommendations } from './contextualRecommendationService.js';
import { chooseDjCandidate, rankDjCandidates } from './djModeService.js';
import { outcomeWeight } from './behaviourLearning.js';
import { blockedForAppPick, buildListeningMemory } from './listeningMemory.js';
import { nextFromSet } from './djSetDirector.js';

// Synthetic reproduction of 2026-12-04: DJ mode started the same song over and over and the user
// skipped it each time. Song keys are invented.
const T0 = Date.parse('2026-12-04T20:00:00.000Z');
const MIN = 60 * 1000;
const H = 60 * MIN;
const PEST = 'pest song';

const ev = (songKey, eventType, atMs, extra = {}) => ({
  songKey, eventType, createdAt: new Date(T0 + atMs).toISOString(), durationSeconds: 210, positionSeconds: 0, ...extra,
});
const djStart = atMs => ev(PEST, 'playback-start', atMs, { pickedBy: 'dj', startedBy: 'dj', sourceType: 'dj' });
const skip = (atMs, positionSeconds) => ev(PEST, 'user-skip', atMs, { positionSeconds, pickedBy: 'dj' });

const events = [
  djStart(0), skip(136 * 1000, 136),
  djStart(5 * MIN), skip(5 * MIN + 13 * 1000, 13),
  djStart(8 * MIN), skip(8 * MIN + 21 * 1000, 21),
  djStart(12 * MIN), skip(12 * MIN + 21 * 1000, 21),
  // A later session, a couple of hours on.
  djStart(3 * H), skip(3 * H + 8 * 1000, 8),
];

const library = [
  { songKey: PEST, artist: 'Pest Artist', track: 'Pest', driveFileId: 'd-pest' },
  { songKey: 'anchor', artist: 'Anchor Artist', track: 'Anchor', driveFileId: 'd-anchor' },
  ...Array.from({ length: 8 }, (_, index) => ({ songKey: `other-${index}`, artist: `Artist ${index}`, track: `Other ${index}`, driveFileId: `d-${index}` })),
];
const anchor = library[1];

test('after two early skips the song is kept out of Up Next and DJ picks for six hours', async () => {
  const afterSecondSkip = T0 + 8 * MIN + 30 * 1000;
  const seen = events.filter(event => Date.parse(event.createdAt) <= afterSecondSkip);
  const memory = buildListeningMemory(seen, { now: afterSecondSkip });
  assert.ok(memory.get(PEST).cooldownUntil > afterSecondSkip);
  assert.ok(memory.get(PEST).reasons.length > 0);

  for (const now of [afterSecondSkip, T0 + 4 * H, T0 + 3 * H + 6 * H - 1000]) {
    const upNext = await buildUpNextRecommendations({ currentSong: anchor, librarySongs: library, playbackEvents: events, limit: 20, now });
    assert.ok(!upNext.some(song => song.songKey === PEST), `Up Next offered the song at +${(now - T0) / H} h`);

    const ranked = rankDjCandidates({ source: anchor, songs: library, playbackEvents: events, positionSeconds: 100, now });
    assert.ok(!ranked.some(item => item.song.songKey === PEST), 'rankDjCandidates returned it');
    for (let i = 0; i < 20; i += 1) {
      const choice = chooseDjCandidate(ranked, { random: Math.random });
      assert.notEqual(choice?.song.songKey, PEST);
    }
    // The hook's set routes drop a planned set holding a cooling-down song.
    const set = { sourceKey: anchor.songKey, keys: [PEST, 'other-1'] };
    assert.equal(nextFromSet(set, anchor.songKey), PEST);
    assert.ok(blockedForAppPick(buildListeningMemory(events, { now }), PEST, { now, maxPenalty: 0.35 }));
  }
});

test('three days later the song is eligible again, and a tap always plays it', async () => {
  const now = T0 + 3 * 24 * H + 3 * H;
  const memory = buildListeningMemory(events, { now });
  assert.equal(memory.get(PEST).cooldownUntil, null);
  assert.ok(memory.get(PEST).penalty < 0.2, `penalty ${memory.get(PEST).penalty}`);
  assert.ok(!blockedForAppPick(memory, PEST, { now, maxPenalty: 0.35 }));

  const upNext = await buildUpNextRecommendations({ currentSong: anchor, librarySongs: library, playbackEvents: events, limit: 20, now });
  assert.ok(upNext.some(song => song.songKey === PEST), 'song never came back');
  const ranked = rankDjCandidates({ source: anchor, songs: library, playbackEvents: events, positionSeconds: 100, now });
  assert.ok(ranked.some(item => item.song.songKey === PEST));

  // A user tap is not an app pick: the cooldown never applies to it (the queue accepts it unchecked)
  // and the tap itself forgives the earlier skips.
  const during = T0 + 4 * H;
  const tapped = [...events, ev(PEST, 'playback-start', 4 * H - MIN, { pickedBy: 'user', startedBy: 'user-pick' })];
  assert.equal(buildListeningMemory(tapped, { now: during }).get(PEST).cooldownUntil, null);
});

test('the learning signal for the song is negative: DJ starts never count as search plays', () => {
  const total = events.reduce((sum, event) => sum + outcomeWeight(event), 0);
  assert.ok(total < 0, `sum ${total}`);
  assert.equal(outcomeWeight(djStart(0)), 0);
});
