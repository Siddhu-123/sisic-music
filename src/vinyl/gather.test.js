import assert from 'node:assert/strict';
import test from 'node:test';
import { gatherSpeed } from './gather.js';

test('a record standing still gathers the speed of its song without a jump and ends exactly on it', () => {
  const speed = 0.75, start = { angle: 3.27 };
  assert.ok(Math.abs(gatherSpeed(start, 3, 0, 0) - 0.27) < 1e-9); // waits where it is
  let last = 3.27, pace = 0;
  for (let ms = 0; ms <= 1000; ms += 10) {
    const exact = 3 + (speed * ms / 1000), angle = exact + gatherSpeed(start, exact, speed, ms);
    const step = (angle - last) * 100;
    assert.ok(step >= pace - 1e-6 && step <= speed + 1e-6, `at ${ms} ms`);
    last = angle; pace = step;
  }
  assert.ok(Math.abs(last - 3.75) < 1e-9);
});

test('a song that gathers speed itself takes its record along', () => {
  assert.equal(gatherSpeed({ angle: 3 }, 3.01, 0.2, 0), 0);
});
