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
/** `{ size, tall }` in hundredths of the cover's width: the largest type that sets the title in `width` by `height`, and how tall it then stands. */
export function setTitle(title, { width = 91, height = 30, line = 0.92 } = {}) {
  const words = String(title || '').split(/\s+/).filter(Boolean).map(wide);
  for (let size = 19; size > 5; size -= 0.5) {
    let lines = 1, used = 0;
    for (const word of words) {
      if (used && (used + 0.24 + word) * size > width) { lines += 1; used = 0; }
      used += (used ? 0.24 : 0) + word;
    }
    if (Math.max(0, ...words) * size <= width && lines * size * line <= height) return { size, tall: lines * size * line };
  }
  return { size: 5, tall: height };
}

/** At most `room` of an album's songs, the one playing always among them. */
export function printedTracks(tracks, room) {
  if (tracks.length <= room) return tracks;
  const at = tracks.findIndex(item => item.current), start = Math.min(Math.max(0, at - Math.floor(room / 2)), tracks.length - room);
  return tracks.slice(start, start + room);
}
