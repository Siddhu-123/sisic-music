import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fine, isStop, nextStop, withStops } from './detents.js';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test('the lever rests on a stop until pushed well past it', () => {
  for (const position of [-0.0033, 0, 0.0033]) near(withStops(position, 0.08), 0);
  near(withStops(0.0233, 0.08), 0.02);
  near(withStops(0.0467, 0.16), 0.04);
});

test('positions between two stops can be reached, in order, up to the ends', () => {
  let last = -1;
  for (let position = -0.1; position <= 0.1; position += 0.0005) {
    const value = withStops(position, 0.08);
    assert.ok(value >= last - 1e-9 && Math.abs(value) <= 0.08 + 1e-9);
    last = value;
  }
  assert.ok(!isStop(withStops(0.0145, 0.08), 0.08));
});

test('a held lever moves in tenths of a percent', () => {
  near(fine(0.02, 0.01, 0.08), 0.021);
  near(fine(0.08, 0.05, 0.08), 0.08);
});

test('the arrow keys step from stop to stop', () => {
  near(nextStop(0, 1, 0.08), 0.01); near(nextStop(0.013, -1, 0.08), 0.01);
  near(nextStop(0.013, 1, 0.08), 0.02); near(nextStop(0.16, 1, 0.16), 0.16); near(nextStop(0.01, -1, 0.08), 0);
});
