// How a cover is turned over and back, and how its back is looked at up close.
const smooth = part => part * part * (3 - (2 * part));
const land = part => 1 - ((1 - part) ** 3);
const STEPS = 30;

/**
 * The way of the cover from its place to the middle of the screen, back up, as keyframes for its front, its back and the
 * layer they move in. `place` is the cover on the page, `card` the square it becomes, `deck` the player. Where the player
 * stands in front of the cover, the cover first comes up from behind it, and going back it is held above the player and
 * let down behind it: `behind` cuts the layer off along the player's top edge for that part of the way.
 */
export function coverTurn({ place, card, deck, backwards = false }) {
  const covered = deck && deck.top < place.bottom && deck.top > place.top && deck.left < place.right && deck.right > place.left;
  const across = (place.left + place.right - card.left - card.right) / 2, down = (place.top + place.bottom - card.top - card.bottom) / 2;
  const size = (place.right - place.left) / (card.right - card.left), rise = covered ? place.bottom - deck.top + 10 : 0;
  const lift = covered ? (backwards ? 340 : 260) : 0, turn = backwards ? 480 : 600, duration = lift + turn;
  // `turned` and `lifted` run from 0 at its place to 1; going back the same way is walked from the end, at its own pace.
  const pose = (turned, lifted) => {
    const x = across * (1 - turned), y = (down - (rise * lifted)) * (1 - turned);
    return `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) perspective(1600px)`;
  };
  const frames = { front: [], back: [], behind: [], duration };
  const add = (offset, turned, lifted) => {
    const at = pose(turned, lifted), scale = `scale(${(size + ((1 - size) * turned)).toFixed(4)})`, shown = turned < 0.5;
    frames.front.push({ offset, transform: `${at} rotateY(${(180 * turned).toFixed(2)}deg) ${scale}`, opacity: shown ? 1 : 0 });
    frames.back.push({ offset, transform: `${at} rotateY(${(180 * (turned - 1)).toFixed(2)}deg) ${scale}`, opacity: shown ? 0 : 1 });
  };
  const part = lift / duration, last = backwards ? 1 - part : 1;
  if (backwards) {
    for (let step = 0; step <= STEPS; step += 1) add((step / STEPS) * last, 1 - smooth(step / STEPS), 1);
    for (let step = 1; lift && step <= STEPS / 2; step += 1) add(last + ((step / (STEPS / 2)) * part), 0, 1 - smooth(step / (STEPS / 2)));
  } else {
    for (let step = 0; lift && step < STEPS / 2; step += 1) add((step / (STEPS / 2)) * part, 0, smooth(step / (STEPS / 2)));
    for (let step = 0; step <= STEPS; step += 1) add(part + ((step / STEPS) * (1 - part)), land(step / STEPS), 1);
  }
  // The sides change places edge-on, in no time at all.
  for (const side of [frames.front, frames.back]) {
    const swap = side.findIndex((frame, index) => index > 0 && frame.opacity !== side[index - 1].opacity);
    if (swap > 0) side.splice(swap, 0, { ...side[swap], opacity: side[swap - 1].opacity });
  }
  if (covered) {
    const cut = `inset(-200vh -100vw ${(card.bottom - deck.top).toFixed(1)}px -100vw)`, open = 'inset(-200vh -100vw -200vh -100vw)', at = backwards ? last : part;
    const [first, then] = backwards ? [open, cut] : [cut, open];
    frames.behind = [{ offset: 0, clipPath: first }, { offset: at, clipPath: first }, { offset: at, clipPath: then }, { offset: 1, clipPath: then }];
  }
  return frames;
}

// The two columns of print on the back: their middles, in parts of its width.
const COLUMNS = [0.312, 0.76];
/** How much larger the back is held up close: a column as wide as the cover on a phone, large print on a big screen. */
export const closeUp = width => Math.max(1.6, Math.min(2.25, 18 / (width * 0.015)));
/**
 * The part of the back seen up close with a finger at `x`, `y` (0 to 1 over the cover): its left and top edge, 0 to 1. It
 * rests on a column while the finger is over it, and is at the very edge before the finger is, so the hand hides no line.
 */
export function closeUpPlace(x, y, zoom) {
  const most = 1 - (1 / zoom), [left, right] = COLUMNS.map(middle => Math.max(0, Math.min(most, middle - (0.5 / zoom))));
  const stops = [[0.04, 0], [0.14, left], [0.42, left], [0.58, right], [0.86, right], [0.96, most]];
  const next = stops.findIndex(([at]) => x <= at);
  const [[from, a], [to, b]] = next < 0 ? [stops.at(-1), [2, most]] : next === 0 ? [[-1, 0], stops[0]] : [stops[next - 1], stops[next]];
  return { x: a + ((b - a) * Math.min(1, (x - from) / (to - from))), y: most * Math.max(0, Math.min(1, (y - 0.08) / 0.76)) };
}
