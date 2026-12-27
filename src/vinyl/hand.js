// A finger on the record. It reports its place some sixty times a second, in whole pixels and never quite evenly;
// played as it comes, that is a rattle and not music. This finds the steady turn behind the steps.
// Places are in turns of the record, speeds in turns a second, times in milliseconds.
const LOOK_BACK = 60;   // the finger's speed is taken over this long
const CLOSE = 4;        // milliseconds
const STILL = 34;       // nothing new for this long: the finger has stopped
const SETTLE = 350;     // turning near the motor's speed for this long, the motor takes the record over
const NEAR = 0.3, FAR = 0.45; // how far from the motor's speed a finger may be to be taken over, and to stay so

/** `turns` is the length of the song. */
export function createHand(place, now, turns) {
  const limit = value => Math.max(0, Math.min(turns, value));
  let trail = [{ at: now, place }]; // where the finger has been
  let slip = 0;                     // the record's place less the finger's
  let ride = null;                  // since when, and from where, the motor turns the record

  const speedOver = (span, at) => {
    const last = trail[trail.length - 1], points = trail.filter(point => at - point.at <= span);
    if (at - last.at > STILL) points.push({ at, place: last.place });
    if (points.length < 2) return 0;
    const middle = points.reduce((sum, point) => sum + point.at, 0) / points.length, mean = points.reduce((sum, point) => sum + point.place, 0) / points.length;
    let over = 0, under = 0;
    for (const point of points) { over += (point.at - middle) * (point.place - mean); under += (point.at - middle) ** 2; }
    return under ? over / under * 1000 : 0;
  };

  return {
    /** The finger went `moved` turns further. */
    move(moved, at) {
      const last = trail[trail.length - 1];
      // Reports this close together are one: read as two, the first touch would fling the record.
      if (at - last.at < CLOSE) { last.place += moved; return; }
      trail.push({ at, place: last.place + moved });
      while (at - trail[0].at > SETTLE * 1.5) trail.shift();
    },
    /** Where the record is at `at`. `rides`: a finger turning at about the motor's speed only rests on it, so the song sounds as it should. */
    read(at, motor = 0) {
      const last = trail[trail.length - 1], speed = speedOver(LOOK_BACK, at);
      const off = span => Math.abs((speedOver(span, at) / motor) - 1);
      if (ride) {
        const place = limit(ride.place + (motor * (at - ride.at) / 1000));
        ride = { at, place };
        slip = place - last.place;
        if (motor > 0 && off(140) < FAR * 1.5 && off(SETTLE) < FAR) return { place, speed: motor, rides: true };
        ride = null;
      }
      const ahead = at - last.at > STILL ? 0 : speed * Math.max(0, at - last.at) / 1000;
      const place = limit(last.place + slip + ahead);
      if (motor > 0 && at - trail[0].at >= SETTLE && off(SETTLE) < NEAR && off(140) < FAR) ride = { at, place };
      // Past either end the finger turns nothing.
      if (place !== last.place + slip + ahead) slip = place - last.place - ahead;
      return { place, speed, rides: false };
    },
  };
}
