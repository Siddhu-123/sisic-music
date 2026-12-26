// The change of a record as a hand does it: the old one off, the next one out of its cover and onto the platter.
// Pressing Start, bringing the arm over and gathering speed follow in Turntable.jsx, at the times given back here.
const AWAY_MS = 240;
const SHOWN = 0.38; // how far the record stands out of the cover that brings it, in cover heights

const middle = box => ({ x: box.left + (box.width / 2), y: box.top + (box.height / 2) });
const by = ({ x, y }) => `${x}px ${y}px`;

/**
 * `record` is the next record at its place on the platter, `leaving` the old one on top of it, `cover` the next song's
 * sleeve and `lastCover` a copy of the old one, `deck` the turntable. `thrown` is how far a hand had already carried the
 * old one. On a phone the sleeve stands behind the deck, so it comes down in front with the record and goes back;
 * elsewhere the record slides out. `covered`: the words lie over the whole deck, so only the covers are seen to change.
 */
export function changeRecord({ record, leaving, cover, lastCover, deck, stacked, covered, thrown = { x: 0, y: 0 } }) {
  const moves = [], to = middle(record.getBoundingClientRect()), wide = record.offsetWidth, box = cover?.getBoundingClientRect();
  const play = (element, frames, options) => { const move = element.animate(frames, { fill: 'backwards', ...options }); moves.push(move); return move; };
  const done = landed => ({ landed, cancel: () => { moves.forEach(move => move.cancel()); lastCover?.remove(); } });
  const off = { duration: AWAY_MS, easing: 'cubic-bezier(.5,0,.9,.6)', fill: 'forwards' };
  const down = 'cubic-bezier(.35,0,.25,1)', shadow = '0 3cqw 5cqw rgba(0, 0, 0, .5)';

  if (!covered && (stacked || !box?.width)) play(leaving, [{ translate: by(thrown) }, { translate: by({ x: thrown.x > 0 ? wide * 1.5 : wide * -1.5, y: thrown.y }) }], off);
  if (!box?.width) { // the sleeve is put away while the words are open
    play(record, [{ translate: `0 ${wide * -0.4}px`, opacity: 0, easing: down }, { opacity: 1, offset: 0.4 }, { translate: '0 0' }], { duration: 380, delay: 120 });
    return done(520);
  }
  const from = middle(box);
  if (lastCover) {
    lastCover.querySelector('[id]')?.removeAttribute('id');
    lastCover.inert = true;
    Object.assign(lastCover.style, { position: 'absolute', left: `${cover.offsetLeft}px`, top: `${cover.offsetTop}px` });
    cover.before(lastCover);
    play(lastCover, [{}, stacked ? { translate: '-130% 0' } : {}], off).onfinish = () => lastCover.remove();
  }
  if (covered) {
    play(cover, [{ translate: '0 -40%', opacity: 0 }, {}], { duration: 260, delay: 60, easing: 'ease-out' });
    return done(320);
  }
  if (!stacked) {
    const home = { x: from.x - to.x, y: from.y - to.y };
    play(leaving, [{ translate: by(thrown) }, { translate: by(home), scale: box.width * 0.97 / wide }], off);
    play(cover, [{ translate: '0 -5%', opacity: 0 }, {}], { duration: 200, delay: 60, easing: 'ease-out' });
    play(record, [
      { translate: by(home), scale: box.width * 0.97 / wide, boxShadow: shadow, easing: 'cubic-bezier(.5,0,.3,1)' },
      { translate: '0 0', scale: 1.05, boxShadow: shadow, offset: 0.84, easing: 'ease-in' }, { scale: 1, boxShadow: '0 0 0 transparent' },
    ], { duration: 500, delay: 200 });
    return done(700);
  }
  const above = deck.getBoundingClientRect().top - box.bottom - 6, over = { x: to.x - from.x, y: to.y - (box.height * SHOWN) - from.y };
  const front = { zIndex: 2 }, behind = { zIndex: 0 };
  play(cover, [
    { ...front, translate: `0 ${above}px`, opacity: 0, easing: down }, { ...front, opacity: 1, offset: 0.12 },
    { ...front, translate: by(over), offset: 0.42, easing: 'linear' }, { ...front, translate: by(over), offset: 0.47, easing: 'cubic-bezier(.5,0,.6,1)' },
    { ...front, translate: `0 ${above}px`, offset: 0.74 }, { ...behind, translate: `0 ${above}px`, offset: 0.74, easing: 'cubic-bezier(.2,.6,.3,1)' }, { ...behind, translate: '0 0' },
  ], { duration: 1000, delay: 40 });
  // The same start, way and time as the cover, so the two come down as one.
  play(record, [
    { translate: by({ x: -over.x, y: above - over.y }), opacity: 0, scale: 1.03, boxShadow: shadow, easing: down }, { opacity: 1, offset: 0.24 },
    { translate: '0 0', scale: 1.03, boxShadow: shadow, offset: 0.84, easing: 'ease-in' }, { scale: 1, boxShadow: '0 0 0 transparent' },
  ], { duration: 500, delay: 40 });
  return done(540);
}
