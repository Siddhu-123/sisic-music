import assert from 'node:assert/strict';
import test from 'node:test';
import {
  exponentialInertiaVelocity,
  playbackRateFromAngularVelocity,
  vinylBrakeRateAtTime,
} from './VinylAudioEngine.js';

test('varispeed uses signed angular velocity relative to platter speed', () => {
  const nominal = (45 * 2 * Math.PI) / 60;
  assert.equal(playbackRateFromAngularVelocity(nominal, nominal), 1);
  assert.equal(playbackRateFromAngularVelocity(-nominal, nominal), -1);
  assert.equal(playbackRateFromAngularVelocity(nominal * 0.5, nominal, 1.08), 0.54);
  assert.equal(playbackRateFromAngularVelocity(nominal * 20, nominal), 8);
});

test('release inertia exponentially settles at motor speed', () => {
  const initial = -3.4;
  const target = 1;
  assert.ok(Math.abs(exponentialInertiaVelocity(initial, target, 0) - initial) < 1e-9);
  assert.ok(Math.abs(exponentialInertiaVelocity(initial, target, 190) - target) < Math.abs(initial - target));
  assert.ok(Math.abs(exponentialInertiaVelocity(initial, target, 2000) - target) < 0.001);
});

test('physical brake exponentially brings the record to rest', () => {
  assert.equal(vinylBrakeRateAtTime(1, 0), 1);
  assert.ok(vinylBrakeRateAtTime(1, 160) < 0.4);
  assert.ok(vinylBrakeRateAtTime(1, 640) < 0.02);
});

import { VinylAudioEngine } from './VinylAudioEngine.js';

class NativeAudio extends EventTarget {
  constructor() { super(); this.readyState = 0; this.currentTime = 0; this.duration = 100; this.src = ''; this.paused = true; this.playbackRate = 1; }
  load() { this.readyState = 0; }
  removeAttribute() { this.src = ''; }
  getAttribute() { return this.src; }
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  async play() { if (this.gate) await this.gate; this.paused = false; this.dispatchEvent(new Event('play')); }
  ready() { this.readyState = 4; this.dispatchEvent(new Event('loadedmetadata')); }
}
function nativeFixture(t) {
  const previous = globalThis.Audio;
  globalThis.Audio = NativeAudio;
  const engine = new VinylAudioEngine();
  t.after(() => { engine.dispose(); globalThis.Audio = previous; });
  return engine;
}

test('replaced native loads reject immediately and remove readiness listeners', async t => {
  const engine = nativeFixture(t);
  const first = engine.loadUrl('a');
  const rejected = assert.rejects(first, { name: 'AbortError' });
  const second = engine.loadUrl('b'); engine.element.ready(); await second; await rejected;
  assert.equal(engine.src, 'b'); assert.equal(engine.pendingLoadCancel, null);
});

test('clear cancels an unresolved native load without waiting for its timeout', async t => {
  const engine = nativeFixture(t); const loading = engine.loadUrl('a');
  const rejected = assert.rejects(loading, { name: 'AbortError' }); engine.clear(); await rejected;
  assert.equal(engine.src, ''); assert.equal(engine.pendingLoadCancel, null);
});

test('seek before metadata is retained and applied when metadata arrives', async t => {
  const engine = nativeFixture(t); const loading = engine.loadUrl('a'); engine.seek(42); engine.element.ready(); await loading;
  assert.equal(engine.currentTime, 42); assert.equal(engine.pendingSeek, null);
});

test('late native play promise cannot restart playback after pause', async t => {
  const engine = nativeFixture(t); const loading = engine.loadUrl('a'); engine.element.ready(); await loading;
  let release; engine.element.gate = new Promise(resolve => { release = resolve; });
  const playing = engine.play(); const rejected = assert.rejects(playing, { name: 'AbortError' });
  engine.pause(); release(); await rejected;
  assert.equal(engine.isPlaying, false); assert.equal(engine.element.paused, true);
});

test('autoplay load asks for native playback before metadata arrives', async t => {
  const engine = nativeFixture(t); const loading = engine.loadUrl('a', { autoplay: true });
  assert.equal(engine.element.paused, false);
  engine.element.ready(); await loading;
  assert.equal(engine.isPlaying, true);
});

test('autoplay load reports a denied start at once', async t => {
  const engine = nativeFixture(t);
  engine.element.play = async () => { throw Object.assign(new Error('gesture required'), { name: 'NotAllowedError' }); };
  await assert.rejects(engine.loadUrl('a', { autoplay: true }), { name: 'NotAllowedError' });
});

test('pausing during an autoplay load leaves the song loaded and paused', async t => {
  const engine = nativeFixture(t);
  let release; engine.element.gate = new Promise(resolve => { release = resolve; });
  const loading = engine.loadUrl('a', { autoplay: true });
  engine.pause(); release(); engine.element.ready(); await loading;
  assert.equal(engine.src, 'a'); assert.equal(engine.isPlaying, false); assert.equal(engine.element.paused, true);
});

test('ordinary playback stays native and pause completes immediately while backgrounded', async t => {
  const engine = nativeFixture(t); const loading = engine.loadUrl('a'); engine.element.ready(); await loading;
  await engine.play(); assert.equal(engine.graph.audioContext, null);
  engine.pause(); engine.handleVisibilityChange(true);
  assert.equal(engine.element.paused, true); assert.equal(engine.timeUpdateTimer, null);
});

test('play proceeds immediately without blocking on a suspended or interrupted AudioContext', async t => {
  const engine = nativeFixture(t); const loading = engine.loadUrl('a'); engine.element.ready(); await loading;
  let resumeCalls = 0;
  engine.graph.audioContext = {
    state: 'interrupted',
    resume: () => { resumeCalls += 1; return new Promise(() => {}); },
  };
  engine.graph.isAttachedTo = () => true; // the equalizer is on, so the song sounds through the context
  await engine.play();
  assert.equal(resumeCalls, 1);
  assert.equal(engine.isPlaying, true);
  assert.equal(engine.element.paused, false);

  engine.handleVisibilityChange(false);
  assert.equal(resumeCalls, 2);
});

test('zero band gain keeps native playback without building an AudioContext', t => {
  const engine = nativeFixture(t);
  engine.setBandGain(0, 0);
  assert.equal(engine.graph.audioContext, null);
});

test('handoff mute preserves volume changes and existing mute on native output', t => {
  const engine = nativeFixture(t);
  engine.setVolume(0.6);
  engine.setHandoffMuted(true);
  assert.equal(engine.element.muted, true);
  engine.setVolume(0.3);
  assert.equal(engine.element.muted, true);
  engine.setHandoffMuted(false);
  assert.equal(engine.element.muted, false);
  assert.equal(engine.element.volume, 0.3);
  engine.setVolume(0);
  engine.setHandoffMuted(true);
  engine.setHandoffMuted(false);
  assert.equal(engine.element.muted, true);
});

test('handoff mute gates attached graph and restores its latest volume', t => {
  const engine = nativeFixture(t);
  const volumes = [];
  engine.graph.isAttachedTo = () => true;
  engine.graph.setVolume = value => volumes.push(value);
  engine.setVolume(0.7);
  engine.setHandoffMuted(true);
  engine.setVolume(0.4);
  engine.setHandoffMuted(false);
  assert.deepEqual(volumes, [0.7, 0, 0, 0.4]);
  assert.equal(engine.element.volume, 1);
  assert.equal(engine.element.muted, false);
});

test('clear resets handoffMuted and dispose removes native listeners and releases element', async t => {
  const engine = nativeFixture(t);
  const el = engine.element;
  const loading = engine.loadUrl('a');
  engine.element.ready();
  await loading;
  engine.setVolume(0.8);
  engine.setHandoffMuted(true);
  assert.equal(el.muted, true);
  engine.clear();
  assert.equal(engine.handoffMuted, false);
  assert.equal(el.muted, false);
  assert.equal(el.volume, 0.8);

  let emittedAfterDispose = 0;
  engine.addEventListener('timeupdate', () => { emittedAfterDispose += 1; });
  engine.dispose();
  assert.equal(engine.element, null);
  el.dispatchEvent(new Event('timeupdate'));
  assert.equal(emittedAfterDispose, 0);
});

test('late resolving native play after pause immediately pauses native element and aborts', async t => {
  const engine = nativeFixture(t);
  const loading = engine.loadUrl('a'); engine.element.ready(); await loading;
  let resolvePlay;
  engine.element.play = () => new Promise(resolve => { resolvePlay = resolve; });
  const playing = engine.play();
  const rejected = assert.rejects(playing, { name: 'AbortError' });
  engine.pause({ immediate: true });
  engine.element.paused = false;
  resolvePlay();
  await rejected;
  assert.equal(engine.element.paused, true);
  assert.equal(engine.isPlaying, false);
});

test('the pause a song reports at its very end is not passed on, only the end', async t => {
  const engine = nativeFixture(t), told = [];
  for (const type of ['pause', 'ended']) engine.addEventListener(type, () => told.push(type));
  const loading = engine.loadUrl('a'); engine.element.ready(); await loading; await engine.play();
  engine.element.ended = true; engine.element.pause();
  engine.element.dispatchEvent(new Event('ended'));
  assert.deepEqual(told, ['ended']);
});
