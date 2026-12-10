import test from 'node:test';
import assert from 'node:assert/strict';
import { toSafeHttpUrl } from './outboundLinks.js';
import { isFramed } from './frameGuard.js';
import { calibrateMatchCosine, MATCH_CALIBRATION } from './matchCalibration.js';
import { RECS_V3_MODEL, RECS_V4_MODEL } from './gemmaVectors.js';
import { isITunesCoolingDown, resetArtworkStateForTests, searchITunesArtwork } from './artworkService.js';

test('toSafeHttpUrl only lets plain http(s) links reach an href', () => {
  assert.equal(toSafeHttpUrl('https://www.youtube.com/watch?v=abc'), 'https://www.youtube.com/watch?v=abc');
  assert.equal(toSafeHttpUrl(' http://example.com/a '), 'http://example.com/a');
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>1</script>',
    'vbscript:x', 'file:///etc/passwd', 'https://user:pass@example.com/', '/relative', '', null, 42]) {
    assert.equal(toSafeHttpUrl(bad), '', String(bad));
  }
});

test('isFramed detects being embedded by another page', () => {
  const top = {};
  assert.equal(isFramed({ top, self: top }), false);
  assert.equal(isFramed({ top: {}, self: {} }), true);
  const crossOrigin = { self: {} };
  Object.defineProperty(crossOrigin, 'top', { get() { throw new Error('SecurityError'); } });
  assert.equal(isFramed(crossOrigin), true);
  assert.equal(isFramed(null), false);
});

test('match % uses a per-model cosine window', () => {
  // v4 cosines spread wider: its p99 (0.56) should read about the same as v3's p99 (0.43).
  const v3p99 = calibrateMatchCosine(0.434, RECS_V3_MODEL);
  const v4p99 = calibrateMatchCosine(0.561, RECS_V4_MODEL);
  assert.ok(Math.abs(v3p99 - v4p99) <= 3, `${v3p99} vs ${v4p99}`);
  assert.equal(calibrateMatchCosine(MATCH_CALIBRATION.default.lo, 'unknown'), 1);
  assert.equal(calibrateMatchCosine(5, RECS_V4_MODEL), 99);
  assert.equal(calibrateMatchCosine(-5, RECS_V4_MODEL), 1);
  assert.equal(calibrateMatchCosine(Number.NaN, RECS_V4_MODEL), null);
});

test('iTunes artwork lookups cap concurrency and back off after a rate-limit response', async () => {
  const realFetch = globalThis.fetch;
  resetArtworkStateForTests();
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  let status = 200;
  const release = [];
  globalThis.fetch = async () => {
    calls += 1;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => release.push(resolve));
    inFlight -= 1;
    return { status, ok: status === 200, json: async () => ({ results: [] }) };
  };
  try {
    const lookups = Array.from({ length: 10 }, (_, i) => searchITunesArtwork({ artist: 'A', track: `T${i}` }));
    for (let i = 0; i < 40 && release.length + calls < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
      while (release.length) release.shift()();
    }
    await Promise.all(lookups);
    assert.equal(calls, 10);
    assert.ok(peak <= 4, `peak ${peak}`);

    status = 403;
    const blocked = searchITunesArtwork({ artist: 'A', track: 'blocked' });
    await new Promise(resolve => setTimeout(resolve, 0));
    release.shift()();
    assert.equal(await blocked, null);
    assert.equal(isITunesCoolingDown(), true);
    const before = calls;
    assert.equal(await searchITunesArtwork({ artist: 'A', track: 'during cooldown' }), null);
    assert.equal(calls, before, 'no request is sent during the cooldown');
  } finally {
    globalThis.fetch = realFetch;
    resetArtworkStateForTests();
  }
});
