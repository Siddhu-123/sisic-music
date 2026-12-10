import test from 'node:test';
import assert from 'node:assert/strict';
import { FILL_CLASSES, scheduleFill, stepTimes } from './djFillSynth.js';

const fill = (bars, events = []) => ({ bars, stepsPerBar: 16, events });
const gaps = times => times.slice(1).map((time, index) => time - times[index]);

function fakeContext() {
  const created = { gains: 0, oscillators: 0, filters: 0, buffers: 0, sources: 0, starts: [] };
  const param = () => ({
    value: 0,
    setValueAtTime() { return this; },
    linearRampToValueAtTime() { return this; },
    exponentialRampToValueAtTime() { return this; },
    cancelScheduledValues() { return this; },
  });
  const node = extra => ({ connect: () => {}, disconnect: () => {}, ...extra });
  return {
    sampleRate: 48000,
    currentTime: 0,
    destination: {},
    created,
    createGain: () => { created.gains += 1; return node({ gain: param() }); },
    createOscillator: () => {
      created.oscillators += 1;
      return node({ type: 'sine', frequency: param(), start: time => created.starts.push(time), stop: () => {} });
    },
    createBiquadFilter: () => { created.filters += 1; return node({ type: 'lowpass', frequency: param(), Q: param(), gain: param() }); },
    createBuffer: (channels, length) => {
      created.buffers += 1;
      const data = new Float32Array(length);
      return { length, numberOfChannels: channels, getChannelData: () => data };
    },
    createBufferSource: () => {
      created.sources += 1;
      return node({ buffer: null, start: time => created.starts.push(time), stop: () => {} });
    },
  };
}

test('step times hold a constant tempo exactly', () => {
  const times = stepTimes(fill(1), 120, 120);
  assert.equal(times.length, 17);
  gaps(times).forEach(gap => assert.ok(Math.abs(gap - 0.125) < 1e-12, `expected 0.125 s per 16th, got ${gap}`));
  assert.ok(Math.abs(times[16] - 2) < 1e-12, `one 120 bpm bar is 2 s, got ${times[16]}`);
});

test('a fill that speeds up gets shorter steps, and slows down for a ramp the other way', () => {
  const up = stepTimes(fill(1), 120, 140);
  const upGaps = gaps(up);
  assert.ok(Math.abs(upGaps[0] - 0.125) < 1e-12, 'the first step is at the from tempo');
  assert.ok(Math.abs(upGaps[15] - 240 / (138.75 * 16)) < 1e-12, `the last step is near the to tempo, got ${upGaps[15]}`);
  upGaps.forEach((gap, index) => { if (index) assert.ok(gap < upGaps[index - 1], 'every step is shorter than the one before'); });
  assert.ok(up[16] > 1.8 && up[16] < 2, `faster than a 120 bpm bar, got ${up[16]}`);

  const down = stepTimes(fill(1), 140, 120);
  const downGaps = gaps(down);
  downGaps.forEach((gap, index) => { if (index) assert.ok(gap > downGaps[index - 1], 'every step is longer than the one before'); });
  assert.ok(Math.abs(downGaps[0] - 240 / (140 * 16)) < 1e-12, 'the first step is at the from tempo');
  assert.ok(downGaps[0] < 0.125 && downGaps[15] > 0.12, 'it eases from 140 bpm towards 120');
  assert.ok(down[16] < 2, `never slower than a 120 bpm bar, got ${down[16]}`);
});

test('two bars keep the tempo path across the whole fill and close on the downbeat', () => {
  const times = stepTimes(fill(2), 130, 130);
  assert.equal(times.length, 33);
  assert.ok(Math.abs(times[32] - (32 * 240) / (130 * 16)) < 1e-12);
  assert.deepEqual(stepTimes({ bars: 0, stepsPerBar: 0 }, 0, 0).slice(0, 2), [0, 0.125], 'a malformed fill falls back to one 120 bpm bar');
});

test('scheduleFill voices every class and returns the closing crash and the tail end', () => {
  const ctx = fakeContext();
  const events = FILL_CLASSES.map((cls, index) => ({ step: index, cls, vel: 1 }));
  const grid = fill(1, [...events, { step: 16, cls: 'crash', vel: 1 }, { step: 99, cls: 'kick', vel: 1 }]);
  const result = scheduleFill(ctx, ctx.destination, 5, grid, { bpmFrom: 120, bpmTo: 120 });

  assert.ok(Math.abs(result.downbeatTime - 7) < 1e-12, `the crash lands two seconds after the start, got ${result.downbeatTime}`);
  assert.ok(result.endTime > result.downbeatTime, 'the crash rings past the downbeat');
  assert.equal(ctx.created.gains, 13, 'one master gain, one envelope per hit, two for the layered snare and ride, and the off-grid kick dropped');
  assert.ok(ctx.created.oscillators >= 5 && ctx.created.sources >= 5, 'tonal and noise voices both play');
  assert.ok(ctx.created.starts.every(time => time >= 5), 'nothing is scheduled before the start time');
});

test('scheduleFill without a usable context still reports its timing', () => {
  const result = scheduleFill({}, null, 1, fill(1), { bpmFrom: 120, bpmTo: 120 });
  assert.ok(Math.abs(result.downbeatTime - 3) < 1e-12);
  assert.equal(result.endTime, result.downbeatTime);
});
