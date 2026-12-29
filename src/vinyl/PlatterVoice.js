import workletUrl from './platter-worklet.js?url&no-inline';
import { decodeWindow, openSong } from './songWindow.js';

// Plays the song from memory while the record is doing something an <audio> element cannot: slowing to a
// stop, gathering speed, or being turned by hand in either direction. Steady playback stays on the element,
// which streams, survives a locked phone and drives the queue. The element follows along muted, and takes the
// sound back once both stand at the same spot.
// Only the seconds around the needle are decoded, when a hand comes near, from bytes the player already fetched.
export const TURN_SECONDS = 60 / 45;
const BEFORE = 5, AFTER = 7; // seconds decoded on each side of the needle
const EDGE = 2;              // closer than this to the end of them, the next ones are fetched
const FLING = 2.5;           // a fast hand has them fetched up to this much sooner and further on
const REST_MS = 6000;        // unused this long, the sound is dropped and the audio thread sleeps
const IN_STEP = 0.006;       // seconds the two may differ when the sound changes over
const modules = new WeakMap();

export class PlatterVoice {
  constructor(engine) {
    this.engine = engine;
    this.context = null; this.node = null; this.output = null;
    this.stop = new AbortController();
    this.song = null;         // how to find a place in the file
    this.window = null;       // { from, to, exact } in seconds: the sound now on the audio thread
    this.filling = null;
    this.holds = false;       // the sound comes from here
    this.handPlace = null;
    this.trail = [{ time: 0, place: 0, speed: 0 }]; // the newest reports from the audio thread, oldest first
    this.taken = 0;           // counts take(), so late reports from before it can be told apart
    this.volume = 1;
    this.inStep = 0;
    this.timer = null; this.muteTimer = null; this.restTimer = null;
  }

  /** A hand is coming down on the deck. Call it inside the tap: browsers only start sound there. */
  prepare() {
    const { engine } = this;
    if (this.stop.signal.aborted || this.failed || !(engine.duration > 0)) return;
    this.context = engine.graph.ensureContext();
    this.rest();
    if (!this.holds && !this.covers(engine.currentTime)) this.fill(engine.currentTime);
  }

  async start() {
    const { context } = this;
    if (!context?.audioWorklet || typeof OfflineAudioContext !== 'function') throw new Error('This browser cannot play from a record.');
    if (!modules.has(context)) modules.set(context, context.audioWorklet.addModule(workletUrl));
    await modules.get(context);
    this.stop.signal.throwIfAborted();
    this.node = new AudioWorkletNode(context, 'sisic-platter', { numberOfInputs: 0, outputChannelCount: [2] });
    this.output = new GainNode(context, { gain: this.volume });
    this.node.connect(this.output);
    this.node.port.onmessage = ({ data }) => {
      if (data.taken !== this.taken) return; // sent before the last take()
      this.trail.push(data);
      if (this.trail.length > 48) this.trail.shift();
      if (data.ended && this.holds) this.finish();
    };
  }

  /** Decodes the sound around `seconds` and puts it under the needle. */
  fill(seconds) {
    this.filling ||= (async () => {
      try {
        [this.song] = await Promise.all([this.song || openSong(this.engine.src, this.stop.signal), this.node || this.start()]);
        const { duration } = this.engine, from = Math.max(0, seconds - BEFORE), to = Math.min(duration, seconds + AFTER);
        const { left, right, rate, start, exact } = await decodeWindow(this.song, from, to);
        this.stop.signal.throwIfAborted();
        const last = this.window, here = this.holds ? this.seconds : this.engine.currentTime, hadIt = this.covers(here);
        this.window = { from: from && Math.max(from, start / rate), to: to < duration ? Math.min(to, (start + left.length) / rate) : Infinity, exact };
        if (hadIt && !this.covers(here)) { this.window = last; this.filling = null; return; } // the hand has turned round: follow() asks again
        this.tell({ type: 'record', left, right, rate, start, turns: duration / TURN_SECONDS }, left === right ? [left.buffer] : [left.buffer, right.buffer]);
        this.filling = null;
        this.engine.recordArrived();
      } catch (error) {
        this.filling = null;
        if (this.stop.signal.aborted) return;
        // The element does what it can by itself: it slows and gathers speed, but cannot play backwards.
        this.failures = (this.failures || 0) + 1;
        this.failed = this.failures > 2 || !this.song;
        console.warn('This part of the song could not be put on the record:', error);
      }
    })();
  }

  /** A hand has turned to `seconds` before there was any sound to hear. */
  reach(seconds) { if (this.context && !this.failed && !this.covers(seconds)) this.fill(seconds); }

  covers(seconds) { return Boolean(this.window) && seconds >= this.window.from && seconds < this.window.to - 0.5; }
  /**
   * True when the sound at `seconds` can come from here now, which it never does unseen. `exact`: at the very place the element has it. Some
   * .mp3 files only allow an estimate, which is good enough for a hand but would jump when only the motor stops.
   */
  readyAt(seconds, { exact = false } = {}) {
    return this.context?.state === 'running' && !globalThis.document?.hidden && this.covers(seconds) && (!exact || (this.window.exact && !(this.song.counted && this.engine.jumped)));
  }
  /** Forgets the sound when nobody has touched the record for a while. */
  rest() {
    clearTimeout(this.restTimer);
    this.restTimer = setTimeout(() => {
      if (this.holds) { this.rest(); return; }
      this.window = null;
      if (this.node) this.tell({ type: 'record', left: null, right: null, rate: 44100, start: 0, turns: 0 });
      if (!this.engine.graph.isAttachedTo(this.engine.element)) this.context?.suspend().catch(() => {});
    }, REST_MS);
  }
  /** True once the sound reaching the ear is this one, so the element can be silent. */
  get carries() { return this.holds && this.muteTimer == null; }

  // The moment now reaching the ear, on the audio clock.
  heardAt() {
    const stamp = this.context.getOutputTimestamp?.();
    if (stamp?.performanceTime > 0) return stamp.contextTime + ((performance.now() - stamp.performanceTime) / 1000);
    return this.context.currentTime - (this.context.outputLatency || this.context.baseLatency || 0);
  }
  // Where the record stood at that moment. Between two reports the place is read off the line joining them.
  get heard() {
    const now = this.heardAt(), { trail } = this;
    let i = trail.length - 1;
    while (i > 0 && trail[i].time > now) i -= 1;
    const a = trail[i], b = trail[i + 1];
    if (b && a.time <= now && b.time > a.time) {
      const part = (now - a.time) / (b.time - a.time);
      return { place: a.place + ((b.place - a.place) * part), speed: a.speed + ((b.speed - a.speed) * part) };
    }
    return { place: a.place + (Math.max(-0.3, Math.min(0.1, now - a.time)) * a.speed), speed: a.speed };
  }
  get place() { return Math.max(0, this.heard.place); }
  get seconds() { return Math.min(this.engine.duration || Infinity, this.place * TURN_SECONDS); }
  /** 1 = normal speed. */
  get rate() { return this.heard.speed * TURN_SECONDS; }

  tell(message, transfer = []) { this.node.port.postMessage(message, transfer); }
  setVolume(volume) {
    this.volume = volume;
    this.output?.gain.setTargetAtTime(volume, this.context.currentTime, 0.01);
  }

  /** Takes the sound over from the element at `seconds`, turning at `rate`. `grabbed`: a hand is holding it there. */
  take(seconds, rate, { grabbed = false } = {}) {
    const graph = this.engine.graph;
    this.output.disconnect();
    // Through the equalizer when it is on.
    this.output.connect(graph.isAttachedTo(this.engine.element) ? graph.preampNode : this.context.destination);
    // What is sent now is heard a moment later; start that much further on so the music does not repeat.
    const delay = this.holds ? 0 : Math.max(0, Math.min(0.25, this.context.currentTime - this.heardAt()));
    const place = (seconds + (grabbed ? 0 : delay * rate)) / TURN_SECONDS, speed = rate / TURN_SECONDS;
    this.trail = [{ time: this.context.currentTime, place, speed }];
    this.taken += 1;
    this.tell({ type: 'place', place, speed, taken: this.taken });
    this.inStep = 0;
    if (!this.holds) {
      this.holds = true;
      if (rate) this.muteTimer = setTimeout(() => this.silenceElement(), delay * 1000);
      else this.silenceElement();
    }
    this.timer ??= setInterval(() => this.follow(), 30);
  }
  silenceElement() {
    this.muteTimer = null;
    this.engine._applyOutputVolume();
    if (!this.engine.playRequested || this.handPlace != null) this.engine.element?.pause();
  }
  motor(rate) { this.motorRate = rate; this.inStep = 0; this.tell({ type: 'motor', speed: rate / TURN_SECONDS }); }
  /** The hand keeps `seconds` under the needle, turning at `rate`; null lets go. `rides`: it only rests on a record the motor turns. */
  hold(seconds, rate = 0, rides = false) {
    this.handPlace = seconds == null ? null : seconds / TURN_SECONDS;
    this.inStep = 0;
    this.tell({ type: 'hand', place: this.handPlace, speed: rate / TURN_SECONDS, rides });
  }

  /** Gives the sound back to the element. `align` first moves the element to the spot being heard. */
  giveBack({ align = false } = {}) {
    if (!this.holds) return;
    const seconds = this.seconds;
    clearInterval(this.timer); this.timer = null;
    clearTimeout(this.muteTimer); this.muteTimer = null;
    this.holds = false; this.handPlace = null;
    this.tell({ type: 'lift' });
    const element = this.engine.element;
    if (align && element) { this.engine.position = seconds; try { element.currentTime = seconds; } catch { /* the source is changing */ } }
    this.engine._applyOutputVolume();
    this.engine.soundReturned();
    this.rest();
  }

  finish() {
    const { engine } = this;
    engine.playRequested = false; // it is over: nothing is to go on
    this.giveBack();
    engine.element?.pause();
    engine.handleNativeEnded();
  }

  // Keeps the muted element beside the record, and ends the hand-over.
  follow() {
    const { engine } = this, { element } = engine;
    if (!this.holds || !element) return;
    this.ticks = (this.ticks || 0) + 1;
    // Turned towards the end of what is decoded: fetch around the place it is heading for.
    const { seconds, window, rate } = this, ahead = rate < 0 ? -1 : 1, sooner = EDGE + Math.min(FLING, Math.max(0, Math.abs(rate) - 1) * 0.3);
    if (!this.failed && (!this.covers(seconds) || (window.from > 0 && seconds - window.from < sooner && ahead < 0) || (window.to - seconds < sooner && ahead > 0))) this.fill(seconds + (ahead * sooner));
    if (this.failed && this.handPlace == null && !this.covers(seconds)) { this.giveBack({ align: true }); return; }
    if (this.ticks % 4 === 0 && (this.handPlace != null || !engine.playRequested)) engine._emit('timeupdate');
    if (this.handPlace != null) { if (!element.paused && this.carries) element.pause(); return; }
    if (!engine.playRequested) {
      if (Math.abs(this.rate) > 0.002) return;
      this.giveBack({ align: true });
      engine._emit('timeupdate');
      return;
    }
    if (element.ended) return;
    if (element.paused) { if (Math.abs(element.currentTime - this.seconds) > 0.05) element.currentTime = this.seconds; element.play().catch(() => {}); return; }
    if (element.seeking || element.readyState < 3) { this.inStep = 0; return; }
    const off = element.currentTime - this.seconds;
    if (Math.abs(off) > 0.4) {
      this.inStep = 0;
      element.currentTime = this.seconds + (this.motorRate * 0.1);
      return;
    }
    element.playbackRate = Math.max(0.1, Math.min(3, Math.max(0.1, this.rate) - (off * 3)));
    this.inStep = Math.abs(off) < IN_STEP && Math.abs(this.rate - this.motorRate) < 0.001 ? this.inStep + 1 : 0;
    if (this.inStep < 3) return;
    element.playbackRate = this.motorRate;
    this.giveBack();
  }

  dispose({ align = false } = {}) {
    this.stop.abort();
    this.giveBack({ align });
    clearInterval(this.timer); clearTimeout(this.muteTimer); clearTimeout(this.restTimer);
    this.window = null;
    if (!this.engine.graph.isAttachedTo(this.engine.element)) this.context?.suspend().catch(() => {});
    this.node?.port.close();
    const { node, output } = this;
    setTimeout(() => { node?.disconnect(); output?.disconnect(); }, 40);
    if (this.engine.platter === this) this.engine.platter = null;
  }
}
