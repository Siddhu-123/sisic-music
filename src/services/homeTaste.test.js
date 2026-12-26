import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { forgetHomeTaste, homeTaste, keepHomeTaste, readHomeTaste } from './homeTaste.js';

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
let entries;
beforeEach(() => {
  entries = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value), removeItem: key => entries.delete(key),
  } });
});
afterEach(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else delete globalThis.localStorage; });

const songs = ['a', 'b', 'c', 'd'].map(songKey => ({ songKey, track: songKey, driveFileId: `drive-${songKey}`, lyrics: 'x'.repeat(5000) }));
const deck = {
  interests: [{ id: 'interest-0', label: 'Calm', pct: 60, size: 3, color: '#123', weight: 0.6, vector: new Float32Array(256).fill(0.0625) }],
  usesAudio: true, packRevision: 'r1', hasSignal: true, trajectory: { cyan: '0,1', amber: null, sampleCount: 2 },
  tasteVectors: [new Float32Array(256).fill(0.0625)],
  focusMixes: [{ id: 'm', title: 'Calm', note: 'n', tracks: songs.slice(0, 3) }, { id: 'gone', title: 'g', note: '', tracks: [songs[3], songs[2]] }],
  focusRanked: songs.slice(0, 2),
};

test('the last answer comes back with the songs of this library, and stays small', () => {
  keepHomeTaste(deck);
  assert.ok([...entries.values()][0].length < 4000);
  const back = readHomeTaste(songs);
  assert.equal(back.focusRanked[0], songs[0]);
  assert.deepEqual(back.focusMixes.map(mix => mix.tracks.length), [3, 2]);
  assert.equal(back.interests[0].label, 'Calm');
  assert.equal(back.tasteVectors[0].length, 256);
});

test('songs that are gone are left out; nothing kept, nothing shown', () => {
  assert.equal(readHomeTaste(songs), null);
  keepHomeTaste(deck);
  const back = readHomeTaste(songs.map(song => (song.songKey === 'd' ? { ...song, isDeleted: true } : song)));
  assert.deepEqual(back.focusMixes.map(mix => mix.id), ['m']);
  assert.equal(readHomeTaste([]), null);
  homeTaste.last = { deck };
  forgetHomeTaste();
  assert.equal(homeTaste.last, null);
  assert.equal(readHomeTaste(songs), null);
});
