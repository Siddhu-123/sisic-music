import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calibrateRawCosineFallback,
  createPercentileRanker,
  formatPercentile,
  formatPercentOrDash,
  parseFiniteNumber,
  percentileRankFromSorted,
  toProgressPct,
} from './matchCalibration.js';

describe('matchCalibration percentiles and missing-value helpers', () => {
  it('computes honest spread-out percentile ranks with no 99 ceiling', () => {
    const scores = Array.from({ length: 200 }, (_, i) => i / 199);
    const ranker = createPercentileRanker([...scores, Number.NaN, Infinity]);
    assert.equal(ranker.length, 200);

    assert.equal(percentileRankFromSorted(ranker, 1), 100);
    assert.equal(percentileRankFromSorted(ranker, scores[195]), 98);
    assert.equal(percentileRankFromSorted(ranker, scores[100]), 50);
    assert.equal(percentileRankFromSorted(ranker, 0), 0);
    assert.equal(percentileRankFromSorted(ranker, 2), 100);
    assert.equal(percentileRankFromSorted(ranker, -1), 0);
    assert.equal(percentileRankFromSorted(ranker, Number.NaN), null);
    assert.equal(percentileRankFromSorted([], 0.5), null);
  });

  it('handles ties cleanly via midpoint rank', () => {
    const ranker = createPercentileRanker([0.2, 0.5, 0.5, 0.5, 0.9]);
    assert.equal(percentileRankFromSorted(ranker, 0.5), 50);
    assert.equal(percentileRankFromSorted(ranker, 0.9), 90);
    assert.equal(percentileRankFromSorted(ranker, 0.2), 10);
  });

  it('raw cosine fallback maps [-1, 1] to [0, 100] with no 99 ceiling', () => {
    assert.equal(calibrateRawCosineFallback(1), 100);
    assert.equal(calibrateRawCosineFallback(0), 50);
    assert.equal(calibrateRawCosineFallback(-1), 0);
    assert.equal(calibrateRawCosineFallback(Number.NaN), null);
    assert.equal(calibrateRawCosineFallback(undefined), null);
  });

  it('formats ordinal percentiles accurately including 11th/12th/13th and 100th', () => {
    assert.equal(formatPercentile(0), '0th pct');
    assert.equal(formatPercentile(1), '1st pct');
    assert.equal(formatPercentile(2), '2nd pct');
    assert.equal(formatPercentile(3), '3rd pct');
    assert.equal(formatPercentile(11), '11th pct');
    assert.equal(formatPercentile(12), '12th pct');
    assert.equal(formatPercentile(13), '13th pct');
    assert.equal(formatPercentile(21), '21st pct');
    assert.equal(formatPercentile(98), '98th pct');
    assert.equal(formatPercentile(100), '100th pct');
    assert.equal(formatPercentile(null), '—');
    assert.equal(formatPercentile(Number.NaN), '—');
  });

  it('renders missing progress or numeric values as dash/null while keeping real zero', () => {
    assert.equal(parseFiniteNumber(null), null);
    assert.equal(parseFiniteNumber(undefined), null);
    assert.equal(parseFiniteNumber(''), null);
    assert.equal(parseFiniteNumber('   '), null);
    assert.equal(parseFiniteNumber(false), null);
    assert.equal(parseFiniteNumber(Number.NaN), null);
    assert.equal(parseFiniteNumber(0), 0);
    assert.equal(parseFiniteNumber('0'), 0);

    assert.equal(toProgressPct(null), null);
    assert.equal(toProgressPct(undefined), null);
    assert.equal(toProgressPct(Number.NaN), null);
    assert.equal(toProgressPct(0), 0);
    assert.equal(toProgressPct(0.426), 43);

    assert.equal(formatPercentOrDash(null), '—');
    assert.equal(formatPercentOrDash(undefined), '—');
    assert.equal(formatPercentOrDash(Number.NaN), '—');
    assert.equal(formatPercentOrDash(0), '0%');
    assert.equal(formatPercentOrDash(0.5, { scale: 100 }), '50%');
  });
});
