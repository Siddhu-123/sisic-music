import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDriveIndexes } from './driveIndexMerge.js';

test('concurrent additions are preserved', () => {
  assert.deepEqual(mergeDriveIndexes({ songs: [{ songKey: 'a' }] }, { songs: [{ songKey: 'b' }] }).songs,
    [{ songKey: 'a' }, { songKey: 'b' }]);
});

test('newer deletion wins over an older edit', () => {
  const edit = { id: 'a', updatedAt: '2026-01-01' };
  const tombstone = { id: 'a', deleted: true, updatedAt: '2026-01-02' };
  assert.deepEqual(mergeDriveIndexes({ songs: [tombstone] }, { songs: [edit] }).songs, [tombstone]);
});

test('newest entry wins', () => {
  const older = { id: 'a', updatedAt: '2026-01-01', title: 'old' };
  const newer = { id: 'a', updatedAt: '2026-01-02', title: 'new' };
  assert.deepEqual(mergeDriveIndexes({ songs: [older] }, { songs: [newer] }).songs, [newer]);
});

test('events are deduplicated by id', () => {
  assert.deepEqual(mergeDriveIndexes({ events: [{ id: 'e' }] }, { events: [{ id: 'e' }, { id: 'f' }] }).events,
    [{ id: 'e' }, { id: 'f' }]);
});

test('intentional removal retains unrelated concurrent additions', () => {
  const base = { songs: [{ songKey: 'a' }] };
  assert.deepEqual(mergeDriveIndexes({ songs: [{ songKey: 'a' }, { songKey: 'b' }] }, { songs: [] }, base).songs,
    [{ songKey: 'b' }]);
});
