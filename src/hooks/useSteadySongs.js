import { useMemo, useState } from 'react';

// Playlist names come as a fresh list each time, so lists are compared by what is in them.
const sameValue = (a, b) => Object.is(a, b)
  || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index])));
const sameSong = (a, b) => {
  if (a === b) return true;
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every(key => (key === 'downloadJob' ? !a[key] === !b[key] : sameValue(a[key], b[key])));
};

/**
 * The new list with every unchanged song kept as the same object, or the old list itself when nothing changed.
 * How far a download is (`downloadJob`) does not count as a change: read that from the jobs, not from these songs.
 */
export function keepSteady(before, next) {
  if (before === next) return before;
  let byKey; // only needed when songs were added, removed or moved
  const find = key => (byKey ??= new Map(before.map(song => [song.songKey, song]))).get(key);
  let same = before.length === next.length;
  const songs = next.map((song, index) => {
    const old = before[index]?.songKey === song.songKey ? before[index] : find(song.songKey);
    const kept = old && sameSong(old, song) ? old : song;
    if (kept !== before[index]) same = false;
    return kept;
  });
  return same ? before : songs;
}

/** Without this, every progress step of one download would work out the whole library's taste, mixes and tiles again. */
export function useSteadySongs(songs) {
  const [steady] = useState(() => {
    let last = [];
    return next => { last = keepSteady(last, next); return last; };
  });
  return useMemo(() => steady(songs), [steady, songs]);
}
