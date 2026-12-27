import { getSongKey } from '../songIdentity.js';
import { outcomeWeight } from './behaviourLearning.js';
import { getSongEmbedding } from './tasteEmbeddingService.js';
import { resolveEmbeddingMetadata } from './contextualRecommendationService.js';
import { describeRegions } from './regionLabels.js';
import {
  calibrateRawCosineFallback,
  createPercentileRanker,
  parseFiniteNumber,
  percentileRankFromSorted,
} from './matchCalibration.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const validatedGemmaVectorCache = new WeakMap();
const validatedInlineVectorCache = new WeakMap();
function validateAndNormalizeUnit(vector, expectedDimensions) {
  if (!vector || (!Array.isArray(vector) && !ArrayBuffer.isView(vector))) return null;
  const length = vector.length;
  if (length === 0) return null;
  if (expectedDimensions != null && length !== expectedDimensions) return null;
  let sumSq = 0;
  for (let i = 0; i < length; i++) {
    const val = Number(vector[i]);
    if (!Number.isFinite(val)) return null;
    sumSq += val * val;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return null;
  if (Math.abs(norm - 1.0) < 1e-4) {
    return vector;
  }
  const normalized = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    normalized[i] = vector[i] / norm;
  }
  return normalized;
}

function getValidatedGemmaVector(gemma) {
  const dims = gemma.dimensions || gemma.vector.length;
  const cached = validatedGemmaVectorCache.get(gemma);
  if (cached && cached.vectorRef === gemma.vector && cached.dims === dims) {
    return cached.normalized;
  }
  const normalized = validateAndNormalizeUnit(gemma.vector, dims);
  validatedGemmaVectorCache.set(gemma, { vectorRef: gemma.vector, dims, normalized });
  return normalized;
}

export function resolveSongAudioVector(song, gemmaVectors) {
  const key = song?.songKey || getSongKey(song);
  const gemma = key && gemmaVectors?.get?.(key);
  if (gemma?.vector) {
    const dims = gemma.dimensions || gemma.vector.length;
    const vector = getValidatedGemmaVector(gemma);
    if (vector) {
      return {
        model: gemma.embeddingModel || 'embeddinggemma-2',
        dimensions: dims,
        vector,
        packRevision: gemma.packRevision,
      };
    }
  }
  if (!gemmaVectors?.size) {
    const inline = resolveEmbeddingMetadata(song);
    if (inline?.vectorType === 'learned-audio') {
      let vector;
      if (song && typeof song === 'object') {
        const cached = validatedInlineVectorCache.get(song);
        if (cached && cached.vectorRef === inline.vector && cached.dims === inline.dimensions) {
          vector = cached.normalized;
        } else {
          vector = validateAndNormalizeUnit(inline.vector, inline.dimensions);
          validatedInlineVectorCache.set(song, { vectorRef: inline.vector, dims: inline.dimensions, normalized: vector });
        }
      } else {
        vector = validateAndNormalizeUnit(inline.vector, inline.dimensions);
      }
      if (vector) return { model: inline.model, dimensions: inline.dimensions, vector };
    }
  }
  return null;
}

/**
 * Picks ONE vector space for the whole map. Learned-audio embeddings are
 * used when enough songs share the same model and size; otherwise every
 * song uses the metadata embedding. Mixing spaces would make distances meaningless.
 */
export function chooseGalaxySpace(songs = [], {
  minAudioSongs = 12,
  minAudioShare = 0.25,
  gemmaVectors = null,
} = {}) {
  const groups = new Map();
  for (let i = 0; i < songs.length; i++) {
    const song = songs[i];
    const resolved = resolveSongAudioVector(song, gemmaVectors);
    if (!resolved) continue;
    const { model, dimensions, packRevision } = resolved;
    const id = `${model}|${dimensions}|${packRevision || ''}`;
    let group = groups.get(id);
    if (!group) {
      group = {
        model,
        dimensions,
        ...(packRevision ? { packRevision } : {}),
        items: [],
      };
      groups.set(id, group);
    }
    group.items.push({ song, vector: resolved.vector });
  }
  let best = null;
  for (const group of groups.values()) {
    if (!best || group.items.length > best.items.length) {
      best = group;
    }
  }
  const audioAvailable = Boolean(best && best.items.length >= Math.max(minAudioSongs, songs.length * minAudioShare));
  const audio = audioAvailable ? {
    model: best.model,
    dimensions: best.dimensions,
    count: best.items.length,
    ...(best.packRevision ? { packRevision: best.packRevision } : {}),
  } : null;

  if (audioAvailable) {
    return {
      mode: 'audio',
      audio,
      items: best.items,
      excluded: songs.length - best.items.length,
    };
  }
  const items = new Array(songs.length);
  for (let i = 0; i < songs.length; i++) {
    items[i] = { song: songs[i], vector: getSongEmbedding(songs[i]) };
  }
  return {
    mode: 'metadata',
    audio,
    items,
    excluded: 0,
  };
}

export function energyLabel(energy) {
  if (energy === null || !Number.isFinite(energy)) return '';
  if (energy >= 0.7) return 'High energy';
  if (energy >= 0.42) return 'Mid-groove';
  return 'Low-key chill';
}

/** Names groups of songs after what they measurably share; "Mixed" where nothing stands out. */
export function labelClusters(songGroups) {
  return describeRegions(songGroups).map(({ label }) => label || 'Mixed');
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let sum = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    sum += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!(denom > 1e-12)) return 0;
  return Math.max(-1, Math.min(1, sum / denom));
}

function addWeighted(target, vec, weight) {
  if (!vec || !weight || vec.length !== target.length) return;
  for (let i = 0; i < target.length; i++) target[i] += vec[i] * weight;
}

function unitFloat32(arr) {
  let sumSq = 0;
  for (let i = 0; i < arr.length; i++) sumSq += arr[i] * arr[i];
  const norm = Math.sqrt(sumSq);
  if (!(norm > 1e-8)) return null;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] / norm;
  return out;
}

function percentileRange(values, loP = 0.08, hiP = 0.94) {
  if (!values.length) return { lo: 0, hi: 1 };
  const sorted = Float32Array.from(values).sort();
  const lo = sorted[Math.floor((sorted.length - 1) * loP)];
  const hi = sorted[Math.ceil((sorted.length - 1) * hiP)];
  return { lo, hi: hi > lo + 1e-6 ? hi : lo + 1e-6 };
}

/**
 * Computes per-song taste focus, recent-vs-baseline interest shift, status labels,
 * and constellation neighbor links.
 */
export function computeGalaxyTasteOverlay(points = [], {
  mode = 'metadata',
  gemmaVectors = null,
  playbackEvents = [],
  likedSongKeys = [],
  currentSong = null,
  recentDays = 7,
  now = Date.now(),
} = {}) {
  if (!points.length) {
    return {
      metricsByKey: new Map(),
      edges: [],
      categorySummary: new Map(),
      hasSignal: false,
      anchorIndex: -1,
      anchorSongKey: null,
      anchorTrack: null,
    };
  }

  const vectors = new Array(points.length);
  const vectorByKey = new Map();
  let dims = 0;
  let activeModel = null;
  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    if (mode === 'audio') {
      const resolved = resolveSongAudioVector(point, gemmaVectors);
      if (!resolved?.vector?.length) continue;
      if (!dims) {
        dims = resolved.vector.length;
        activeModel = resolved.model;
      }
      if (resolved.vector.length !== dims || (activeModel && resolved.model !== activeModel)) continue;
      vectors[i] = resolved.vector;
      vectorByKey.set(point.songKey, resolved.vector);
    } else {
      const vec = getSongEmbedding(point);
      if (vec?.length) {
        if (!dims) dims = vec.length;
        if (vec.length === dims) {
          vectors[i] = vec;
          vectorByKey.set(point.songKey, vec);
        }
      }
    }
  }

  const likedSet = new Set(likedSongKeys || []);
  const songStats = new Map();
  const ensureStat = key => {
    let row = songStats.get(key);
    if (!row) {
      row = { positive: 0, recentPositive: 0, negative: 0, plays: 0, skips: 0, lastAt: 0 };
      songStats.set(key, row);
    }
    return row;
  };

  const refNow = Number.isFinite(now) ? now : Date.now();
  const recentCutoff = refNow - (recentDays * DAY_MS);

  const baselineAcc = new Float32Array(dims || 1);
  const recentAcc = new Float32Array(dims || 1);
  let baselineMass = 0;
  let recentMass = 0;

  for (const event of playbackEvents || []) {
    const key = event?.songKey;
    if (!key) continue;
    const stat = ensureStat(key);
    if (event.eventType === 'playback-start' || event.eventType === 'playback-replay') stat.plays += 1;
    if (event.eventType === 'user-skip') stat.skips += 1;
    const ts = typeof event?.createdAt === 'number' ? event.createdAt : Date.parse(event?.createdAt);
    const hasValidTs = Number.isFinite(ts);
    const eventTime = hasValidTs ? ts : refNow;
    const isRecent = hasValidTs && eventTime >= recentCutoff;
    if (eventTime > stat.lastAt) stat.lastAt = eventTime;

    const w = outcomeWeight(event);
    const vec = vectorByKey.get(key);
    if (w > 0) {
      const decay = Math.pow(0.5, Math.max(0, refNow - eventTime) / (21 * DAY_MS));
      const mass = w * decay;
      stat.positive += mass;
      if (isRecent) stat.recentPositive += w;
      if (vec && vec.length === dims) {
        addWeighted(baselineAcc, vec, mass);
        baselineMass += mass;
        if (isRecent) {
          addWeighted(recentAcc, vec, w);
          recentMass += w;
        }
      }
    } else if (w < 0) {
      stat.negative += Math.abs(w);
      if (vec && vec.length === dims && isRecent) {
        addWeighted(recentAcc, vec, w * 0.45);
      }
    }
  }

  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    const key = point.songKey;
    const vec = vectorByKey.get(key);
    const isLiked = likedSet.has(key);
    const curatedCount = Array.isArray(point.playlistKeys)
      ? point.playlistKeys.filter(pk => pk && pk !== '__listening_history__').length
      : 0;
    const bonus = (isLiked ? 0.9 : 0) + (!isLiked && curatedCount ? Math.min(0.45, 0.25 + 0.1 * (curatedCount - 1)) : 0);
    if (bonus > 0) {
      ensureStat(key).positive += bonus;
      if (vec && vec.length === dims) {
        addWeighted(baselineAcc, vec, bonus);
        baselineMass += bonus;
      }
    }
  }

  const currentKey = currentSong ? (currentSong.songKey || getSongKey(currentSong)) : '';
  const currentVec = currentKey ? vectorByKey.get(currentKey) : null;
  if (currentVec && currentVec.length === dims) {
    addWeighted(recentAcc, currentVec, Math.max(1.2, recentMass * 0.35 + 1.2));
    recentMass += 1.2;
  }

  const baselineVec = baselineMass > 0 ? unitFloat32(baselineAcc) : null;
  const recentVec = recentMass > 0 ? unitFloat32(recentAcc) : baselineVec;
  const hasSignal = Boolean(baselineVec || recentVec);

  const rawFocus = new Float32Array(points.length);
  const rawShift = new Float32Array(points.length);
  for (let i = 0; i < points.length; i++) {
    const vec = vectors[i];
    const stat = songStats.get(points[i].songKey);
    const simBase = (baselineVec && vec) ? cosine(vec, baselineVec) : 0;
    const simRecent = (recentVec && vec) ? cosine(vec, recentVec) : simBase;
    const netPos = stat ? Math.min(1.5, stat.positive - 0.65 * stat.negative) : 0;
    const isSkipped = Boolean(stat && stat.skips > 0 && stat.negative >= stat.positive);
    rawFocus[i] = hasSignal
      ? (0.62 * simRecent) + (0.38 * simBase) + (0.16 * netPos) + (stat?.recentPositive ? 0.14 : 0) - (isSkipped ? 0.32 : 0)
      : 0.5;
    rawShift[i] = hasSignal
      ? (simRecent - simBase) + (stat?.recentPositive ? 0.16 : 0) - (isSkipped ? 0.28 : 0)
      : 0;
  }

  const focusRange = percentileRange(rawFocus, 0.12, 0.94);
  let minRawFocus = rawFocus.length ? rawFocus[0] : 0;
  let maxRawFocus = rawFocus.length ? rawFocus[0] : 1;
  let shiftMag = 0.08;
  for (let i = 0; i < rawFocus.length; i++) {
    const f = rawFocus[i];
    if (f < minRawFocus) minRawFocus = f;
    if (f > maxRawFocus) maxRawFocus = f;
    const absShift = Math.abs(rawShift[i]);
    if (absShift > shiftMag) shiftMag = absShift;
  }
  const rawFocusSpan = Math.max(1, maxRawFocus - minRawFocus + 1);
  const metricsByKey = new Map();
  const categorySummary = new Map();
  const focusEntries = [];

  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    const stat = songStats.get(point.songKey);
    const isCurrent = Boolean(currentKey && point.songKey === currentKey);
    const isLiked = likedSet.has(point.songKey);
    const isSkipped = Boolean(stat && stat.skips > 0 && stat.negative > stat.positive);
    const normFocus = hasSignal
      ? Math.max(0.06, Math.min(1, (rawFocus[i] - focusRange.lo) / (focusRange.hi - focusRange.lo)))
      : null;
    const focus = hasSignal
      ? (isCurrent ? 1 : (isSkipped ? Math.min(0.22, normFocus * 0.4) : normFocus))
      : null;
    const focusRankScore = hasSignal
      ? (isCurrent ? maxRawFocus + rawFocusSpan : (isSkipped ? rawFocus[i] - rawFocusSpan : rawFocus[i]))
      : null;
    const delta = hasSignal ? Math.max(-1, Math.min(1, rawShift[i] / shiftMag)) : null;

    let status = 'core';
    if (isCurrent) status = 'playing';
    else if (isSkipped) status = 'skipped';
    else if (hasSignal && focus < 0.34) status = delta < -0.22 ? 'fading' : 'dim';
    else if (hasSignal && (delta > 0.24 || (stat?.recentPositive > 0 && focus >= 0.55))) status = 'rising';
    else if (hasSignal && delta < -0.26) status = 'fading';

    const deltaPct = delta !== null ? Math.round(delta * 100) : null;
    const canonicalPlays = parseFiniteNumber(point.playCount);
    const entry = {
      focus,
      focusPct: null,
      delta,
      deltaPct,
      status,
      similarity: null,
      similarityPct: null,
      matchPct: null,
      plays: stat?.plays || 0,
      canonicalPlays,
      skips: stat?.skips || 0,
      isLiked,
    };
    metricsByKey.set(point.songKey, entry);
    if (focusRankScore !== null) focusEntries.push({ entry, score: focusRankScore });

    if (focus !== null) {
      let summary = categorySummary.get(point.category);
      if (!summary) categorySummary.set(point.category, summary = { sumFocus: 0, count: 0 });
      summary.sumFocus += focus;
      summary.count += 1;
    }
  }

  if (hasSignal && focusEntries.length > 0) {
    const focusRanker = createPercentileRanker(focusEntries.map(item => item.score));
    for (let i = 0; i < focusEntries.length; i++) {
      const { entry, score } = focusEntries[i];
      entry.focusPct = percentileRankFromSorted(focusRanker, score);
    }
  }

  // Constellation bridge links from current playing track (or strongest focus anchor) to top neighbors
  const edges = [];
  let anchorIndex = currentKey ? points.findIndex(p => p.songKey === currentKey) : -1;
  if (anchorIndex < 0 && hasSignal) {
    let bestF = -1;
    for (let i = 0; i < points.length; i++) {
      const f = metricsByKey.get(points[i].songKey)?.focus ?? 0;
      if (f > bestF) { bestF = f; anchorIndex = i; }
    }
  }
  const anchorPoint = anchorIndex >= 0 ? points[anchorIndex] : null;
  const anchorSongKey = anchorPoint ? anchorPoint.songKey : (currentKey || null);
  const anchorTrack = anchorPoint?.track || currentSong?.track || null;
  let anchorVec = anchorIndex >= 0 ? vectors[anchorIndex] : null;
  if (!anchorVec && currentSong && dims) {
    if (mode === 'audio') {
      const resolvedAnchor = resolveSongAudioVector(currentSong, gemmaVectors);
      if (resolvedAnchor?.vector?.length === dims && (!activeModel || resolvedAnchor.model === activeModel)) {
        anchorVec = resolvedAnchor.vector;
      }
    } else {
      const metaAnchor = getSongEmbedding(currentSong);
      if (metaAnchor?.length === dims) anchorVec = metaAnchor;
    }
  }

  let similarityPoolSize = 0;
  if (anchorVec && anchorVec.length === dims) {
    const anchorG = mode === 'audio' && anchorSongKey ? gemmaVectors?.get?.(anchorSongKey) : null;
    const candidateSims = [];
    for (let i = 0; i < points.length; i++) {
      const vec = vectors[i];
      if (!vec || vec.length !== dims) continue;
      const key = points[i].songKey;
      const entry = metricsByKey.get(key);
      if (!entry) continue;
      if (key === anchorSongKey) {
        entry.similarity = 1;
        entry.similarityPct = 100;
        entry.matchPct = 100;
        continue;
      }
      let sim = cosine(anchorVec, vec);
      if (mode === 'audio' && anchorG?.endVector) {
        const candG = gemmaVectors?.get?.(key);
        if (
          candG?.startVector
          && anchorG.endVector.length === candG.startVector.length
          && (!anchorG.embeddingModel || !candG.embeddingModel || anchorG.embeddingModel === candG.embeddingModel)
        ) {
          sim = (0.55 * sim) + (0.45 * cosine(anchorG.endVector, candG.startVector));
        }
      }
      entry.similarity = sim;
      candidateSims.push({ entry, sim });
    }

    const simRanker = createPercentileRanker(candidateSims.map(item => item.sim));
    similarityPoolSize = simRanker.length;
    for (let i = 0; i < candidateSims.length; i++) {
      const { entry, sim } = candidateSims[i];
      const similarityPct = simRanker.length >= 2
        ? percentileRankFromSorted(simRanker, sim)
        : calibrateRawCosineFallback(sim);
      entry.similarityPct = similarityPct;
      entry.matchPct = similarityPct;
    }

    const scoredNeighbors = [];
    for (let i = 0; i < points.length; i++) {
      if (i === anchorIndex || !vectors[i] || vectors[i].length !== dims) continue;
      const focusBonus = (metricsByKey.get(points[i].songKey)?.focus ?? 0.5) * 0.22;
      scoredNeighbors.push({ index: i, score: cosine(anchorVec, vectors[i]) + focusBonus });
    }
    scoredNeighbors.sort((a, b) => b.score - a.score);
    for (const nbr of scoredNeighbors.slice(0, 7)) {
      edges.push([anchorIndex >= 0 ? anchorIndex : 0, nbr.index, Math.max(0.2, Math.min(1, nbr.score))]);
    }
  }

  return {
    metricsByKey,
    edges,
    categorySummary,
    hasSignal,
    anchorIndex,
    anchorSongKey,
    anchorTrack,
    similarityPoolSize,
  };
}
