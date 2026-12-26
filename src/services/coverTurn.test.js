import test from 'node:test';
import assert from 'node:assert/strict';
import { closeUp, closeUpPlace, coverTurn } from './coverTurn.js';

const rect = (left, top, width, height = width) => ({ left, top, right: left + width, bottom: top + height });
const phone = { place: rect(29, 62, 292), card: rect(0, 191, 402), deck: rect(8, 252, 386, 592) };
const desktop = { place: rect(-226, 130, 522), card: rect(340, 26, 760), deck: rect(336, 91, 768, 696) };
const poses = frames => frames.map(({ offset, transform, opacity }) => {
  const [x, y, turn, size] = transform.match(/translate\((\S+)px, (\S+)px\) .*rotateY\((\S+)deg\) scale\((\S+)\)/).slice(1).map(Number);
  return { offset, x, y, turn, size, opacity };
});
// Where the lower edge of the flat cover is on the page.
const bottom = ({ card }, { y, size }) => ((card.top + card.bottom) / 2) + y + ((size * (card.bottom - card.top)) / 2);

test('the cover starts and ends exactly in its place on the page', () => {
  for (const at of [phone, desktop]) {
    const out = poses(coverTurn(at).front), back = poses(coverTurn({ ...at, backwards: true }).front);
    for (const pose of [out[0], back.at(-1)]) {
      assert.ok(Math.abs(bottom(at, pose) - at.place.bottom) < 0.1);
      assert.ok(Math.abs(pose.size - ((at.place.right - at.place.left) / (at.card.right - at.card.left))) < 0.001);
      assert.equal(pose.turn, 0);
    }
    for (const pose of [out.at(-1), back[0]]) assert.deepEqual([pose.x, pose.y, pose.size, pose.turn], [0, 0, 1, 180]);
  }
});

test('going back it is above the player before it is let down behind it', () => {
  const { front, behind, duration } = coverTurn({ ...phone, backwards: true });
  const slips = behind[1].offset, above = poses(front).filter(pose => pose.offset >= slips - 0.001);
  assert.ok(duration <= 900);
  assert.ok(bottom(phone, above[0]) < phone.deck.top, 'clear of the player when it goes behind');
  assert.equal(above[0].turn, 0);
  above.forEach((pose, index) => assert.ok(index === 0 || pose.y >= above[index - 1].y, 'only down from there'));
  assert.equal(behind[0].clipPath, behind[1].clipPath);
  assert.match(behind[2].clipPath, new RegExp(`100vw ${phone.card.bottom - phone.deck.top}`));
});

test('coming out it is behind the player until it is above it', () => {
  const { front, behind } = coverTurn(phone);
  const first = poses(front).findIndex(pose => pose.offset >= behind[1].offset - 0.001);
  assert.ok(bottom(phone, poses(front)[first]) < phone.deck.top);
  assert.match(behind[0].clipPath, /100vw 341/);
});

test('beside the player there is nothing to go around', () => {
  assert.deepEqual(coverTurn(desktop).behind, []);
  assert.deepEqual(coverTurn({ ...desktop, deck: undefined }).behind, []);
});

test('one side shows at a time, and they change places edge-on', () => {
  for (const backwards of [false, true]) {
    const { front, back } = coverTurn({ ...phone, backwards });
    front.forEach((frame, index) => {
      assert.equal(frame.opacity + back[index].opacity, 1);
      assert.ok(index === 0 || frame.offset >= front[index - 1].offset);
    });
    const swap = front.findIndex((frame, index) => index && frame.opacity !== front[index - 1].opacity);
    assert.equal(front[swap].offset, front[swap - 1].offset);
  }
});

test('held, every part of the back can be brought into view, and a column stands still', () => {
  for (const width of [320, 402, 760]) {
    const zoom = closeUp(width), seen = 1 / zoom;
    assert.ok(zoom >= 1.6 && zoom <= 2.25);
    assert.deepEqual(closeUpPlace(0, 0, zoom), { x: 0, y: 0 });
    const far = closeUpPlace(1, 1, zoom);
    assert.ok(Math.abs(far.x + seen - 1) < 1e-9 && Math.abs(far.y + seen - 1) < 1e-9);
    assert.equal(closeUpPlace(0.2, 0.5, zoom).x, closeUpPlace(0.4, 0.5, zoom).x);
    assert.equal(closeUpPlace(0.6, 0.5, zoom).x, closeUpPlace(0.8, 0.5, zoom).x);
    let last = 0;
    for (let x = -0.2; x <= 1.2; x += 0.01) { const at = closeUpPlace(x, 0.5, zoom).x; assert.ok(at >= last && at - last < 0.04); last = at; }
  }
});
