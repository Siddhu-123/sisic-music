// Where the needle stands. The arm is a rigid rod turning on a pivot, so the law of cosines ties its bearing to
// the groove radius. Lengths are in pixels as measured from the drawn deck; radii are shares of the record.
import { DISC } from './disc.js';

// The two grooves at which the needle lies exactly along the groove (Löfgren A, as real cartridges are set up).
// Their sum fixes the headshell's angle and their product how far the needle must reach past the spindle.
const near = 2 / (((1 + Math.SQRT1_2) / DISC.inner) + ((1 - Math.SQRT1_2) / DISC.outer));
const far = 2 / (((1 - Math.SQRT1_2) / DISC.inner) + ((1 + Math.SQRT1_2) / DISC.outer));
/** Pivot to needle for a pivot `distance` from the spindle, so the needle follows the groove all the way in. */
export const alignedLength = (distance, radius) => Math.sqrt((distance * distance) + (near * far * radius * radius));
/** The angle between the headshell and the line from pivot to needle, in radians. */
export const headshellAngle = (length, radius) => Math.asin((near + far) * radius / (2 * length));
/** How far the needle lies off the groove's direction at a groove radius, in radians. */
export const trackingError = (distance, length, radius, share, angle) => {
  const r = share * radius;
  return Math.asin(((r * r) + (length * length) - (distance * distance)) / (2 * r * length)) - angle;
};

const limit = (value, low, high) => Math.max(low, Math.min(high, value));

/**
 * `pivot` and `centre` are points; `length` is pivot to needle, `radius` the record's.
 * Bearings are measured at the pivot, from "pointing left", growing downwards.
 */
export function createArm({ pivot, centre, length, radius }) {
  const across = pivot.x - centre.x, down = centre.y - pivot.y;
  const distance = Math.hypot(across, down), toCentre = Math.atan2(down, across);
  const bearingAt = share => {
    const r = share * radius;
    return toCentre + Math.acos(limit(((distance * distance) + (length * length) - (r * r)) / (2 * distance * length), -1, 1));
  };
  const radiusAt = bearing => Math.sqrt((distance * distance) + (length * length) - (2 * distance * length * Math.cos(bearing - toCentre))) / radius;
  /** The needle, from the record's centre, in shares of the record. */
  const needleAt = share => {
    const bearing = bearingAt(share);
    return [(across - (length * Math.cos(bearing))) / radius, ((length * Math.sin(bearing)) - down) / radius];
  };
  /** The same spot as a direction from the centre, in turns. */
  const directionAt = share => { const [x, y] = needleAt(share); return Math.atan2(y, x) / (Math.PI * 2); };
  return { pivot, centre, radius, length, bearingAt, radiusAt, needleAt, directionAt };
}

export const radiusOfPlace = (place, turns) => DISC.outer - ((DISC.outer - DISC.inner) * place / (turns || 1));
export const placeOfRadius = (radius, turns) => (DISC.outer - radius) / (DISC.outer - DISC.inner) * turns;

/** Turn of the record that puts the groove at `place` exactly under the needle. */
export const angleForPlace = (arm, place, turns) => place + arm.directionAt(radiusOfPlace(place, turns));

/** The groove passing under a needle lowered near `place` while the record stands at `angle`. */
export function placeUnderNeedle(arm, place, turns, angle) {
  const off = angle - angleForPlace(arm, place, turns);
  return limit(place + (off - Math.round(off)), 0, turns);
}
