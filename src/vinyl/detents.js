// The pitch lever's stops. A stop holds the lever for most of the way to the next one, then lets it through quickly:
// easy to land on, still possible to rest in between.
const HOLD = 0.34; // share of a step, either side, that belongs to the stop
export const FINE_STEP = 0.001;
export const FINE_RATIO = 0.12; // lever travel in fine mode, compared with normal

/** Pitch change per stop: 1% on the ±8 range, 2% on ±16. */
export const stopStep = range => range >= 0.16 ? 0.02 : 0.01;

const tidy = value => Math.round(value / FINE_STEP) * FINE_STEP;
const bounded = (value, range) => Math.max(-range, Math.min(range, value));

/** Pitch offset for a lever position, both from -range to range. */
export function withStops(position, range) {
  const step = stopStep(range), nearest = Math.round(position / step);
  const off = (position / step) - nearest, past = Math.max(0, Math.abs(off) - HOLD) / (0.5 - HOLD) * 0.5;
  return tidy(bounded((nearest + (Math.sign(off) * past)) * step, range));
}
export const fine = (from, travel, range) => tidy(bounded(from + (travel * FINE_RATIO), range));
export const isStop = (offset, range) => Math.abs((offset / stopStep(range)) - Math.round(offset / stopStep(range))) < 0.01;
/** The next stop up (1) or down (-1) from here. */
export function nextStop(offset, direction, range) {
  const at = offset / stopStep(range);
  return tidy(bounded((direction > 0 ? Math.floor(at + 1.001) : Math.ceil(at - 1.001)) * stopStep(range), range));
}
