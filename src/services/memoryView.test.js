import test from 'node:test';
import assert from 'node:assert/strict';
import { describeMemory, memoryFromEvents, pickedByLabel, recommenderNumbers, explainPick } from './memoryView.js';
import { buildUpNextRecommendations } from './contextualRecommendationService.js';
import { COOLDOWN_MS, SKIP_HALF_LIFE_MS, SKIP_WEIGHT_TIERS } from './listeningMemory.js';
import { DJ_SKIP_THRESHOLD } from './djModeService.js';

const NOW = Date.parse('2026-12-04T21:00:00.000Z');
const ev = (songKey, eventType, agoMs, extra = {}) => ({
  songKey, eventType, createdAt: new Date(NOW - agoMs).toISOString(), durationSeconds: 200, positionSeconds: 0, ...extra,
});
const songs = [
  { songKey: 'a', track: 'Alpha', artist: 'X' }, { songKey: 'b', track: 'Beta', artist: 'Y' }, { songKey: 'c', track: 'Gamma', artist: 'Z' },
];

test('pickedByLabel names every picker and ignores unknown ones', () => {
  assert.deepEqual(['user', 'context', 'autoplay', 'dj', 'radio'].map(pickedByLabel), ['You', 'Playlist', 'Up Next', 'DJ', 'Radio']);
  assert.equal(pickedByLabel('mystery'), null);
});

test('describeMemory splits cooling, fading and forgiven songs', () => {
  const events = [
    ev('a', 'user-skip', 3000, { positionSeconds: 5, pickedBy: 'autoplay' }),
    ev('a', 'user-skip', 2000, { positionSeconds: 5, pickedBy: 'autoplay' }),
    ev('b', 'user-skip', 3000, { positionSeconds: 40, pickedBy: 'user' }),
    ev('c', 'playback-complete', 1000, { positionSeconds: 200, pickedBy: 'user' }),
  ];
  const view = describeMemory(memoryFromEvents(events, NOW), songs, { now: NOW });
  assert.equal(view.cooling.length, 1);
  assert.equal(view.cooling[0].song.track, 'Alpha');
  assert.ok(view.cooling[0].until > NOW && view.cooling[0].until <= NOW + COOLDOWN_MS);
  assert.match(view.cooling[0].untilLabel, /^\d\d:\d\d$/);
  assert.ok(view.fading.some(item => item.song.songKey === 'b' && item.penalty > 0 && item.share <= 1));
  assert.ok(view.forgiven.some(item => item.song.songKey === 'c' && item.kind === 'completed'));
});

test('describeMemory does not expose raw song keys when library metadata is missing', () => {
  const view = describeMemory(memoryFromEvents([ev('private::key', 'user-skip', 1000, { positionSeconds: 5 })], NOW), [], { now: NOW });
  assert.equal(view.fading[0].song.track, 'Unknown track');
});

test('describeMemory explains unplayed suggestions and exposes their constants', () => {
  const events = [ev('', 'recommendation-shown', 1000, { surface: 'radio', songKeys: ['a'] })];
  const view = describeMemory(memoryFromEvents(events, NOW), songs, { now: NOW });
  assert.match(view.fading[0].reason, /suggested 1× today, not played/);
  const rows = Object.fromEntries(recommenderNumbers().map(row => [row.label, row.value]));
  assert.equal(rows['Suggestion penalty half-life'], '12 h');
  assert.equal(rows['Suggestion repeat window'], '10 min');
  assert.equal(rows['Largest suggestion penalty'], '12%');
});

test('recommenderNumbers reads the live constants', () => {
  const rows = Object.fromEntries(recommenderNumbers().map(row => [row.label, row]));
  assert.equal(rows['Skip penalty half-life'].value, `${Math.round(SKIP_HALF_LIFE_MS / 3600000)} h`);
  assert.equal(rows['Autoplay cooldown'].value, `${Math.round(COOLDOWN_MS / 3600000)} h`);
  assert.equal(rows['DJ mix trigger'].value, `${Math.round(DJ_SKIP_THRESHOLD * 100)}%`);
  assert.equal(rows['You pick a song'].value, '+0.8');
  for (const [, weight] of SKIP_WEIGHT_TIERS) assert.ok(rows['Skip weight by position'].value.includes(`${weight}`));
});

test('explainPick always gives at least one reason and flags new songs', () => {
  const current = { songKey: 'cur', track: 'Now' };
  const fresh = explainPick({ song: { songKey: 'n' }, currentSong: current, similarityScore: 0.9, hasEmbedding: true, events: [], now: NOW });
  assert.deepEqual(fresh, ['similar to Now', 'new to you']);
  const plain = explainPick({ song: { songKey: 'n', playCount: 3 }, events: [], now: NOW });
  assert.deepEqual(plain, ['fits your recent listening']);
});

test('Up Next results carry reasons without changing their order or scores', async () => {
  const basis = (i, v = 1) => Array.from({ length: 12 }, (_, k) => (k === i ? v : 0));
  const library = [
    { songKey: 'cur', artist: 'A', track: 'Cur', vector: basis(5), driveFileId: 'f0' },
    { songKey: 'near', artist: 'B', track: 'Near', vector: basis(5, 0.95), driveFileId: 'f1' },
    { songKey: 'far', artist: 'C', track: 'Far', vector: basis(10), driveFileId: 'f2' },
  ];
  const recs = await buildUpNextRecommendations({ currentSong: library[0], librarySongs: library, limit: 5 });
  assert.deepEqual(recs.map(r => r.songKey), ['near', 'far']);
  for (const rec of recs) assert.ok(Array.isArray(rec.reasons) && rec.reasons.length >= 1);
});
