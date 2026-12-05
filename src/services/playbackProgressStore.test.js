import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlaybackProgressStore } from './playbackProgressStore.js';

test('progress snapshots are stable, isolated per player, and notify only changes', () => {
  const store = createPlaybackProgressStore();
  const other = createPlaybackProgressStore();
  const initial = store.getSnapshot();
  let notifications = 0;
  const unsubscribe = store.subscribe(() => { notifications++; });
  store.update({ progress: 0 });
  assert.equal(store.getSnapshot(), initial);
  store.update({ progress: 50, duration: 40 });
  assert.deepEqual(store.getSnapshot(), { progress: 50, duration: 40, buffered: 0 });
  assert.deepEqual(other.getSnapshot(), initial);
  store.update({ progress: 50, duration: 40 });
  assert.equal(notifications, 1);
  unsubscribe();
  store.update({ buffered: 75 });
  assert.equal(notifications, 1);
});
