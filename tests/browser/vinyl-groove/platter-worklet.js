/* global AudioWorkletProcessor, registerProcessor, sampleRate, currentTime */
// The platter, the motor and the needle, on the audio thread. The sound is read from the groove at the
// needle's position, so slowing the platter slows the music and lifting the needle silences it.
// Angles and groove positions are in turns; the groove position is where the needle sits along the spiral.
const TURNS_PER_SECOND = 45 / 60;

class Platter extends AudioWorkletProcessor {
  constructor() {
    super();
    this.left = null; this.right = null;
    this.perTurn = sampleRate / TURNS_PER_SECOND;
    this.turns = 0;
    this.speed = 0;            // turns a second, now
    this.motor = 0;            // turns a second the motor wants
    this.stopSeconds = 1.2; this.startSeconds = 0.7;
    this.angle = 0;            // total platter rotation
    this.offset = 0;           // see 'drop'
    this.position = 0;
    this.down = false; this.level = 0;
    this.hand = null;          // platter angle the hand is holding
    this.sinceReport = 0;
    this.port.onmessage = ({ data }) => this.command(data);
  }

  command(data) {
    if (data.type === 'record') {
      this.left = data.left; this.right = data.right;
      this.turns = data.left.length / this.perTurn;
      this.down = false; this.level = 0; this.position = 0;
    } else if (data.type === 'motor') this.motor = data.on ? TURNS_PER_SECOND * data.ratio : 0;
    else if (data.type === 'feel') { this.stopSeconds = data.stop; this.startSeconds = data.start; }
    else if (data.type === 'lift') this.down = false;
    else if (data.type === 'drop') {
      // The arm decides which turn; the platter's angle at this very sample decides where in the turn.
      const within = this.angle + data.offset - data.bearing;
      const phase = within - Math.floor(within);
      this.position = Math.round(data.turn - phase) + phase;
      this.down = true;
    } else if (data.type === 'hand') this.hand = data.angle;
    this.report();
  }

  report(extra) {
    this.sinceReport = 0;
    this.port.postMessage({ time: currentTime, angle: this.angle, position: this.position, speed: this.speed, down: this.down, ...extra });
  }

  read(data, at) {
    const i = Math.floor(at), f = at - i;
    if (i < 1 || i + 2 >= data.length) return 0;
    const a = data[i - 1], b = data[i], c = data[i + 1], d = data[i + 2];
    return b + (0.5 * f * (c - a + (f * ((2 * a) - (5 * b) + (4 * c) - d + (f * ((3 * (b - c)) + d - a))))));
  }

  process(_, [output]) {
    const [outL, outR = output[0]] = output;
    const dt = 1 / sampleRate, fade = 1 / (0.004 * sampleRate);
    const slowing = TURNS_PER_SECOND / this.stopSeconds * dt, gaining = TURNS_PER_SECOND / this.startSeconds * dt;
    for (let i = 0; i < outL.length; i += 1) {
      if (this.hand != null) {
        const wanted = Math.max(-9, Math.min(9, (this.hand - this.angle) * 45));
        this.speed += (wanted - this.speed) * 0.004;
      } else if (this.speed < this.motor) this.speed = Math.min(this.motor, this.speed + gaining);
      else if (this.speed > this.motor) this.speed = Math.max(this.motor, this.speed - slowing);
      const step = this.speed * dt;
      this.angle += step;
      // Keep reading for the few milliseconds the lifted needle takes to fade, so it does not click.
      this.level = this.down ? Math.min(1, this.level + fade) : Math.max(0, this.level - fade);
      if (this.down || this.level > 0) {
        this.position += step;
        // A pickup's output follows how fast the groove passes, so a slowing record also gets quieter.
        const gain = this.level * Math.min(1.4, Math.abs(this.speed) / TURNS_PER_SECOND);
        const at = this.position * this.perTurn;
        outL[i] = this.left ? this.read(this.left, at) * gain : 0;
        outR[i] = this.right ? this.read(this.right, at) * gain : 0;
      } else { outL[i] = 0; outR[i] = 0; }
    }
    if (this.down && this.left && this.position > this.turns + 0.6) { this.down = false; this.report({ ended: true }); }
    this.sinceReport += outL.length;
    if (this.sinceReport >= 768) this.report();
    return true;
  }
}
registerProcessor('platter', Platter);
