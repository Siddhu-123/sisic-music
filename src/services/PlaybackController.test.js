import test from 'node:test';
import assert from 'node:assert/strict';
import { computeListenedSeconds } from './libraryStats.js';
import { PlaybackController, QUEUE_STORAGE_KEY, readStoredQueue } from './PlaybackController.js';
import { MAX_FOLLOW_RATE_STEP, incomingStartPosition, phaseErrorSeconds } from './djBeatMath.js';

const songs = ['a', 'b', 'c', 'd'].map(songKey => ({ songKey, track: songKey, artist: 'Artist', driveFileId: songKey }));
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

class FakeAudio {
  constructor() {
    this.listeners = new Map(); this.duration = 0; this.currentTime = 0; this.paused = true; this.src = ''; this.error = null;
    this.currentGains = [0, 0, 0, 0, 0]; this.fades = []; this.targetMotorRate = 1; this.pitchModifier = 1; this.rpm = 45;
    this.pitchModifierCalls = []; this.bassCuts = []; this.seeks = []; this.ducks = [];
    this.sweeps = []; this.echos = [];
    this.element = { readyState: 4, seeking: false, buffered: { length: 0 } };
  }
  addEventListener(type, cb) { const listeners = this.listeners.get(type) || []; listeners.push(cb); this.listeners.set(type, listeners); }
  emit(type, detail = {}) { for (const cb of this.listeners.get(type) || []) cb({ type, ...detail }); }
  async loadUrl(url, { autoplay = false } = {}) { this.src = url; this.duration = 100; this.currentTime = 0; this.emit('durationchange'); if (autoplay) await this.play(); }
  getAttribute() { return this.src; }
  async play() { if (this.playGate) await this.playGate.promise; this.paused = false; this.emit('play'); }
  pause() { this.paused = true; this.emit('pause'); }
  clear() { this.src = ''; this.duration = 0; this.currentTime = 0; this.paused = true; this.emit('timeupdate'); }
  seek(value) { this.currentTime = value; this.seeks.push(value); this.emit('timeupdate'); }
  setVolume(value) { this.volume = value; }
  setLevelFactor(value) { this.levelFactor = value; }
  setRpm(value) { this.rpm = Number(value) < 40 ? 100 / 3 : 45; }
  setPitchModifier(value) { this.pitchModifier = value; this.pitchModifierCalls.push(value); this.targetMotorRate = (this.rpm / 45) * value; }
  applyPreset() {} setBandGain() {}
  ensureContext() { return {}; }
  setFade(value, seconds, options) { this.fades.push([value, seconds, options]); return true; }
  setBassCut(db, seconds = 0) { this.bassCuts.push([db, seconds]); return true; }
  setDuck(db, seconds = 0) { this.ducks.push([db, seconds]); return true; }
  setSweep(type, hz, seconds = 0) { this.sweeps.push([type, hz, seconds]); return true; }
  setEcho(amount, delaySeconds = 0.3, feedback = 0.4) { this.echos.push([amount, delaySeconds, feedback]); return true; }
  handleVisibilityChange() {} beginScratch() {} endScratch() {} setNeedleLifted() {}
  dispose() { this.clear(); this.disposed = true; }
}
function fixture(t, options = {}) {
  const entries = new Map();
  const storage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  const controller = new PlaybackController({ resolveUrl: async song => song.driveFileId, createAudio: () => new FakeAudio(), storage, sleep: async () => {}, ...options });
  controller.activate(); controller.configurePlayback({ enabled: true });
  t.after(() => controller.dispose());
  return { c: controller, storage };
}

test('only user picks inherit the queue source when a song has no source', t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs, 0, { sourceType: 'search' });
  for (const picker of ['dj', 'autoplay', 'radio', 'context']) {
    assert.equal(c.event('test-event', { ...songs[1], _pickedBy: picker }).sourceType, picker === 'context' ? '' : picker);
  }
  assert.equal(c.event('test-event', { ...songs[1], _pickedBy: 'dj', _playbackSourceType: 'dj' }).sourceType, 'dj');
  assert.equal(c.event('test-event', { ...songs[1], _pickedBy: 'user' }).sourceType, 'search');
});

test('playback events include persisted source, queue, and rolling session identities', t => {
  let now = 1000;
  const { c, storage } = fixture(t, { now: () => now });
  c.setQueueAndPlay(songs, 0, { sourceType: 'playlist', sourceId: 'playlist-1' });
  const first = c.event('test-event');
  assert.equal(first.sourceType, 'playlist');
  assert.equal(first.sourceId, 'playlist-1');
  assert.ok(first.queueId);
  assert.ok(first.sessionId);
  now += 20 * 60 * 1000 + 1;
  const rolled = c.event('test-event');
  assert.notEqual(rolled.sessionId, first.sessionId);
  c.persist({ flush: true });
  const saved = readStoredQueue(storage);
  assert.equal(saved.queueId, first.queueId);
  assert.equal(saved.sessionId, rolled.sessionId);
  const restored = new PlaybackController({ storage, now: () => now });
  assert.equal(restored.state.queueId, first.queueId);
  assert.equal(restored.state.sessionId, rolled.sessionId);
  restored.dispose();
});

test('replacing an active queue reports previous source, skips, and play state', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs, 0, { sourceType: 'playlist', sourceId: 'mix-list' });
  await settle();
  c.playNext({ reason: 'user-next' });
  const newQueueId = c.state.queueId;
  c.setQueueAndPlay([songs[3]], 0, { sourceType: 'mix', sourceId: 'focus' });
  const replaced = c.state.playbackEventQueue.find(item => item.eventType === 'queue-replaced');
  assert.equal(replaced.previousQueueId, newQueueId);
  assert.equal(replaced.newQueueId, c.state.queueId);
  assert.equal(replaced.previousSourceType, 'playlist');
  assert.equal(replaced.previousSourceId, 'mix-list');
  assert.equal(replaced.sourceType, 'mix');
  assert.equal(replaced.sourceId, 'focus');
  assert.equal(replaced.skipsInPreviousQueue, 1);
  assert.equal(replaced.playedInPreviousQueue, true);
});

test('qualified songs emit playback-replay on restart', t => {
  let now = 1000;
  const { c } = fixture(t, { now: () => now });
  c.event('playback-complete', songs[0]);
  now += 5000;
  c.event('playback-start', songs[0]);
  assert.ok(c.state.playbackEventQueue.some(item => item.eventType === 'playback-replay' && item.songKey === 'a'));
});

test('recommendation impressions allow empty songs and debounce identical surfaces', t => {
  let now = 1000;
  const { c } = fixture(t, { now: () => now });
  const first = c.event('recommendation-shown', null, { surface: 'explore-mixes', songKeys: [], sourceId: '' });
  assert.equal(first.songKey, '');
  assert.equal(c.event('recommendation-shown', null, { surface: 'explore-mixes', songKeys: [], sourceId: '' }), null);
  now += 60 * 1000;
  assert.ok(c.event('recommendation-shown', null, { surface: 'explore-mixes', songKeys: [], sourceId: '' }));
});

test('autoplay tags follow the queue item, not the song forever', t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs, 0, { sourceType: 'search', sourceId: 'q1' });
  const tagged = { ...songs[1], _playbackSourceType: 'autoplay', _playbackSourceId: 'a' };
  assert.equal(c.event('playback-start', tagged).sourceType, 'autoplay');
  assert.equal(c.event('playback-start', { ...songs[1], _pickedBy: 'user' }).sourceType, 'search');
});

test('events without a song are dropped except impressions', t => {
  const { c } = fixture(t);
  assert.equal(c.event('playback-error', null), null);
  assert.ok(c.event('recommendation-shown', null, { surface: 'x', songKeys: ['a'] }));
});

test('rapid skipping rejects an older preparation without touching the newest source', async t => {
  const first = deferred();
  const { c } = fixture(t);
  c.configurePlayback({ enabled: true, resolveSong: song => song.songKey === 'a' ? first.promise : Promise.resolve(song) });
  c.setQueueAndPlay(songs);
  c.playNext({ reason: 'user-next' }); c.playNext({ reason: 'user-next' });
  await settle(); first.resolve(songs[0]); await settle();
  assert.equal(c.state.queueIndex, 2); assert.equal(c.audio.src, 'c'); assert.equal(c.state.currentSongKey, 'c'); assert.equal(c.state.isPlaying, true);
});

test('stale URL resolution and clearing a loading queue never resurrect playback', async t => {
  const gate = deferred(); const { c } = fixture(t, { resolveUrl: () => gate.promise });
  c.setQueueAndPlay(songs); await settle(); c.clearQueue(); gate.resolve('a'); await settle();
  assert.equal(c.audio.src, ''); assert.equal(c.state.currentSong, null); assert.equal(c.state.isPlaying, false); assert.deepEqual(c.state.queue, []);
});

test('pause and volume changes while loading win over the original autoplay request', async t => {
  const gate = deferred(); const { c } = fixture(t, { resolveUrl: () => gate.promise });
  c.setQueueAndPlay(songs); await settle(); c.pause(); c.changeVolume(.23); gate.resolve('a'); await settle();
  assert.equal(c.state.isPlaying, false); assert.equal(c.audio.paused, true); assert.equal(c.audio.volume, .23);
  assert.equal(c.state.isBuffering, false);
});

test('queue edits preserve the playing identity and shuffle restoration preserves additions/deletions', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs, 1); await settle(); const audio = c.audio;
  c.addToQueue(songs[0]); assert.equal(c.state.queue[c.state.queueIndex].songKey, 'b'); assert.equal(c.audio, audio);
  c.enqueueNext(songs[1]); assert.equal(c.state.queue[c.state.queueIndex].songKey, 'b');
  c.toggleShuffle(); c.removeFromQueue(c.state.queue.findIndex(s => s.songKey === 'c'));
  c.addToQueue({ ...songs[0], songKey: 'e', driveFileId: 'e' }); c.toggleShuffle(); c.toggleShuffle();
  assert.equal(c.state.queue.some(s => s.songKey === 'c'), false); assert.equal(c.state.queue.some(s => s.songKey === 'e'), true);
  assert.equal(c.state.queue[c.state.queueIndex].songKey, 'b');
});

test('empty shuffled queue and deduplication retain a valid selection', async t => {
  const { c } = fixture(t); c.toggleShuffle(); c.setQueueAndPlay([]); assert.deepEqual(c.state.queue, []);
  c.setQueueAndPlay([songs[0], songs[0], songs[2]], 2); await settle(); assert.equal(c.state.currentSongKey, 'c');
});

test('end of queue stops UI state, repeat all replays a single track, previous restarts', async t => {
  const { c } = fixture(t); c.setQueueAndPlay([songs[0]]); await settle();
  c.audio.currentTime = 100; c.audio.paused = true; c.audio.emit('ended');
  assert.equal(c.state.isPlaying, false); assert.equal(c.desiredPlaying, false);
  c.toggleRepeat(); c.toggleRepeat(); c.play(); await settle();
  c.audio.currentTime = 100; c.audio.paused = true; c.audio.emit('ended'); await settle();
  assert.equal(c.audio.currentTime, 0); assert.equal(c.state.isPlaying, true);
  c.audio.currentTime = 20; c.playPrev(); assert.equal(c.audio.currentTime, 0);
});

test('a record changed by hand goes back a song however far this one has played', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs, 1); await settle();
  c.audio.currentTime = 100; c.playPrev({ restart: false }); await settle();
  assert.equal(c.state.queueIndex, 0);
});

test('a record changed by hand plays the song it showed, also in smart shuffle', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs, 0); await settle();
  c.update({ shuffleMode: 'smart' }); c.smartNextKey = 'c';
  c.playNext({ reason: 'user-next', index: 1 }); await settle();
  assert.equal(c.state.currentSong.songKey, 'b');
});

test('in smart shuffle Previous returns to the songs that were played, in that order', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs, 0); await settle(); c.playNext(); await settle(); c.playNext(); await settle();
  c.update({ shuffleMode: 'smart' });
  const go = async key => { c.playNext({ reason: 'user-next', index: c.state.queue.findIndex(song => song.songKey === key) }); await settle(); };
  await go('a'); await go('d');
  const back = async () => { c.playPrev(); await settle(); return c.state.currentSongKey; };
  assert.equal(await back(), 'a');
  assert.equal(await back(), 'c');
  await go('b');
  assert.equal(await back(), 'c');
});

test('clearing what comes next leaves the song that is playing', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs, 0); await settle(); c.playNext(); await settle();
  assert.equal(c.clearUpcoming(), true); await settle();
  assert.deepEqual(c.state.queue.map(song => song.songKey), ['a', 'b']);
  assert.equal(c.state.currentSong.songKey, 'b');
  assert.equal(c.desiredPlaying, true);
  assert.equal(c.clearUpcoming(), false);
});

test('with the player open a new song waits for its record, and only then', async t => {
  const { c } = fixture(t), asked = []; let landed = deferred();
  c.setQueueAndPlay(songs, 0); await settle();
  c.setStartGate((songKey, signal) => { asked.push([songKey, signal]); return landed.promise; });
  c.playNext(); await settle();
  assert.deepEqual([asked[0][0], c.audio.paused], ['b', true]);
  landed.resolve(); await settle();
  assert.deepEqual([c.audio.src, c.audio.paused], ['b', false]);
  landed = deferred(); // the same song again keeps its record; a song that ends gets the next one
  c.loadAndPlay(songs[1]); await settle();
  assert.deepEqual([asked.length, c.audio.paused], [1, false]);
  c.audio.currentTime = 100; c.audio.emit('ended'); await settle();
  assert.deepEqual([asked[1][0], c.audio.paused], ['c', true]);
  c.playNext(); await settle(); // the song waited for is skipped: it must not come in later
  assert.deepEqual([asked[1][1].aborted, asked[2][0]], [true, 'd']);
  c.pause(); landed.resolve(); await settle();
  assert.equal(c.audio.paused, true); // paused while the record was being changed
  c.setStartGate(null); c.playNext({ index: 0 }); await settle();
  assert.equal(c.audio.paused, false);
});
test('a song never waits for a record nobody sees, nor on an iPhone before the first tap has sounded', async t => {
  const swap = (name, value) => { const old = Object.getOwnPropertyDescriptor(globalThis, name); Object.defineProperty(globalThis, name, { value, configurable: true }); t.after(() => (old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name])); };
  const { c } = fixture(t); let asked = 0;
  c.setStartGate(() => { asked += 1; return Promise.resolve(); });
  c.setQueueAndPlay(songs, 0); await settle();
  swap('document', { hidden: true });
  c.playNext(); await settle();
  assert.deepEqual([asked, c.audio.src, c.audio.paused], [0, 'b', false]);
  globalThis.document.hidden = false;
  swap('navigator', { userAgent: 'iPhone' });
  c.playNext(); await settle();
  assert.equal(asked, 1);
  c.hasSounded = false;
  c.playNext(); await settle();
  assert.deepEqual([asked, c.audio.paused], [1, false]);
});
test('previous logs a neutral user-prev event without incrementing skips', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs.slice(0, 3)); await settle();
  c.playNext(); await settle();
  c.update({ skipsInQueue: 2 });
  c.audio.currentTime = 2;
  c.playPrev();
  const previous = c.state.playbackEventQueue.at(-1);
  assert.equal(previous.eventType, 'user-prev');
  assert.equal(previous.userInitiated, true);
  assert.equal(c.state.skipsInQueue, 2);
  assert.equal(c.state.playbackEventQueue.some(event => event.eventType === 'user-skip' && event.message === 'user-prev'), false);
});

test('infinite radio refills near the queue end and ignores other queues', async t => {
  const queued = Array.from({ length: 20 }, (_, index) => ({ songKey: `queued-${index}`, driveFileId: `queued-${index}` }));
  const picks = Array.from({ length: 25 }, (_, index) => ({ songKey: `radio-${index}`, driveFileId: `radio-${index}` }));
  let nextIndex = 0;
  const radio = { next: () => picks[nextIndex++], observe() {}, stop() {} };
  const { c } = fixture(t, { getRadioExtension: () => radio });
  c.setQueueAndPlay(queued, 0, { sourceType: 'mix', sourceId: 'infinite-radio' });
  await settle();
  const revision = c.state.queueRevision;
  c.select(10);
  assert.equal(c.state.queue.length, 45);
  assert.equal(c.state.queueRevision, revision + 1 + 1); // selection and append each revise the queue
  assert.equal(c.state.queue[20]._playbackSourceType, 'radio');
  assert.equal(c.state.queue[20]._playbackSourceId, 'infinite-radio');

  const other = fixture(t, { getRadioExtension: () => radio });
  t.after(() => other.c.dispose());
  other.c.setQueueAndPlay(queued, 0, { sourceType: 'playlist', sourceId: 'playlist-1' });
  await settle();
  const before = other.c.state.queue.length;
  other.c.select(10);
  assert.equal(other.c.state.queue.length, before);
  assert.equal(nextIndex, 25);
});

test('all failed tracks stop once; blocked tracks are skipped without an infinite retry loop', async t => {
  const { c } = fixture(t, { resolveUrl: async () => { throw new Error('broken file'); } });
  c.setQueueAndPlay(songs.slice(0, 3)); await settle();
  assert.equal(c.state.queueIndex, 0); assert.equal(c.state.isPlaying, false); assert.equal(c.loading, false);
  assert.match(c.state.error, /broken file/);
});

test('a lost connection stops at the song that was playing, and Play goes on from there once it is back', async t => {
  let online = true; const asked = [];
  const { c } = fixture(t, { resolveUrl: async song => {
    asked.push(song.songKey);
    if (!online) throw Object.assign(new Error('You are offline.'), { name: 'OfflineError' });
    return song.driveFileId;
  } });
  c.setQueueAndPlay(songs, 1); await settle();
  c.audio.currentTime = 42; c.audio.emit('timeupdate');
  online = false; c.cancelPreload();
  c.audio.emit('error', { message: 'The stream broke.' }); await settle();
  assert.equal(c.state.currentSongKey, 'b'); assert.equal(c.state.isPlaying, false);
  assert.equal(c.state.resumePosition, 42);
  assert.match(c.state.error, /offline/i);

  online = true; c.play(); await settle();
  assert.equal(c.state.currentSongKey, 'b'); assert.equal(c.state.isPlaying, true);
  assert.equal(c.audio.currentTime, 42);
  c.playNext({ reason: 'manual' }); await settle();
  assert.equal(c.state.currentSongKey, 'c'); assert.equal(c.state.isPlaying, true);
});

test('offline, a song further down that is saved on the device still plays', async t => {
  const { c } = fixture(t, { resolveUrl: async song => {
    if (song.songKey !== 'd') throw Object.assign(new Error('You are offline.'), { name: 'OfflineError' });
    return 'd';
  } });
  c.setQueueAndPlay(songs); await settle();
  assert.equal(c.state.currentSongKey, 'd'); assert.equal(c.state.isPlaying, true);
});

test('one broken file is skipped; many in a row stop instead of running through the queue', async t => {
  const many = Array.from({ length: 20 }, (_, i) => ({ songKey: `s${i}`, track: `s${i}`, artist: 'Artist', driveFileId: `s${i}` }));
  let broken = key => key === 's0';
  const { c } = fixture(t, { resolveUrl: async song => { if (broken(song.songKey)) throw new Error('no answer'); return song.driveFileId; } });
  c.setQueueAndPlay(many); await settle();
  assert.equal(c.state.currentSongKey, 's1'); assert.equal(c.state.isPlaying, true);
  broken = () => true; c.select(5); await settle();
  assert.equal(c.state.currentSongKey, 's5'); assert.equal(c.state.isPlaying, false);
});

test('preloading reuses the next decoder, and reordering replaces a stale preload', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs); await settle();
  assert.equal(c.preloaded.songKey, 'b'); const prepared = c.standby;
  c.playNext(); await settle(); assert.equal(c.audio, prepared); assert.equal(c.state.currentSongKey, 'b');
  c.reorderQueue(3, 2); await settle(); assert.equal(c.preloaded.songKey, 'd');
});

test('crossfade overlaps two decks, and pause clears outgoing audio and gain automation', async t => {
  const { c } = fixture(t); c.setCrossfade(6); c.setQueueAndPlay(songs); await settle();
  const outgoing = c.audio; c.audio.currentTime = 95; c.audio.emit('timeupdate'); await settle();
  assert.equal(c.state.currentSongKey, 'b'); assert.equal(c.retiring, outgoing); assert.equal(outgoing.paused, false);
  assert.ok(outgoing.fades.some(([value, seconds]) => value === 0 && seconds === 5));
  c.pause(); assert.equal(c.retiring, null); assert.equal(outgoing.paused, true); assert.equal(c.audio.paused, true);
});

test('sleep timer uses a wall-clock deadline across background suspension', async t => {
  let now = 1000; const { c } = fixture(t, { now: () => now });
  c.setQueueAndPlay(songs); await settle(); c.setSleepTimer(5); now += 301000; c.visibilityChanged(false);
  assert.equal(c.state.sleepTimer, null); assert.equal(c.state.isPlaying, false); assert.equal(c.desiredPlaying, false);
});

test('end-of-track sleep overrides crossfade and repeat', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs); await settle(); c.setCrossfade(6); c.setSleepTimer('track'); c.toggleRepeat();
  c.audio.currentTime = 95; c.audio.emit('timeupdate'); await settle(); assert.equal(c.state.currentSongKey, 'a');
  c.audio.currentTime = 100; c.audio.emit('ended'); await settle(); assert.equal(c.state.isPlaying, false); assert.equal(c.state.sleepTimer, null);
});

test('StrictMode cleanup and activation replace disposed native engines and restore playback', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs); await settle(); const original = c.audio;
  c.dispose(); c.activate(); c.configurePlayback({ enabled: true }); await settle();
  assert.notEqual(c.audio, original); assert.equal(original.disposed, true); assert.equal(c.state.currentSongKey, 'a'); assert.equal(c.state.isPlaying, true);
});

test('saved shuffle, volume, mute and crossfade settings survive restoration', async t => {
  const { c, storage } = fixture(t); c.setQueueAndPlay(songs); await settle(); c.toggleShuffle(); c.changeVolume(.4); c.toggleMute(); c.setCrossfade(4);
  c.persist({ flush: true });
  const saved = readStoredQueue(storage);
  assert.equal(saved.volume, .4); assert.equal(saved.muted, true); assert.equal(saved.crossfadeSeconds, 4); assert.equal(saved.shuffleMode, 'shuffle'); assert.equal(saved.originalQueue.length, 4);
});

test('pausing a pending native play rejection keeps the loaded track resumable', async t => {
  const { c } = fixture(t); const gate = deferred(); c.audio.playGate = gate;
  c.setQueueAndPlay([songs[0]]); await settle(); c.pause();
  gate.reject(Object.assign(new Error('interrupted'), { name: 'AbortError' })); await settle();
  assert.equal(c.loading, false); assert.equal(c.loadedSong.songKey, 'a');
  c.audio.playGate = null; await c.play(); assert.equal(c.state.isPlaying, true);
});

test('cancelling a pending crossfade releases the incoming decoder immediately', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs); await settle(); c.setCrossfade(6);
  const incoming = c.standby; const gate = deferred(); incoming.playGate = gate;
  c.audio.currentTime = 95; c.audio.emit('timeupdate'); await settle(); c.clearQueue();
  assert.equal(incoming.src, ''); assert.equal(incoming.paused, true);
  gate.reject(Object.assign(new Error('interrupted'), { name: 'AbortError' })); await settle();
  assert.equal(c.state.isPlaying, false); assert.deepEqual(c.state.queue, []);
});


test('disconnect cancels both crossfade decks and reconnect preserves the paused position', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs); await settle();
  c.setCrossfade(6); c.audio.currentTime = 95; c.audio.emit('timeupdate'); await settle();
  assert.ok(c.retiring); c.audio.currentTime = 3;
  c.configurePlayback({ enabled: false });
  assert.equal(c.retiring, null); assert.equal(c.audio.paused, true); assert.equal(c.state.resumePosition, 3);
  c.configurePlayback({ enabled: true }); await settle();
  assert.equal(c.audio.currentTime, 3); assert.equal(c.audio.paused, true);
});


test('autoplay denial on a preloaded deck retains both engines for retry and disposal', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs); await settle();
  const outgoing = c.audio, incoming = c.standby;
  incoming.playGate = deferred(); c.playNext(); await settle();
  incoming.playGate.reject(Object.assign(new Error('gesture required'), { name: 'NotAllowedError' })); await settle();
  assert.equal(c.audio, incoming); assert.equal(c.standby, outgoing); assert.equal(outgoing.paused, true);
  assert.equal(c.state.isPlaying, false); assert.match(c.state.error, /Press play/);
  incoming.playGate = null; await c.play(); assert.equal(c.state.isPlaying, true);
});

test('DJ preloads without editing the queue, waits for media time through buffering, and records no false completion', async t => {
  let now = 1000;
  const { c } = fixture(t, { now: () => now });
  c.setQueueAndPlay(songs); await settle(); c.setDjModeEnabled(true);
  const events = [];
  c.subscribe(() => { if (c.state.playbackEvent) events.push(c.state.playbackEvent.eventType); });
  c.audio.currentTime = 10;
  assert.equal(c.planDjTransition({ sourceSongKey: 'a', candidate: songs[2], transitionAtSeconds: 20, crossfadeSeconds: 4 }), true);
  await settle();
  assert.deepEqual(c.state.queue.map(song => song.songKey), ['a', 'b', 'c', 'd']);
  assert.equal(c.preloaded.songKey, 'c');
  now += 60000; c.audio.emit('timeupdate'); await settle();
  assert.equal(c.state.currentSongKey, 'a');
  c.audio.currentTime = 20; c.audio.emit('timeupdate'); await settle();
  assert.equal(c.state.currentSongKey, 'c');
  assert.ok(c.retiring);
  assert.ok(events.includes('dj-transition'));
  assert.ok(!events.includes('playback-complete'));
  assert.deepEqual(c.state.djHistory.candidateKeys, ['c']);
});

test('DJ plans cancel on seek, queue edits, disable, and reject a stale source', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs); await settle(); c.setDjModeEnabled(true);
  const plan = () => c.planDjTransition({ sourceSongKey: 'a', candidate: songs[2], transitionAtSeconds: 30, crossfadeSeconds: 4 });
  assert.equal(c.planDjTransition({ sourceSongKey: 'other', candidate: songs[2], transitionAtSeconds: 30 }), false);
  assert.ok(plan()); c.seek(10); assert.equal(c.state.djPlan, null); await settle();
  assert.ok(plan()); c.reorderQueue(2, 3); assert.equal(c.state.djPlan, null); await settle();
  assert.ok(plan()); c.setDjModeEnabled(false); assert.equal(c.state.djPlan, null); await settle();
  assert.deepEqual(c.state.djHistory.candidateKeys, []);
  assert.equal(c.preloaded.songKey, 'b');
});

test('failed DJ preload leaves current audio playing and restores ordinary preloading', async t => {
  const { c } = fixture(t, { resolveUrl: async song => { if (song.songKey === 'c') throw Error('unavailable'); return song.driveFileId; } });
  c.setQueueAndPlay(songs); await settle(); c.setDjModeEnabled(true);
  c.planDjTransition({ candidate: songs[2], transitionAtSeconds: 30, crossfadeSeconds: 4 }); await settle();
  assert.equal(c.state.currentSongKey, 'a');
  assert.equal(c.state.isPlaying, true);
  assert.equal(c.state.djPlan, null);
  assert.equal(c.preloaded.songKey, 'b');
  assert.ok(c.state.djHistory.candidateKeys.includes('c'));
});

test('search selection starts only the selected track and ignores the rest of the search batch', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs, 1, { isSearch: true });
  await settle();
  assert.equal(c.state.currentSongKey, 'b');
  assert.deepEqual(c.state.queue.map(s => s.songKey), ['b']);
});

test('explicit context selection preserves upcoming playlist tracks in queue order', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs, 1, { isSearch: false });
  await settle();
  assert.equal(c.state.currentSongKey, 'b');
  assert.deepEqual(c.state.queue.map(s => s.songKey), ['b', 'c', 'd']);
});

test('manual queue is preserved across search and playlist changes and maintains priority', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay([songs[0]], 0, { isSearch: true });
  await settle();
  c.addToQueue({ songKey: 'm1', track: 'M1', driveFileId: 'm1' });
  c.addToQueue({ songKey: 'm2', track: 'M2', driveFileId: 'm2' });

  // Starting a search result preserves unplayed manual queue tracks with priority
  c.setQueueAndPlay([songs[1], songs[2]], 0, { isSearch: true });
  await settle();
  assert.equal(c.state.currentSongKey, 'b');
  assert.deepEqual(c.state.queue.map(s => s.songKey), ['b', 'm1', 'm2']);

  // Starting an explicit playlist preserves manual queue with priority ahead of playlist context
  c.setQueueAndPlay([songs[0], songs[1], songs[2]], 0, { isSearch: false });
  await settle();
  assert.equal(c.state.currentSongKey, 'a');
  assert.deepEqual(c.state.queue.map(s => s.songKey), ['a', 'm1', 'm2', 'b', 'c']);
});

test('recommendations append after manual queue and stale async responses are safely discarded', async t => {
  const firstGate = deferred();
  const { c } = fixture(t, {
    getRecommendations: async ({ currentSong }) => {
      if (currentSong.songKey === 'a') {
        await firstGate.promise;
        return [{ songKey: 'rec-a', track: 'Rec A' }];
      }
      return [{ songKey: 'rec-b', track: 'Rec B' }];
    },
  });

  c.setQueueAndPlay([songs[0]], 0, { isSearch: true });
  c.addToQueue({ songKey: 'm1', track: 'M1', driveFileId: 'm1' });

  // Rapidly switch to song b before first recommendations resolve
  c.setQueueAndPlay([songs[1]], 0, { isSearch: true });
  await settle();

  // First deferred recommendations resolve after track switch
  firstGate.resolve();
  await settle();

  // Queue must contain song b, manual queue m1, and recommendations for b, NOT stale rec-a
  assert.equal(c.state.currentSongKey, 'b');
  assert.equal(c.state.queue.some(s => s.songKey === 'rec-a'), false);
  assert.deepEqual(c.state.queue.map(s => s.songKey), ['b', 'm1', 'rec-b']);
});

test('beat-synced DJ mix matches pitch, seeks start, equal-power fades, cuts bass, and finishFade restores settings', async t => {
  const outRhythm = { bpm: 120, firstDownbeat: 0, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8, rhythmStatus: 'ready' };
  const inRhythm = { bpm: 125, firstDownbeat: 0, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8, rhythmStatus: 'ready' };
  const songA = { ...songs[0], djRhythm: outRhythm };
  const songB = { ...songs[1], djRhythm: inRhythm };

  const { c } = fixture(t);
  c.setDjModeEnabled(true);
  c.setQueueAndPlay([songA, songB]);
  await settle();

  const outgoing = c.audio;
  outgoing.currentTime = 10;

  const plan = {
    candidate: songB,
    sourceSongKey: 'a',
    transitionAtSeconds: 20,
    crossfadeSeconds: 8,
    beatSync: true,
    mixBars: 4,
    tempoRatio: 120 / 125,
    tempoOctave: 0,
    sourceRhythm: outRhythm,
    candidateRhythm: inRhythm,
  };
  assert.equal(c.planDjTransition(plan), true);
  await settle();

  const incoming = c.standby;
  const expectedStart = incomingStartPosition(outRhythm, 20 + 0.06 * outgoing.targetMotorRate, inRhythm, 0);

  outgoing.currentTime = 20;
  outgoing.emit('timeupdate');
  await settle();

  // (a) calls setPitchModifier(outPitch * ratio) on the incoming engine
  assert.equal(incoming.pitchModifier, 1 * (120 / 125));
  assert.ok(incoming.pitchModifierCalls.includes(1 * (120 / 125)));

  // seeks incoming to incomingStartPosition(...)
  assert.equal(incoming.seeks[0], expectedStart.position);

  // uses curve: 'equal-power'
  assert.ok(incoming.fades.some(([val, , opt]) => val === 1 && opt?.curve === 'equal-power'));
  assert.ok(outgoing.fades.some(([val, , opt]) => val === 0 && opt?.curve === 'equal-power'));

  // applies bass cut -30 to incoming initially
  assert.ok(incoming.bassCuts.some(([db]) => db === -30));

  // after the fade finishFade restores bass 0 and the user's pitch
  c.finishFade();
  assert.equal(incoming.bassCuts.at(-1)[0], 0);
  assert.equal(outgoing.bassCuts.at(-1)[0], 0);
  assert.equal(c.audio.pitchModifier, 1);
});

test('plan without beatSync performs no setBassCut, no pitch change and a linear fade', async t => {
  const { c } = fixture(t);
  c.setDjModeEnabled(true);
  c.setQueueAndPlay(songs);
  await settle();

  const outgoing = c.audio;
  outgoing.currentTime = 10;

  const plan = {
    candidate: songs[1],
    sourceSongKey: 'a',
    transitionAtSeconds: 20,
    crossfadeSeconds: 4,
    beatSync: false,
  };
  assert.equal(c.planDjTransition(plan), true);
  await settle();

  const incoming = c.standby;

  outgoing.currentTime = 20;
  outgoing.emit('timeupdate');
  await settle();

  // No setBassCut during the transition
  assert.equal(incoming.bassCuts.length, 0);
  assert.equal(outgoing.bassCuts.length, 0);

  // No pitch change (pitch remains user setting 1)
  assert.equal(incoming.pitchModifier, 1);
  assert.deepEqual(incoming.pitchModifierCalls, [1]);

  // Linear fade (no equal-power curve)
  assert.ok(incoming.fades.some(([val, sec, opt]) => val === 1 && sec === 4 && (!opt || opt.curve !== 'equal-power')));
  assert.ok(outgoing.fades.some(([val, sec, opt]) => val === 0 && sec === 4 && (!opt || opt.curve !== 'equal-power')));
});

test('planDjTransition rejects beat-synced plan whose rhythms fail hasBeatGrid by falling back to 7s clamp with beatSync false', async t => {
  const { c } = fixture(t);
  c.setDjModeEnabled(true);
  c.setQueueAndPlay(songs);
  await settle();

  const badRhythm = { rhythmStatus: 'no-beats', bpm: 0 };
  const goodRhythm = { bpm: 120, firstDownbeat: 0, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8, rhythmStatus: 'ready' };

  const plan = {
    candidate: songs[1],
    sourceSongKey: 'a',
    transitionAtSeconds: 20,
    crossfadeSeconds: 16,
    beatSync: true,
    sourceRhythm: badRhythm,
    candidateRhythm: goodRhythm,
  };
  assert.equal(c.planDjTransition(plan), true);
  assert.equal(c.djPlan.beatSync, false);
  assert.equal(c.djPlan.crossfadeSeconds, 7);
});

test('phase-correction seek only happens when measured error exceeds 4 ms', async t => {
  const outRhythm = { bpm: 120, firstDownbeat: 0, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8, rhythmStatus: 'ready' };
  const inRhythm = { bpm: 120, firstDownbeat: 0, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8, rhythmStatus: 'ready' };
  const songA = { ...songs[0], djRhythm: outRhythm };
  const songB = { ...songs[1], djRhythm: inRhythm };

  // Subcase 1: error <= 4ms (no phase correction seek)
  {
    const { c } = fixture(t);
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();

    const outgoing = c.audio;
    outgoing.currentTime = 10;

    const plan = {
      candidate: songB,
      sourceSongKey: 'a',
      transitionAtSeconds: 20,
      crossfadeSeconds: 8,
      beatSync: true,
      mixBars: 4,
      tempoRatio: 1,
      tempoOctave: 0,
      sourceRhythm: outRhythm,
      candidateRhythm: inRhythm,
    };
    assert.equal(c.planDjTransition(plan), true);
    await settle();

    const incoming = c.standby;
    // Advancing outgoing by 0.06 aligns it with the +0.06 lookahead used to compute start position
    const originalPlay = incoming.play.bind(incoming);
    incoming.play = async () => {
      outgoing.currentTime += 0.06;
      return originalPlay();
    };

    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();

    // Only 1 seek occurred (initial seek before play)
    assert.equal(incoming.seeks.length, 1);
  }

  // Subcase 2: error > 4ms (phase correction seek occurs)
  {
    const { c } = fixture(t);
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();

    const outgoing = c.audio;
    outgoing.currentTime = 10;

    const plan = {
      candidate: songB,
      sourceSongKey: 'a',
      transitionAtSeconds: 20,
      crossfadeSeconds: 8,
      beatSync: true,
      mixBars: 4,
      tempoRatio: 1,
      tempoOctave: 0,
      sourceRhythm: outRhythm,
      candidateRhythm: inRhythm,
    };
    assert.equal(c.planDjTransition(plan), true);
    await settle();

    const incoming = c.standby;

    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();

    // 2 seeks occurred: initial seek, then phase correction seek
    assert.equal(incoming.seeks.length, 2);
    // The incoming was placed for 60 ms after the outgoing's position, which it has not reached: it is
    // 60 ms ahead, so the correction moves it back by exactly that much.
    assert.ok(Math.abs(incoming.seeks[1] - (incoming.seeks[0] - 0.06)) < 1e-6, `expected a 60 ms step back, got ${incoming.seeks}`);
  }

  // Subcase 3: the outgoing ran 60 ms further than allowed for, so the incoming is behind: step forward.
  {
    const { c } = fixture(t);
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();
    const outgoing = c.audio;
    outgoing.currentTime = 10;
    assert.equal(c.planDjTransition({ candidate: songB, sourceSongKey: 'a', transitionAtSeconds: 20, crossfadeSeconds: 8, beatSync: true, mixBars: 4, tempoRatio: 1, tempoOctave: 0, sourceRhythm: outRhythm, candidateRhythm: inRhythm }), true);
    await settle();
    const incoming = c.standby;
    const originalPlay = incoming.play.bind(incoming);
    incoming.play = async () => { outgoing.currentTime += 0.12; return originalPlay(); };
    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();
    assert.equal(incoming.seeks.length, 2);
    assert.ok(Math.abs(incoming.seeks[1] - (incoming.seeks[0] + 0.06)) < 1e-6, `expected a 60 ms step forward, got ${incoming.seeks}`);
  }
});

test('a beat mix that is abandoned before it starts does not leave the idle engine with its bass cut', async t => {
  const outRhythm = { bpm: 120, firstDownbeat: 0, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8, rhythmStatus: 'ready' };
  const { c } = fixture(t);
  c.setDjModeEnabled(true);
  c.setQueueAndPlay([{ ...songs[0], djRhythm: outRhythm }, { ...songs[1], djRhythm: outRhythm }]);
  await settle();
  const outgoing = c.audio;
  outgoing.currentTime = 10;
  assert.equal(c.planDjTransition({ candidate: { ...songs[1], djRhythm: outRhythm }, sourceSongKey: 'a', transitionAtSeconds: 20, crossfadeSeconds: 8, beatSync: true, mixBars: 4, tempoRatio: 1, tempoOctave: 0, sourceRhythm: outRhythm, candidateRhythm: outRhythm }), true);
  await settle();
  const idle = c.standby;
  idle.play = async () => { throw new Error('autoplay blocked'); };
  outgoing.currentTime = 20;
  outgoing.emit('timeupdate');
  await settle();
  assert.deepEqual(idle.bassCuts[0], [-30, 0], 'the mix did cut the incoming bass before failing');
  c.finishFade();
  assert.deepEqual(idle.bassCuts.at(-1), [0, 0], 'and the cut is undone for whoever uses this engine next');
});

test('the beat lock waits for real playback, then keeps measuring until the incoming is on the grid even when seeks land late', async t => {
  const rhythm = { bpm: 120, firstDownbeat: 0, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8, rhythmStatus: 'ready' };
  let outgoing; let incoming; let live = false; let stall = 0;
  // A stand-in clock: sleeping advances the outgoing track, and the incoming one once it has really started.
  const tick = seconds => {
    outgoing.currentTime += seconds;
    if (!live) return;
    const lost = Math.min(stall, seconds);
    stall -= lost;
    incoming.currentTime += seconds - lost;
  };
  const { c } = fixture(t, { sleep: async ms => tick(ms / 1000) });
  const next = { ...songs[1], djRhythm: rhythm };
  c.setDjModeEnabled(true);
  c.setQueueAndPlay([{ ...songs[0], djRhythm: rhythm }, next]);
  await settle();
  outgoing = c.audio;
  outgoing.currentTime = 10;
  assert.equal(c.planDjTransition({ candidate: next, sourceSongKey: 'a', transitionAtSeconds: 20, crossfadeSeconds: 8, beatSync: true, mixBars: 4, tempoRatio: 1, tempoOctave: 0, sourceRhythm: rhythm, candidateRhythm: rhythm }), true);
  await settle();
  incoming = c.standby;
  const play = incoming.play.bind(incoming);
  incoming.play = async () => { live = true; stall = 0.08; return play(); }; // play() resolves 80 ms before any sound
  const seek = incoming.seek.bind(incoming);
  incoming.seek = value => { seek(value); if (live) stall = 0.03; }; // every seek costs 30 ms
  outgoing.currentTime = 20;
  outgoing.emit('timeupdate');
  await settle();
  tick(0.1); // let any seek settle, then check where the incoming really is
  const error = phaseErrorSeconds(rhythm, outgoing.currentTime, rhythm, incoming.currentTime);
  assert.ok(Math.abs(error) <= 0.008, `expected the incoming within 8 ms of the grid, off by ${(error * 1000).toFixed(1)} ms after ${incoming.seeks.length - 1} corrections`);
  assert.ok(incoming.seeks.length >= 3, 'more than one correction was needed');
  assert.ok(incoming.seeks.length <= 5, 'and it converged instead of chasing');
  assert.deepEqual(incoming.fades.at(-1).slice(0, 3), [1, 8, { curve: 'equal-power' }], 'the fade-in only starts after the lock');
});

test('after a beat mix the pitch eases home over seconds instead of jumping, and a user change stops the glide', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const { c } = fixture(t, { now: () => Date.now() });
  c.setQueueAndPlay([songs[0]]);
  await settle();
  const engine = c.audio;
  engine.pitchModifier = 1 / 1.05; // matched to a track 5% faster during the mix
  c.beatMixPitchShifted = true;
  c.finishFade({ glide: true });
  assert.equal(engine.pitchModifier, 1 / 1.05, 'nothing moves at the instant the mix ends');
  t.mock.timers.tick(1500);
  assert.ok(engine.pitchModifier > 1 / 1.05 && engine.pitchModifier < 0.99, `partway home after 1.5 s, got ${engine.pitchModifier}`);
  const steps = engine.pitchModifierCalls.slice(-6);
  assert.ok(steps.every((value, i) => i === 0 || (value >= steps[i - 1] && value - steps[i - 1] < 0.01)), 'in small steps');
  t.mock.timers.tick(6000);
  assert.equal(engine.pitchModifier, 1, 'home after the glide');

  engine.pitchModifier = 0.96;
  c.beatMixPitchShifted = true;
  c.finishFade({ glide: true });
  t.mock.timers.tick(1000);
  c.setPitchModifier(1.04);
  t.mock.timers.tick(7000);
  assert.equal(engine.pitchModifier, 1.04, 'the listener\'s own pitch move wins');

  engine.pitchModifier = 0.96;
  c.beatMixPitchShifted = true;
  c.finishFade();
  assert.equal(engine.pitchModifier, 1.04, 'an abrupt end (scratch, skip) restores at once');
});

function createTestTimer() {
  let cb = null;
  const setIntervalFn = fn => { cb = fn; return 1; };
  const clearIntervalFn = () => { cb = null; };
  const tick = () => { if (cb) cb(); };
  return {
    setIntervalFn,
    clearIntervalFn,
    tick,
    get registered() { return Boolean(cb); },
  };
}

test('beat follower PLL loop wiring in PlaybackController', async t => {
  const outBeats = [10000, ...Array(31).fill(500)];
  const inBeats = [0, ...Array(31).fill(500)];
  const outRhythm = {
    bpm: 120, firstDownbeat: 10, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8,
    rhythmStatus: 'ready', outroStart: 10, outroBars: 8,
    outroBeats: outBeats, outroVirtual: 0, beatListVersion: 1,
  };
  const inRhythm = {
    bpm: 120, firstDownbeat: 0, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8,
    rhythmStatus: 'ready', introBars: 8, startBpm: 120,
    introBeats: inBeats, introVirtual: 0, beatListVersion: 1,
  };

  // (a) with valid beat lists and an incoming engine whose fake currentTime runs 30 ms ahead of the desired beat,
  // after some 100 ms ticks the requested pitch modifier is lower than the feed-forward ratio (slowing down),
  // and the applied rates stay within MAX_FOLLOW_RATE_STEP of the feed-forward rate; with a 30 ms lag it speeds up
  // (mutating the sign of the correction must fail a test)
  {
    const timer = createTestTimer();
    const songA = { ...songs[0], djRhythm: outRhythm };
    const songB = { ...songs[1], djRhythm: inRhythm };
    const { c } = fixture(t, { followTimers: timer });
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();

    const outgoing = c.audio;
    outgoing.currentTime = 10;
    const plan = {
      candidate: songB,
      sourceSongKey: 'a',
      transitionAtSeconds: 20,
      crossfadeSeconds: 8,
      beatSync: true,
      mixBars: 4,
      tempoRatio: 1,
      tempoOctave: 0,
      sourceRhythm: outRhythm,
      candidateRhythm: inRhythm,
    };
    assert.equal(c.planDjTransition(plan), true);
    await settle();

    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();

    const incoming = c.audio;
    assert.equal(c.retiring, outgoing);
    assert.ok(c.followLoop?.running, 'followLoop should be running');
    assert.equal(timer.registered, true);

    const feedForwardRatio = 1.0;
    const initialOut = outgoing.currentTime;
    const initialIn = incoming.currentTime;

    // Simulate tick: outgoing advances by 0.1s, incoming runs 30 ms ahead (+0.03s) of desired beat
    outgoing.currentTime = initialOut + 0.1;
    incoming.currentTime = initialIn + 0.1 + 0.03;
    timer.tick();

    assert.ok(
      incoming.pitchModifier < feedForwardRatio,
      `expected pitch modifier to slow down (< ${feedForwardRatio}), got ${incoming.pitchModifier}`
    );
    assert.ok(
      feedForwardRatio - incoming.pitchModifier <= MAX_FOLLOW_RATE_STEP + 1e-6,
      `expected rate correction within MAX_FOLLOW_RATE_STEP, got ${feedForwardRatio - incoming.pitchModifier}`
    );
    const slowModifier = incoming.pitchModifier;

    // Simulate tick: incoming lags 30 ms behind (-0.03s) desired beat
    outgoing.currentTime = initialOut + 0.2;
    incoming.currentTime = initialIn + 0.2 - 0.03;
    timer.tick();

    assert.ok(
      incoming.pitchModifier > feedForwardRatio,
      `expected pitch modifier to speed up (> ${feedForwardRatio}), got ${incoming.pitchModifier}`
    );
    assert.ok(
      incoming.pitchModifier - feedForwardRatio <= MAX_FOLLOW_RATE_STEP + 1e-6,
      `expected rate correction within MAX_FOLLOW_RATE_STEP, got ${incoming.pitchModifier - feedForwardRatio}`
    );
    assert.ok(incoming.pitchModifier > slowModifier, 'speed-up must be higher than slow-down');
  }

  // (b) an outgoing list whose tempo ramps makes the requested rate follow it beat by beat
  {
    const timer = createTestTimer();
    const rampOutBeats = [10000, 500, 480, 450, 400, ...Array(27).fill(400)];
    const rampOutRhythm = { ...outRhythm, outroBeats: rampOutBeats };
    const songA = { ...songs[0], djRhythm: rampOutRhythm };
    const songB = { ...songs[1], djRhythm: inRhythm };
    const { c } = fixture(t, { followTimers: timer });
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();

    const outgoing = c.audio;
    outgoing.currentTime = 5;
    assert.equal(c.planDjTransition({
      candidate: songB,
      sourceSongKey: 'a',
      transitionAtSeconds: 10,
      crossfadeSeconds: 8,
      beatSync: true,
      mixBars: 4,
      tempoRatio: 1,
      tempoOctave: 0,
      sourceRhythm: rampOutRhythm,
      candidateRhythm: inRhythm,
    }), true);
    await settle();

    outgoing.currentTime = 10;
    outgoing.emit('timeupdate');
    await settle();

    const incoming = c.audio;
    assert.ok(c.followLoop?.running);

    outgoing.currentTime = 10.6;
    incoming.currentTime = 0.604167;
    timer.tick();
    const rate1 = incoming.pitchModifier;
    const windowed = interval => {
      const lo = Math.max(0, interval + 1 - 4);
      const hi = Math.min(rampOutBeats.length - 1, interval + 4);
      const beatTimes = rampOutBeats.slice(0, hi + 1).reduce((times, gap, i) => [...times, i === 0 ? gap / 1000 : times[i - 1] + gap / 1000], []);
      return 0.5 / ((beatTimes[hi] - beatTimes[lo]) / (hi - lo));
    };
    assert.ok(Math.abs(rate1 - windowed(1)) < 1e-4, `expected ~${windowed(1)}, got ${rate1}`);

    outgoing.currentTime = 11.1;
    incoming.currentTime = 1.13333;
    timer.tick();
    const rate2 = incoming.pitchModifier;
    assert.ok(Math.abs(rate2 - windowed(2)) < 1e-4, `expected ~${windowed(2)}, got ${rate2}`);
    assert.ok(rate2 > rate1, 'requested rate accelerates beat by beat following outgoing tempo ramp');
  }

  // (c) without lists, or with introVirtual over 25 %, no follower loop is started and the pitch modifier stays at the constant ratio
  {
    const timer = createTestTimer();
    const noListsOut = { ...outRhythm, outroBeats: null };
    const noListsIn = { ...inRhythm, introBeats: null };
    const songA = { ...songs[0], djRhythm: noListsOut };
    const songB = { ...songs[1], djRhythm: noListsIn };
    const { c } = fixture(t, { followTimers: timer });
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();

    const outgoing = c.audio;
    outgoing.currentTime = 10;
    assert.equal(c.planDjTransition({
      candidate: songB,
      sourceSongKey: 'a',
      transitionAtSeconds: 20,
      crossfadeSeconds: 8,
      beatSync: true,
      mixBars: 4,
      tempoRatio: 1,
      tempoOctave: 0,
      sourceRhythm: noListsOut,
      candidateRhythm: noListsIn,
    }), true);
    await settle();

    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();

    assert.equal(c.followLoop, null, 'no follower loop started without beat lists');
    assert.equal(timer.registered, false);
    assert.equal(c.audio.pitchModifier, 1, 'pitch modifier stays at constant ratio');
  }
  {
    const timer = createTestTimer();
    const highVirtualIn = { ...inRhythm, introVirtual: 9 };
    const songA = { ...songs[0], djRhythm: outRhythm };
    const songB = { ...songs[1], djRhythm: highVirtualIn };
    const { c } = fixture(t, { followTimers: timer });
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();

    const outgoing = c.audio;
    outgoing.currentTime = 10;
    assert.equal(c.planDjTransition({
      candidate: songB,
      sourceSongKey: 'a',
      transitionAtSeconds: 20,
      crossfadeSeconds: 8,
      beatSync: true,
      mixBars: 4,
      tempoRatio: 1,
      tempoOctave: 0,
      sourceRhythm: outRhythm,
      candidateRhythm: highVirtualIn,
    }), true);
    await settle();

    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();

    assert.equal(c.followLoop, null, 'no follower loop started when introVirtual > 25%');
    assert.equal(timer.registered, false);
    assert.equal(c.audio.pitchModifier, 1, 'pitch modifier stays at constant ratio');
  }

  // (d) finishFade stops the follower loop and restores pitch as before
  {
    const timer = createTestTimer();
    const songA = { ...songs[0], djRhythm: outRhythm };
    const songB = { ...songs[1], djRhythm: inRhythm };
    const { c } = fixture(t, { followTimers: timer });
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();

    const outgoing = c.audio;
    outgoing.currentTime = 10;
    assert.equal(c.planDjTransition({
      candidate: songB,
      sourceSongKey: 'a',
      transitionAtSeconds: 20,
      crossfadeSeconds: 8,
      beatSync: true,
      mixBars: 4,
      tempoRatio: 1,
      tempoOctave: 0,
      sourceRhythm: outRhythm,
      candidateRhythm: inRhythm,
    }), true);
    await settle();

    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();

    assert.ok(c.followLoop?.running);
    assert.equal(timer.registered, true);

    c.finishFade({ glide: false });
    assert.equal(c.followLoop, null, 'followLoop stopped and cleared on finishFade');
    assert.equal(timer.registered, false, 'timer cleared on finishFade');
    assert.equal(c.audio.pitchModifier, 1, 'pitch modifier restored to state setting');
  }

  // (e) a large error (over 0.75 beat) stops following (the loop reports 'lost-lock')
  {
    const timer = createTestTimer();
    const songA = { ...songs[0], djRhythm: outRhythm };
    const songB = { ...songs[1], djRhythm: inRhythm };
    const { c } = fixture(t, { followTimers: timer });
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();

    const outgoing = c.audio;
    outgoing.currentTime = 10;
    assert.equal(c.planDjTransition({
      candidate: songB,
      sourceSongKey: 'a',
      transitionAtSeconds: 20,
      crossfadeSeconds: 8,
      beatSync: true,
      mixBars: 4,
      tempoRatio: 1,
      tempoOctave: 0,
      sourceRhythm: outRhythm,
      candidateRhythm: inRhythm,
    }), true);
    await settle();

    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();

    const incoming = c.audio;
    assert.ok(c.followLoop?.running);

    const initialOut = outgoing.currentTime;
    const initialIn = incoming.currentTime;
    outgoing.currentTime = initialOut + 0.1;
    incoming.currentTime = initialIn + 0.1 + 0.40;
    timer.tick();

    assert.equal(c.followLoop.running, false, 'loop stopped following after large error');
    assert.equal(c.followLoop.stopReason, 'lost-lock', 'loop reported lost-lock');
    assert.equal(timer.registered, false, 'timer was cleared on lost-lock');
  }

  // (f) setPitchModifier during a mix stops the follower
  {
    const timer = createTestTimer();
    const songA = { ...songs[0], djRhythm: outRhythm };
    const songB = { ...songs[1], djRhythm: inRhythm };
    const { c } = fixture(t, { followTimers: timer });
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songA, songB]);
    await settle();

    const outgoing = c.audio;
    outgoing.currentTime = 10;
    assert.equal(c.planDjTransition({
      candidate: songB,
      sourceSongKey: 'a',
      transitionAtSeconds: 20,
      crossfadeSeconds: 8,
      beatSync: true,
      mixBars: 4,
      tempoRatio: 1,
      tempoOctave: 0,
      sourceRhythm: outRhythm,
      candidateRhythm: inRhythm,
    }), true);
    await settle();

    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();

    assert.ok(c.followLoop?.running);
    assert.equal(timer.registered, true);

    c.setPitchModifier(1.05);
    assert.equal(c.followLoop, null, 'setPitchModifier stops and clears followLoop');
    assert.equal(timer.registered, false, 'timer cleared on setPitchModifier');
    assert.equal(c.audio.pitchModifier, 1.05);
  }
});


test('the beat follower only starts on lists it can trust and applies the rate the engine really plays', async t => {
  const beats = (first, count = 32) => [first, ...Array(count - 1).fill(500)];
  const rhythm = extra => ({ bpm: 120, firstDownbeat: 10, barBeats: 4, gridCoverage: 0.9, downbeatAgreement: 0.8, rhythmStatus: 'ready', outroStart: 10, outroBars: 8,
    introBars: 8, startBpm: 120, beatListVersion: 1, outroVirtual: 0, introVirtual: 0, outroBeats: beats(10000), introBeats: beats(0), ...extra });
  const start = async ({ source = {}, incomingRhythm = {}, outRate = 1, incomingRpm = 45 } = {}) => {
    const timer = createTestTimer();
    const outRhythm = rhythm(source);
    const inRhythm = rhythm(incomingRhythm);
    const { c } = fixture(t, { followTimers: timer });
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([{ ...songs[0], djRhythm: outRhythm }, { ...songs[1], djRhythm: inRhythm }]);
    await settle();
    const outgoing = c.audio;
    outgoing.currentTime = 10;
    outgoing.targetMotorRate = outRate;
    assert.equal(c.planDjTransition({ candidate: { ...songs[1], djRhythm: inRhythm }, sourceSongKey: 'a', transitionAtSeconds: 20, crossfadeSeconds: 8, beatSync: true, mixBars: 4,
      tempoRatio: 1, tempoOctave: 0, sourceRhythm: outRhythm, candidateRhythm: inRhythm }), true);
    await settle();
    outgoing.currentTime = 20;
    outgoing.emit('timeupdate');
    await settle();
    const incoming = c.audio;
    incoming.setRpm(incomingRpm);
    return { c, timer, outgoing, incoming };
  };

  assert.equal((await start()).c.followLoop?.running, true, 'trusted lists start a follower');
  assert.equal((await start({ source: { outroVirtual: 16 } })).c.followLoop, null, 'half the outgoing list guessed');
  assert.equal((await start({ incomingRhythm: { introVirtual: 16 } })).c.followLoop, null, 'half the incoming list guessed');
  assert.equal((await start({ source: { beatListVersion: 2 } })).c.followLoop, null, 'unknown outgoing list version');
  assert.equal((await start({ incomingRhythm: { beatListVersion: 2 } })).c.followLoop, null, 'unknown incoming list version');
  assert.equal((await start({ source: { outroBeats: beats(30000) } })).c.followLoop, null, 'lock far before the outgoing list begins');

  for (const [outRate, incomingRpm] of [[1.05, 45], [1, 100 / 3]]) {
    const { timer, outgoing, incoming } = await start({ outRate, incomingRpm });
    const outAt = outgoing.currentTime;
    const inAt = incoming.currentTime;
    outgoing.currentTime = outAt + 0.1 * outRate;
    incoming.currentTime = inAt + 0.1 * outRate;
    timer.tick();
    assert.ok(Math.abs(incoming.targetMotorRate - outRate) < 1e-6, `engine rate ${incoming.targetMotorRate} should equal the outgoing rate ${outRate} when on the beat (rpm ${incomingRpm})`);
  }
});

test('controller voice: disabled returns "disabled" and never calls the voice', async t => {
  let speakCalls = 0;
  const fakeVoice = {
    speak: async () => { speakCalls += 1; return 'done'; },
    cancel: () => {},
  };
  const { c } = fixture(t, { createVoice: () => fakeVoice });
  assert.equal(c.state.djVoiceEnabled, false);
  const result = await c.speakDj('Testing voice');
  assert.equal(result, 'disabled');
  assert.equal(speakCalls, 0);
});

test('controller voice: enabling persists and survives restore', async t => {
  const { c, storage } = fixture(t);
  assert.equal(c.state.djVoiceEnabled, false);
  c.setDjVoiceEnabled(true);
  assert.equal(c.state.djVoiceEnabled, true);
  c.persist({ flush: true });

  const restored = new PlaybackController({
    storage,
    createAudio: () => new FakeAudio(),
    createVoice: () => ({ speak: async () => 'done', cancel: () => {} }),
  });
  t.after(() => restored.dispose());
  assert.equal(restored.state.djVoiceEnabled, true);

  c.setDjVoiceEnabled(false);
  assert.equal(c.state.djVoiceEnabled, false);
  c.persist({ flush: true });
  const restoredDisabled = new PlaybackController({
    storage,
    createAudio: () => new FakeAudio(),
    createVoice: () => ({ speak: async () => 'done', cancel: () => {} }),
  });
  t.after(() => restoredDisabled.dispose());
  assert.equal(restoredDisabled.state.djVoiceEnabled, false);
});

test('controller voice: turning off, pause, select, seek, dispose cancel speech', async t => {
  let cancelCalls = 0;
  const fakeVoice = {
    speak: async () => 'done',
    cancel: () => { cancelCalls += 1; },
  };
  const { c } = fixture(t, { createVoice: () => fakeVoice });
  c.setDjVoiceEnabled(true);
  c.setQueueAndPlay(songs);
  await settle();
  cancelCalls = 0;

  // Turning off cancels
  c.setDjVoiceEnabled(false);
  assert.equal(cancelCalls, 1);
  c.setDjVoiceEnabled(true);

  // Pause cancels
  c.pause();
  assert.equal(cancelCalls, 2);

  // Select cancels
  c.select(1);
  assert.equal(cancelCalls, 3);

  // Seek cancels
  c.audio.duration = 100;
  c.seek(50);
  assert.equal(cancelCalls, 4);

  // Dispose cancels
  c.dispose();
  assert.equal(cancelCalls, 5);
});

test('controller setDuck applies ducking to playing and retiring engines', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs);
  await settle();

  const retiring = new FakeAudio();
  c.retiring = retiring;

  c.setDuck(-12, 0.3);
  assert.deepEqual(c.audio.ducks, [[-12, 0.3]]);
  assert.deepEqual(retiring.ducks, [[-12, 0.3]]);

  c.setDuck(0, 0.5);
  assert.deepEqual(c.audio.ducks, [[-12, 0.3], [0, 0.5]]);
  assert.deepEqual(retiring.ducks, [[-12, 0.3], [0, 0.5]]);
});

test('the controller path speaks once per transition when mix starts, and not when voice is off', async t => {
  let spokenTexts = [];
  const fakeVoice = {
    speak: async (text) => { spokenTexts.push(text); return 'done'; },
    cancel: () => {},
  };
  const { c } = fixture(t, { createVoice: () => fakeVoice });
  c.setQueueAndPlay(songs);
  await settle();

  c.setDjModeEnabled(true);
  c.setDjVoiceEnabled(true);

  c.audio.currentTime = 10;
  assert.equal(c.planDjTransition({
    sourceSongKey: 'a',
    candidate: songs[2],
    transitionAtSeconds: 20,
    crossfadeSeconds: 4,
    commentaryText: 'Up next is track C',
  }), true);
  await settle();

  // Trigger DJ transition
  c.audio.currentTime = 20;
  c.audio.emit('timeupdate');
  await settle();

  assert.equal(c.state.currentSongKey, 'c');
  assert.equal(spokenTexts.length, 1);
  assert.equal(spokenTexts[0], 'Up next is track C');

  // Verify second timeupdate doesn't speak again
  c.audio.currentTime = 21;
  c.audio.emit('timeupdate');
  await settle();
  assert.equal(spokenTexts.length, 1);

  // Finish crossfade so controller is ready for next transition
  c.finishFade();
  await settle();

  // When voice is disabled, does not speak
  spokenTexts = [];
  c.setDjVoiceEnabled(false);
  c.audio.currentTime = 10;
  assert.equal(c.planDjTransition({
    sourceSongKey: 'c',
    candidate: songs[3],
    transitionAtSeconds: 20,
    crossfadeSeconds: 4,
    commentaryText: 'Up next is track D',
  }), true);
  await settle();

  c.audio.currentTime = 20;
  c.audio.emit('timeupdate');
  await settle();

  assert.equal(c.state.currentSongKey, 'd');
  assert.equal(spokenTexts.length, 0);
});

test('addToQueue appends after existing upcoming songs while enqueueNext inserts first', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs.slice(0, 4), 0, { isSearch: false });
  await settle();
  c.addToQueue({ songKey: 'tail', track: 'Tail', driveFileId: 'tail' });
  c.enqueueNext({ songKey: 'head', track: 'Head', driveFileId: 'head' });
  assert.deepEqual(c.state.queue.map(s => s.songKey), ['a', 'head', 'b', 'c', 'd', 'tail']);
});

test('DJ transition still executes near tail when standby only has metadata (readyState 1) or on ended fallback', async t => {
  // Subcase A: standby readyState === 1 near end (remaining <= 1.0) still fires djDue crossfade
  {
    const { c } = fixture(t);
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songs[0]]);
    await settle();
    c.audio.currentTime = 10;
    assert.equal(c.planDjTransition({
      sourceSongKey: 'a',
      candidate: songs[2],
      transitionAtSeconds: 98,
      crossfadeSeconds: 1.5,
      style: 'echo-out',
    }), true);
    await settle();
    c.standby.element.readyState = 1;
    c.audio.currentTime = 99.2; // djDue && remaining === 0.8 <= 1.0
    c.audio.emit('timeupdate');
    await settle();
    assert.equal(c.state.currentSongKey, 'c');
  }

  // Subcase B: if ended fires before timeupdate triggers, pending djPlan candidate still plays next
  {
    const { c } = fixture(t);
    c.setDjModeEnabled(true);
    c.setQueueAndPlay([songs[0]]);
    await settle();
    c.audio.currentTime = 10;
    assert.equal(c.planDjTransition({
      sourceSongKey: 'a',
      candidate: songs[3],
      transitionAtSeconds: 98,
      crossfadeSeconds: 1.5,
      style: 'echo-out',
    }), true);
    await settle();
    c.audio.currentTime = 100;
    c.audio.paused = true;
    c.audio.emit('ended');
    await settle();
    assert.equal(c.state.currentSongKey, 'd');
  }
});

test('locked/backgrounded playback reuses the unlocked primary deck instead of playing standby', async t => {
  const previousDocument = globalThis.document;
  globalThis.document = { hidden: true };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  const { c } = fixture(t);
  c.setQueueAndPlay([songs[0], songs[1]]);
  await settle();
  const primary = c.audio;
  const standby = c.standby;
  let standbyPlayAttempts = 0;
  if (standby) standby.play = async () => {
    standbyPlayAttempts += 1;
    throw Object.assign(new Error('gesture required'), { name: 'NotAllowedError' });
  };

  primary.currentTime = 100;
  primary.paused = true;
  primary.emit('ended');
  await settle();

  assert.equal(standbyPlayAttempts, 0);
  assert.equal(c.audio, primary);
  assert.equal(c.state.currentSongKey, 'b');
  assert.equal(c.state.isPlaying, true);
  assert.equal(c.audio.src, 'b');
  assert.equal(c.state.error, '');
});

function hiddenPage(t, hidden = true) {
  const previousDocument = globalThis.document;
  globalThis.document = { hidden };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
}
function endSong(audio) {
  audio.currentTime = 100;
  audio.paused = true;
  audio.emit('ended');
}

test('a locked phone starts the next song in the same tick the last one ends', async t => {
  hiddenPage(t, false);
  const lookup = deferred();
  const { c } = fixture(t, { resolveSong: song => (song.songKey === 'a' ? song : lookup.promise) });
  c.setQueueAndPlay([songs[0], songs[1]]);
  await settle();
  globalThis.document.hidden = true;
  const primary = c.audio;
  let cleared = 0;
  const clear = primary.clear.bind(primary);
  primary.clear = () => { cleared += 1; clear(); };

  endSong(primary);
  assert.equal(cleared, 0);
  assert.equal(primary.src, 'b');
  assert.equal(primary.paused, false);

  await settle();
  assert.equal(c.audio, primary);
  assert.equal(c.state.currentSongKey, 'b');
  assert.equal(c.state.isPlaying, true);
  assert.equal(c.loading, false);
});

test('a locked phone keeps advancing song after song without a standby deck', async t => {
  hiddenPage(t);
  const { c } = fixture(t);
  c.setQueueAndPlay(songs);
  await settle();
  assert.equal(c.standby ?? null, null);
  for (const key of ['b', 'c', 'd']) {
    endSong(c.audio);
    assert.equal(c.audio.src, key);
    assert.equal(c.audio.paused, false);
    await settle();
    assert.equal(c.state.currentSongKey, key);
    assert.equal(c.state.isPlaying, true);
  }
});

test('a stalled standby download does not hold back the next song on a locked phone', async t => {
  hiddenPage(t, false);
  const decks = [];
  const { c } = fixture(t, { createAudio: () => {
    const deck = new FakeAudio();
    if (decks.push(deck) > 1) deck.loadUrl = () => new Promise(() => {});
    return deck;
  } });
  c.setQueueAndPlay([songs[0], songs[1]]);
  await settle();
  globalThis.document.hidden = true;
  endSong(c.audio);
  await settle();
  assert.equal(c.audio.src, 'b');
  assert.equal(c.state.isPlaying, true);
});

test('repeat-all on a single song restarts it on a locked phone', async t => {
  hiddenPage(t);
  const { c } = fixture(t);
  c.setQueueAndPlay([songs[0]]);
  c.update({ repeatMode: 'all' });
  await settle();
  c.preloadNext();
  await settle();
  endSong(c.audio);
  await settle();
  assert.equal(c.audio.currentTime, 0);
  assert.equal(c.audio.paused, false);
  assert.equal(c.state.isPlaying, true);
});

test('if screen locks mid-transition and standby play throws NotAllowedError, playback falls back to the primary deck', async t => {
  const previousDocument = globalThis.document;
  globalThis.document = { hidden: false };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  const { c } = fixture(t);
  c.setQueueAndPlay([songs[0], songs[1]]);
  await settle();
  const primary = c.audio;
  const standby = c.standby;
  standby.play = async () => {
    globalThis.document.hidden = true;
    throw Object.assign(new Error('gesture required'), { name: 'NotAllowedError' });
  };

  c.playNext();
  await settle();

  assert.equal(c.audio, primary);
  assert.equal(c.state.currentSongKey, 'b');
  assert.equal(c.state.isPlaying, true);
  assert.equal(c.audio.src, 'b');
  assert.equal(c.state.error, '');
});

test('getQueueSnapshot and restoreQueueSnapshot undo queue removals and clears', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs.slice(0, 3), 0);
  await settle();
  const snapAfterRemove = c.getQueueSnapshot();
  c.removeFromQueue(1);
  assert.deepEqual(c.state.queue.map(s => s.songKey), ['a', 'c']);
  assert.equal(c.restoreQueueSnapshot(snapAfterRemove), true);
  await settle();
  assert.deepEqual(c.state.queue.map(s => s.songKey), ['a', 'b', 'c']);

  const snapBeforeClear = c.getQueueSnapshot();
  c.clearQueue();
  assert.equal(c.state.queue.length, 0);
  assert.equal(c.restoreQueueSnapshot(snapBeforeClear), true);
  await settle();
  assert.deepEqual(c.state.queue.map(s => s.songKey), ['a', 'b', 'c']);
});

// A freshly opened tab has no user gesture, so the browser denies its restored autoplay.
function gestureGatedAudio(gate) {
  return () => {
    const audio = new FakeAudio();
    const play = audio.play.bind(audio);
    audio.play = async () => {
      if (gate.blocked) throw Object.assign(new Error('gesture required'), { name: 'NotAllowedError' });
      return play();
    };
    return audio;
  };
}

function sharedStorage() {
  const shared = new Map();
  return {
    getItem: key => (shared.has(key) ? shared.get(key) : null),
    setItem: (key, value) => shared.set(key, String(value)),
  };
}

test('syncFromStorage syncs queue and EQ state into idle tab without starting playback', async t => {
  const storage = sharedStorage();
  const { c: tabA } = fixture(t, { storage });
  tabA.setQueueAndPlay(songs.slice(0, 2), 0);
  await settle();
  tabA.setEqPreset('bass_boost');

  const { c: tabB } = fixture(t, { storage, createAudio: gestureGatedAudio({ blocked: true }) });
  await settle();
  assert.equal(tabB.state.isPlaying, false);
  tabA.addToQueue(songs[2]);
  tabA.persist({ flush: true });
  assert.equal(tabB.syncFromStorage(), true);
  assert.deepEqual(tabA.state.queue.map(s => s.songKey), ['a', 'b', 'c']);
  assert.deepEqual(tabB.state.queue.map(s => s.songKey), tabA.state.queue.map(s => s.songKey));
  assert.equal(tabB.state.eqPreset, 'bass_boost');
  assert.equal(tabB.state.isPlaying, false);
});

test('after syncing to another track, Play in the idle tab loads the synced track, not the stale one', async t => {
  const storage = sharedStorage();
  const { c: tabA } = fixture(t, { storage });
  tabA.setQueueAndPlay(songs.slice(0, 3), 0);
  await settle();
  tabA.persist({ flush: true });

  const gate = { blocked: true };
  const { c: tabB } = fixture(t, { storage, createAudio: gestureGatedAudio(gate) });
  await settle();
  assert.equal(tabB.audio.src, 'a');

  tabA.playNext();
  await settle();
  tabA.persist({ flush: true });
  assert.equal(tabB.syncFromStorage(), true);
  assert.equal(tabB.state.currentSong.songKey, 'b');
  assert.equal(tabB.state.error, '');

  gate.blocked = false;
  await tabB.play();
  await settle();
  assert.equal(tabB.audio.src, 'b');
  assert.equal(tabB.state.isPlaying, true);
});


test('progress ticks notify leaf subscribers without rendering the App snapshot consumer', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay([songs[0]]);
  await settle();
  // Model useSyncExternalStore's render boundary: App observes only the transport snapshot.
  const appSnapshot = c.getSnapshot();
  let appRenders = 0;
  let leafRenders = 0;
  const unsubscribeApp = c.subscribe(() => { appRenders++; });
  const unsubscribeLeaf = c.progressStore.subscribe(() => { leafRenders++; });
  for (let tick = 1; tick <= 80; tick++) {
    c.audio.currentTime = tick / 4;
    c.audio.emit('timeupdate');
    c.audio.emit('timeupdate'); // duplicate native/ticker notifications are deduplicated
  }
  assert.equal(appRenders, 0, '80 progress ticks must cause zero App snapshot renders');
  assert.equal(leafRenders, 80);
  assert.equal(c.getSnapshot(), appSnapshot);
  assert.equal(c.progressStore.getSnapshot().progress, 20);
  c.audio.duration = 120;
  c.audio.emit('durationchange');
  assert.equal(appRenders, 0);
  assert.equal(c.progressStore.getSnapshot().duration, 120);
  c.pause();
  assert.ok(appRenders > 0, 'transport changes still render App');
  unsubscribeApp(); unsubscribeLeaf();
});

test('the songs are stored only when the queue changes, the place in it as a small record of its own', async t => {
  const entries = new Map(), writes = [];
  const storage = { getItem: key => entries.get(key) ?? null, setItem: (key, value) => { writes.push(key); entries.set(key, value); } };
  const { c } = fixture(t, { storage });
  const songWrites = () => writes.filter(key => key === QUEUE_STORAGE_KEY).length;
  for (let i = 1; i <= 5; i++) {
    c.update({ queue: songs.slice(0, i % 4 + 1), queueRevision: i });
    c.persist();
    assert.equal(songWrites(), i, 'at once, without waiting for the timer');
  }
  const all = writes.length;
  c.persist({ flush: true });
  assert.equal(writes.length, all, 'nothing changed, nothing written');
  c.setQueueAndPlay(songs, 0); await settle(); c.select(1); await settle(); c.persist({ flush: true });
  const before = songWrites();
  c.audio.currentTime = 42; c.changeVolume(0.4); c.persist({ flush: true });
  assert.equal(songWrites(), before, 'position and volume leave the songs alone');
  const saved = readStoredQueue(storage);
  assert.deepEqual([saved.positionSeconds, saved.volume, saved.queueIndex, saved.queue.length], [42, 0.4, 1, 4]);
  const restored = new PlaybackController({ storage });
  assert.deepEqual([restored.state.resumePosition, restored.state.volume, restored.state.queueIndex], [42, 0.4, 1]);
  restored.dispose();
});

test('the next song costs a small record; a song picked here takes the stored queue back from another tab', async t => {
  const storage = sharedStorage();
  const { c: a } = fixture(t, { storage });
  a.setQueueAndPlay(songs, 0); await settle(); a.persist({ flush: true });
  const text = storage.getItem(QUEUE_STORAGE_KEY);
  await a.playNext({ reason: 'user-next' }); await settle(); a.persist({ flush: true });
  assert.equal(storage.getItem(QUEUE_STORAGE_KEY), text, 'the songs are not written again');
  assert.equal(readStoredQueue(storage).queueIndex, 1);
  const { c: b } = fixture(t, { storage });
  b.setQueueAndPlay([songs[3], songs[2]], 0, { sourceType: 'playlist', sourceId: 'theirs' }); await settle(); b.persist({ flush: true });
  const { queueId, sourceId, positionSeconds } = readStoredQueue(storage);
  a.audio.currentTime = 50; a.changeVolume(0.3); a.persist({ flush: true });
  let saved = readStoredQueue(storage);
  assert.deepEqual([saved.queue.map(song => song.songKey), saved.queueIndex, saved.volume], [['d', 'c'], 0, 0.3], "volume leaves the other tab's queue");
  assert.deepEqual([saved.queueId, saved.sourceId, saved.positionSeconds], [queueId, sourceId, positionSeconds], 'and where it came from and stands');
  await a.playNext({ reason: 'ended' }); await settle(); a.persist({ flush: true });
  assert.deepEqual(readStoredQueue(storage).queue.map(song => song.songKey), ['d', 'c'], 'moving on by itself leaves it too');
  a.select(2); await settle(); a.persist({ flush: true });
  saved = readStoredQueue(storage);
  assert.deepEqual([saved.queue.map(song => song.songKey), saved.queueIndex], [['a', 'b', 'c', 'd'], 2]);
});

test('a place written for another queue is ignored', () => {
  const store = (queue, place) => ({ getItem: key => (key === QUEUE_STORAGE_KEY ? JSON.stringify(queue) : JSON.stringify(place)) });
  const queue = { queue: songs, queueIndex: 2, positionSeconds: 7, queueStamp: 'new' };
  assert.equal(readStoredQueue(store(queue, { queueStamp: 'new', queueIndex: 1, positionSeconds: 9 })).positionSeconds, 9);
  for (const place of [{ queueStamp: 'old', queueIndex: 0, positionSeconds: 9 }, {}, null]) {
    const saved = readStoredQueue(store(queue, place));
    assert.deepEqual([saved.queueIndex, saved.positionSeconds], [2, 7]);
  }
});

test('infinite radio skips listening-memory cooldowns without blocking user selections', async t => {
  const { buildListeningMemory, blockedForAppPick } = await import('./listeningMemory.js');
  const now = Date.now();
  const events = [0, 1].map(index => ({ songKey: 'b', eventType: 'user-skip', pickedBy: 'radio',
    positionSeconds: 3, durationSeconds: 100, createdAt: new Date(now - (index + 1) * 60000).toISOString() }));
  const memory = buildListeningMemory(events, { now });
  assert.equal(blockedForAppPick(memory, 'b', { now }), true);
  const { c } = fixture(t);
  let candidates = [songs[1], songs[2], songs[1], songs[3]];
  c.configurePlayback({ enabled: true, getRadioExtension: () => ({ next: () => candidates.shift() }),
    isBlockedForAppPick: key => blockedForAppPick(memory, key, { now }) });
  c.setQueueAndPlay([songs[0]], 0, { sourceType: 'radio', sourceId: 'infinite-radio' });
  assert.deepEqual(c.state.queue.map(song => song.songKey), ['a', 'c', 'd']);
  candidates = [songs[1]];
  assert.equal(c.maybeRefillInfiniteRadio(), false);
  c.setQueueAndPlay([songs[1]], 0, { sourceType: 'library' });
  await settle();
  assert.equal(c.state.currentSongKey, 'b');
});

test('real listening time excludes seeks, works when resuming past 2s, and resets per playback instance', async t => {
  const realListens = [];
  const { c } = fixture(t);
  c.configurePlayback({
    enabled: true,
    onRealListen: (songKey, info) => realListens.push({ songKey, ...info }),
  });
  c.setQueueAndPlay([songs[0]], 0, { sourceType: 'library' });
  await settle();
  const firstInstance = c.progressStore.getSnapshot().listenInstanceId;
  assert.ok(firstInstance > 0);
  assert.equal(c.progressStore.getSnapshot().playedSeconds, 0);

  // Seeking past 30s does NOT increment playedSeconds or trigger a real listen.
  c.seek(45);
  assert.equal(c.progressStore.getSnapshot().playedSeconds, 0);
  assert.equal(realListens.length, 0);

  // Advancing actual playback from 45s -> 75s (30s listened) counts once for this instance.
  for (let sec = 46; sec <= 75; sec++) {
    c.audio.currentTime = sec;
    c.audio.emit('timeupdate');
  }
  assert.equal(c.progressStore.getSnapshot().playedSeconds, 30);
  assert.equal(realListens.length, 1);
  assert.equal(realListens[0].songKey, 'a');
  assert.equal(realListens[0].listenInstanceId, firstInstance);

  // Repeat-one loop starts a new listen instance and can count a second listen.
  c.toggleRepeat(); // -> 'one'
  c.audio.emit('ended');
  await settle();
  const secondInstance = c.progressStore.getSnapshot().listenInstanceId;
  assert.ok(secondInstance > firstInstance);
  assert.equal(c.progressStore.getSnapshot().playedSeconds, 0);
  c.audio.currentTime = 30;
  c.audio.emit('timeupdate');
  assert.equal(realListens.length, 2);
  assert.equal(realListens[1].listenInstanceId, secondInstance);
});

test('manual queue provenance stays user across DJ transitions and reorderQueue syncs manualQueue order', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay([songs[0], songs[1]], 0, { sourceType: 'playlist' });
  await settle();
  c.addToQueue(songs[2]);
  c.addToQueue(songs[3]);
  assert.deepEqual(c.state.manualQueue.map(s => s.songKey), ['c', 'd']);

  // Reordering d before c in queue also updates manualQueue order.
  const idxC = c.state.queue.findIndex(s => s.songKey === 'c');
  const idxD = c.state.queue.findIndex(s => s.songKey === 'd');
  c.reorderQueue(idxD, idxC);
  assert.deepEqual(c.state.manualQueue.map(s => s.songKey), ['d', 'c']);

  // DJ transition to manually queued song preserves _pickedBy: 'user'.
  c.setDjModeEnabled(true);
  const manualTarget = c.state.manualQueue[0];
  assert.equal(c.planDjTransition({ sourceSongKey: 'a', candidate: manualTarget, transitionAtSeconds: 20, crossfadeSeconds: 4 }), true);
  await settle();
  assert.equal(c.djPlan.candidate._pickedBy, 'user');
  c.audio.currentTime = 20;
  c.audio.emit('timeupdate');
  await settle();
  assert.equal(c.state.currentSongKey, 'd');
  const startEvent = c.state.playbackEventQueue.findLast(ev => ev.eventType === 'playback-start');
  assert.equal(startEvent.pickedBy, 'user');
  c.playNext({ reason: 'user-next' });
  const skipEvent = c.state.playbackEventQueue.findLast(ev => ev.eventType === 'user-skip');
  assert.equal(skipEvent.pickedBy, 'user');
});

test('v2 storage isolates old tabs, migrates v1 only when absent, and protects failed loads', t => {
  const legacy = 'sisic:queue-state:v1';
  const entries = new Map([[legacy, JSON.stringify({ queue: [songs[0]] })]]);
  const storage = { getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value) };
  assert.notEqual(QUEUE_STORAGE_KEY, legacy);
  const { c } = fixture(t, { storage });
  assert.equal(c.state.queue[0].songKey, 'a');
  c.persist({ flush: true });
  assert.equal(JSON.parse(entries.get(legacy)).queue[0].songKey, 'a');
  entries.set(QUEUE_STORAGE_KEY, '{broken');
  const { c: broken } = fixture(t, { storage });
  assert.equal(broken.state.queue.length, 0);
  broken.persist({ flush: true });
  assert.equal(entries.get(QUEUE_STORAGE_KEY), '{broken');
});

test('structural edits persist immediately and survive another tab sync', async t => {
  const storage = sharedStorage();
  const { c: a } = fixture(t, { storage });
  a.update({ queue: [songs[0]], queueRevision: 1 }); a.persist({ flush: true });
  const { c: b } = fixture(t, { storage });
  await settle();
  a.addToQueue(songs[1]);
  assert.equal(readStoredQueue(storage).queue.length, 2);
  b.toggleRepeat(); b.persist({ flush: true });
  assert.equal(readStoredQueue(storage).queue.length, 2, 'repeat keeps edit');
  a.syncFromStorage();
  assert.deepEqual(a.state.queue.map(x => x.songKey), ['a', 'b']);
});

test('advancing to the next song persists the new queue index', async t => {
  const { c, storage } = fixture(t);
  c.setQueueAndPlay(songs, 0);
  await settle();
  c.persist({ flush: true });
  await c.playNext({ reason: "user-skip" });
  await settle();
  c.persist({ flush: true });
  assert.equal(c.state.queueIndex, 1);
  assert.equal(readStoredQueue(storage).queueIndex, 1);
});

test('picking another queued song persists its index without a queue change', async t => {
  const { c, storage } = fixture(t);
  c.setQueueAndPlay(songs, 0);
  await settle();
  c.persist({ flush: true });
  const queueBefore = c.state.queue;
  await c.select(2, { startedBy: 'user-pick' });
  await settle();
  c.persist({ flush: true });
  assert.equal(c.state.queue, queueBefore);
  assert.equal(readStoredQueue(storage).queueIndex, 2);
});

test('a DJ fade in the end-of-song window is logged as a completed play', async () => {
  const { isEarlyDjCut } = await import('./PlaybackController.js');
  // The 5 Dec pattern: 160 of 166 DJ transitions fired with exactly 4 s left.
  assert.equal(isEarlyDjCut({ remaining: 4, duration: 210, currentTime: 206, crossfadeSeconds: 4 }), false);
  assert.equal(isEarlyDjCut({ remaining: 15, duration: 210, currentTime: 195, crossfadeSeconds: 4 }), false);
  assert.equal(isEarlyDjCut({ remaining: 90, duration: 210, currentTime: 120, crossfadeSeconds: 4 }), true);
});

test('loudness levelling turns a loud song down and can be switched off', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay([{ ...songs[0], loudnessLufs: -8 }, songs[1]], 0);
  await settle();
  assert.ok(Math.abs(c.audio.levelFactor - 10 ** (-6 / 20)) < 1e-6);
  c.setLoudnessLevelling(false);
  assert.equal(c.audio.levelFactor, 1);
  assert.equal(c.state.loudnessLevelling, false);
});

test('moving a song while shuffled keeps the original order for when shuffle goes off', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs); await settle();
  const original = c.state.queue.map(song => song.songKey);
  c.toggleShuffle();
  c.reorderQueue(1, c.state.queue.length - 1);
  c.toggleShuffle(); c.toggleShuffle();
  assert.equal(c.state.shuffleMode, 'off');
  assert.deepEqual(c.state.queue.map(song => song.songKey), original);
});

test('a song picked from a list is that song, wherever the queue has it by then', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs, 0); await settle();
  const [, , picked] = c.state.queue;
  c.reorderQueue(2, 1);
  c.playQueueItem(2, picked); await settle();
  assert.equal(c.state.currentSong.songKey, 'c'); assert.equal(c.state.queueIndex, 1);
  c.playQueueItem(3, picked); await settle(); // it has started meanwhile: it is not paused
  assert.equal(c.state.isPlaying, true); assert.equal(c.state.currentSong.songKey, 'c');
  c.removeFromQueue(3);
  assert.equal(c.playQueueItem(3, songs[3]), false); await settle();
  assert.equal(c.state.currentSong.songKey, 'c');
  c.playQueueItem(c.state.queueIndex); await settle(); // the playing row itself still pauses
  assert.equal(c.state.isPlaying, false);
});

test('heard seconds count what sounded, not where the needle ended up', async t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs, 0); await settle();
  assert.equal(c.event('test-event').heardSeconds, 0);
  c.audio.duration = 600;
  const until = (to, step = 0.25) => { while (c.audio.currentTime < to) { c.audio.currentTime += step; c.audio.emit('timeupdate'); } };
  until(1);
  c.seek((599 / 600) * 100);
  assert.equal(c.state.playbackEvent.heardSeconds, 1);
  until(600);
  const skipped = c.event('playback-complete');
  assert.deepEqual([Math.round(skipped.positionSeconds), skipped.heardSeconds], [600, 2]);

  c.select(1, { autoplay: true }); await settle();
  assert.equal(c.event('test-event').heardSeconds, 0, 'the next song starts at nothing');
  c.audio.duration = 600;
  until(600);
  assert.equal(c.event('playback-complete').heardSeconds, 600);

  c.select(2, { autoplay: true }); await settle();
  c.audio.targetMotorRate = 1.25;
  until(50);
  assert.equal(c.event('playback-pause').heardSeconds, 40, 'a faster record takes less time');
});

test('picking another song keeps what was heard of the one before, once', async t => {
  const picks = {
    'from the library': c => c.setQueueAndPlay([songs[1], songs[2]], 0, { sourceType: 'playlist', sourceId: 'other' }),
    'from Up Next': c => c.playQueueItem(1, songs[1]),
    'taken out of the queue': c => c.removeFromQueue(0),
    next: c => c.playNext({ reason: 'user-next' }),
    'after it ended': c => { c.event('playback-complete'); c.playQueueItem(1, songs[1]); },
    'after stop': c => { c.stop(); c.setQueueAndPlay([songs[1]], 0); },
  };
  for (const [name, pick] of Object.entries(picks)) {
    let now = 1000;
    const { c } = fixture(t, { now: () => (now += 10) });
    c.setQueueAndPlay(songs, 0, { sourceType: 'playlist', sourceId: 'first' }); await settle();
    c.audio.duration = 600;
    c.seek((595 / 600) * 100);
    while (c.audio.currentTime < 599) { c.audio.currentTime += 0.25; c.audio.emit('timeupdate'); }
    pick(c); await settle();
    const ends = c.state.playbackEventQueue.filter(event => event.songKey === songs[0].songKey && ['playback-stop', 'playback-complete', 'user-skip'].includes(event.eventType));
    assert.deepEqual(ends.map(event => [event.heardSeconds, event.sourceId]), [[4, 'first']], name);
    const { totalSeconds } = computeListenedSeconds(c.state.playbackEventQueue);
    assert.equal(totalSeconds, 4, name);
  }
  // A song that never sounded says nothing.
  const { c } = fixture(t);
  c.setQueueAndPlay(songs, 0);
  c.playQueueItem(1, songs[1]);
  assert.equal(c.state.playbackEventQueue.filter(event => event.eventType === 'playback-stop').length, 0);
});

test('a song taken out of the queue is the one that was seen, also when the queue has moved', t => {
  const { c } = fixture(t);
  c.setQueueAndPlay(songs, 0);
  assert.equal(c.removeFromQueue(2, songs[2]), true);
  assert.equal(c.removeFromQueue(2, songs[1]), true); // seen at 2 before, now at 1
  assert.deepEqual(c.state.queue.map(song => song.songKey), ['a', 'd']);
  assert.equal(c.removeFromQueue(1, songs[2]), false, 'already gone');
  assert.deepEqual(c.state.queue.map(song => song.songKey), ['a', 'd']);
});
