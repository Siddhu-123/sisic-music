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
