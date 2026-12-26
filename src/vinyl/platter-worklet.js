/* global AudioWorkletProcessor, registerProcessor, sampleRate, currentTime */
// The platter, the motor and the needle, on the audio thread. The sound is read from the record at the
// needle's place, so slowing the platter slows the music and turning it back plays it backwards.
// Only the seconds around the needle are here; the page sends the next ones before they are needed.
// Places are in turns of a 45 rpm record; speed is in turns a second.
const TURNS_PER_SECOND = 45 / 60;

class Platter extends AudioWorkletProcessor {
  constructor() {
    super();
    this.left = null; this.right = null; this.start = 0;
    this.perTurn = 44100 / TURNS_PER_SECOND;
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
    this.port.onmessage = ({ data }) => this.command(data);
  }

  command(data) {
    if (data.type === 'record') {
      this.left = data.left; this.right = data.right;
      this.perTurn = data.rate / TURNS_PER_SECOND;
      this.start = data.start;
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

  read(data, at) {
    const i = Math.floor(at), f = at - i;
    if (i < 1 || i + 2 >= data.length) return 0;
    const a = data[i - 1], b = data[i], c = data[i + 1], d = data[i + 2];
    return (b + (0.5 * f * (c - a + (f * ((2 * a) - (5 * b) + (4 * c) - d + (f * ((3 * (b - c)) + d - a))))))) / 32768;
  }

  process(_, [output]) {
    const [outL, outR = output[0]] = output;
    const dt = 1 / sampleRate, fade = 1 / (0.005 * sampleRate);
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
        const at = (this.place * this.perTurn) - this.start;
        outL[i] = this.left ? this.read(this.left, at) * gain : 0;
        outR[i] = this.right ? this.read(this.right, at) * gain : 0;
      } else { outL[i] = 0; outR[i] = 0; }
    }
    if (this.down && this.hand == null && this.motor > 0 && this.turns && this.place >= this.turns) { this.down = false; this.report({ ended: true }); }
    this.sinceReport += outL.length;
    if (this.sinceReport >= 512) this.report();
    return true;
  }
}
registerProcessor('sisic-platter', Platter);
