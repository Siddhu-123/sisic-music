// Structure-aware transition search: list every sensible way to leave song A and enter song B
// (where, how long, which technique), describe each with a few interpretable features, and pick
// the cheapest under the judge's weights. Needs a `djStructure` record (schema v1) for A; without
// one the caller keeps using planDjMix.
import judgeModel from './djJudgeModel.json' with { type: 'json' };
import durationModel from './djDurationModel.json' with { type: 'json' };
import { harmonicCompatibility } from './djModeService.js';
import { MAX_TEMPO_STRETCH, semitonesForRate, tempoMatch } from './djBeatMath.js';

const RAMP_MAX_STRETCH = 0.15; // Beyond this a turntable-style glide is too audible.
const MIN_KEY_CONFIDENCE = 0.35;
const BLEND_BARS = [2, 4, 8, 16];
const QUIET_ENDINGS = new Set(['fade', 'ringout', 'silence']);
const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const mean = values => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);

/** Decode a djStructure record into seconds and 0..1 arrays. */
export function decodeStructure(structure) {
  const grid = structure?.grid;
  if (!grid || !Array.isArray(grid.bars) || grid.bars.length < 2) return null;
  const starts = [];
  let ms = 0;
  grid.bars.forEach((value, i) => { ms = i === 0 ? value : ms + value; starts.push(ms / 1000); });
  const n = starts.length;
  const lastLen = starts[n - 1] - starts[n - 2];
  const unit = values => Array.from({ length: n }, (_, i) => clamp((values?.[i] ?? 0) / 255));
  const sectionOf = new Array(n).fill(-1);
  (structure.sections || []).forEach((section, index) => {
    for (let bar = section.startBar; bar < Math.min(n, section.endBar); bar += 1) sectionOf[bar] = index;
  });
  const boundary = new Map();
  for (const [bar, strength] of structure.phraseEnds || []) boundary.set(bar, Math.max(boundary.get(bar) || 0, strength));
  for (const section of structure.sections || []) boundary.set(section.startBar, 1);
  const duration = structure.duration;
  const soundEnd = structure.ending?.type === 'silence' && Number.isFinite(structure.ending.startSeconds)
    ? structure.ending.startSeconds : duration;
  return {
    reliable: grid.reliable !== false, bpm: grid.bpm, barBeats: grid.barBeats || 4, starts, n,
    barEnd: i => (i + 1 < n ? starts[i + 1] : starts[n - 1] + lastLen),
    energy: unit(structure.energy), vocal: unit(structure.vocal), drums: unit(structure.drums),
    sections: structure.sections || [], sectionOf, boundary, duration, soundEnd,
    intro: structure.intro || {}, ending: structure.ending || {},
  };
}

function barAt(s, time) {
  let lo = 0;
  let hi = s.n - 1;
  if (time < s.starts[0]) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s.starts[mid] <= time) lo = mid; else hi = mid - 1;
  }
  return lo;
}

const sectionAt = (s, bar) => s.sections[s.sectionOf[clamp(bar, 0, s.n - 1)]] || null;
const isFresh = section => Boolean(section) && section.repeatOf == null && section.label !== 'outro' && section.label !== 'intro';

// Seconds of A that are never heard when A stops at `endTime`, split into fresh material and
// repeats/outro/tail; quiet fresh material counts less.
function skippedA(a, endTime) {
  let fresh = 0;
  let repeat = 0;
  const tailStart = QUIET_ENDINGS.has(a.ending.type) && Number.isFinite(a.ending.startSeconds) ? a.ending.startSeconds : Infinity;
  for (let bar = barAt(a, endTime); bar < a.n; bar += 1) {
    const from = Math.max(endTime, a.starts[bar]);
    const to = Math.min(a.barEnd(bar), a.soundEnd);
    if (to <= from) continue;
    const seconds = to - from;
    if (from >= tailStart || !isFresh(sectionAt(a, bar))) repeat += seconds;
    else fresh += seconds * (0.4 + 0.6 * a.energy[bar]);
  }
  return { fresh, repeat };
}

function skippedB(b, entry) {
  let seconds = 0;
  const soundStart = b.intro.soundStart || 0;
  for (let bar = 0; bar < b.n && b.starts[bar] < entry; bar += 1) {
    const from = Math.max(b.starts[bar], soundStart);
    const to = Math.min(b.barEnd(bar), entry);
    if (to <= from) continue;
    const section = sectionAt(b, bar);
    seconds += (to - from) * (section?.label === 'intro' ? 0.2 : 1);
  }
  return seconds;
}

function lengthTarget(bpmOut, bpmIn, cue, duration) {
  const gap = Math.abs(Math.log2(bpmOut / bpmIn));
  const features = [1, (bpmOut - 125) / 25, Math.min(gap, Math.abs(gap - 1), 0.5), cue / duration];
  const inRange = [bpmOut, bpmIn].every(bpm => bpm >= 65 && bpm <= 190);
  return durationModel.usable && inRange
    ? clamp(features.reduce((total, value, i) => total + value * durationModel.weights[i], 0), 1, 4) : 2;
}

function sectionKey(section) {
  return section?.key && (section.keyConfidence ?? 1) >= MIN_KEY_CONFIDENCE ? section.key : null;
}

/** Judge cost of one candidate (lower is better). */
export function judgeCost(features, style, model = judgeModel) {
  const weights = model.weights || {};
  let cost = (model.styleBias?.[style] ?? 0.5) * (weights.styleBias ?? 1);
  for (const [name, value] of Object.entries(features)) cost += (weights[name] ?? 0) * value;
  return cost;
}

/**
 * Search transitions from A (`source`, structure `structureA`) into B.
 * Returns { best, candidates } with candidates sorted by cost, or null when A has no structure.
 * Each candidate's `plan` is what PlaybackController.planDjTransition takes (fill-bridge plans need
 * a `fill` from djFillModel added by the caller).
 */
export function searchTransitions({
  source, candidate, structureA, structureB, positionSeconds = 0, leadSeconds = 3,
  protectedRanges = [], history = {}, model = judgeModel, limit = 20,
} = {}) {
  const a = decodeStructure(structureA);
  if (!a) return null;
  const b = decodeStructure(structureB);
  const synced = Boolean(a.reliable && b?.reliable && a.bpm > 0 && b?.bpm > 0);
  const earliest = Math.max(positionSeconds + leadSeconds,
    ...protectedRanges.filter(([, end]) => end > positionSeconds).map(([, end]) => end));
  const candidates = [];
  const lastStyle = history.styles?.[0];
  const aBar = a.starts[1] - a.starts[0];

  // Exit grid: section/phrase boundaries anywhere after `earliest`, plus every 4th bar of the last 32 s.
  const boundaries = [...a.boundary.keys()].filter(bar => bar > 0 && bar < a.n).sort((x, y) => x - y);
  const tailBars = [];
  for (let bar = 0; bar < a.n; bar += 1) if (a.starts[bar] >= a.soundEnd - 32 && bar % 4 === 0) tailBars.push(bar);
  const exitBars = [...new Set([...boundaries, ...tailBars])].filter(bar => a.starts[bar] >= earliest && a.starts[bar] < a.soundEnd);

  // Entry points into B: the first sound, and section starts in its first 90 s / 35 %.
  const entryBars = b ? [...new Set([barAt(b, b.intro.soundStart || 0),
    ...b.sections.map(section => section.startBar).filter(bar => b.starts[bar] <= Math.min(90, b.duration * 0.35))])] : [];
  const entryTime = bar => (b ? Math.max(0, bar < 0 ? 0 : b.starts[bar]) : 0);
  const bSection = bar => (b ? sectionAt(b, bar) : null);

  const keyRelation = (exitBar, entryBar, shift) => {
    const aKey = sectionKey(sectionAt(a, exitBar));
    const bKey = sectionKey(bSection(entryBar));
    return harmonicCompatibility(aKey, bKey, shift);
  };

  const add = (style, plan, featureParts) => {
    const features = { ...featureParts, repeatStyle: style === lastStyle ? 1 : 0 };
    const cost = judgeCost(features, style, model);
    candidates.push({ style, plan: { ...plan, style }, features, cost });
  };

  const common = (aEnd, entryBar, overlapSeconds, extra = {}) => {
    const skipA = skippedA(a, aEnd);
    // Time spent in weak repeats (low-energy sections that only repeat earlier material) before A
    // starts to leave: a DJ would rather go than play these out.
    let weakDwell = 0;
    for (let bar = barAt(a, positionSeconds); bar < a.n && a.starts[bar] < aEnd - overlapSeconds; bar += 1) {
      const section = sectionAt(a, bar);
      if (section?.repeatOf != null && a.energy[bar] < 0.5) weakDwell += Math.min(a.barEnd(bar), aEnd - overlapSeconds) - Math.max(a.starts[bar], positionSeconds);
    }
    const exitBar = barAt(a, aEnd - 0.01);
    const endBar = barAt(a, aEnd + 0.01);
    const entry = b ? entryTime(entryBar) : 0;
    const aEnergy = mean(a.energy.slice(Math.max(0, exitBar - 1), exitBar + 1));
    const bEnergy = b ? mean(b.energy.slice(entryBar, entryBar + 2)) : aEnergy;
    let vocalClash = 0;
    if (b && overlapSeconds > 0) {
      const bars = Math.max(1, Math.round(overlapSeconds / aBar));
      const startBar = barAt(a, aEnd - overlapSeconds);
      const products = [];
      for (let k = 0; k < bars; k += 1) products.push((a.vocal[startBar + k] ?? 0) * (b.vocal[entryBar + k] ?? 0));
      vocalClash = mean(products) * Math.min(1, overlapSeconds / 8);
    }
    const onBoundary = a.boundary.get(endBar) ?? 0;
    const fresh = skipA.fresh > 1;
    return {
      trigger: fresh ? 'planned' : 'track-end',
      entryAtSeconds: entry,
      features: {
        skippedFreshA: skipA.fresh / 60,
        skippedRepeatA: skipA.repeat / 60,
        skippedB: b ? skippedB(b, entry) / 60 : 0,
        exitOffPhrase: aEnd >= a.soundEnd - 0.05 ? 0 : Math.abs(a.starts[endBar] - aEnd) < aBar / 4 ? 1 - onBoundary : 1,
        weakDwell: Math.max(0, weakDwell) / 60,
        entryOffSection: !b || entryBar === barAt(b, b.intro.soundStart || 0) || b.boundary.has(entryBar) ? 0 : 1,
        vocalClash,
        energyJump: Math.abs(aEnergy - bEnergy),
        ...extra,
      },
    };
  };

  // 1. Beat-synced blends (beat-blend / filter-blend) and tempo-ramp blends.
  if (synced) {
    const strict = tempoMatch(a.bpm, b.bpm, MAX_TEMPO_STRETCH);
    const loose = tempoMatch(a.bpm, b.bpm, RAMP_MAX_STRETCH);
    const style0 = strict.matchable ? 'beat' : loose.matchable ? 'tempo-ramp' : null;
    if (style0) {
      const match = strict.matchable ? strict : loose;
      const shift = strict.matchable ? semitonesForRate(match.ratio) : 0;
      for (const bars of BLEND_BARS) {
        const length = bars * aBar;
        if (length < 2 || length > 40) continue;
        for (const endBarIdx of exitBars) {
          // Blend ends on the boundary (A leaves on the phrase) or starts on it.
          for (const startTime of [a.starts[endBarIdx] - length, a.starts[endBarIdx]]) {
            if (startTime < earliest || startTime + length > a.soundEnd + 0.01) continue;
            for (const entryBar of entryBars) {
              // Land B's section start on the moment A leaves, when B has room before it.
              for (const bStartBar of [entryBar, entryBar - bars]) {
                if (bStartBar < 0) continue;
                const key = keyRelation(barAt(a, startTime + length - 0.01), bStartBar, shift);
                const clash = key.available && !key.compatible;
                const style = style0 === 'tempo-ramp' ? 'tempo-ramp' : clash ? 'filter-blend' : 'beat-blend';
                if (clash && bars > 4) continue;
                const base = common(startTime + length, bStartBar, length, {
                  tempoStretch: style === 'tempo-ramp' ? Math.abs(Math.log2(match.ratio)) * 0.5 : Math.abs(Math.log2(match.ratio)),
                  keyClashOverlap: clash ? (length / 8) * (style === 'filter-blend' ? 0.5 : 1) : 0,
                  lengthMisfit: Math.abs(Math.log2(bars) - lengthTarget(a.bpm, b.bpm, startTime, a.duration)),
                });
                const bpmTo = b.bpm * 2 ** match.octave;
                add(style, {
                  trigger: base.trigger, beatSync: true, transitionAtSeconds: startTime, crossfadeSeconds: length,
                  mixBars: bars, entryAtSeconds: base.entryAtSeconds,
                  tempoRatio: style === 'tempo-ramp' ? 1 : match.ratio, tempoOctave: match.octave,
                  keyShiftSemitones: shift,
                  ...(style === 'tempo-ramp' ? { rampBars: bars >= 8 ? 8 : 4, bpmFrom: a.bpm, bpmTo } : {}),
                  styleReason: style === 'tempo-ramp' ? 'tempo gap within a turntable glide'
                    : clash ? 'short filtered blend for a key clash' : 'matched tempo on a phrase',
                }, base.features);
              }
            }
          }
        }
      }
    }
  }

  // 2. Echo-out, fill bridge and deep pause: A stops on a boundary (or plays out), B starts fresh.
  const stopBars = exitBars.filter(bar => a.starts[bar] <= a.soundEnd - 0.5);
  const quietEnding = QUIET_ENDINGS.has(a.ending.type);
  const lastEnergy = mean(a.energy.slice(Math.max(0, barAt(a, a.soundEnd - 0.01) - 3), barAt(a, a.soundEnd - 0.01) + 1));
  const lastDrums = mean(a.drums.slice(Math.max(0, barAt(a, a.soundEnd - 0.01) - 3), barAt(a, a.soundEnd - 0.01) + 1));
  for (const entryBar of entryBars.length ? entryBars : [0]) {
    for (const bar of stopBars) {
      const at = a.starts[bar];
      const beat = 60 / (a.bpm || 120);
      const tail = clamp(beat * 2, 0.5, 1.6);
      const echo = common(at, entryBar, tail);
      add('echo-out', { trigger: echo.trigger, beatSync: false, transitionAtSeconds: at, crossfadeSeconds: tail,
        entryAtSeconds: echo.entryAtSeconds, styleReason: 'echo out on a phrase' },
      { ...echo.features, drumless: (1 - a.drums[Math.max(0, bar - 1)]) * 0.5,
        pulseBreak: b ? Math.min(a.drums[Math.max(0, bar - 1)], b.drums[entryBar] ?? 0) : 0, cutsRingout: quietEnding && at >= (a.ending.startSeconds ?? Infinity) ? 1 : 0 });
      if (synced) {
        const gap = tempoMatch(a.bpm, b.bpm, MAX_TEMPO_STRETCH);
        const fillBars = Math.abs(Math.log2(a.bpm / b.bpm)) > 0.2 ? 2 : 1;
        const fill = common(at, entryBar, 0);
        add('fill-bridge', { trigger: fill.trigger, beatSync: false, transitionAtSeconds: at, crossfadeSeconds: beat,
          entryAtSeconds: fill.entryAtSeconds, fillBars, bpmFrom: a.bpm, bpmTo: b.bpm,
          styleReason: 'drum fill carries the tempo change' },
        { ...fill.features, drumless: Math.max(0, 0.5 - Math.min(a.drums[Math.max(0, bar - 1)], b.drums[entryBar] ?? 0)) * 2,
          tempoStretch: gap.matchable ? 0.3 : 0, cutsRingout: quietEnding && at >= (a.ending.startSeconds ?? Infinity) ? 1 : 0 });
      }
    }
    // Deep pause: let A finish (its quiet ending plays out), short silence, then B.
    const pauseSeconds = quietEnding ? 1.2 : 0.6;
    const outFadeSeconds = quietEnding ? 0 : 1.5;
    // The engine counts fade + silence as the transition, and it must fit before the file ends.
    const stopAt = Math.min(a.soundEnd - outFadeSeconds, a.duration - outFadeSeconds - pauseSeconds - 0.1);
    if (stopAt >= earliest) {
      const pause = common(a.soundEnd, entryBar, 0);
      add('deep-pause', { trigger: pause.trigger, beatSync: false, transitionAtSeconds: stopAt,
        crossfadeSeconds: outFadeSeconds, outFadeSeconds, pauseSeconds, inFadeSeconds: 0,
        entryAtSeconds: pause.entryAtSeconds, styleReason: quietEnding ? 'song ends on its own; let it breathe' : 'reset between unrelated songs' },
      { ...pause.features, energyJump: pause.features.energyJump * 0.3,
        pulseBreak: b ? Math.min(lastDrums, b.drums[entryBar] ?? 0) : 0, silenceSeconds: pauseSeconds, loudCut: quietEnding ? 0 : lastEnergy });
    }
  }

  // 3. Plain crossfade near the end: always available.
  const fade = Math.min(8, Math.max(2, a.soundEnd - earliest));
  if (a.soundEnd - fade >= earliest - 0.01) {
    const entryBar = entryBars[0] ?? 0;
    const plain = common(a.soundEnd, entryBar, fade);
    // Two unsynced grooves on top of each other: the classic train-wreck.
    const unsynced = !synced || !tempoMatch(a.bpm, b.bpm, MAX_TEMPO_STRETCH).matchable;
    const beatClash = b && unsynced ? Math.min(lastDrums, b.drums[entryBar] ?? 0) * Math.min(1, fade / 4) : 0;
    add('plain', { trigger: plain.trigger, beatSync: false, transitionAtSeconds: a.soundEnd - fade,
      crossfadeSeconds: fade, entryAtSeconds: plain.entryAtSeconds, styleReason: 'plain crossfade' },
    { ...plain.features, beatClash });
  }

  candidates.sort((x, y) => x.cost - y.cost);
  return { best: candidates[0] || null, candidates: candidates.slice(0, limit), total: candidates.length };
}
