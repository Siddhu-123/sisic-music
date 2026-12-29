// The engine, the platter voice, the song window and the audio thread's own code together, with a clock in place of the
// browser's: what a hand on the deck makes audible, and who has the sound when the page goes away.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve: (name, context, next) => name.includes('?url') ? { url: 'data:text/javascript,export default "platter"', shortCircuit: true } : next(name, context) });
const RATE = 48000, SONG_RATE = 44100, FRAME = 1024, LEAD = 2112, BLOCK = 128;
let Platter = null;
globalThis.sampleRate = RATE; globalThis.currentTime = 0;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = globalThis.nextPort || { postMessage() {} }; } };
globalThis.registerProcessor = (_, processor) => { Platter = processor; };
await import('./platter-worklet.js');
const { VinylAudioEngine } = await import('../services/VinylAudioEngine.js');
const { PlatterVoice } = await import('./PlatterVoice.js');
const { openSong } = await import('./songWindow.js');

/* ---- A song: a sawtooth, which rises when it is played forwards and falls when it is played backwards ---- */
const sawAt = sample => sample < 0 ? 0 : (((sample * 100 / SONG_RATE) % 1) - 0.5) * 0.8;
const u32 = value => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const box = (name, ...parts) => { const body = parts.flat(); return [...u32(body.length + 8), ...[...name].map(letter => letter.charCodeAt(0)), ...body]; };
/** `ftyp`, a large `mdat`, and the table of contents only after it, as a file made for downloading has it. */
function songFile(seconds, { long = false } = {}) {
  const count = Math.ceil(((seconds * SONG_RATE) + LEAD) / FRAME), size = 300, front = box('ftyp', [0, 0, 0, 0]), head = long ? 16 : 8, first = front.length + head;
  const data = new Uint8Array(count * size);
  for (let i = 0; i < count; i += 1) data.set(u32(i), i * size);
  const mdat = long ? [...u32(1), ...box('mdat').slice(4), ...u32(0), ...u32(head + data.length)] : [...u32(head + data.length), ...box('mdat').slice(4)];
  const esds = box('esds', [0, 0, 0, 0], [3, 25, 0, 0, 0, 4, 17, ...Array(13).fill(0), 5, 2, 0x12, 0x08]);
  const stbl = box('stbl', box('stsd', [...u32(0), ...u32(1)], box('mp4a', Array(28).fill(0), esds)), box('stsz', [...u32(0), ...u32(size), ...u32(count)]),
    box('stsc', [...u32(0), ...u32(1), ...u32(1), ...u32(count), ...u32(1)]), box('stco', [...u32(0), ...u32(1), ...u32(first)]));
  const moov = box('moov', box('trak', box('edts', box('elst', [...u32(0), ...u32(1), ...u32(0), ...u32(LEAD), ...u32(65536)])),
    box('mdia', box('mdhd', [...u32(0), ...u32(0), ...u32(0), ...u32(SONG_RATE), ...u32(0)]), box('hdlr', [...u32(0), ...u32(0), ...[...'soun'].map(letter => letter.charCodeAt(0))]), box('minf', stbl))));
  return new Uint8Array([...front, ...mdat, ...data, ...moov]);
}
function decode(bytes) {
  const frames = [];
  for (let at = 0; at < bytes.length;) { const view = new DataView(bytes.buffer, bytes.byteOffset + at); frames.push(view.getUint32(7)); at += ((view.getUint8(3) & 3) << 11) | (view.getUint8(4) << 3) | (view.getUint8(5) >> 5); }
  return Float32Array.from({ length: frames.length * FRAME }, (_, i) => sawAt((frames[Math.floor(i / FRAME)] * FRAME) + (i % FRAME) - LEAD));
}

/* ---- The browser ---- */
class Element extends EventTarget {
  constructor() { super(); Object.assign(this, { readyState: 4, currentTime: 0, duration: 40, src: '', paused: true, ended: false, playbackRate: 1, volume: 1, muted: false }); }
  get currentSrc() { return this.src; }
  load() {} removeAttribute() { this.src = ''; } getAttribute() { return this.src; }
  // A real one tells of it later, not within the call.
  tell(type) { queueMicrotask(() => this.dispatchEvent(new Event(type))); }
  pause() { if (!this.paused) { this.paused = true; this.tell('pause'); } }
  async play() { if (this.refuses) throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); if (this.paused) { this.paused = false; this.tell('play'); } }
}
async function deckFixture(t, { file = songFile(40) } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let now = 1000, owed = 0;
  const deck = { ranges: [], out: [], node: null, gate: null };
  const context = { state: 'running', destination: {}, audioWorklet: { addModule: async () => {} }, get currentTime() { return globalThis.currentTime; }, resume: async () => { context.state = 'running'; }, suspend: async () => { context.state = 'suspended'; }, close: async () => {}, getOutputTimestamp: () => ({ contextTime: globalThis.currentTime - 0.02, performanceTime: now }) };
  const put = {
    window: { AudioContext: function AudioContext() { return context; }, requestAnimationFrame: step => setTimeout(() => step(now), 16), cancelAnimationFrame: clearTimeout },
    document: { hidden: false }, performance: { now: () => now }, Audio: Element, location: { href: 'http://localhost/' },
    OfflineAudioContext: class { async decodeAudioData(buffer) { const sound = decode(new Uint8Array(buffer)); return { getChannelData: () => sound }; } },
    GainNode: class { constructor() { this.gain = { setTargetAtTime() {} }; } connect() {} disconnect() {} },
    AudioWorkletNode: class {
      constructor() {
        const page = { onmessage: null, postMessage: data => thread.onmessage({ data }), close() {} }, thread = { onmessage: null, postMessage: data => page.onmessage?.({ data }) };
        globalThis.nextPort = thread; this.port = page; this.processor = new Platter(); deck.node = this;
      }
      connect(to) { return to; } disconnect() {}
    },
    fetch: async (url, { headers }) => {
      const [from, to] = headers.Range.match(/\d+/g).map(Number);
      deck.ranges.push([from, to]);
      if (deck.gate) await deck.gate;
      if (deck.slow) await new Promise(resolve => { setTimeout(resolve, deck.slow); });
      return new Response(file.slice(from, to + 1), { status: 206, headers: { 'Content-Range': `bytes ${from}-${to}/${file.length}` } });
    },
  };
  const before = Object.fromEntries(Object.keys(put).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(put)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => { engine.dispose(); for (const [name, was] of Object.entries(before)) { if (was) Object.defineProperty(globalThis, name, was); else delete globalThis[name]; } });
  const engine = new VinylAudioEngine(), { element } = engine, events = [];
  for (const type of ['play', 'pause', 'ended']) engine.addEventListener(type, () => events.push(type));
  /** Lets `ms` go by, a few milliseconds of sound at a time. */
  const run = async (ms, each) => {
    for (const end = now + ms; now < end;) {
      const step = BLOCK / RATE;
      each?.(now);
      if (deck.node) { const sides = [new Float32Array(BLOCK), new Float32Array(BLOCK)]; deck.node.processor.process([], [sides]); deck.out.push(...sides[0]); }
      if (!element.paused) element.currentTime = Math.min(element.duration, element.currentTime + (step * element.playbackRate));
      globalThis.currentTime += step; now += step * 1000; owed += step * 1000;
      const whole = Math.floor(owed); owed -= whole;
      if (whole) t.mock.timers.tick(whole);
      await new Promise(resolve => { globalThis.setImmediate(resolve); });
    }
  };
  await engine.loadUrl('http://localhost/stream/one');
  engine.platter = new PlatterVoice(engine);
  return Object.assign(deck, {
    engine, element, events, run, context,
    hide: () => { globalThis.document.hidden = true; engine.handleVisibilityChange(true); },
    show: () => { globalThis.document.hidden = false; engine.handleVisibilityChange(false); },
    /** Plays from `seconds` with the sound there decoded. */
    ready: async seconds => { engine.seek(seconds); await engine.play(); engine.platter.prepare(); await run(120); assert.ok(engine.platter.window, 'decoded'); },
    /** A hand turning at `rate` for `ms`. */
    turn: async (rate, ms) => { let place = engine.currentTime, last = now; await run(ms, at => { place += rate * (at - last) / 1000; last = at; engine.scratchTo(place, { rate }); }); return place; },
  });
}
const loudness = sound => Math.sqrt(sound.reduce((sum, value) => sum + (value * value), 0) / sound.length);
/** The share of the time the sawtooth rises: nearly all of it forwards, nearly none backwards. */
const rising = sound => { let up = 0; for (let i = 1; i < sound.length; i += 1) if (sound[i] > sound[i - 1]) up += 1; return up / sound.length; };
const plays = ({ engine, element }, seconds) => {
  assert.equal(engine.isPlaying, true); assert.equal(element.paused, false); assert.equal(element.muted, false);
  assert.equal(element.playbackRate, engine.targetMotorRate); assert.equal(engine.platter?.holds ?? false, false);
  if (seconds != null) assert.ok(Math.abs(element.currentTime - seconds) < 0.1, `${element.currentTime} is not ${seconds}`);
};

test('an .m4a with its table of contents at the end is read box by box', async t => {
  for (const long of [false, true]) {
    const file = songFile(20, { long });
    t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
      const [from, to] = headers.Range.match(/\d+/g).map(Number);
      return new Response(file.slice(from, to + 1), { status: 206, headers: { 'Content-Range': `bytes ${from}-${to}/${file.length}` } });
    });
    const song = await openSong('http://localhost/one', new AbortController().signal);
    assert.deepEqual([song.rate, song.channels, song.lead, song.exact], [SONG_RATE, 1, LEAD, true]);
    t.mock.restoreAll();
  }
});

test('a record turned back is heard backwards, and goes on from there when it is let go', async t => {
  const deck = await deckFixture(t), { engine, run, turn } = deck;
  await deck.ready(20);
  engine.beginScratch();
  await turn(1, 200);
  deck.out.length = 0; await turn(1, 200);
  assert.ok(rising(deck.out) > 0.95); assert.ok(loudness(deck.out) > 0.1);
  await turn(-1, 200);
  deck.out.length = 0; const place = await turn(-1, 600);
  assert.ok(rising(deck.out) < 0.05); assert.ok(loudness(deck.out) > 0.1);
  assert.ok(Math.abs(engine.currentTime - place) < 0.1);
  engine.endScratch();
  await run(1500);
  plays(deck, place + 1); // half a second is lost while the motor turns it round and up to speed
});

test('a paused record is heard under the hand, and stays paused', async t => {
  const deck = await deckFixture(t), { engine } = deck;
  engine.seek(10); engine.platter.prepare(); await deck.run(120);
  engine.beginScratch({ resume: false });
  deck.out.length = 0; const place = await deck.turn(-1, 500);
  assert.ok(loudness(deck.out) > 0.1);
  engine.endScratch(); await deck.run(2500);
  assert.equal(engine.isPlaying, false); assert.equal(deck.element.paused, true); assert.equal(engine.platter.holds, false);
  assert.ok(Math.abs(engine.currentTime - place) < 0.3);
});

test('before its sound is decoded the record only moves, without jumping about, and is heard as soon as it can be', async t => {
  const deck = await deckFixture(t), { engine, element } = deck;
  engine.seek(20); await engine.play();
  let open; deck.gate = new Promise(resolve => { open = resolve; });
  engine.platter.prepare(); engine.beginScratch();
  const seeks = []; let at = element.currentTime;
  Object.defineProperty(element, 'currentTime', { configurable: true, get: () => at, set: value => { seeks.push(value); at = value; } });
  const place = await deck.turn(-1, 400);
  assert.equal(element.paused, true); assert.deepEqual(seeks, []);
  assert.ok(Math.abs(engine.currentTime - place) < 0.01); assert.ok(place < 19.7);
  open(); deck.gate = null;
  await deck.turn(-1, 150);
  assert.equal(engine.platter.holds, true);
  deck.out.length = 0; await deck.turn(-1, 300);
  assert.ok(rising(deck.out) < 0.05); assert.ok(loudness(deck.out) > 0.1);
});

test('let go before its sound is decoded, the song plays from where the record was turned to', async t => {
  const deck = await deckFixture(t), { engine } = deck;
  engine.seek(20); await engine.play();
  deck.gate = new Promise(() => {});
  engine.platter.prepare(); engine.beginScratch();
  const place = await deck.turn(-2, 500);
  engine.endScratch(); await deck.run(20);
  plays(deck, place);
  engine.beginScratch(); await deck.turn(60, 700); engine.endScratch();
  assert.deepEqual(deck.events.slice(-1), ['ended']); assert.equal(engine.isPlaying, false);
});

test('a hand that has turned out of reach of the first seconds decoded gets those where it is', async t => {
  const deck = await deckFixture(t), { engine } = deck;
  engine.seek(5); await engine.play();
  let open; deck.gate = new Promise(resolve => { open = resolve; });
  engine.platter.prepare(); engine.beginScratch();
  await deck.turn(20, 1000);
  open(); deck.gate = null;
  await deck.turn(0, 300);
  assert.equal(engine.platter.holds, true); assert.ok(engine.platter.covers(engine.currentTime));
});

for (const [what, start] of [
  ['being turned', async deck => { deck.engine.beginScratch(); return deck.turn(-1, 400); }],
  ['just let go', async deck => { deck.engine.beginScratch(); const place = await deck.turn(-1, 400); deck.engine.endScratch(); return place; }],
  ['held before its sound is decoded', async deck => { deck.engine.platter.window = null; deck.gate = new Promise(() => {}); deck.engine.beginScratch(); return deck.turn(-1, 400); }],
]) {
  test(`hidden while the record is ${what}, the song plays on from there on the element alone`, async t => {
    const deck = await deckFixture(t), { engine } = deck;
    engine.setPitchModifier(1.04);
    await deck.ready(20);
    const place = await start(deck);
    deck.hide();
    plays(deck, place);
    engine.endScratch(); engine.setNeedleLifted(false); // the deck lets go as well, before or after
    await deck.run(500);
    plays(deck, place + 0.52);
    engine.seek(21); plays(deck, 21);
    deck.show(); await deck.run(300);
    plays(deck, 21.3);
    assert.deepEqual(deck.events, ['play']);
  });
}

test('hidden with the needle up, the song plays on and nothing takes it back until the page is seen', async t => {
  const deck = await deckFixture(t), { engine, element } = deck;
  await deck.ready(20);
  engine.setNeedleLifted(true);
  assert.equal(element.paused, true); assert.equal(element.muted, true);
  const place = element.currentTime;
  deck.hide(); plays(deck, place);
  await deck.run(300); plays(deck, place + 0.3);
  engine.beginScratch(); assert.equal(engine.platter.holds, false); engine.endScratch();
  plays(deck, place + 0.3);
});

test('a song that was paused or running down is paused when the page goes away', async t => {
  for (const wait of [0, 200]) {
    await t.test(`${wait} ms after the stop`, async t => {
      const deck = await deckFixture(t), { engine, element } = deck;
      await deck.ready(20);
      engine.pause({ immediate: false });
      await deck.run(wait);
      deck.hide(); await deck.run(100);
      assert.equal(element.paused, true); assert.equal(engine.isPlaying, false); assert.equal(engine.platter.holds, false);
      assert.deepEqual(deck.events, ['play', 'pause']);
    });
  }
});

test('a phone that refuses to go on in the background leaves the song paused, and it says so', async t => {
  const deck = await deckFixture(t), { engine, element } = deck;
  await deck.ready(20);
  engine.beginScratch(); await deck.turn(-1, 200);
  element.refuses = true;
  deck.hide(); await deck.run(20);
  assert.equal(engine.isPlaying, false); assert.equal(engine.playRequested, false); assert.deepEqual(deck.events, ['play', 'pause']);
});

test('the player closed right after a turn leaves the song playing', async t => {
  const deck = await deckFixture(t), { engine } = deck;
  await deck.ready(20);
  engine.beginScratch(); const place = await deck.turn(-1, 300); engine.endScratch();
  engine.platter.dispose({ align: true });
  assert.equal(engine.platter, null); plays(deck, place);
});

test('sound that cannot be read any more leaves the song to the element, playing', async t => {
  const deck = await deckFixture(t), { engine } = deck;
  await deck.ready(20);
  engine.beginScratch(); engine.platter.failed = true;
  const place = await deck.turn(-10, 700);
  engine.endScratch(); await deck.run(100);
  plays(deck, place + 0.03);
});

test('turned fast across many windows on a slow connection, the sound never cuts', async t => {
  const deck = await deckFixture(t), { engine } = deck;
  await deck.ready(4);
  deck.slow = 600;
  engine.beginScratch(); await deck.turn(4, 200);
  deck.out.length = 0; await deck.turn(4, 6000);
  assert.ok(engine.currentTime > 27); assert.ok(engine.platter.window.from > 8);
  for (let i = 0; i + 2400 < deck.out.length; i += 2400) assert.ok(loudness(deck.out.slice(i, i + 2400)) > 0.1, `silent at ${i / RATE} s`);
});

/* ---- The audio thread by itself ---- */
/** A platter turning at `rate` over `sound`, whose first sample is `start` samples into the song. */
function platterOver(sound, { rate = 1, start = 0, from = 0 } = {}) {
  globalThis.nextPort = null;
  const platter = new Platter(), pcm = Int16Array.from(sound, value => value * 32767);
  const put = (left, at) => platter.command({ type: 'record', left, right: left, rate: RATE, start: at, turns: 1000 });
  put(pcm, start);
  platter.command({ type: 'motor', speed: Math.abs(rate) * 0.75 }); // a motor only runs forwards; back is the hand's
  platter.command({ type: 'place', place: from * 0.75, speed: rate * 0.75, taken: 1 });
  if (rate < 0) platter.command({ type: 'hand', place: from * 0.75, speed: rate * 0.75, rides: true });
  const read = blocks => { const out = []; for (let i = 0; i < blocks; i += 1) { const sides = [new Float32Array(BLOCK), new Float32Array(BLOCK)]; if (rate < 0) platter.handAge = 0; platter.process([], [sides]); out.push(...sides[0]); } return out; };
  return { platter, put, pcm, read };
}
const tone = (hertz, seconds) => Float32Array.from({ length: seconds * RATE }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hertz * i / RATE));
const levelAt = (sound, hertz) => { let a = 0, b = 0; sound.forEach((value, i) => { a += value * Math.cos(2 * Math.PI * hertz * i / RATE); b += value * Math.sin(2 * Math.PI * hertz * i / RATE); }); return 2 * Math.hypot(a, b) / sound.length; };

test('music turned too fast to be played is left out instead of coming back as another note', () => {
  for (const rate of [2, -2]) {
    const { read } = platterOver(tone(17000, 4), { rate, from: 2 });
    read(20);
    const sound = read(200); // 34 kHz, which a 48 kHz output would turn into 14 kHz
    assert.ok(levelAt(sound, 14000) < 0.002, `${levelAt(sound, 14000)}`);
    assert.ok(loudness(sound) < 0.002);
  }
  for (const rate of [2, -2]) {
    const { read } = platterOver(tone(3000, 4), { rate, from: 2 });
    read(20);
    assert.ok(Math.abs(levelAt(read(200), 6000) - 0.5) < 0.01, `${rate}`); // what can be played is
  }
});

test('at its own speed the song comes through as it is', () => {
  for (const hertz of [100, 5000, 15000]) {
    const { read } = platterOver(tone(hertz, 4));
    read(20);
    assert.ok(Math.abs(levelAt(read(300), hertz) - 0.5) < 0.005, `${hertz}`);
  }
});

const steepest = (sound, before = sound[0]) => sound.reduce((most, value, i) => Math.max(most, Math.abs(value - (i ? sound[i - 1] : before))), 0);
test('the sound fades at the end of what was decoded, and passes from one window to the next without a click', () => {
  const low = tone(61.3, 4), most = steepest(low) * 1.6;
  for (const [rate, from] of [[1, 3.9], [-1, 0.1], [6, 3]]) {
    const deck = platterOver(low, { rate, from }), sound = deck.read(150);
    assert.ok(loudness(sound.slice(0, 2000)) > 0.1); assert.equal(sound[sound.length - 1], 0);
    assert.ok(steepest(sound) < most * Math.max(1, Math.abs(rate)) * 1.3, `${rate}: ${steepest(sound)}`);
  }
  const deck = platterOver(low, { from: 1 });
  const first = deck.read(20);
  // The next window, put together a little differently, as an estimated place in an .mp3 gives it.
  deck.put(deck.pcm.slice(24000), 24000 - 300);
  const sound = deck.read(40);
  assert.ok(loudness(sound) > 0.3); assert.ok(steepest(sound, first.at(-1)) < most, `${steepest(sound, first.at(-1))}`);
  assert.equal(deck.platter.last, null);
  deck.put(null, 0);
  const end = deck.read(10);
  assert.ok(steepest(end, sound.at(-1)) < most); assert.equal(end[end.length - 1], 0);
});
