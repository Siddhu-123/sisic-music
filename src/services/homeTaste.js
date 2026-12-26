// The last answer about your taste, kept as a small text (songs by key), so Home opens with it at once
// while the worker works out today's.
const KEY = 'sisic:home-taste:v1';
export const homeTaste = { last: null }; // { inputs, deck } of this visit, so coming back to Home shows it at once
const store = () => { try { return globalThis.localStorage; } catch { return null; } };
const keysOf = songs => songs.map(song => song.songKey);
const short = vector => Array.from(vector, value => Math.round(value * 1000) / 1000);

export function keepHomeTaste(deck) {
  if (!deck?.focusRanked.length) return;
  try {
    store()?.setItem(KEY, JSON.stringify({
      interests: deck.interests.map(({ vector: _vector, ...interest }) => interest),
      usesAudio: deck.usesAudio, packRevision: deck.packRevision, hasSignal: deck.hasSignal, trajectory: deck.trajectory,
      tasteVectors: deck.tasteVectors.map(short),
      focusMixes: deck.focusMixes.map(({ tracks, ...mix }) => ({ ...mix, tracks: keysOf(tracks) })),
      focusRanked: keysOf(deck.focusRanked),
    }));
  } catch { /* full or disabled storage only costs the head start */ }
}

/** The kept answer with this library's songs in it, or null. Songs that are gone are left out. */
export function readHomeTaste(songs) {
  try {
    const kept = JSON.parse(store()?.getItem(KEY) || 'null');
    if (!kept) return null;
    const byKey = new Map(songs.filter(song => song.driveFileId && !song.isDeleted && !song.isDuplicate).map(song => [song.songKey, song]));
    const find = keys => keys.map(key => byKey.get(key)).filter(Boolean);
    const focusRanked = find(kept.focusRanked);
    if (!focusRanked.length) return null;
    return { ...kept, focusRanked, focusMixes: kept.focusMixes.map(mix => ({ ...mix, tracks: find(mix.tracks) })).filter(mix => mix.tracks.length >= 2) };
  } catch { return null; }
}

export const forgetHomeTaste = () => { homeTaste.last = null; try { store()?.removeItem(KEY); } catch { /* nothing kept */ } };
