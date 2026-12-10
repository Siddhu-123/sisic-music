import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeStructure, judgeCost, searchTransitions } from './djTransitionSearch.js';

// Build a djStructure v1 record from a list of sections (bars, energy/vocal/drums as 0..1).
function song({ bpm = 120, reliable = true, sections, intro = {}, ending = { type: 'hard' } }) {
  const barMs = Math.round((60000 / bpm) * 4);
  const totalBars = sections.reduce((sum, section) => sum + section.bars, 0);
  const bars = [0, ...new Array(totalBars - 1).fill(barMs)];
  const energy = [];
  const vocal = [];
  const drums = [];
  const out = [];
  let start = 0;
  for (const section of sections) {
    for (let i = 0; i < section.bars; i += 1) {
      energy.push(Math.round((section.energy ?? 0.7) * 255));
      vocal.push(Math.round((section.vocal ?? 0) * 255));
      drums.push(Math.round((section.drums ?? 0.8) * 255));
    }
    out.push({ startBar: start, endBar: start + section.bars, label: section.label, energy: 0, vocal: 0,
      key: section.key ?? 'A minor', keyConfidence: 0.8, repeatOf: section.repeatOf ?? null });
    start += section.bars;
  }
  const duration = (totalBars * barMs) / 1000;
  const endingRecord = { tailSeconds: 0, ...ending, startSeconds: ending.startSeconds ?? duration - (ending.tailBars || 0) * barMs / 1000 };
  return {
    structureVersion: 1, duration,
    grid: { reliable, bpm, barBeats: 4, bars },
    energy, vocal, drums, novelty: energy.map(() => 0), sections: out,
    phraseEnds: out.map(section => [section.startBar, 1]).slice(1),
    intro: { type: 'drums', soundStart: 0, fullEnergyBar: 0, ...intro }, ending: endingRecord,
  };
}

const dance = (bpm, extra = {}) => song({ bpm, ...extra, sections: extra.sections || [
  { label: 'intro', bars: 8, energy: 0.4, vocal: 0 },
  { label: 'verse', bars: 16, energy: 0.6, vocal: 0.8 },
  { label: 'chorus', bars: 16, energy: 1, vocal: 0.9 },
  { label: 'verse', bars: 16, energy: 0.6, vocal: 0.8, repeatOf: 1 },
  { label: 'chorus', bars: 16, energy: 1, vocal: 0.9, repeatOf: 2 },
  { label: 'outro', bars: 16, energy: 0.5, vocal: 0 },
] });

const search = (structureA, structureB, extra = {}) => searchTransitions({
  source: {}, candidate: {}, structureA, structureB,
  positionSeconds: structureA.duration * 0.5, ...extra,
});

test('decodes bar times from first-ms-then-deltas', () => {
  const decoded = decodeStructure(song({ bpm: 120, sections: [{ label: 'verse', bars: 4 }] }));
  assert.deepEqual(decoded.starts, [0, 2, 4, 6]);
  assert.equal(decoded.barEnd(3), 8);
});

test('no structure for A returns null so the old planner is used', () => {
  assert.equal(searchTransitions({ structureA: null, structureB: dance(120) }), null);
});

test('ballad with a ring-out ending gets a deep pause', () => {
  const ballad = song({ bpm: 72, reliable: false, ending: { type: 'ringout', tailBars: 3 }, sections: [
    { label: 'intro', bars: 4, energy: 0.3, drums: 0 },
    { label: 'verse', bars: 16, energy: 0.5, vocal: 0.9, drums: 0.1 },
    { label: 'chorus', bars: 16, energy: 0.8, vocal: 0.9, drums: 0.2 },
    { label: 'outro', bars: 8, energy: 0.25, vocal: 0.3, drums: 0 },
  ] });
  const result = search(ballad, dance(124));
  assert.equal(result.best.style, 'deep-pause', JSON.stringify(result.candidates.slice(0, 3).map(c => [c.style, c.cost])));
  assert.equal(result.best.plan.outFadeSeconds, 0);
  assert.ok(result.best.plan.pauseSeconds > 0.5);
  // PlaybackController.planDjTransition needs transitionAt <= duration - (fade + pause).
  const { transitionAtSeconds, outFadeSeconds, pauseSeconds } = result.best.plan;
  assert.ok(transitionAtSeconds <= ballad.duration - outFadeSeconds - pauseSeconds);
});

test('matched tempo with a long instrumental outro blends early over the outro', () => {
  const a = dance(124);
  const result = search(a, dance(125), { positionSeconds: 150 });
  const { plan } = result.best;
  assert.ok(['beat-blend', 'filter-blend'].includes(result.best.style), result.best.style);
  assert.ok(plan.mixBars >= 8, `bars ${plan.mixBars}`);
  const outroStart = 72 * (60 / 124) * 4;
  assert.ok(plan.transitionAtSeconds >= outroStart - 0.01, `${plan.transitionAtSeconds} vs ${outroStart}`);
  assert.ok(plan.transitionAtSeconds < a.duration - 15, 'starts well before the end');
  assert.equal(result.best.features.skippedFreshA, 0);
});

test('weak final part: leaves after the last chorus (mid-song exit)', () => {
  const a = song({ bpm: 122, sections: [
    { label: 'intro', bars: 8, energy: 0.4 },
    { label: 'verse', bars: 16, energy: 0.6, vocal: 0.8 },
    { label: 'chorus', bars: 16, energy: 1, vocal: 0.9 },
    { label: 'chorus', bars: 16, energy: 1, vocal: 0.9, repeatOf: 2 },
    { label: 'break', bars: 24, energy: 0.3, vocal: 0.2, repeatOf: 1 },
    { label: 'outro', bars: 16, energy: 0.3, vocal: 0 },
  ] });
  const lastChorusEnd = 56 * (60 / 122) * 4;
  const result = search(a, dance(122), { positionSeconds: 60 });
  const { plan } = result.best;
  const aLeaves = plan.transitionAtSeconds + (plan.mixBars ? plan.crossfadeSeconds : 0);
  assert.ok(aLeaves <= lastChorusEnd + 16 * (60 / 122) * 4, `A leaves at ${aLeaves}, last chorus ends ${lastChorusEnd}`);
  assert.ok(aLeaves >= lastChorusEnd - 0.05, 'never before the last chorus is over'); // bar ms are rounded
  assert.equal(plan.trigger, 'track-end', 'only repeats/outro are skipped');
  assert.ok(result.best.features.skippedRepeatA > 0.5);
});

test('92 to 128 BPM with vocals bridges with a drum fill', () => {
  const a = dance(92);
  const b = dance(128);
  const result = search(a, b, { positionSeconds: 200 });
  assert.equal(result.best.style, 'fill-bridge', JSON.stringify(result.candidates.slice(0, 4).map(c => [c.style, +c.cost.toFixed(2)])));
  assert.equal(result.best.plan.bpmFrom, 92);
  assert.equal(result.best.plan.bpmTo, 128);
  assert.ok([1, 2].includes(result.best.plan.fillBars));
});

test('never leaves before a protected (liked) part ends', () => {
  const a = dance(124);
  const protectedEnd = a.duration - 10;
  const result = search(a, dance(124), { positionSeconds: 100, protectedRanges: [[protectedEnd - 30, protectedEnd]] });
  for (const candidate of result.candidates) {
    assert.ok(candidate.plan.transitionAtSeconds >= protectedEnd - 0.01, `${candidate.style} at ${candidate.plan.transitionAtSeconds}`);
  }
});

test('B without structure still gets a plain fade or echo, never a synced blend', () => {
  const result = search(dance(124), null, { positionSeconds: 150 });
  assert.ok(result.best);
  assert.ok(!['beat-blend', 'filter-blend', 'tempo-ramp', 'fill-bridge'].includes(result.best.style), result.best.style);
});

test('tempo gap within 15 % uses a tempo ramp', () => {
  const result = search(dance(118), dance(130), { positionSeconds: 150 });
  const ramp = result.candidates.find(c => c.style === 'tempo-ramp');
  assert.ok(ramp, 'a ramp candidate exists');
  assert.equal(ramp.plan.bpmFrom, 118);
  assert.equal(ramp.plan.bpmTo, 130);
});

test('judge cost uses style bias and weights', () => {
  const model = { weights: { styleBias: 1, vocalClash: 2 }, styleBias: { plain: 1 } };
  assert.equal(judgeCost({ vocalClash: 0.5 }, 'plain', model), 2);
});
