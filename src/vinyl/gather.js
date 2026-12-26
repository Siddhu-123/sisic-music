/**
 * A record that stands still while its song already runs at full speed gathers that speed by itself. `start.angle` is
 * where it stood. Gives how far ahead of the song it is, in turns: 0 once it runs with it, so the needle is exact again.
 */
export function gatherSpeed(start, exact, speed, now) {
  const lead = start.angle - exact, share = start.lead ?? lead - Math.floor(lead);
  if (start.at === undefined) {
    if (!speed) return share; // not started yet
    // A song that gathers speed itself takes the record along.
    if (share < 0.02 || share > 0.9) return 0;
    Object.assign(start, { lead: share, at: now, time: 2000 * share / speed });
  }
  const left = 1 - ((now - start.at) / start.time);
  return left > 0 ? share * left * left : 0;
}
