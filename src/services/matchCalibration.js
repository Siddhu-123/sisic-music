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
