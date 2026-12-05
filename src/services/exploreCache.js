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

// Covers every field of every song record (not a hand-picked subset), so any metadata edit that can
// change ranking or labels (track, artist, album, play count, audio features...) invalidates cached mixes.
// Two independent 32-bit FNV-1a hashes keep accidental collisions unlikely.
export function songRankingSignature(songs) {
  const list = Array.isArray(songs) ? songs : [];
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const mix = text => {
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 0x01000193);
      h2 = Math.imul(h2 ^ code, 0x85ebca6b);
    }
    h1 = Math.imul(h1 ^ 0xff, 0x01000193);
    h2 = Math.imul(h2 ^ 0xfe, 0x85ebca6b);
  };
  const encode = value => {
    if (value === undefined) return 'u';
    if (value === null) return 'n';
    if (typeof value === 'object') {
      try { return `o${JSON.stringify(value)}`; } catch { return 'o?'; }
    }
    return `${typeof value}:${String(value)}`;
  };
  for (const song of list) {
    const record = song && typeof song === 'object' ? song : {};
    for (const field of Object.keys(record).sort()) {
      mix(field);
      mix(encode(record[field]));
    }
    mix('|');
  }
  return `${list.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

// Remembers the most recent result and reuses it while every key part is strictly equal.
export function createLastResultCache() {
  let parts = null;
  let value;
  return {
    get(nextParts) {
      if (!parts || parts.length !== nextParts.length) return undefined;
      return parts.every((part, index) => Object.is(part, nextParts[index])) ? value : undefined;
    },
    set(nextParts, nextValue) {
      parts = nextParts;
      value = nextValue;
      return nextValue;
    },
  };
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
