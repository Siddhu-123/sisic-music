import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackController } from './PlaybackController.js';

const songs = ['a', 'b', 'c', 'd'].map(songKey => ({ songKey, track: songKey, driveFileId: songKey }));
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
class Deck {
  constructor() {
    this.listeners = new Map(); this.duration = 0; this.currentTime = 0; this.paused = true;
    this.src = ''; this.element = { readyState: 4, seeking: false, buffered: { length: 0 } };
    this.currentGains = [0, 0, 0, 0, 0]; this.targetMotorRate = 1; this.error = null;
    this.handoffMuted = false; this.disposed = false; this.contextCalls = 0;
  }
  addEventListener(type, fn) { const list = this.listeners.get(type) || []; list.push(fn); this.listeners.set(type, list); }
  emit(type, detail = {}) { for (const fn of this.listeners.get(type) || []) fn({ type, ...detail }); }
  async loadUrl(url) { this.error = null; this.src = url; this.duration = 100; this.currentTime = 0; this.emit('durationchange'); }
  getAttribute() { return this.src; }
  async play() { if (this.gate) await this.gate; this.paused = false; this.emit('play'); }
  pause() { this.paused = true; this.emit('pause'); }
  clear() { this.pause(); this.src = ''; this.currentTime = 0; this.error = null; this.handoffMuted = false; }
  seek(time) { this.currentTime = time; this.emit('timeupdate'); }
  setHandoffMuted(value) { this.handoffMuted = value; }
  ensureContext() { this.contextCalls += 1; return {}; }
  setVolume() {} setRpm() {} setPitchModifier() {} applyPreset() {} setBandGain() {}
  setFade() {} setBassCut() {} setSweep() {} setEcho() {} setDuck() {}
  handleVisibilityChange() {} dispose() { this.disposed = true; this.clear(); }
}
function fixture(t, options = {}) {
  const decks = [];
  const c = new PlaybackController({
    resolveUrl: async song => song.driveFileId,
    createAudio: () => { const deck = new Deck(); decks.push(deck); return deck; },
    storage: { getItem() {}, setItem() {} },
    ...options,
  });
  c.activate(); c.configurePlayback({ enabled: true, onRealListen: options.onRealListen });
  t.after(() => c.dispose());
  return { c, decks };
}
async function stage(c, queue = songs.slice(0, 2)) {
  c.setQueueAndPlay(queue); await settle();
  const outgoing = c.audio, incoming = c.standby;
  outgoing.currentTime = 99.9; outgoing.emit('timeupdate'); await settle();
  assert.equal(incoming.handoffMuted, true);
  return { outgoing, incoming };
}

test('pause and seek cancel the silent pre-roll and restore the standby deck', async t => {
  for (const action of ['pause', 'seek']) {
    const { c } = fixture(t); const { incoming } = await stage(c);
    if (action === 'pause') c.pause(); else c.seek(20);
    assert.equal(c.gapless, null);
    assert.equal(incoming.paused, true);
    assert.equal(incoming.handoffMuted, false);
    assert.equal(incoming.currentTime, 0);
    assert.equal(c.state.currentSongKey, 'a');
  }
});

test('locking the screen cancels pre-roll and reuses existing primary deck at end', async t => {
  const previous = globalThis.document;
  globalThis.document = { hidden: false };
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  const { c, decks } = fixture(t); const { outgoing, incoming } = await stage(c);
  globalThis.document.hidden = true; c.visibilityChanged(true);
  assert.equal(c.gapless, null); assert.equal(incoming.paused, true);
  const count = decks.length;
  outgoing.currentTime = 100; outgoing.paused = true; outgoing.emit('ended'); await settle();
  assert.equal(c.audio, outgoing); assert.equal(c.state.currentSongKey, 'b');
  assert.equal(decks.length, count);
});

function onPhone(t, { iphone = true } = {}) {
  const previousDocument = globalThis.document, previousNavigator = globalThis.navigator;
  globalThis.document = { hidden: false };
  const userAgent = iphone ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' : 'Mozilla/5.0 (Macintosh)';
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
    Object.defineProperty(globalThis, 'navigator', { value: previousNavigator, configurable: true });
  });
  return c => hidden => { globalThis.document.hidden = hidden; c.visibilityChanged(hidden); };
}

test('on a locked iPhone only the playing element holds a song, and the next one still starts at once', async t => {
  const lockable = onPhone(t);
  const { c, decks } = fixture(t); const setHidden = lockable(c);
  c.setQueueAndPlay(songs.slice(0, 3)); await settle();
  const playing = c.audio, waiting = c.standby;
  const loaded = () => decks.filter(deck => deck.src).map(deck => deck.src);
  assert.deepEqual(loaded(), ['a', 'b']);
  setHidden(true);
  assert.deepEqual(loaded(), ['a'], 'iOS shows the waiting element on the lock screen if it has a source');
  assert.equal(c.nextSource.url, 'b');
  playing.currentTime = 100; playing.paused = true; playing.emit('ended');
  assert.equal(playing.src, 'b', 'switches in the same tick, without a new lookup'); await settle();
  assert.equal(c.audio, playing); assert.equal(playing.paused, false);
  assert.deepEqual(loaded(), ['b']);
  assert.equal(c.nextSource.url, 'c');
  setHidden(false); await settle();
  assert.equal(c.standby, waiting, 'the element a tap has unlocked is kept');
  assert.deepEqual(loaded().sort(), ['b', 'c']);
});

test('locking the iPhone while the next link is still being looked up keeps the waiting element empty', async t => {
  const lockable = onPhone(t);
  let release;
  const { c } = fixture(t, { resolveUrl: song => song.songKey === 'b' ? new Promise(resolve => { release = () => resolve('b'); }) : Promise.resolve(song.driveFileId) });
  const setHidden = lockable(c);
  c.setQueueAndPlay(songs.slice(0, 2)); await settle();
  setHidden(true); release(); await settle();
  assert.equal(c.standby.src, '');
  assert.equal(c.nextSource.url, 'b');
  setHidden(false); release(); await settle();
  assert.equal(c.standby.src, 'b');
});

test('hiding the page elsewhere than on an iPhone keeps the next song loaded', async t => {
  const lockable = onPhone(t, { iphone: false });
  const { c } = fixture(t); const setHidden = lockable(c);
  c.setQueueAndPlay(songs.slice(0, 2)); await settle();
  setHidden(true);
  assert.equal(c.standby.src, 'b');
});

test('rejected standby pre-roll leaves the primary playing and retains the preloaded deck', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs); await settle();
  const outgoing = c.audio, incoming = c.standby;
  incoming.gate = Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  outgoing.currentTime = 99.9; outgoing.emit('timeupdate'); await settle();
  assert.equal(c.gapless, null); assert.equal(outgoing.paused, false);
  assert.equal(incoming.paused, true); assert.equal(incoming.handoffMuted, false);
  assert.equal(c.standby, incoming); assert.equal(c.state.currentSongKey, 'a');
});

test('pause and resume during pending pre-roll re-arms cleanly without double playback-complete', async t => {
  const { c } = fixture(t);
  const { outgoing, incoming } = await stage(c);
  c.pause();
  assert.equal(c.gapless, null); assert.equal(incoming.paused, true); assert.equal(incoming.handoffMuted, false);
  await c.play();
  assert.equal(outgoing.paused, false);
  outgoing.currentTime = 99.92; outgoing.emit('timeupdate'); await settle();
  assert.ok(c.gapless); assert.equal(incoming.handoffMuted, true);
  outgoing.currentTime = 100; outgoing.paused = true; outgoing.emit('ended'); await settle();
  assert.equal(c.state.currentSongKey, 'b');
  assert.equal(c.state.playbackEventQueue.filter(e => e.eventType === 'playback-complete').length, 1);
});

test('native pause event during pending pre-roll cancels standby immediately', async t => {
  const { c } = fixture(t); const { outgoing, incoming } = await stage(c);
  outgoing.paused = true; outgoing.emit('pause');
  assert.equal(c.gapless, null);
  assert.equal(incoming.paused, true);
  assert.equal(incoming.handoffMuted, false);
});

test('queue edits, removals, shuffle and repeat changes while pending cancel stale pre-roll', async t => {
  {
    const { c } = fixture(t); const { incoming } = await stage(c, songs.slice(0, 3));
    c.removeFromQueue(1); await settle();
    assert.equal(c.gapless, null); assert.equal(incoming.paused, true); assert.equal(c.preloaded.songKey, 'c');
  }
  {
    const { c } = fixture(t); const { incoming } = await stage(c, songs.slice(0, 3));
    c.removeFromQueue(0); await settle();
    assert.equal(c.gapless, null); assert.equal(c.state.currentSongKey, 'b'); assert.equal(incoming.handoffMuted, false);
  }
  {
    const { c } = fixture(t); const { incoming } = await stage(c, songs.slice(0, 3));
    c.enqueueNext(songs[2]); await settle();
    assert.equal(c.gapless, null); assert.equal(incoming.paused, true); assert.equal(c.preloaded.songKey, 'c');
  }
  {
    const { c } = fixture(t); const { outgoing } = await stage(c, songs.slice(0, 3));
    c.enqueueNext(songs[1]); // same pending song, now user-picked
    assert.ok(c.gapless);
    outgoing.currentTime = 100; outgoing.paused = true; outgoing.emit('ended'); await settle();
    assert.equal(c.state.currentSongKey, 'b');
    assert.equal(c.state.currentSong._pickedBy, 'user');
  }
  {
    const { c } = fixture(t); const { incoming } = await stage(c, songs.slice(0, 3));
    c.toggleRepeat(); await settle(); // off -> one
    assert.equal(c.gapless, null); assert.equal(incoming.paused, true); assert.equal(c.preloaded.songKey, 'a');
  }
});

test('track and time sleep timers, DJ plan, and crossfade > 0 cancel pending gapless', async t => {
  {
    const { c } = fixture(t); const { outgoing, incoming } = await stage(c);
    c.setSleepTimer('track');
    assert.equal(c.gapless, null); assert.equal(incoming.paused, true);
    outgoing.currentTime = 100; outgoing.paused = true; outgoing.emit('ended'); await settle();
    assert.equal(c.state.currentSongKey, 'a'); assert.equal(c.state.isPlaying, false);
  }
  {
    let now = 1000;
    const { c } = fixture(t, { now: () => now });
    const { outgoing } = await stage(c);
    c.setSleepTimer(1);
    now += 61000;
    outgoing.currentTime = 100; outgoing.paused = true; outgoing.emit('ended'); await settle();
    assert.equal(c.state.currentSongKey, 'a'); assert.equal(c.state.isPlaying, false);
  }
  {
    const { c } = fixture(t); const { incoming } = await stage(c, songs.slice(0, 3));
    c.setDjModeEnabled(true);
    assert.equal(c.planDjTransition({ sourceSongKey: 'a', candidate: songs[2], transitionAtSeconds: 99.95, crossfadeSeconds: 0.05 }), true);
    assert.equal(c.gapless, null); assert.equal(incoming.paused, true);
  }
  {
    const { c } = fixture(t); const { incoming } = await stage(c);
    c.setCrossfade(4);
    assert.equal(c.gapless, null); assert.equal(incoming.paused, true);
  }
});

test('stream error on standby deck cancels pre-roll without disrupting current playback and reloads cleanly at end', async t => {
  let resolveCalls = 0;
  const { c } = fixture(t, {
    resolveUrl: async song => { resolveCalls += 1; return song.driveFileId; },
  });
  const { outgoing, incoming } = await stage(c);
  const callsBeforeError = resolveCalls;
  incoming.error = { code: 2, message: 'network drop' };
  incoming.emit('error', { message: 'network drop' });
  assert.equal(c.gapless, null);
  assert.equal(c.preloaded, null);
  assert.equal(outgoing.paused, false);
  assert.equal(c.state.currentSongKey, 'a');
  outgoing.currentTime = 100; outgoing.paused = true; outgoing.emit('ended'); await settle();
  assert.equal(c.state.currentSongKey, 'b');
  assert.equal(c.state.isPlaying, true);
  assert.ok(resolveCalls > callsBeforeError);
});

test('seek near end does not shrink timeupdateInterval and arms gapless after seeked', async t => {
  let now = 1000;
  const { c } = fixture(t, { now: () => now });
  c.setQueueAndPlay(songs.slice(0, 2)); await settle();
  const outgoing = c.audio;
  outgoing.currentTime = 50; outgoing.emit('timeupdate');
  now += 250; outgoing.currentTime = 50.25; outgoing.emit('timeupdate');
  assert.equal(c.timeupdateInterval, 0.25);
  now += 2;
  c.seek(90);
  assert.equal(c.timeupdateInterval, 0.25);

  outgoing.element.seeking = true;
  outgoing.currentTime = 99.8;
  outgoing.emit('seeking');
  outgoing.emit('timeupdate');
  assert.equal(c.gapless, null);
  outgoing.element.seeking = false;
  outgoing.emit('seeked');
  assert.ok(c.gapless);
  assert.equal(c.standby.handoffMuted, true);
});

test('iOS foreground with crossfade > 0 avoids Web Audio crossfade and does not cut the track early', async t => {
  const prevNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }, configurable: true });
  t.after(() => Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true }));
  const { c } = fixture(t);
  c.setCrossfade(6);
  c.setQueueAndPlay(songs.slice(0, 2)); await settle();
  const outgoing = c.audio, incoming = c.standby;
  outgoing.currentTime = 95; outgoing.emit('timeupdate'); await settle();
  assert.equal(c.state.currentSongKey, 'a', 'track must not cut off 5s early on iOS');
  assert.equal(c.transitioning, false);
  assert.equal(incoming.contextCalls, 0);
  outgoing.currentTime = 99.9; outgoing.emit('timeupdate'); await settle();
  assert.ok(c.gapless);
  assert.equal(incoming.handoffMuted, true);
  assert.equal(incoming.contextCalls, 0);
});

test('standby element is disposed and released on last song, stop, clearQueue and disable', async t => {
  {
    const { c } = fixture(t);
    c.setQueueAndPlay(songs.slice(0, 2)); await settle();
    const firstStandby = c.standby;
    assert.ok(firstStandby);
    const outgoing = c.audio;
    outgoing.currentTime = 99.9; outgoing.emit('timeupdate'); await settle();
    outgoing.currentTime = 100; outgoing.paused = true; outgoing.emit('ended'); await settle();
    assert.equal(c.state.currentSongKey, 'b');
    assert.equal(c.standby, null);
    assert.equal(outgoing.disposed, true);
  }
  {
    const { c } = fixture(t);
    c.setQueueAndPlay(songs.slice(0, 2)); await settle();
    const standby = c.standby;
    c.stop();
    assert.equal(standby.disposed, true);
    assert.equal(c.standby, null);
  }
  {
    const { c } = fixture(t);
    const { incoming } = await stage(c);
    c.clearQueue();
    assert.equal(c.gapless, null);
    assert.equal(incoming.disposed, true);
    assert.equal(c.standby, null);
    assert.equal(c.state.queue.length, 0);
  }
  {
    const { c } = fixture(t);
    c.setQueueAndPlay(songs.slice(0, 2)); await settle();
    const standby = c.standby;
    c.configurePlayback({ enabled: false });
    assert.equal(standby.disposed, true);
    assert.equal(c.standby, null);
  }
});
