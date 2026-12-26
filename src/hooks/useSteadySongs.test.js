import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepSteady } from './useSteadySongs.js';

const library = () => ['x', 'y', 'z'].map(songKey => ({ songKey, track: songKey, driveFileId: `drive-${songKey}`, playlistKeys: ['liked', 'road'], downloadJob: null }));

test('a list with only new download progress in it is the old list', () => {
  const before = library();
  const next = library();
  before[1].downloadJob = { status: 'queued' };
  next[1].downloadJob = { status: 'downloading', progress: 40 };
  assert.equal(keepSteady(before, next), before);
  assert.notEqual(keepSteady(before, library()), before, 'a request that is gone must not stay on the song');
  assert.equal(keepSteady(before, before), before);
});

test('a real change gives a new list in which only that song is new', () => {
  const before = library();
  const next = library();
  next[1].driveFileId = 'another-file';
  const songs = keepSteady(before, next);
  assert.notEqual(songs, before);
  assert.deepEqual(songs.map((song, index) => song === before[index]), [true, false, true]);
  assert.equal(songs[1], next[1]);
});

test('added, removed, moved songs and dropped fields are changes', () => {
  const before = library();
  assert.equal(keepSteady(before, library().slice(1)).length, 2);
  assert.equal(keepSteady(before, [...library(), { songKey: 'n' }]).length, 4);
  assert.deepEqual(keepSteady(before, library().reverse()).map(song => song.songKey), ['z', 'y', 'x']);
  const moved = library();
  moved[2].playlistKeys = ['liked'];
  assert.equal(keepSteady(before, moved)[2], moved[2]);
  const next = library();
  delete next[0].track;
  assert.equal('track' in keepSteady(before, next)[0], false);
});
