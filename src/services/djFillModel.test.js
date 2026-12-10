import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { CLASSES, STEPS_PER_BAR, VELOCITY_LEVELS, generateFill } from './djFillModel.js';

const SNARE_OR_TOM = new Set(['snare', 'tomLow', 'tomMid', 'tomHigh']);
const HIHAT = new Set(['hhClosed', 'hhOpen']);

test('first 2-bar inference in a fresh process runs in under 50 ms', () => {
  const modelUrl = new URL('./djFillModel.js', import.meta.url).href;
  const script = `
    import { performance } from 'node:perf_hooks';
    const { generateFill } = await import(process.env.DJ_FILL_MODEL_URL);
    const t0 = performance.now();
    const first = generateFill({ bars: 2, style: 'rock', bpmFrom: 92, bpmTo: 128, seed: 1 });
    const firstMs = performance.now() - t0;
    const t1 = performance.now();
    const second = generateFill({ bars: 2, style: 'funk', bpmFrom: 98, bpmTo: 124, seed: 2 });
    const secondMs = performance.now() - t1;
    console.log(JSON.stringify({ firstBars: first.bars, secondBars: second.bars, firstMs, secondMs }));
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, DJ_FILL_MODEL_URL: modelUrl },
  });
  const result = JSON.parse(stdout.trim());
  assert.equal(result.firstBars, 2);
  assert.equal(result.secondBars, 2);
  assert.ok(result.firstMs < 50, `expected first 2-bar call < 50 ms, got ${result.firstMs.toFixed(2)} ms`);
  assert.ok(result.secondMs < 50, `expected warm 2-bar call < 50 ms, got ${result.secondMs.toFixed(2)} ms`);
});

test('warm 2-bar inference runs in under 50 ms', () => {
  generateFill({ bars: 2, style: 'rock', bpmFrom: 92, bpmTo: 128, seed: 1 });
  const t0 = performance.now();
  const out = generateFill({ bars: 2, style: 'funk', bpmFrom: 98, bpmTo: 124, seed: 2 });
  const elapsedMs = performance.now() - t0;
  assert.equal(out.bars, 2);
  assert.ok(elapsedMs < 50, `expected 2-bar inference < 50 ms after warm-up, got ${elapsedMs.toFixed(2)} ms`);
});

test('generateFill is deterministic per seed and differs across seeds', () => {
  const opts = { bars: 2, style: 'rock', bpmFrom: 92, bpmTo: 128, seed: 42, temperature: 0.9 };
  const a = generateFill(opts);
  const b = generateFill(opts);
  const c = generateFill({ ...opts, seed: 43 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.events, c.events);
});

test('output schema, classes, steps, velocities, density, and closing crash are valid', () => {
  for (const style of ['rock', 'funk', 'hiphop', 'jazz', 'dance', 'pop', 'unknown']) {
    for (const bars of [1, 2]) {
      const res = generateFill({ bars, style, bpmFrom: 95, bpmTo: 126, seed: 3 });
      assert.equal(res.bars, bars);
      assert.equal(res.stepsPerBar, STEPS_PER_BAR);
      assert.ok(Array.isArray(res.events));

      const closingCrash = res.events.find(e => e.step === bars * STEPS_PER_BAR && e.cls === 'crash');
      assert.ok(closingCrash, `missing closing crash at step ${bars * STEPS_PER_BAR}`);
      assert.equal(closingCrash.vel, 1);

      let prevStep = -1;
      for (const ev of res.events) {
        assert.ok(Number.isInteger(ev.step) && ev.step >= 0 && ev.step <= bars * STEPS_PER_BAR);
        assert.ok(ev.step >= prevStep, 'events must be sorted by step');
        prevStep = ev.step;
        assert.ok(CLASSES.includes(ev.cls), `unexpected class ${ev.cls}`);
        assert.ok(Number.isFinite(ev.vel) && ev.vel > 0 && ev.vel <= 1, `invalid velocity ${ev.vel}`);
      }

      for (let bar = 0; bar < bars; bar += 1) {
        const start = bar * STEPS_PER_BAR;
        const hits = res.events.filter(e => e.step >= start && e.step < start + STEPS_PER_BAR).length;
        assert.ok(hits >= 2 && hits <= 40, `${style} bar ${bar} density ${hits} out of [2, 40]`);
      }
    }
  }
});

test('generated fills sound like fills with snare/tom activity toward the end', () => {
  for (const style of ['rock', 'funk', 'hiphop', 'jazz', 'dance', 'pop']) {
    for (const bars of [1, 2]) {
      for (const seed of [1, 2, 3]) {
        const res = generateFill({ bars, style, bpmFrom: 92, bpmTo: 128, seed, temperature: 0.9 });
        const fillEvents = res.events.filter(e => e.step < bars * STEPS_PER_BAR);
        const snareTom = fillEvents.filter(e => SNARE_OR_TOM.has(e.cls));
        const hihat = fillEvents.filter(e => HIHAT.has(e.cls));
        const lateSnareTom = snareTom.filter(e => e.step >= bars * STEPS_PER_BAR - 8);
        const lastBarHits = fillEvents.filter(e => e.step >= (bars - 1) * STEPS_PER_BAR).length;

        assert.ok(lastBarHits >= 5, `${style} bars=${bars} seed=${seed} too sparse (${lastBarHits} hits)`);
        assert.ok(
          snareTom.length > hihat.length || (snareTom.length === hihat.length && lateSnareTom.length >= 2),
          `${style} bars=${bars} seed=${seed} looks like hi-hat groove (hh=${hihat.length}, st=${snareTom.length})`,
        );
        assert.ok(
          lateSnareTom.length >= 2,
          `${style} bars=${bars} seed=${seed} lacks snare/tom run at end (${lateSnareTom.length})`,
        );
      }
    }
  }
});

test('accepts custom/sparse contexts, defaults only on omitted/null, and validates arguments', () => {
  const omitted = generateFill({ bars: 1, style: 'rock', bpmFrom: 92, bpmTo: 128, seed: 1, temperature: 0 });
  const explicitNull = generateFill({
    bars: 1, style: 'rock', bpmFrom: 92, bpmTo: 128, context: null, seed: 1, temperature: 0,
  });
  assert.deepEqual(explicitNull, omitted);

  const silentBar = generateFill({
    bars: 1, style: 'rock', bpmFrom: 92, bpmTo: 128, context: [], seed: 1, temperature: 0,
  });
  const sparseLowTom = generateFill({
    bars: 1, style: 'rock', bpmFrom: 92, bpmTo: 128, context: [{ step: 7, cls: 'tomLow' }], seed: 1, temperature: 0,
  });
  assert.notDeepEqual(silentBar.events, omitted.events);
  assert.notDeepEqual(sparseLowTom.events, omitted.events);

  const groove = [
    { step: 0, cls: 'kick' }, { step: 0, cls: 'hhClosed' },
    { step: 2, cls: 'hhClosed' },
    { step: 4, cls: 'snare' }, { step: 4, cls: 'hhClosed' },
    { step: 6, cls: 'hhClosed' },
    { step: 8, cls: 'kick' }, { step: 8, cls: 'hhClosed' },
    { step: 10, cls: 'hhClosed' },
    { step: 12, cls: 'snare' }, { step: 12, cls: 'hhClosed' },
    { step: 14, cls: 'hhClosed' },
  ];
  const out = generateFill({ bars: 1, style: 'rock', bpmFrom: 100, bpmTo: 125, context: groove, seed: 7 });
  assert.equal(out.bars, 1);
  assert.ok(out.events.some(e => e.step === 16 && e.cls === 'crash'));

  assert.throws(() => generateFill({ bars: 3, bpmTo: 120 }), RangeError);
  assert.throws(() => generateFill({ bars: 1, bpmTo: 0 }), TypeError);
  assert.throws(() => generateFill({ bars: 1, bpmTo: Number.NaN }), TypeError);
  assert.throws(() => generateFill({ bars: 1, bpmTo: 120, context: 'rock' }), TypeError);
});

test('greedy temperature=0 matches committed 1- and 2-bar Python parity fixtures', () => {
  const parityUrl = new URL('./djFillParity.json', import.meta.url);
  assert.ok(fs.existsSync(parityUrl), 'missing committed parity fixture src/services/djFillParity.json');
  const fixtures = JSON.parse(fs.readFileSync(parityUrl, 'utf8'));
  assert.ok(Array.isArray(fixtures) && fixtures.length >= 2, 'expected multiple parity fixtures');
  assert.ok(fixtures.some(f => f.bars === 1), 'expected at least one 1-bar parity fixture');
  assert.ok(fixtures.some(f => f.bars === 2), 'expected at least one 2-bar parity fixture');
  assert.ok(
    new Set(fixtures.map(f => JSON.stringify(f.context))).size >= 2,
    'expected distinct contexts across parity fixtures',
  );

  for (const fx of fixtures) {
    const totalSteps = fx.bars * STEPS_PER_BAR;
    assert.equal(fx.steps.length, totalSteps, `${fx.name} step count`);

    const res = generateFill({
      bars: fx.bars,
      style: fx.style,
      bpmFrom: fx.bpmFrom,
      bpmTo: fx.bpmTo,
      context: fx.context,
      seed: 1,
      temperature: 0,
    });
    assert.equal(res.bars, fx.bars, `${fx.name} bars`);

    const masks = new Array(totalSteps).fill(0);
    const vels = Array.from({ length: totalSteps }, () => []);
    const closing = [];
    for (const ev of res.events) {
      if (ev.step >= totalSteps) {
        closing.push(ev);
        continue;
      }
      const cls = CLASSES.indexOf(ev.cls);
      assert.ok(cls >= 0, `${fx.name} unknown class ${ev.cls}`);
      masks[ev.step] |= 1 << cls;
      vels[ev.step].push([cls, Math.round(ev.vel * VELOCITY_LEVELS)]);
    }
    for (const stepVels of vels) stepVels.sort((a, b) => a[0] - b[0]);

    assert.deepEqual(masks, fx.steps.map(s => s.token), `${fx.name} masks`);
    assert.deepEqual(vels, fx.steps.map(s => s.vel), `${fx.name} velocities`);
    assert.deepEqual(
      closing,
      [{ step: totalSteps, cls: 'crash', vel: 1 }],
      `${fx.name} must end with exactly one closing crash at step ${totalSteps}`,
    );
  }
});
