import test from 'node:test';
import assert from 'node:assert/strict';
import { levelFactor } from './loudnessLevel.js';

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);

test('turns a loud song down to -14 LUFS', () => {
  close(levelFactor(-8), 10 ** (-6 / 20));
});

test('leaves songs at or below the target untouched', () => {
  assert.equal(levelFactor(-14), 1);
  assert.equal(levelFactor(-20), 1);
});

test('caps the cut at 12 dB', () => {
  close(levelFactor(5), 10 ** (-12 / 20));
});

test('returns 1 for unknown loudness', () => {
  for (const value of [undefined, null, '', 'abc']) assert.equal(levelFactor(value), 1);
});
