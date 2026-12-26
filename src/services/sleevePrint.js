// The inks and the setting of a record's back cover, worked out from its front and its title.
const channel = value => { const v = value / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => (0.2126 * channel(r)) + (0.7152 * channel(g)) + (0.0722 * channel(b));
export function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}
const mix = (a, b, part) => a.map((value, index) => value + ((b[index] - value) * part));
const colourful = rgb => (Math.max(...rgb) - Math.min(...rgb)) / 255;
const css = rgb => `rgb(${rgb.map(Math.round).join(' ')})`;
// Moves a colour towards black or white only as far as it takes to be read on `ground`.
const readable = (rgb, ground, wanted) => {
  const end = luminance(ground) > 0.18 ? [0, 0, 0] : [255, 255, 255];
  for (let part = 0; part < 1; part += 0.08) { const tried = mix(rgb, end, part); if (contrast(tried, ground) >= wanted) return tried; }
  return end;
};

/**
 * `{ paper, ink, mark, dark }` from a small square copy of the cover. Paper: the colour the cover mostly is, counting its
 * edges double and strong colours more. Ink: another of its colours, dark or light enough for small print. Mark: its strongest other one, or the ink.
 */
export function printInks(pixels) {
  const side = Math.sqrt(pixels.length / 4), heaps = new Map();
  for (let i = 0; i < pixels.length; i += 4) {
    const rgb = [pixels[i], pixels[i + 1], pixels[i + 2]], at = i / 4, x = at % side, y = Math.floor(at / side);
    const key = rgb.map(value => value >> 5).join();
    const heap = heaps.get(key) || { sum: [0, 0, 0], count: 0, weight: 0 };
    heap.sum = heap.sum.map((value, index) => value + rgb[index]);
    heap.count += 1; heap.weight += x < 2 || y < 2 || x >= side - 2 || y >= side - 2 ? 2 : 1;
    heaps.set(key, heap);
  }
  const colours = [...heaps.values()].map(({ sum, count, weight }) => ({ rgb: sum.map(value => value / count), weight }));
  const best = (list, score) => list.reduce((top, item) => (!top || score(item) > score(top) ? item : top), null);
  let paper = best(colours, ({ rgb, weight }) => weight * (0.35 + colourful(rgb))).rgb;
  // Print on a middling grey or brown is hard to read either way, so such a paper goes a little lighter or darker.
  const dark = luminance(paper) < 0.18;
  for (let step = 0; step < 12 && contrast(paper, dark ? [255, 255, 255] : [0, 0, 0]) < 8; step += 1) paper = mix(paper, dark ? [0, 0, 0] : [255, 255, 255], 0.08);
  const others = colours.filter(({ rgb }) => contrast(rgb, paper) > 1.6);
  const ink = readable(best(others, ({ rgb, weight }) => Math.sqrt(weight) * Math.min(7, contrast(rgb, paper)))?.rgb || paper, paper, 7);
  // Only a colour the cover really has, as it stands: a lightened one looks washed out beside the paper.
  const mark = best(colours.filter(({ rgb, weight }) => weight >= 8 && colourful(rgb) > 0.25 && contrast(rgb, paper) >= 3), ({ rgb, weight }) => colourful(rgb) * Math.sqrt(weight))?.rgb || ink;
  return { paper: css(paper), ink: css(ink), mark: css(mark), dark };
}

// How wide a word is in the heavy type, in letter heights.
const wide = word => [...word].reduce((sum, letter) => sum + (letter > '\u2e80' ? 1.02 : letter > '\u0900' ? 0.86 : /[MW@]/.test(letter) ? 0.9 : /[A-Z0-9]/.test(letter) ? 0.7 : /[iljtfr.,'’!|()]/.test(letter) ? 0.36 : /[mw]/.test(letter) ? 0.88 : 0.59), 0);
/** The type of the title on the spine, in hundredths of the cover's width: as large as fits in `room`, `rest` being set at 0.62 of it. */
export const spineType = (title, rest = '', room = 91) => Math.max(1.9, Math.min(4.5, room / (wide(String(title)) + (wide(String(rest)) * 0.62) + 2)));

// The part of the back that is set in small print, in hundredths of the cover's width, and where the record can lie on it.
export const PAGE = { wide: 86.4, tall: 81, column: 41.6, gap: 3.2 };
const SPOTS = [
  () => [PAGE.wide / 2, PAGE.tall / 2, 44], // no larger there, or it cuts both columns in two
  d => [PAGE.wide - (d * 0.27), d * 0.37],
  d => [d * 0.1, PAGE.tall - (d * 0.5)],
  d => [PAGE.wide - (d * 0.1), PAGE.tall - (d * 0.52)],
  d => [d * 0.27, d * 0.37],
];
/** Where the record lies on the page of the song called `key`, and how large when it may be `d` across: always the same place for the same song. */
export function discSpot(key, d) {
  const sum = [...String(key)].reduce((total, letter) => (total * 31 + letter.codePointAt(0)) % 9973, 7);
  const [x, y, most = d] = SPOTS[sum % SPOTS.length](d);
  return { x, y, d: Math.min(d, most) };
}

/**
 * How a column of text runs around the record: which side of the column the record takes, and its outline there. Where less
 * than `least` is left for a line the outline takes the whole column, so no line is ever two letters long.
 */
export function wrapAround(disc, left, { width = PAGE.column, least = 16.5, air = 2.2 } = {}) {
  const r = (disc.d / 2) + air, x = disc.x - left, side = x > width / 2 ? 'right' : 'left';
  if (x + r <= 0 || x - r >= width) return null;
  const edge = [];
  let before = null;
  for (let step = 0; step <= 32; step += 1) {
    const y = -r * Math.cos(Math.PI * step / 32), half = Math.sqrt(Math.max(0, (r * r) - (y * y)));
    const reach = side === 'right' ? width - (x - half) : x + half; // how far into the column it comes
    const taken = reach <= 0 ? 0 : width - reach < least ? width : reach;
    const across = side === 'right' ? width - taken : taken;
    // From a line's worth of room to none the outline goes in one step, not aslant.
    if (before && (taken === width) !== (before.taken === width)) edge.push(taken === width ? [across, before.down] : [before.across, disc.y + y]);
    edge.push([across, disc.y + y]);
    before = { taken, across, down: disc.y + y };
  }
  const wall = side === 'right' ? width : 0;
  return { side, points: [[wall, edge[0][1]], ...edge, [wall, edge.at(-1)[1]]] };
}

/** The song's loudness once around, as strokes between `from` and `to` from the middle: an SVG path. */
export function grooveRing(picture, { strokes = 168, from = 66, to = 95 } = {}) {
  if (!picture?.length) return '';
  const each = picture.length / strokes, middle = (from + to) / 2, room = (to - from) / 2;
  const loud = Array.from({ length: strokes }, (_, index) => {
    const part = picture.subarray(Math.floor(index * each), Math.max(Math.floor(index * each) + 1, Math.floor((index + 1) * each)));
    return part.reduce((sum, level) => sum + level, 0) / part.length;
  });
  const low = Math.min(...loud), span = Math.max(...loud) - low || 1;
  return loud.map((level, index) => {
    const turn = ((index + 0.5) / strokes) * Math.PI * 2, half = room * (0.1 + (0.9 * ((level - low) / span)));
    const at = radius => `${(100 + (Math.sin(turn) * radius)).toFixed(1)} ${(100 - (Math.cos(turn) * radius)).toFixed(1)}`;
    return `M${at(middle - half)}L${at(middle + half)}`;
  }).join('');
}
