import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackController } from './PlaybackController.js';

// Millisecond-resolution clock and decoder: play() takes 30 ms to produce audio,
// and timeupdate is delivered every 50 ms. No real audio device or timers are used.
class Clock {
  constructor() { this.now = 0; this.id = 0; this.timers = new Map(); this.decks = []; this.samples = []; this.ends = []; }
  setTimeout = (fn, delay = 0) => { const id = ++this.id; this.timers.set(id, { at: this.now + Math.max(1, delay), fn }); return id; };
  clearTimeout = id => this.timers.delete(id);
  async tick(ms) {
    for (let i = 0; i < ms; i++) {
      this.now++;
      for (const [id, timer] of [...this.timers]) if (timer.at <= this.now) { this.timers.delete(id); timer.fn(); }
      await settle();
      for (const deck of this.decks) {
        if (deck.paused || !deck.src) continue;
        if (!deck.handoffMuted && deck.fadeAt(this.now) > 0 && deck.volume > 0) this.samples.push({ time: this.now, src: deck.src, deck, play: deck.plays, position: deck.currentTime });
        deck.currentTime = Math.min(deck.duration, deck.currentTime + 0.001);
        if (deck.currentTime >= deck.duration - 1e-9) {
          deck.currentTime = deck.duration; deck.paused = true; this.ends.push({ time: this.now + 1, src: deck.src, play: deck.plays }); deck.emit('ended');
        } else if (this.now % 50 === 0) deck.emit('timeupdate');
      }
      await settle();
    }
  }
}
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
class Deck {
  constructor(clock) {
    this.clock = clock; clock.decks.push(this); this.listeners = new Map(); this.src = ''; this.duration = 0; this.currentTime = 0; this.paused = true; this.volume = 1; this.plays = 0; this.targetMotorRate = 1; this.pitchModifier = 1; this.rpm = 45;
    this.fade = { from: 1, to: 1, start: 0, end: 0 };
    this.element = { readyState: 4, seeking: false, buffered: { length: 0 } };
  }
  addEventListener(type, cb) { const list = this.listeners.get(type) || []; list.push(cb); this.listeners.set(type, list); }
  emit(type) { for (const cb of this.listeners.get(type) || []) cb({ type }); }
  async loadUrl(url) { this.src = url; this.currentTime = 0; this.duration = 2; this.emit('durationchange'); }
  getAttribute() { return this.src; }
  async play() { await new Promise(resolve => this.clock.setTimeout(resolve, 30)); this.paused = false; this.plays++; this.emit('play'); }
  pause() { this.paused = true; this.emit('pause'); }
  clear() { this.src = ''; this.currentTime = 0; this.duration = 0; this.paused = true; }
  seek(time) { this.currentTime = time; this.emit('timeupdate'); }
  setVolume(value) { this.volume = value; }
  setHandoffMuted(value) { this.handoffMuted = value; }
  setRpm(value) { this.rpm = value; }
  setPitchModifier(value) { this.pitchModifier = value; this.targetMotorRate = value; }
  fadeAt(time) { const f = this.fade; return f.end <= f.start || time >= f.end ? f.to : f.from + (f.to - f.from) * Math.max(0, time - f.start) / (f.end - f.start); }
  setFade(value, seconds = 0) { this.fade = { from: this.fadeAt(this.clock.now), to: value, start: this.clock.now, end: this.clock.now + seconds * 1000 }; return true; }
  ensureContext() { return {}; }
  applyPreset() {} setBandGain() {} setBassCut() {} setDuck() {} setSweep() {} setEcho() {} handleVisibilityChange() {}
  dispose() { this.clear(); }
}

async function measure({ crossfade = 0, repeat = false, repeatAll = false, last = false, dj = false } = {}) {
  const clock = new Clock();
  const original = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.setTimeout = clock.setTimeout; globalThis.clearTimeout = clock.clearTimeout;
  const songs = ['a', 'b'].map(songKey => ({ songKey, track: songKey, driveFileId: songKey }));
  const c = new PlaybackController({ resolveUrl: async song => song.driveFileId, createAudio: () => new Deck(clock), storage: { getItem() {}, setItem() {} }, now: () => clock.now, sleep: async () => {} });
  try {
    c.activate(); c.configurePlayback({ enabled: true });
    if (crossfade) c.setCrossfade(crossfade);
    if (repeat || repeatAll) c.toggleRepeat();
    if (repeatAll) c.toggleRepeat();
    c.setQueueAndPlay(last || repeat || repeatAll ? [songs[0]] : songs); await settle(); await clock.tick(30);
    assert.equal(c.audio.src, 'a'); assert.equal(c.audio.paused, false);
    if (dj) c.setDjModeEnabled(true);
    if (dj) assert.equal(c.planDjTransition({ sourceSongKey: 'a', candidate: songs[1], transitionAtSeconds: 1, crossfadeSeconds: 0.5 }), true);
    await settle();
    await clock.tick(2400);
    const aEnd = clock.ends.find(end => end.src === 'a')?.time ?? 2030;
    const first = clock.samples.find(sample => repeat || repeatAll ? sample.src === 'a' && (sample.deck !== clock.decks[0] || sample.play > 1) : sample.src === 'b');
    return { gapMs: first ? Math.max(0, first.time - aEnd) : null, firstMs: first?.time ?? null, firstPosition: first?.position ?? null, aEnd, controller: c, decks: clock.decks };
  } finally { c.dispose(); globalThis.setTimeout = original.setTimeout; globalThis.clearTimeout = original.clearTimeout; }
}

test('measures silence at zero fade, crossfade, DJ, repeat-one and queue end', async t => {
  for (const [name, options] of [
    ['zero fade', {}], ['crossfade', { crossfade: 0.5 }], ['DJ', { dj: true }],
    ['repeat one', { repeat: true }], ['last song', { last: true }],
  ]) {
    const result = await measure(options);
    t.diagnostic(`${name}: ${result.gapMs === null ? 'no next sample' : `${result.gapMs} ms`}`);
    if (options.last) assert.equal(result.gapMs, null);
    else {
      assert.notEqual(result.gapMs, null, `${name} should produce a next sample`);
      assert.equal(result.gapMs, 0, `${name} must have no silence`);
      if (!options.crossfade && !options.dj) {
        assert.equal(result.firstMs, result.aEnd, 'next track starts at the end boundary');
        assert.ok(result.firstPosition < 0.002, 'next track starts at its first sample');
      }
    }
  }
});

test('single-track repeat-all with crossfade restarts without getting stuck transitioning', async () => {
  const result = await measure({ repeatAll: true, crossfade: 0.5 });
  assert.notEqual(result.gapMs, null);
  assert.equal(result.controller.transitioning, false);
});
