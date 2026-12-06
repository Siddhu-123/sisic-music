import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackController } from './PlaybackController.js';

const songs = ['a', 'b'].map(songKey => ({ songKey, driveFileId: songKey }));
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
class Deck {
  constructor() {
    this.listeners = new Map(); this.duration = 0; this.currentTime = 0; this.paused = true;
    this.src = ''; this.element = { readyState: 4, seeking: false, buffered: { length: 0 } };
    this.currentGains = [0, 0, 0, 0, 0]; this.targetMotorRate = 1;
  }
  addEventListener(type, fn) { const list = this.listeners.get(type) || []; list.push(fn); this.listeners.set(type, list); }
  emit(type) { for (const fn of this.listeners.get(type) || []) fn({ type }); }
  async loadUrl(url) { this.src = url; this.duration = 100; this.currentTime = 0; this.emit('durationchange'); }
  async play() { if (this.gate) await this.gate; this.paused = false; this.emit('play'); }
  pause() { this.paused = true; this.emit('pause'); }
  clear() { this.pause(); this.src = ''; this.currentTime = 0; }
  seek(time) { this.currentTime = time; this.emit('timeupdate'); }
  setHandoffMuted(value) { this.handoffMuted = value; }
  setVolume() {} setRpm() {} setPitchModifier() {} applyPreset() {} setBandGain() {}
  setFade() {} setBassCut() {} setSweep() {} setEcho() {} setDuck() {}
  handleVisibilityChange() {} dispose() { this.clear(); }
}
function fixture(t) {
  const decks = [];
  const c = new PlaybackController({ resolveUrl: async song => song.driveFileId, createAudio: () => { const deck = new Deck(); decks.push(deck); return deck; }, storage: { getItem() {}, setItem() {} } });
  c.activate(); c.configurePlayback({ enabled: true });
  t.after(() => c.dispose());
  return { c, decks };
}
async function stage(c) {
  c.setQueueAndPlay(songs); await settle();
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

test('rejected standby pre-roll leaves the primary playing and retains the preloaded deck', async t => {
  const { c } = fixture(t); c.setQueueAndPlay(songs); await settle();
  const outgoing = c.audio, incoming = c.standby;
  incoming.gate = Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  outgoing.currentTime = 99.9; outgoing.emit('timeupdate'); await settle();
  assert.equal(c.gapless, null); assert.equal(outgoing.paused, false);
  assert.equal(incoming.paused, true); assert.equal(incoming.handoffMuted, false);
  assert.equal(c.standby, incoming); assert.equal(c.state.currentSongKey, 'a');
});
