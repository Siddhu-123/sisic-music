import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignedLength, angleForPlace, createArm, headshellAngle, placeOfRadius, placeUnderNeedle, radiusOfPlace, trackingError } from './arm.js';
import { DISC } from './disc.js';

const arm = createArm({ pivot: { x: 835, y: 215 }, centre: { x: 395, y: 390 }, length: 500, radius: 333 });

test('the needle stands at the asked radius, on the end of the rigid arm', () => {
  for (const share of [DISC.outer, 0.8, 0.6, DISC.inner]) {
    const [x, y] = arm.needleAt(share);
    assert.ok(Math.abs(Math.hypot(x, y) - share) < 1e-9);
    assert.ok(Math.abs(Math.hypot((x * 333) + 395 - 835, (y * 333) + 390 - 215) - 500) < 1e-6);
    assert.ok(Math.abs(arm.radiusAt(arm.bearingAt(share)) - share) < 1e-9);
  }
});

test('the song starts at the rim, ends at the run-out, and the maths runs both ways', () => {
  assert.equal(radiusOfPlace(0, 180), DISC.outer);
  assert.ok(Math.abs(radiusOfPlace(180, 180) - DISC.inner) < 1e-12);
  assert.ok(Math.abs(placeOfRadius(radiusOfPlace(71.3, 180), 180) - 71.3) < 1e-9);
});

test('a lowered needle meets the groove that is passing under it', () => {
  for (const angle of [0.1, 0.45, 0.99, 53.2]) {
    const place = placeUnderNeedle(arm, 60, 180, angle);
    assert.ok(Math.abs(place - 60) <= 0.51);
    const off = angleForPlace(arm, place, 180) - angle;
    assert.ok(Math.abs(off - Math.round(off)) < 0.002);
  }
});

test('an aligned needle lies along the groove from the first note to the last', () => {
  // The spindle and pivot as drawn on the wide deck and on a phone's, in shares of the record.
  for (const distance of [1.422, 1.513]) {
    const length = alignedLength(distance, 1), drawn = 24.3 * Math.PI / 180;
    assert.ok(length > distance, 'the needle reaches past the spindle, as on a real arm');
    assert.ok(Math.abs(headshellAngle(length, 1) - drawn) < 0.02);
    for (let share = DISC.inner; share <= DISC.outer; share += 0.01) assert.ok(Math.abs(trackingError(distance, length, 1, share, drawn)) < 0.04);
  }
});
