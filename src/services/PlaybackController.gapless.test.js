import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackController } from './PlaybackController.js';

// Millisecond-resolution clock and decoder: play() takes 30 ms to produce audio,
// and timeupdate is delivered every 50 ms. No real audio device or timers are used.
class Clock {
  constructor() { this.now = 0; this.id = 0; this.timers = new Map(); this.decks = []; this.samples = []; this.ends = []; }
  setTimeout = (fn, delay = 0) => { const id = ++this.id; this.timers.set(id, { at: this.now + Math.max(1, delay), fn }); return id; };
  clearTimeout = id => this.timers.delete(id);
  setInterval = (fn, delay) => { const id = ++this.id; this.timers.set(id, { at: this.now + delay, fn, interval: delay }); return id; };
  clearInterval = id => this.timers.delete(id);
  async tick(ms) {
    for (let i = 0; i < ms; i++) {
      this.now++;
      for (const [id, timer] of [...this.timers]) if (timer.at <= this.now) { if (timer.interval) timer.at += timer.interval; else this.timers.delete(id); timer.fn(); }
      await settle();
      const active = this.decks.filter(deck => !deck.paused && deck.src);
      for (const deck of active) {
        if (!deck.handoffMuted && deck.fadeAt(this.now) > 0 && deck.volume > 0) {
          this.samples.push({ time: this.now, src: deck.src, deck, play: deck.plays, position: deck.currentTime, seeking: deck.element.seeking });
        }
        if (!deck.element.seeking) deck.currentTime = Math.min(deck.duration, deck.currentTime + 0.001);
      }
      for (const deck of active) {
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
  constructor(clock, { seekMs = 0, immediateSeekTime = false, suppressSeeked = false } = {}) {
    this.clock = clock; clock.decks.push(this); this.listeners = new Map(); this.src = ''; this.duration = 0; this.currentTime = 0; this.paused = true; this.volume = 1; this.plays = 0; this.playToken = 0; this.seekToken = 0; this.targetMotorRate = 1; this.pitchModifier = 1; this.rpm = 45;
    this.seekMs = seekMs; this.immediateSeekTime = immediateSeekTime; this.suppressSeeked = suppressSeeked;
    this.fade = { from: 1, to: 1, start: 0, end: 0 };
    this.element = { readyState: 4, seeking: false, buffered: { length: 0 } };
  }
  addEventListener(type, cb) { const list = this.listeners.get(type) || []; list.push(cb); this.listeners.set(type, list); }
  emit(type) { for (const cb of this.listeners.get(type) || []) cb({ type }); }
  async loadUrl(url) { this.src = url; this.currentTime = 0; this.duration = 2; this.emit('durationchange'); }
  getAttribute() { return this.src; }
  async play() {
    const token = ++this.playToken;
    await new Promise(resolve => this.clock.setTimeout(resolve, 30));
    if (token !== this.playToken || !this.src) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    this.paused = false; this.plays++; this.emit('play');
  }
  pause() { this.playToken++; this.paused = true; this.emit('pause'); }
  clear() { this.playToken++; this.seekToken++; this.element.seeking = false; this.src = ''; this.currentTime = 0; this.duration = 0; this.paused = true; this.handoffMuted = false; }
  seek(time) {
    const token = ++this.seekToken;
    if (!this.seekMs) {
      this.element.seeking = false;
      this.currentTime = time;
      this.emit('timeupdate');
      return;
    }
    this.element.seeking = true;
    if (this.immediateSeekTime) this.currentTime = time;
    this.emit('seeking');
    this.clock.setTimeout(() => {
      if (token !== this.seekToken || !this.src) return;
      this.element.seeking = false;
      this.currentTime = time;
      if (!this.suppressSeeked) this.emit('seeked');
      this.emit('timeupdate');
    }, this.seekMs);
  }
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

async function measure({ crossfade = 0, repeat = false, repeatAll = false, last = false, dj = false, seekPct = null, shuffle = false, smartShuffle = false, ios = false, tickMs = 2400, seekMs = 15, immediateSeekTime = false, suppressSeeked = false } = {}) {
  const clock = new Clock();
  const original = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  const prevNav = globalThis.navigator;
  if (ios) Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }, configurable: true });
  globalThis.setTimeout = clock.setTimeout; globalThis.clearTimeout = clock.clearTimeout;
  globalThis.setInterval = clock.setInterval; globalThis.clearInterval = clock.clearInterval;
  const songs = ['a', 'b'].map(songKey => ({ songKey, track: songKey, driveFileId: songKey }));
  const listens = [];
  const c = new PlaybackController({ resolveUrl: async song => song.driveFileId, createAudio: () => new Deck(clock, { seekMs, immediateSeekTime, suppressSeeked }), storage: { getItem() {}, setItem() {} }, now: () => clock.now, sleep: async () => {} });
  try {
    c.activate(); c.configurePlayback({ enabled: true, onRealListen: (songKey, info) => listens.push({ songKey, ...info }) });
    if (crossfade) c.setCrossfade(crossfade);
    if (repeat || repeatAll) c.toggleRepeat();
    if (repeatAll) c.toggleRepeat();
    c.setQueueAndPlay(last || repeat || repeatAll ? [songs[0]] : songs); await settle(); await clock.tick(30);
    if (shuffle) c.toggleShuffle();
    if (smartShuffle) { c.toggleShuffle(); c.toggleShuffle(); }
    assert.equal(c.audio.src, 'a'); assert.equal(c.audio.paused, false);
    if (seekPct != null) { c.seek(seekPct); await settle(); }
    if (dj) c.setDjModeEnabled(true);
    if (dj) assert.equal(c.planDjTransition({ sourceSongKey: 'a', candidate: songs[1], transitionAtSeconds: 1, crossfadeSeconds: 0.5 }), true);
    await settle();
    await clock.tick(tickMs);
    const aEnd = clock.ends.find(end => end.src === 'a')?.time ?? 2030;
    const isNextSample = sample => repeat || repeatAll ? sample.src === 'a' && (sample.deck !== clock.decks[0] || sample.play > 1) : sample.src === 'b';
    const first = clock.samples.find(isNextSample);
    const earlyNextSamples = clock.samples.filter(sample => isNextSample(sample) && sample.time < aEnd);
    const seekingSamples = clock.samples.filter(sample => isNextSample(sample) && sample.seeking);
    return { gapMs: first ? Math.max(0, first.time - aEnd) : null, firstMs: first?.time ?? null, firstPosition: first?.position ?? null, aEnd, controller: c, decks: clock.decks, earlyNextSamples, seekingSamples, listens, events: c.state.playbackEventQueue };
  } finally {
    c.dispose();
    globalThis.setTimeout = original.setTimeout; globalThis.clearTimeout = original.clearTimeout;
    globalThis.setInterval = original.setInterval; globalThis.clearInterval = original.clearInterval;
    if (ios) Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true });
  }
}

test('measures silence at zero fade, crossfade, DJ, repeat-one, seek-near-end, shuffle, iOS and queue end', async t => {
  for (const [name, options] of [
    ['zero fade', {}], ['crossfade', { crossfade: 0.5 }], ['DJ', { dj: true }],
    ['repeat one', { repeat: true }], ['seek near end', { seekPct: 90 }],
    ['shuffle', { shuffle: true }], ['smart shuffle', { smartShuffle: true }],
    ['iOS crossfade fallback', { crossfade: 0.5, ios: true }], ['last song', { last: true }],
  ]) {
    const result = await measure({ ...options, seekMs: 0 });
    t.diagnostic(`${name}: ${result.gapMs === null ? 'no next sample' : `${result.gapMs} ms`}`);
    if (options.last) assert.equal(result.gapMs, null);
    else {
      assert.notEqual(result.gapMs, null, `${name} should produce a next sample`);
      assert.equal(result.gapMs, 0, `${name} must have no silence`);
      if ((!options.crossfade || options.ios) && !options.dj) {
        assert.equal(result.earlyNextSamples.length, 0, `${name} standby deck must never be audible before handoff`);
        assert.equal(result.firstMs, result.aEnd, 'next track starts at the end boundary');
        assert.ok(result.firstPosition < 0.002, 'next track starts at its first sample');
      }
    }
  }
});

test('asynchronous seek to zero keeps incoming muted until seek completes without cutting start', async () => {
  for (const options of [
    { seekMs: 15 },
    { seekMs: 15, immediateSeekTime: true },
    { seekMs: 15, suppressSeeked: true },
    { seekMs: 15, repeat: true },
  ]) {
    const result = await measure(options);
    assert.notEqual(result.gapMs, null);
    assert.equal(result.earlyNextSamples.length, 0, 'standby deck must stay muted before handoff');
    assert.equal(result.seekingSamples.length, 0, 'incoming deck must remain muted while seeking to 0');
    assert.ok(result.firstPosition < 0.002, `next track must start at its first sample, got ${result.firstPosition}`);
    assert.ok(result.gapMs <= options.seekMs, `gap (${result.gapMs} ms) should not exceed seek latency (${options.seekMs} ms)`);
  }

  const stalled = await measure({ seekMs: 500, suppressSeeked: true, tickMs: 2600 });
  assert.notEqual(stalled.gapMs, null, 'timeout fallback must unmute if seeked never arrives');
  assert.ok(stalled.gapMs >= 100 && stalled.gapMs <= 200, `expected short timeout fallback, got ${stalled.gapMs} ms`);
});

test('unmutes promptly when seek finishes without events', async () => {
  const clock = new Clock();
  const original = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  Object.assign(globalThis, { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval, clearInterval: clock.clearInterval });
  const audio = { element: { seeking: true }, currentTime: 0, muted: true, setHandoffMuted(value) { this.muted = value; } };
  const c = Object.assign(Object.create(PlaybackController.prototype), { active: true, audio, pendingGaplessUnmute: null });
  try {
    c.waitGaplessSeekUnmute(audio);
    await clock.tick(5);
    assert.equal(audio.muted, true);
    audio.element.seeking = false;
    await clock.tick(20);
    assert.equal(audio.muted, false, 'unmutes without seeked or timeupdate');
    assert.equal(clock.timers.size, 0, 'clears the polling interval and fallback');
  } finally {
    c.clearGaplessUnmute();
    Object.assign(globalThis, original);
  }
});

test('unmutes when the seek lands but playback has already moved past 0 before the poll', async () => {
  const clock = new Clock();
  const original = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  Object.assign(globalThis, { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval, clearInterval: clock.clearInterval });
  const audio = { element: { seeking: true }, currentTime: 0.4, muted: true, setHandoffMuted(value) { this.muted = value; } };
  const c = Object.assign(Object.create(PlaybackController.prototype), { active: true, audio, pendingGaplessUnmute: null });
  try {
    c.waitGaplessSeekUnmute(audio, 0.4);
    await clock.tick(5);
    assert.equal(audio.muted, true, 'still at the pre-roll position, stays muted');
    audio.element.seeking = false;
    audio.currentTime = 0.015; // seek landed, then 15 ms of playback before the next poll
    await clock.tick(12);
    assert.equal(audio.muted, false, 'unmutes within one poll, not after the 150 ms fallback');
  } finally {
    c.clearGaplessUnmute();
    Object.assign(globalThis, original);
  }
});

test('gapless handoff and repeat-one emit one playback-complete and one real listen per play', async () => {
  const zero = await measure({ tickMs: 3500 });
  const zeroCompletes = zero.events.filter(e => e.eventType === 'playback-complete' && e.songKey === 'a');
  assert.equal(zeroCompletes.length, 1);
  assert.equal(zero.listens.filter(l => l.songKey === 'a').length, 1);
  assert.equal(zero.listens.filter(l => l.songKey === 'b').length, 1);
  assert.equal(new Set(zero.listens.map(l => l.listenInstanceId)).size, zero.listens.length);

  const rep = await measure({ repeat: true, tickMs: 4500 });
  const repCompletes = rep.events.filter(e => e.eventType === 'playback-complete' && e.songKey === 'a');
  assert.equal(repCompletes.length, 2);
  const repListens = rep.listens.filter(l => l.songKey === 'a');
  assert.equal(new Set(repListens.map(l => l.listenInstanceId)).size, repListens.length);
  assert.equal(repListens.length, 2);
});

test('single-track repeat-all with crossfade restarts without getting stuck transitioning', async () => {
  const result = await measure({ repeatAll: true, crossfade: 0.5 });
  assert.notEqual(result.gapMs, null);
  assert.equal(result.controller.transitioning, false);
});
