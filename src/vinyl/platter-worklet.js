/* global AudioWorkletProcessor, registerProcessor, sampleRate, currentTime */
// The platter, the motor and the needle, on the audio thread. The sound is read from the record at the
// needle's place, so slowing the platter slows the music and turning it back plays it backwards.
// Only the seconds around the needle are here; the page sends the next ones before they are needed.
// Places are in turns of a 45 rpm record; speed is in turns a second.
const TURNS_PER_SECOND = 45 / 60;
const FADE_SECONDS = 0.005;     // no sound starts or stops faster than this, or it would click

// A sample between two others is their sum weighted by this curve (a sinc under a Kaiser window). Turned faster than
// it was recorded, the music is read through a wider one, which leaves out what would be too high to play:
// without that it comes back as whistling that is not in the song.
const LOBES = 12, STEPS = 256, CURVE = new Float32Array((LOBES * STEPS) + 2);
const bessel = x => { let sum = 1, term = 1; for (let k = 1; k < 24; k += 1) { term *= (x / (2 * k)) ** 2; sum += term; } return sum; };
for (let i = 0; i < LOBES * STEPS; i += 1) {
  const x = i / STEPS;
  CURVE[i] = (x ? Math.sin(Math.PI * x) / (Math.PI * x) : 1) * bessel(7 * Math.sqrt(1 - ((x / LOBES) ** 2))) / bessel(7);
}

class Platter extends AudioWorkletProcessor {
  constructor() {
    super();
    this.record = null;         // the decoded seconds: { left, right, start, perTurn }
    this.last = null;           // those before them, until the sound has passed from one to the other
    this.passed = 1;
    this.turns = 0;
    this.place = 0; this.speed = 0;
    this.motor = 0;             // speed the motor wants
    this.nominal = TURNS_PER_SECOND; // the motor's last running speed: full loudness
    this.stopSeconds = 1.2; this.startSeconds = 0.7;
    this.down = false; this.level = 0;
    this.hand = null;           // the place the hand is holding under the needle
    this.handSpeed = 0; this.handAge = 0; // how fast it was turning, and how long ago it said so
    this.rides = false;         // the hand only rests on a record the motor turns
    this.next = null;           // a jump, waiting for the few milliseconds of silence it needs
    this.sinceReport = 0; this.taken = 0;
    this.heard = [0, 0];
    this.port.onmessage = ({ data }) => this.command(data);
  }

  command(data) {
    if (data.type === 'record') {
      this.last = this.record; this.passed = 0;
      this.record = data.left && { left: data.left, right: data.right, start: data.start, perTurn: data.rate / TURNS_PER_SECOND };
      this.turns = data.turns;
      return;
    } else if (data.type === 'place') {
      this.next = data; this.jumped = data.taken;
      if (!(this.level > 0)) this.land();
    } else if (data.type === 'motor') { this.motor = data.speed; if (data.speed) this.nominal = data.speed; }
    else if (data.type === 'hand') { this.hand = data.place; this.handSpeed = data.speed || 0; this.handAge = 0; this.rides = Boolean(data.rides); }
    else if (data.type === 'lift') { this.down = false; this.next = null; this.hand = null; }
    this.report();
  }

  land() {
    this.place = this.next.place;
    if (this.next.speed != null) this.speed = this.next.speed;
    this.next = null; this.down = true; this.taken = this.jumped;
  }

  report(extra) {
    this.sinceReport = 0;
    this.port.postMessage({ time: currentTime, place: this.place, speed: this.speed, taken: this.taken, ...extra });
  }

  /** Adds what `record` has at the needle to `out`, `gain` loud. It fades towards either end of what was decoded. */
  read(record, gain, out) {
    const { left, right } = record, at = (this.place * record.perTurn) - record.start;
    const step = Math.abs(this.speed) * record.perTurn / sampleRate, narrow = step > 1 ? 1 / step : 1;
    const level = gain * Math.min(1, Math.min(at, left.length - 1 - at) / (Math.max(1, step) * FADE_SECONDS * sampleRate));
    if (!(level > 0)) return;
    const reach = LOBES / narrow, to = Math.min(left.length - 1, Math.floor(at + reach)), scale = narrow * STEPS;
    let sumL = 0, sumR = 0;
    for (let i = Math.max(0, Math.ceil(at - reach)); i <= to; i += 1) {
      const x = Math.abs(i - at) * scale, k = x | 0, weight = CURVE[k] + ((CURVE[k + 1] - CURVE[k]) * (x - k));
      sumL += left[i] * weight;
      if (right !== left) sumR += right[i] * weight;
    }
    out[0] += sumL * narrow * level / 32768;
    out[1] += (right === left ? sumL : sumR) * narrow * level / 32768;
  }

  process(_, [output]) {
    const [outL, outR = output[0]] = output;
    const dt = 1 / sampleRate, fade = 1 / (FADE_SECONDS * sampleRate), { heard } = this;
    const slowing = TURNS_PER_SECOND / this.stopSeconds * dt, gaining = TURNS_PER_SECOND / this.startSeconds * dt;
    for (let i = 0; i < outL.length; i += 1) {
      if (this.next && !(this.level > 0)) this.land();
      if (this.hand != null) {
        // The hand reports in steps. Between two of them it is taken to turn on, or the music would shudder with every one.
        this.handAge += dt;
        if (this.handAge > 0.06) this.handSpeed = 0;
        this.hand += this.handSpeed * dt;
        const wanted = this.handSpeed + (this.rides ? 0 : (this.hand - this.place) * 12);
        this.speed += (Math.max(-9, Math.min(9, wanted)) - this.speed) * 150 * dt;
      // Flung backwards or faster than the motor runs, the slipping mat soon takes that away.
      } else if (this.speed < this.motor || this.speed < 0) this.speed = Math.min(this.motor, this.speed + (this.speed < 0 ? gaining * 8 : gaining));
      else if (this.speed > this.motor) this.speed = Math.max(this.motor, this.speed - (this.speed > this.nominal * 1.02 ? gaining * 8 : slowing));
      this.level = this.down && !this.next ? Math.min(1, this.level + fade) : Math.max(0, this.level - fade);
      if (this.down || this.level > 0) {
        this.place = Math.max(-0.4, Math.min(this.turns + 0.1, this.place + (this.speed * dt)));
        // A pickup's output follows how fast the groove passes, so a slowing record also gets quieter.
        const gain = this.level * Math.min(1.25, Math.abs(this.speed) / this.nominal);
        this.passed = Math.min(1, this.passed + fade);
        heard[0] = 0; heard[1] = 0;
        if (this.record) this.read(this.record, gain * this.passed, heard);
        if (this.passed === 1) this.last = null;
        if (this.last) this.read(this.last, gain * (1 - this.passed), heard);
        outL[i] = heard[0]; outR[i] = heard[1];
      } else { outL[i] = 0; outR[i] = 0; }
    }
    if (this.down && this.hand == null && this.motor > 0 && this.turns && this.place >= this.turns) { this.down = false; this.report({ ended: true }); }
    this.sinceReport += outL.length;
    if (this.sinceReport >= 512) this.report();
    return true;
  }
}
registerProcessor('sisic-platter', Platter);
