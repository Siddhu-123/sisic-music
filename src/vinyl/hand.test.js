import test from 'node:test';
import assert from 'node:assert/strict';
import { createHand } from './hand.js';

const MOTOR = 0.75;
// A finger on a record 220 pixels wide: whole pixels, sixty reports a second, a few milliseconds late.
function turn(speedAt, { seconds = 3, every = 1000 / 60, start = 5, turns = 100 } = {}) {
  const hand = createHand(start, 0, turns), seen = [];
  let angle = 0, before = 0, next = 0;
  for (let at = 0; at < seconds * 1000; at += 1) {
    angle += speedAt(at / 1000) / 1000;
    if (at < next) continue;
    next += every;
    const around = Math.atan2(Math.round(110 * Math.sin(angle * 2 * Math.PI)), Math.round(110 * Math.cos(angle * 2 * Math.PI))) / (2 * Math.PI);
    const moved = around - before;
    before = around;
    hand.move(moved - Math.round(moved), at);
    seen.push({ at, truth: start + angle, ...hand.read(at + 3 + (seen.length % 4), MOTOR) });
  }
  return { hand, seen };
}

test('a finger turning at about the speed of the motor plays the song at exactly its own speed', () => {
  for (const pace of [0.85, 1, 1.15]) {
    const { seen } = turn(t => MOTOR * pace * (1 + (0.2 * Math.sin(t * 5))));
    const late = seen.filter(read => read.at > 1500);
    assert.ok(late.every(read => read.rides && read.speed === MOTOR), `pace ${pace}`);
  }
});

test('any other speed is followed without the steps of the finger being heard', () => {
  const { seen } = turn(() => MOTOR * 2);
  const late = seen.filter(read => read.at > 500);
  assert.ok(late.every(read => !read.rides && Math.abs((read.speed / (MOTOR * 2)) - 1) < 0.08));
  assert.ok(late.every(read => Math.abs(read.place - read.truth) < 0.03));
});

test('the record stops with the finger, turns back with it and leaves the motor when it slows down', () => {
  const { hand, seen } = turn(t => (t < 1.5 ? MOTOR : -MOTOR), { seconds: 2.5 });
  assert.ok(seen.some(read => read.rides));
  assert.ok(seen.filter(read => read.at > 1700).every(read => !read.rides && read.speed < -0.6));
  const { place } = hand.read(2540, MOTOR);
  assert.equal(hand.read(2700, MOTOR).speed, 0);
  assert.ok(Math.abs(hand.read(2700, MOTOR).place - place) < 0.03);
});

test('the record does not turn past the ends of the song', () => {
  const { seen } = turn(() => -2, { seconds: 1, start: 0.5 });
  assert.equal(Math.min(...seen.map(read => read.place)), 0);
});

test('the first touch does not fling the record, also near the start of the song', () => {
  const hand = createHand(4, 1000, 200);
  let place = 4;
  for (let i = 0; i < 12; i += 1) {
    hand.move(-0.02, 999.9 + (i * 8)); // the first report is as old as the grab itself
    const now = hand.read(1000 + (i * 8), 0.75);
    assert.ok(Math.abs(now.place - (4 - (0.02 * (i + 1)))) < 0.03, `${now.place} after ${i + 1} reports`);
    assert.ok(now.speed > -4 && now.speed <= 0, `speed ${now.speed}`);
    place = now.place;
  }
  assert.ok(place < 3.8);
});
