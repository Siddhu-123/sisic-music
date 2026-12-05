import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { useAudioPlayer } from './useAudioPlayer.js';
import { usePlaybackProgress } from './usePlaybackProgress.js';
import { useAdaptiveDjMode } from './useAdaptiveDjMode.js';
import { PlaybackController } from '../services/PlaybackController.js';
import { createPlaybackProgressStore } from '../services/playbackProgressStore.js';

// As in djModeService.test.js, a hook dispatcher exercises the actual hooks without a DOM.
test('App hook receives zero render requests across 80 ticks while the progress hook receives 80', () => {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const previous = internals.H;
  const controller = new PlaybackController();
  const unsubscribers = [];
  let consumer = 'App';
  const renders = { App: 0, progress: 0 };
  internals.H = {
    useState: () => [controller],
    useEffect: () => {},
    useMemo: fn => fn(),
    useSyncExternalStore(subscribe, getSnapshot) {
      const owner = consumer;
      let snapshot = getSnapshot();
      unsubscribers.push(subscribe(() => {
        const next = getSnapshot();
        if (next !== snapshot) { renders[owner]++; snapshot = next; }
      }));
      return snapshot;
    },
  };
  try {
    const player = useAudioPlayer();
    consumer = 'progress';
    usePlaybackProgress(player);
    for (let tick = 1; tick <= 80; tick++) controller.update({ progress: tick, duration: 100 });
    assert.deepEqual(renders, { App: 0, progress: 80 });
    controller.update({ isPlaying: true });
    assert.equal(renders.App, 1, 'real transport changes still request an App render');
  } finally {
    internals.H = previous;
    unsubscribers.forEach(unsubscribe => unsubscribe());
    controller.dispose();
  }
});

test('DJ intervals skip unchanged input and buffering-only progress updates', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const previous = internals.H;
  const effects = [];
  const cleanup = [];
  let predictions = 0;
  const song = { songKey: 'a', track: 'A', artist: 'Artist', driveFileId: 'a' };
  const store = createPlaybackProgressStore({ progress: 10, duration: 100 });
  const player = { currentSong: song, currentSongKey: 'a', isPlaying: true, djModeEnabled: true,
    progressStore: store, setDjPrediction: () => { predictions++; } };
  internals.H = { useRef: value => ({ current: value }), useMemo: fn => fn(), useEffect: fn => { effects.push(fn); } };
  try {
    useAdaptiveDjMode(player, [song], [], []);
    effects.forEach(effect => { const result = effect(); if (typeof result === 'function') cleanup.push(result); });
    // Fusion plans outro/tail DJ mixes even below skip threshold, so wait for the initial async pass to settle.
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(predictions, 1);
    t.mock.timers.tick(9000);
    assert.equal(predictions, 1);
    store.update({ buffered: 50 });
    t.mock.timers.tick(3000);
    assert.equal(predictions, 1);
    store.update({ progress: 15 });
    t.mock.timers.tick(3000);
    assert.equal(predictions, 2);
  } finally {
    internals.H = previous;
    cleanup.forEach(fn => fn());
  }
});
