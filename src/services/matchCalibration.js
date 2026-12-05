import { RECS_V4_MODEL } from './gemmaVectors.js';

// Cosine window mapped onto 1..99 % per vector space. The spaces spread cosines differently:
// song vs taste-centroid p5/p99 is -0.14/0.43 for v3 (128D) and -0.29/0.56 for v4 fusion (256D),
// so v4 needs a wider window or the same taste fit reads ~15 points higher.
export const MATCH_CALIBRATION = Object.freeze({
  [RECS_V4_MODEL]: Object.freeze({ lo: -0.30, hi: 0.955 }),
  default: Object.freeze({ lo: -0.15, hi: 0.70 }),
});

/** Maps a cosine similarity to a 1..99 match percentage for the given embedding model. */
export function calibrateMatchCosine(cos, embeddingModel) {
  if (!Number.isFinite(cos)) return null;
  const { lo, hi } = MATCH_CALIBRATION[embeddingModel] || MATCH_CALIBRATION.default;
  return Math.max(1, Math.min(99, Math.round(((cos - lo) / (hi - lo)) * 100)));
}

/** Parses an optional numeric field, rejecting null/undefined/blank/boolean/NaN while preserving 0. */
export function parseFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** Converts a 0..1 progress value to a 0..100 integer percentage, or null when missing. */
export function toProgressPct(progress) {
  const num = parseFiniteNumber(progress);
  if (num === null) return null;
  return Math.max(0, Math.min(100, Math.round(num * 100)));
}

/** Formats a percentage value as "N%" when finite, or "—" when missing. */
export function formatPercentOrDash(value, { scale = 1, min = 0, max = 100 } = {}) {
  const num = parseFiniteNumber(value);
  if (num === null) return '—';
  const clamped = Math.max(min, Math.min(max, Math.round(num * scale)));
  return `${clamped}%`;
}

/** Builds a sorted ascending distribution of finite numeric values for O(log N) percentile lookups. */
export function createPercentileRanker(values = []) {
  const sorted = [];
  for (const value of values) {
    if (Number.isFinite(value)) sorted.push(value);
  }
  sorted.sort((a, b) => a - b);
  return sorted;
}

/**
 * Computes a 0..100 integer percentile rank of `value` against `sorted`
 * (created by `createPercentileRanker`), using `(below + 0.5 * equal) / N * 100`
 * with no artificial 99 ceiling.
 */
export function percentileRankFromSorted(sorted, value) {
  if (!Number.isFinite(value) || !Array.isArray(sorted) || sorted.length === 0) return null;
  const n = sorted.length;

  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  const below = lo;

  lo = below;
  hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  const equal = lo - below;

  if (below === n) return 100;
  if (below === 0 && equal === 0) return 0;
  return Math.max(0, Math.min(100, Math.round(((below + 0.5 * equal) / n) * 100)));
}

/** Linear [-1, 1] -> [0, 100] cosine fallback when no mapped-track distribution is available. */
export function calibrateRawCosineFallback(cos) {
  if (!Number.isFinite(cos)) return null;
  return Math.max(0, Math.min(100, Math.round(((cos + 1) / 2) * 100)));
}

/** Formats a 0..100 percentile integer as an ordinal percentile label (e.g. "98th pct"). */
export function formatPercentile(pct) {
  if (!Number.isFinite(pct)) return '—';
  const rounded = Math.max(0, Math.min(100, Math.round(pct)));
  const mod100 = rounded % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${rounded}th pct`;
  switch (rounded % 10) {
    case 1: return `${rounded}st pct`;
    case 2: return `${rounded}nd pct`;
    case 3: return `${rounded}rd pct`;
    default: return `${rounded}th pct`;
  }
}
