/* global WorkerGlobalScope */
// Cuts a song into groove data, the way a lathe would. Runs in a worker so the page never waits.
//
// in:  { left, right, rate }                full-rate samples (44.1 kHz)
// out: { cut, env, samples, turns, ... }    see below, plus the samples handed back untouched
//
// cut: Int8 pairs (left wall, right wall), CUT_RATE a second. The actual sideways position of each wall.
// env: RGBA per 1/ENV_BINS of a turn: slope rms, left travel rms, right travel rms. What the eye sees from
//      a normal distance, where single wiggles are far smaller than a pixel.
const CUT_RATE = 11025;
const TURN_SECONDS = 60 / 45;
const TURN_SAMPLES = CUT_RATE * TURN_SECONDS; // 14,700 exactly
const ENV_BINS = 2048;

// Low-pass and keep every `step`-th sample (windowed sinc, so nothing above the new limit folds back).
function decimate(input, step) {
  const half = step * 5;
  const taps = new Float32Array((half * 2) + 1);
  let total = 0;
  for (let i = -half; i <= half; i += 1) {
    const x = i / step * 0.92;
    const sinc = i === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    taps[i + half] = sinc * (0.5 + (0.5 * Math.cos(Math.PI * i / (half + 1))));
    total += taps[i + half];
  }
  for (let i = 0; i < taps.length; i += 1) taps[i] /= total;
  const length = Math.floor(input.length / step);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const from = (i * step) - half;
    const first = Math.max(0, -from), last = Math.min(taps.length, input.length - from);
    let sum = 0;
    for (let j = first; j < last; j += 1) sum += input[from + j] * taps[j];
    output[i] = sum;
  }
  return output;
}

// A record is not cut flat: the RIAA curve holds bass back and lifts treble, so bass does not eat the
// space between grooves. In terms of where the wall sits that is one shelf, 318 µs down to 75 µs.
function riaaCut(samples) {
  const k = 2 * CUT_RATE, zero = 75e-6 * k, pole = 318e-6 * k;
  const b0 = (1 + zero) / (1 + pole), b1 = (1 - zero) / (1 + pole), a1 = (1 - pole) / (1 + pole);
  const drop = Math.exp(-2 * Math.PI * 20 / CUT_RATE); // nothing below 20 Hz reaches the cutter
  let x1 = 0, y1 = 0, slow = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const x = samples[i];
    const y = (b0 * x) + (b1 * x1) - (a1 * y1);
    x1 = x; y1 = y;
    slow = (drop * slow) + ((1 - drop) * y);
    samples[i] = y - slow;
  }
}

// The level that all but a few peaks stay under. The engineer sets this so neighbouring grooves never touch.
function peakLevel(left, right) {
  const bins = new Uint32Array(4096);
  for (const wall of [left, right]) for (let i = 0; i < wall.length; i += 1) bins[Math.min(4095, Math.abs(wall[i]) * 2048) | 0] += 1;
  let over = (left.length + right.length) * 0.0002, bin = 4095;
  while (bin > 0 && (over -= bins[bin]) > 0) bin -= 1;
  return Math.max(0.01, (bin + 1) / 2048);
}

export function cutGroove(left, right, rate) {
  const timings = {};
  let mark = performance.now();
  const lap = name => { const now = performance.now(); timings[name] = now - mark; mark = now; };

  const l = decimate(left, rate / CUT_RATE);
  const r = right === left ? l.slice() : decimate(right, rate / CUT_RATE);
  lap('resample');
  riaaCut(l); riaaCut(r);
  const level = peakLevel(l, r);
  lap('shape');

  const samples = l.length;
  const turns = samples / TURN_SAMPLES;
  const rows = Math.ceil(turns) + 1;
  const cut = new Int8Array(4096 * Math.ceil(samples / 4096) * 2);
  const sums = new Float32Array(rows * ENV_BINS * 3);
  const counts = new Uint16Array(rows * ENV_BINS);
  const gain = 1 / level, perSample = ENV_BINS / TURN_SAMPLES;
  let lastL = 0, lastR = 0;
  for (let i = 0; i < samples; i += 1) {
    const a = Math.max(-1, Math.min(1, l[i] * gain)), b = Math.max(-1, Math.min(1, r[i] * gain));
    cut[i * 2] = Math.round(a * 127); cut[(i * 2) + 1] = Math.round(b * 127);
    const bin = (i * perSample) | 0, da = a - lastL, db = b - lastR;
    sums[bin * 3] += ((da * da) + (db * db)) / 2;
    sums[(bin * 3) + 1] += a * a;
    sums[(bin * 3) + 2] += b * b;
    counts[bin] += 1;
    lastL = a; lastR = b;
  }
  // Slope is stored on a 0–0.5 scale (wall travel per sample).
  const env = new Uint8Array(rows * ENV_BINS * 4);
  for (let bin = 0; bin < counts.length; bin += 1) {
    const n = counts[bin] || 1;
    env[bin * 4] = Math.min(255, Math.sqrt(sums[bin * 3] / n) * 510);
    env[(bin * 4) + 1] = Math.min(255, Math.sqrt(sums[(bin * 3) + 1] / n) * 255);
    env[(bin * 4) + 2] = Math.min(255, Math.sqrt(sums[(bin * 3) + 2] / n) * 255);
    env[(bin * 4) + 3] = 255;
  }
  lap('cut');
  return { cut, env, rows, samples, turns, level, timings };
}

export { CUT_RATE, TURN_SAMPLES, TURN_SECONDS, ENV_BINS };

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = ({ data }) => {
    const groove = cutGroove(data.left, data.right, data.rate);
    const back = [data.left.buffer];
    if (data.right !== data.left) back.push(data.right.buffer);
    self.postMessage({ ...groove, left: data.left, right: data.right, id: data.id }, [groove.cut.buffer, groove.env.buffer, ...back]);
  };
}
