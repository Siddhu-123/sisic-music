import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMediaMetadataInit,
  computeMediaPositionState,
  createMediaSessionReporter,
  registerMediaSessionActions,
  syncMediaSessionState,
} from './playbackMediaSession.js';

function fakeSession() {
  const handlers = new Map();
  const calls = [];
  return {
    metadata: null,
    playbackState: 'none',
    positionUpdates: [],
    handlers,
    calls,
    setActionHandler(name, fn) {
      calls.push([name, Boolean(fn)]);
      handlers.set(name, fn);
    },
    setPositionState(state) {
      this.positionUpdates.push(state);
    },
  };
}

test('registerMediaSessionActions binds lock-screen controls without dropping unsupported actions', () => {
  const session = fakeSession();
  const baseSetActionHandler = session.setActionHandler.bind(session);
  session.setActionHandler = (name, fn) => {
    if (name === 'seekto') throw new TypeError('unsupported');
    baseSetActionHandler(name, fn);
  };
  const invoked = [];
  const controller = {
    audio: { duration: 200, currentTime: 50 },
    play: () => invoked.push('play'),
    pause: () => invoked.push('pause'),
    stop: () => invoked.push('stop'),
    playPrev: () => invoked.push('prev'),
    playNext: opts => invoked.push(['next', opts.reason]),
    seek: pct => invoked.push(['seek', pct]),
  };

  const cleanup = registerMediaSessionActions(session, controller);
  assert.equal(typeof session.handlers.get('play'), 'function');
  assert.equal(typeof session.handlers.get('pause'), 'function');
  session.handlers.get('play')();
  session.handlers.get('nexttrack')();
  session.handlers.get('seekforward')({ seekOffset: 10 });
  assert.deepEqual(invoked, ['play', ['next', 'user-media-session'], ['seek', 30]]);

  cleanup();
  assert.equal(session.handlers.get('play'), null);
  assert.equal(session.playbackState, 'none');
  assert.equal(session.metadata, null);
});

test('syncMediaSessionState keeps playbackState playing during transitions and clamps position', () => {
  const session = fakeSession();
  syncMediaSessionState(session, {
    currentSong: { songKey: 'a', track: 'Song A' },
    isPlaying: false,
    isPlayRequested: true,
    duration: 120,
    progress: 110,
    rpm: 33.33,
    pitchModifier: 1,
  });
  assert.equal(session.playbackState, 'playing');
  const lastPosition = session.positionUpdates.at(-1);
  assert.equal(lastPosition.duration, 120);
  assert.equal(lastPosition.position, 120);
  assert.ok(lastPosition.playbackRate > 0.7 && lastPosition.playbackRate < 0.8);

  syncMediaSessionState(session, { currentSong: null, isPlaying: false, isPlayRequested: false });
  assert.equal(session.playbackState, 'none');
  assert.equal(session.positionUpdates.at(-1), undefined);
  assert.equal(computeMediaPositionState({ duration: 0, progress: 50 }), undefined);
  assert.deepEqual(buildMediaMetadataInit({ track: 'T', artist: 'A' }), {
    title: 'T',
    artist: 'A',
    album: 'Sisic Music',
    artwork: [],
  });
});

test('the lock-screen position is reported on changes only, so its bar can be dragged', () => {
  const session = fakeSession();
  let clock = 0;
  const report = createMediaSessionReporter(session, () => clock);
  const state = { currentSong: { track: 'A' }, currentSongKey: 'a', isPlaying: true, duration: 200, progress: 0, rpm: 45, pitchModifier: 1 };
  const at = seconds => { state.progress = seconds / state.duration * 100; report({ ...state }); return session.positionUpdates.length; };
  const count = at(0);
  assert.equal(count, 1);
  for (let tick = 1; tick <= 80; tick++) { clock = tick * 125; at(clock / 1000); }
  assert.equal(session.positionUpdates.length, 1, 'ten seconds of normal playback need no second report');

  assert.equal(at(120), 2, 'a jump'); assert.equal(session.positionUpdates.at(-1).position, 120);
  state.isPlaying = false; assert.equal(at(120), 3, 'pause'); assert.equal(session.playbackState, 'paused');
  clock += 60000; assert.equal(at(120), 3, 'a paused song stands still');
  state.isPlaying = true; assert.equal(at(120), 4, 'play'); assert.equal(session.playbackState, 'playing');
  clock += 1500; assert.equal(at(120), 5, 'a stalled song');
  state.rpm = 33.33; assert.equal(at(120), 6, 'speed');
  state.currentSongKey = 'b'; assert.equal(at(120), 7, 'song');
  report({ ...state }, { force: true }); assert.equal(session.positionUpdates.length, 8, 'on request');
  report({ currentSong: null }); assert.equal(session.playbackState, 'none');
});

test('lock-screen pause is tagged as a media-session pause', async () => {
  const { registerMediaSessionActions } = await import('./playbackMediaSession.js');
  const handlers = {};
  const calls = [];
  registerMediaSessionActions({ setActionHandler: (name, fn) => { handlers[name] = fn; } }, { pause: options => calls.push(options), play() {}, stop() {}, playPrev() {}, playNext() {}, seek() {}, audio: null });
  handlers.pause({ action: 'pause' });
  assert.deepEqual(calls, [{ source: 'media-session' }]);
});

test('on an iPhone the lock screen gets previous and next, not the 10-second jumps that would replace them', () => {
  const session = fakeSession();
  registerMediaSessionActions(session, { play() {}, stop() {}, playPrev() {}, playNext() {} }, { ios: true });
  assert.equal(typeof session.handlers.get('previoustrack'), 'function');
  assert.equal(typeof session.handlers.get('nexttrack'), 'function');
  assert.equal(typeof session.handlers.get('seekto'), 'function');
  assert.equal(session.handlers.has('seekforward') || session.handlers.has('seekbackward'), false);
});
