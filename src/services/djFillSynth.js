// A tiny synthesized drum kit for DJ bridge fills. Web Audio nodes only: no samples, no downloads.
// The fill is a note grid — { bars, stepsPerBar: 16, events: [{ step, cls, vel }] } — as written by
// generateFill() (djFillModel.js). Steps are 16ths of a 4/4 bar; step `bars * stepsPerBar` is the
// closing crash, which lands on the incoming track's first downbeat.

export const FILL_CLASSES = ['kick', 'snare', 'hhClosed', 'hhOpen', 'tomLow', 'tomMid', 'tomHigh', 'crash', 'ride'];

const STEPS_PER_BAR = 16;
const MIN_BPM = 30;
const MAX_BPM = 300;

const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;
const clampBpm = value => Math.max(MIN_BPM, Math.min(MAX_BPM, Number(value)));
const levelOf = value => (Number.isFinite(Number(value)) ? Math.max(0.02, Math.min(1, Number(value))) : 0.8);

/** Bounds a fill record: whole bars, a 16th grid, and only known classes in range. */
export function fillShape(fill) {
  const bars = Math.max(1, Math.min(8, Math.floor(Number(fill?.bars)) || 1));
  const stepsPerBar = Math.max(1, Math.min(64, Math.floor(Number(fill?.stepsPerBar)) || STEPS_PER_BAR));
  const events = (Array.isArray(fill?.events) ? fill.events : [])
    .filter(event => Number.isFinite(Number(event?.step)) && FILL_CLASSES.includes(event?.cls));
  return { bars, stepsPerBar, totalSteps: bars * stepsPerBar, events };
}

/**
 * Start time of every step in seconds from the fill's start. The tempo is interpolated linearly from
 * `bpmFrom` to `bpmTo` per step, so the fill accelerates or slows smoothly. Returns `totalSteps + 1`
 * entries: index `bars * stepsPerBar` is the closing downbeat.
 */
export function stepTimes(fill, bpmFrom, bpmTo) {
  const { totalSteps, stepsPerBar } = fillShape(fill);
  const from = positive(bpmFrom) ? clampBpm(bpmFrom) : positive(bpmTo) ? clampBpm(bpmTo) : 120;
  const to = positive(bpmTo) ? clampBpm(bpmTo) : from;
  const times = [0];
  for (let step = 0; step < totalSteps; step += 1) {
    const bpm = from + (to - from) * (step / totalSteps);
    times.push(times[step] + (60 / bpm) * (4 / stepsPerBar));
  }
  return times;
}

function addEnvelope(ctx, peak, time, attack, decay) {
  const gain = ctx.createGain();
  const level = gain.gain;
  level.setValueAtTime(0.0001, time);
  level.linearRampToValueAtTime(Math.max(0.0002, peak), time + attack);
  level.exponentialRampToValueAtTime(Math.max(0.0001, peak * 0.02), time + attack + decay);
  return gain;
}

function noiseBuffer(ctx, seconds) {
  const rate = Number(ctx.sampleRate) || 44100;
  const length = Math.max(1, Math.ceil(rate * seconds));
  const buffer = ctx.createBuffer(1, length, rate);
  const data = buffer.getChannelData(0);
  for (let index = 0; index < length; index += 1) data[index] = Math.random() * 2 - 1;
  return buffer;
}

function noiseHit(ctx, destination, buffer, time, { peak, decay, type = 'highpass', hz = 6000, q = 0.7 }) {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const filter = ctx.createBiquadFilter();
  filter.type = type;
  filter.frequency.setValueAtTime(hz, time);
  filter.Q.setValueAtTime(q, time);
  const gain = addEnvelope(ctx, peak, time, 0.002, decay);
  source.connect(filter);
  filter.connect(gain);
  gain.connect(destination);
  source.start(time);
  source.stop(time + decay + 0.05);
  return time + decay + 0.05;
}

function toneHit(ctx, destination, time, { peak, decay, from, to = from, type = 'sine' }) {
  const source = ctx.createOscillator();
  source.type = type;
  source.frequency.setValueAtTime(from, time);
  if (to !== from) source.frequency.exponentialRampToValueAtTime(Math.max(20, to), time + Math.max(0.02, decay * 0.8));
  const gain = addEnvelope(ctx, peak, time, 0.004, decay);
  source.connect(gain);
  gain.connect(destination);
  source.start(time);
  source.stop(time + decay + 0.05);
  return time + decay + 0.05;
}

function voice(ctx, destination, cls, buffer, time, peak) {
  switch (cls) {
    case 'kick': return toneHit(ctx, destination, time, { peak, decay: 0.3, from: 150, to: 45 });
    case 'snare': {
      noiseHit(ctx, destination, buffer, time, { peak: peak * 0.7, decay: 0.18, type: 'bandpass', hz: 1800, q: 0.8 });
      return toneHit(ctx, destination, time, { peak: peak * 0.4, decay: 0.12, from: 190, to: 150, type: 'triangle' });
    }
    case 'hhClosed': return noiseHit(ctx, destination, buffer, time, { peak: peak * 0.45, decay: 0.05, hz: 7500 });
    case 'hhOpen': return noiseHit(ctx, destination, buffer, time, { peak: peak * 0.4, decay: 0.32, hz: 6500 });
    case 'tomLow': return toneHit(ctx, destination, time, { peak, decay: 0.3, from: 110, to: 70 });
    case 'tomMid': return toneHit(ctx, destination, time, { peak, decay: 0.26, from: 165, to: 105 });
    case 'tomHigh': return toneHit(ctx, destination, time, { peak, decay: 0.22, from: 225, to: 150 });
    case 'crash': return noiseHit(ctx, destination, buffer, time, { peak: peak * 0.55, decay: 1.4, hz: 5000 });
    case 'ride': {
      noiseHit(ctx, destination, buffer, time, { peak: peak * 0.3, decay: 0.9, type: 'bandpass', hz: 4200, q: 3 });
      return toneHit(ctx, destination, time, { peak: peak * 0.18, decay: 0.7, from: 620, to: 600, type: 'triangle' });
    }
    default: return time;
  }
}

/**
 * Schedules `fill` on `destination` starting at audio-context time `startTime`.
 * Returns `{ endTime, downbeatTime }`: `downbeatTime` is the closing crash (step `bars * stepsPerBar`),
 * where the incoming track's first downbeat belongs; `endTime` is when the last tail has decayed.
 */
export function scheduleFill(ctx, destination, startTime, fill, { bpmFrom, bpmTo, gain = 0.8 } = {}) {
  const shape = fillShape(fill);
  const times = stepTimes(fill, bpmFrom, bpmTo);
  const start = Math.max(0, Number(startTime) || 0);
  const downbeatTime = start + times[shape.totalSteps];
  if (!ctx || typeof ctx.createGain !== 'function') return { endTime: downbeatTime, downbeatTime };
  const out = ctx.createGain();
  out.gain.setValueAtTime(levelOf(gain), start);
  out.connect(destination);
  const buffer = noiseBuffer(ctx, 1.5);
  let endTime = downbeatTime;
  for (const event of shape.events) {
    const step = Math.round(Number(event.step));
    if (step < 0 || step > shape.totalSteps) continue;
    const hitEnd = voice(ctx, out, event.cls, buffer, start + times[step], levelOf(event.vel));
    if (hitEnd > endTime) endTime = hitEnd;
  }
  return { endTime, downbeatTime };
}
