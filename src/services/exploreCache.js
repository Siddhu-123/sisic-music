// Small helpers that let Explore keep derived data across mounts and compute it after first paint.

const signatureCache = new WeakMap();

// Signature of an array, computed once per array identity (the join over thousands of songs is not free).
export function cachedSignature(array, compute) {
  if (!array || typeof array !== 'object') return '';
  let value = signatureCache.get(array);
  if (value === undefined) {
    value = compute(array);
    signatureCache.set(array, value);
  }
  return value;
}

// Library snapshots are immutable: a new array identifies changed song records.
const songArrayIds = new WeakMap();
let nextSongArrayId = 1;
export function songRankingSignature(songs, revision = '') {
  if (!Array.isArray(songs)) return '0:empty';
  let id = songArrayIds.get(songs);
  if (!id) { id = nextSongArrayId++; songArrayIds.set(songs, id); }
  return `${songs.length}:${id}:${revision}`;
}

// Keys are compared by identity; reads refresh the entry's position.
export function createResultCache(limit = 4) {
  const entries = [];
  const indexOf = parts => entries.findIndex(entry => (
    entry.parts.length === parts.length && entry.parts.every((part, index) => Object.is(part, parts[index]))
  ));
  return {
    get(parts) {
      const index = indexOf(parts);
      if (index < 0) return undefined;
      const [entry] = entries.splice(index, 1);
      entries.push(entry);
      return entry.value;
    },
    set(parts, value) {
      const index = indexOf(parts);
      if (index >= 0) entries.splice(index, 1);
      entries.push({ parts: [...parts], value });
      if (entries.length > limit) entries.shift();
      return value;
    },
  };
}

export function createLastResultCache() {
  return createResultCache(1);
}

// Runs work after the browser has painted: next frame, then a macrotask. Returns a cancel function.
export function afterPaint(callback) {
  let cancelled = false;
  let timer = 0;
  let frame = 0;
  const run = () => { if (!cancelled) callback(); };
  if (typeof requestAnimationFrame === 'function') {
    frame = requestAnimationFrame(() => { timer = setTimeout(run, 0); });
  } else {
    timer = setTimeout(run, 0);
  }
  return () => {
    cancelled = true;
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
}
